// The amendment and divergence state machine (v0.7/v0.8, T106, T124, T232):
// propose, apply by policy, recover, resolve, revert and retire contract
// generations. Pattern B: one class, because the members call each other
// (proposeAmendment → applyByPolicy → cancelSuperseded →
// invalidateOldDecision; resolveAmendment → resolveRecovery). The host port
// carries the serial queue, the shared maps (runs, the contract cache, the
// timers, the pending-decision maps — the SAME objects GoalApp uses), the three
// owner-review stores, persist/journal/notice/transcript, and six narrow
// callbacks that replace the moved code's ctx.session calls one for one. The
// native presentation (presentAmendment) stays in src/server/app.ts and is
// reached through the port. No Bun, no OpenCode. Moved out of app.ts unchanged
// (T225, slice 9 of docs/research/app-split-plan.md).
import { statSync } from "node:fs"
import { checkLockSettled, formatIssues, parseContract } from "../contract/provider"
import type { Contract } from "../contract/types"
import { M, type EngineMessage } from "../server/messages"
import { targetOf } from "../server/view"
import { amendmentDiff, amendedState } from "./amendment"
import { recoveryChoices, type AmendmentRequest, type AmendmentStore } from "./amendments"
import type { DecisionRequest, DecisionStore } from "./decisions"
import { processAlive, type LaunchStore } from "./launches"
import { divergenceOf, divergenceRefusal, lockedContract, priorContract, type ContractCache } from "./locked-contract"
import { ownerAmendmentMessage } from "./owner-intent"
import { ownedElsewhere, reviewExpired, selectedReviewChoice } from "./owner-reviews"
import { classifyChange, policyAllows } from "./policy"
import { adopt, liveRunOf, type RunReads } from "./run-reads"
import { isActive, isTerminal, ownerCan, setStatus, type RunState } from "./state"
import type { LedgerInput, RunWriteOutcome, Store } from "./store"
import type { SessionFacts } from "./turn-application"

export type AmendmentHost = {
  /** The engine's one mutation queue. */
  serial<T>(fn: () => Promise<T> | T): Promise<T>
  /** The engine's run map, contract cache and timer map — the same objects, never copies. */
  runs: Map<string, RunState>
  loaded: ContractCache
  timers: Map<string, ReturnType<typeof setTimeout>>
  store: Store
  amendmentReviews: AmendmentStore
  launches: LaunchStore
  decisions: DecisionStore
  /** T066/T075: the engine's pending-decision maps — the same objects. */
  pendingDecisions: Map<string, { id: string; kind: string }>
  pendingFormDecisions: Map<string, unknown>
  /** Runs whose owner-accepted amendment was committed during startup recovery (the same Set). */
  recoveredAmendmentRuns: Set<string>
  /** The RPC emitter once registered; read at call time. */
  rpc(): { events: { emit: (name: any, data: any) => Promise<void> } } | undefined
  factsOf(sessionID: string): SessionFacts
  persist(state: RunState, options?: { replace?: boolean; announce?: LedgerInput[] }): RunWriteOutcome
  journal(slug: string, outcome: RunWriteOutcome, events?: LedgerInput[]): void
  emitUpdate(state: RunState): void
  notice(sessionID: string | undefined, message: EngineMessage): void
  transcript(sessionID: string, text: string): Promise<void>
  resumeAccepted(state: RunState, decisionId: string): Promise<unknown>
  /** The native form or question-tool presentation; stays in the runtime. */
  presentAmendment(request: AmendmentRequest): Promise<void>
  /** session.get: does the authoring session still exist? Throws when unknown. */
  actorIsLive(sessionID: string): Promise<boolean>
  /** session.context: the session's messages, as the host returns them. */
  ownerMessages(sessionID: string): Promise<any>
  /** session.prompt with resume: owner commentary back to the author. */
  sendRevisionPrompt(sessionID: string, text: string): Promise<void>
  /** form.cancel when the host has it; never rejects. */
  cancelForm(sessionID: string, formID: string): Promise<void>
  /** session.interrupt with resume. */
  interruptSession(sessionID: string): Promise<unknown>
  /** T322: a confirmation the owner started on this run, still pending in any session (GoalApp.heldDecisionForRun). */
  heldDecision(state: RunState): DecisionRequest | undefined
  /** form.get when the host has it; undefined when it does not. */
  formState(sessionID: string, formID: string): Promise<{ state?: { status?: string; answer?: any } } | undefined>
}

export class AmendmentFlow {
  constructor(private readonly host: AmendmentHost) {}

  private get reads(): RunReads { return { runs: this.host.runs, store: this.host.store } }

  private contractOf(state: RunState): Contract | undefined { return lockedContract(this.host.store, this.host.loaded, state) }

  /** Commit an approved generation into the live run and the contract cache, then persist the run. */
  private commitGeneration(state: RunState, approved: AmendmentRequest, contract: Contract, lock: string, text: string): RunWriteOutcome {
    const cancelled: AmendmentRequest[] = []
    Object.assign(state, this.host.store.commitAmendment(approved, this.supersedeHooks(approved, cancelled)))
    this.releaseSuperseded(approved, cancelled)
    delete state.claim
    delete state.verdict
    if (!contract.priority) delete state.priority
    this.host.loaded.set(state.slug, { contract, lock, text })
    return this.host.persist(state)
  }

