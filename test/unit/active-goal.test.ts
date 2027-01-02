import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { activeGoalForSession, type ActiveGoal } from "../../src/cli/status"
import { runTick } from "../../src/cli/tick"
import { parseContract } from "../../src/contract/parse"
import { resetContractProvider } from "../../src/contract/provider"
import { HARNESS_NAMES, STOP_NAMES_SESSION, tickAdapter, type HarnessName } from "../../src/engine/harness"
import { budgetUse, initialRun, type RunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

// T355: the cheap probe CLEO's Stop fast path calls agrees with the tick. Every case is put on disk, the probe answers first, then the
// in-process tick (@cleocode/goal/tick's runTick) runs on the same project. The tick's own outcome decides the expected state:
//   it records a turn on a run      -> "active", with that run's id and budgetUse on the run as the tick read it
//   it holds the session, no turn   -> "unknown" (CLEO must run the tick), never "none"; except a selected, readable run it may hold,
//                                      which is "active" (the two cases in the second describe)
//   it prints nothing, writes a line -> "unknown" (T345: a bound-unseen line for a run bound to another session)
//   it prints nothing, writes nothing -> "none" (the only state that lets CLEO skip the tick)

const ROOT = join(import.meta.dir, "..", "..")
const HOLD = JSON.stringify({ final: false })
const CLAUDE = { name: "claude" as const, version: null, capabilities: null }
const GOAL = (slug: string) => `schema: goal/v1\nid: ${slug}\ntitle: ${slug}\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: s\n    check: {kind: file, path: f}\nbudget: {turns: 10}\n`
const ENV = { PATH: process.env.PATH, HOME: process.env.HOME, CLEO_HOOK_PROVIDER: "claude-code" }
const dirs: string[] = []
const locked: string[] = []
afterAll(() => resetContractProvider())
afterAll(() => {
  for (const path of locked) chmodSync(path, 0o755)
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

type Seed = { slug: string; over?: Partial<RunState>; goal?: string }
function project(seeds: Seed[]): string {
  const root = mkdtempSync(join(tmpdir(), "ocg-active-goal-"))
  dirs.push(root)
  const store = new Store(root, undefined, { log: () => {} })
  mkdirSync(store.goalsDir, { recursive: true })
  for (const { slug, over, goal = GOAL(slug) } of seeds) {
    mkdirSync(store.dir(slug), { recursive: true })
    writeFileSync(store.contractPath(slug), goal)
    const parsed = parseContract(goal, { slug })
    const base = initialRun(parsed.contract!, { sessionID: "ses_x", runId: `run-${slug}`, lock: parsed.lock, now: 1 })
    store.writeRun({ ...base, turn: 3, status: "running", harness: CLAUDE, activeSince: null, ...over })
  }
  return root
}

const read = (path: string) => {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}
/** Every goal folder's run.json and ledger.jsonl text, tolerant of anything unreadable. */
function snapshot(root: string): Map<string, { run?: string; ledger?: string }> {
  const out = new Map<string, { run?: string; ledger?: string }>()
  for (const goals of [join(root, ".cleo", "goals"), join(root, ".opencode", "goals")]) {
    let slugs: string[] = []
    try {
      slugs = readdirSync(goals)
    } catch {}
    for (const slug of slugs) out.set(slug, { run: read(join(goals, slug, "run.json")), ledger: read(join(goals, slug, "ledger.jsonl")) })
  }
  return out
}

/** The probe's answer and the state the tick's own outcome implies for the same Stop. */
async function both(root: string, session: string | undefined, provider = ENV.CLEO_HOOK_PROVIDER) {
  const env = { ...ENV, CLEO_HOOK_PROVIDER: provider }
  const probe = activeGoalForSession({ sessionId: session ?? "", root, harness: tickAdapter(env).identity().name })
  const before = snapshot(root)
  const payload = JSON.stringify(session ? { hook_event_name: "Stop", session_id: session } : { hook_event_name: "Stop" })
  const result = await runTick(payload, { projectRoot: root, env })
  const stdout = result.stdout.trim()
  const after = snapshot(root)
  const driven = [...after].find(([slug, files]) => files.run !== before.get(slug)?.run)?.[0]
  const wrote = [...after].some(([slug, files]) => files.ledger !== before.get(slug)?.ledger)
  const expected: ActiveGoal["state"] = driven ? "active" : stdout === HOLD || wrote ? "unknown" : "none"
  if (!driven) expect(["", HOLD]).toContain(stdout)
  const prior = driven ? (JSON.parse(before.get(driven)!.run!) as RunState) : undefined
  return { probe, expected, driven, prior, result }
}

async function agrees(root: string, session: string | undefined, expected: ActiveGoal["state"], slug?: string, provider?: string) {
  const { probe, expected: fromTick, driven, prior } = await both(root, session, provider)
  expect(fromTick).toBe(expected)
  expect(probe.state).toBe(expected)
  expect(probe.active).toBe(expected === "active")
  expect(driven).toBe(slug)
  if (expected === "active") {
    expect(probe.runId).toBe(prior!.runId)
    expect(probe.budgetRatio).toBe(budgetUse(prior!, parseContract(GOAL(slug!), { slug: slug! }).contract!).ratio)
    expect(probe.reason).toBeNull()
  } else {
    expect(probe.budgetRatio).toBeNull()
    expect(typeof probe.reason).toBe("string")
  }
  return probe
}

const BOUND = (sessionID: string) => ({ bound: { harness: "claude", sessionID, at: 1 } })

describe("activeGoalForSession agrees with the tick on the session binding (T355 AC2)", () => {
  /** A run bound elsewhere: the tick writes nothing this time, and the probe still sends the Stop to the tick (deciding needs the ledger). */
  async function boundElsewhere(root: string, session: string) {
    const { probe, expected } = await both(root, session)
    expect(expected).toBe("none")
    expect(probe).toMatchObject({ state: "unknown", active: false, runId: null, budgetRatio: null })
    expect(probe.reason).toContain("bound to another session")
  }

  test("a single unbound run is its recorded session's, before and after it is bound; another session's Stop is none of its business (T456)", async () => {
    const root = project([{ slug: "solo" }])
    await boundElsewhere(root, "ses_B")
    await agrees(root, "ses_x", "active", "solo")
    await boundElsewhere(root, "ses_B")
    await agrees(root, "ses_x", "active", "solo")
  })

  test("a run sealed to a session that never stopped: another session's Stop makes the tick write bound-unseen once, so the probe is unknown (T345)", async () => {
    const root = project([{ slug: "sealed", over: BOUND("ses_A") }])
    expect((await agrees(root, "ses_B", "unknown")).reason).toContain("sealed (ses_A)")
    expect(readFileSync(join(root, ".cleo", "goals", "sealed", "ledger.jsonl"), "utf8")).toContain('"bound-unseen"')
    await boundElsewhere(root, "ses_C")
    await agrees(root, "ses_A", "active", "sealed")
  })

  test("each bound run is driven only by its own session", async () => {
    const root = project([
      { slug: "alpha", over: { ...BOUND("ses_A"), updatedAt: 10 } },
      { slug: "beta", over: { ...BOUND("ses_B"), updatedAt: 20 } },
    ])
    await agrees(root, "ses_A", "active", "alpha")
    await agrees(root, "ses_B", "active", "beta")
  })

  test("an unbound run recorded for the session is that session's; the bound run wins over it", async () => {
    const root = project([
      { slug: "mine", over: { sessionID: "ses_A", updatedAt: 10 } },
      { slug: "theirs", over: { sessionID: "ses_B", updatedAt: 20 } },
    ])
    await agrees(root, "ses_A", "active", "mine")
    await agrees(root, "ses_B", "active", "theirs")
    const withBound = project([
      { slug: "bound", over: { ...BOUND("ses_A"), updatedAt: 5 } },
      { slug: "loose", over: { sessionID: "ses_A", updatedAt: 50 } },
    ])
    await agrees(withBound, "ses_A", "active", "bound")
    await boundElsewhere(withBound, "ses_B")
  })

  test("several unbound runs of other sessions are not this session's either (T456)", async () => {
    await boundElsewhere(project([{ slug: "u1" }, { slug: "u2" }]), "ses_A")
  })

  test("a Stop naming no session drives the only live goal of a harness that may name none, never one of several and never a goal whose harness always names its session (T457)", async () => {
    const harness = (name: HarnessName) => ({ harness: { name, version: null, capabilities: null }, bound: { harness: name, sessionID: "ses_x", at: 1 } })
    // The Stop here comes from a hook that names no harness (CLEO_HOOK_PROVIDER unset), so only the goal's own harness decides.
    for (const name of HARNESS_NAMES.filter((each) => each !== "opencode")) {
      const always = STOP_NAMES_SESSION.has(name)
      await agrees(project([{ slug: "only", over: harness(name) }]), undefined, always ? "none" : "active", always ? undefined : "only", "")
    }
    await agrees(project([{ slug: "legacy", over: { harness: undefined } }]), undefined, "active", "legacy", "")
    await agrees(project([{ slug: "old", over: { ...harness("unknown"), updatedAt: 10 } }, { slug: "new", over: { ...harness("unknown"), updatedAt: 20 } }]), undefined, "none", undefined, "")
    await agrees(project([{ slug: "claude", over: harness("claude") }, { slug: "hermes", over: harness("hermes") }]), undefined, "none", undefined, "")
    const { result } = await both(project([{ slug: "only", over: harness("claude") }]), undefined)
    expect(result).toEqual({ stdout: "", exit: 0 })
  })

  test("a Stop naming no session from a harness whose Stop always names one drives nothing, also a goal recorded as unknown or unrecorded (T458)", async () => {
    const recorded = (name: HarnessName) => ({ harness: { name, version: null, capabilities: null }, bound: { harness: name, sessionID: "ses_x", at: 1 } })
    for (const provider of ["claude-code", "codex"]) {
      for (const over of [recorded("unknown"), recorded("hermes"), { harness: undefined }]) {
        const probe = await agrees(project([{ slug: "only", over }]), undefined, "none", undefined, provider)
        expect(probe.reason).toBe("no live goal for this session")
      }
    }
  })

  test("no store, ended runs and an OpenCode-driven run are none: the tick does nothing", async () => {
    const none = mkdtempSync(join(tmpdir(), "ocg-active-none-"))
    dirs.push(none)
    expect((await agrees(none, "ses_A", "none")).reason).toBe("no .cleo/goals or .opencode/goals directory")
    const root = project([
      { slug: "done", over: { status: "complete" } },
      { slug: "gone", over: { status: "aborted" } },
      { slug: "oc", over: { harness: { name: "opencode", version: null, capabilities: null } } },
    ])
    expect((await agrees(root, "ses_A", "none")).reason).toBe("no live goal for this session")
  })
})

describe("active means the tick selects a readable live run, which it may still hold without a turn (T355 AC2 as amended)", () => {
  /** The probe is active on the run, and the tick holds the session without recording a turn on it. */
  async function activeButHeld(root: string, slug: string) {
    const probe = activeGoalForSession({ sessionId: "ses_A", root })
    expect(probe).toMatchObject({ state: "active", active: true, runId: `run-${slug}`, reason: null })
    expect(typeof probe.budgetRatio).toBe("number")
    const before = snapshot(root).get(slug)!
    const result = await runTick(JSON.stringify({ hook_event_name: "Stop", session_id: "ses_A" }), { projectRoot: root, env: ENV })
    expect(result.stdout.trim()).toBe(HOLD)
    const after = snapshot(root).get(slug)!
    expect(after.run).toBe(before.run)
    expect((after.ledger ?? "").slice((before.ledger ?? "").length)).not.toContain('"type":"turn"')
    return result
  }

  test("a human criterion on a tick harness (Claude Code): the tick holds, not driven from claude", async () => {
    const human = GOAL("h").replace("check: {kind: file, path: f}", 'check: {kind: human, ask: "Did the owner review it?"}')
    await activeButHeld(project([{ slug: "h", goal: human, over: BOUND("ses_A") }]), "h")
  })

  test("a run verifying in another live tick: the tick holds without touching it", async () => {
    const verifying = { status: "verifying" as const, verifyTick: { token: "t", at: Date.now(), pid: process.ppid, deadlineAt: Date.now() + 600_000 } }
    await activeButHeld(project([{ slug: "v", over: { ...BOUND("ses_A"), ...verifying } }]), "v")
  })
})

describe("a budget-limited run of this session is unknown: the tick holds it (T364, CLEO #191)", () => {
  test("bound to the session, or recorded for it: the probe sends the Stop to the tick, which holds without a turn", async () => {
    for (const over of [BOUND("ses_A"), { sessionID: "ses_A" }]) {
      const root = project([{ slug: "b", over: { ...over, status: "budget_limited" as const } }])
      const probe = activeGoalForSession({ sessionId: "ses_A", root })
      expect(probe).toEqual({ state: "unknown", active: false, runId: "run-b", budgetRatio: null, reason: "goal b is budget_limited; the tick holds the session until the owner resumes it" })
      const before = snapshot(root).get("b")!
      const result = await runTick(JSON.stringify({ hook_event_name: "Stop", session_id: "ses_A" }), { projectRoot: root, env: ENV })
      expect(result.stdout.trim()).toBe(HOLD)
      // T364 (#191): the tick holds without recording a turn. T370: this fixture has no budget-stop receipts, so the first Stop
      // writes the missing ones; T367 (#195) binds a held run recorded for the session. Neither is a turn, and a later Stop
      // leaves run.json and the ledger untouched.
      const after = snapshot(root).get("b")!
      expect((JSON.parse(after.run!) as RunState).turn).toBe((JSON.parse(before.run!) as RunState).turn)
      expect((JSON.parse(after.run!) as RunState).status).toBe("budget_limited")
      expect(after.ledger ?? "").not.toContain('"type":"turn"')
      expect((await runTick(JSON.stringify({ hook_event_name: "Stop", session_id: "ses_A" }), { projectRoot: root, env: ENV })).stdout.trim()).toBe(HOLD)
      expect(snapshot(root).get("b")).toEqual(after)
    }
  })
})

describe("every case where the tick holds the session is unknown, never none (T355 AC2, review of #186)", () => {
  test("a goals path that is a file, a goal-store.json that is not JSON or has an unknown key, with a live bound run present", async () => {
    const file = mkdtempSync(join(tmpdir(), "ocg-active-file-"))
    dirs.push(file)
    mkdirSync(join(file, ".cleo"), { recursive: true })
    writeFileSync(join(file, ".cleo", "goals"), "not a directory")
    expect((await agrees(file, "ses_A", "unknown")).reason).toContain("could not read the run store")
    for (const config of ["{not json", JSON.stringify({ goalsDir: ".cleo/goals", extra: 1 })]) {
      const root = project([{ slug: "g", over: BOUND("ses_A") }])
      writeFileSync(join(root, ".cleo", "goal-store.json"), config)
      expect((await agrees(root, "ses_A", "unknown")).reason).toContain("goal-store.json")
    }
  })

  test("an unreadable run.json (a directory, or no read permission) and an unreadable goals directory", async () => {
    const asDir = project([{ slug: "g", over: BOUND("ses_A") }])
    const run = join(asDir, ".cleo", "goals", "g", "run.json")
    rmSync(run)
    mkdirSync(run)
    expect((await agrees(asDir, "ses_A", "unknown")).reason).toContain("could not read the run record for g")
    if (process.getuid?.() !== 0) {
      const noRead = project([{ slug: "g", over: BOUND("ses_A") }])
      chmodSync(join(noRead, ".cleo", "goals", "g", "run.json"), 0o000)
      await agrees(noRead, "ses_A", "unknown")
      chmodSync(join(noRead, ".cleo", "goals", "g", "run.json"), 0o644)
      const noDir = project([{ slug: "g", over: BOUND("ses_A") }])
      const goals = join(noDir, ".cleo", "goals")
      chmodSync(goals, 0o000)
      locked.push(goals)
      await agrees(noDir, "ses_A", "unknown")
    }
  })

  test("a selected run whose goal.yaml cannot be parsed: unknown, naming the run", async () => {
    const root = project([{ slug: "g", over: BOUND("ses_A") }])
    writeFileSync(join(root, ".cleo", "goals", "g", "goal.yaml"), "schema: [")
    const probe = await agrees(root, "ses_A", "unknown")
    expect(probe).toEqual({ state: "unknown", active: false, runId: "run-g", budgetRatio: null, reason: "goal g has no readable contract; the tick holds" })
  })

  test("T377 AC2: the probe's budget comes from the locked snapshot, never an edited goal.yaml; no locked contract is unknown", async () => {
    const lockedText = GOAL("b")
    const editedText = lockedText.replace("budget: {turns: 10}", "budget: {turns: 999}")
    const root = project([{ slug: "b", over: BOUND("ses_A") }])
    const store = new Store(root)
    store.writeContractSnapshot("b", "run-b", parseContract(lockedText, { slug: "b" }).lock, lockedText)
    writeFileSync(store.contractPath("b"), editedText)
    const withSnapshot = await agrees(root, "ses_A", "active", "b")
    expect(withSnapshot.budgetRatio).toBe(0.3)

    const bare = project([{ slug: "nb", over: BOUND("ses_A") }])
    const store2 = new Store(bare)
    writeFileSync(store2.contractPath("nb"), GOAL("nb").replace("budget: {turns: 10}", "budget: {turns: 999}"))
    const without = await agrees(bare, "ses_A", "unknown")
    expect(without.runId).toBe("run-nb")
    expect(without.budgetRatio).toBeNull()
    expect(without.reason).toMatch(/no readable locked contract/)
    expect(without.reason).toMatch(/changed since the run's contract was locked/)
  })
})

describe("the bin and the bundle (T355 AC1)", () => {
  test("ocg active --session <id> --json prints the same object; dist/status.js exports the probe; a deleted working directory is unknown", async () => {
    const root = project([{ slug: "g", over: BOUND("ses_A") }])
    const r = spawnSync("node", [join(ROOT, "dist", "cli.js"), "active", "--session", "ses_A", "--json"], { cwd: root, encoding: "utf8" })
    expect(r.status).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual(activeGoalForSession({ sessionId: "ses_A", root }))
    expect(JSON.parse(r.stdout)).toMatchObject({ state: "active", active: true, runId: "run-g", budgetRatio: 0.3, reason: null })
    const dist = (await import(join(ROOT, "dist", "status.js"))) as typeof import("../../src/cli/status")
    expect(dist.activeGoalForSession({ sessionId: "ses_A", root })).toEqual(JSON.parse(r.stdout))
    expect(spawnSync("node", [join(ROOT, "dist", "cli.js"), "active", "--json"], { cwd: root, encoding: "utf8" }).status).toBe(2)
    const gone = mkdtempSync(join(tmpdir(), "ocg-active-gone-"))
    const deleted = spawnSync("sh", ["-c", `cd ${gone} && rmdir ${gone} && exec node ${join(ROOT, "dist", "cli.js")} active --session ses_A --json`], { encoding: "utf8" })
    expect(existsSync(gone)).toBe(false)
    expect(deleted.status).toBe(0)
    expect(JSON.parse(deleted.stdout)).toMatchObject({ state: "unknown", active: false, runId: null, budgetRatio: null })
  })
})

test("T425: every Stop tick invokes the project's wait revival seam", async () => {
  const root = project([])
  let calls = 0
  await runTick("", {
    projectRoot: root,
    env: ENV,
    revive: (store, env) => {
      calls++
      expect(store.root).toBe(root)
      expect(env.CLEO_HOOK_PROVIDER).toBe("claude-code")
      return []
    },
  })
  expect(calls).toBe(1)
})

test("T425: a revival failure is logged without changing the tick's answer", async () => {
  const root = project([])
  const baseline = await runTick("", { projectRoot: root, env: ENV })
  const logs: string[] = []
  const result = await runTick("", {
    projectRoot: root,
    env: ENV,
    log: (line) => logs.push(line),
    revive: () => { throw new Error("unreadable goal") },
  })
  expect(result.stdout).toBe(baseline.stdout)
  expect(logs.some((line) => line.includes("wait revival failed") && line.includes("unreadable goal"))).toBe(true)
})
