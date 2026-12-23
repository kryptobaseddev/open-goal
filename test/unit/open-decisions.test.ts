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
  expect(open.reset("s1", ["review"])).toBe(false)
  expect(open.has("s1")).toBe(true)
  expect(open.close("s1", "review")).toBe(true)
  expect(open.reset("s2", [])).toBe(true)
  expect(open.has("s2")).toBe(false)
})

test("an older decision closed while a newer one is open still leaves the newer one held (the old identity bug)", () => {
  const open = new OpenDecisions()
  open.add("s1", "abort")
  open.add("s1", "review")
  expect(open.close("s1", "abort")).toBe(false)
  expect(open.close("s1", "review")).toBe(true)
})
