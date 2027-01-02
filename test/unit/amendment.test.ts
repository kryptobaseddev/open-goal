import { expect, test } from "bun:test"
import { applyOwnerAction, type OwnerActionHost } from "../../src/engine/owner-actions"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { amendmentDiff, amendedState } from "../../src/engine/amendment"
import { AmendmentStore } from "../../src/engine/amendments"
import { parseContract } from "../../src/contract/parse"
import { initialRun } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

const yaml = `schema: goal/v1
id: amend-demo
title: Review the marker
intent: {verbatim: prove the marker}
outcome: marker exists
non_goals: [other files]
criteria:
  - id: C1
    statement: marker exists
    check: {kind: file, path: marker.txt}
  - id: C2
    statement: owner reviews marker
    check: {kind: human, ask: review marker}
plan:
  - {id: S1, title: marker, proves: [C1]}
`

/** No other goal is here. */
const ALONE = { readRun: () => undefined, locate: () => "/nowhere" }

test("amendment invalidation covers statement, check, essentialness and invariant role, but not key ordering", () => {
  const prior = parseContract(yaml).contract!
  for (const mutate of [
    (c: typeof prior) => { c.criteria[0]!.statement += " changed" },
    (c: typeof prior) => { c.criteria[0]!.check = { kind: "file", path: "other.txt" } },
    (c: typeof prior) => { c.criteria[0]!.essential = false },
    (c: typeof prior) => { c.invariants.push(c.criteria.shift()!) },
  ]) {
    const next = structuredClone(prior)
    mutate(next)
    expect(amendmentDiff(prior, next).changed).toEqual(["C1"])
    expect(amendmentDiff(prior, next).unchanged).toEqual(["C2"])
  }
  const reordered = structuredClone(prior)
  reordered.criteria[0]!.check = Object.fromEntries(Object.entries(prior.criteria[0]!.check).reverse()) as typeof prior.criteria[number]["check"]
  expect(amendmentDiff(prior, reordered).changed).toEqual([])
})

test("accepted diff retains unchanged evidence, updates plan/title/priority, and never resumes or asserts a verdict", () => {
  const parsed = parseContract(yaml), prior = parsed.contract!
  const state = initialRun(prior, { sessionID: "ses_owner", runId: "run_owner", lock: parsed.lock })
  state.status = "paused"
  state.criteria.C1 = { status: "pass", by: "host", rejections: 1, detail: "historical proof" }
  state.criteria.C2 = { status: "pass", by: "human", rejections: 0, detail: "keep" }
  state.steps.S1 = "done"
  state.verdict = { at: 1, turn: 1, passed: true, lines: [] }
  const next = structuredClone(prior)
  next.title += " amended"
  next.priority = "high"
  next.criteria[0]!.statement += " revised"
  next.plan[0]!.title += " revised"
  const result = amendedState(ALONE, state, prior, next, "new-lock", "owner accepted", 2)
  expect(result.status).toBe("paused")
  expect(result.title).toBe(next.title)
  expect(result.priority).toBe("high")
  expect(result.criteria.C1).toEqual({ status: "unknown", rejections: 0 })
  expect(result.criteria.C2).toEqual(state.criteria.C2)
  expect(result.steps.S1).toBe("active") // open again, and the first that may start (T450)
  expect(result.verdict).toBeUndefined()
  expect(state.criteria.C1.status).toBe("pass") // calculation is not an in-place approval
})

test("an amendment keeps a step active, and a step whose title alone changed keeps its state (T450)", () => {
  const text = yaml.replace("  - {id: S1, title: marker, proves: [C1]}\n", "  - {id: S1, title: one}\n  - {id: S2, title: two, proves: [C1], depends_on: [S1]}\n  - {id: S3, title: three, proves: [C2], depends_on: [S2]}\n")
  const parsed = parseContract(text), prior = parsed.contract!
  const state = initialRun(prior, { sessionID: "s", runId: "r", lock: parsed.lock })
  state.steps = { S1: "done", S2: "active", S3: "pending" }
  const other = initialRun(parseContract(yaml).contract!, { sessionID: "o", runId: "other", lock: "l" })
  const others = { readRun: () => other, locate: () => "/nowhere" }
  const after = (change: (next: typeof prior) => void, from = state) => {
    const next = structuredClone(prior)
    change(next)
    return amendedState(others, from, prior, next, "new", "why", 2).steps
  }
  expect(after((n) => { n.plan[0]!.title = "ONE"; n.plan[1]!.title = "TWO" })).toEqual({ S1: "done", S2: "active", S3: "pending" })
  // the active step is another one now: it starts again
  expect(after((n) => { n.plan[1]!.proves = ["C1", "C2"] })).toEqual({ S1: "done", S2: "active", S3: "pending" })
  // a new step comes before it, or it is gone
  expect(after((n) => { n.plan.splice(1, 0, { id: "S0", title: "zero", proves: [], depends_on: [] }); n.plan[2]!.depends_on = ["S1", "S0"] })).toEqual({ S1: "done", S0: "active", S2: "pending", S3: "pending" })
  expect(after((n) => { n.plan.splice(1, 1); n.plan[1]!.depends_on = ["S1"] })).toEqual({ S1: "done", S3: "active" })
  // a step that waits for another goal is not started while that step is open, and is once it is done, before a later one that is free
  const waits = (n: typeof prior) => { n.plan[1]!.waits_for = [{ goal: "other", step: "S1" }]; n.plan[2]!.depends_on = [] }
  expect(after((n) => { waits(n); n.plan[2]!.depends_on = ["S2"] })).toEqual({ S1: "done", S2: "pending", S3: "pending" })
  expect(after(waits)).toEqual({ S1: "done", S2: "pending", S3: "active" })
  other.steps.S1 = "done"
  expect(after(waits)).toEqual({ S1: "done", S2: "active", S3: "pending" })
  expect(after((n) => { waits(n); n.plan.pop() })).toEqual({ S1: "done", S2: "active" })
  // nothing is left to start
  expect(after((n) => { n.plan[2]!.title = "THREE" }, { ...state, steps: { S1: "done", S2: "done", S3: "done" } })).toEqual({ S1: "done", S2: "done", S3: "done" })
})