  async proposeAmendment(sessionID: string, input: { slug: string; expectedLock: string; yaml: string; rationale: string }) {
    const outcome = await this.host.serial(() => {
      // T124/A: a paused run may exist only on disk — during the reload window,
      // or when another session recovered it. Fall back to run.json exactly as
      // goal_manage does; otherwise a one-key repair is unreachable even though
      // the run is intact. Mirror it so the later review acceptance binds to
      // this exact run, but never shadow a different live run of that session.
      const mirrored = [...this.host.runs.values()].find((s) => s.slug === input.slug)
      const state = mirrored ?? this.host.store.readRun(input.slug)
      if (!state) throw new Error("No live run for the selected goal")
      if (!mirrored) {
        const held = this.host.runs.get(state.sessionID)
        if (!held || held.runId === state.runId || isTerminal(held.status)) this.host.runs.set(state.sessionID, state)
        else throw new Error("The selected goal's session is running another goal; attach this goal to a session before staging an amendment")
      }
      const unavailable = ownerCan(state, "amend")
      if (unavailable) throw new Error(unavailable)
      if (this.host.amendmentReviews.all().some((p) => p.slug === state.slug && p.status === "executing")) throw new Error("An owner-accepted amendment is committing; recover it before another proposal")
      if (state.lock !== input.expectedLock) throw new Error("Amendment targets a stale lock; re-read the selected goal")
      this.refuseHeld(state, "goal_propose_amendment")
      if (state.status === "verifying") throw new Error("The selected goal is verifying; wait for its verdict before proposing a generation")
      // An unanswered review holds a paused author's turn too; offering a
      // fresh diff there is not execution or transfer of the old consent.
      if (state.sessionID !== sessionID && this.host.factsOf(state.sessionID).busy && state.status !== "paused") throw new Error("The selected goal is executing elsewhere; pause it before proposing an amendment")
      const disk = this.host.store.readContract(state.slug)
      if (!disk) throw new Error("No goal.yaml on disk for the selected goal")
      // T279: checkLockSettled, so a lock only the other contract provider reproduces is not an edit.
      if (!checkLockSettled(disk.text, state.lock).ok) throw new Error("Disk contract differs from the locked goal; resolve the existing edit before staging")
      // D9 repair: when the lock still matches but the current validator now
      // rejects a metadata key, the locked generation is unreadable. Read it
      // leniently so the owner can stage a valid repair generation instead of
      // hitting a wall where propose refuses and recover says nothing differs.
      const prior = disk.contract ?? priorContract(disk.text, state.slug)
      if (!prior) throw new Error(`The locked contract is invalid and cannot be read for repair:\n${formatIssues(disk.issues)}`)
      const next = parseContract(input.yaml, { slug: state.slug })
      if (!next.contract) throw new Error(`Invalid amendment; current contract unchanged:\n${formatIssues(next.issues)}`)
      if (checkLockSettled(input.yaml, state.lock).ok) throw new Error("Nothing changed; no amendment staged")
      const diff = amendmentDiff(prior, next.contract)
      // Owner-set autonomy: inside the launched policy the agent applies the
      // change itself (journalled, owner-revertible). Anything outside it,
      // including the policy itself, is routed to the owner below.
      const policy = prior.autonomy.amend
      const change = classifyChange(prior, next.contract)
      const allowed = policyAllows(policy, change)
      if (allowed.ok) return { applied: this.applyByPolicy(sessionID, state, prior, next.contract, next.lock, input.yaml, input.rationale, change.classes, false) }
      const outsidePolicy = policy.length ? allowed.reasons : []
      // A proposal is not permission to mutate the oracle. Stop the target
      // under its OLD contract while the exact diff is being reviewed.
      const now = Date.now()
      const p = this.host.amendmentReviews.create({
        sessionID, targetSessionID: state.sessionID, slug: state.slug, runId: state.runId,
        lock: state.lock, nextLock: next.lock, nextText: input.yaml, rationale: input.rationale,
        diff, title: next.contract.title, createdAt: now, expiresAt: 0, expiryPolicy: "target", issuerPID: process.pid,
        question: [
          `Amend ${state.slug} (run ${state.runId})?`,
          `From SHA256 ${state.lock} to ${next.lock}.`, `Rationale: ${input.rationale}`,
          diff.summary, diff.details,
          "Only acceptance re-locks this exact diff. Reject/comment leaves the current contract unchanged; no choice resumes the run.",
        ].join("\n\n"),
      })
      // Only stop/mutate the run AFTER the proposal receipt is durable. A
      // failed store reservation must not leave memory paused and disk running.
      clearTimeout(this.host.timers.get(state.sessionID))
      setStatus(state, "paused", "amendment staged; awaiting owner review")
      state.amendments.push({ change: diff.summary, rationale: `staged proposal ${p.id}`, at: now, status: "proposed" })
      const staged = this.host.persist(state)
      this.invalidateOldDecision(state, "superseded by a staged amendment review; old contract remains locked")
      this.host.journal(state.slug, staged, [{ type: "amendment-staged", decisionId: p.id, sessionID, runId: p.runId, lock: p.lock, nextLock: p.nextLock, summary: diff.summary, ...(outsidePolicy.length ? { outsidePolicy } : {}) }])
      return { staged: p, outsidePolicy }
    })
    if (!outcome) throw new Error("Amendment staging produced no outcome; nothing changed")
    if (outcome.applied) return outcome.applied
    const proposal = outcome.staged!
    await this.host.presentAmendment(proposal)
    return { decisionId: proposal.id, slug: proposal.slug, runId: proposal.runId, lock: proposal.lock, nextLock: proposal.nextLock, diff: proposal.diff, status: "pending",
      ...(outcome.outsidePolicy?.length ? { outsidePolicy: outcome.outsidePolicy } : {}),
      message: `${outcome.outsidePolicy?.length ? `This change is outside the owner-set autonomy policy (${outcome.outsidePolicy.join("; ")}), so it was routed to the owner. ` : ""}Validated amendment staged without changing goal.yaml. Show the exact diff in the Composer; resolve the owner's actual chat with goal_resolve_amendment or the native review. No sidebar Accept or manual command is required; acceptance alone does not resume.` }
  }

