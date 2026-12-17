// T191: goal_inventory is live-first. A cold recovery once read 1091 lines for
// 10+ goals, 6 of them terminal, when it needed one goal.
import { expect, test } from "bun:test"
import { INVENTORY_LIVE_LIMIT, INVENTORY_SUMMARY_MAX, inventoryDigest } from "../../src/engine/inventory"
import type { GoalSummary } from "../../src/rpc"

const goal = (slug: string, status: string, extra: Partial<GoalSummary> = {}): GoalSummary => ({
  key: `live:${slug}:run_${slug}`, slug, title: `Goal ${slug} ${"long title words ".repeat(20)}`, status, proven: 1, total: 4,
  runId: `run_${slug}`, lock: "f".repeat(64), sessionID: `ses_${slug}`, sessionState: "present", turn: 7,
  terminal: ["complete", "failed", "aborted", "superseded"].includes(status),
  intent: "x".repeat(2000), outcome: "y".repeat(2000), steps: Array.from({ length: 30 }, (_, i) => ({ id: `S${i}`, title: "step ".repeat(20), status: "pending" })),
  meta: { cleo_task: "T1" }, progress: { note: "n".repeat(500), next: "run the next check", at: 1, turn: 7 },
  ...extra,
})

const project = [
  goal("active", "running"), goal("review", "needs_review", { priority: "high" }), goal("stuck", "blocked"), goal("parked", "paused"),
  goal("draft", "draft", { runId: undefined, sessionID: undefined, turn: undefined, progress: undefined, sessionState: "unassigned" }),
  goal("done1", "complete"), goal("done2", "complete"), goal("fail", "failed"), goal("abort", "aborted"), goal("old", "superseded"),
  goal("arch", "complete", { archived: true, key: "archive:arch:run_arch" }),
]

test("default inventory lists live goals with one-line summaries and only counts the 6 terminal ones", () => {
  const out = inventoryDigest(project)
  expect(out.goals.map((g) => g.slug)).toEqual(["active", "review", "stuck", "parked", "draft"])
  expect(out.terminalCount).toBe(6)
  expect("terminal" in out).toBe(false)
  for (const row of out.goals) {
    expect(row.summary).not.toContain("\n")
    expect(row.summary.length).toBeLessThanOrEqual(INVENTORY_SUMMARY_MAX)
    expect(Object.keys(row)).not.toContain("intent")
  }
  // The exact goal_manage target survives the summary.
  expect(out.goals[0]).toMatchObject({ key: "live:active:run_active", status: "running", runId: "run_active", lock: "f".repeat(64), sessionID: "ses_active" })
  expect(out.goals[1].summary).toMatch(/^needs_review \[high\] · 1\/4 proven · turn 7 · Goal review .*… · next: run the next check$/)
  // Bounded: the old full rows for this project were far larger.
  const text = JSON.stringify(out, null, 2)
  expect(text.length).toBeLessThan(4000)
  expect(JSON.stringify({ goals: project }, null, 2).length).toBeGreaterThan(10 * text.length)
})

test("terminal goals are listed only when requested", () => {
  const out = inventoryDigest(project, { includeTerminal: true })
  expect(out.terminalCount).toBe(6)
  expect(out.terminal?.map((g) => g.slug)).toEqual(["done1", "done2", "fail", "abort", "old", "arch"])
  expect(out.goals).toHaveLength(5)
})

test("the live list is capped, with the overflow counted", () => {
  const many = Array.from({ length: INVENTORY_LIVE_LIMIT + 3 }, (_, i) => goal(`g${i}`, "waiting"))
  const out = inventoryDigest(many)
  expect(out.goals).toHaveLength(INVENTORY_LIVE_LIMIT)
  expect(out.moreLive).toBe(3)
  expect(out.hint).toContain(`offset:${INVENTORY_LIVE_LIMIT}`)
  expect(JSON.stringify(out, null, 2).length).toBeLessThan(14000)
  const rest = inventoryDigest(many, { offset: INVENTORY_LIVE_LIMIT })
  expect(rest.goals.map((g) => g.slug)).toEqual([`g${INVENTORY_LIVE_LIMIT}`, `g${INVENTORY_LIVE_LIMIT + 1}`, `g${INVENTORY_LIVE_LIMIT + 2}`])
  expect("moreLive" in rest).toBe(false)
})

test("the terminal:true list is capped the same way", () => {
  const done = Array.from({ length: INVENTORY_LIVE_LIMIT + 4 }, (_, i) => goal(`d${i}`, "complete"))
  const out = inventoryDigest(done, { includeTerminal: true })
  expect(out.terminal).toHaveLength(INVENTORY_LIVE_LIMIT)
  expect(out.moreTerminal).toBe(4)
  expect(out.terminalCount).toBe(INVENTORY_LIVE_LIMIT + 4)
  expect(out.hint).toContain("4 more terminal")
})
