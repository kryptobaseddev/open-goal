import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TICK_DEADLINE_AT, TICK_MAX_DEADLINE_MS, TICK_STALE_VERIFY_MS, tick, tickBudget, tickDeadlineAt, tickDeadlineMs, type TickStore } from "../../src/engine/tick"
import { initialRun, type RunState } from "../../src/engine/state"
import { parseContract } from "../../src/contract/parse"
import type { Contract } from "../../src/contract/types"
import { verifyClaim } from "../../src/verify/pipeline"
import { resetContractProvider } from "../../src/contract/provider"
import { boundedShell, type runShell, type ShellResult } from "../../src/util/shell"

// T212 — CLEO's Stop dispatcher kills the goal tick at its deadline (30 s by
// default, 60 s at most) and treats a killed tick as "no goal". A verification
// whose host checks outlived that deadline died with the tick and left the run
// in `verifying` forever. The tick now learns its deadline from the dispatcher,
// gives each check only the time that remains, and returns a run left in
// `verifying` by one of its own dead ticks to one the agent can continue.

const SLUG = "demo"
const GOAL = `schema: goal/v1\nid: ${SLUG}\ntitle: demo goal\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: s\n    check: {kind: command, run: "slow-check", timeout: 300}\nplan:\n  - {id: S1, title: do it, proves: [C1]}\n`
const contract = parseContract(GOAL, { slug: SLUG }).contract!
// Several kinds of check, in this order: a command that must pass twice, one
// that reads a file, one that searches, and a command that comes last.
const GOAL_MANY = `schema: goal/v1\nid: ${SLUG}\ntitle: many checks\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: s\n    check: {kind: command, run: "twice", runs: 2, timeout: 300}\n  - id: C2\n    statement: s\n    check: {kind: contains, path: "proof.txt", text: "ok"}\n  - id: C3\n    statement: s\n    check: {kind: absent, pattern: "LEAK-ME", paths: ["."]}\n  - id: C4\n    statement: s\n    check: {kind: command, run: "last", timeout: 300}\n`
const MANY = { contract: parseContract(GOAL_MANY, { slug: SLUG }).contract!, text: GOAL_MANY }
const DEMO = { contract, text: GOAL }

const dirs: string[] = []
// T282: verifyClaim loads the installed core into the process-wide memo; leave none behind.
afterAll(() => resetContractProvider())
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

/** A real temp project so the store-root guard sees a goal project. */
function project(): string {
  const root = mkdtempSync(join(tmpdir(), "ocg-tick-deadline-"))
  dirs.push(root)
  mkdirSync(join(root, ".opencode", "goals", SLUG), { recursive: true })
  return root
}

function run(over: Partial<RunState> = {}): RunState {
  const base = initialRun(contract, { sessionID: "ses_x", runId: "r1", lock: "a".repeat(64), now: 1 })
  return { ...base, turn: 4, status: "running", ...over, counters: { noProgress: 0, failures: 0, ...(over.counters ?? {}) } }
}

type Event = Record<string, unknown> & { type: string }

function storeOf(state?: RunState, goal: { contract: Contract; text: string } = DEMO, seed: Event[] = []) {
  const runs = new Map<string, RunState>()
  const events: Event[] = [...seed]
  if (state) runs.set(state.slug, state)
  const store: TickStore = {
    slugs: () => [...runs.keys()],
    readRun: (slug) => runs.get(slug),
    writeRun: (s) => void runs.set(s.slug, { ...s }),
    readContract: (slug) => (runs.has(slug) ? goal : undefined),
    ledger: (_slug, event) => void events.push(event),
    evidence: () => "evidence.json",
  }
  // The ledger read the tick is given alongside the store.
  const recentEvents = (_slug: string, n: number) => events.slice(-n)
  return { store, runs, events, recentEvents }
}