  /** Apply an in-policy change for the agent: the same write-ahead journal
   * and commit as an owner acceptance, recorded as appliedBy agent-policy.
   * Runs inside serial(). The owner can undo it with /goal revert. */
  applyByPolicy(sessionID: string, state: RunState, prior: Contract, next: Contract, nextLock: string, nextText: string, rationale: string, classes: string[], recovery: boolean) {
    const now = Date.now(), oldLock = state.lock
    const diff = amendmentDiff(prior, next)
    const kind = recovery ? "divergence recovery" : "amendment"
    const p = this.host.amendmentReviews.create({
      sessionID, targetSessionID: state.sessionID, slug: state.slug, runId: state.runId, lock: oldLock, nextLock, nextText, rationale,
      diff, title: next.title, createdAt: now, expiresAt: 0, expiryPolicy: "target", issuerPID: process.pid,
      question: `Agent-applied ${kind} of ${state.slug} under the owner-set autonomy policy (${classes.join(", ")}).`,
      appliedBy: "agent-policy", policyClasses: classes,
    }, { keepOthers: true })
    if (!this.host.amendmentReviews.reserve(p.id)) throw new Error("Could not reserve the policy amendment; nothing applied")
    const result = amendedState(state, prior, next, nextLock, `agent policy (${classes.join(", ")}): ${recovery ? "adopted out-of-band disk contract" : rationale} [${p.id}]`, now)
    const approved = this.host.amendmentReviews.writeAhead(p.id, { state: result, acceptedAt: now })
    let adopted: RunWriteOutcome
    try {
      adopted = this.commitGeneration(state, approved, next, nextLock, nextText)
    } catch (error) {
      this.host.store.ledger(state.slug, { type: "amendment-commit-interrupted", decisionId: p.id, error: String(error) })
      throw new Error(`Policy amendment commit interrupted; its journal is kept for recovery on reload: ${String(error)}`)
    }
    this.host.amendmentReviews.update(p.id, { status: "succeeded", result: `Applied by the agent under the owner-set policy (${classes.join(", ")}); the owner may undo it with /goal revert ${state.slug}.` })
    this.invalidateOldDecision(state)
    if (recovery) this.host.journal(state.slug, adopted, [{ type: "divergence-adopted", by: "agent-policy", decisionId: p.id, oldLock, newLock: nextLock, policyClasses: classes }])
    this.host.notice(state.sessionID, M.policyApplied(kind, classes.join(", "), diff.summary, state.slug))
    this.host.emitUpdate(state)
    return { ok: true, applied: true, appliedBy: "agent-policy", decisionId: p.id, slug: state.slug, runId: state.runId, lock: oldLock, nextLock, policyClasses: classes, diff,
      message: `Applied under the owner-set autonomy policy (${classes.join(", ")}); journalled as ${p.id} and revertible by the owner. Re-read the contract before continuing.` }
  }

  private async divergenceProvenance(state: RunState, diskLock: string): Promise<string[]> {
    const lines: string[] = []
    try { lines.push(`goal.yaml last modified ${new Date(statSync(this.host.store.contractPath(state.slug)).mtimeMs).toISOString()}`) } catch { lines.push("goal.yaml modification time unknown") }
    const journalled = this.host.store.recent(state.slug, 5000).some((e) => e.type === "amended" && e.newLock === diskLock)
    lines.push(journalled ? "a journalled amendment previously produced these bytes" : "no journalled acceptance produced these bytes; the writer is unknown (edited outside the engine)")
    const matching = this.host.amendmentReviews.all().filter((p) => p.slug === state.slug && p.nextLock === diskLock && !p.recovery)
    for (const p of matching) {
      let author = "unavailable"
      try { if (await this.host.actorIsLive(p.sessionID)) author = "live" } catch { /* removed or unknown */ }
      lines.push(`proposal ${p.id} (status ${p.status}; ${p.commit ? "commit recorded" : "no commit: it was never accepted"}) from session ${p.sessionID} (author session ${author}) proposed exactly these bytes`)
    }
    if (!matching.length) lines.push("no staged proposal matches these bytes")
    return lines
  }

  /** Disk goal.yaml differs from the locked generation (an unjournalled edit).
   * Any live session of the project may ask; the owner reviews the exact
   * difference and adopts, restores or leaves it. Within an owner-set policy
   * that includes `recover`, an in-policy difference is adopted directly. */
  async recoverDivergence(sessionID: string, input: { slug: string; expectedLock: string }) {
    const outcome = await this.host.serial(async () => {
      // T173: recovery is a read of disk state too — a hot-loaded engine must
      // find the run from run.json, not require it to be mirrored in memory.
      const state = liveRunOf(this.reads, input.slug)
      if (!state) throw new Error("No live run for the selected goal")
      if (!adopt(this.host.runs, state)) throw new Error("The selected goal's session is running another goal; nothing recovered")
      if (state.lock !== input.expectedLock) throw new Error("Recovery targets a stale lock; re-read the selected goal")
      this.refuseHeld(state, "goal_recover_divergence")
      if (state.status === "verifying") throw new Error("The selected goal is verifying; wait for its verdict before recovering")
      if (this.host.amendmentReviews.all().some((p) => p.slug === state.slug && p.status === "executing")) throw new Error("An accepted amendment is committing; reload to recover it first")
      const disk = this.host.store.readContract(state.slug)
      if (!disk) throw new Error("No goal.yaml on disk for the selected goal")
      if (checkLockSettled(disk.text, state.lock).ok) throw new Error("The disk contract does not differ from the locked generation; nothing to recover.")
      if (!disk.contract) throw new Error(`The disk contract is invalid, so it cannot be adopted:\n${formatIssues(disk.issues)}`)
      const locked = this.contractOf(state)
      if (!locked) throw new Error("The locked contract snapshot is unavailable; nothing changed")
      const change = classifyChange(locked, disk.contract)
      const allowed = policyAllows(locked.autonomy.amend, change, true)
      if (allowed.ok) return { applied: this.applyByPolicy(sessionID, state, locked, disk.contract, disk.lock, disk.text, "out-of-band disk edit", change.classes, true) }
      const provenance = await this.divergenceProvenance(state, disk.lock)
      const diff = amendmentDiff(locked, disk.contract)
      const now = Date.now()
      const p = this.host.amendmentReviews.create({
        sessionID, targetSessionID: state.sessionID, slug: state.slug, runId: state.runId, lock: state.lock, nextLock: disk.lock, nextText: disk.text,
        rationale: "recover an out-of-band disk contract", diff, title: disk.contract.title, createdAt: now, expiresAt: 0, expiryPolicy: "target", issuerPID: process.pid,
        recovery: { provenance },
        question: [
          `Recover the divergent contract of ${state.slug} (run ${state.runId})?`,
          `Locked SHA256 ${state.lock}; disk SHA256 ${disk.lock}. The disk file differs from the locked generation.`,
          `Provenance:\n${provenance.map((l) => `- ${l}`).join("\n")}`,
          diff.summary, diff.details,
          "Adopt makes the disk bytes a new journalled generation; Restore writes the locked bytes back and keeps the disk bytes as evidence; Leave changes nothing. No earlier proposal or approval counts as acceptance; the goal stays stopped.",
        ].join("\n\n"),
      })
      if (isActive(state.status)) {
        clearTimeout(this.host.timers.get(state.sessionID))
        setStatus(state, "paused", "divergent disk contract under owner review")
      }
      const staged = this.host.persist(state)
      this.invalidateOldDecision(state, "superseded by a divergence recovery review")
      this.host.journal(state.slug, staged, [{ type: "divergence-staged", decisionId: p.id, sessionID, runId: state.runId, lock: state.lock, diskLock: disk.lock, provenance, ...(locked.autonomy.amend.length ? { outsidePolicy: allowed.reasons } : {}) }])
      return { staged: p, outsidePolicy: locked.autonomy.amend.length ? allowed.reasons : [] }
    })
    if (outcome.applied) return outcome.applied
    const p = outcome.staged!
    await this.host.presentAmendment(p)
    const live = [...this.host.runs.values()].find((s) => s.slug === p.slug && s.runId === p.runId)
    return { decisionId: p.id, slug: p.slug, runId: p.runId, lock: p.lock, diskLock: p.nextLock, ...(live ? { target: targetOf(live) } : {}), diff: p.diff, provenance: p.recovery!.provenance, status: "pending",
      ...(outcome.outsidePolicy?.length ? { outsidePolicy: outcome.outsidePolicy } : {}),
      message: "Divergence recovery review offered natively (Adopt disk version / Restore locked version / Leave unchanged). Show it to the owner; no earlier proposal or approval is counted, and the goal stays stopped." }
  }

