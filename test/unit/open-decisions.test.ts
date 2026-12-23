import { expect, test } from "bun:test"
import { OpenDecisions } from "../../src/tui/open-decisions"

// T317: the TUI tracks every open decision of a session; the queued summary opens only after the last closes.
test("two open decisions in one session: closing either alone keeps the session held; the last close releases it", () => {
  const open = new OpenDecisions()
  open.add("s1", "review")
  open.add("s1", "abort")
  expect(open.close("s1", "abort")).toBe(false)
  expect(open.has("s1")).toBe(true)
  expect(open.close("s1", "unknown")).toBe(false)
  expect(open.close("s1", "review")).toBe(true)
  expect(open.has("s1")).toBe(false)
  expect(open.close("s1", "review")).toBe(false)
})

test("a reconnect clears what was held; the server's snapshot list is then what is held", () => {
  const open = new OpenDecisions()
  open.add("s1", "review")
  open.add("s2", "abort")
  open.clear()
  expect(open.has("s1")).toBe(false)
  expect(open.has("s2")).toBe(false)
  expect(open.reset("s1", ["review"], open.begin("s1"))).toBe(false)
  expect(open.has("s1")).toBe(true)
  expect(open.close("s1", "review")).toBe(true)
  expect(open.reset("s2", [], open.begin("s2"))).toBe(true)
  expect(open.has("s2")).toBe(false)
})

test("an older decision closed while a newer one is open still leaves the newer one held (the old identity bug)", () => {
  const open = new OpenDecisions()
  open.add("s1", "abort")
  open.add("s1", "review")
  expect(open.close("s1", "abort")).toBe(false)
  expect(open.close("s1", "review")).toBe(true)
})

// T318: a decision event that arrives while the reconnect snapshot is in flight is newer than its list.
test("a close that arrives while the snapshot is in flight is replayed over the older list: the session is released, not held", () => {
  const open = new OpenDecisions()
  open.add("s1", "review")
  open.clear()
  const token = open.begin("s1") // snapshot requested; the server reads ["review"]
  expect(open.close("s1", "review")).toBe(false) // decision.resolved lands before the snapshot reply; reset says
  expect(open.reset("s1", ["review"], token)).toBe(true) // the older list still names it
  expect(open.has("s1")).toBe(false)
})

test("a raise that arrives while the snapshot is in flight is replayed over the older list: the session is held, not released", () => {
  const open = new OpenDecisions()
  const token = open.begin("s1") // the server reads []
  open.add("s1", "abort") // a decision is published before the snapshot reply
  expect(open.reset("s1", [], token)).toBe(false)
  expect(open.has("s1")).toBe(true)
  expect(open.close("s1", "abort")).toBe(true) // after the reset, closes answer directly again
})

test("events in flight replay in order, and one the snapshot already reflects changes nothing", () => {
  const open = new OpenDecisions()
  const t1 = open.begin("s1")
  open.add("s1", "abort")
  open.close("s1", "review")
  open.add("s2", "other") // another session is not resyncing: applied directly
  expect(open.reset("s1", ["review", "abort"], t1)).toBe(false)
  expect(open.close("s1", "abort")).toBe(true)
  expect(open.has("s2")).toBe(true)
  const t3 = open.begin("s3")
  open.add("s3", "x")
  open.close("s3", "x")
  expect(open.reset("s3", ["x"], t3)).toBe(true)
})

test("the session is held while its snapshot is in flight, and only the current request's reply ends that", () => {
  const open = new OpenDecisions()
  const stale = open.begin("s1")
  expect(open.has("s1")).toBe(true) // nothing known yet: a summary must wait
  const current = open.begin("s1") // a second reconnect supersedes the first request
  expect(open.reset("s1", [], stale)).toBe(false)
  expect(open.has("s1")).toBe(true)
  expect(open.reset("s1", [], current)).toBe(true)
  expect(open.has("s1")).toBe(false)
  expect(open.reset("s1", ["late"], current)).toBe(false) // a repeat reply changes nothing
  expect(open.has("s1")).toBe(false)
})
