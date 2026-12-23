import { describe, expect, test } from "bun:test"
import { parseContract } from "../../src/contract/parse"
import { initialRun, type RunState } from "../../src/engine/state"
import type { Store } from "../../src/engine/store"
import type { GoalSummary } from "../../src/rpc"
import { buildGoalView, listText, statusText, timelineOf, timelineText } from "../../src/server/view"

// T217 — slice 1 of docs/research/app-split-plan.md moved the GoalView builder
// and the /goal status and /goal list text out of app.ts unchanged. These
// expectations were written from the moved code and pin what it does today for
// one fixture run; they do not replace the host suites.

const GOAL = `schema: goal/v1
id: demo
title: demo goal
intent:
  verbatim: "x"
outcome: proof.txt exists and the suite passes
non_goals: [z]
criteria:
  - id: C1
    statement: proof.txt SHALL exist
    check: {kind: file, path: proof.txt}
  - id: C2
    statement: the suite SHALL pass
    check: {kind: command, run: "true"}
invariants:
  - id: I1
    statement: README.md SHALL stay
    check: {kind: file, path: README.md}
plan:
  - id: S1
    title: write proof
  - id: S2
    title: run suite
budget:
  turns: 10
`

const contract = parseContract(GOAL, { slug: "demo" }).contract!
const base = initialRun(contract, { sessionID: "ses_1", runId: "run_1", lock: "lock_1", now: 1_000 })
const state: RunState = {
  ...base,
  status: "needs_review",
  reason: "owner sign-off needed: C2",
  turn: 3,
  updatedAt: 2_000,
  criteria: { ...base.criteria, C1: { status: "pass", rejections: 0, by: "host", at: 1_500 }, C2: { status: "fail", rejections: 1, detail: "x".repeat(500) } },
}
const events = [
  { t: 1_000, type: "start", source: "command" },
  { t: 1_100, type: "admit", turn: 1, kind: "kickoff" },
  { t: 1_200, type: "verdict", passed: false, lines: ["C2 failed: exit 1"] },
  { t: 1_300, type: "note-only", note: "a free-form note" },
]
const store = {
  recent: (slug: string, n: number) => (slug === "demo" && n === 30 ? events : []),
  roots: { goalsRel: ".cleo/goals", archiveRel: ".cleo/goals/.archive" },
} as unknown as Store