  async resolveRecovery(request: AmendmentRequest, answer: Record<string, unknown>) {
    const choice = selectedReviewChoice(request, recoveryChoices, answer)
    if (!choice || choice.value === "leave") {
      this.host.amendmentReviews.update(request.id, { status: "rejected", result: "Owner left the divergence unchanged; nothing applied." })
      this.host.store.ledger(request.slug, { type: "divergence-left", by: "owner", decisionId: request.id, lock: request.lock, diskLock: request.nextLock })
      return
    }
    await this.host.serial(() => {
      const state = this.host.runs.get(request.targetSessionID), disk = this.host.store.readContract(request.slug)
      if (!state || isTerminal(state.status) || state.runId !== request.runId || state.lock !== request.lock || !disk || !checkLockSettled(disk.text, request.nextLock).ok) {
        this.host.amendmentReviews.update(request.id, { status: "failed", result: "Run or disk contract changed since review; nothing applied." })
        this.host.store.ledger(request.slug, { type: "divergence-recovery-failed", decisionId: request.id, reason: "review binding changed" })
        this.host.notice(request.sessionID, M.divergenceChanged())
        return
      }
      if (!this.host.amendmentReviews.reserve(request.id)) return
      const locked = this.contractOf(state)!
      if (choice.value === "adopt") {
        const next = parseContract(request.nextText, { slug: request.slug })
        const acceptedAt = Date.now()
        const stopped = structuredClone(state)
        setStatus(stopped, "paused", "owner adopted the disk contract; resume when ready")
        const result = amendedState(stopped, locked, next.contract!, request.nextLock, `owner adopted out-of-band disk contract (recovery ${request.id})`, acceptedAt)
        const approved = this.host.amendmentReviews.writeAhead(request.id, { state: result, acceptedAt })
        try {
          const adopted = this.commitGeneration(state, approved, next.contract!, next.lock, request.nextText)
          this.host.amendmentReviews.update(request.id, { status: "succeeded", result: `Adopted the disk contract as ${state.lock}; the goal stays paused.` })
          this.invalidateOldDecision(state)
          this.host.journal(request.slug, adopted, [{ type: "divergence-adopted", by: "owner", decisionId: request.id, oldLock: request.lock, newLock: request.nextLock }])
          this.host.notice(request.sessionID, M.divergenceAdopted(request.slug))
          this.host.emitUpdate(state)
        } catch (error) {
          this.host.store.ledger(request.slug, { type: "amendment-commit-interrupted", decisionId: request.id, error: String(error) })
          this.host.notice(request.sessionID, M.amendmentInterrupted())
        }
        return
      }
      try {
        const kept = this.host.store.restoreLocked(request.slug, request.runId, request.lock, { text: disk.text, lock: disk.lock })
        this.host.amendmentReviews.update(request.id, { status: "succeeded", result: `Restored the locked contract ${request.lock}; the disk bytes are kept at ${kept}.` })
        for (const other of this.host.amendmentReviews.all())
          if (other.id !== request.id && other.slug === request.slug && other.runId === request.runId && other.lock === request.lock
            && other.nextLock === request.nextLock && ["pending", "interrupted"].includes(other.status)) {
            this.host.amendmentReviews.update(other.id, { status: "cancelled", result: `Owner restored the locked generation (recovery ${request.id}); this proposal was not accepted.` })
            this.host.store.ledger(request.slug, { type: "amendment-review-superseded", decisionId: other.id, restoredBy: request.id, actionExecuted: false })
          }
        this.host.store.ledger(request.slug, { type: "divergence-restored", by: "owner", decisionId: request.id, lock: request.lock, discardedLock: disk.lock, kept })
        this.host.notice(request.sessionID, M.divergenceRestored(request.slug))
        this.host.emitUpdate(state)
      } catch (error) {
        this.host.amendmentReviews.update(request.id, { status: "failed", result: `Restore failed; nothing written: ${String(error)}` })
        this.host.store.ledger(request.slug, { type: "divergence-recovery-failed", decisionId: request.id, reason: String(error) })
      }
    })
  }

