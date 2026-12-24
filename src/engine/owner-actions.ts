// Owner-act transitions: the ownerCan and staged-amendment guards and the switch that applies one act. The host port
// carries the timer map, contract cache and run map (the SAME objects GoalApp uses) and narrow host-effect callbacks.
// Stays in src/server/app.ts: ownerAct's decision reservation, the host-bound acts (start-next, decompose, migrate,
// start, attach), target resolution, and the separation-of-duties and delegation guard, which runs BETWEEN the two
// functions here. No Bun, no OpenCode.
import type { Contract } from "../contract/types"
import { M, type EngineMessage } from "../server/messages"
import { blobAt, fingerprint, matchesAny, resolveCommit } from "../util/git"
import type { AmendmentRequest, AmendmentStore } from "./amendments"
import { repoPath } from "./delegation"
import { adapterFor, HARNESS_NAMES, type HarnessName } from "./harness"
import type { ContractCache } from "./locked-contract"
import type { Registry } from "./registry"
import { ownerCan, setStatus, type OwnerAction, type PendingKind, type RunState } from "./state"
import type { LedgerInput, RunWriteOutcome, Store } from "./store"
import type { SessionFacts } from "./turn-application"

export type OwnerActionResult = { ok: boolean; message: string }

export type OwnerActionHost = {
  /** The engine's timer map, run map and contract cache — the same objects, never copies. */
  timers: Map<string, ReturnType<typeof setTimeout>>
  runs: Map<string, RunState>
  loaded: ContractCache
  store: Pick<Store, "archive" | "ledger"> & { recent?: Store["recent"] }
  registry: Pick<Registry, "update">
  amendmentReviews: Pick<AmendmentStore, "all" | "get">
  /** The project directory and its canonical form (the registry key). */
  root: string
  rootReal: string
  persist(state: RunState, options?: { announce?: LedgerInput[] }): RunWriteOutcome
  /** T357: after a refused write, replace the stale in-memory run with its disk copy so a repeat bare resume reads disk truth. */
  refreshRun?(state: RunState): void
  notice(sessionID: string | undefined, message: EngineMessage): void
  transcript(sessionID: string, text: string): Promise<void>
  factsOf(sessionID: string): SessionFacts
  executionRoot(contract: Contract | undefined): string
  admit(state: RunState, kind: PendingKind): Promise<unknown>
  verify(state: RunState, contract: Contract, source: "claim" | "owner"): Promise<unknown>
  amendGoal(state: RunState, confirmed: boolean): Promise<string>
  revertPolicyChange(state: RunState): OwnerActionResult
  reviewAmendment(sessionID: string, request: AmendmentRequest): Promise<string>
  /** Sends the composer amendment-interview prompt for the goal (an OpenCode prompt). */
  startAmendmentInterview(sessionID: string, slug: string): Promise<unknown>
  /** T214: the host keeps the receipt of an owner's word on a criterion, keyed to its run. Verification honours a recorded human pass only with the receipt this process saw kept. */
  ownerWord?(state: RunState, criterion: string, action: "approve" | "reject"): void
}

/** The guards every owner act passes before its separation-of-duties check:
 *  ownerCan, the prerequisite-review branch of amend, and the two staged-
 *  amendment refusals. undefined when the act may proceed. */
/**
 * T249: a stranded verifying run the owner may resume: its last verify-start names no producer (before T212), or it is
 * a tick verify-start from released v0.14.3 with no run revision recorded. No tick recovers either automatically.
 */
function legacyStrandedVerifying(state: RunState, host: OwnerActionHost): boolean {
  if (state.status !== "verifying") return false
  let events: ReturnType<Store["recent"]> = []
  try {
    events = host.store.recent?.(state.slug, 500) ?? []
  } catch {
    return false
  }
  const last = events.findLast((e) => e.type === "verify-start")
  if (!last) return false
  const by = typeof last.by === "string" ? last.by.trim() : ""
  return !by || (by === "tick" && typeof last.revision !== "number")
}

