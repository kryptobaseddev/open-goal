import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { goalState, GoalStateError, GOAL_STATE_SCHEMA } from "../../src/cli/goal-state"
import { parseParentRun, parseParentSession, parseProvenance, PROVENANCE_MAX, START_JSON_CODES, splitValueFlags, startRefusal, startSuccess } from "../../src/cli/start-json"
import { adapterFor } from "../../src/engine/harness"
import { admitStart, commitStart, type StartPorts, type StartRefusalCode } from "../../src/engine/start"
import { initialRun, type RunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

// T266 — the machine surface `cleo goal start` reads: every refusal admission
// or the commit can return carries a stable code of its kind, and every code
// maps to one row of the bin's table; `status --json <slug>` answers in one
// stable shape for a live, finished or missing goal, and writes nothing.

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const goal = (criteria: string, extra = "", words = { intent: "v", outcome: "o" }) => `schema: goal/v1
id: g
title: probe
intent:
  verbatim: ${words.intent}
outcome: ${words.outcome}
non_goals: [x]
${extra}verification:
  mode: host
criteria:
${criteria}
`
const FILE = '  - id: C3\n    statement: a file exists\n    check: {kind: file, path: "proof.txt"}\n'
const HUMAN = '  - id: C2\n    statement: only the owner can prove this\n    check: {kind: human, ask: "Did the owner review it?"}\n'
const UNRUNNABLE = '  - id: C1\n    statement: a check whose command does not exist\n    check: {kind: command, run: "nosuchcmd__ --flag"}\n'
const env = { ...(process.env as Record<string, string>), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t.invalid" }

function project(text = goal(FILE)) {
  const root = mkdtempSync(join(tmpdir(), "og-start-json-"))
  dirs.push(root)
  writeFileSync(join(root, "README.md"), "# start\n")
  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe", env })
  git("init", "-q", "-b", "main")
  git("add", ".")
  git("commit", "-q", "-m", "seed")
  const store = new Store(root)
  const writeGoal = (name: string, body: string) => {
    mkdirSync(store.dir(name), { recursive: true })
    writeFileSync(store.contractPath(name), body)
  }
  writeGoal("g", text)
  const ports = (): StartPorts & { runs: Map<string, RunState> } => ({ root, runs: new Map<string, RunState>(), store, cache: new Map() })
  const runOnDisk = (name: string, over: Partial<RunState> = {}) => {
    const contract = store.readContract(name)!
    const state = { ...initialRun(contract.contract!, { sessionID: "ses_other", runId: "run_other", lock: contract.lock, commit: "deadbeef", now: 1 }), ...over }
    expect(store.writeRun(state, { replace: true }).written).toBe(true)
    return state
  }
  return { root, store, ports, writeGoal, runOnDisk }
}

const ask = (ports: StartPorts, over: Partial<Parameters<typeof admitStart>[1]> = {}) =>
  admitStart(ports, { slug: "g", sessionID: "ses_worker", source: "command", adapter: adapterFor("claude"), ...over })

const seen = new Set<StartRefusalCode>()
/** The code of a refused admission or commit; fails the test if it was not refused. */
const codeOf = (result: { ok: true } | { ok: false; code: StartRefusalCode; reason: string }): StartRefusalCode | undefined => {
  expect(result.ok).toBe(false)
  if (result.ok) return undefined
  expect(result.reason.length).toBeGreaterThan(0)
  // every code an admission returns is a row of the bin's table, and its JSON is exactly {ok, code, reason}
  expect(START_JSON_CODES[result.code]).toBeDefined()
  expect(Object.keys(startRefusal(result.code, result.reason).body)).toEqual(["ok", "code", "reason"])
  seen.add(result.code)
  return result.code
}

describe("every refusal of a start carries the code of its kind (T266)", () => {
  test("E_SLUG: a slug that is not a goal id", async () => {
    expect(codeOf(await ask(project().ports(), { slug: "../outside" }))).toBe("E_SLUG")
  })

  test("E_SESSION_BUSY: the session already owns a live run, held by the caller or found on disk", async () => {
    const p = project()
    p.writeGoal("h", goal(FILE).replace("id: g", "id: h"))
    const held = p.ports()
    held.runs.set("ses_worker", initialRun(p.store.readContract("h")!.contract!, { sessionID: "ses_worker", runId: "r_h", lock: "l", now: 1 }))
    expect(codeOf(await ask(held))).toBe("E_SESSION_BUSY")
    p.runOnDisk("h", { sessionID: "ses_worker" })
    expect(codeOf(await ask(p.ports()))).toBe("E_SESSION_BUSY")
  })

  test("E_GOAL_LIVE: the goal is live in another session, at admission and at the commit", async () => {
    const p = project()
    const admitted = await ask(p.ports())
    expect(admitted.ok).toBe(true)
    if (!admitted.ok) return
    p.runOnDisk("g", { sessionID: "ses_claude" })
    expect(codeOf(await ask(p.ports(), { sessionID: "ses_opencode" }))).toBe("E_GOAL_LIVE")
    expect(codeOf(commitStart(p.ports(), admitted, { sessionID: "ses_worker", source: "command" }))).toBe("E_GOAL_LIVE")
  })

  test("E_CONTRACT: no goal.yaml, or one that is invalid", async () => {
    const p = project()
    expect(codeOf(await ask(p.ports(), { slug: "nowhere" }))).toBe("E_CONTRACT")
    p.writeGoal("broken", "schema: goal/v1\nid: broken\ntitle: no outcome\n")
    expect(codeOf(await ask(p.ports(), { slug: "broken" }))).toBe("E_CONTRACT")
  })

  test("E_LOCK: the contract changed since its launch review", async () => {
    expect(codeOf(await ask(project().ports(), { expectedLock: "0".repeat(64) }))).toBe("E_LOCK")
  })

  test("E_TRIAGE: the same work is already in flight", async () => {
    const words = { intent: "make the login stop timing out on slow networks", outcome: "the login request completes in under two seconds" }
    const p = project(goal(FILE, "", words))
    p.writeGoal("twin", goal(FILE, "", words).replace("id: g", "id: twin"))
    p.runOnDisk("twin", { status: "running", sessionID: "ses_twin" })
    expect(codeOf(await ask(p.ports()))).toBe("E_TRIAGE")
  })

  test("E_CAPABILITY: the contract needs what this harness cannot provide", async () => {
    expect(codeOf(await ask(project(goal(FILE + HUMAN)).ports()))).toBe("E_CAPABILITY")
  })

  test("E_SUPERSEDES: a supersedes pointer to nothing", async () => {
    expect(codeOf(await ask(project(goal(FILE, "supersedes: nowhere@0123\n")).ports()))).toBe("E_SUPERSEDES")
  })

  test("E_WORKSPACE: a workspace that is not a git work-tree root", async () => {
    const p = project(goal(FILE, "workspace: sub\n"))
    mkdirSync(join(p.root, "sub"))
    expect(codeOf(await ask(p.ports()))).toBe("E_WORKSPACE")
  })

  test("E_REHEARSAL: a command check that cannot run at all", async () => {
    expect(codeOf(await ask(project(goal(UNRUNNABLE)).ports()))).toBe("E_REHEARSAL")
  })

  test("E_INTERRUPTED: the caller went away during admission", async () => {
    expect(codeOf(await ask(project().ports(), { interrupted: () => true }))).toBe("E_INTERRUPTED")
  })

  test("E_WRITE_REFUSED: the run record on disk is a newer generation", async () => {
    const p = project()
    const admitted = await ask(p.ports())
    if (!admitted.ok) throw new Error("not admitted")
    const refusing: StartPorts = { ...p.ports(), store: Object.assign(Object.create(p.store) as StartPorts["store"], { writeRun: () => ({ written: false, journalled: true }) as never }) }
    expect(codeOf(commitStart(refusing, admitted, { sessionID: "ses_worker", source: "command" }))).toBe("E_WRITE_REFUSED")
  })

  test("E_PARENT_RUN: --parent-run that is not a running goal the parent session drives (T398)", async () => {
    expect(codeOf(await ask(project().ports(), { parentSessionID: "ses_lead", parentRunId: "run_nope" }))).toBe("E_PARENT_RUN")
  })

  test("every code of the table is one some refusal returns, or the bin's own (usage, internal), each with its exit", () => {
    const bin = ["E_USAGE", "E_STATE_CORRUPT", "E_INTERNAL"]
    expect([...seen, ...bin].sort()).toEqual(Object.keys(START_JSON_CODES).sort())
    expect(startRefusal("E_USAGE", "usage").exit).toBe(2)
    for (const code of seen) expect(startRefusal(code, "r")).toEqual({ body: { ok: false, code, reason: "r" }, exit: 1 })
  })

  test("the success line is exactly {ok, runId, slug, harness, lock}", () => {
    const body = startSuccess("g", "run_1", "claude", "abc")
    expect(JSON.stringify(body)).toBe('{"ok":true,"runId":"run_1","slug":"g","harness":"claude","lock":"abc"}')
  })
})

/** Every file under root with its bytes and mtime: a read that wrote anything changes this. */
const snapshot = (root: string): string => {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, e.name)
      if (e.name === ".git") continue
      if (e.isDirectory()) walk(path)
      else out.push(`${path}:${statSync(path).mtimeMs}:${readFileSync(path, "utf8").length}`)
    }
  }
  walk(root)
  return out.sort().join("\n")
}