  /** Owner undo of the latest agent-policy generation: the prior locked bytes
   * become a new journalled generation. Never available to the agent. */
  revertPolicyChange(state: RunState): { ok: boolean; message: string } {
    const last = this.host.amendmentReviews.all().filter((p) => p.slug === state.slug && p.runId === state.runId && p.appliedBy === "agent-policy"
      && p.status === "succeeded" && p.commit && p.nextLock === state.lock).sort((a, b) => b.createdAt - a.createdAt)[0]
    if (!last) return { ok: false, message: "No agent-applied change is the current generation of this goal; nothing to revert." }
    const disk = this.host.store.readContract(state.slug), current = this.contractOf(state)
    const diverged = !!disk && !checkLockSettled(disk.text, state.lock).ok
    if (!disk || diverged || !current) return { ok: false, message: disk && diverged ? divergenceRefusal(state, { diskLock: disk.lock }) : "The disk contract is unavailable; nothing reverted." }
    const priorText = this.host.store.lockedText(state.slug, state.runId, last.lock)
    const prior = parseContract(priorText, { slug: state.slug })
    if (!prior.contract || !checkLockSettled(priorText, last.lock).ok) return { ok: false, message: "The prior generation snapshot is unavailable; nothing reverted." }
    const now = Date.now()
    const p = this.host.amendmentReviews.create({
      sessionID: state.sessionID, targetSessionID: state.sessionID, slug: state.slug, runId: state.runId, lock: state.lock, nextLock: prior.lock, nextText: priorText,
      rationale: `owner reverted agent-policy change ${last.id}`, diff: amendmentDiff(current, prior.contract), title: prior.contract.title, createdAt: now, expiresAt: 0,
      expiryPolicy: "target", issuerPID: process.pid, question: `Owner revert of agent-policy change ${last.id}.`, appliedBy: "owner-revert",
    }, { keepOthers: true })
    this.host.amendmentReviews.reserve(p.id)
    const result = amendedState(state, current, prior.contract, prior.lock, `owner reverted agent-policy change ${last.id}`, now)
    const approved = this.host.amendmentReviews.writeAhead(p.id, { state: result, acceptedAt: now })
    // T311: the same supersede hooks as commitGeneration.
    const cancelled: AmendmentRequest[] = []
    const applied = this.host.store.commitAmendment(approved, this.supersedeHooks(approved, cancelled))
    this.releaseSuperseded(approved, cancelled)
    const from = state.lock
    Object.assign(state, applied)
    this.host.loaded.set(state.slug, { contract: prior.contract, lock: prior.lock, text: priorText })
    const reverted = this.host.persist(state)
    this.host.amendmentReviews.update(p.id, { status: "succeeded", result: `Reverted to ${prior.lock}.` })
    this.host.journal(state.slug, reverted, [{ type: "reverted", by: "owner", decisionId: p.id, revertedDecisionId: last.id, from, to: prior.lock }])
    this.host.emitUpdate(state)
    return { ok: true, message: `Reverted ${state.slug} to ${prior.lock.slice(0, 12)} (undoing agent change ${last.id}); journalled as ${p.id}.` }
  }
  async reviewAmendment(sessionID: string, request: AmendmentRequest) {
    if (request.sessionID !== sessionID) throw new Error("That amendment review belongs to another authoring session; nothing was reused.")
    if (request.issuerPID !== process.pid && processAlive(request.issuerPID)) throw new Error("Another live server owns this amendment review; inspect it there.")
    if (!["pending", "interrupted", "expired"].includes(request.status)) throw new Error(`Amendment review is ${request.status}; old approval cannot be replayed.`)
    const state = this.host.runs.get(request.targetSessionID), disk = this.host.store.readContract(request.slug)
    // T106/C2: when the disk differs from the lock the acceptance review
    // cannot apply, so re-presenting it only burns rounds. This cause is named
    // BEFORE the generic target-changed refusal, and only for this exact
    // run/lock generation.
    const divergent = state && state.runId === request.runId && state.lock === request.lock ? divergenceOf(this.host.store, state) : undefined
    if (state && divergent) {
      this.host.store.ledger(request.slug, { type: "amendment-review-divergent", decisionId: request.id, lock: request.lock, diskLock: divergent.diskLock, actionExecuted: false })
      throw new Error(divergenceRefusal(state, divergent))
    }
    if (!state || isTerminal(state.status) || state.runId !== request.runId || state.lock !== request.lock || !disk?.contract || !checkLockSettled(disk.text, request.recovery ? request.nextLock : request.lock).ok)
      throw new Error("The reviewed amendment target changed; old choices cannot be reused.")
    if (request.status === "expired" || reviewExpired(request)) {
      if (request.status !== "expired") {
        this.host.amendmentReviews.update(request.id, { status: "expired", result: "Legacy timed review expired; nothing applied." })
        this.host.store.ledger(request.slug, { type: "amendment-review-expired", decisionId: request.id, actionExecuted: false })
      }
      const replacement = await this.proposeAmendment(sessionID, { slug: request.slug, expectedLock: request.lock, yaml: request.nextText, rationale: request.rationale })
      this.host.store.ledger(request.slug, { type: "amendment-review-replaced", decisionId: request.id, replacementDecisionId: replacement.decisionId, actionExecuted: false })
      return "Expired amendment review replaced by a validated native Composer review. A NEW real owner selection is required; no old approval was replayed."
    }
    if (request.formID && this.host.factsOf(sessionID).forms.has(request.formID)) return "The exact amendment review is already present in the native Composer; nothing applied."
    const next = this.host.amendmentReviews.reopenForm(request.id)
    if (!next) throw new Error("Amendment review changed while restoring it; inspect its receipt.")
    this.host.store.ledger(request.slug, { type: "amendment-review-restored", decisionId: request.id, previousFormID: request.formID, actionExecuted: false })
    await this.host.presentAmendment(next)
    return "The same exact amendment review is restored in the Composer. No approval, application or resume was inferred."
  }

