import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun, setStatus, type RunState } from "../../src/engine/state"
import type { LedgerInput } from "../../src/engine/store"
import { clearBlocker, flagCriterion, recordClaim, recordProgress, reportBlocker, scheduleWait, type WorkerToolHost } from "../../src/engine/worker-tools"
import { M, type EngineMessage } from "../../src/server/messages"

// Pins the five worker-tool bodies as they run today: what each writes on the
// run, the ledger event it announces (name, fields, order), the notice it sends
// and the text it returns. Written from the code moved out of
// src/server/app.ts in T224 (slice 8 of docs/research/app-split-plan.md).

const contract = parseContract(readFileSync(join(import.meta.dir, "..", "fixtures", "valid.goal.yaml"), "utf8")).contract!

function fixture() {
  const state = initialRun(contract, { sessionID: "ses", runId: "r1", lock: "x".repeat(64) })
  setStatus(state, "running")
  state.turn = 2
  const persisted: Array<LedgerInput[] | undefined> = []
  const notices: Array<{ sessionID: string | undefined; message: EngineMessage }> = []
  const host: WorkerToolHost = {
    contractOf: () => contract,
    persist: (_state, options) => { persisted.push(options?.announce); return { written: true, revision: persisted.length } as any },
    notice: (sessionID, message) => { notices.push({ sessionID, message }) },
    blockerRepeats: 3,
  }
  return { state, host, persisted, notices }
}