const KEYS = ["schema", "slug", "state", "status", "runId", "lock", "harness", "turn", "lastTick", "holds", "steps", "progress", "title", "proven", "total", "updatedAt"]

describe("start parent session (T263)", () => {
  test("--parent names the launching lead, --flag=value splits, else CLEO_SESSION_ID falls back; invalid or repeated --parent is refused", () => {
    expect(parseParentSession(["--parent", "ses_lead"])).toEqual({ ok: true, parentSessionID: "ses_lead" })
    expect(parseParentSession(splitValueFlags(["--parent=ses_lead"]))).toEqual({ ok: true, parentSessionID: "ses_lead" })
    expect(parseParentSession([], { CLEO_SESSION_ID: "ses_env" })).toEqual({ ok: true, parentSessionID: "ses_env" })
    expect(parseParentSession(["--parent", "ses_flag"], { CLEO_SESSION_ID: "ses_env" })).toEqual({ ok: true, parentSessionID: "ses_flag" })
    expect(parseParentSession(["--parent", ""], { CLEO_SESSION_ID: "ses_env" })).toEqual({ ok: true, parentSessionID: "ses_env" })
    expect(parseParentSession(["--parent", ""])).toEqual({ ok: true })
    expect(parseParentSession([], { CLEO_SESSION_ID: "a\nb" })).toEqual({ ok: true })
    expect(parseParentSession(["--parent", "a\nb"])).toEqual({ ok: false, reason: expect.stringContaining("--parent must be a single line") })
    expect(parseParentSession(["--parent", "ses_a", "--parent", "ses_b"])).toEqual({ ok: false, reason: "--parent is given more than once" })
    expect(parseParentSession(["--parent"])).toEqual({ ok: false, reason: "--parent needs a value" })
    expect(parseParentSession(["--parent", "--json"])).toEqual({ ok: false, reason: "--parent needs a value" })
  })

  test("round 2: a CLEO session id fallback naming the started session itself is ignored, and a lead's CLEO session id resolves to its host session id", () => {
    // the caller's own CLEO session id is never its parent
    expect(parseParentSession([], { CLEO_SESSION_ID: "ses_worker" }, "ses_worker")).toEqual({ ok: true })
    expect(parseParentSession([], { CLEO_SESSION_ID: "ses_worker", OPENCODE_SESSION_ID: "ses_worker" }, "ses_worker")).toEqual({ ok: true })
    // a lead named only by its CLEO session id resolves to its host session id (what the lineage store records)
    expect(parseParentSession([], { CLEO_SESSION_ID: "ses_cleo", OPENCODE_SESSION_ID: "ses_host" }, "ses_worker")).toEqual({ ok: true, parentSessionID: "ses_host" })
    expect(parseParentSession(["--parent", "ses_cleo"], { CLEO_SESSION_ID: "ses_cleo", OPENCODE_SESSION_ID: "ses_host" }, "ses_worker")).toEqual({ ok: true, parentSessionID: "ses_host" })
    expect(parseParentSession(["--parent", "ses_host"], { CLEO_SESSION_ID: "ses_cleo", OPENCODE_SESSION_ID: "ses_host" }, "ses_worker")).toEqual({ ok: true, parentSessionID: "ses_host" })
    // with no host session variable the CLEO id stays, and another session's id is never translated
    expect(parseParentSession(["--parent", "ses_cleo"], { CLEO_SESSION_ID: "ses_cleo" }, "ses_worker")).toEqual({ ok: true, parentSessionID: "ses_cleo" })
    expect(parseParentSession(["--parent", "ses_other"], { CLEO_SESSION_ID: "ses_cleo", OPENCODE_SESSION_ID: "ses_host" }, "ses_worker")).toEqual({ ok: true, parentSessionID: "ses_other" })
  })

  test("round 3: nested host shells keep the CLEO id when host sessions are ambiguous, translate only on one unambiguous host session, and any host var naming the started session drops the parent", () => {
    // Codex launched from a Claude shell, as lead: two distinct host ids (Claude ancestor + Codex lead) -> keep CLEO id
    const nestedLead = { CLEO_SESSION_ID: "ses_cleo_lead", CLAUDE_CODE_SESSION_ID: "ses_claude_ancestor", CODEX_THREAD_ID: "ses_codex_lead" }
    expect(parseParentSession(["--parent", "ses_cleo_lead"], nestedLead, "ses_worker")).toEqual({ ok: true, parentSessionID: "ses_cleo_lead" })
    expect(parseParentSession([], nestedLead, "ses_worker")).toEqual({ ok: true, parentSessionID: "ses_cleo_lead" })
    // Codex from a Claude shell as a self-start: CODEX_THREAD_ID names the started session -> no parent at all
    expect(parseParentSession(["--session", "ses_codex_lead"], nestedLead, "ses_codex_lead")).toEqual({ ok: true })
    expect(parseParentSession(["--parent", "ses_claude_ancestor"], { ...nestedLead, CODEX_THREAD_ID: "ses_codex_lead" }, "ses_codex_lead")).toEqual({ ok: true })
    // Claude lead with an inherited OPENCODE_SESSION_ID: two distinct host ids -> keep CLEO id, never the OpenCode session
    const inherited = { CLEO_SESSION_ID: "ses_cleo_lead", CLAUDE_CODE_SESSION_ID: "ses_claude_lead", OPENCODE_SESSION_ID: "ses_opencode_inherited" }
    expect(parseParentSession(["--parent", "ses_cleo_lead"], inherited, "ses_worker")).toEqual({ ok: true, parentSessionID: "ses_cleo_lead" })
    expect(parseParentSession([], inherited, "ses_worker")).toEqual({ ok: true, parentSessionID: "ses_cleo_lead" })
    // unambiguous: exactly one host session (or several vars naming the same one) translates the CLEO id
    expect(parseParentSession([], { CLEO_SESSION_ID: "ses_cleo_lead", CLAUDE_CODE_SESSION_ID: "ses_claude_lead" }, "ses_worker")).toEqual({ ok: true, parentSessionID: "ses_claude_lead" })
    expect(parseParentSession([], { CLEO_SESSION_ID: "ses_cleo_lead", CLAUDE_SESSION_ID: "ses_claude_lead", CLAUDE_CODE_SESSION_ID: "ses_claude_lead" }, "ses_worker")).toEqual({ ok: true, parentSessionID: "ses_claude_lead" })
    // any single host variable naming the started session drops the parent
    expect(parseParentSession([], { CLEO_SESSION_ID: "ses_cleo_self", CLAUDE_CODE_SESSION_ID: "ses_worker" }, "ses_worker")).toEqual({ ok: true })
    expect(parseParentSession([], { CLEO_SESSION_ID: "ses_cleo_self", OPENCODE_SESSION_ID: "ses_worker" }, "ses_worker")).toEqual({ ok: true })
  })

  test("round 2: the shared admission guard drops a self parent on both paths and keeps a real parent", async () => {
    const p = project()
    const self = await ask(p.ports(), { parentSessionID: "ses_worker" })
    expect(self.ok).toBe(true)
    if (!self.ok) return
    expect(self.state.parentSessionID).toBeUndefined()
    expect(commitStart(p.ports(), self, { sessionID: "ses_worker", source: "command" }).ok).toBe(true)
    const runSelf = p.store.readRun("g")!
    expect("parentSessionID" in runSelf).toBe(false)
    expect(p.store.recent("g", 100).find((e) => e.type === "start")?.parentSessionID).toBeUndefined()

    const p2 = project()
    const real = await ask(p2.ports(), { parentSessionID: "ses_lead" })
    expect(real.ok).toBe(true)
    if (real.ok) expect(real.state.parentSessionID).toBe("ses_lead")
  })
})