export async function ownerActionGuard(host: OwnerActionHost, input: { sessionID: string; action: OwnerAction; arg?: string; state: RunState }): Promise<OwnerActionResult | undefined> {
  const { sessionID, action, arg, state } = input
  const why = ownerCan(state, action)
  // T249: the owner's resume is the recovery path for a legacy stranded verifying run (see status recovery commands).
  if (why && !(action === "resume" && legacyStrandedVerifying(state, host))) return { ok: false, message: why }
  if (action === "amend" && arg?.startsWith("review:")) {
    const review = host.amendmentReviews.get(arg.slice("review:".length))
    if (!review || review.sessionID !== sessionID || review.slug !== state.slug || review.runId !== state.runId || review.lock !== state.lock)
      return { ok: false, message: "The prerequisite review changed or belongs to another author; nothing applied." }
    return { ok: true, message: await host.reviewAmendment(sessionID, review) }
  }
  if (host.amendmentReviews.all().some((p) => p.slug === state!.slug && p.status === "executing"))
    return { ok: false, message: "An accepted amendment is committing. Reload to recover its recorded acceptance before managing this goal." }
  if (["resume", "verify", "amend", "approve", "reject"].includes(action) && host.amendmentReviews.all().some((p) => p.slug === state!.slug && ["pending", "interrupted"].includes(p.status)))
    return { ok: false, message: "This goal has an unresolved staged amendment. Resolve that exact review in Composer chat with goal_resolve_amendment before resuming or verifying; there is no sidebar Accept." }
  return undefined
}

/** T357: what a rebind says about the new harness's Stops. A harness that declares no continuation has its next Stop
 *  refused by the tick, so the reply says so instead of claiming its Stops drive the run. */
function reboundSuffix(harness: HarnessName): string {
  const surface = adapterFor(harness).continuation("continue", "")
  if (surface.kind !== "none") return "its Stops now drive the run."
  return `${harness} cannot continue a goal (${surface.reason}); its Stops will not drive the run.`
}

/** T297: the internal decider's retire decision an abort runs on, with the run's reason text, so the owner-facing record names the decider and never the owner. */
export type DeciderRetire = { decider: string; decisionId: string; confidence: number; reason: string }

