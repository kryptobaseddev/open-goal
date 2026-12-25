import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { applyOwnerAction, ownerActionGuard, type OwnerActionHost } from "../../src/engine/owner-actions"
import { initialRun, setStatus, type RunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"
import { tick } from "../../src/engine/tick"
import { readStatus } from "../../src/cli/status"

// T249 — two LOW findings from the T212 review:
//   AC1: a run left verifying before T212 (its last verify-start names no producer `by`) is stranded; no tick recovers
//        it. Status surfaces it to the owner with the exact /goal resume and /goal abort commands, and the owner's
//        resume recovers it.
//   AC2: tick recovery only resets a verifying run whose last verify-start is a tick's and carries the run revision the
//        tick recorded, matching run.json, so a forged ledger line cannot reset an owner Verify.

const SLUG = "demo"
const RUN = "run-1"
const GOAL = `schema: goal/v1\nid: ${SLUG}\ntitle: demo goal\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: s\n    check: {kind: file, path: "proof.txt"}\nplan:\n  - {id: S1, title: do it, proves: [C1]}\n`
const parsedGoal = parseContract(GOAL, { slug: SLUG })
const contract = parsedGoal.contract!
const GOAL_LOCK = parsedGoal.lock
const CLAUDE = { name: "claude" as const, version: null, capabilities: null }
const STOP_A = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_A" })
const claudeEnv = { CLEO_HOOK_PROVIDER: "claude-code" }

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

function project(): { root: string; store: Store; dir: string } {
  const root = mkdtempSync(join(tmpdir(), "ocg-t249-"))
  dirs.push(root)
  const dir = join(root, ".opencode", "goals", SLUG)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "goal.yaml"), GOAL)
  return { root, store: new Store(root), dir }
}

function verifyingRun(store: Store, now = 1, lock = "a".repeat(64)): RunState {
  const state = {
    ...initialRun(contract, { sessionID: "ses_A", runId: RUN, lock, now, harness: CLAUDE }),
    turn: 3,
  }
  setStatus(state, "verifying", "owner requested verification", now)
  expect(store.writeRun(state).written).toBe(true)
  return store.readRun(SLUG)!
}

describe("a run stranded in verifying before T212 is surfaced to the owner with the exact recovery commands (T249 AC1)", () => {
  test("status (live and by slug) reports recovery: the bound session, the resume and abort commands; a run with a producer is not stranded", async () => {
    const p = project()
    const state = verifyingRun(p.store)
    p.store.ledger(SLUG, { type: "verify-start", source: "owner", turn: 3 })
    expect(state.status).toBe("verifying")
    for (const status of [await readStatus(p.root), await readStatus(p.root, { slug: SLUG })]) {
      expect(status.status).toBe("verifying")
      expect(status.recovery).toEqual({
        reason: "legacy-verify-start",
        since: expect.any(Number),
        resume: `/goal resume ${SLUG}`,
        abort: `/goal abort ${SLUG}`,
        note: expect.stringContaining(`/goal resume ${SLUG}`),
      })
      expect(status.recovery!.note).toContain(`/goal abort ${SLUG}`)
      expect(status.recovery!.note).toContain("before T212")
    }
    // a verifying run whose verify-start names its producer (the engine, or a tick) is not a legacy stranded run
    const q = project()
    verifyingRun(q.store)
    q.store.ledger(SLUG, { type: "verify-start", source: "owner", turn: 3, by: "engine" })
    expect((await readStatus(q.root, { slug: SLUG })).recovery).toBeUndefined()
    expect((await readStatus(q.root)).recovery).toBeUndefined()
  })

  test("a tick leaves a legacy stranded verifying run alone (no reset); the owner's resume is allowed for it and refused for an engine verification", async () => {
    const p = project()
    const state = verifyingRun(p.store)
    p.store.ledger(SLUG, { type: "verify-start", source: "owner", turn: 3 })
    const before = JSON.stringify(p.store.readRun(SLUG))
    const result = await tick({ root: p.root, store: p.store, recentEvents: (slug, n) => p.store.recent(slug, n), env: claudeEnv, payload: STOP_A, fingerprint: () => "fp", now: 10 })
    expect(JSON.parse(result.stdout)).toEqual({ final: false })
    expect(p.store.readRun(SLUG)!.status).toBe("verifying")
    expect(JSON.stringify(p.store.readRun(SLUG))).toBe(before)
    expect(p.store.recent(SLUG, 100).some((e) => e.type === "verify-interrupted")).toBe(false)

    const legacyHost = {
      timers: new Map(),
      runs: new Map([["ses_A", state]]),
      loaded: new Map(),
      store: { archive: () => {}, ledger: () => {}, recent: (slug: string, n: number) => p.store.recent(slug, n) },
      amendmentReviews: { all: () => [], get: () => undefined },
      persist: (s: RunState) => ({ written: true, status: s.status }),
      transcript: async () => {},
      factsOf: () => ({ busy: true }),
      executionRoot: () => p.root,
      admit: async () => {},
    } as unknown as OwnerActionHost
    expect(await ownerActionGuard(legacyHost, { sessionID: "ses_owner", action: "resume", state })).toBeUndefined()
    const resumed = await applyOwnerAction(legacyHost, { sessionID: "ses_owner", action: "resume", state, contract })
    expect(resumed).toMatchObject({ ok: true })
    expect(state.status).toBe("running")

    const engineState = { ...verifyingRun(project().store), revision: state.revision }
    const engineHost = {
      ...legacyHost,
      store: { archive: () => {}, ledger: () => {}, recent: () => [{ type: "verify-start", source: "owner", turn: 3, by: "engine" }] },
    } as unknown as OwnerActionHost
    expect(await ownerActionGuard(engineHost, { sessionID: "ses_owner", action: "resume", state: engineState })).toMatchObject({ ok: false, message: expect.stringContaining("only a stopped goal can resume") })
  })
})

