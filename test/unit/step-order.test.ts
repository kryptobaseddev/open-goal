import { expect, test } from "bun:test"
import { parseContract as bundled } from "../../src/contract/parse"
import { renderTailNote, withWaits, withWaitsLine } from "../../src/contract/provider"
import { heldBy, openCriterion } from "../../src/contract/step-order"
import { initialRun } from "../../src/engine/state"
import { recordClaim } from "../../src/engine/worker-tools"
import { budgetCheckpoint } from "../../src/summary/build"

// T446: `waits_for` of a step: read strictly, and never lost when an installed core parses the contract.
const text = (waits: string) => `schema: goal/v1
id: a
title: a
intent: {verbatim: a}
outcome: a holds
non_goals: [none]
criteria:
  - {id: C1, statement: a holds, check: {kind: file, path: a.txt}}
plan:
  - {id: S1, title: do it, proves: [C1], waits_for: ${waits}}
`
const errors = (waits: string) => bundled(text(waits)).issues.filter((i) => i.level === "error").map((i) => `${i.path}: ${i.message}`)

test("a prerequisite in another goal is read, and one that names nothing is an error", () => {
  expect(bundled(text("[{goal: b, step: S2, run: r1}, {goal: c, step: S1}]")).contract!.plan[0]!.waits_for).toEqual([{ goal: "b", step: "S2", run: "r1" }, { goal: "c", step: "S1" }])
  expect(bundled(text("[{goal: b, step: S2}]")).unread).toBeUndefined()
  expect(errors("[b]")[0]).toContain("plan[0].waits_for[0]: must name a step of another goal")
  expect(errors("[{goal: b}]")).toHaveLength(1)
  expect(errors("[{goal: a, step: S1}]")[0]).toContain("use depends_on")
})

test("a core that does not know the key loses neither the order, nor its errors, nor its line", () => {
  const core = (waits: string) => {
    const result = bundled(text("[]"))
    return withWaits(result, text(waits), {})
  }
  const read = core("[{goal: b, step: S2}]")
  expect(read.contract!.plan[0]!.waits_for).toEqual([{ goal: "b", step: "S2" }])
  expect(core("[b]").contract).toBeUndefined()
  expect(withWaitsLine("Plan:\nContract file: x", read.contract!)).toBe('Plan:\nOrder across goals: S1 comes after S2 of goal "b". Do not start such a step before that is done.\nContract file: x')
})

test("no message names a criterion that waits for another goal as the next work, and a refused claim names the call of its own surface (T453)", () => {
  const contract = bundled(text("[{goal: b, step: S1}]").replace("plan:\n", '  - {id: C2, statement: b holds, check: {kind: file, path: b.txt}}\ninvariants:\n  - {id: I1, statement: i holds, check: {kind: file, path: i.txt}}\nplan:\n') + "  - {id: S2, title: two, proves: [C2]}\n").contract!
  const run = initialRun(contract, { sessionID: "s", runId: "r", lock: "a".repeat(64), now: 1 })
  const held = heldBy(contract, run, () => 'S1 of goal "b" (running)')
  expect(openCriterion(contract, run, held)?.id).toBe("C2")
  const claim = (reportStep?: (step: string) => string) => () => recordClaim({ contractOf: () => contract, held: () => held, persist: () => ({ written: true, revision: 1 }), notice: () => {}, blockerRepeats: 3, ...(reportStep ? { reportStep } : {}) }, run, { summary: "s", evidence: { C1: "x", C2: "x" } })
  expect(claim()).toThrow('(S2) by itself: cleo-goal progress --summary "<changes>" --step S2 --done.')
  expect(claim((step) => `goal_progress ${step}`)).toThrow("(S2) by itself: goal_progress S2.")
  run.criteria.C2 = { status: "pass", by: "host", rejections: 0 }
  run.steps = { S1: "pending", S2: "done" }
  // the invariant is no work to do either
  expect(openCriterion(contract, run, held)).toBeUndefined()
  expect(renderTailNote(run, contract, "wrapup", 1, ".cleo/goals", { tools: false }, held)).toContain("no open criterion can be worked on yet")
  expect(budgetCheckpoint(contract, run, held).next).toContain('Nothing else is open: S1 waits for S1 of goal "b" (running).')
  // without the wait it is the next work again
  expect(openCriterion(contract, run)?.id).toBe("C1")
})
