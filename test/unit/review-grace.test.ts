import { afterEach, expect, setSystemTime, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OPENCODE_ADAPTER } from "../../src/engine/harness"
import { recoverRuns } from "../../src/engine/run-recovery"
import { initialRun, setStatus } from "../../src/engine/state"
import { DEFAULTS, GoalApp, reviewGraceDelay } from "../../src/server/app"
import { M } from "../../src/server/messages"
import { fakeHost } from "./fake-host"

// T195: a needs_review goal past its grace re-presents its SAME pending decision once, then releases its timers and
// in-memory holds; run.json, the ledger and the decision sidecar stay the record. Fake clock only (setSystemTime); the
// grace callback is called directly, never waited for.

const GOAL = `schema: goal/v1\nid: demo\ntitle: demo goal\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: s\n    check: {kind: human, ask: "ok?"}\n`
const GRACE = 60_000
const T0 = Date.UTC(2026, 11, 20, 12)
const KEY = "review-grace:run_a"
const roots: string[] = []

afterEach(() => {
  setSystemTime()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function engine(root: string) {
  const host = fakeHost({ location: { directory: root }, options: { reviewGraceMs: GRACE } })
  return { app: new GoalApp(OPENCODE_ADAPTER, host) as any, prompts: (host.prompts as any).prompt.calls as any[][] }
}

/** A project with one OpenCode-driven run stopped at needs_review and its sign-off decision raised. */
async function reviewWaiting() {
  setSystemTime(new Date(T0))
  const root = mkdtempSync(join(tmpdir(), "ocg-review-grace-"))
  roots.push(root)
  const { app, prompts } = engine(root)
  mkdirSync(app.store.locate("demo"), { recursive: true })
  writeFileSync(join(app.store.locate("demo"), "goal.yaml"), GOAL)
  const read = app.store.readContract("demo")
  const state = initialRun(read.contract, { sessionID: "ses_a", runId: "run_a", lock: read.lock, harness: OPENCODE_ADAPTER.identity() })
  setStatus(state, "needs_review", "owner sign-off needed: C1")
  app.runs.set("ses_a", state)
  app.persist(state)
  await app.decide("ses_a", "demo", "needs_review", M.needsSignOff(["C1"]), { criteria: ["C1"] }, undefined, state)
  return { root, app, prompts, decision: app.decisions.all("ses_a")[0] }
}

const graceLines = (app: any) => app.store.all("demo").filter((e: any) => e.type === "review-grace")

test("the grace defaults to 24 hours and counts from its anchor with a fake clock", () => {
  expect(DEFAULTS.reviewGraceMs).toBe(24 * 60 * 60_000)
  expect(reviewGraceDelay(T0, GRACE, T0)).toBe(GRACE)
  expect(reviewGraceDelay(T0, GRACE, T0 + GRACE - 1)).toBe(1)
  expect(reviewGraceDelay(T0, GRACE, T0 + GRACE + 5)).toBe(0)
  expect(reviewGraceDelay(T0, 90 * 24 * 60 * 60_000, T0)).toBe(2 ** 31 - 1)
})

test("past the grace the same pending decision is re-presented once, never a new one, and the run's holds are released", async () => {
  const { app, prompts, decision } = await reviewWaiting()
  expect(prompts.length).toBe(1)
  expect(app.timers.has(KEY)).toBe(true)
  // Not due yet: nothing is shown and the run stays held.
  setSystemTime(new Date(T0 + GRACE - 1))
  await app.reviewGraceDue("demo", "run_a")
  expect(prompts.length).toBe(1)
  expect(app.runs.has("ses_a")).toBe(true)

  setSystemTime(new Date(T0 + GRACE + 1))
  await app.reviewGraceDue("demo", "run_a")
  expect(prompts.length).toBe(2)
  expect(String(prompts[1]![0].text)).toContain(decision.question.split("\n")[0])
  const open = app.decisions.all("ses_a")
  expect(open.map((p: any) => [p.id, p.status])).toEqual([[decision.id, "pending"]])
  expect(graceLines(app)).toMatchObject([{ runId: "run_a", anchor: `decision:${decision.id}`, decision: decision.id, graceMs: GRACE }])
  // Released: no timer, no in-memory run, no cached contract; disk still holds the run.
  expect(app.timers.has(KEY)).toBe(false)
  expect(app.timers.has("ses_a")).toBe(false)
  expect(app.runs.has("ses_a")).toBe(false)
  expect(app.loaded.has("demo")).toBe(false)
  expect(app.store.readRun("demo")).toMatchObject({ runId: "run_a", status: "needs_review" })
  expect(app.store.all("demo").some((e: any) => e.type === "review-released")).toBe(true)

  // Due again (a later read re-armed it): it is never shown twice.
  await app.reviewGraceDue("demo", "run_a")
  expect(prompts.length).toBe(2)
  expect(graceLines(app).length).toBe(1)
  await app.stop()
})

test("a restart recovers the released run from disk and never re-presents it a second time", async () => {
  const { root, app, decision } = await reviewWaiting()
  setSystemTime(new Date(T0 + GRACE + 1))
  await app.reviewGraceDue("demo", "run_a")
  await app.stop()

  setSystemTime(new Date(T0 + 3 * GRACE))
  const next = engine(root)
  const b = next.app
  recoverRuns({ store: b.store, runs: b.runs, amendmentReviews: b.amendmentReviews, recoveredAmendmentRuns: b.recoveredAmendmentRuns, pendingResumes: b.pendingResumes, notice: () => {} })
  expect(b.runs.get("ses_a")).toMatchObject({ runId: "run_a", status: "needs_review" })
  // The restart's own review recovery is covered by the decision tests; here only the grace is judged.
  b.recoverOwnerReviews = async () => {}
  await b.deferredRecovery()
  await b.reviewGraceDue("demo", "run_a")
  expect(next.prompts.length).toBe(0)
  expect(graceLines(b).length).toBe(1)
  expect(b.runs.has("ses_a")).toBe(false)
  expect(b.timers.has(KEY)).toBe(false)
  expect(b.decisions.get(decision.id).status).toBe("pending")
  await b.stop()
})

test("a restart before the grace ran out still re-presents it once when it falls due", async () => {
  const { root, app, decision } = await reviewWaiting()
  await app.stop()
  setSystemTime(new Date(T0 + GRACE + 1))
  const next = engine(root)
  const b = next.app
  recoverRuns({ store: b.store, runs: b.runs, amendmentReviews: b.amendmentReviews, recoveredAmendmentRuns: b.recoveredAmendmentRuns, pendingResumes: b.pendingResumes, notice: () => {} })
  b.recoverOwnerReviews = async () => {}
  await b.deferredRecovery()
  expect(b.timers.has(KEY)).toBe(true)
  await b.reviewGraceDue("demo", "run_a")
  await b.reviewGraceDue("demo", "run_a")
  expect(next.prompts.length).toBe(1)
  expect(graceLines(b)).toMatchObject([{ decision: decision.id }])
  expect(b.runs.has("ses_a")).toBe(false)
  await b.stop()
})

for (const action of ["approve", "reject"] as const) {
  test(`an owner ${action} after the release acts exactly as before it`, async () => {
    const outcomes = []
    for (const release of [false, true]) {
      const { app, decision } = await reviewWaiting()
      const verified: string[] = []
      app.verify = async (state: any) => { verified.push(state.runId) }
      if (release) {
        setSystemTime(new Date(T0 + GRACE + 1))
        await app.reviewGraceDue("demo", "run_a")
        expect(app.runs.has("ses_a")).toBe(false)
      }
      const result = await app.ownerAct("ses_a", action, "C1", "dialog", decision.id)
      outcomes.push({
        result,
        verified,
        decision: app.decisions.get(decision.id).status,
        criterion: app.store.readRun("demo").criteria.C1.status,
        held: app.runs.get("ses_a")?.runId,
      })
      await app.stop()
    }
    expect(outcomes[0]!.result.ok).toBe(true)
    expect(outcomes[1]).toEqual(outcomes[0]!)
  })
}

test("an owner resume after the release acts exactly as before it", async () => {
  const outcomes = []
  for (const release of [false, true]) {
    const { app } = await reviewWaiting()
    const admitted: string[] = []
    app.admit = async (state: any, kind: string) => { admitted.push(`${state.runId}:${kind}`) }
    if (release) {
      setSystemTime(new Date(T0 + GRACE + 1))
      await app.reviewGraceDue("demo", "run_a")
    }
    const result = await app.ownerAct("ses_a", "resume")
    outcomes.push({ result, admitted, status: app.store.readRun("demo").status, held: app.runs.get("ses_a")?.status, timer: app.timers.has(KEY) })
    await app.stop()
  }
  expect(outcomes[0]).toMatchObject({ result: { ok: true }, admitted: ["run_a:resume"], status: "running", held: "running", timer: false })
  expect(outcomes[1]).toEqual(outcomes[0]!)
})

test("reviewGraceMs 0 turns the grace off", async () => {
  setSystemTime(new Date(T0))
  const root = mkdtempSync(join(tmpdir(), "ocg-review-grace-"))
  roots.push(root)
  const app = new GoalApp(OPENCODE_ADAPTER, fakeHost({ location: { directory: root }, options: { reviewGraceMs: 0 } })) as any
  mkdirSync(app.store.locate("demo"), { recursive: true })
  writeFileSync(join(app.store.locate("demo"), "goal.yaml"), GOAL)
  const read = app.store.readContract("demo")
  const state = initialRun(read.contract, { sessionID: "ses_a", runId: "run_a", lock: read.lock, harness: OPENCODE_ADAPTER.identity() })
  setStatus(state, "needs_review", "flagged")
  app.runs.set("ses_a", state)
  app.persist(state)
  expect(app.timers.has(KEY)).toBe(false)
  await app.stop()
})
