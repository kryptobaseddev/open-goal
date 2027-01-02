import { expect, test } from "bun:test"
import { ownerStall, ownerStallRule } from "../../src/engine/owner-stall"

// T444: only the owner's own rule makes a stall wait for the owner; the written-out defaults of a generated contract do not.

const FULL = { questions: "defer", on_user_message: "steer", on_interrupt: "pause", amend: [], on_stall: "pause" }

test("on_stall: pause the owner wrote, or level: conservative, is the rule; the full set of defaults and no block are not", () => {
  expect([ownerStallRule({ on_stall: "pause" }), ownerStallRule({ level: "conservative" }), ownerStallRule({ level: "conservative", on_stall: "continue" })]).toEqual([true, true, true])
  expect([ownerStallRule(FULL), ownerStallRule(undefined), ownerStallRule({}), ownerStallRule({ on_stall: "continue" }), ownerStallRule({ level: "standard" })]).toEqual([false, false, false, false, false])
  // the defaults with one of them changed, or one more key, are chosen, not generated
  expect([ownerStallRule({ ...FULL, questions: "allow" }), ownerStallRule({ ...FULL, amend: ["timeout"] }), ownerStallRule({ ...FULL, delegate: ["bless"] })]).toEqual([true, true, true])
  const text = (autonomy: string) => `schema: goal/v1\nid: g\ntitle: g\nintent: x\noutcome: y\nnon_goals: [z]\ncriteria:\n  - {id: C1, statement: s, check: {kind: file, path: f}}\n${autonomy}`
  expect([ownerStall(text("autonomy: {on_stall: pause}\n")), ownerStall(text("autonomy:\n  questions: defer\n  on_user_message: steer\n  on_interrupt: pause\n  amend: []\n  on_stall: pause\n")), ownerStall(text("")), ownerStall("{ not yaml"), ownerStall(undefined)]).toEqual([true, false, false, false, false])
})