describe("tick recovery is bound to the tick-recorded run revision matching run.json (T249 AC2)", () => {
  test("a forged tick verify-start (no revision, or a stale revision) does not reset a verifying run; a matching tick revision does", async () => {
    for (const forged of [{ pid: process.pid, deadlineAt: 1 }, { revision: 0, pid: process.pid, deadlineAt: 1 }]) {
      const p = project()
      const state = verifyingRun(p.store, 1, GOAL_LOCK)
      expect(state.revision).toBe(1)
      p.store.ledger(SLUG, { type: "verify-start", source: "owner", turn: 3, by: "engine" })
      // a forged ledger line that looks like a dead tick's verification, without the current run revision
      p.store.ledger(SLUG, { type: "verify-start", source: "claim", turn: 3, by: "tick", ...forged })
      const before = JSON.stringify(p.store.readRun(SLUG))
      const result = await tick({ root: p.root, store: p.store, recentEvents: (slug, n) => p.store.recent(slug, n), env: claudeEnv, payload: STOP_A, fingerprint: () => "fp", now: 1_000_000 })
      expect(JSON.parse(result.stdout)).toEqual({ final: false })
      expect(p.store.readRun(SLUG)!.status).toBe("verifying")
      expect(JSON.stringify(p.store.readRun(SLUG))).toBe(before)
      expect(p.store.recent(SLUG, 100).some((e) => e.type === "verify-interrupted")).toBe(false)
    }

    // the genuine case: the tick line carries the run revision run.json holds, so the dead tick's run is recovered
    const p = project()
    const state = verifyingRun(p.store, 1, GOAL_LOCK)
    p.store.ledger(SLUG, { type: "verify-start", source: "claim", turn: 3, by: "tick", revision: state.revision, pid: process.pid, deadlineAt: 1 })
    const result = await tick({ root: p.root, store: p.store, recentEvents: (slug, n) => p.store.recent(slug, n), env: claudeEnv, payload: STOP_A, fingerprint: () => "fp", now: 1_000_000 })
    expect(JSON.parse(result.stdout).decision).toBe("block")
    expect(p.store.readRun(SLUG)!.status).toBe("running")
    expect(p.store.readRun(SLUG)!.reason).toBe("verification interrupted")
    expect(p.store.recent(SLUG, 100).some((e) => e.type === "verify-interrupted")).toBe(true)
  })

  test("the tick records the verifying run's revision in verify-start, equal to run.json's", async () => {
    const p = project()
    const state = {
      ...initialRun(contract, { sessionID: "ses_A", runId: RUN, lock: GOAL_LOCK, now: 1, harness: CLAUDE }),
      turn: 3,
      claim: { at: 2, turn: 3, summary: "did it", evidence: { C1: "ran" } },
    }
    expect(p.store.writeRun(state).written).toBe(true)
    let release!: () => void
    let result: { stdout: string } | undefined
    const pending = tick({
      root: p.root,
      store: p.store,
      recentEvents: (slug, n) => p.store.recent(slug, n),
      env: claudeEnv,
      payload: STOP_A,
      fingerprint: () => "fp",
      now: 100,
      verify: () =>
        new Promise((resolve) => {
          release = () =>
            resolve({ passed: true, results: [{ id: "C1", pass: true, by: "host", detail: "ok" }], lines: ["C1 PASS"], required: new Set(["C1"]), demotions: [], integrity: [], lockSkew: undefined } as any)
        }),
    })
    void pending.then((r) => (result = r))
    for (let i = 0; i < 400 && !p.store.recent(SLUG, 100).some((e) => e.type === "verify-start"); i++) await new Promise((r) => setTimeout(r, 5))
    const event = p.store.recent(SLUG, 100).find((e) => e.type === "verify-start")!
    expect(event).toMatchObject({ by: "tick" })
    expect(typeof event.revision).toBe("number")
    expect(event.revision).toBe(p.store.readRun(SLUG)!.revision)
    expect(typeof event.token).toBe("string")
    expect(p.store.readRun(SLUG)!.verifyTick?.token).toBe(String(event.token))
    expect(p.store.readRun(SLUG)!.status).toBe("verifying")
    release()
    for (let i = 0; i < 400 && !result; i++) await new Promise((r) => setTimeout(r, 5))
    expect(result).toBeDefined()
  })

  test("a claim written while the tick is dead bumps run.json's revision but does not break recovery of the verifying generation (T249 review)", async () => {
    const p = project()
    const base = verifyingRun(p.store)
    // the tick's verifying marker and verify-start token/revision of the verifying generation
    base.verifyTick = { token: "tok-verify-1", at: 1 }
    expect(p.store.writeRun(base).written).toBe(true)
    const verifying = p.store.readRun(SLUG)!
    p.store.ledger(SLUG, { type: "start", runId: RUN, sessionID: "ses_A" })
    p.store.ledger(SLUG, { type: "verify-start", source: "claim", turn: 3, by: "tick", revision: verifying.revision, token: "tok-verify-1", pid: process.pid, deadlineAt: 1 })
    const revisionBeforeClaim = verifying.revision
    // ocg claim writes the live run (bumping its revision) without changing the verification
    const bin = join(import.meta.dir, "..", "..", "cli", "ocg.ts")
    const bun = Bun.which("bun")
    const claimed = spawnSync(bun!, [bin, "claim", "--summary", "claimed after the kill", "--evidence", "C1=ran", "--session", "ses_A"], { cwd: p.root, encoding: "utf8", timeout: 30_000 })
    expect(claimed.status).toBe(0)
    const afterClaim = p.store.readRun(SLUG)!
    expect(afterClaim.status).toBe("verifying")
    expect(afterClaim.revision!).toBeGreaterThan(revisionBeforeClaim!)
    expect(afterClaim.verifyTick?.token).toBe("tok-verify-1")
    // the next Stop of the bound session still recovers the dead tick's verifying run (the claim it carries is held
    // without a verifier here, but the run itself is returned to running with the interrupted verdict)
    const result = await tick({ root: p.root, store: p.store, recentEvents: (slug, n) => p.store.recent(slug, n), env: claudeEnv, payload: STOP_A, fingerprint: () => "fp", now: 1_000_000 })
    expect(result.log.join(" ")).toContain("was left verifying by an earlier tick")
    const recovered = p.store.readRun(SLUG)!
    expect(recovered.status).toBe("running")
    expect(recovered.reason).toBe("verification interrupted")
    expect(recovered.verifyTick).toBeUndefined()
    expect(p.store.recent(SLUG, 100).some((e) => e.type === "verify-interrupted")).toBe(true)
  })

  test("a tick killed between writing run.json (verifying marker) and appending verify-start is recovered by the next Stop, even with an earlier tick line (T249 round 3)", async () => {
    const p = project()
    const base = verifyingRun(p.store)
    p.store.ledger(SLUG, { type: "start", runId: RUN, sessionID: "ses_A" })
    // an earlier tick's verify-start line is in the ledger (token does not match this verification)
    p.store.ledger(SLUG, { type: "verify-start", source: "claim", turn: 2, by: "tick", revision: base.revision, token: "tok-earlier", pid: process.pid, deadlineAt: 1 })
    // the tick wrote run.json with its verifying marker, then died before appending its own verify-start line
    base.verifyTick = { token: "tok-gap", at: 1, pid: process.pid, deadlineAt: 1 }
    expect(p.store.writeRun(base).written).toBe(true)
    expect(p.store.readRun(SLUG)!.status).toBe("verifying")
    const result = await tick({ root: p.root, store: p.store, recentEvents: (slug, n) => p.store.recent(slug, n), env: claudeEnv, payload: STOP_A, fingerprint: () => "fp", now: 1_000_000 })
    expect(result.log.join(" ")).toContain("was left verifying by an earlier tick")
    const recovered = p.store.readRun(SLUG)!
    expect(recovered.status).toBe("running")
    expect(recovered.reason).toBe("verification interrupted")
    expect(recovered.verifyTick).toBeUndefined()
    expect(p.store.recent(SLUG, 100).some((e) => e.type === "verify-interrupted")).toBe(true)
  })
})

