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
