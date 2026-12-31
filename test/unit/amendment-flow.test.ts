import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { loadContractProvider, loadCore, resetContractProvider } from "../../src/contract/provider"
import { amendmentDiff } from "../../src/engine/amendment"
import { AmendmentFlow, type AmendmentHost } from "../../src/engine/amendment-flow"
import { AmendmentStore, recoveryChoices, type AmendmentRequest } from "../../src/engine/amendments"
import { DecisionStore } from "../../src/engine/decisions"
import { ownedElsewhere } from "../../src/engine/owner-reviews"
import { LaunchStore } from "../../src/engine/launches"
import { divergenceRefusal, type ContractCache } from "../../src/engine/locked-contract"
import { initialRun, type RunState } from "../../src/engine/state"
import { announceAfterWrite, Store } from "../../src/engine/store"
import type { SessionFacts } from "../../src/engine/turn-application"
import { M, type EngineMessage } from "../../src/server/messages"

// Pins three members of the amendment state machine as they run today:
// applyByPolicy (the agent-policy commit), resolveRecovery (the owner's
// adopt / restore / leave answer to a divergence review) and
// revertPolicyChange (the owner undo of an agent-policy generation), against a
// real fixture Store and AmendmentStore. Written from the code moved out of
// src/server/app.ts in T225 (slice 9 of docs/research/app-split-plan.md).

const YAML = `schema: goal/v1
id: demo
title: demo goal
intent: {verbatim: pin the amendment flow}
outcome: the moved flow does what app.ts did
non_goals: [other files]
criteria:
  - id: C1
    statement: marker passes
    check: {kind: command, run: "true", timeout: 30}
plan:
  - {id: S1, title: Record it, proves: [C1]}
autonomy: {amend: [timeout, recover]}
`
const TIMEOUT = YAML.replace("timeout: 30}", "timeout: 90}")

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ocgoal-amendment-flow-"))
  roots.push(root)
  const store = new Store(root, undefined, { log: () => {} })
  const reviews = new AmendmentStore(join(root, ".owner-amendments.json"))
  const decisions = new DecisionStore(join(root, ".owner-decisions.json"))
  const notices: Array<{ sessionID: string | undefined; message: EngineMessage }> = []
  const updates: string[] = []
  const emitted: Array<{ name: string; data: any }> = []
  // T317: the host announces every settled decision (GoalApp.announceSettled); the fixture does the same.
  decisions.onSettled = (p, close) => { emitted.push({ name: "decision.resolved", data: { sessionID: p.sessionID, kind: p.kind, decisionId: p.id, via: close.via } }) }
  const runs = new Map<string, RunState>()
  const loaded: ContractCache = new Map()
  const facts = new Map<string, SessionFacts>()
  const pendingDecisions = new Map<string, { id: string; kind: string }>()
  const host: AmendmentHost = {
    serial: async (fn) => fn(),
    runs, loaded, timers: new Map(), store,
    amendmentReviews: reviews,
    launches: new LaunchStore(join(root, ".owner-launches.json")),
    decisions,
    pendingDecisions,
    pendingFormDecisions: new Map(),
    recoveredAmendmentRuns: new Set(),
    rpc: () => ({ events: { emit: async (name: any, data: any) => { emitted.push({ name, data }) } } }),
    factsOf: (sessionID) => {
      const f = facts.get(sessionID) ?? { busy: false, forms: new Set<string>(), deferred: [] }
      facts.set(sessionID, f)
      return f
    },
    persist: (state, options = {}) => {
      const outcome = store.writeRun(state, options.replace ? { replace: true } : {})
      announceAfterWrite((event) => store.ledger(state.slug, event), outcome.written, options.announce)
      return outcome
    },
    journal: (slug, outcome, events = []) => announceAfterWrite((event) => store.ledger(slug, event), outcome.written, events),
    emitUpdate: (state) => { updates.push(state.slug) },
    notice: (sessionID, message) => { notices.push({ sessionID, message }) },
    transcript: async () => {},
    resumeAccepted: async () => undefined,
    lookAgain: () => {},
    presentAmendment: async () => {},
    actorIsLive: async () => false,
    ownerMessages: async () => [],
    sendRevisionPrompt: async () => {},
    cancelForm: async () => {},
    interruptSession: async () => undefined,
    formState: async () => undefined,
    heldDecision: () => undefined,
  }
  const flow = new AmendmentFlow(host)
  const parsed = parseContract(YAML, { slug: "demo" })
  /** A paused run locked to YAML, written to run.json and to the run map. */
  const goal = () => {
    mkdirSync(store.dir("demo"), { recursive: true })
    writeFileSync(store.contractPath("demo"), YAML)
    store.writeContractSnapshot("demo", "run_1", parsed.lock, YAML)
    const state = initialRun(parsed.contract!, { sessionID: "ses_a", runId: "run_1", lock: parsed.lock, now: 1000 })
    state.status = "paused"
    store.writeRun(state)
    runs.set(state.sessionID, state)
    return state
  }
  const ledger = () => store.readLedger("demo", 500).map(({ t, ...rest }) => rest)
  /** A divergence review of TIMEOUT on disk, bound to a form so an answer selects a choice. */
  const divergence = (state: RunState) => {
    writeFileSync(store.contractPath("demo"), TIMEOUT)
    const next = parseContract(TIMEOUT, { slug: "demo" })
    const p = reviews.create({
      sessionID: "ses_b", targetSessionID: state.sessionID, slug: "demo", runId: state.runId, lock: state.lock, nextLock: next.lock, nextText: TIMEOUT,
      rationale: "recover an out-of-band disk contract", diff: amendmentDiff(parsed.contract!, next.contract!), title: next.contract!.title,
      createdAt: 2000, expiresAt: 0, expiryPolicy: "target", issuerPID: process.pid, recovery: { provenance: [] }, question: "Recover?",
    })
    const bound = reviews.bind({ id: "form_1", sessionID: "ses_b", fields: [{ key: "action", title: p.question, options: recoveryChoices.map((c) => ({ value: c.label, label: c.label })) }] })!
    return { request: bound, next }
  }
  return { root, store, reviews, decisions, notices, updates, emitted, runs, loaded, pendingDecisions, flow, parsed, goal, ledger, divergence }
}

