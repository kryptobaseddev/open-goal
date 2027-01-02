import { expect, test } from "bun:test"
import { sinceBinding } from "../../src/engine/state"

// T458 (review of PR 255): a rebinding counts from the moment it took effect.

const start = { type: "start", runId: "r", t: 0 }
const stop = (t: number, s: string) => ({ type: "turn", kind: "tick", boundSessionID: s, runId: "r", t })
const ids = (events: Array<Record<string, unknown>>) => events.map((e) => `${e.type}@${e.t}`)

test("a slow take-over that was not killed still counts from its take-over time: the Stop before its line is the new session's", () => {
  const events = [start, stop(10, "a"), stop(100, "b"), { type: "rebound", runId: "r", toSessionID: "b", takeoverAt: 90, t: 120 }, stop(130, "b")]
  expect(ids(sinceBinding(events as never, "r"))).toEqual(["turn@100", "rebound@120", "turn@130"])
})

test("an owner's rebind (no take-over time) counts from its line", () => {
  const events = [start, stop(10, "a"), { type: "rebound", runId: "r", toSessionID: "b", by: "owner", t: 50 }, stop(60, "b")]
  expect(ids(sinceBinding(events as never, "r"))).toEqual(["turn@60"])
  // and a later owner rebind wins over an earlier take-over time
  const later = [start, { type: "rebound", runId: "r", toSessionID: "b", takeoverAt: 20, t: 30 }, stop(40, "b"), { type: "rebound", runId: "r", toSessionID: "c", by: "owner", t: 50 }, stop(60, "c")]
  expect(ids(sinceBinding(later as never, "r"))).toEqual(["turn@60"])
})

test("an older version's take-over between a killed take-over and its repeat counts from its own line", () => {
  // the killed take-over (at 150) left no line; an older version took the goal over at 200 with no take-over time; the repeat of the
  // killed one recovers its line late (300), naming 150
  const events = [start, stop(100, "a"), { type: "rebound", runId: "r", toSessionID: "old", t: 200 }, stop(250, "old"), { type: "rebound", runId: "r", toSessionID: "b", recovered: true, takeoverAt: 150, t: 300 }, stop(310, "b")]
  expect(ids(sinceBinding(events as never, "r"))).toEqual(["turn@250", "rebound@300", "turn@310"])
})