const CLAUDE = { name: "claude" as const, version: null, capabilities: null }
/** Claude Code's Stop always names its session (T457). */
const STOP = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_x" })
const OPENCODE = { name: "opencode" as const, version: "0.13.1", capabilities: ["start"] }
const ok = (ms = 0): ShellResult => ({ exit: 0, stdout: "", stderr: "", timedOut: false, ms })
const BUDGET_RAN_OUT = "the goal tick's time budget ran out"

describe("the tick's deadline is the dispatcher's own rule (T212)", () => {
  test("30 s by default, CLEO_GOAL_TICK_TIMEOUT_MS honoured, never above 60 s, an unusable value falls back", () => {
    expect(tickDeadlineMs({})).toBe(30_000)
    expect(tickDeadlineMs({ CLEO_GOAL_TICK_TIMEOUT_MS: "5000" })).toBe(5000)
    expect(tickDeadlineMs({ CLEO_GOAL_TICK_TIMEOUT_MS: "999999" })).toBe(TICK_MAX_DEADLINE_MS)
    expect(tickDeadlineMs({ CLEO_GOAL_TICK_TIMEOUT_MS: "soon" })).toBe(30_000)
    expect(TICK_MAX_DEADLINE_MS).toBe(60_000)
  })

  test("counted from the process's start, not from the tick's entry; a stated instant is the answer, within the longest deadline a tick can have", () => {
    const origin = 1_000_000
    // The module load and the stdin read ran on the dispatcher's clock too.
    expect(tickDeadlineAt({}, origin, origin)).toBe(origin + 30_000)
    expect(tickDeadlineAt({ CLEO_GOAL_TICK_TIMEOUT_MS: "5000" }, origin, origin)).toBe(origin + 5000)
    // stated by the dispatcher, in epoch ms: that is the answer
    expect(tickDeadlineAt({ [TICK_DEADLINE_AT]: "1002500", CLEO_GOAL_TICK_TIMEOUT_MS: "5000" }, origin, origin)).toBe(1_002_500)
    // …but never before now: a stated instant that has passed leaves nothing to spend
    expect(tickDeadlineAt({ [TICK_DEADLINE_AT]: "999" }, origin, origin)).toBe(origin)
    // …and never beyond the cap from the process's start, however far ahead it claims
    expect(tickDeadlineAt({ [TICK_DEADLINE_AT]: "1e15" }, origin, origin)).toBe(origin + TICK_MAX_DEADLINE_MS)
    expect(tickDeadlineAt({ [TICK_DEADLINE_AT]: "soon" }, origin, origin)).toBe(origin + 30_000)
    expect(TICK_DEADLINE_AT).toBe("CLEO_GOAL_TICK_DEADLINE_MS")
  })

  test("the budget shrinks with time spent, keeps a write margin, and never goes negative", () => {
    let clock = 1000
    const budget = tickBudget(1000 + 30_000, () => clock, 30_000)
    expect(budget.deadlineMs).toBe(30_000)
    expect(budget.remainingMs()).toBe(28_000)
    clock += 10_000
    expect(budget.remainingMs()).toBe(18_000)
    clock += 60_000
    expect(budget.remainingMs()).toBe(0)
  })

  test("a tick told a deadline that is nearly spent gives its checks only what is left of it", async () => {
    const start = 1_000_000
    const clock = start + 7000 // the tick begins 7 s into an 8 s deadline
    const state = run({ claim: { at: 1, turn: 4, summary: "I ran the check", evidence: { C1: "ran" } }, harness: CLAUDE })
    const h = storeOf(state)
    const root = project()
    let ran = 0
    const result = await tick({
      root,
      store: h.store,
      payload: STOP,
      fingerprint: () => "fp",
      now: 10,
      clock: () => clock,
      deadlineAt: start + 8000,
      env: { CLEO_HOOK_PROVIDER: "claude-code", CLEO_GOAL_TICK_TIMEOUT_MS: "8000" },
      verify: (live, goal, text, budget) =>
        verifyClaim(goal, live, {
          root,
          contractText: text,
          shell: boundedShell(
            async () => {
              ran++
              return ok()
            },
            budget.remainingMs,
            () => clock,
          ),
        }),
    })
    // Counted from the tick's entry this check would have had 6 s. It had none.
    expect(ran).toBe(0)
    expect(h.runs.get(SLUG)!.criteria.C1!.detail).toContain(`${BUDGET_RAN_OUT} before this check could start`)
    expect(JSON.parse(result.stdout).decision).toBe("block")
    expect(clock).toBeLessThan(start + 8000)
  })
})