describe("worker tools (T224)", () => {
  test("recordProgress marks the step, activates the next ready step and announces progress", () => {
    const { state, host, persisted, notices } = fixture()
    const out = recordProgress(host, state, { step: "s1", step_done: true, note: "profiled", next: "fix loadCart" })
    expect(state.steps.S1).toBe("done")
    expect(state.steps.S2).toBe("active")
    expect(state.turnFacts).toMatchObject({ stepsChanged: true, progressRecorded: true, goalCalls: 1 })
    expect(state.progress).toMatchObject({ note: "profiled", next: "fix loadCart", turn: 2 })
    expect(persisted).toEqual([[{ type: "progress", turn: 2, step: "s1", done: true, note: "profiled", next: "fix loadCart" }]])
    expect(notices).toEqual([])
    expect(out).toEqual({ ok: true, recorded: true, status: "running", slug: state.slug, runId: "r1", message: "Recorded. Plan progress does not approve completion criteria." })
  })

  test("recordProgress refuses an unknown plan step before writing", () => {
    const { state, host, persisted } = fixture()
    expect(() => recordProgress(host, state, { step: "S9", note: "x" })).toThrow("unknown plan step S9")
    expect(persisted).toEqual([])
  })

  test("recordClaim needs evidence for every essential criterion, then records the claim", () => {
    const { state, host, persisted } = fixture()
    expect(() => recordClaim(host, state, { summary: "done", evidence: { c1: "ok" } })).toThrow("Give evidence for every essential criterion; missing: C2")
    expect(persisted).toEqual([])
    const out = recordClaim(host, state, { summary: "done", evidence: { c1: "tests pass", c2: "p95=180ms" } })
    expect(state.claim).toMatchObject({ turn: 2, summary: "done", evidence: { C1: "tests pass", C2: "p95=180ms" } })
    expect(state.criteria.C1?.status).toBe("claimed")
    expect(state.criteria.C2?.status).toBe("claimed")
    expect(persisted).toEqual([[{ type: "claim", turn: 2, summary: "done" }]])
    expect(out).toBe("Claim recorded. End your turn now; the host will verify it and either complete the goal or return a verdict.")
  })

  test("reportBlocker counts a repeated key once per turn and keeps the goal live at the repeat limit (T407)", () => {
    const { state, host, persisted } = fixture()
    expect(reportBlocker(host, state, { key: "Missing Stripe Key", reason: "no key", needs: "credential" })).toBe("Blocker noted (1/3). Continue with any work that does not depend on it.")
    expect(reportBlocker(host, state, { key: "missing-stripe-key", reason: "still none" })).toBe("Blocker noted (1/3). Continue with any work that does not depend on it.")
    state.turn = 3
    reportBlocker(host, state, { key: "missing-stripe-key", reason: "still none" })
    state.turn = 4
    expect(reportBlocker(host, state, { key: "missing-stripe-key", reason: "still none" })).toBe(
      "Blocker recorded (3/3): the goal stays live. The host will schedule an unblock turn and ask the lead/peer agents for help. Keep independent work moving, try a workaround, and call goal_unblock when it is resolved.",
    )
    expect(state.blocker).toEqual({ key: "missing-stripe-key", count: 3, reason: "still none", lastTurn: 4, unblocks: 0 })
    expect(persisted.map((events) => events?.[0])).toEqual([
      { type: "block", key: "missing-stripe-key", count: 1, reason: "no key" },
      { type: "block", key: "missing-stripe-key", count: 1, reason: "still none" },
      { type: "block", key: "missing-stripe-key", count: 2, reason: "still none" },
      { type: "block", key: "missing-stripe-key", count: 3, reason: "still none" },
    ])
    expect(clearBlocker(host, state)).toBe('Blocker "missing-stripe-key" cleared. The goal continues toward the outcome; no unblock turns will be scheduled unless a blocker is reported again.')
    expect(state.blocker).toBeUndefined()
    expect(persisted.at(-1)).toEqual([{ type: "unblocked", key: "missing-stripe-key", turn: 4 }])
    expect(clearBlocker(host, state)).toBe("No blocker was recorded on this goal; nothing to clear.")
  })

  test("reportBlocker keeps the count and unblock attempts across repeated calls in one turn and non-consecutive reports (T407 review HIGH)", () => {
    const { state, host } = fixture()
    state.turn = 10
    state.blocker = { key: "missing-stripe-key", count: 3, reason: "no key", lastTurn: 9, unblocks: 4 }
    reportBlocker(host, state, { key: "missing-stripe-key", reason: "still none" })
    expect(state.blocker).toEqual({ key: "missing-stripe-key", count: 4, reason: "still none", lastTurn: 10, unblocks: 4 })
    reportBlocker(host, state, { key: "missing-stripe-key", reason: "still none" })
    expect(state.blocker).toEqual({ key: "missing-stripe-key", count: 4, reason: "still none", lastTurn: 10, unblocks: 4 })
    // A gap of turns without a report keeps the same key's count and attempts; only another key starts fresh.
    state.turn = 13
    reportBlocker(host, state, { key: "missing-stripe-key", reason: "still none" })
    expect(state.blocker).toEqual({ key: "missing-stripe-key", count: 5, reason: "still none", lastTurn: 13, unblocks: 4 })
    reportBlocker(host, state, { key: "another-blocker", reason: "different" })
    expect(state.blocker).toEqual({ key: "another-blocker", count: 1, reason: "different", lastTurn: 13, unblocks: 0 })
  })

  test("flagCriterion stops the run for review, announces the flag and notices the owner", () => {
    const { state, host, persisted, notices } = fixture()
    const out = flagCriterion(host, state, { criterion: "c2", kind: "impossible", reason: "bench needs prod data" })
    expect(state.status).toBe("needs_review")
    expect(state.reason).toBe("C2 flagged impossible: bench needs prod data")
    const flag = state.flags.at(-1)!
    expect(flag).toMatchObject({ criterion: "C2", kind: "impossible", reason: "bench needs prod data" })
    expect(persisted).toEqual([[{ type: "flag", ...flag }]])
    expect(notices).toEqual([{ sessionID: "ses", message: M.needsReview("C2 flagged impossible: bench needs prod data") }])
    expect(out).toBe("Flag recorded; the goal is stopped for the owner's review. End your turn.")
  })

  test("scheduleWait clamps the seconds, sets the wait and activity, announces wait and notices", () => {
    const { state, host, persisted, notices } = fixture()
    const before = Date.now()
    const out = scheduleWait(host, state, { seconds: 5, reason: "CI running" })
    const until = (state.wait as { until: number }).until
    expect(until).toBeGreaterThanOrEqual(before + 10_000)
    expect(state.wait!.reason).toBe("CI running")
    expect(state.activity).toMatchObject({ kind: "waiting", until, detail: "CI running" })
    expect(persisted).toMatchObject([[{ type: "wait", seconds: 10, reason: "CI running", kind: "timer", generation: 1 }]])
    expect(notices).toEqual([{ sessionID: "ses", message: M.goalWait(10, "CI running") }])
    expect(out).toBe("The goal will resume in 10s. End your turn now.")
  })
})