describe("server view (T217)", () => {
  test("buildGoalView projects one run into the exact GoalView", () => {
    const view = buildGoalView({ state, contract, timeline: timelineOf(store, state), awaitingUser: true, store })
    expect(view).toEqual({
      slug: "demo",
      title: "demo goal",
      outcome: "proof.txt exists and the suite passes",
      status: "needs_review",
      reason: "owner sign-off needed: C2",
      runId: "run_1",
      sessionID: "ses_1",
      lock: "lock_1",
      target: { key: "live:demo:run_1", lock: "lock_1", runId: "run_1", sessionID: "ses_1" },
      turn: 3,
      timeline: [
        { t: 1_000, kind: "start", text: "run started via command" },
        { t: 1_100, kind: "admit", text: "turn 1 admitted (kickoff)" },
        { t: 1_200, kind: "verdict", text: "verdict failed — C2 failed: exit 1" },
        { t: 1_300, kind: "note-only", text: "note-only: a free-form note" },
      ],
      activeMs: 0,
      activeSince: 1_000,
      usage: { tokens: 0, cost: 0 },
      budget: [{ name: "turns", used: 3, limit: 10 }],
      budgetRatio: 0.3,
      criteria: [
        { id: "C1", statement: "proof.txt SHALL exist", essential: true, invariant: false, kind: "file", status: "pass", by: "host", at: 1_500 },
        { id: "C2", statement: "the suite SHALL pass", essential: true, invariant: false, kind: "command", status: "fail", detail: "x".repeat(400) },
        { id: "I1", statement: "README.md SHALL stay", essential: true, invariant: true, kind: "file", status: "unknown" },
      ],
      steps: [
        { id: "S1", title: "write proof", status: "active" },
        { id: "S2", title: "run suite", status: "pending" },
      ],
      awaitingUser: true,
      actionRequired: "sign-off needed: C2 (/goal approve <C#>)",
      amendments: 0,
      flags: 0,
      updatedAt: 2_000,
      store: { goalsRel: ".cleo/goals", archiveRel: ".cleo/goals/.archive" },
    })
  })

  test("statusText renders the /goal status card", () => {
    const view = buildGoalView({ state, contract, timeline: [], awaitingUser: false, store })
    expect(statusText(view)).toBe(
      ["◎ demo goal — needs_review (owner sign-off needed: C2)", "criteria 1/3 · turn 3", "✓ C1 proof.txt SHALL exist", "✗ C2 the suite SHALL pass", "· I1 README.md SHALL stay"].join("\n"),
    )
  })

  test("listText renders one /goal list line per goal", () => {
    const goals = [
      { slug: "a", status: "running", priority: "high", total: 2, proven: 1 },
      { slug: "b", status: "paused" },
    ] as unknown as GoalSummary[]
    expect(listText(goals)).toBe("a — running [high] (1/2)\nb — paused")
    expect(listText([])).toBe("")
  })

  // T297: a routine flag decided inside the system is seen without being asked.
  test("goal_status reports a decided pass by the decider with its detail, and the three flag events read in the timeline", () => {
    const decided: RunState = {
      ...state,
      status: "running",
      reason: undefined,
      criteria: { ...state.criteria, C2: { status: "pass", by: "decider", at: 1_600, detail: "decided internally by system-one, decision D1, confidence 0.9", rejections: 0 } },
      flags: [{ criterion: "C2", kind: "contradictory", reason: "the pin moved on", at: 1_600 }],
    }
    const view = buildGoalView({ state: decided, contract, timeline: [], awaitingUser: false, store })
    expect(view.criteria[1]).toEqual({ id: "C2", statement: "the suite SHALL pass", essential: true, invariant: false, kind: "command", status: "pass", by: "decider", detail: "decided internally by system-one, decision D1, confidence 0.9", at: 1_600 })
    expect(view.status).toBe("running")
    expect(view.actionRequired).toBeUndefined()
    expect(view.flags).toBe(1)
    const events = [
      { type: "criterion-decided", criterion: "C2", decider: "system-one", decisionId: "D1", confidence: 0.9 },
      { type: "retire-decided", criterion: "C2", reason: "retired by internal decision D2: the tag moved on" },
      { type: "flag-fallback", criterion: "C2", reason: "below-threshold", stage: "routine" },
    ]
    expect(events.map((e) => timelineText(e))).toEqual(["C2 passed by internal decision (system-one, D1)", "retired by internal decision D2: the tag moved on", "flag on C2 goes to the owner: below-threshold at routine"])
    // Review round 2: the /goal status text names the decider, its decision and its confidence durably.
    expect(statusText(view)).toContain("✓ C2 the suite SHALL pass (decided internally by system-one, decision D1, confidence 0.9)")
    expect(statusText(view)).toContain("✓ C1 proof.txt SHALL exist\n") // a host pass reads exactly as before
    // a pass with no recorded detail still carries the label
    const bare = buildGoalView({ state: { ...decided, criteria: { ...decided.criteria, C2: { ...decided.criteria.C2!, detail: undefined } } }, contract, timeline: [], awaitingUser: false, store })
    expect(statusText(bare)).toContain("✓ C2 the suite SHALL pass (decided internally)")
  })

  // T297 AC5: an abort or an archive the decider judged, or did not judge, routine.
  test("the retire path's events read in the timeline: the decision's reason, and why a retire went to the owner", () => {
    expect(timelineText({ type: "retire-decided", action: "abort", decisionId: "D3", reason: "retired by internal decision D3: the outcome was superseded" })).toBe("retired by internal decision D3: the outcome was superseded")
    expect(timelineText({ type: "retire-fallback", action: "abort", answer: "no", reason: "answered-no" })).toBe("abort goes to the owner: answered-no (no)")
    expect(timelineText({ type: "retire-fallback", action: "archive", answer: "undecided", reason: "below-threshold" })).toBe("archive goes to the owner: below-threshold (undecided)")
  })
})