describe("a tick verify-start from released v0.14.3 (by tick, no revision) is surfaced for the owner to recover (T249 review)", () => {
  test("status names the legacy tick verification with the resume/abort commands; a tick leaves it alone; the owner's resume recovers it", async () => {
    const p = project()
    const state = verifyingRun(p.store)
    p.store.ledger(SLUG, { type: "verify-start", source: "claim", turn: 3, by: "tick" })
    for (const status of [await readStatus(p.root), await readStatus(p.root, { slug: SLUG })]) {
      expect(status.status).toBe("verifying")
      expect(status.recovery).toMatchObject({ reason: "legacy-tick-verify-start", resume: `/goal resume ${SLUG}`, abort: `/goal abort ${SLUG}` })
      expect(status.recovery!.note).toContain("released v0.14.3")
      expect(status.recovery!.note).toContain(`/goal resume ${SLUG}`)
      expect(status.recovery!.note).toContain(`/goal abort ${SLUG}`)
    }
    const before = JSON.stringify(p.store.readRun(SLUG))
    const result = await tick({ root: p.root, store: p.store, recentEvents: (slug, n) => p.store.recent(slug, n), env: claudeEnv, payload: STOP_A, fingerprint: () => "fp", now: 1_000_000 })
    expect(JSON.parse(result.stdout)).toEqual({ final: false })
    expect(p.store.readRun(SLUG)!.status).toBe("verifying")
    expect(JSON.stringify(p.store.readRun(SLUG))).toBe(before)
    const host = {
      timers: new Map(),
      runs: new Map([["ses_A", state]]),
      loaded: new Map(),
      store: { archive: () => {}, ledger: () => {}, recent: (slug: string, n: number) => p.store.recent(slug, n) },
      amendmentReviews: { all: () => [], get: () => undefined },
      persist: (s: RunState) => ({ written: true, status: s.status }),
      transcript: async () => {},
      factsOf: () => ({ busy: true }),
      executionRoot: () => p.root,
      admit: async () => {},
    } as unknown as OwnerActionHost
    expect(await ownerActionGuard(host, { sessionID: "ses_owner", action: "resume", state })).toBeUndefined()
    const resumed = await applyOwnerAction(host, { sessionID: "ses_owner", action: "resume", state, contract })
    expect(resumed).toMatchObject({ ok: true })
    expect(state.status).toBe("running")
  })
})