describe("ocg status --json <slug>: open-goal.status/v1, read-only (T266)", () => {
  test("a missing goal, and a goal with only a draft contract", () => {
    const p = project()
    const before = snapshot(p.root)
    const missing = goalState(p.store, "nowhere")
    expect(Object.keys(missing)).toEqual(KEYS)
    expect(missing).toEqual({ schema: GOAL_STATE_SCHEMA, slug: "nowhere", state: "missing", status: null, runId: null, lock: null, harness: null, turn: null, lastTick: null, holds: [], steps: [], progress: null, title: null, proven: null, total: null, updatedAt: null })
    expect(goalState(p.store, "g")).toMatchObject({ state: "missing", status: "draft", runId: null })
    expect(snapshot(p.root)).toBe(before)
  })

  test("a live goal: its run, lock, harness, last tick of this run, and what holds it", async () => {
    const p = project()
    const admitted = await ask(p.ports())
    if (!admitted.ok) throw new Error("not admitted")
    // a predecessor run's tick, before this run's start, never counts
    p.store.ledger("g", { type: "turn", turn: 9, kind: "tick" })
    expect(commitStart(p.ports(), admitted, { sessionID: "ses_worker", source: "command" }).ok).toBe(true)
    expect(goalState(p.store, "g").lastTick).toBeNull()
    p.store.ledger("g", { type: "turn", turn: 1, kind: "tick", t: 5000 })
    p.store.ledger("g", { type: "turn", turn: 2, kind: "opencode" })
    const run = p.store.readRun("g")!
    run.turn = 2
    run.blocker = { key: "k", count: 2, reason: "stuck", lastTurn: 2 }
    run.wait = { until: 9000, reason: "ci" }
    run.pending = { messageID: "m", turn: 2, at: 7000, kind: "continue" }
    expect(p.store.writeRun(run).written).toBe(true)
    const before = snapshot(p.root)
    const live = goalState(p.store, "g")
    expect(Object.keys(live)).toEqual([...KEYS, "bound", "session", "stopHook"])
    expect(live).toMatchObject({
      schema: "open-goal.status/v1",
      slug: "g",
      state: "live",
      status: "running",
      runId: admitted.state.runId,
      lock: admitted.lock,
      harness: "claude",
      turn: 2,
      lastTick: { at: 5000, turn: 1 },
      holds: [
        { kind: "blocker", reason: "stuck", count: 2, needs: null },
        { kind: "wait", reason: "ci", until: 9000 },
        { kind: "pending", reason: "continue", since: 7000 },
      ],
    })
    expect(typeof live.updatedAt).toBe("number")
    expect(snapshot(p.root)).toBe(before)
  })

  test("a finished goal, in the store and once archived", async () => {
    const p = project()
    const admitted = await ask(p.ports())
    if (!admitted.ok) throw new Error("not admitted")
    expect(commitStart(p.ports(), admitted, { sessionID: "ses_worker", source: "command" }).ok).toBe(true)
    p.store.ledger("g", { type: "turn", turn: 1, kind: "tick", t: 6000 })
    const run = p.store.readRun("g")!
    run.blocker = { key: "k", count: 1, reason: "old", lastTurn: 1 }
    expect(p.store.writeRun({ ...run, status: "complete" }).written).toBe(true)
    const finished = goalState(p.store, "g")
    expect(finished).toMatchObject({ state: "finished", status: "complete", runId: admitted.state.runId, lastTick: { at: 6000, turn: 1 }, holds: [] })
    p.store.archive("g")
    const before = snapshot(p.root)
    expect(goalState(p.store, "g")).toEqual(finished)
    expect(snapshot(p.root)).toBe(before)
  })

  test("a run with no start line of its own shows no tick, and an archived run is finished whatever its status said", () => {
    const p = project()
    const contract = p.store.readContract("g")!
    // a run written with no start event (a predecessor's tick is all the ledger holds)
    p.store.ledger("g", { type: "turn", turn: 4, kind: "tick", t: 4000 })
    const run = initialRun(contract.contract!, { sessionID: "ses_x", runId: "run_nostart", lock: contract.lock, now: 1 })
    run.blocker = { key: "k", count: 1, reason: "stuck", lastTurn: 0 }
    expect(p.store.writeRun(run).written).toBe(true)
    expect(goalState(p.store, "g")).toMatchObject({ state: "live", runId: "run_nostart", lastTick: null, holds: [{ kind: "blocker" }] })
    // archived while still running: finished, and nothing holds it any more
    p.store.archive("g")
    expect(goalState(p.store, "g")).toMatchObject({ state: "finished", status: "running", lastTick: null, holds: [] })
  })

  test("a slug that is a path is refused before the store is touched, as E_STATUS", () => {
    const thrown = (() => { try { goalState(project().store, "../outside") } catch (e) { return e } })()
    expect(thrown).toBeInstanceOf(GoalStateError)
    expect(thrown).toMatchObject({ code: "E_STATUS", message: expect.stringContaining("is not a goal id") })
  })

  test("a run.json that is there but unreadable is E_STATE_CORRUPT, never missing or draft", () => {
    const p = project()
    const codeFor = () => { try { goalState(p.store, "g"); return "answered" } catch (e) { return e instanceof GoalStateError ? e.code : "other" } }
    writeFileSync(join(p.store.dir("g"), "run.json"), "{ torn")
    expect(codeFor()).toBe("E_STATE_CORRUPT")
    writeFileSync(join(p.store.dir("g"), "run.json"), '{"version":1,"slug":"g","slug":"h"}')
    expect(codeFor()).toBe("E_STATE_CORRUPT")
    writeFileSync(join(p.store.dir("g"), "run.json"), '{"version":2}')
    expect(codeFor()).toBe("E_STATE_CORRUPT")
    // T275: version 1 but none of the fields status/v1 reports
    writeFileSync(join(p.store.dir("g"), "run.json"), '{"version":1}')
    expect(codeFor()).toBe("E_STATE_CORRUPT")
    expect(() => goalState(p.store, "g")).toThrow("lacks runId, lock, status, turn, updatedAt")
  })

  test("T275: a ledger line that is JSON null (or another non-object) is skipped like a torn line", async () => {
    const p = project()
    const admitted = await ask(p.ports())
    if (!admitted.ok) throw new Error("not admitted")
    expect(commitStart(p.ports(), admitted, { sessionID: "ses_worker", source: "command" }).ok).toBe(true)
    p.store.ledger("g", { type: "turn", turn: 1, kind: "tick", t: 5000 })
    const ledger = join(p.store.locate("g"), "ledger.jsonl")
    writeFileSync(ledger, `${readFileSync(ledger, "utf8")}null\n7\n"x"\n{ torn\n`)
    expect(goalState(p.store, "g")).toMatchObject({ state: "live", runId: admitted.state.runId, lastTick: { at: 5000, turn: 1 } })
  })
})