test("accepted amendment recovers a torn contract/run write from its journal without duplicate acceptance or lost evidence", () => {
  const root = mkdtempSync(join(tmpdir(), "ocgoal-amend-commit-"))
  try {
    const store = new Store(root)
    const parsed = parseContract(yaml, { slug: "amend-demo" })
    mkdirSync(store.dir("amend-demo"), { recursive: true })
    writeFileSync(store.contractPath("amend-demo"), yaml)
    const state = initialRun(parsed.contract!, { sessionID: "ses_owner", runId: "run_owner", lock: parsed.lock })
    state.status = "paused"
    state.criteria.C2 = { status: "pass", by: "human", rejections: 0, detail: "preserved proof" }
    store.writeRun(state)
    const reviews = new AmendmentStore(join(store.goalsDir, ".owner-amendments.json"))
    const nextText = yaml.replace("statement: marker exists", "statement: marker exists and follows revised semantics")
    const next = parseContract(nextText, { slug: "amend-demo" })
    const p = reviews.create({ sessionID: state.sessionID, targetSessionID: state.sessionID, slug: state.slug, runId: state.runId, lock: state.lock, nextLock: next.lock, nextText, rationale: "owner asked for revised semantics", diff: amendmentDiff(parsed.contract!, next.contract!), title: "Review marker", question: "Review exact diff", createdAt: Date.now(), expiresAt: Date.now() + 60000, issuerPID: process.pid })
    expect(() => store.commitAmendment(p)).toThrow("no host-recorded acceptance")
    reviews.reserve(p.id)
    const approved = reviews.writeAhead(p.id, { state: amendedState(store, state, parsed.contract!, next.contract!, next.lock, "owner accepted", 3), acceptedAt: 3 })
    const writeRun = store.writeRun.bind(store)
    store.writeRun = () => { throw new Error("simulated crash after contract rename") }
    expect(() => store.commitAmendment(approved)).toThrow("simulated crash")
    expect(store.readContract(state.slug)?.lock).toBe(next.lock)
    expect(store.readRun(state.slug)?.lock).toBe(state.lock)
    store.writeRun = writeRun
    const recovered = new Store(root).commitAmendment(new AmendmentStore(reviews.file).get(p.id)!)
    expect(recovered.criteria.C2).toEqual(state.criteria.C2)
    expect(recovered.criteria.C1.status).toBe("unknown")
    expect(recovered.lock).toBe(next.lock)
    store.commitAmendment(approved) // replay/redo cannot duplicate generation
    expect(store.readRun(state.slug)?.amendments.filter((a) => a.status === "accepted")).toHaveLength(1)
    expect(store.recent(state.slug, 100).filter((e) => e.type === "amended")).toHaveLength(1)
    // T465: the session the change was asked in is recorded with it
    expect(store.recent(state.slug, 100).find((e) => e.type === "amended")).toMatchObject({ actorSessionID: "ses_owner" })
    expect(readFileSync(join(store.dir(state.slug), "evidence", state.runId, `contract-${state.lock}.yaml`), "utf8")).toBe(yaml)
    writeFileSync(store.contractPath(state.slug), yaml.replace("title: Review the marker", "title: An unrelated generation"))
    expect(() => store.commitAmendment(approved)).toThrow("changed outside the reviewed generation")
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("/goal amend confirm hands the session that asked to the amendment, which records it (T465)", async () => {
  const parsed = parseContract(yaml, { slug: "amend-demo" })
  const state = initialRun(parsed.contract!, { sessionID: "ses_owner", runId: "r", lock: parsed.lock })
  const asked: unknown[][] = []
  const host = { amendGoal: async (...args: unknown[]) => { asked.push(args); return "Amended: x" } } as unknown as OwnerActionHost
  expect(await applyOwnerAction(host, { sessionID: "ses_asking", action: "amend", arg: "confirm", state, contract: parsed.contract })).toMatchObject({ ok: true })
  expect(asked).toEqual([[state, true, "ses_asking"]])
})