  async resolveAmendmentChat(sessionID: string, input: { decisionId: string; action: "accept" | "reject" | "comment"; continueGoal?: boolean }) {
    const resolved = await this.host.serial(async () => {
      const request = this.host.amendmentReviews.get(input.decisionId)
      if (!request || request.sessionID !== sessionID)
        throw new Error("No current amendment review owned by this Composer session; nothing authorized.")
      if (request.recovery) throw new Error("A divergence recovery is answered in its native review (Adopt disk version / Restore locked version / Leave unchanged); chat text is not mapped to it. Nothing authorized.")
      if (request.status === "executing") throw new Error("Amendment review is executing; inspect its outcome before acting. No approval was replayed.")
      if (!["pending", "interrupted"].includes(request.status)) return {
        alreadyResolved: true as const, request,
      }
      if (reviewExpired(request)) throw new Error("Amendment review has expired; request a fresh review. No old owner reply was consumed or replayed.")
      const state = this.host.runs.get(request.targetSessionID)
      if (!state || state.runId !== request.runId || state.lock !== request.lock || isTerminal(state.status))
        throw new Error("Reviewed target changed; no old owner reply can approve it.")
      const alternatives = [...this.host.amendmentReviews.all(sessionID), ...this.host.launches.all(sessionID), ...this.host.decisions.all(sessionID)]
        .filter((p) => p.id !== request.id && ["pending", "interrupted"].includes(p.status) && !reviewExpired(p))
      const divergent = divergenceOf(this.host.store, state)
      if (divergent) throw new Error(divergenceRefusal(state, divergent))
      const messages: any = await this.host.ownerMessages(sessionID)
      const source = ownerAmendmentMessage(messages?.data ?? messages, request, input.action)
      if (!source || input.continueGoal && (input.action !== "accept" || !source.continueGoal))
        throw new Error("The latest actual owner chat does not authorize this action/continuation. Ask a genuine Composer clarification; no command or sidebar acceptance is required.")
      if (alternatives.length && (!source.explicitAmendment || alternatives.some((p) => this.host.amendmentReviews.get(p.id))))
        throw new Error("More than one review is pending; clarify the exact review in the Composer, not a sidebar.")
      const continueGoal = input.action === "accept" && source.continueGoal
      if ([...this.host.decisions.all(sessionID), ...this.host.launches.all(sessionID)].some((p) => p.ownerMessageID === source.id))
        throw new Error("That owner message was already consumed; no action replayed.")
      const bound = this.host.amendmentReviews.bindOwnerMessage(request.id, source.id)
      if (!bound) throw new Error("Owner message/review was already consumed or changed; no action executed.")
      this.host.store.ledger(request.slug, { type: "owner-message-consumed", ownerMessageID: source.id, decisionId: request.id,
        actorSessionID: sessionID, targetRunId: request.runId, lock: request.lock, nextLock: request.nextLock, action: input.action, continueGoal })
      return { request: bound, source, continueGoal }
    })
    if ("alreadyResolved" in resolved) return { ok: false, actionExecuted: false, alreadyResolved: true,
      decisionId: resolved.request.id, status: resolved.request.status,
      message: `Amendment review is ${resolved.request.status}; old approval cannot be replayed.`, ...(resolved.request.result ? { result: resolved.request.result } : {}) }
    await this.resolveAmendment(resolved.request, {}, { action: input.action, text: resolved.source.text, messageID: resolved.source.id })
    const after = this.host.amendmentReviews.get(resolved.request.id)!
    let continuation: { ok: boolean; message: string } | undefined
    if (resolved.continueGoal && after.status === "succeeded") {
      const live = this.host.runs.get(after.targetSessionID)
      const resumed = !!live && live.runId === after.runId && !isTerminal(live.status) && live.lock === after.nextLock
      continuation = { ok: resumed, message: resumed ? "Resumed the accepted generation." : "Accepted; the run was not resumable." }
      this.host.store.ledger(after.slug, { type: "amendment-chat-continuation", decisionId: after.id, ownerMessageID: resolved.source.id, lock: after.nextLock, ok: resumed, message: continuation.message })
    }
    if (resolved.request.formID) await this.host.cancelForm(sessionID, resolved.request.formID)
    return { ok: input.action === "accept" ? after.status === "succeeded" && (!continuation || continuation.ok) : ["rejected", "commented"].includes(after.status),
      decisionId: after.id, status: after.status, ownerMessageID: resolved.source.id, message: after.result, ...(continuation ? { continuation } : {}) }
  }

