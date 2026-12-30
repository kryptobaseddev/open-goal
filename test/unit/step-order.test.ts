import { expect, test } from "bun:test"
import { parseContract as bundled } from "../../src/contract/parse"
import { withWaits, withWaitsLine } from "../../src/contract/provider"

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