describe("boundedShell: no check outlives the budget (T212)", () => {
  test("a check with time left gets the smaller of its own timeout and the time remaining", async () => {
    const timeouts: Array<number | undefined> = []
    const shell = boundedShell(async (_command, _cwd, timeout) => {
      timeouts.push(timeout)
      return ok()
    }, () => 4000)
    expect(await shell("check", ".", 300)).toEqual(ok())
    expect(timeouts).toEqual([4])
  })

  test("when the budget is spent the check is stopped by name and its command never starts", async () => {
    let started = 0
    const shell = boundedShell(
      async () => {
        started++
        return ok()
      },
      () => 400,
      () => 0,
    )
    const result = await shell("check", ".", 300)
    expect(started).toBe(0)
    expect(result.stopped).toContain(`${BUDGET_RAN_OUT} before this check could start`)
    expect(result.exit).toBeLessThan(0)
    expect(result.timedOut).toBe(false)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("stopped:")
  })

  test("a check cut by the budget reports the budget, not its own 300 s timeout", async () => {
    let clock = 0
    const shell = boundedShell(
      async (_command, _cwd, timeout) => {
        clock = (timeout ?? 0) * 1000
        return { ...ok(), exit: 124, timedOut: true, ms: clock }
      },
      () => 5000 - clock,
      () => clock,
    )
    const result = await shell("check", ".", 300)
    expect(result.stopped).toContain(`${BUDGET_RAN_OUT} while this check was running (it had 5s of its 300s)`)
    expect(result.exit).toBeLessThan(0)
    expect(result.timedOut).toBe(false)
  })

  test("a check that times out on its own clock is reported unchanged", async () => {
    const own: ShellResult = { exit: 124, stdout: "", stderr: "", timedOut: true, ms: 2000 }
    expect(await boundedShell(async () => own, () => 60_000)("check", ".", 2)).toEqual(own)
  })
})