describe("applyByPolicy", () => {
  test("commits an in-policy amendment through the write-ahead journal and records it as agent-policy", () => {
    const f = fixture()
    const state = f.goal()
    state.claim = { at: 1, turn: 1 } as any
    const next = parseContract(TIMEOUT, { slug: "demo" })
    const result = f.flow.applyByPolicy("ses_a", state, f.parsed.contract!, next.contract!, next.lock, TIMEOUT, "longer timeout", ["timeout"], false)
    const p = f.reviews.get(result.decisionId)!
    expect(result).toEqual({ ok: true, applied: true, appliedBy: "agent-policy", decisionId: p.id, slug: "demo", runId: "run_1", lock: f.parsed.lock, nextLock: next.lock, policyClasses: ["timeout"], diff: p.diff,
      message: `Applied under the owner-set autonomy policy (timeout); journalled as ${p.id} and revertible by the owner. Re-read the contract before continuing.` })
    expect(p.status).toBe("succeeded")
    expect(p.appliedBy).toBe("agent-policy")
    expect(p.result).toBe("Applied by the agent under the owner-set policy (timeout); the owner may undo it with /goal revert demo.")
    expect(p.question).toStartWith("Agent-applied amendment of demo under the owner-set autonomy policy (timeout).")
    expect(state.lock).toBe(next.lock)
    expect(state.claim).toBeUndefined()
    expect(f.store.readContract("demo")?.lock).toBe(next.lock)
    expect(f.store.readRun("demo")?.lock).toBe(next.lock)
    expect(f.loaded.get("demo")).toEqual({ contract: next.contract!, lock: next.lock, text: TIMEOUT })
    expect(f.ledger().map((e) => e.type)).toEqual(["amended"])
    expect(f.ledger()[0]).toMatchObject({ decisionId: p.id, by: "agent-policy", policyClasses: ["timeout"], oldLock: f.parsed.lock, newLock: next.lock })
    expect(f.notices).toEqual([{ sessionID: "ses_a", message: M.policyApplied("amendment", "timeout", p.diff.summary, "demo") }])
    expect(f.updates).toEqual(["demo"])
  })

  test("a recovery adoption also journals divergence-adopted and invalidates the session's pending decision", async () => {
    const f = fixture()
    const state = f.goal()
    const decision = f.decisions.create({ sessionID: "ses_a", slug: "demo", kind: "resume", question: "Resume?", createdAt: 1, expiresAt: 0, issuerPID: process.pid } as any)
    f.pendingDecisions.set("ses_a", { id: decision.id, kind: "resume" })
    const next = parseContract(TIMEOUT, { slug: "demo" })
    const result = f.flow.applyByPolicy("ses_b", state, f.parsed.contract!, next.contract!, next.lock, TIMEOUT, "out-of-band disk edit", ["timeout"], true)
    expect(f.reviews.get(result.decisionId)!.question).toStartWith("Agent-applied divergence recovery of demo")
    expect(f.ledger().map((e) => e.type)).toEqual(["amended", "decision-invalidated", "divergence-adopted"])
    expect(f.ledger()[1]).toEqual({ type: "decision-invalidated", decision: decision.id, reason: "contract generation amended" })
    expect(f.ledger()[2]).toEqual({ type: "divergence-adopted", by: "agent-policy", decisionId: result.decisionId, oldLock: f.parsed.lock, newLock: next.lock, policyClasses: ["timeout"] })
    expect(f.decisions.get(decision.id)?.status).toBe("cancelled")
    expect(f.pendingDecisions.has("ses_a")).toBe(false)
    await Promise.resolve()
    expect(f.emitted).toEqual([{ name: "decision.resolved", data: { sessionID: "ses_a", kind: "resume", decisionId: decision.id, via: "amendment-invalidated" } }])
    expect(f.notices[0]!.message).toEqual(M.policyApplied("divergence recovery", "timeout", result.diff.summary, "demo"))
  })
})