// T277 (CLEO decision D001): a start says who made it, for whom, under which
// delegation and from where, verbatim, on the run, its start line, the --json
// success line and status --json.
const PROV = { actor: "open-goal-lead", onBehalfOf: "owner", delegation: "D001", source: "cleo goal start" }
const PROV_ARGS = ["--source", PROV.source, "g", "--delegation", PROV.delegation, "--session", "ses_worker", "--on-behalf-of", PROV.onBehalfOf, "--json", "--actor", PROV.actor]

describe("start provenance (T277)", () => {
  test("the four flags parse in any order among the others, verbatim; none gives no provenance", () => {
    expect(parseProvenance(PROV_ARGS)).toEqual({ ok: true, provenance: PROV })
    expect(parseProvenance(["g", "--session", "s", "--json"])).toEqual({ ok: true })
    expect(parseProvenance(["--actor", "a b -c"])).toEqual({ ok: true, provenance: { actor: "a b -c" } })
    expect(parseProvenance(["--source", "x".repeat(PROVENANCE_MAX)]).ok).toBe(true)
  })

  test("each refusal: a missing value, a flag for a value, a repeat, empty, too long, more than one line, a control character", () => {
    const refused = (args: string[], says: string) => expect(parseProvenance(args)).toEqual({ ok: false, reason: expect.stringContaining(says) })
    refused(["--actor"], "--actor needs a value")
    refused(["--on-behalf-of", "--json"], "--on-behalf-of needs a value")
    refused(["--delegation", "a", "--delegation", "b"], "--delegation is given more than once")
    refused(["--source", "   "], "--source must be a single line")
    refused(["--actor", "x".repeat(PROVENANCE_MAX + 1)], "--actor must be a single line")
    refused(["--actor", "a\nb"], "--actor must be a single line")
    refused(["--delegation", "a\tb"], "--delegation must be a single line")
    refused(["--source", "a\u0000"], "--source must be a single line")
  })

  test("T281: an empty value is absent; actor and agent fall back to CLEO_SESSION_ID and CLEO_AGENT_ID; a flag wins", () => {
    const env = { CLEO_SESSION_ID: "ses_env", CLEO_AGENT_ID: "agent-env" }
    expect(parseProvenance(["--actor", ""])).toEqual({ ok: true })
    expect(parseProvenance(["--actor", "", "--source", ""], env)).toEqual({ ok: true, provenance: { actor: "ses_env", agent: "agent-env" } })
    expect(parseProvenance(["--actor", "lead", "--agent", "worker"], env)).toEqual({ ok: true, provenance: { actor: "lead", agent: "worker" } })
    expect(parseProvenance([], { CLEO_SESSION_ID: "", CLEO_AGENT_ID: "a\nb" })).toEqual({ ok: true })
    expect(parseProvenance(["--actor", "", "--actor", "x"])).toEqual({ ok: false, reason: "--actor is given more than once" })
  })

  test("T281: --flag=value is split for every start value flag, so each form parses or is refused, never ignored", () => {
    const args = splitValueFlags(["g", "--session=ses_worker", "--actor=lead", "--agent=worker", "--on-behalf-of=owner", "--delegation=D001", "--source=a=b", "--json", "--other=x"])
    expect(args).toEqual(["g", "--session", "ses_worker", "--actor", "lead", "--agent", "worker", "--on-behalf-of", "owner", "--delegation", "D001", "--source", "a=b", "--json", "--other=x"])
    expect(parseProvenance(args)).toEqual({ ok: true, provenance: { actor: "lead", agent: "worker", onBehalfOf: "owner", delegation: "D001", source: "a=b" } })
    expect(parseProvenance(splitValueFlags(["--actor=", "--agent="]), { CLEO_SESSION_ID: "ses_env" })).toEqual({ ok: true, provenance: { actor: "ses_env" } })
    expect(parseProvenance(splitValueFlags(["--actor=a", "--actor", "b"]))).toEqual({ ok: false, reason: "--actor is given more than once" })
    expect(parseProvenance(splitValueFlags(["--source=a\nb"]))).toEqual({ ok: false, reason: expect.stringContaining("--source must be a single line") })
  })

  test("commitStart records it on the run and on the start line; the --json success line echoes it last", async () => {
    const p = project()
    const admitted = await ask(p.ports())
    if (!admitted.ok) throw new Error("not admitted")
    expect(commitStart(p.ports(), admitted, { sessionID: "ses_worker", source: "command", provenance: PROV }).ok).toBe(true)
    expect(p.store.readRun("g")!.provenance).toEqual(PROV)
    const start = p.store.recent("g", 100).find((e) => e.type === "start")!
    expect(start.provenance).toEqual(PROV)
    expect(Object.keys(startSuccess("g", "run_1", "claude", "abc", PROV))).toEqual(["ok", "runId", "slug", "harness", "lock", "provenance"])
    expect(startSuccess("g", "run_1", "claude", "abc", PROV).provenance).toEqual(PROV)
  })

  test("status --json carries it as an additive key, and a start without it records and shows none", async () => {
    const p = project()
    const admitted = await ask(p.ports())
    if (!admitted.ok) throw new Error("not admitted")
    expect(commitStart(p.ports(), admitted, { sessionID: "ses_worker", source: "command", provenance: { actor: "lead" } }).ok).toBe(true)
    const state = goalState(p.store, "g")
    expect(Object.keys(state)).toEqual([...KEYS, "provenance", "bound", "session", "stopHook"])
    expect(state.provenance).toEqual({ actor: "lead" })
    const q = project()
    const plain = await ask(q.ports())
    if (!plain.ok) throw new Error("not admitted")
    expect(commitStart(q.ports(), plain, { sessionID: "ses_worker", source: "command" }).ok).toBe(true)
    expect(q.store.readRun("g")!.provenance).toBeUndefined()
    expect(q.store.recent("g", 100).find((e) => e.type === "start")!.provenance).toBeUndefined()
    expect(Object.keys(goalState(q.store, "g"))).toEqual([...KEYS, "bound", "session", "stopHook"])
  })
})

test("T398: --parent-run is a run id given at most once, in either flag form", () => {
  expect(parseParentRun(splitValueFlags(["g", "--parent-run=run_abc"]))).toEqual({ ok: true, parentRunId: "run_abc" })
  expect(parseParentRun(["g", "--parent-run", "run_abc"])).toEqual({ ok: true, parentRunId: "run_abc" })
  expect(parseParentRun(["g"])).toEqual({ ok: true })
  for (const bad of [["--parent-run"], ["--parent-run", ""], ["--parent-run", "a b"], ["--parent-run", "r1", "--parent-run", "r2"]]) expect(parseParentRun(bad).ok).toBe(false)
})