describe("a host check that outlives the tick deadline (T212)", () => {
  test("fails by name inside the deadline: the run is not left verifying, and the agent gets the verdict", async () => {
    const start = 1_000_000
    let clock = start
    const state = run({ claim: { at: 1, turn: 4, summary: "I ran the check", evidence: { C1: "ran" } }, harness: CLAUDE })
    const h = storeOf(state)
    const root = project()
    // A command that uses all the time it is given and then times out, on the test's clock.
    const slowHere: typeof runShell = async (_command, _cwd, timeout) => {
      clock += (timeout ?? 0) * 1000
      return { exit: 124, stdout: "", stderr: "", timedOut: true, ms: clock - start }
    }
    const result = await tick({
      root,
      store: h.store,
      payload: STOP,
      fingerprint: () => "fp",
      now: 10,
      clock: () => clock,
      env: { CLEO_HOOK_PROVIDER: "claude-code", CLEO_GOAL_TICK_TIMEOUT_MS: "8000" },
      // The CLI's own wiring: the real verification over a bounded runner.
      verify: (live, goal, text, budget) => verifyClaim(goal, live, { root, contractText: text, shell: boundedShell(slowHere, budget.remainingMs, () => clock) }),
    })
    // The tick is back before the dispatcher would have killed it.
    expect(clock).toBeLessThan(start + 8000)
    expect(clock).toBeGreaterThan(start) // the check really ran with what was left
    const saved = h.runs.get(SLUG)!
    expect(saved.status).toBe("running")
    expect(saved.claim).toBeUndefined()
    expect(saved.criteria.C1).toMatchObject({ status: "fail", by: "host" })
    expect(saved.criteria.C1!.detail).toContain(`${BUDGET_RAN_OUT} while this check was running`)
    expect(saved.verdict?.passed).toBe(false)
    expect(JSON.parse(result.stdout)).toMatchObject({ decision: "block" })
    expect(result.stdout).toContain("time budget ran out")
    // the tick marks the verification as its own, so a later tick can recognise it if this one dies
    expect(h.events.find((e) => e.type === "verify-start")).toMatchObject({ source: "claim", by: "tick" })
  })

  test("a check that fits in the budget is judged on its own result, as before", async () => {
    const start = 1_000_000
    let clock = start
    const state = run({ claim: { at: 1, turn: 4, summary: "I ran the check", evidence: { C1: "ran" } }, harness: CLAUDE })
    const h = storeOf(state)
    const root = project()
    const quick: typeof runShell = async () => {
      clock += 500
      return ok(500)
    }
    await tick({
      root,
      store: h.store,
      payload: STOP,
      fingerprint: () => "fp",
      now: 10,
      clock: () => clock,
      env: { CLEO_HOOK_PROVIDER: "claude-code" },
      verify: (live, goal, text, budget) => verifyClaim(goal, live, { root, contractText: text, shell: boundedShell(quick, budget.remainingMs, () => clock) }),
    })
    expect(h.runs.get(SLUG)!.criteria.C1).toMatchObject({ status: "pass", by: "host" })
    expect(clock).toBeLessThan(start + 1000)
  })

  test("several checks share one budget: each gets what is left, a repeated check spends it twice, and the last one may get nothing", async () => {
    const start = 1_000_000
    let clock = start
    const claim = { at: 1, turn: 4, summary: "I ran the checks", evidence: { C1: "ran", C2: "wrote proof.txt", C3: "no leak", C4: "ran last" } }
    const h = storeOf(run({ claim, harness: CLAUDE }), MANY)
    const root = project()
    writeFileSync(join(root, "proof.txt"), "ok\n")
    const timeouts: Array<number | undefined> = []
    // Every command costs 2 s of the test's clock, whatever it is given.
    const twoSeconds: typeof runShell = async (_command, _cwd, timeout) => {
      timeouts.push(timeout)
      clock += 2000
      return ok(2000)
    }
    const result = await tick({
      root,
      store: h.store,
      payload: STOP,
      fingerprint: () => "fp",
      now: 10,
      clock: () => clock,
      env: { CLEO_HOOK_PROVIDER: "claude-code", CLEO_GOAL_TICK_TIMEOUT_MS: "8000" },
      verify: (live, goal, text, budget) => verifyClaim(goal, live, { root, contractText: text, shell: boundedShell(twoSeconds, budget.remainingMs, () => clock) }),
    })
    // 8 s deadline less a 2 s margin leaves 6 s: 6 s, then 4 s, then 2 s; the last check has none.
    expect(timeouts).toEqual([6, 4, 2])
    const saved = h.runs.get(SLUG)!
    expect(saved.criteria.C1!.detail).toContain("×2")
    expect(saved.criteria.C1).toMatchObject({ status: "pass" })
    expect(saved.criteria.C2).toMatchObject({ status: "pass" }) // read from the tree, costs nothing
    expect(saved.criteria.C3).toMatchObject({ status: "pass" })
    expect(saved.criteria.C4).toMatchObject({ status: "fail", by: "host" })
    expect(saved.criteria.C4!.detail).toContain(`${BUDGET_RAN_OUT} before this check could start`)
    expect(saved.status).toBe("running")
    expect(clock).toBeLessThan(start + 8000)
    expect(JSON.parse(result.stdout).decision).toBe("block")
  })
})