describe("resolveRecovery", () => {
  test("no selected choice leaves the divergence and touches nothing else", async () => {
    const f = fixture()
    const state = f.goal()
    const { request } = f.divergence(state)
    await f.flow.resolveRecovery(request, {})
    expect(f.reviews.get(request.id)).toMatchObject({ status: "rejected", result: "Owner left the divergence unchanged; nothing applied." })
    expect(f.ledger()).toEqual([{ type: "divergence-left", by: "owner", decisionId: request.id, lock: request.lock, diskLock: request.nextLock }])
    expect(readFileSync(f.store.contractPath("demo"), "utf8")).toBe(TIMEOUT)
    expect(f.notices).toEqual([])
  })

  test("Adopt makes the disk bytes a new generation and keeps the run paused", async () => {
    const f = fixture()
    const state = f.goal()
    const { request, next } = f.divergence(state)
    await f.flow.resolveRecovery(request, { action: "Adopt disk version" })
    expect(state.lock).toBe(next.lock)
    expect(state.status).toBe("paused")
    expect(f.store.readRun("demo")?.lock).toBe(next.lock)
    expect(f.reviews.get(request.id)).toMatchObject({ status: "succeeded", result: `Adopted the disk contract as ${next.lock}; the goal stays paused.` })
    expect(f.ledger().map((e) => e.type)).toEqual(["amended", "divergence-adopted"])
    expect(f.ledger()[1]).toEqual({ type: "divergence-adopted", by: "owner", decisionId: request.id, oldLock: request.lock, newLock: request.nextLock })
    expect(f.notices).toEqual([{ sessionID: "ses_b", message: M.divergenceAdopted("demo") }])
    expect(f.updates).toEqual(["demo"])
  })

  test("Restore writes the locked bytes back, keeps the disk bytes and supersedes a matching proposal", async () => {
    const f = fixture()
    const state = f.goal()
    const { request } = f.divergence(state)
    const other = f.reviews.create({ ...request, sessionID: "ses_c", recovery: undefined, question: "Amend?" } as Omit<AmendmentRequest, "id" | "status">, { keepOthers: true })
    await f.flow.resolveRecovery(request, { action: "Restore locked version" })
    expect(readFileSync(f.store.contractPath("demo"), "utf8")).toBe(YAML)
    const done = f.reviews.get(request.id)!
    expect(done.status).toBe("succeeded")
    const kept = done.result!.match(/kept at (.+)\.$/)![1]!
    expect(done.result).toBe(`Restored the locked contract ${request.lock}; the disk bytes are kept at ${kept}.`)
    expect(readFileSync(kept, "utf8")).toBe(TIMEOUT)
    expect(f.reviews.get(other.id)).toMatchObject({ status: "cancelled", result: `Owner restored the locked generation (recovery ${request.id}); this proposal was not accepted.` })
    expect(f.ledger()).toEqual([
      { type: "amendment-review-superseded", decisionId: other.id, restoredBy: request.id, actionExecuted: false },
      { type: "divergence-restored", by: "owner", decisionId: request.id, lock: request.lock, discardedLock: request.nextLock, kept },
    ])
    expect(f.notices).toEqual([{ sessionID: "ses_b", message: M.divergenceRestored("demo") }])
    expect(state.lock).toBe(f.parsed.lock)
  })

  test("T309: Adopt cancels a superseded proposal before run.json shows the adopted lock", async () => {
    const f = fixture()
    const state = f.goal()
    const { request, next } = f.divergence(state)
    const other = f.reviews.create({ ...request, sessionID: "ses_c", recovery: undefined, question: "Amend?" } as Omit<AmendmentRequest, "id" | "status">, { keepOthers: true })
    const seen: string[] = []
    const writeRun = f.store.writeRun.bind(f.store)
    f.store.writeRun = ((run: RunState, options?: any) => {
      // What a reader of .owner-amendments.json sees at the moment the new lock is written.
      if (run.lock === next.lock) seen.push(new AmendmentStore(join(f.root, ".owner-amendments.json")).get(other.id)!.status)
      return writeRun(run, options)
    }) as typeof f.store.writeRun
    await f.flow.resolveRecovery(request, { action: "Adopt disk version" })
    expect(f.store.readRun("demo")?.lock).toBe(next.lock)
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((status) => status === "cancelled")).toBe(true)
    expect(f.reviews.get(other.id)).toMatchObject({ status: "cancelled", result: `Generation accepted by ${request.id}; this unanswered proposal was superseded, not replayed.` })
  })

  test("T309: an Adopt that fails before writing (locked snapshot missing) leaves the superseded proposal pending", async () => {
    const f = fixture()
    const state = f.goal()
    const { request } = f.divergence(state)
    const other = f.reviews.create({ ...request, sessionID: "ses_c", recovery: undefined, question: "Amend?" } as Omit<AmendmentRequest, "id" | "status">, { keepOthers: true })
    // The live host holds the locked contract in its cache; only the snapshot file is gone.
    f.loaded.set("demo", { contract: f.parsed.contract!, lock: f.parsed.lock, text: YAML })
    rmSync(join(f.store.dir("demo"), "evidence", "run_1"), { recursive: true, force: true })
    await f.flow.resolveRecovery(request, { action: "Adopt disk version" })
    expect(f.store.readRun("demo")?.lock).toBe(f.parsed.lock)
    expect(f.ledger().map((e) => e.type)).toEqual(["amendment-commit-interrupted"])
    expect(f.reviews.get(other.id)?.status).toBe("pending")
    expect(() => f.flow.recoverAmendmentCommits()).toThrow()
    expect(f.reviews.get(other.id)?.status).toBe("pending")
  })

  test("T309: an Adopt whose run.json write is refused by a newer revision restores the superseded proposal", async () => {
    const f = fixture()
    const state = f.goal()
    const { request, next } = f.divergence(state)
    const other = f.reviews.create({ ...request, sessionID: "ses_c", recovery: undefined, question: "Amend?" } as Omit<AmendmentRequest, "id" | "status">, { keepOthers: true })
    const writeRun = f.store.writeRun.bind(f.store)
    f.store.writeRun = ((run: RunState, options?: any) => {
      // A concurrent writer lands a newer generation of the old lock first.
      if (run.lock === next.lock) { const disk = f.store.readRun("demo")!; writeRun({ ...disk, revision: (disk.revision ?? 0) + 5 }) }
      return writeRun(run, options)
    }) as typeof f.store.writeRun
    await f.flow.resolveRecovery(request, { action: "Adopt disk version" })
    expect(f.store.readRun("demo")?.lock).toBe(f.parsed.lock)
    expect(f.reviews.get(other.id)).toMatchObject({ status: "pending" })
    expect(f.reviews.get(other.id)?.result).toBeUndefined()
    const restored = f.ledger().find((e) => e.type === "amendment-review-restored") as any
    expect(restored).toMatchObject({ decisionId: other.id, acceptedDecisionId: request.id, status: "pending" })
    expect(restored.reason).toContain("newer generation")
    // goal.yaml is edited before reload: recovery cannot redo the generation.
    writeFileSync(f.store.contractPath("demo"), YAML.replace("title: demo goal", "title: edited again"))
    expect(() => f.flow.recoverAmendmentCommits()).toThrow()
    expect(f.reviews.get(other.id)?.status).toBe("pending")
  })

  test("T309: a cancel hook that throws at the second proposal restores the first", async () => {
    const f = fixture()
    const state = f.goal()
    const { request } = f.divergence(state)
    const others = ["ses_c", "ses_d"].map((sessionID) => f.reviews.create({ ...request, sessionID, recovery: undefined, question: "Amend?" } as Omit<AmendmentRequest, "id" | "status">, { keepOthers: true }))
    const ledger = f.store.ledger.bind(f.store)
    let superseded = 0
    f.store.ledger = ((slug: string, event: any, options?: any) => {
      if (event.type === "amendment-review-superseded" && ++superseded === 2) throw new Error("simulated ledger append failure")
      return ledger(slug, event, options)
    }) as typeof f.store.ledger
    await f.flow.resolveRecovery(request, { action: "Adopt disk version" })
    expect(f.store.readRun("demo")?.lock).toBe(f.parsed.lock)
    for (const other of others) {
      expect(f.reviews.get(other.id)?.status).toBe("pending")
      expect(f.reviews.get(other.id)?.cancelledFor).toBeUndefined()
    }
    expect(f.ledger().filter((e) => e.type === "amendment-review-restored").map((e: any) => e.decisionId).sort()).toEqual(others.map((o) => o.id).sort())
  })

  /** Adopt, then "crash" between the cancel and the run.json write: no in-process restore runs. */
  async function crashBetweenCancelAndRunWrite(f: ReturnType<typeof fixture>) {
    const state = f.goal()
    const { request, next } = f.divergence(state)
    const other = f.reviews.create({ ...request, sessionID: "ses_c", recovery: undefined, question: "Amend?" } as Omit<AmendmentRequest, "id" | "status">, { keepOthers: true })
    const writeRun = f.store.writeRun
    const flow = f.flow as any
    f.store.writeRun = ((run: RunState, options?: any) => {
      if (run.lock === next.lock) throw new Error("simulated crash before run.json")
      return writeRun.call(f.store, run, options)
    }) as typeof f.store.writeRun
    flow.restoreSuperseded = () => {}
    await f.flow.resolveRecovery(request, { action: "Adopt disk version" })
    expect(f.reviews.get(other.id)).toMatchObject({ status: "cancelled", cancelledFor: { lock: next.lock, by: request.id, status: "pending" } })
    expect(f.store.readRun("demo")?.lock).toBe(f.parsed.lock)
    // Reload: the dead process's in-memory hooks are gone.
    f.store.writeRun = writeRun
    delete flow.restoreSuperseded
    return { request, next, other }
  }

  test("T309: a crash between the cancel and run.json, then a goal.yaml edit, restores the proposal on reload", async () => {
    const f = fixture()
    const { request, other } = await crashBetweenCancelAndRunWrite(f)
    writeFileSync(f.store.contractPath("demo"), YAML.replace("title: demo goal", "title: edited again"))
    expect(() => f.flow.recoverAmendmentCommits()).toThrow()
    expect(f.reviews.get(other.id)?.status).toBe("pending")
    expect(f.reviews.get(other.id)?.result).toBeUndefined()
    expect(f.reviews.get(other.id)?.cancelledFor).toBeUndefined()
    expect(f.ledger().find((e) => e.type === "amendment-review-restored")).toMatchObject({ decisionId: other.id, acceptedDecisionId: request.id, status: "pending" })
    expect(f.store.readRun("demo")?.lock).toBe(f.parsed.lock)
  })

  test("T309: a crash between the cancel and run.json, then a normal reload, adopts the lock and keeps the proposal cancelled", async () => {
    const f = fixture()
    const { request, next, other } = await crashBetweenCancelAndRunWrite(f)
    f.flow.recoverAmendmentCommits()
    expect(f.store.readRun("demo")?.lock).toBe(next.lock)
    expect(f.reviews.get(request.id)?.status).toBe("succeeded")
    expect(f.reviews.get(other.id)).toMatchObject({ status: "cancelled", result: `Generation accepted by ${request.id}; this unanswered proposal was superseded, not replayed.` })
  })

  /** A dead owner's crash receipt: the accepted review is executing under a pid that has exited. */
  async function deadOwnerCrash(f: ReturnType<typeof fixture>) {
    const crashed = await crashBetweenCancelAndRunWrite(f)
    const dead = Bun.spawnSync(["true"]).pid
    const file = join(f.root, ".owner-amendments.json")
    const data = JSON.parse(readFileSync(file, "utf8"))
    data.requests[crashed.request.id].issuerPID = dead
    writeFileSync(file, JSON.stringify(data, null, 2))
    return crashed
  }
  /** Run startup recovery in a real second process against the same root. */
  const peer = (root: string) => {
    const out = Bun.spawnSync(["bun", join(import.meta.dir, "../fixtures/amendment-recovery-peer/recover.ts"), root], { stdout: "pipe", stderr: "pipe" })
    if (out.exitCode !== 0) throw new Error(out.stderr.toString())
    return JSON.parse(out.stdout.toString().trim().split("\n").pop()!) as { pid: number; error?: string; reviews: Array<{ id: string; status: string; issuerPID: number }>; lock?: string }
  }

  test("T309: a peer that starts while this process recovers a dead owner's commit sees a live owner and restores nothing", async () => {
    const f = fixture()
    const { request, next, other } = await deadOwnerCrash(f)
    const writeRun = f.store.writeRun
    let seen: ReturnType<typeof peer> | undefined
    f.store.writeRun = ((run: RunState, options?: any) => {
      const outcome = writeRun.call(f.store, run, options)
      // The new lock is on disk; this process has not marked the acceptance succeeded yet.
      if (run.lock === next.lock && !seen) seen = peer(f.root)
      return outcome
    }) as typeof f.store.writeRun
    f.flow.recoverAmendmentCommits()
    expect(seen?.lock).toBe(next.lock)
    expect(seen?.reviews.find((p) => p.id === request.id)).toMatchObject({ status: "executing", issuerPID: process.pid })
    expect(seen?.reviews.find((p) => p.id === other.id)?.status).toBe("cancelled")
    expect(f.store.readRun("demo")?.lock).toBe(next.lock)
    expect(f.reviews.get(request.id)?.status).toBe("succeeded")
    expect(f.reviews.get(other.id)?.status).toBe("cancelled")
  })

  test("T309: a peer that runs recovery just before this process writes run.json cannot make it restore an adopted generation", async () => {
    const f = fixture()
    const { request, next, other } = await deadOwnerCrash(f)
    const writeRun = f.store.writeRun
    let seen: ReturnType<typeof peer> | undefined
    f.store.writeRun = ((run: RunState, options?: any) => {
      if (run.lock === next.lock && !seen) seen = peer(f.root)
      return writeRun.call(f.store, run, options)
    }) as typeof f.store.writeRun
    try { f.flow.recoverAmendmentCommits() } catch { /* judged by the stores below */ }
    expect(seen?.error).toBeUndefined()
    expect(f.store.readRun("demo")?.lock).toBe(next.lock)
    expect(f.reviews.get(request.id)?.status).toBe("succeeded")
    expect(f.reviews.get(other.id)?.status).toBe("cancelled")
    expect(f.ledger().filter((e: any) => e.type === "amendment-review-restored" && e.reason.includes("not adopted"))).toEqual([])
  })

  test("T309: adoptFailed never restores once run.json already holds the accepted lock", async () => {
    const f = fixture()
    const state = f.goal()
    const { request, next } = f.divergence(state)
    const other = f.reviews.create({ ...request, sessionID: "ses_c", recovery: undefined, question: "Amend?" } as Omit<AmendmentRequest, "id" | "status">, { keepOthers: true })
    const writeRun = f.store.writeRun.bind(f.store)
    f.store.writeRun = ((run: RunState, options?: any) => {
      // A peer adopted the same generation first, at a newer revision: this write is refused.
      if (run.lock === next.lock) writeRun({ ...run, revision: (run.revision ?? 0) + 5 })
      return writeRun(run, options)
    }) as typeof f.store.writeRun
    await f.flow.resolveRecovery(request, { action: "Adopt disk version" })
    expect(f.store.readRun("demo")?.lock).toBe(next.lock)
    expect(f.reviews.get(other.id)?.status).toBe("cancelled")
    expect(f.ledger().filter((e) => e.type === "amendment-review-restored")).toEqual([])
  })

  /** A healthy project: a normal adoption left the superseded proposal cancelled, with its stamp. */
  async function healthyAdoption(f: ReturnType<typeof fixture>) {
    const state = f.goal()
    const { request, next } = f.divergence(state)
    const other = f.reviews.create({ ...request, sessionID: "ses_c", recovery: undefined, question: "Amend?" } as Omit<AmendmentRequest, "id" | "status">, { keepOthers: true })
    await f.flow.resolveRecovery(request, { action: "Adopt disk version" })
    expect(f.reviews.get(request.id)?.status).toBe("succeeded")
    expect(f.reviews.get(other.id)).toMatchObject({ status: "cancelled", cancelledFor: { lock: next.lock, by: request.id } })
    return { request, next, other }
  }
  /** Another live process holds the review store lock for `ms`. */
  async function holdStoreLock(root: string, ms: number) {
    const lock = join(root, ".owner-amendments.json.lock")
    const holder = Bun.spawn(["bun", "-e", `require("node:fs").writeFileSync(${JSON.stringify(lock)}, String(process.pid)); setTimeout(() => { require("node:fs").unlinkSync(${JSON.stringify(lock)}); process.exit(0) }, ${ms})`])
    for (let i = 0; i < 200 && !existsSync(lock); i++) await Bun.sleep(10)
    expect(existsSync(lock)).toBe(true)
    return holder
  }

  test("T309: a healthy project starts while another process holds the review store lock", async () => {
    const f = fixture()
    const { other } = await healthyAdoption(f)
    const holder = await holdStoreLock(f.root, 5000)
    try {
      const before = readFileSync(join(f.root, ".owner-amendments.json"), "utf8")
      expect(() => f.flow.recoverAmendmentCommits()).not.toThrow()
      expect(readFileSync(join(f.root, ".owner-amendments.json"), "utf8")).toBe(before)
      expect(f.reviews.get(other.id)?.status).toBe("cancelled")
    } finally { holder.kill(); await holder.exited }
  })

  test("T309: a restore that needs the review store lock waits for a briefly held lock", async () => {
    const f = fixture()
    const { other } = await crashBetweenCancelAndRunWrite(f)
    writeFileSync(f.store.contractPath("demo"), YAML.replace("title: demo goal", "title: edited again"))
    const holder = await holdStoreLock(f.root, 400)
    let error: unknown
    try { f.flow.recoverAmendmentCommits() } catch (e) { error = e }
    await holder.exited
    // The recovered commit itself is refused (goal.yaml was edited), never the lock.
    expect(String(error)).toContain("changed outside the reviewed generation")
    expect(f.reviews.get(other.id)?.status).toBe("pending")
  })

  test("T309: 25 simultaneous two-process starts of a healthy project all recover", async () => {
    const f = fixture()
    await healthyAdoption(f)
    const script = join(import.meta.dir, "../fixtures/amendment-recovery-peer/recover.ts")
    const start = async () => {
      const child = Bun.spawn(["bun", script, f.root], { stdout: "pipe", stderr: "pipe" })
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
      if (code !== 0) return { error: err }
      return JSON.parse(out.trim().split("\n").pop()!) as { error?: string }
    }
    const failures: string[] = []
    for (let round = 0; round < 25; round++)
      for (const r of await Promise.all([start(), start()])) if (r.error) failures.push(`round ${round}: ${r.error}`)
    expect(failures).toEqual([])
  }, 120000)

  test("T309: a receipt whose pid was reused by a newer process is recovered, not taken as owned", async () => {
    const f = fixture()
    const { request, next } = await crashBetweenCancelAndRunWrite(f)
    const reused = Bun.spawn(["sleep", "30"])
    try {
      const file = join(f.root, ".owner-amendments.json")
      const data = JSON.parse(readFileSync(file, "utf8"))
      // The issuer started ten minutes ago; the live process with that pid started just now.
      Object.assign(data.requests[request.id], { issuerPID: reused.pid, issuerStartedAt: Date.now() - 600_000 })
      writeFileSync(file, JSON.stringify(data, null, 2))
      f.flow.recoverAmendmentCommits()
      expect(f.store.readRun("demo")?.lock).toBe(next.lock)
      expect(f.reviews.get(request.id)).toMatchObject({ status: "succeeded", issuerPID: process.pid })
    } finally { reused.kill(); await reused.exited }
  })

  test("T309: a review issued before a restart and accepted by this process is not taken for a reused pid by a peer starting mid-commit", async () => {
    const f = fixture()
    const state = f.goal()
    const { request, next } = f.divergence(state)
    const other = f.reviews.create({ ...request, sessionID: "ses_c", recovery: undefined, question: "Amend?" } as Omit<AmendmentRequest, "id" | "status">, { keepOthers: true })
    // Issued by the server that ran before the restart: a dead pid with its own, older start time.
    const file = join(f.root, ".owner-amendments.json")
    const data = JSON.parse(readFileSync(file, "utf8"))
    Object.assign(data.requests[request.id], { issuerPID: Bun.spawnSync(["true"]).pid, issuerStartedAt: Date.now() - 600_000 })
    writeFileSync(file, JSON.stringify(data, null, 2))
    const writeRun = f.store.writeRun
    let seen: ReturnType<typeof peer> | undefined
    f.store.writeRun = ((run: RunState, options?: any) => {
      // This process has reserved and cancelled; a peer starts before run.json is written.
      if (run.lock === next.lock && !seen) seen = peer(f.root)
      return writeRun.call(f.store, run, options)
    }) as typeof f.store.writeRun
    await f.flow.resolveRecovery(f.reviews.get(request.id)!, { action: "Adopt disk version" })
    expect(seen?.error).toBeUndefined()
    expect(seen?.reviews.find((p) => p.id === request.id)).toMatchObject({ status: "executing", issuerPID: process.pid })
    expect(seen?.reviews.find((p) => p.id === other.id)?.status).toBe("cancelled")
    expect(f.store.readRun("demo")?.lock).toBe(next.lock)
    expect(f.reviews.get(request.id)).toMatchObject({ status: "succeeded", issuerPID: process.pid })
    expect(f.reviews.get(other.id)?.status).toBe("cancelled")
    expect(f.ledger().filter((e) => e.type === "amendment-review-restored")).toEqual([])
  })

  test("T309: a receipt with no issuerStartedAt is judged by its pid alone", () => {
    const live = Bun.spawn(["sleep", "30"])
    try {
      expect(ownedElsewhere({ issuerPID: live.pid })).toBe(true)
      expect(ownedElsewhere({ issuerPID: live.pid, issuerStartedAt: Date.now() - 600_000 })).toBe(false)
      expect(ownedElsewhere({ issuerPID: Bun.spawnSync(["true"]).pid })).toBe(false)
    } finally { live.kill() }
  })

  test("a changed binding fails the review and applies nothing", async () => {
    const f = fixture()
    const state = f.goal()
    const { request } = f.divergence(state)
    f.runs.clear()
    await f.flow.resolveRecovery(request, { action: "Adopt disk version" })
    expect(f.reviews.get(request.id)).toMatchObject({ status: "failed", result: "Run or disk contract changed since review; nothing applied." })
    expect(f.ledger()).toEqual([{ type: "divergence-recovery-failed", decisionId: request.id, reason: "review binding changed" }])
    expect(f.notices).toEqual([{ sessionID: "ses_b", message: M.divergenceChanged() }])
    expect(f.store.readRun("demo")?.lock).toBe(f.parsed.lock)
  })
})