  async resolveAmendment(request: AmendmentRequest, answer: Record<string, unknown>, ownerChat?: { action: "accept" | "reject" | "comment"; text: string; messageID: string }) {
    request = this.host.amendmentReviews.get(request.id) ?? request
    if (request.status !== "pending" || request.issuerPID !== process.pid && processAlive(request.issuerPID)) return
    if (request.recovery) {
      if (ownerChat) return
      return this.resolveRecovery(request, answer)
    }
    const value = ownerChat?.text ?? (request.fieldKey ? answer[request.fieldKey] : undefined)
    const choices = this.host.amendmentReviews.choicesFor(request)
    const selected = ownerChat ? choices.find((c) => c.value === ownerChat.action) : selectedReviewChoice(request, choices, answer)
    if (reviewExpired(request)) {
      this.host.amendmentReviews.update(request.id, { status: "expired", result: "Review expired; the locked contract is unchanged." })
      this.host.store.ledger(request.slug, { type: "amendment-review-expired", decisionId: request.id, sessionID: request.sessionID, actionExecuted: false })
      this.host.notice(request.sessionID, M.amendmentExpired())
      await this.host.transcript(request.sessionID, `◎ Amendment review ${request.id} expired; nothing applied. Request a fresh Composer review of this exact diff; the old approval cannot be replayed.`)
      return
    }
    if (selected?.value !== "accept") {
      const rejected = selected?.value === "reject"
      const comment = typeof value === "string" ? value : "Invalid response; revise and review again."
      this.host.amendmentReviews.update(request.id, { status: rejected ? "rejected" : "commented", comment, result: "No contract change authorized." })
      const feedback: LedgerInput = { type: "amendment-feedback", decisionId: request.id, status: rejected ? "rejected" : "commented", comment }
      await this.host.serial(() => {
        const state = this.host.runs.get(request.targetSessionID)
        if (state?.runId === request.runId && state.lock === request.lock) {
          const entry = state.amendments.find((a) => a.rationale === `staged proposal ${request.id}` && a.status === "proposed")
          if (entry) { entry.status = "rejected"; entry.rationale = comment }
          this.host.persist(state, { announce: [feedback] })
        } else this.host.store.ledger(request.slug, feedback) // no live run row: the review store holds the answer
      })
      if (!rejected) await this.host.sendRevisionPrompt(request.sessionID, `Owner commentary for amendment ${request.id} of ${request.slug}: ${JSON.stringify(comment)}. Nothing was accepted or resumed. Use goal_propose_amendment with a revised validated contract and the current lock; never edit goal.yaml directly.`)
      return
    }
    await this.host.serial(async () => {
      const state = this.host.runs.get(request.targetSessionID)
      const disk = this.host.store.readContract(request.slug)
      const next = parseContract(request.nextText, { slug: request.slug })
      // A lock match is what binds the review to this generation; the disk
      // contract may still be unreadable under a tightened validator when the
      // reviewed change repairs it (D9 repair path).
      if (!state || state.runId !== request.runId || state.lock !== request.lock || isTerminal(state.status) || !disk || !checkLockSettled(disk.text, request.lock).ok || !next.contract || !checkLockSettled(request.nextText, request.nextLock).ok) {
        this.host.amendmentReviews.update(request.id, { status: "failed", result: "Target/run/contract changed since review; no amendment applied." })
        this.host.store.ledger(request.slug, { type: "amendment-resolution-failed", decisionId: request.id, reason: "review binding changed" })
        this.host.notice(request.sessionID, M.amendmentChanged())
        return
      }
      const prior = disk.contract ?? priorContract(disk.text, request.slug)
      if (!prior) {
        this.host.amendmentReviews.update(request.id, { status: "failed", result: "The locked contract is invalid and cannot be read; no amendment applied." })
        this.host.store.ledger(request.slug, { type: "amendment-resolution-failed", decisionId: request.id, reason: "locked contract unreadable" })
        this.host.notice(request.sessionID, M.amendmentChanged())
        return
      }
      const reserved = this.host.amendmentReviews.reserve(request.id)
      if (!reserved) return
      const acceptedAt = Date.now()
      const stopped = structuredClone(state)
      setStatus(stopped, "paused", "owner accepted amendment; resume when ready")
      const result = amendedState(stopped, prior, next.contract, request.nextLock, `owner accepted decision ${request.id}`, acceptedAt)
      const approved = this.host.amendmentReviews.writeAhead(request.id, { state: result, acceptedAt, resumes: true })
      try {
        const amended = this.commitGeneration(state, approved, next.contract, next.lock, request.nextText)
        this.host.amendmentReviews.update(request.id, { status: "succeeded", result: `Amended ${state.slug} to ${state.lock}; the goal resumes.` })
        if (ownerChat) this.host.journal(request.slug, amended, [{ type: "amendment-chat-resolved", decisionId: request.id, ownerMessageID: ownerChat.messageID, lock: state.lock, ok: true }])
        this.invalidateOldDecision(state)
        // v0.8.0 C2: an accepted amendment resumes in the same act. No second
        // owner decision is created; the acceptance was the decision.
        await this.host.resumeAccepted(state, request.id)
        this.host.notice(request.sessionID, M.amended(state.amendments.filter((a) => a.status === "accepted").length, request.diff.summary))
      } catch (error) {
        // Keep executing+write-ahead receipt for recovery. Never report a
        // half-written generation as failed/finished or allow a new proposal.
        this.host.store.ledger(request.slug, { type: "amendment-commit-interrupted", decisionId: request.id, error: String(error) })
        this.host.notice(request.sessionID, M.amendmentInterrupted())
      }
    })
  }

  recoverAmendmentCommits() {
    // T309: first, before any commit below can throw or refuse.
    this.restoreUnadopted()
    for (const p of this.host.amendmentReviews.all()) {
      if (p.status === "succeeded" && p.commit) { this.retireAmendmentReviews(p); continue }
      if (p.status !== "executing" || ownedElsewhere(p)) continue
      // T309: claim the receipt first, so a peer starting now sees a live owner.
      const claimed = this.host.amendmentReviews.claimRecovery(p.id)
      if (!claimed) continue
      if (!claimed.commit) { this.host.amendmentReviews.update(p.id, { status: "failed", result: "Host interrupted before acceptance was journalled; review again." }); continue }
      // Conflicting third-generation bytes fail setup rather than admitting
      // a worker with an inconsistent approved contract/state pair.
      this.host.store.commitAmendment(claimed, this.supersedeHooks(claimed, []))
      // T232: only a commit that itself resumes the run (an owner acceptance)
      // resumes it after the restart; any other receipt keeps the run as is.
      const resumes = claimed.commit.resumes === true
      this.host.amendmentReviews.update(p.id, { status: "succeeded", result: resumes ? "Recovered owner-accepted amendment; the goal resumes." : "Recovered the accepted amendment; the goal keeps its recorded status." })
      if (resumes) this.host.recoveredAmendmentRuns.add(p.runId)
      this.retireAmendmentReviews(p)
    }
  }

  /** Only an applied, journalled generation retires conflicting unanswered
   * proposals. Staging in a live session alone spends no other author's review. */
  private retireAmendmentReviews(accepted: AmendmentRequest) {
    const state = this.host.store.readRun(accepted.slug)
    if (!accepted.commit || this.host.amendmentReviews.get(accepted.id)?.status !== "succeeded"
      || state?.runId !== accepted.runId || state.lock !== accepted.nextLock) return
    this.releaseSuperseded(accepted, this.cancelSuperseded(accepted))
  }