/** Applies one owner act to its run once every guard has passed; `delegation` is journaled with a rebase or bless. */
export async function applyOwnerAction(host: OwnerActionHost, input: { sessionID: string; action: OwnerAction; arg?: string; state: RunState; contract: Contract | undefined; delegation?: Record<string, unknown>; decider?: DeciderRetire }): Promise<OwnerActionResult> {
  const { sessionID, action, arg, state, contract, delegation, decider } = input
  switch (action) {
    case "pause":
      clearTimeout(host.timers.get(state.sessionID))
      host.timers.delete(state.sessionID)
      // A paused run keeps no pending wake: a stale wait would let a later resume's turn-end strand the run.
      state.wait = undefined
      setStatus(state, "paused", "paused by you")
      host.persist(state, { announce: [{ type: "paused", reason: "owner" }] })
      await host.transcript(state.sessionID, `◎ owner paused the goal (${state.title}). Stand by; the owner resumes it with /goal resume.`)
      return { ok: true, message: `Goal paused: ${state.title} (${state.slug}) — /goal resume · /goal abort` }
    case "resume": {
      // Await the fingerprint before changing any field, so no reader sees a running state that is not persisted.
      const resumeFingerprint = await fingerprint(host.executionRoot(contract))
      if (state.status === "budget_limited") return { ok: false, message: "The goal used its budget. Raise budget in goal.yaml and start a new run, or abort it." }
      if (state.status === "backstop_limited") return { ok: false, message: "The goal stopped at the turn backstop because no budget was set. Set budget.turns in goal.yaml and amend it, or abort it." }
      // Resume is idempotent: an already-running run journals no second receipt and is not admitted twice.
      if (state.status === "running" && !state.wait) return { ok: true, message: `Goal already running: ${state.title} (${state.slug}) — /goal status · /goal pause` }
      // The run may have moved (an abort, say) during the await, so ask the guard again; a resume never overwrites it.
      // T249: a legacy stranded verifying run (pre-T212 verify-start, no tick will recover it) is resumed to running here.
      const stranded = legacyStrandedVerifying(state, host)
      const moved = stranded ? undefined : ownerCan(state, "resume")
      if (moved) return { ok: false, message: moved }
      // T350 round 2: a refused write restores the run and reports the true outcome, never "Goal resumed".
      const before = structuredClone(state)
      if (stranded) state.activity = undefined
      state.wait = undefined
      state.counters = { noProgress: 0, failures: 0 }
      state.blocker = undefined
      state.wrapup = false
      setStatus(state, "running")
      state.fingerprint = resumeFingerprint
      const written = host.persist(state, { announce: [{ type: "resumed", by: "owner" }] })
      if (!written.written) {
        Object.assign(state, before)
        // T357: drop the stale memory copy so a repeat bare /goal resume reads disk truth; the reply names the retry
        // (`/goal resume <slug>`), which always resolves the disk copy.
        host.refreshRun?.(state)
        const disk = written.disk ? `generation ${written.disk.revision} is on disk` : `the write was refused (${written.reason ?? "stale"})`
        return { ok: false, message: `Could not resume "${state.slug}": the run record changed while resuming (${disk}; this owner holds generation ${written.mine?.revision ?? state.revision ?? 0}). Nothing was changed; read status and try again with /goal resume ${state.slug}.` }
      }
      // Clear the obsolete wakeup and leftover wait, or the busy turn's end resurrects it and the run loses its one continuation.
      clearTimeout(host.timers.get(state.sessionID))
      host.timers.delete(state.sessionID)
      await host.transcript(state.sessionID, `◎ owner resumed the goal. Re-read the contract and the current repository state, then continue from the first unfinished step.`)
      // While a turn is still busy the end-of-turn continuation admits
      // exactly once; otherwise kick off now.
      if (!host.factsOf(state.sessionID).busy) await host.admit(state, "resume")
      return { ok: true, message: `Goal resumed: ${state.title} (${state.slug}) — /goal status · /goal pause` }
    }
    case "abort": {
      clearTimeout(host.timers.get(state.sessionID))
      // An abort the internal decider decided (T297) is recorded as that: the owner did not do it.
      setStatus(state, "aborted", decider ? decider.reason : "aborted by you")
      host.persist(state, { announce: [decider ? { type: "aborted", reason: "decider", decider: decider.decider, decisionId: decider.decisionId, confidence: decider.confidence } : { type: "aborted", reason: "owner" }] })
      await host.transcript(
        state.sessionID,
        decider
          ? `◎ goal ${decider.reason} The run is moot, superseded or unable to meet its outcome, so the owner was not asked. Stop working on it; the ledger and evidence stay on disk.`
          : `◎ owner aborted the goal (${state.title}). Stop working on it; the ledger and evidence stay on disk.`,
      )
      return { ok: true, message: `Goal aborted: ${state.title} (${state.slug}) — /goal archive (history intact) · /goal new <next>` }
    }
    case "amend": {
      if (!contract) return { ok: false, message: "contract unavailable" }
      if (arg === "interview") {
        await host.startAmendmentInterview(sessionID, state.slug)
        return { ok: true, message: "Composer amendment interview started for the selected goal; no contract change or acceptance authorized." }
      }
      const confirmed = (arg?.split(/\s+/) ?? []).includes("confirm")
      const message = await host.amendGoal(state, confirmed)
      return { ok: message.startsWith("Amended") || message.startsWith("Proposed"), message }
    }
    case "revert":
      return host.revertPolicyChange(state)
    case "rebase": {
      // Owner baseline rebase: a legitimate commit (a merged oracle update) past the run's start makes changedSince(base)
      // report protected paths the worker never touched. Moves only state.base.commit (no contract, lock, protect list,
      // evidence or criterion change); anything changed after the new commit is still caught.
      const root = host.executionRoot(contract)
      const requested = (arg ?? "").trim() || "HEAD"
      const commit = resolveCommit(root, requested)
      if (!commit)
        return { ok: false, message: `Cannot rebase the baseline to "${requested.slice(0, 60)}": it is not a commit in ${root === host.root ? "this project" : "the goal's workspace"}. Nothing changed.` }
      const from = state.base.commit
      if (from === commit) return { ok: true, message: `The baseline is already ${commit.slice(0, 12)}; nothing changed.` }
      state.base = { ...state.base, commit }
      // The receipt names both sides and the owner: the ledger is the
      // audit trail, so the move is provable later without inferring it.
      host.persist(state, { announce: [{
        type: "baseline-rebase",
        by: delegation ? "delegate" : "owner",
        ...(delegation ? { delegation } : {}),
        actorSessionID: sessionID,
        runId: state.runId,
        lock: state.lock,
        from: from ?? null,
        to: commit,
        requested,
        status: state.status,
      }] })
      host.notice(state.sessionID, M.baselineRebased(state.slug, from, commit))
      await host.transcript(
        state.sessionID,
        `◎ owner rebased the run baseline ${from ? `${from.slice(0, 12)} → ` : "to "}${commit.slice(0, 12)}. Files already changed before this commit are no longer counted as your changes; anything you modify from now on is. The contract and its protected paths are unchanged.`,
      )
      return { ok: true, message: `Baseline rebased ${from ? `${from.slice(0, 12)} → ` : "to "}${commit.slice(0, 12)} for ${state.slug}. The contract, its lock and its protect list are unchanged; changes after this commit are still caught.` }
    }
    case "bless": {
      // Owner blesses one protected path at one commit: exempt only while its working copy is byte-identical to that blob.
      if (!contract) return { ok: false, message: "contract unavailable" }
      const [rawPath = "", requested = "HEAD"] = (arg ?? "").trim().split(/\s+/)
      if (!rawPath) return { ok: false, message: "Usage: /goal bless <protected path> [commit] — the commit defaults to HEAD." }
      const path = repoPath(rawPath)
      if (!path) return { ok: false, message: `${rawPath.slice(0, 120)} is not a repository-relative path (no "..", no leading "/"). Nothing changed.` }
      if (!matchesAny(path, contract.protect))
        return { ok: false, message: `${path.slice(0, 120)} is not a protected path of ${state.slug} (protect: ${contract.protect.join(", ") || "none"}). Nothing changed.` }
      const root = host.executionRoot(contract)
      const commit = resolveCommit(root, requested)
      if (!commit) return { ok: false, message: `Cannot bless at "${requested.slice(0, 60)}": it is not a commit in ${root === host.root ? "this project" : "the goal's workspace"}. Nothing changed.` }
      const blob = blobAt(root, commit, path)
      if (!blob) return { ok: false, message: `${path.slice(0, 120)} does not exist at ${commit.slice(0, 12)}; bless a commit that contains it. Nothing changed.` }
      state.blessed = [...(state.blessed ?? []).filter((b) => b.path !== path), { path, commit, blob, at: Date.now() }]
      host.persist(state, { announce: [{ type: "protected-bless", by: delegation ? "delegate" : "owner", ...(delegation ? { delegation } : {}), actorSessionID: sessionID, runId: state.runId, lock: state.lock, path, commit, blob, requested, status: state.status }] })
      host.notice(state.sessionID, M.protectedBlessed(state.slug, path, commit))
      await host.transcript(state.sessionID, `◎ owner blessed the protected path ${path} at ${commit.slice(0, 12)}. It is accepted while it holds exactly those bytes; never edit it yourself. Any later change is still caught.`)
      return { ok: true, message: `Blessed ${path} at ${commit.slice(0, 12)} for ${state.slug}. It is exempt while it matches that commit; any later edit is caught again. The contract and its protect list are unchanged.` }
    }
    case "rebind": {
      // T345: move a live run's bound harness session (a session that never stops) to the one that will drive it.
      // T350 round 2: a third word naming a valid Stop harness applies the harness change on ANY goal (including an
      // OpenCode-attached one), recording it in the ledger; any other third word is refused with nothing changed.
      const parts = (arg ?? "").trim().split(/\s+/).filter(Boolean)
      const to = parts[0] || ""
      if (!to) return { ok: false, message: "Usage: /goal rebind <slug> <harness session id> [harness] — move a live run's bound harness session." }
      const requested = parts[1]?.toLowerCase()
      if (requested !== undefined && (requested === "opencode" || !HARNESS_NAMES.includes(requested as HarnessName)))
        return { ok: false, message: `"${requested}" is not a Stop-tick harness (choose ${HARNESS_NAMES.filter((n) => n !== "opencode").join(", ")}). Nothing changed.` }
      const previousHarness = state.harness
      const previousBound = state.bound
      const from = state.bound?.sessionID ?? null
      const currentName = state.harness?.name ?? state.bound?.harness ?? "unknown"
      if (state.harness?.name === "opencode") {
        if (!requested)
          return { ok: false, message: `Goal "${state.slug}" is driven by OpenCode, not by Stop ticks; rebinding its harness session would do nothing. Name the Stop harness to hand it back: /goal rebind <slug> <harness session id> <harness>. Nothing changed.` }
        const identity = adapterFor(requested as HarnessName).identity()
        const priorHarnessName = previousHarness?.name ?? "opencode"
        state.harness = identity
        state.bound = { harness: requested, sessionID: to, at: Date.now() }
        const written = host.persist(state, { announce: [
          { type: "rebound", runId: state.runId, fromSessionID: from, toSessionID: to, harness: requested, fromHarness: priorHarnessName, by: "owner", actorSessionID: sessionID, source: "owner-command", turn: state.turn },
          { type: "harness", name: identity.name, version: identity.version, capabilities: identity.capabilities, source: "rebind", from: priorHarnessName, sessionID: to, runId: state.runId },
        ] })
        if (!written.written) {
          state.harness = previousHarness
          state.bound = previousBound
          const disk = written.disk ? `generation ${written.disk.revision} is on disk` : `the write was refused (${written.reason ?? "stale"})`
          return { ok: false, message: `Could not hand "${state.slug}" back to ${requested}: the run record changed while rebinding (${disk}; this owner holds generation ${written.mine?.revision ?? state.revision ?? 0}). Nothing was changed; read status and try again.` }
        }
        const suffix = reboundSuffix(requested as HarnessName)
        await host.transcript(sessionID, `◎ owner handed the goal "${state.title}" back to the ${requested} Stop harness session ${to}; ${suffix}`)
        return { ok: true, message: `Goal "${state.slug}" handed back to the ${requested} Stop harness session ${to} — ${suffix}` }
      }
      const changed = requested !== undefined && requested !== currentName
      const identity = changed || requested !== undefined ? adapterFor((requested ?? currentName) as HarnessName).identity() : previousHarness
      if (changed) state.harness = identity
      const harness = requested ?? state.bound?.harness ?? state.harness?.name ?? "unknown"
      state.bound = { harness, sessionID: to, at: Date.now() }
      const events: LedgerInput[] = [
        { type: "rebound", runId: state.runId, fromSessionID: from, toSessionID: to, harness, ...(changed ? { fromHarness: currentName } : {}), by: "owner", actorSessionID: sessionID, source: "owner-command", turn: state.turn },
        ...(changed && identity
          ? [{ type: "harness" as const, name: identity.name, version: identity.version, capabilities: identity.capabilities, source: "rebind", from: currentName, sessionID: to, runId: state.runId }]
          : []),
      ]
      const written = host.persist(state, { announce: events })
      if (!written.written) {
        state.harness = previousHarness
        state.bound = previousBound
        const disk = written.disk ? `generation ${written.disk.revision} is on disk` : `the write was refused (${written.reason ?? "stale"})`
        return { ok: false, message: `Could not rebind "${state.slug}": the run record changed while rebinding (${disk}; this owner holds generation ${written.mine?.revision ?? state.revision ?? 0}). Nothing was changed; read status and try again.` }
      }
      const suffix = reboundSuffix(harness as HarnessName)
      await host.transcript(sessionID, `◎ owner rebound the goal "${state.title}" to harness session ${to}${changed ? ` on ${harness}` : ""}${from ? ` (was ${from})` : ""}; ${suffix}`)
      return { ok: true, message: `Goal "${state.slug}" rebound to harness session ${to}${changed ? ` on ${harness}` : ""}${from ? ` (was ${from})` : ""} — ${suffix}` }
    }
    case "archive": {
      // Demote, never delete: the folder moves to goals-archive/ intact and the registry still answers yes.
      // T249 round 4: only clear the wake timer and in-memory slot when the session still holds this archived run; a
      // session that moved on to another goal keeps its timer and its run.
      const held = host.runs.get(state.sessionID)
      if (held?.runId === state.runId) {
        clearTimeout(host.timers.get(state.sessionID))
        host.timers.delete(state.sessionID)
        host.runs.delete(state.sessionID)
      }
      const finalStatus = state.status
      host.store.ledger(state.slug, { type: "archived", from: finalStatus })
      host.registry.update(host.rootReal, state.slug, { title: state.title, status: finalStatus, ...(state.runId ? { runId: state.runId } : {}), ...(state.lock ? { lock: state.lock } : {}), archived: true, updatedAt: Date.now() })
      host.store.archive(state.slug)
      host.loaded.delete(state.slug)
      host.notice(sessionID, M.archived(state.title, state.slug))
      return { ok: true, message: `Goal archived: ${state.title} (${state.slug}) — /goal list all · /goal new <next>` }
    }
    case "verify":
      if (!contract) return { ok: false, message: "contract unavailable" }
      await host.verify(state, contract, "owner")
      return { ok: true, message: `Verification of ${state.slug} ${state.status === "complete" ? "passed" : "did not pass"}: ${state.verdict?.lines[0] ?? ""} — /goal approve <C#> · /goal status` }
    case "approve":
    case "reject": {
      const id = (arg ?? "").trim().split(/\s+/)[0]?.toUpperCase()
      const criterion = contract?.criteria.find((c) => c.id === id)
      if (!criterion) return { ok: false, message: `Unknown criterion "${id}".` }
      state.criteria[criterion.id] = { status: action === "approve" ? "pass" : "fail", by: "human", at: Date.now(), detail: action === "approve" ? "approved by the owner" : `rejected by the owner: ${(arg ?? "").slice(id.length).trim() || "no reason given"}`, rejections: 0 }
      // T214: the event names its run, and this process saw the owner decide. That, not the files, is what verification honours.
      const judged: LedgerInput = { type: action, criterion: criterion.id, actorSessionID: sessionID, runId: state.runId }
      host.ownerWord?.(state, criterion.id, action)
      if (state.status === "needs_review" && action === "approve" && contract) {
        host.persist(state, { announce: [judged] })
        await host.transcript(state.sessionID, `◎ owner approved ${criterion.id} (final — never re-checked). ${criterion.statement}`)
        await host.verify(state, contract, "owner")
        return { ok: true, message: `${criterion.id} approved on ${state.slug}; goal is ${state.status} — /goal verify · /goal status` }
      }
      host.persist(state, { announce: [judged] })
      await host.transcript(
        state.sessionID,
        action === "approve"
          ? `◎ owner approved ${criterion.id} (final — never re-checked). ${criterion.statement}`
          : `◎ owner rejected ${criterion.id}: ${(arg ?? "").slice(id.length).trim() || "no reason given"}. Address the reason or flag the criterion if it is impossible as written.`,
      )
      return { ok: true, message: `${criterion.id} ${action === "approve" ? "approved" : "rejected"} on ${state.slug} — /goal verify · /goal status` }
    }
  }
  return { ok: false, message: `Unsupported owner action "${action}".` }
}
