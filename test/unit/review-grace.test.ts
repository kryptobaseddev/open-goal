import { afterEach, expect, setSystemTime, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { OPENCODE_ADAPTER, adapterFor } from "../../src/engine/harness"
import { recoverRuns } from "../../src/engine/run-recovery"
import { initialRun, setStatus } from "../../src/engine/state"
import { DEFAULTS, GoalApp, reviewGraceDelay } from "../../src/server/app"
import { decisionChoices } from "../../src/engine/decisions"
import { M } from "../../src/server/messages"
import { fakeHost } from "./fake-host"

// T195: a needs_review goal past its grace re-presents its SAME pending decision once, then releases its timers and
// in-memory holds; run.json, the ledger and the decision sidecar stay the record. Fake clock only (setSystemTime); the
// grace callback is called directly, never waited for.

const GOAL = `schema: goal/v1\nid: demo\ntitle: demo goal\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\nprotect: [oracle.txt]\ncriteria:\n  - id: C1\n    statement: s\n    check: {kind: human, ask: "ok?"}\n`
const GRACE = 60_000
const T0 = Date.UTC(2026, 11, 20, 12)
const KEY = "review-grace:run_a"
const roots: string[] = []

afterEach(() => {
  setSystemTime()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** An engine on a fake host that keeps the hooks and tools it registers, so a test calls the real write guard and goal tools. */
function engine(root: string, forms?: Record<string, unknown>) {
  const hooks: Record<string, (event: any) => Promise<void>> = {}
  const tools: Record<string, any> = {}
  const disposable = { dispose() {} }
  const host = fakeHost({
    location: { directory: root },
    options: { reviewGraceMs: GRACE },
    hooks: {
      session: { hook: async () => disposable },
      tool: { hook: async (name: string, fn: any) => { hooks[name] = fn; return disposable } },
    } as any,
    ...(forms ? { forms: forms as any } : {}),
    tools: { tool: { transform: async (fn: any) => { fn({ add: (t: any) => { tools[t.name] = t } }); return disposable } }, agent: { transform: async () => disposable } } as any,
  })
  return { app: new GoalApp(OPENCODE_ADAPTER, host) as any, prompts: (host.prompts as any).prompt.calls as any[][], hooks, tools }
}

/** The same startup recovery start() runs (recoverRuns, then the deferred owner-review recovery and the grace re-arm), un-stubbed. */
async function restart(root: string, forms?: Record<string, unknown>, ready?: (app: any) => void) {
  const next = engine(root, forms)
  const b = next.app
  ready?.(b)
  recoverRuns({ store: b.store, runs: b.runs, amendmentReviews: b.amendmentReviews, recoveredAmendmentRuns: b.recoveredAmendmentRuns, pendingResumes: b.pendingResumes, notice: () => {} })
  await b.deferredRecovery()
  return next
}

const release = async (app: any) => {
  setSystemTime(new Date(T0 + GRACE + 1))
  await app.reviewGraceDue("demo", "run_a")
  expect(app.runs.has("ses_a")).toBe(false)
}

/** Runs `act` on a fresh waiting goal, once held and once released, and returns both outcomes. */
async function beforeAndAfter(act: (app: any, setup: Awaited<ReturnType<typeof reviewWaiting>>) => Promise<unknown>, options: { goal?: string; pre?: (app: any) => Promise<void> } = {}) {
  const outcomes: unknown[] = []
  for (const released of [false, true]) {
    const setup = await reviewWaiting(options.goal)
    setup.app.verify = async () => {}
    setup.app.admit = async () => {}
    await options.pre?.(setup.app)
    if (released) await release(setup.app)
    else setSystemTime(new Date(T0 + GRACE + 1))
    outcomes.push(await act(setup.app, setup))
    await setup.app.stop()
  }
  return outcomes
}

/** A project with one OpenCode-driven run stopped at needs_review and its sign-off decision raised. */
async function reviewWaiting(goal = GOAL) {
  setSystemTime(new Date(T0))
  const root = mkdtempSync(join(tmpdir(), "ocg-review-grace-"))
  roots.push(root)
  const e = engine(root)
  const { app, prompts } = e
  mkdirSync(app.store.locate("demo"), { recursive: true })
  writeFileSync(join(app.store.locate("demo"), "goal.yaml"), goal)
  const read = app.store.readContract("demo")
  const state = initialRun(read.contract, { sessionID: "ses_a", runId: "run_a", lock: read.lock, harness: OPENCODE_ADAPTER.identity() })
  setStatus(state, "needs_review", "owner sign-off needed: C1")
  app.runs.set("ses_a", state)
  app.persist(state)
  await app.decide("ses_a", "demo", "needs_review", M.needsSignOff(["C1"]), { criteria: ["C1"] }, undefined, state)
  return { root, app, prompts, hooks: e.hooks, tools: e.tools, decision: app.decisions.all("ses_a")[0] }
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

test("a restart after the release shows the decision once (startup's own ask) and the grace adds none", async () => {
  const { root, app, decision } = await reviewWaiting()
  await release(app)
  await app.stop()

  setSystemTime(new Date(T0 + 3 * GRACE))
  const { app: b, prompts } = await restart(root)
  await b.reviewGraceDue("demo", "run_a")
  expect(prompts.length).toBe(1)
  expect(graceLines(b).length).toBe(1)
  expect(b.runs.has("ses_a")).toBe(false)
  expect(b.timers.has(KEY)).toBe(false)
  expect(b.decisions.get(decision.id).status).toBe("pending")
  await b.stop()
})

test("a restart after the grace fell due counts its startup ask as the grace: shown once in that start", async () => {
  const { root, app, decision } = await reviewWaiting()
  await app.stop()
  setSystemTime(new Date(T0 + GRACE + 1))
  const { app: b, prompts } = await restart(root)
  await b.reviewGraceDue("demo", "run_a")
  await b.reviewGraceDue("demo", "run_a")
  expect(prompts.length).toBe(1)
  expect(graceLines(b)).toMatchObject([{ decision: decision.id }])
  expect(b.runs.has("ses_a")).toBe(false)
  await b.stop()
})

test("a restart before the grace ran out asks at startup, and the grace still shows it once when due", async () => {
  const { root, app } = await reviewWaiting()
  await app.stop()
  setSystemTime(new Date(T0 + GRACE / 2))
  const { app: b, prompts } = await restart(root)
  expect(prompts.length).toBe(1)
  expect(graceLines(b).length).toBe(0)
  expect(b.timers.has(KEY)).toBe(true)
  setSystemTime(new Date(T0 + GRACE + 1))
  await b.reviewGraceDue("demo", "run_a")
  await b.reviewGraceDue("demo", "run_a")
  expect(prompts.length).toBe(2)
  expect(graceLines(b).length).toBe(1)
  await b.stop()
})

test("a run handed to a Stop-tick harness on disk while the timer is armed is neither shown nor released", async () => {
  const { app, prompts } = await reviewWaiting()
  const disk = app.store.readRun("demo")
  disk.harness = adapterFor("claude").identity()
  expect(app.store.writeRun(disk).written).toBe(true)
  setSystemTime(new Date(T0 + GRACE + 1))
  await app.reviewGraceDue("demo", "run_a")
  expect(prompts.length).toBe(1)
  expect(graceLines(app).length).toBe(0)
  expect(app.store.all("demo").some((e: any) => e.type === "review-released")).toBe(false)
  expect(app.runs.has("ses_a")).toBe(true)
  await app.stop()
})

test("the write guard still refuses run state, goal.yaml and protected paths of a released goal, from any session", async () => {
  const outcomes = await beforeAndAfter(async (app, { hooks }) => {
    await app.registerHooks()
    const dir = relative(app.root, app.store.locate("demo"))
    const refusals: Array<[string, string, boolean]> = []
    for (const sessionID of ["ses_a", "ses_b"])
      for (const path of [`${dir}/run.json`, `${dir}/goal.yaml`, "oracle.txt"]) {
        const refused = await hooks["execute.before"]!({ sessionID, tool: "write", input: { path } }).then(() => false, () => true)
        refusals.push([sessionID, path, refused])
      }
    return refusals
  })
  expect((outcomes[0] as any[]).every(([, , refused]) => refused)).toBe(true)
  expect(outcomes[1]).toEqual(outcomes[0])
})

test("owner acts from a session with no goal (approve, resume, abort) act as before the release", async () => {
  for (const [action, arg] of [["approve", "C1"], ["resume", undefined], ["abort", undefined]] as const) {
    const outcomes = await beforeAndAfter(async (app) => {
      const result = await app.ownerAct("ses_x", action, arg)
      return { result, status: app.store.readRun("demo").status }
    })
    expect(outcomes[1]).toEqual(outcomes[0])
  }
})

test("attaching another goal into the released session is refused as before", async () => {
  const outcomes = await beforeAndAfter(async (app, { decision }) => {
    const other = { ...app.store.readContract("demo").contract, id: "other", title: "other goal" }
    mkdirSync(app.store.locate("other"), { recursive: true })
    writeFileSync(join(app.store.locate("other"), "goal.yaml"), GOAL.replace("id: demo", "id: other").replace("title: demo goal", "title: other goal"))
    const read = app.store.readContract("other")
    const run = initialRun({ ...other, ...read.contract }, { sessionID: "ses_c", runId: "run_o", lock: read.lock, harness: OPENCODE_ADAPTER.identity() })
    setStatus(run, "paused", "paused by you")
    app.store.writeRun(run)
    const result = await app.ownerAct("ses_a", "attach", "other")
    return { result, decision: app.decisions.get(decision.id).status, other: app.store.readRun("other").sessionID }
  })
  expect((outcomes[0] as any).result.ok).toBe(false)
  expect(outcomes[1]).toEqual(outcomes[0])
})

test("goal_progress records on the released needs_review goal as before", async () => {
  const outcomes = await beforeAndAfter(async (app, { tools }) => {
    await app.registerTools()
    app.ready = true
    const out = await tools.progress.execute({ note: "still waiting", next: "owner review" }, { sessionID: "ses_a" })
    const disk = app.store.readRun("demo")
    return { out: out.metadata ?? out.content, status: disk.status, note: disk.progress?.note }
  })
  expect((outcomes[0] as any).note).toBe("still waiting")
  expect(outcomes[1]).toEqual(outcomes[0])
})

test("session.deleted aborts the released run as before", async () => {
  const outcomes = await beforeAndAfter(async (app) => {
    await app.onEvent({ type: "session.deleted", data: { sessionID: "ses_a" } })
    await app.queue
    return app.store.readRun("demo").status
  })
  expect(outcomes).toEqual(["aborted", "aborted"])
})

test("owner chat while released is not charged to the run when it resumes", async () => {
  const outcomes = await beforeAndAfter(async (app) => {
    const usage = (input: number) => app.onEvent({ type: "session.usage.updated", data: { sessionID: "ses_a", tokens: { input }, cost: 0 } })
    await usage(50_000)
    await app.ownerAct("ses_a", "resume")
    await usage(51_100)
    return app.runs.get("ses_a").usage.tokens
  })
  expect(outcomes).toEqual([1_100, 1_100])
})

const usage = (app: any, input: number) => app.onEvent({ type: "session.usage.updated", data: { sessionID: "ses_a", tokens: { input }, cost: 0 } })

test("owner chat that moved the token baseline only in memory before the release is not charged on resume", async () => {
  const outcomes = await beforeAndAfter(async (app) => {
    await app.ownerAct("ses_a", "resume")
    await usage(app, 41_100)
    return app.runs.get("ses_a").usage.tokens
  }, {
    pre: async (app) => {
      await usage(app, 1_000)
      app.persist(app.runs.get("ses_a"))
      // Owner chat moves the baseline in memory only (no save, no updatedAt change).
      await usage(app, 41_000)
    },
  })
  expect(outcomes).toEqual([100, 100])
})

test("the owner-acts form from a session with no goal finds the released run as before", async () => {
  const outcomes = await beforeAndAfter(async (app) => {
    const result = await app.presentOwnerActs("ses_x")
    const offered = app.decisions.all("ses_x").map((p: any) => p.message.choices.map((c: any) => c.label))
    return { message: result.message, offered }
  })
  // The fake host opens no native form, so the review is offered and then cancelled the same way in both cases.
  expect((outcomes[0] as any).offered).toEqual([["Resume demo", "Approve C1", "Reject C1", "Cancel operation"]])
  expect(outcomes[1]).toEqual(outcomes[0])
})

test("a delegating contract's released run is still journaled for other sessions' commits", async () => {
  const outcomes = await beforeAndAfter(async (app) => app.delegatingRuns().map((r: any) => r.state.runId), {
    goal: GOAL.replace("protect: [oracle.txt]\n", "protect: [oracle.txt]\nautonomy:\n  delegate: [bless]\n"),
  })
  expect(outcomes).toEqual([["run_a"], ["run_a"]])
})

test("the grace's own prompt turn holds the run again, and its end releases it again without a second presentation", async () => {
  const { app, prompts } = await reviewWaiting()
  await release(app)
  expect(prompts.length).toBe(2)
  await app.onEvent({ type: "session.execution.started", data: { sessionID: "ses_a" } })
  expect(app.runs.has("ses_a")).toBe(true)
  await app.onEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_a" } })
  await app.queue
  expect(app.timers.has(KEY)).toBe(true)
  await app.reviewGraceDue("demo", "run_a")
  expect(app.runs.has("ses_a")).toBe(false)
  expect(app.timers.has(KEY)).toBe(false)
  expect(prompts.length).toBe(2)
  expect(graceLines(app).length).toBe(1)
  await app.stop()
})

test("a restart past the grace with the form still open announces the decision once", async () => {
  const { root, app, decision } = await reviewWaiting()
  const request = app.decisions.get(decision.id)
  const bound = app.decisions.bind({ id: "form_1", sessionID: "ses_a", fields: [{ key: "action", title: request.question, options: decisionChoices(request).map((c: any) => ({ value: c.label, label: c.label })) }] })
  expect(bound?.formID).toBe("form_1")
  await app.stop()
  setSystemTime(new Date(T0 + GRACE + 1))
  const events: string[] = []
  const pending = { get: async () => ({ state: { status: "pending" } }), create: async () => ({}), cancel: async () => {} }
  const { app: b, prompts } = await restart(root, pending, (b) => { b.rpc = { events: { emit: async (name: string) => { events.push(name) } } } })
  await b.reviewGraceDue("demo", "run_a")
  expect(events.filter((name) => name === "decision").length).toBe(1)
  expect(prompts.length).toBe(0)
  expect(graceLines(b).length).toBe(1)
  expect(b.runs.has("ses_a")).toBe(false)
  await b.stop()
})

test("an owner act, a launch or a start on another goal leaves a released run released", async () => {
  const { app } = await reviewWaiting()
  app.admit = async () => {}
  await release(app)
  // A second goal, paused in another session, and a third goal not started yet.
  for (const slug of ["other", "third"]) {
    mkdirSync(app.store.locate(slug), { recursive: true })
    writeFileSync(join(app.store.locate(slug), "goal.yaml"), GOAL.replace("id: demo", `id: ${slug}`).replace("title: demo goal", `title: ${slug} goal`))
  }
  const read = app.store.readContract("other")
  const other = initialRun(read.contract, { sessionID: "ses_c", runId: "run_o", lock: read.lock, harness: OPENCODE_ADAPTER.identity() })
  setStatus(other, "paused", "paused by you")
  app.store.writeRun(other)
  const stillReleased = () => {
    expect(app.runs.has("ses_a")).toBe(false)
    expect(app.released.get("ses_a")).toEqual({ slug: "demo", runId: "run_a" })
    expect(app.reheld.has("ses_a")).toBe(false)
    expect(app.timers.has(KEY)).toBe(false)
  }
  expect((await app.ownerAct("ses_b", "resume", "other")).message).toContain("other")
  stillReleased()
  await app.prepareLaunch("ses_b", "third", false).catch(() => {})
  stillReleased()
  await app.startGoal("ses_d", "third", "command").catch(() => {})
  stillReleased()
  // The released run itself is still found from disk, and an act on it holds it again.
  const approved = await app.ownerAct("ses_x", "approve", "C1 demo")
  expect(approved).toMatchObject({ ok: true, message: expect.stringContaining("demo") })
  expect(app.released.has("ses_a")).toBe(false)
  await app.stop()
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