describe("revertPolicyChange", () => {
  test("refuses when no agent-applied change is the current generation", () => {
    const f = fixture()
    const state = f.goal()
    expect(f.flow.revertPolicyChange(state)).toEqual({ ok: false, message: "No agent-applied change is the current generation of this goal; nothing to revert." })
    expect(f.ledger()).toEqual([])
  })

  test("restores the prior locked bytes as a new journalled owner-revert generation", () => {
    const f = fixture()
    const state = f.goal()
    const next = parseContract(TIMEOUT, { slug: "demo" })
    const applied = f.flow.applyByPolicy("ses_a", state, f.parsed.contract!, next.contract!, next.lock, TIMEOUT, "longer timeout", ["timeout"], false)
    f.notices.length = 0
    const result = f.flow.revertPolicyChange(state)
    const revert = f.reviews.all().find((p) => p.appliedBy === "owner-revert")!
    expect(result).toEqual({ ok: true, message: `Reverted demo to ${f.parsed.lock.slice(0, 12)} (undoing agent change ${applied.decisionId}); journalled as ${revert.id}.` })
    expect(revert).toMatchObject({ status: "succeeded", result: `Reverted to ${f.parsed.lock}.`, rationale: `owner reverted agent-policy change ${applied.decisionId}` })
    expect(state.lock).toBe(f.parsed.lock)
    expect(readFileSync(f.store.contractPath("demo"), "utf8")).toBe(YAML)
    expect(f.loaded.get("demo")?.lock).toBe(f.parsed.lock)
    expect(f.ledger().map((e) => e.type)).toEqual(["amended", "amended", "reverted"])
    expect(f.ledger()[2]).toEqual({ type: "reverted", by: "owner", decisionId: revert.id, revertedDecisionId: applied.decisionId, from: next.lock, to: f.parsed.lock })
    expect(f.notices).toEqual([])
  })

  test("a divergent disk contract refuses with the divergence refusal text", () => {
    const f = fixture()
    const state = f.goal()
    const next = parseContract(TIMEOUT, { slug: "demo" })
    f.flow.applyByPolicy("ses_a", state, f.parsed.contract!, next.contract!, next.lock, TIMEOUT, "longer timeout", ["timeout"], false)
    writeFileSync(f.store.contractPath("demo"), YAML.replace("demo goal", "edited elsewhere"))
    const diskLock = f.store.readContract("demo")!.lock
    expect(f.flow.revertPolicyChange(state)).toEqual({ ok: false, message: divergenceRefusal(state, { diskLock }) })
  })

  /** An agent-policy generation, then an unanswered proposal against it (the lock the revert replaces). */
  const appliedWithProposal = (f: ReturnType<typeof fixture>) => {
    const state = f.goal()
    const next = parseContract(TIMEOUT, { slug: "demo" })
    f.flow.applyByPolicy("ses_a", state, f.parsed.contract!, next.contract!, next.lock, TIMEOUT, "longer timeout", ["timeout"], false)
    const retitled = TIMEOUT.replace("title: demo goal", "title: renamed goal"), renamed = parseContract(retitled, { slug: "demo" })
    const other = f.reviews.create({
      sessionID: "ses_c", targetSessionID: state.sessionID, slug: "demo", runId: state.runId, lock: next.lock, nextLock: renamed.lock, nextText: retitled,
      rationale: "rename", diff: amendmentDiff(next.contract!, renamed.contract!), title: renamed.contract!.title,
      createdAt: 3000, expiresAt: 0, expiryPolicy: "target", issuerPID: process.pid, question: "Amend?",
    }, { keepOthers: true })
    return { state, next, other }
  }

  test("T311: a revert cancels an unanswered proposal on the reverted lock before run.json shows the prior lock", () => {
    const f = fixture()
    const { state, next, other } = appliedWithProposal(f)
    const seen: string[] = []
    const writeRun = f.store.writeRun.bind(f.store)
    f.store.writeRun = ((run: RunState, options?: any) => {
      if (run.lock === f.parsed.lock) seen.push(new AmendmentStore(join(f.root, ".owner-amendments.json")).get(other.id)!.status)
      return writeRun(run, options)
    }) as typeof f.store.writeRun
    expect(f.flow.revertPolicyChange(state).ok).toBe(true)
    const revert = f.reviews.all().find((p) => p.appliedBy === "owner-revert")!
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((status) => status === "cancelled")).toBe(true)
    expect(f.reviews.get(other.id)).toMatchObject({ status: "cancelled", cancelledFor: { lock: f.parsed.lock, by: revert.id, status: "pending" },
      result: `Generation accepted by ${revert.id}; this unanswered proposal was superseded, not replayed.` })
    expect(f.ledger().find((e) => e.type === "amendment-review-superseded")).toMatchObject({ decisionId: other.id, acceptedDecisionId: revert.id, lock: next.lock, nextLock: f.parsed.lock })
  })

  test("T311: a revert whose run.json write is refused by a newer revision restores the proposal", () => {
    const f = fixture()
    const { state, next, other } = appliedWithProposal(f)
    const writeRun = f.store.writeRun.bind(f.store)
    f.store.writeRun = ((run: RunState, options?: any) => {
      if (run.lock === f.parsed.lock) { const disk = f.store.readRun("demo")!; writeRun({ ...disk, revision: (disk.revision ?? 0) + 5 }) }
      return writeRun(run, options)
    }) as typeof f.store.writeRun
    expect(() => f.flow.revertPolicyChange(state)).toThrow(/newer generation/)
    const revert = f.reviews.all().find((p) => p.appliedBy === "owner-revert")!
    expect(f.store.readRun("demo")?.lock).toBe(next.lock)
    expect(f.reviews.get(other.id)).toMatchObject({ status: "pending" })
    expect(f.reviews.get(other.id)?.cancelledFor).toBeUndefined()
    expect(f.ledger().find((e) => e.type === "amendment-review-restored")).toMatchObject({ decisionId: other.id, acceptedDecisionId: revert.id, status: "pending" })
  })
})