describe("a run left verifying by a dead tick (T212)", () => {
  const stale = 1 + TICK_STALE_VERIFY_MS + 1
  const leftAlone = async (name: string, state: RunState, seed: Event[], now = stale, withLedger = true) => {
    const h = storeOf(state, DEMO, seed)
    const result = await tick({ root: project(), store: h.store, payload: STOP, fingerprint: () => "fp", now, ...(withLedger ? { recentEvents: h.recentEvents } : {}) })
    expect(h.runs.get(SLUG)!.status, name).toBe("verifying")
    expect(h.events.some((e) => e.type === "verify-interrupted"), name).toBe(false)
    expect(JSON.parse(result.stdout), name).toEqual({ final: false })
  }
  const verifying = (over: Partial<RunState> = {}) => run({ status: "verifying", updatedAt: 1, ...over })
  const tickStarted: Event = { type: "verify-start", source: "claim", turn: 3, by: "tick", revision: 0 }

  test("is returned to running with a verdict that says what happened, and the agent is continued", async () => {
    const state = verifying({ harness: CLAUDE })
    const h = storeOf(state, DEMO, [tickStarted])
    const interruptedTurn = state.turn // the tick increments the turn as it records this one
    const result = await tick({ root: project(), store: h.store, payload: STOP, recentEvents: h.recentEvents, fingerprint: () => "fp", now: stale })
    const saved = h.runs.get(SLUG)!
    expect(saved.status).toBe("running")
    expect(saved.reason).toBe("verification interrupted")
    expect(saved.verdict?.passed).toBe(false)
    expect(saved.verdict?.lines[0]).toContain("Claim again to verify")
    expect(h.events.find((e) => e.type === "verify-interrupted")).toMatchObject({ turn: interruptedTurn, since: 1 })
    expect(result.log.join(" ")).toContain("was left verifying by an earlier tick")
    expect(JSON.parse(result.stdout).decision).toBe("block")
    expect(result.stdout).toContain("the previous verification ended without a verdict")
  })

  // T214 turned the second half of that rule: a run produced by OpenCode is
  // never driven by a tick, since it has its own engine and that engine's own
  // record of the owner's approvals. So no tick verification of such a run is
  // left dead to recover, and a tick leaves it exactly as it finds it.
  test("a run produced by OpenCode is never driven by a tick: it is neither verified nor recovered by one, and nothing of it is touched", async () => {
    const h = storeOf(verifying({ harness: OPENCODE }), DEMO, [tickStarted])
    const before = JSON.stringify(h.runs.get(SLUG))
    const result = await tick({ root: project(), store: h.store, payload: STOP, recentEvents: h.recentEvents, fingerprint: () => "fp", now: stale })
    expect(result.stdout).toBe("") // for this Stop there is no goal
    expect(result.log.join(" ")).toContain(`goal ${SLUG} is driven by OpenCode`)
    expect(JSON.stringify(h.runs.get(SLUG))).toBe(before)
    expect(h.events.some((e) => e.type === "verify-interrupted")).toBe(false)
  })

  test("is left alone when the verification is not a dead tick's", async () => {
    // An owner's Verify in the OpenCode server, for a run another harness produced.
    await leftAlone("an owner's Verify still running", verifying({ harness: CLAUDE }), [{ type: "verify-start", source: "owner", turn: 4 }])
    await leftAlone("no verification on record", verifying({ harness: CLAUDE }), [])
    await leftAlone("a run with no recorded harness and nothing on record", verifying({ harness: undefined }), [])
    await leftAlone("a tick's own verification, still inside the deadline", verifying({ harness: CLAUDE }), [tickStarted], stale - 1000 + 1)
    await leftAlone("a store that cannot show the ledger", verifying({ harness: CLAUDE }), [tickStarted], stale, false)
  })
})
