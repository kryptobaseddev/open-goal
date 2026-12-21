import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TICK_MAX_DEADLINE_MS, TICK_STALE_VERIFY_MS, tick, tickBudget, tickDeadlineMs, type TickStore } from "../../src/engine/tick"
import { initialRun, type RunState } from "../../src/engine/state"
import { parseContract } from "../../src/contract/parse"
import { verifyClaim } from "../../src/verify/pipeline"
import { boundedShell, runShell, type ShellResult } from "../../src/util/shell"

// T212 — CLEO's Stop dispatcher kills the goal tick at its deadline (30 s by
// default, 60 s at most) and treats a killed tick as "no goal". A verification
// whose host checks outlived that deadline died with the tick and left the run
// in `verifying` forever. The tick now learns its deadline by the dispatcher's
// own rule, gives each check only the time that remains, and returns a run left
// in `verifying` to one the agent can continue.

const SLUG = "demo"
const GOAL = `schema: goal/v1\nid: ${SLUG}\ntitle: demo goal\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: s\n    check: {kind: command, run: "slow-check", timeout: 300}\nplan:\n  - {id: S1, title: do it, proves: [C1]}\n`
const contract = parseContract(GOAL, { slug: SLUG }).contract!

const dirs: string[] = []
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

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

function storeOf(state?: RunState) {
  const runs = new Map<string, RunState>()
  const events: Array<Record<string, unknown> & { type: string }> = []
  if (state) runs.set(state.slug, state)
  const store: TickStore = {
    slugs: () => [...runs.keys()],
    readRun: (slug) => runs.get(slug),
    writeRun: (s) => void runs.set(s.slug, { ...s }),
    readContract: (slug) => (runs.has(slug) ? { contract, text: GOAL } : undefined),
    ledger: (_slug, event) => void events.push(event),
    evidence: () => "evidence.json",
  }
  return { store, runs, events }
}

const CLAUDE = { name: "claude" as const, version: null, capabilities: null }
const ok = (ms = 0): ShellResult => ({ exit: 0, stdout: "", stderr: "", timedOut: false, ms })

describe("the tick's deadline is the dispatcher's own rule (T212)", () => {
  test("30 s by default, CLEO_GOAL_TICK_TIMEOUT_MS honoured, never above 60 s, an unusable value falls back", () => {
    expect(tickDeadlineMs({})).toBe(30_000)
    expect(tickDeadlineMs({ CLEO_GOAL_TICK_TIMEOUT_MS: "5000" })).toBe(5000)
    expect(tickDeadlineMs({ CLEO_GOAL_TICK_TIMEOUT_MS: "999999" })).toBe(TICK_MAX_DEADLINE_MS)
    expect(tickDeadlineMs({ CLEO_GOAL_TICK_TIMEOUT_MS: "soon" })).toBe(30_000)
    expect(TICK_MAX_DEADLINE_MS).toBe(60_000)
  })

  test("the budget shrinks with time spent, keeps a write margin, and never goes negative", () => {
    let clock = 1000
    const budget = tickBudget(clock, () => clock, 30_000)
    expect(budget.deadlineMs).toBe(30_000)
    expect(budget.remainingMs()).toBe(28_000)
    clock += 10_000
    expect(budget.remainingMs()).toBe(18_000)
    clock += 60_000
    expect(budget.remainingMs()).toBe(0)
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

  test("when the budget is spent the check fails by name and its command never starts", async () => {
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
    expect(result.exit).toBe(1)
    expect(result.timedOut).toBe(false)
    expect(result.stderr).toContain("the goal tick's time budget ran out before this check could start")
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
    expect(result.exit).toBe(1)
    expect(result.timedOut).toBe(false)
    expect(result.stderr).toContain("the goal tick's time budget ran out while this check was running (it had 5s of its 300s)")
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
    expect(saved.criteria.C1!.detail).toContain("the goal tick's time budget ran out while this check was running")
    expect(saved.verdict?.passed).toBe(false)
    expect(JSON.parse(result.stdout)).toMatchObject({ decision: "block" })
    expect(result.stdout).toContain("time budget ran out")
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
      fingerprint: () => "fp",
      now: 10,
      clock: () => clock,
      env: { CLEO_HOOK_PROVIDER: "claude-code" },
      verify: (live, goal, text, budget) => verifyClaim(goal, live, { root, contractText: text, shell: boundedShell(quick, budget.remainingMs, () => clock) }),
    })
    expect(h.runs.get(SLUG)!.criteria.C1).toMatchObject({ status: "pass", by: "host" })
    expect(clock).toBeLessThan(start + 1000)
  })
})

describe("a run left verifying by a dead tick (T212)", () => {
  test("is returned to running with a verdict that says what happened, and the agent is continued", async () => {
    const state = run({ status: "verifying", updatedAt: 1, harness: CLAUDE })
    const h = storeOf(state)
    const interruptedTurn = state.turn // the tick increments the turn as it records this one
    const result = await tick({ root: project(), store: h.store, fingerprint: () => "fp", now: 1 + TICK_STALE_VERIFY_MS + 1 })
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

  test("is left alone when the verification is still legitimate: an OpenCode run, a run with no recorded harness, or one inside the deadline", async () => {
    const stale = 1 + TICK_STALE_VERIFY_MS + 1
    const cases: Array<{ name: string; state: RunState; now: number }> = [
      { name: "OpenCode run", state: run({ status: "verifying", updatedAt: 1, harness: { name: "opencode", version: "0.13.1", capabilities: ["start"] } }), now: stale },
      { name: "no recorded harness", state: run({ status: "verifying", updatedAt: 1, harness: undefined }), now: stale },
      { name: "still inside the deadline", state: run({ status: "verifying", updatedAt: stale - 1000, harness: CLAUDE }), now: stale },
    ]
    for (const { name, state, now } of cases) {
      const h = storeOf(state)
      const result = await tick({ root: project(), store: h.store, fingerprint: () => "fp", now })
      expect(h.runs.get(SLUG)!.status, name).toBe("verifying")
      expect(h.events.some((e) => e.type === "verify-interrupted"), name).toBe(false)
      expect(JSON.parse(result.stdout), name).toEqual({ final: false })
    }
  })
})