// T279: a run locked by the bundled copy while a core whose lockOf differs
// serves (the core-lock-skew stub). Its unedited goal.yaml is not an edit, so
// the whole amendment path (stage, commit, review, revert, startup recovery)
// accepts the run lock and leaves no review executing.
describe("amendments under lock skew (T279)", () => {
  const STUB = join(import.meta.dir, "../fixtures/core-lock-skew/goal/api.ts")
  const skewed = async () => {
    const f = fixture()
    const state = f.goal()
    await loadContractProvider(() => loadCore(STUB))
    expect(parseContract(YAML, { slug: "demo" }).lock).toBe(state.lock)
    expect(f.store.readContract("demo")!.lock).not.toBe(state.lock)
    return { f, state }
  }
  afterEach(() => resetContractProvider())
  const executing = (f: ReturnType<typeof fixture>) => f.reviews.all().filter((p) => p.status === "executing")

  test("an in-policy proposal commits, and the owner can revert it", async () => {
    const { f, state } = await skewed()
    const bundledLock = state.lock
    const result: any = await f.flow.proposeAmendment("ses_a", { slug: "demo", expectedLock: state.lock, yaml: TIMEOUT, rationale: "longer timeout" })
    expect(result).toMatchObject({ applied: true, appliedBy: "agent-policy" })
    expect(f.reviews.get(result.decisionId)!.status).toBe("succeeded")
    // T283: the commit records the provider that wrote the new lock.
    expect(f.ledger().find((e) => e.type === "amended")?.contractProvider).toBe("cleocode-core@2099.1.1")
    expect(executing(f)).toEqual([])
    expect(readFileSync(f.store.contractPath("demo"), "utf8")).toBe(TIMEOUT)
    expect(f.store.readRun("demo")!.lock).toBe(f.store.readContract("demo")!.lock)
    const reverted = f.flow.revertPolicyChange(f.runs.get("ses_a")!)
    expect(reverted.ok).toBe(true)
    expect(readFileSync(f.store.contractPath("demo"), "utf8")).toBe(YAML)
    expect(f.store.readRun("demo")!.lock).not.toBe(bundledLock)
    expect(executing(f)).toEqual([])
  })

  test("an owner-reviewed proposal is re-presented and commits on acceptance", async () => {
    const { f, state } = await skewed()
    const retitled = YAML.replace("title: demo goal", "title: renamed goal")
    const staged: any = await f.flow.proposeAmendment("ses_a", { slug: "demo", expectedLock: state.lock, yaml: retitled, rationale: "rename" })
    expect(staged.applied).toBeFalsy()
    const request = f.reviews.get(staged.decisionId)!
    expect(await f.flow.reviewAmendment("ses_a", request)).toBeString()
    await f.flow.resolveAmendment(f.reviews.get(request.id)!, {}, { action: "accept", text: "accept", messageID: "msg_1" })
    expect(f.reviews.get(request.id)!.status).toBe("succeeded")
    expect(executing(f)).toEqual([])
    expect(readFileSync(f.store.contractPath("demo"), "utf8")).toBe(retitled)
  })

  test("startup recovery commits an accepted write-ahead receipt", async () => {
    const { f, state } = await skewed()
    const next = parseContract(TIMEOUT, { slug: "demo" })
    const p = f.reviews.create({
      sessionID: "ses_a", targetSessionID: state.sessionID, slug: "demo", runId: state.runId, lock: state.lock, nextLock: next.lock, nextText: TIMEOUT,
      rationale: "longer timeout", diff: amendmentDiff(f.parsed.contract!, next.contract!), title: next.contract!.title,
      createdAt: 2000, expiresAt: 0, expiryPolicy: "target", issuerPID: process.pid, question: "Amend?",
    })
    f.reviews.reserve(p.id)
    f.reviews.writeAhead(p.id, { state: { ...structuredClone(state), lock: next.lock }, acceptedAt: 3000 })
    f.flow.recoverAmendmentCommits()
    expect(f.reviews.get(p.id)!.status).toBe("succeeded")
    expect(readFileSync(f.store.contractPath("demo"), "utf8")).toBe(TIMEOUT)
    expect(f.store.readRun("demo")!.lock).toBe(next.lock)
  })

  test("a real disk edit under skew is still refused at staging, with nothing written", async () => {
    const { f, state } = await skewed()
    writeFileSync(f.store.contractPath("demo"), `${YAML}# edited\n`)
    await expect(f.flow.proposeAmendment("ses_a", { slug: "demo", expectedLock: state.lock, yaml: TIMEOUT, rationale: "x" })).rejects.toThrow("Disk contract differs from the locked goal")
    expect(f.reviews.all()).toEqual([])
  })
})
