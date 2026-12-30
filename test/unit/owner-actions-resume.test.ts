import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { applyOwnerAction, type OwnerActionHost } from "../../src/engine/owner-actions"
import { initialRun, setStatus, type RunState } from "../../src/engine/state"

const GOAL = `schema: goal/v1\nid: demo\ntitle: demo goal\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: s\n    check: {kind: file, path: proof.txt}\n`
const contract = parseContract(GOAL, { slug: "demo" }).contract!

// T280: resume awaits the fingerprint before it touches the run, as start.ts
// does (T268), so no reader sees a running state that was never persisted.
test("resume sets running only after the fingerprint, and persists it in the same step (T280)", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocg-resume-"))
  try {
    const state: RunState = initialRun(contract, { sessionID: "ses_a", runId: "r1", lock: "L", now: 1 })
    setStatus(state, "paused", "paused by you")
    const persisted: string[] = []
    const host = {
      timers: new Map(), runs: new Map([["ses_a", state]]), loaded: new Map(),
      persist: (s: RunState) => { persisted.push(s.status); return { written: true } },
      transcript: async () => {},
      factsOf: () => ({ busy: true }),
      executionRoot: () => root,
      admit: async () => {},
    } as unknown as OwnerActionHost
    const pending = applyOwnerAction(host, { sessionID: "ses_a", action: "resume", state, contract })
    // The fingerprint is still in flight: nothing has changed yet.
    expect(state.status).toBe("paused")
    expect(persisted).toEqual([])
    expect(await pending).toMatchObject({ ok: true })
    expect(state.status).toBe("running")
    expect(persisted).toEqual(["running"])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// T350 round 2: a refused resume write restores the run and reports the true outcome, never "Goal resumed".
test("resume reports a refused write and changes nothing (T350 round 2)", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocg-resume-"))
  try {
    const state: RunState = initialRun(contract, { sessionID: "ses_a", runId: "r1", lock: "L", now: 1 })
    setStatus(state, "paused", "paused by you")
    const admitted: string[] = []
    const said: string[] = []
    const refreshed: RunState[] = []
    const host = {
      timers: new Map(), runs: new Map([["ses_a", state]]), loaded: new Map(),
      persist: () => ({ written: false, reason: "stale", mine: { revision: 1 }, disk: { revision: 2 } }),
      refreshRun: (s: RunState) => { refreshed.push(s) },
      transcript: async (_sessionID: string, text: string) => { said.push(text) },
      factsOf: () => ({ busy: false }),
      executionRoot: () => root,
      admit: async (_s: RunState, kind: string) => { admitted.push(kind) },
    } as unknown as OwnerActionHost
    const refused = await applyOwnerAction(host, { sessionID: "ses_a", action: "resume", state, contract })
    expect(refused.ok).toBe(false)
    expect(refused.message).toMatch(/Could not resume/)
    expect(refused.message).toMatch(/generation 2 is on disk/)
    expect(refused.message).toMatch(/Nothing was changed/)
    // T357: the reply suggests the named resume, and the stale memory copy is refreshed from disk
    expect(refused.message).toContain("/goal resume demo")
    expect(refused.message).not.toMatch(/Goal resumed/)
    expect(state.status).toBe("paused")
    expect(state.reason).toBe("paused by you")
    expect(refreshed).toEqual([state])
    expect(admitted).toEqual([])
    expect(said).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// T249 round 4: archiving a finished goal never clears the wake timer of the run its old session now owns.
test("archiving a finished goal leaves the wake timer and slot of whatever goal its old session now runs (T249 round 4)", async () => {
  const demo: RunState = initialRun(contract, { sessionID: "ses_a", runId: "r_demo", lock: "L", now: 1 })
  setStatus(demo, "complete", "done")
  const other: RunState = initialRun(contract, { sessionID: "ses_a", runId: "r_other", lock: "L", now: 2 })
  setStatus(other, "waiting", "waiting for the other goal")
  const timers = new Map<string, any>()
  const fired: string[] = []
  const timer = setTimeout(() => fired.push("other-wake"), 40)
  timers.set("ses_a", timer)
  const archived: string[] = []
  const host = {
    timers, runs: new Map([["ses_a", other]]), loaded: new Map(),
    store: { relOf: () => ".cleo/goals-archive", archive: (slug: string) => archived.push(slug), ledger: () => {} },
    registry: { update: () => {} }, rootReal: "/tmp/r", notice: () => {},
    transcript: async () => {}, factsOf: () => ({ busy: false }), executionRoot: () => "/tmp/r",
    persist: () => ({ written: true }), admit: async () => {},
  } as unknown as OwnerActionHost
  const result = await applyOwnerAction(host, { sessionID: "ses_a", action: "archive", state: demo, contract })
  expect(result.ok).toBe(true)
  expect(archived).toEqual(["demo"])
  expect(timers.has("ses_a")).toBe(true)
  expect(host.runs.get("ses_a")).toBe(other)
  await new Promise((r) => setTimeout(r, 110))
  expect(fired).toEqual(["other-wake"])
  // when the session still holds the archived run, its timer and slot are cleared
  const t2 = setTimeout(() => {}, 500)
  const timers2 = new Map<string, any>([["ses_a", t2]])
  const host2 = { ...host, timers: timers2, runs: new Map([["ses_a", demo]]) } as unknown as OwnerActionHost
  const again = await applyOwnerAction(host2, { sessionID: "ses_a", action: "archive", state: demo, contract })
  expect(again.ok).toBe(true)
  expect(timers2.has("ses_a")).toBe(false)
  expect(host2.runs.has("ses_a")).toBe(false)
})

// T287: the guard passed before the fingerprint was awaited; an abort that
// lands during that await is never overwritten with running.
test("an abort that lands while resume awaits its fingerprint stands: resume asks ownerCan again (T287)", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocg-resume-"))
  try {
    const state: RunState = initialRun(contract, { sessionID: "ses_a", runId: "r1", lock: "L", now: 1 })
    setStatus(state, "paused", "paused by you")
    const persisted: string[] = []
    const admitted: string[] = []
    const host = {
      timers: new Map(), runs: new Map([["ses_a", state]]), loaded: new Map(),
      persist: (s: RunState) => { persisted.push(s.status); return { written: true } },
      transcript: async () => {},
      factsOf: () => ({ busy: false }),
      executionRoot: () => root,
      admit: async (_s: RunState, kind: string) => { admitted.push(kind) },
    } as unknown as OwnerActionHost
    const pending = applyOwnerAction(host, { sessionID: "ses_a", action: "resume", state, contract })
    // The owner's abort, applied while the fingerprint is in flight.
    setStatus(state, "aborted", "aborted by you")
    expect(await pending).toMatchObject({ ok: false, message: expect.stringContaining("aborted") })
    expect(state.status).toBe("aborted")
    expect(persisted).toEqual([])
    expect(admitted).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