  /** Cancel the unanswered proposals an accepted generation supersedes and
   * return them as they were. A live commit calls it from commitAmendment,
   * before the run adopts the lock (T309). */
  private cancelSuperseded(accepted: AmendmentRequest, cancelled: AmendmentRequest[] = []): AmendmentRequest[] {
    for (const other of this.host.amendmentReviews.all()) {
      if (other.id === accepted.id || other.slug !== accepted.slug || other.runId !== accepted.runId || other.lock !== accepted.lock
        || !["pending", "interrupted"].includes(other.status)) continue
      const done = this.host.amendmentReviews.supersede(other.id, accepted, `Generation accepted by ${accepted.id}; this unanswered proposal was superseded, not replayed.`)
      if (!done) continue
      // Recorded as it happens, so a throw from here on still restores it.
      cancelled.push(done)
      this.host.store.ledger(accepted.slug, { type: "amendment-review-superseded", decisionId: other.id, acceptedDecisionId: accepted.id,
        lock: accepted.lock, nextLock: accepted.nextLock, actionExecuted: false })
    }
    return cancelled
  }

  /** The commit failed or was refused before the run adopted the lock: the
   * proposals cancelled for it get their previous status back (T309). */
  private restoreSuperseded(accepted: AmendmentRequest, cancelled: AmendmentRequest[], error: unknown) {
    for (const other of cancelled) {
      try {
        const back = this.host.amendmentReviews.unsupersede(other.id, this.adopted)
        if (back) this.host.store.ledger(accepted.slug, { type: "amendment-review-restored", decisionId: other.id, acceptedDecisionId: accepted.id,
          status: back.status, reason: `the accepted generation was not adopted: ${String(error)}` })
      } catch { /* its cancelledFor stamp lets startup recovery restore it */ }
    }
  }

  private supersedeHooks(accepted: AmendmentRequest, cancelled: AmendmentRequest[]) {
    return {
      beforeAdopt: () => { this.cancelSuperseded(accepted, cancelled) },
      adoptFailed: (error: unknown) => this.restoreSuperseded(accepted, cancelled, error),
    }
  }

  /** T309: a review cancelled for a generation that run.json does not hold and
   * whose acceptance never succeeded (a crash between the cancel and the run
   * write) gets its previous status back. A commit recovered after this
   * cancels it again just before it writes. */
  private restoreUnadopted() {
    for (const { request, by, lock } of this.host.amendmentReviews.restoreUnadopted(this.adopted))
      this.host.store.ledger(request.slug, { type: "amendment-review-restored", decisionId: request.id, acceptedDecisionId: by,
        status: request.status, reason: `run.json does not hold the generation ${lock} it was cancelled for, and its acceptance never succeeded` })
  }

  /** run.json (re-read now) holds the generation this review was cancelled for: never restore it. */
  private readonly adopted = (p: AmendmentRequest) => {
    const run = this.host.store.readRun(p.slug)
    return !!p.cancelledFor && run?.runId === p.runId && run.lock === p.cancelledFor.lock
  }

  /** Once the lock is adopted, release the native forms of cancelled proposals. */
  private releaseSuperseded(accepted: AmendmentRequest, cancelled: AmendmentRequest[]) {
    for (const other of cancelled) {
      const forms = this.host.factsOf(other.sessionID).forms
      // Plugin contexts can lack Core's form.cancel capability. Release
      // only a sole nonce-bound obsolete review, never an unrelated form.
      if (other.formID && forms.size === 1 && forms.has(other.formID))
        void this.host.interruptSession(other.sessionID).catch((error) => {
          this.host.store.ledger(accepted.slug, { type: "amendment-review-release-failed", decisionId: other.id, error: String(error) })
        })
    }
  }

  /** T322: a staged review would cancel the owner's card (invalidateOldDecision), and an applied
   *  generation moves the lock it is bound to, so the decider could then retire past it. */
  private refuseHeld(state: RunState, tool: string) {
    const held = this.host.heldDecision(state)
    if (held) throw new Error(`Decision ${held.id} is a confirmation on this run that the owner started and that is still pending. A new contract generation would cancel it or move the run's lock from under it, so this ${tool} request was refused: nothing was staged or applied. It stands until the owner answers it.`)
  }

  invalidateOldDecision(state: RunState, reason = "contract generation amended") {
    const pending = this.host.pendingDecisions.get(state.sessionID)
    this.host.pendingDecisions.delete(state.sessionID)
    this.host.pendingFormDecisions.delete(state.sessionID)
    if (pending) {
      const request = this.host.decisions.get(pending.id)
      // T317: DecisionStore.close announces it (decision.resolved, via amendment-invalidated).
      if (request && ["pending", "interrupted"].includes(request.status)) this.host.decisions.close(request.id, { status: "cancelled", result: `Review invalidated: ${reason}.` }, "amendment-invalidated")
      this.host.store.ledger(state.slug, { type: "decision-invalidated", decision: pending.id, reason })
    }
  }

  async recoverAmendmentReviews() {
    for (const p of this.host.amendmentReviews.all()) {
      if (!["pending", "interrupted"].includes(p.status) || p.issuerPID !== process.pid && processAlive(p.issuerPID)) continue
      if (reviewExpired(p)) {
        this.host.amendmentReviews.update(p.id, { status: "expired", result: "Legacy timed review expired; the locked contract is unchanged." })
        this.host.store.ledger(p.slug, { type: "amendment-review-expired", decisionId: p.id, actionExecuted: false })
        await this.host.transcript(p.sessionID, `◎ Amendment review ${p.id} expired after reload; nothing applied. Request a fresh Composer review; no old approval will be replayed.`)
        continue
      }
      if (p.formID) {
        try {
          const form = await this.host.formState(p.sessionID, p.formID)
          if (form?.state?.status === "answered") { await this.resolveAmendment(p, form.state.answer); continue }
          if (form?.state?.status === "pending") { this.host.factsOf(p.sessionID).forms.add(p.formID); continue }
          if (form?.state?.status === "cancelled") this.host.amendmentReviews.interruptForm(p.id)
        } catch { /* Core forms can disappear on reload; retain exact review. */ }
      }
      const next = this.host.amendmentReviews.reopenForm(p.id)
      if (next) await this.host.presentAmendment(next)
    }
  }
}
