// The goal engine: owns run state for this location, drives continuations from
// session.execution.* events, injects the contract into every request, and runs
// verification. Spike findings referenced as S1-S9 live in docs/spikes.md.
import { createHash, randomUUID } from "node:crypto"
import { existsSync, readFileSync, statSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin"
import { contractProvider, contractProviderStatus, formatIssues, loadContractProvider, renderSystemBlock, renderTailNote, triggerText } from "../contract/provider"
import type { TailKind } from "../contract/render"
import type { Contract } from "../contract/types"
import { decideThreshold, isHostCheck } from "../contract/types"
import { GoalRpc, type GoalSummary, type GoalTarget, type GoalView, type ManageAction } from "../rpc"
import { account, isActive, isTerminal, modelCan, ownerCan, setStatus, type Handoff, type PendingKind, type RunState, type Status } from "../engine/state"
import { Store, announceAfterWrite, type LedgerInput, type RunWriteOutcome } from "../engine/store"
import { storePathKind } from "../engine/store-root"
import { globMatch, targetPaths } from "../engine/write-guard"
import { migrationPlanDigest } from "../engine/store-migration"
import { describeMigrationPlan, migrateStoreLocked, storeMigrationPlan } from "../engine/store-migration-surface"
import { ownerStatePath, ownerStateReadPaths } from "../engine/owner-state"
import { clearLaunchApproval, launchApproval, readLaunchApprovals, writeLaunchApproval } from "../engine/launch-approvals"
import { resolveOwnerTarget } from "../engine/owner-target"
import { Registry, byPriorityThenRecency } from "../engine/registry"
import { LaunchStore, launchChoices, launchView, processAlive, type LaunchActivity, type LaunchRequest } from "../engine/launches"
import { amendmentDiff, amendedState } from "../engine/amendment"
import { AmendmentStore, type AmendmentRequest } from "../engine/amendments"
import { selectedReviewChoice, reviewExpired } from "../engine/owner-reviews"
import { DecisionStore, NATIVE_DECISION_KINDS, STATUS_FREE_KINDS, decisionChoices, ownerRaised, shouldReaskDecision, type DecisionKind, type DecisionOrigin, type DecisionRequest, type DecisionTarget } from "../engine/decisions"
import { inventoryDigest, projectInventory } from "../engine/inventory"
import { admissionNote } from "../engine/similarity"
import { INTERVIEW_MODES, INTERVIEW_TOPICS, decideInterviewMode } from "../engine/interview"
import { interviewPlan, kickoffTriage, triageRefusal } from "../engine/kickoff-admission"
import { goalHelp } from "./help"
import { buildGoalView, listText, statusText, targetOf, timelineOf } from "./view"
import { adopt, currentRunOf, mirrorDisk, runOf, stateFor, type RunReads } from "../engine/run-reads"
import { divergenceOf, divergenceRefusal, loadContract, lockedContract, lockProviderOf, type ContractCache, type LoadedContract } from "../engine/locked-contract"
import { recoverRuns } from "../engine/run-recovery"
import { staleDecision } from "../engine/stale-decisions"
import { cleoFacts, cleoHealth, cleoHealthReport, cleoLinkEvent, CLEO_INIT_COMMAND, CLEO_INSTALL_COMMAND } from "../engine/cleo-link"
import { bridgeReport, suggestLinkedTasks } from "../engine/cleo-bridge"
import { cleoRollupReport } from "../engine/cleo-rollup"
import { admitStart, canonical, commitStart, type StartPorts } from "../engine/start"
import { OPENCODE_ADAPTER, hasWriteGuard, type HarnessAdapter } from "../engine/harness"
import { buildPostGoalSummary } from "../summary/build"
import { completionAudit } from "../summary/audit"
import { M, ownerTargetRefusal, renderMessage, type EngineMessage } from "./messages"
import { directGoalCommand } from "./intent"
import { ownerAmendmentMessage, ownerLaunchMessage, ownerResumeMessage } from "../engine/owner-intent"
import { planWorkstreams } from "../engine/workstreams"
import { handoffDigest } from "../engine/handoff"
import { WorkstreamsFlow } from "../engine/workstreams-flow"
import { AmendmentFlow } from "../engine/amendment-flow"
import { applyOwnerAction, ownerActionGuard, type OwnerActionHost } from "../engine/owner-actions"
import { onEnqueued, onFailed, onInterrupted, onTurnEnd, type LoopHost, type SessionFacts } from "../engine/turn-application"
import { flagCriterion, recordClaim, recordProgress, reportBlocker, scheduleWait, type WorkerToolHost } from "../engine/worker-tools"
import { deciderChain, systemOneDecider, type Decider } from "../engine/decider"
import { criterionDecidedEvent, decidableFlag, decidedDetail, deciderFinding, decideFlag, flagFallbackEvent, flagStateText, gateFlagDecision, readHostReceipts, retireDecidedEvent, retireReason } from "../engine/flag-decision"
import { RETIRE_QUESTION, decidableRetire, decideRetire, isRetireAction, retireDecidedEvent as retireActDecidedEvent, retireDecidedMessage, retireFallbackEvent, retireFallbackWhy, retireNotice, retireStateText, type DeciderAct, type RetireAction, type RetireEventFacts, type RetireFallback } from "../engine/retire-decision"

/** Decisions whose native form has already been presented in THIS process.
 *  Kept at module scope so a re-run of `setup` (which creates a new GoalApp)
 *  cannot silently ask again; a real process reload clears it, which is the
 *  documented "reload restores it once" path. */
const askedDecisionIds = new Set<string>()

// T173: setup can run more than once and announceSurface() reloads agents,
// which re-runs their transform. Granting the same permission twice would
// grow the list without changing the effective policy.
const grant = (list: any[], entry: any) => {
  if (!list.some((p) => p?.action === entry.action && p?.resource === entry.resource && p?.effect === entry.effect)) list.push(entry)
}

/** The lineage lines a ledger event names: parent, workers and the handoff's two sessions, each only when present. */
const lineageFields = ({ parentSessionID, workers, handoff }: Partial<Lineage> = {}) => ({
  ...(parentSessionID ? { parentSessionID } : {}),
  ...(workers?.length ? { workers: [...workers] } : {}),
  ...(handoff ? { handoff: { fromSessionID: handoff.fromSessionID, toSessionID: handoff.toSessionID } } : {}),
})

/** A hidden subagent that may only read, glob, grep and return goal_verdict. */
const readOnlyVerifier = (agent: any) => {
  agent.mode = "subagent"
  agent.hidden = true
  for (const action of ["*", "read", "glob", "grep", "goal_verdict"]) grant(agent.permissions, { action, resource: "*", effect: action === "*" ? "deny" : "allow" })
}

import { ascendingId, runId as newRunId } from "../util/ids"
import { blobAt, changedSince, commitObjects, filesBetween, gitDigest, headCommit, matchesAny, isAncestor, notAncestors, numstat, rangeCommits, resolveCommit, showPrefix, worktreeBlob } from "../util/git"
import { AttributionStore, opencodeDataDir, writeStartRecord, type AttributionRecord } from "../engine/attribution-store"
import { HostGuard } from "./host-guard"
import { githubProof, proofPrefix, proofTools, type ProofTools, type ReviewLineage } from "./github-proof"
import { actRefusal, goalLineage, isParentAct, isSensitive, listHostSessions, parentOf, spawnedSessions, standingOf, type ActFacts, type HostSessionList, type Standing } from "../engine/authority"
import { delegationDecision, isDelegable, repoPath, reviewedDecision, type CommitFacts } from "../engine/delegation"
import { LineageStore, lineageAtSight as sightOf, lineageKey, lineageOf, type Lineage } from "../engine/lineage-store"
import { verifyClaim, type VerifierVerdict } from "../verify/pipeline"
import { compactTranscript, contractVerifierModel, exchangeEmpty, parseFallbackVerdicts, verdictsFromTranscript, verifierCause } from "../verify/verifier-transcript"
import { demotionReason } from "../verify/evidence"
import { captureEnvironment, compareEnvironment, environmentLine } from "../verify/environment"
import { runShell } from "../util/shell"
import { cleoLinkFor, cleoRollupFor, cleoRun, defaultRunner, gitText, runCleoBridge } from "./cleo-host"
import { captureArtifactHashes, type RuntimeProvenance } from "../verify/artifact"

type Context = Plugin.Context

export const LAUNCH_LABEL = "Start goal now"

export type Options = {
  /** Hard ceiling on goal-driven turns when the contract sets no turn budget. */
  backstopTurns: number
  cooldownMs: number
  /** Consecutive turns without a worktree or criterion change before pausing. */
  stallTurns: number
  /** No-progress count at which the continuation switches to the recovery prompt. */
  recoveryAt: number
  blockerRepeats: number
  maxPromptFailures: number
  verifierAgent: string
  /** Verifier round budget in ms (each of the 2 rounds gets this; 240s default; config-overridable). */
  verifierTimeoutMs: number
  /** T110: the floor a round budget is clamped to. 60s by default, config-overridable so a host test can exercise verdict handling far below the 60s floor. */
  verifierMinRoundMs: number
  /** Grace after the per-round budget during which a late goal_verdict counts. */
  verifierGraceMs: number
  liveChecks: boolean
  launchApprovalMs: number
  /** T198: create owner review forms through the server plugin's native form API
   * when it has one (OpenCode 2.6 exposes ctx.session.form; 2.0.22 does not).
   * false pins the question-tool presentation 2.0.22 uses, so a host test can
   * exercise that path, and its pre-form window, on a newer server. */
  nativeForms: boolean
}

export const DEFAULTS: Options = {
  backstopTurns: 200,
  cooldownMs: 1500,
  stallTurns: 3,
  recoveryAt: 2,
  blockerRepeats: 3,
  maxPromptFailures: 3,
  verifierAgent: "goal-verifier",
  verifierTimeoutMs: 240_000,
  verifierMinRoundMs: 60_000,
  verifierGraceMs: 30_000,
  liveChecks: true,
  launchApprovalMs: 10 * 60_000,
  nativeForms: true,
}

type StartOptions = { acknowledgeSupersede?: boolean; expectedLock?: string; decisionId?: string; handoff?: Handoff }

const json = (value: unknown) => JSON.stringify(value, null, 2)

export class GoalApp {
  readonly root: string
  readonly rootReal: string
  readonly store: Store
  readonly registry: Registry
  readonly options: Options
  private readonly launches: LaunchStore
  private readonly amendmentReviews: AmendmentStore
  private readonly decisions: DecisionStore
  private runs = new Map<string, RunState>()
  /** T214: the lineage this engine observed, kept outside the project (src/engine/lineage-store.ts). */
  private readonly lineage = new LineageStore()
  /** The project's key in the lineage store: its real path. */
  private lineageProject = ""
  /** T214: goal and run of every run whose lineage this engine witnessed or rebuilt from its store. */
  private readonly witnessed = new Set<string>()
  private loaded: ContractCache = new Map()
  private notes = new Map<string, string>()
  private facts = new Map<string, SessionFacts>()
  /** T198: review forms this process created through OpenCode 2.6's native
   *  ctx.session.form. No tool call holds them, so an owner chat that
   *  supersedes one cancels the form instead of interrupting a turn. */
  private nativeReviewForms = new Set<string>()
  /** T197: decision forms this process created natively (ctx.session.form). */
  private nativeDecisionForms = new Set<string>()
  /** T197 (audit only): turns in flight, with the commit objects that existed
   *  in each delegating run's execution root when the turn began, so the
   *  commits created during it are journaled as its session's. A turn that
   *  overlapped another is tainted: its commits stay unattributed. Lost on
   *  reload. No act is ever granted on this record. */
  private openTurns = new Map<string, { objects: Map<string, Set<string>>; tainted: boolean }>()
  /** T310: each open turn's starting commit set, read when its start event
   *  arrived (start) or, before one did, at its first tool (beginTurn). */
  private turnBegins = new Map<string, { begun: Promise<Map<string, Set<string> | undefined>>; start: boolean }>()
  /** T310: sessions whose turn this engine marked open in the record ahead of turnStarted. */
  private begunHere = new Set<string>()
  /** T197: the host-owned record store (start commit, pinned remote, audit
   *  attribution, mirror), outside the worktree, and the guard over it: both
   *  pinned at start from the host process's own environment. */
  private readonly attr: AttributionStore
  private readonly hostGuard: HostGuard
  /** T197 round 5: the GitHub proof's binaries, environment and gh config, pinned at start. */
  private readonly proofTools: ProofTools
  private legacyLaunchForms = new Map<string, { sessionID: string; slug: string; lock: string; fieldKey: string; value: string; label: string }>()
  /** T066: the session's offered-but-unanswered decision, for resolution pairing. */
  private pendingDecisions = new Map<string, { id: string; kind: string; slug: string; at: number; message: EngineMessage }>()
  /** T317: runs whose verified completion is in progress (moot decisions close at its end). */
  private readonly completing = new Set<string>()
  /** T075: the decision whose native form is (being) asked in the composer —
   *  a reply dispatches the same act the TUI dialog would. */
  private pendingFormDecisions = new Map<string, { decisionId: string; kind: string; slug: string; choices: Array<{ label: string; act?: string; arg?: string }>; formID?: string; askedAt: number }>()
  private verifierInbox = new Map<string, VerifierVerdict[]>()
  /** Per-scope verifier agents (base agent + contract-listed read roots). */
  private scopedVerifierAgents = new Set<string>()
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  private registrations: Array<{ dispose: () => Promise<void> | void }> = []
  private rpc?: { events: { emit: (name: any, data: any) => Promise<void> } }
  private controller = new AbortController()
  private disposed = false
  /** T173: no goal entry may act until recovery has finished and the whole
   *  surface is registered. Tools are only registered after recovery anyway;
   *  this flag is the second lock on the same door. */
  private ready = false
  private queue = Promise.resolve()
  private readonly packageRoot = join(dirname(fileURLToPath(import.meta.url)), "../..")
  private readonly capturedAt = Date.now()
  private readonly artifacts = captureArtifactHashes(this.packageRoot)
  private readonly packageVersion: string = JSON.parse(readFileSync(join(this.packageRoot, "package.json"), "utf8")).version
  private launchRecoveryTimer?: ReturnType<typeof setTimeout>
  /** T234: which engine instance answers the RPC, and whether its deferred
   *  startup recovery has settled. Read-only diagnostics on the snapshot;
   *  nothing acts on them. After a reload, two instances can share one
   *  process, so a waiter names the instance it means. T236: startupRecovered
   *  waits for the owner-review recovery AND every clean-restart resume job
   *  to settle (fulfilled or rejected), and never flips on a disposed engine. */
  private readonly instanceId = randomUUID()
  private startupRecovered = false
  /** Runs a clean restart decided to resume; admitted after setup completes. */
  private pendingResumes: RunState[] = []
  /**
   * T214: what this process saw the owner decide on each criterion of a run,
   * by run and lock. It is the only approval verification honours: the store
   * can be written by a worker on a harness without a write guard, so a file
   * is not proof on its own. It lives in memory and does not survive a
   * restart, after which the owner is asked again.
   */
  private readonly ownerReceipts = new Map<string, Map<string, "approve" | "reject">>()
  /** Runs whose owner-accepted amendment was committed during startup recovery. */
  private recoveredAmendmentRuns = new Set<string>()
  /** v0.8.0 C4/C5, T169: workstreams, peer polling, continue-work, handoff. */
  private readonly workstreams: WorkstreamsFlow
  /** T225: the amendment and divergence state machine. */
  private readonly amendmentFlow: AmendmentFlow

  constructor(private ctx: Context, readonly adapter: HarnessAdapter = OPENCODE_ADAPTER) {
    this.root = ctx.location.directory
    this.rootReal = canonical(this.root)
    this.attr = new AttributionStore(this.root, opencodeDataDir(process.env))
    this.proofTools = proofTools(process.env, this.root, join(this.attr.home, "proof-home"))
    this.hostGuard = new HostGuard(this.attr.home, { HOME: process.env.HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME }, undefined, [this.lineage.path])
    this.lineageProject = lineageKey(this.root)
    this.store = new Store(this.root)
    // T214: every record read from disk carries the lines this engine witnessed for its run, and none of its own.
    this.store.lineageOf = (run) => this.witnessedOf(run)
    // T185: owner-state sidecars resolve through the same store the project's
    // runs use; the other root stays a read source for a pre-flip record.
    this.launches = new LaunchStore(ownerStatePath(this.root, this.store.roots, ".owner-launches.json"), ownerStateReadPaths(this.root, this.store.roots, ".owner-launches.json").slice(1))
    this.amendmentReviews = new AmendmentStore(ownerStatePath(this.root, this.store.roots, ".owner-amendments.json"), ownerStateReadPaths(this.root, this.store.roots, ".owner-amendments.json").slice(1))
    this.decisions = new DecisionStore(ownerStatePath(this.root, this.store.roots, ".owner-decisions.json"), ownerStateReadPaths(this.root, this.store.roots, ".owner-decisions.json").slice(1))
    // T317: the one announcement of a settled decision, whatever settled it.
    this.decisions.onSettled = (request, close) => this.announceSettled(request, close)
    this.registry = new Registry()
    this.options = { ...DEFAULTS, ...(ctx.options as Partial<Options>) }
    this.workstreams = new WorkstreamsFlow({
      root: this.root,
      store: this.store,
      serial: (fn) => this.serial(fn),
      persist: (state, options) => { this.persist(state, options) },
      notice: (sessionID, message) => this.noticeM(sessionID, message),
      transcript: (sessionID, text) => this.transcript(sessionID, text),
      contractOf: (state) => this.contractOf(state),
      timers: this.timers,
      disposed: () => this.disposed,
      startClean: (fromSessionID, slug, options) => this.startClean(fromSessionID, slug, options),
      witnessLineage: (state) => this.witnessLineage(state),
      list: () => this.list(),
      run: defaultRunner,
      spawnPeer: (argv) => Bun.spawn(argv, { stdout: "pipe", stderr: "ignore" }),
      spawnSync: (argv, cwd) => Bun.spawnSync(argv, { cwd, stdout: "pipe", stderr: "ignore" }),
    })
    this.amendmentFlow = new AmendmentFlow({
      serial: <T>(fn: () => Promise<T> | T) => this.serial(fn),
      runs: this.runs,
      loaded: this.loaded,
      timers: this.timers,
      store: this.store,
      amendmentReviews: this.amendmentReviews,
      launches: this.launches,
      decisions: this.decisions,
      pendingDecisions: this.pendingDecisions,
      pendingFormDecisions: this.pendingFormDecisions,
      recoveredAmendmentRuns: this.recoveredAmendmentRuns,
      rpc: () => this.rpc,
      heldDecision: (state) => this.heldDecisionForRun(targetOf(state), state),
      factsOf: (sessionID) => this.factsOf(sessionID),
      persist: (state, options) => this.persist(state, options),
      journal: (slug, outcome, events) => this.journal(slug, outcome, events),
      emitUpdate: (state) => this.emitUpdate(state),
      notice: (sessionID, message) => this.noticeM(sessionID, message),
      transcript: (sessionID, text) => this.transcript(sessionID, text),
      resumeAccepted: (state, decisionId) => this.resumeAccepted(state, decisionId),
      presentAmendment: (request) => this.presentAmendment(request),
      // T225: the six ctx.session uses of the moved code, one callback each.
      actorIsLive: async (sessionID) => { const info: any = await this.ctx.session.get({ sessionID } as any); return !!(info?.data ?? info)?.id },
      ownerMessages: (sessionID) => this.ctx.session.context({ sessionID } as any),
      sendRevisionPrompt: async (sessionID, text) => { await this.ctx.session.prompt({ sessionID, text, resume: true } as any) },
      cancelForm: async (sessionID, formID) => { await (this.ctx.session as any).form?.cancel?.({ sessionID, formID }).catch(() => {}) },
      interruptSession: (sessionID) => this.ctx.session.interrupt({ sessionID, resume: true }),
      formState: async (sessionID, formID) => {
        const api = (this.ctx.session as any).form
        return typeof api?.get === "function" ? api.get({ sessionID, formID }) : undefined
      },
    })
  }

  // ───────────────────────────── lifecycle

  async start() {
    // The engine exists only where a harness admits goals in-process. The tick
    // adapter declares `cleo-start`, so it can never be handed to this class by
    // accident and silently run half an engine.
    const admission = this.adapter.admission()
    if (admission.kind !== "in-process") throw new Error(`${this.adapter.name} cannot admit a goal into the in-process engine: ${admission.reason}`)
    // T173: recovery finishes BEFORE any tool, command or TUI surface exists.
    // A hot-load that fails here never replaces a working surface, and a
    // half-registered one is impossible (see the rollback below).
    // T239: pick the contract runtime (core peer or bundled) before any read.
    await loadContractProvider()
    this.amendmentFlow.recoverAmendmentCommits()
    recoverRuns({ store: this.store, runs: this.runs, amendmentReviews: this.amendmentReviews, recoveredAmendmentRuns: this.recoveredAmendmentRuns, pendingResumes: this.pendingResumes, lineageOf: (state) => this.lineageAtSight(state), notice: (sessionID, message) => this.noticeM(sessionID, message) })
    const mark = this.registrations.length
    try {
      await this.registerAgents()
      await this.registerSkill()
      await this.registerTools()
      await this.registerCommand()
      await this.registerHooks()
      await this.registerRpc()
    } catch (error) {
      // The surface is registered as one unit: dispose everything this attempt
      // registered, keep nothing callable, and surface the real failure.
      await this.disposeRegistrations(mark)
      throw error
    }
    this.ready = true
    // T173: a plugin hot-load re-runs setup while sessions already exist.
    // Re-announce the derived surface so those sessions are not left with the
    // surface they were created under.
    await this.announceSurface()
    void this.eventLoop()
    // Prompt admission waits for location plugins to finish setup. Awaiting
    // a recovery prompt here would wait for our own setup and deadlock.
    // T236: the snapshot's `recovered` flips only once BOTH the owner-review
    // recovery and every clean-restart resume have settled; flipping it on the
    // reviews alone announced a recovery whose resumes were still queued.
    this.launchRecoveryTimer = setTimeout(() => void this.deferredRecovery(), 0)
  }

  /** The deferred half of startup recovery: owner reviews and clean-restart
   *  resumes, after which the snapshot reports `recovered`. */
  private async deferredRecovery() {
    if (this.disposed) return
    const reviews = this.recoverOwnerReviews().catch((error) => this.store.ledger("_errors", { type: "owner-review-recovery-error", error: String(error) }))
    await Promise.allSettled([reviews, this.resumeRestarted()])
    // A stop() during recovery disposed this engine: it recovered nothing.
    if (this.disposed) return
    this.startupRecovered = true
  }

  /** T214: the receipts of one run and contract, as the owner's acts were bound to them. */
  private receiptKey(state: Pick<RunState, "runId" | "lock">): string {
    return `${state.runId}\n${state.lock}`
  }

  /** T214: this process saw the owner give its word on a criterion. The
   *  receipt is kept here, once, wherever an approve or a reject is applied
   *  (typed command, native form, TUI, a parent's act); a human pass recorded
   *  in the run counts only with it. */
  private rememberOwnerWord(state: RunState, criterion: string, action: "approve" | "reject"): void {
    const receipts = this.ownerReceipts.get(this.receiptKey(state)) ?? new Map()
    receipts.set(criterion, action)
    this.ownerReceipts.set(this.receiptKey(state), receipts)
  }

  /**
   * v0.8.0 C1: a clean restart's runs resume without an owner decision. The
   * work is deferred until setup is complete (admitting during setup would wait
   * on our own hooks). A run that was verifying a claim re-verifies; a run that
   * was waiting re-arms its deadline; anything else receives the same
   * continuation it had pending, or an ordinary continue. T236: settles once
   * every resume job has settled; a rejected job is ledgered on its goal as
   * resume-recovery-error, never swallowed.
   */
  private resumeRestarted() {
    return Promise.allSettled(this.pendingResumes.splice(0).map((state) =>
      this.serial(async () => {
        const live = this.runs.get(state.sessionID)
        if (this.disposed || !live || live.runId !== state.runId) return
        if (!isActive(live.status)) return
        const contract = this.contractOf(live)
        if (!contract) {
          setStatus(live, "paused", "contract unavailable after restart; resume when ready")
          this.persist(live)
          return
        }
        this.store.ledger(live.slug, { type: "restart-resume", runId: live.runId, lock: live.lock, status: live.status, turn: live.turn })
        // A claim that was mid-verification is re-verified, never skipped. Recovery
        // leaves its recorded human passes as they are (T214); this verification
        // honours none that this process saw no approval for, retires each such
        // pass to unknown and asks the owner again.
        if (live.claim) return this.verify(live, contract, "claim")
        if (live.status === "verifying") {
          // No claim survives: the checks were interrupted and their partial
          // results are not evidence. Pause rather than invent a verdict.
          setStatus(live, "paused", "host restarted during verification; resume when ready")
          this.persist(live, { announce: [{ type: "restart-verify-interrupted", turn: live.turn }] })
          return
        }
        if (live.status === "waiting" && live.wait && live.wait.until > Date.now())
          return this.schedule(live, live.wait.until - Date.now(), "continue")
        if (live.status === "waiting") {
          live.wait = undefined
          setStatus(live, "running")
        }
        await this.admit(live, live.pending?.kind ?? "continue")
      }).catch((error) => {
        const reason = String(error instanceof Error ? error.message : error).replace(/\s+/g, " ").trim().slice(0, 300)
        this.store.ledger(state.slug, { type: "resume-recovery-error", slug: state.slug, runId: state.runId, reason })
      }),
    ))
  }

  async stop() {
    this.disposed = true
    this.ready = false
    this.controller.abort()
    clearTimeout(this.launchRecoveryTimer)
    for (const t of this.timers.values()) clearTimeout(t)
    this.timers.clear()
    await this.disposeRegistrations()
  }

  /** Dispose registrations from `from` onward, newest first, never throwing.
   *  Used by stop() and by the atomic setup rollback. */
  private async disposeRegistrations(from = 0) {
    for (const r of this.registrations.splice(from).reverse()) await Promise.resolve(r.dispose()).catch(() => {})
  }

  /**
   * T173: make a hot-loaded surface reach sessions that already exist. Adding
   * a transform is not enough on every host: a session can keep the surface it
   * was created under. Each domain's reload() re-derives and re-announces the
   * effective set. Failure is recorded but never fatal — the tools registered
   * above are still real.
   */
  private async announceSurface(): Promise<string[]> {
    const steps: Array<[string, () => Promise<unknown>]> = [
      ["tools", async () => (this.ctx.tool as any).reload?.()],
      ["commands", async () => (this.ctx.command as any).reload?.()],
      ["skills", async () => (this.ctx.skill as any).reload?.()],
      ["agents", async () => (this.ctx.agent as any).reload?.()],
    ]
    const failed: string[] = []
    for (const [surface, run] of steps) {
      try {
        await run()
      } catch (error) {
        failed.push(surface)
        this.store.ledger("_errors", { type: "surface-reload-failed", surface, error: String(error) })
      }
    }
    return failed
  }

  // ───────────────────────────── T173: disk-backed reads

  /** The run map and the store the run reads in src/engine/run-reads.ts take. */
  private get reads(): RunReads { return { runs: this.runs, store: this.store } }

  /** T173: resolve THIS session's run for a READ (src/engine/run-reads.ts). */
  private stateFor(sessionID: string | undefined): RunState | undefined { return stateFor(this.reads, sessionID) }

  /** The one supported reconcile (/goal reload): re-read disk, re-announce the
   *  surface, and say what this server now sees. No disk writes, no resume. */
  private async reconcile(sessionID: string): Promise<string> {
    const mirrored = mirrorDisk(this.reads)
    const failed = await this.announceSurface()
    const attached = mirrored.filter((m) => m.changed)
    const here = this.stateFor(sessionID)
    const lines = [
      `Goal surface re-announced for this location${failed.length ? ` (${failed.join(", ")} reload reported a problem; the registered tools are real)` : ` (tools, commands, skills and agents)`}.`,
      attached.length
        ? `Mirrored ${attached.length} disk run(s) into this server: ${attached.map((m) => `${m.slug} (${m.status})`).join(", ")}. Nothing was written or resumed.`
        : `No disk run needed mirroring; this server already holds ${mirrored.length} run(s).`,
      here ? `This session: ${here.slug} — ${here.status}${here.lock ? ` · lock ${here.lock.slice(0, 12)}` : ""}.` : "This session has no goal bound to it.",
    ]
    return lines.join("\n")
  }

  /** Serialize state mutations so concurrent events cannot interleave writes. */
  private serial<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = this.queue.then(fn, fn)
    this.queue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  // ───────────────────────────── contracts and state helpers

  private load(slug: string): LoadedContract | { error: string } { return loadContract(this.store, this.loaded, slug) }

  /** The contract this run is locked to (src/engine/locked-contract.ts). */
  private contractOf(state: RunState): Contract | undefined { return lockedContract(this.store, this.loaded, state) }

  /** T233: `announce` names the ledger events of this transition; they are
   * appended only after run.json holds it, never after a refused write
   * (see `announceAfterWrite`). */
  private persist(state: RunState, options: { replace?: boolean; announce?: LedgerInput[] } = {}): RunWriteOutcome {
    account(state)
    if (!isActive(state.status)) state.activity = undefined // T053: no stale tracer on stopped/terminal states
    const outcome = this.store.writeRun(state, options.replace ? { replace: true } : {})
    this.journal(state.slug, outcome, options.announce)
    if (!outcome.written) {
      // T172: a newer VALID run.json exists (an owner repair, or a successor
      // run). The store left the disk bytes untouched and journalled the
      // receipt; never refresh the derived index or the UI from a snapshot the
      // disk has already superseded. The owner is told once per generation.
      if (outcome.journalled) this.noticeM(state.sessionID, M.staleWrite(state.slug, outcome.mine.revision, outcome.disk.revision))
      return outcome
    }
    // T026: every persisted transition refreshes the derived machine-level
    // index (skipped when nothing changed, since usage bursts persist often).
    // T061: priority rides the registry entry (absent stays absent).
    this.registry.update(this.rootReal, state.slug, { title: state.title, status: state.status, ...(state.runId ? { runId: state.runId } : {}), ...(state.lock ? { lock: state.lock } : {}), ...(state.priority ? { priority: state.priority } : {}), updatedAt: Date.now() })
    this.emitUpdate(state)
    // T317: a completion closes them itself, after its complete card is published.
    if (isTerminal(state.status) && !this.completing.has(state.runId)) this.closeMootDecisions(state)
    return outcome
  }

  /** T233: append a transition's events after its run.json write. */
  private journal(slug: string, outcome: RunWriteOutcome, events: LedgerInput[] = []) {
    announceAfterWrite((event) => this.store.ledger(slug, event), outcome.written, events)
  }

  private factsOf(sessionID: string): SessionFacts {
    let f = this.facts.get(sessionID)
    if (!f) this.facts.set(sessionID, (f = { busy: false, forms: new Set(), deferred: [] }))
    return f
  }

  /** T100: the run's exact execution root. With a contract `workspace` the host
   *  checks, the protect/diff base and the fingerprint resolve here; otherwise
   *  this is the project root (today's behaviour). `.opencode/goals/**` always
   *  resolves at the project root. */
  private executionRoot(contract: Contract | undefined): string {
    const ws = contract?.workspace?.trim()
    return ws && ws !== "." ? resolve(this.root, ws) : this.root
  }

  /** T069: /goal commands issued while the session is mid-turn (or holding a
   *  form) used to land invisibly — the owner sent them and nothing visibly
   *  happened until the turn ended. They now acknowledge IMMEDIATELY (a
   *  notice) and execute when the turn/form resolves — never silent. */
  private deferIfHeld(sessionID: string, text: string, sub: string): boolean {
    const f = this.factsOf(sessionID)
    if (!f.busy && f.forms.size === 0) return false
    // control + read + decision-answer commands stay immediate: pause/abort
    // are how you stop a runaway turn; approve/reject ARE the decision's
    // answers (deferring them behind the decision-form's own ask turn would
    // be circular); status/list/help just read state. A baseline rebase is
    // immediate for the same reason pause is: it is the owner's control over
    // what the next verification measures, and holding it behind a busy turn
    // would make the very claim that follows measure the old baseline.
    if (["", "status", "list", "help", "pause", "abort", "approve", "reject", "rebase", "bless"].includes(sub)) return false
    // A direct OWNER command can resume this session's stopped run while
    // an unrelated inspection turn is still busy. ownerAct still validates
    // the exact state/lock/reviews and never admits a competing kickoff.
    // Do not bypass an actual native form or a cross-session hold.
    const own = this.runs.get(sessionID)
    if (sub === "resume" && f.forms.size === 0 && own && !ownerCan(own, "resume")) return false
    f.deferred.push(text)
    this.noticeM(sessionID, M.commandDeferred(sub, f.busy ? "turn" : "form"))
    return true
  }

  /** Runs whatever /goal commands deferred while the session was busy. */
  private flushDeferred(sessionID: string) {
    const f = this.factsOf(sessionID)
    if (f.busy || f.forms.size > 0 || !f.deferred.length) return
    for (const text of f.deferred.splice(0)) void this.command(sessionID, text)
  }

  private get approvalStore() {
    return { root: this.root, roots: this.store.roots }
  }

  private bindLegacyLaunchForm(form: any) {
    // Compatibility with the shipped skill's old launch question: only an
    // explicitly OFFERED launch choice, a launch-specific form and one
    // unambiguous validated candidate. Modern flows use nonce-bound review.
    if (this.launches.all(form?.sessionID).length || this.amendmentReviews.all(form?.sessionID).length) return
    if (!/\blaunch\b.*\bgoal\b/i.test(String(form?.title ?? "")) || form.fields?.length !== 1) return
    const field = form.fields[0]
    const choice = field.options?.find((o: any) => o.label === LAUNCH_LABEL || o.label === `${LAUNCH_LABEL} (Recommended)`)
    if (!choice || typeof field.key !== "string" || typeof choice.value !== "string") return
    const candidates = this.store.slugs().flatMap((slug) => {
      const state = this.store.readRun(slug)
      if (state && !isTerminal(state.status)) return []
      const parsed = this.store.readContract(slug)
      return parsed?.contract ? [{ slug, lock: parsed.lock }] : []
    })
    if (candidates.length !== 1) return
    this.legacyLaunchForms.set(form.id, { sessionID: form.sessionID, slug: candidates[0]!.slug, lock: candidates[0]!.lock, fieldKey: field.key, value: choice.value, label: choice.label })
  }

  view(state: RunState): GoalView | undefined {
    const contract = this.contractOf(state)
    if (!contract) return undefined
    return buildGoalView({ state, contract, timeline: timelineOf(this.store, state), awaitingUser: this.factsOf(state.sessionID).forms.size > 0, store: this.store })
  }

  private emitUpdate(state: RunState) {
    const view = this.view(state)
    void this.rpc?.events.emit("updated", { sessionID: state.sessionID, view: view ?? null }).catch(() => {})
  }

  /**
   * T045: the post-goal summary, emitted on every complete / needs_review /
   * budget_limited / backstop_limited transition. Built from data the run already has, shown to
   * the owner (rpc event → TUI dialog) and the agent (one-line transcript
   * notice), and persisted under evidence/ with a ledger event.
   */
  private async summarize(state: RunState, contract: Contract, continued = false) {
    try {
      const summary = buildPostGoalSummary({
        contract,
        state,
        ledgerEvents: this.store.recent(state.slug, 200) as unknown as Array<Record<string, unknown>>,
        cleo: await cleoFacts(this.root, defaultRunner),
        scopeAudit: completionAudit(contract, state),
        continued,
      })
      const file = this.store.evidence(state.slug, state.runId, `summary-turn-${state.turn}-${Date.now()}`, summary)
      // T233: the status this summary reports is on disk before its line.
      this.persist(state, { announce: [{ type: "summary", turn: state.turn, status: state.status, headline: summary.headline, file }] })
      void this.rpc?.events.emit("summary", { sessionID: state.sessionID, slug: state.slug, status: state.status, headline: summary.headline, title: summary.title, digest: summary.digest, text: summary.text }).catch(() => {})
      this.noticeM(state.sessionID, M.goalSummary(summary.headline, summary.caveats.length + summary.scopeAudit.length, state.status))
      await this.transcript(state.sessionID, `◎ goal.summary (${state.status}) — ${summary.headline}. ${summary.followUps[0] ?? ""}`)
      return summary
    } catch {
      // the summary is a reporting layer; a failure here never changes the run
      return undefined
    }
  }

  private notice(sessionID: string | undefined, text: string, level: "info" | "success" | "warning" | "error" = "info", attention?: "done" | "question" | "error") {
    void this.rpc?.events.emit("notice", { ...(sessionID ? { sessionID } : {}), level, text, ...(attention ? { attention } : {}) }).catch(() => {})
  }

  /** T054: every engine notice is an actionable message — cause plus concrete
   *  choices, rendered inline for toasts and attached as structured choices
   *  for the T050 decision dialogs (wired to rpc.act). */
  private noticeM(sessionID: string | undefined, message: EngineMessage) {
    void this.rpc?.events
      .emit("notice", {
        ...(sessionID ? { sessionID } : {}),
        level: message.level,
        text: renderMessage(message),
        choices: message.choices,
        ...(message.attention ? { attention: message.attention } : {}),
      })
      .catch(() => {})
  }

  /**
   * T050: every owner decision point emits a DECISION payload — rpc event,
   * actionable notice with desktop attention — that the TUI renders as a
   * selectable dialog wired to rpc.act. Slash commands remain the power-user
   * path; nobody has to type an approval by hand.
   */
  /** T066: every decision emission leaves a ledger trace — the payload, and
   *  later its resolution (the next owner act on that session). */
  /** T325: the target is the given run, else the slug's current generation (the
   *  live run first), never whichever run of the slug the session map holds first. */
  private decisionTarget(slug: string, state: RunState | undefined = currentRunOf(this.reads, slug)): DecisionTarget {
    const draft = this.store.readContract(slug)
    return { slug, lock: state?.lock ?? draft?.lock ?? "", status: state?.status ?? "draft", ...(state ? { runId: state.runId, sessionID: state.sessionID } : {}) }
  }

  /** Resolves whether a form was asked (the TUI dialog is offered either way). */
  private decide(sessionID: string | undefined, slug: string, kind: DecisionKind, message: EngineMessage, extra: Record<string, unknown> = {}, origin?: DecisionOrigin, state?: RunState): Promise<boolean> {
    if (!sessionID) { this.noticeM(sessionID, message); return Promise.resolve(false) }
    // T317: a session's own request never removes an engine-raised decision or
    // a confirmation the owner started, and an engine decision never removes the
    // owner's confirmation: each stands beside the new one, its form untouched.
    // Supersede is not reversible (a withdrawal cannot bring a cancelled card
    // back), so the card is never cancelled in the first place.
    const sessionRequest = origin === "tool" || extra.raisedBy === "session"
    const keep = (open: DecisionRequest) => sessionRequest ? open.kind !== "owner-operation" || this.isOwnerRaised(open)
      : kind !== "owner-operation" && open.kind === "owner-operation" && this.isOwnerRaised(open)
    // T197: a new decision supersedes the session's other open ones (create cancels
    // them); a native form this host created for one is withdrawn with it.
    const superseded: DecisionRequest[] = []
    for (const open of this.decisions.all(sessionID)) {
      if (!["pending", "interrupted"].includes(open.status)) continue
      if (keep(open)) {
        // T317: an ask of a kept decision whose question form never opened does not hold the new one's form.
        if (!open.formID && this.pendingFormDecisions.get(sessionID)?.decisionId === open.id) this.pendingFormDecisions.delete(sessionID)
        continue
      }
      superseded.push(open)
      // Any form bound to it closes too (a question-tool form included), or it
      // would hold the session and the new decision would never be asked.
      this.withdrawDecisionForm(open, { any: true })
      // Its ask is spent with it, so the new decision's form is not held behind it.
      if (this.pendingFormDecisions.get(sessionID)?.decisionId === open.id) this.pendingFormDecisions.delete(sessionID)
    }
    const now = Date.now()
    // T325: a caller that holds the exact run binds the decision to it, not to whatever run the slug names by then.
    const target = this.decisionTarget(slug, state)
    const request = this.decisions.create({ sessionID, slug, kind, lock: target.lock, target,
      candidates: Object.fromEntries(message.choices.filter((c) => c.act === "start" && c.arg).map((c) => [c.arg!, this.decisionTarget(c.arg!)])),
      title: message.id, message, extra, createdAt: now, expiresAt: 0, expiryPolicy: "target", issuerPID: process.pid,
      question: `${message.id}\n${renderMessage(message)}\nGoal: ${slug}; run: ${target.runId ?? "draft"}; lock: ${target.lock || "picker"}.\nOnly an offered option executes its described operation; commentary is not consent.`,
    }, { keep })
    // T317: the decisions create superseded are announced after this one is published (DecisionStore.onSettled).
    const decisionId = request.id
    this.publishDecision(request)
    // T070: guidance-only rows (no act) are MARKED as guidance in the payload
    // itself — every surface that renders the decision (TUI dialog, native
    // form) shows them as advice, not buttons. Keys are only present when
    // set: an explicit `act: undefined` fails the event schema.
    this.store.ledger(slug, {
      type: "decision",
      decisionId,
      turn: this.runs.get(sessionID ?? "")?.turn ?? 0,
      kind,
      // T316: where a confirmation came from, so a record without raisedBy is still judged (ownerRaised).
      ...(origin ? { origin } : {}),
      message: renderMessage(message),
      choices: message.choices.map((c) => (c.act ? { label: c.label, act: c.act, ...(c.arg ? { arg: c.arg } : {}) } : { label: c.label, guidance: true })),
    })
    this.noticeM(sessionID, message)
    // The sole decision surface is the session's native Composer form.
    // Notifications are not answers and elapsed time is not revocation;
    // exact target/generation, offered values and one-use reservation remain.
    return this.askDecisionForm(sessionID, slug, kind, decisionId, message)
  }

  private publishDecision(request: DecisionRequest) {
    this.pendingDecisions.set(request.sessionID, { id: request.id, kind: request.kind, slug: request.slug, at: request.createdAt, message: request.message })
    const choices = request.message.choices.map((c) => ({ label: c.label, run: c.run, ...(c.act ? { act: c.act } : { guidance: true }), ...(c.arg ? { arg: c.arg } : {}) }))
    void this.rpc?.events.emit("decision", { sessionID: request.sessionID, slug: request.slug, kind: request.kind, decisionId: request.id, title: request.title, message: renderMessage(request.message), question: request.question,
      ...(request.expiryPolicy === "target" ? { expiryPolicy: "target" } : { expiresAt: request.expiresAt, expiryPolicy: "time" }), choices, ...request.extra }).catch(() => {})
  }

  /**
   * T075: re-ask the native form for a still-unanswered decision whose first
   * ask was skipped because the session was mid-turn (e.g. the decision
   * landed while the owner was answering the previous form).
   */
  /**
   * After a reload the in-memory pending map is empty. Recover the latest
   * genuinely pending decision for this session so the owner's next turn
   * re-presents it once (the explicit "reload restores it" path).
   */
  private restorePendingDecision(sessionID: string) {
    if (this.pendingDecisions.has(sessionID)) return
    const latest = this.decisions.all(sessionID)
      .filter((p) => p.status === "pending" && !reviewExpired(p))
      .sort((a, b) => b.createdAt - a.createdAt)[0]
    if (!latest) return
    this.pendingDecisions.set(sessionID, { id: latest.id, kind: latest.kind, slug: latest.slug, at: latest.createdAt, message: latest.message })
  }

  private reaskDecisionForm(sessionID: string) {
    this.restorePendingDecision(sessionID)
    const pending = this.pendingDecisions.get(sessionID)
    if (!pending || this.pendingFormDecisions.has(sessionID)) return
    if (this.factsOf(sessionID).forms.size > 0) return
    const request = this.decisions.get(pending.id)
    if (!request) return
    const stale = staleDecision(request, request.target, this.decisionTarget(request.slug))
    if (stale.stale) {
      this.silenceDecision(request, stale)
      if (this.pendingDecisions.get(sessionID)?.id === request.id) this.pendingDecisions.delete(sessionID)
      return
    }
    // A dismissal/comment is an unresolved review, not permission to trap
    // the owner in an immediately re-opening form. Reload or goal_review
    // explicitly restores it; ordinary execution events do not. An
    // unanswered ask is not stale either, but it is asked ONCE per process:
    // only goal_review (which calls askDecisionForm directly) or a reload
    // (new process, empty set) presents it again.
    const policy = shouldReaskDecision({
      alreadyAsked: askedDecisionIds.has(request.id),
      status: request.status,
      stale: false,
      formOpen: this.pendingFormDecisions.has(sessionID) || this.factsOf(sessionID).forms.size > 0,
    })
    if (!policy.ask) return
    void this.askDecisionForm(sessionID, pending.slug, pending.kind, pending.id, pending.message)
  }

  /**
   * T075: dispatch the question-tool prompt for a decision. The model asks
   * the owner in the composer; form.replied maps the picked label back to
   * the choice's act and dispatches it (see onEvent). Skipped when the
   * session is busy or already holding a form — the TUI dialog remains the
   * other surface either way.
   */
  private async askDecisionForm(sessionID: string | undefined, slug: string, kind: string, decisionId: string, message: EngineMessage): Promise<boolean> {
    if (!sessionID) return false
    const f = this.factsOf(sessionID)
    // T197: a host-created native form needs no model turn, so a busy turn does not hold it.
    const nativeForm = NATIVE_DECISION_KINDS.has(kind as DecisionKind) ? this.nativeFormApi() : undefined
    const native = typeof nativeForm?.create === "function"
    if ((f.busy && !native) || f.forms.size > 0 || this.pendingFormDecisions.has(sessionID)) return false
    const actable = message.choices.filter((c) => c.act)
    if (!actable.length) return false // guidance-only: nothing to wire a form to
    const request = this.decisions.get(decisionId)
    if (!request || request.status !== "pending" || request.formID || reviewExpired(request)) return false
    this.pendingFormDecisions.set(sessionID, { decisionId, kind, slug, choices: message.choices.map((c) => ({ label: c.label, act: c.act, arg: c.arg })), askedAt: Date.now() })
    askedDecisionIds.add(decisionId)
    if (native) {
      // T197: the host creates the form itself (OpenCode 2.6), as launch and
      // amendment reviews do. Each option's value is its label, so typed
      // commentary never selects an act. 2.0 hosts take the question-tool path.
      try {
        const form = await nativeForm.create({ sessionID, title: `Goal ${slug}: owner decision`, metadata: { goalDecisionID: decisionId },
          fields: [{ key: "action", title: request.question, type: "string", custom: true, options: decisionChoices(request).map((c) => ({ value: c.label, label: c.label, description: c.description })) }] })
        this.nativeDecisionForms.add(form.id)
        this.decisions.bind(form)
        const pending = this.pendingFormDecisions.get(sessionID)
        if (pending?.decisionId === decisionId) pending.formID = form.id
        this.store.ledger(slug, { type: "decision-form-asked", decision: decisionId, kind, presentation: "native-form", formID: form.id })
        return true
      } catch (error) {
        this.pendingFormDecisions.delete(sessionID)
        this.store.ledger(slug, { type: "decision-form-failed", decision: decisionId, error: String(error).slice(0, 300) })
        return false
      }
    }
    const payload = { questions: [{ header: "Goal", question: request.question, options: decisionChoices(request).map((c) => ({ label: c.label, description: c.description })) }] }
    const presentation = newRunId()
    const text = [
      `◎ goal-decision (kind=${kind}, slug=${slug}) — the goal engine needs the OWNER's decision now.`,
      `Decision: ${renderMessage(message)}`,
      "Ask the owner NOW with the question tool using the EXACT JSON below. Keep the question's nonce, target, labels and descriptions unchanged.",
      `GOAL_DECISION_JSON:${JSON.stringify(payload)}`,
      `GOAL_DECISION_ASK:${presentation}`,
      `Answer with the question tool call only — no other work this turn. The owner's pick dispatches the engine act directly.`,
    ].join("\n")
    this.store.ledger(slug, { type: "decision-form-asked", decision: decisionId, kind, presentation })
    void this.ctx.session
      .prompt({ sessionID, text, resume: true } as any)
      .catch((error) => this.store.ledger(slug, { type: "decision-form-failed", decision: decisionId, error: String(error).slice(0, 300) }))
    return true
  }

  /** T197: withdraw the form of a decision that is settled or superseded
   *  elsewhere, so it never holds the session: the native form this host
   *  created, or with `any` whatever form is bound to it (a question-tool
   *  form a superseding decision replaces). */
  private withdrawDecisionForm(request: Pick<DecisionRequest, "sessionID" | "formID" | "id">, options: { any?: boolean } = {}) {
    if (!request.formID || (!options.any && !this.nativeDecisionForms.has(request.formID))) return
    const formID = request.formID
    this.nativeDecisionForms.delete(formID)
    this.factsOf(request.sessionID).forms.delete(formID)
    if (this.pendingFormDecisions.get(request.sessionID)?.decisionId === request.id) this.pendingFormDecisions.delete(request.sessionID)
    void (this.ctx.session as any).form?.cancel?.({ sessionID: request.sessionID, formID })?.catch?.(() => {})
  }

  private async transcript(sessionID: string, text: string) {
    await this.ctx.session.synthetic({ sessionID, text, resume: false } as any).catch(() => {})
  }

  private publishLaunch(request: LaunchRequest) {
    void this.rpc?.events.emit("updated", { sessionID: request.sessionID, launch: launchView(request) }).catch(() => {})
  }

  /** T293: every record (receipt, ledger, and the admission's launch-resolved
   *  when given) is persisted before the outcome is announced. */
  private async launchDisposition(request: LaunchRequest, status: LaunchRequest["status"], result: string, type: string, resolved?: Record<string, unknown>) {
    const settled = this.launches.update(request.id, { status, result })
    this.store.ledger(request.slug, { type, decisionId: request.id, sessionID: request.sessionID, lock: request.lock, fresh: request.fresh, status, result })
    if (resolved) this.store.ledger(request.slug, { type: "launch-resolved", decisionId: request.id, ...resolved })
    this.publishLaunch(settled)
    this.noticeM(request.sessionID, M.launchOutcome(request.slug, status, result))
    await this.transcript(request.sessionID, `◎ Launch ${request.slug} (${status}; decision ${request.id}): ${result}`)
  }

  private launchActivity(decisionId: string | undefined, activity: LaunchActivity) {
    if (!decisionId || !this.launches.get(decisionId)) return
    const request = this.launches.activity(decisionId, activity)
    this.store.ledger(request.slug, { type: "launch-activity", decisionId, sessionID: request.sessionID, lock: request.lock, fresh: request.fresh, ...activity })
    this.publishLaunch(request)
    this.noticeM(request.sessionID, M.launchActivity(request.slug, activity.detail))
  }

  /** Preparation is not execution or consent. The complete target/hash/mode
   * is persisted before asking so a lost model/tool result cannot lose the
   * owner's choice, and the model never needs to call start afterwards. */
  private async prepareLaunch(sessionID: string, slug: string, fresh: boolean) {
    const loaded = this.load(slug)
    if ("error" in loaded) throw new Error(loaded.error)
    const here = this.runs.get(sessionID)
    if (!fresh && here && !isTerminal(here.status)) throw new Error(`This session owns ${here.slug}; choose a fresh session rather than replacing a live goal.`)
    if ([...this.runs.values()].some((s) => s.slug === slug && !isTerminal(s.status))) throw new Error(`Goal ${slug} is already live; manage it instead of launching again.`)
    if (this.launches.all().some((p) => p.status === "executing" && (p.slug === slug || p.sessionID === sessionID))) throw new Error("A launch admission is already starting; inspect its receipt before preparing another review.")
    const { contract, lock } = loaded
    // T167: goal_inventory + intent/outcome comparison runs BEFORE a new goal
    // is staged. A duplicate is refused here, naming the existing target.
    const assessment = kickoffTriage(this.list(), slug, contract)
    this.store.ledger(slug, { type: "kickoff-triage", surface: "prepare_launch", decision: assessment.decision, mode: decideInterviewMode({ triage: assessment }).mode, sessionID, ...(assessment.targets.length ? { targets: assessment.targets } : {}) })
    if (assessment.decision !== "new") throw new Error(triageRefusal(assessment))
    const question = [
      `Review and launch: ${contract.title}`,
      `Goal: ${slug}. Contract SHA256: ${lock}.`,
      `Outcome: ${contract.outcome}`,
      `Mode: ${fresh ? "new root session; the original session and history are NOT cleared" : "this session"}.`,
      "Criteria:", ...contract.criteria.map((c) => `- ${c.id}: ${c.statement}`),
      `Non-goals: ${contract.non_goals.join("; ")}`,
      "Revise or save instead if anything should change. Only choosing the offered launch option starts this exact contract.",
    ].join("\n")
    const now = Date.now()
    const request = this.launches.create({ sessionID, slug, lock, fresh, title: contract.title, question, createdAt: now, expiresAt: now + this.options.launchApprovalMs, issuerPID: process.pid })
    this.store.ledger(slug, { type: "launch-proposed", decisionId: request.id, sessionID, lock, fresh, expiresAt: request.expiresAt })
    this.publishLaunch(request)
    let transport: "native-form" | "question-tool"
    try { transport = await this.presentLaunch(request) }
    catch (error) {
      await this.launchDisposition(request, "failed", `Launch review could not be presented; nothing started. ${String(error)}`, "launch-presentation-failed")
      throw error
    }
    return { decisionId: request.id, slug, lock, fresh, status: "pending", transport, triage: assessment, message: "Launch review offered natively. The host, not a later model call, executes the owner's choice." }
  }

  private nativeFormApi() {
    return this.options.nativeForms ? (this.ctx.session as any).form : undefined
  }

  private async presentLaunch(request: LaunchRequest): Promise<"native-form" | "question-tool"> {
    const sessionID = request.sessionID, slug = request.slug
    const nativeForm = this.nativeFormApi()
    if (typeof nativeForm?.create === "function") {
      const form = await nativeForm.create({
        sessionID, title: `Launch ${slug}?`, metadata: { goalDecisionID: request.id },
        // T198: each option's value is its label, as on the question-tool path, so a typed
        // custom answer such as "launch" can never equal a consent value.
        fields: [{ key: "action", title: request.question, type: "string", custom: true, options: launchChoices.map((c) => ({ value: c.label, label: c.label, description: c.description })) }],
      })
      this.nativeReviewForms.add(form.id)
      // form.created ledgers the binding (launch-form-bound) whichever of the
      // two binds first; binding here keeps the review usable without waiting.
      this.launches.bind(form)
      return "native-form"
    } else {
      const payload = { questions: [{ header: "Goal", question: request.question, options: launchChoices.map((c) => ({ label: c.label, description: c.description })) }] }
      await this.ctx.session.prompt({
        sessionID,
        text: `Ask the owner with the question tool using the exact JSON below. The host executes the choice; do not call goal_start afterwards.\nGOAL_FORM_JSON:${JSON.stringify(payload)}`,
        metadata: { goal: { kind: "launch-review", decisionId: request.id } },
        resume: true,
      } as any)
      return "question-tool"
    }
  }

  private async recoverLaunchReviews() {
    const api = (this.ctx.session as any).form
    for (const p of this.launches.all()) {
      if (p.status === "executing" && (p.issuerPID === process.pid || !processAlive(p.issuerPID))) {
        const state = this.store.readRun(p.slug)
        const start = this.store.recent(p.slug, 1000).find((e) => e.type === "start" && e.decisionId === p.id && e.lock === p.lock && e.runId === state?.runId)
        const clean = p.fresh ? this.store.recent(p.slug, 1000).find((e) => e.type === "clean-start" && e.decisionId === p.id && e.from === p.sessionID && e.to === state?.sessionID) : undefined
        const succeeded = !!state && !!start && (p.fresh ? !!clean || state.handoff?.fromSessionID === p.sessionID && state.handoff?.toSessionID === state.sessionID : state.sessionID === p.sessionID)
        await this.launchDisposition(p, succeeded ? "succeeded" : "failed", succeeded ? `Recovered already-started run ${state!.runId}; approval was not replayed.` : "Launch was interrupted with no matching run receipt. Inspect state, then prepare a new review; approval was not replayed.", "launch-recovery-disposition")
        this.store.ledger(p.slug, { type: "launch-recovery", decisionId: p.id, ok: succeeded, ...(succeeded ? { runId: state!.runId } : {}) })
        continue
      }
      if (!["pending", "interrupted"].includes(p.status) || p.issuerPID !== process.pid && processAlive(p.issuerPID)) continue
      if (p.expiresAt < Date.now()) {
        await this.launchDisposition(p, "expired", "Launch review expired. Prepare a fresh review; nothing started.", "launch-expired")
        continue
      }
      const loaded = this.load(p.slug)
      if ("error" in loaded || loaded.lock !== p.lock) {
        await this.launchDisposition(p, "failed", "The draft changed or is invalid after reload; nothing launched. Prepare a new review of the current contract.", "launch-changed")
        continue
      }
      if (p.formID && typeof api?.get === "function") {
        try {
          const form = await api.get({ sessionID: p.sessionID, formID: p.formID })
          if (form.state?.status === "answered") { await this.resolveLaunch(p, form.state.answer); continue }
          if (form.state?.status === "pending") { this.factsOf(p.sessionID).forms.add(p.formID); continue }
          if (form.state?.status === "cancelled") this.launches.interruptForm(p.id)
        } catch {
          // Core form IDs may disappear on location reload. The consent
          // request's nonce/hash/mode persist; re-present the actual form.
        }
      }
      const next = this.launches.reopenForm(p.id)
      if (next) {
        this.store.ledger(p.slug, { type: "launch-review-restored", decisionId: p.id, previousFormID: p.formID, lock: p.lock, fresh: p.fresh })
        try { await this.presentLaunch(next) }
        catch (error) { await this.launchDisposition(next, "failed", `Launch review could not be restored; nothing started. ${String(error)}`, "launch-presentation-failed") }
      }
    }
  }

  private async recoverOwnerReviews() {
    await this.recoverLaunchReviews()
    await this.amendmentFlow.recoverAmendmentReviews()
    await this.recoverDecisions()
  }

  private async reviewLaunch(sessionID: string, request: LaunchRequest) {
    if (request.sessionID !== sessionID) throw new Error("That launch review belongs to another authoring session; nothing was reused.")
    if (request.issuerPID !== process.pid && processAlive(request.issuerPID)) throw new Error("Another live server owns this launch review; inspect it there.")
    if (!["pending", "interrupted", "expired"].includes(request.status)) throw new Error(`Launch review is ${request.status}; inspect its disposition, then prepare a new review rather than replaying approval.`)
    const loaded = this.load(request.slug)
    if ("error" in loaded) throw new Error(loaded.error)
    if (loaded.lock !== request.lock) throw new Error("The reviewed draft changed; old choices cannot be reused. Prepare a new launch review of the current contract.")
    if (request.status === "expired" || request.expiresAt < Date.now()) {
      if (request.status !== "expired") await this.launchDisposition(request, "expired", "Launch review expired. Prepare a fresh review; nothing started.", "launch-expired")
      const next = await this.prepareLaunch(sessionID, request.slug, request.fresh)
      this.store.ledger(request.slug, { type: "launch-review-replaced", decisionId: request.id, replacementDecisionId: next.decisionId, sessionID, lock: request.lock, fresh: request.fresh })
      return `Expired launch review replaced by new native review ${next.decisionId}. A NEW real owner selection is required; the old approval was not replayed and nothing started.`
    }
    const api = (this.ctx.session as any).form
    // Server plugins do not always expose Core's form.get capability. The
    // exact bound form's authenticated creation/cancel/reply events are
    // still tracked locally; do not enqueue a duplicate native question.
    if (request.formID && this.factsOf(sessionID).forms.has(request.formID))
      return "The exact launch review is already present in the native composer. Nothing started."
    if (request.formID && typeof api?.get === "function") {
      try {
        const form = await api.get({ sessionID, formID: request.formID })
        if (form.state?.status === "pending") return "The exact launch review is already present in the native composer. Nothing started."
      } catch { /* Core form can disappear; re-present, never consume an answer here. */ }
    }
    const next = this.launches.reopenForm(request.id)
    if (!next) throw new Error("Launch review changed while restoring it; refresh the receipt.")
    this.store.ledger(request.slug, { type: "launch-review-restored", decisionId: request.id, previousFormID: request.formID, lock: request.lock, fresh: request.fresh })
    try { await this.presentLaunch(next) }
    catch (error) {
      await this.launchDisposition(next, "failed", `Launch review could not be restored; nothing started. ${String(error)}`, "launch-presentation-failed")
      throw error
    }
    this.publishLaunch(next)
    return "The same exact launch review has been re-presented natively. No approval was inferred and nothing started."
  }

  private async launchFromOwnerChat(sessionID: string, slug: string, fresh: boolean): Promise<string | undefined> {
    const admission = await this.serial(async () => {
      const loaded = this.load(slug)
      if ("error" in loaded) throw new Error(loaded.error)
      const actor = await this.ctx.session.get({ sessionID })
      if (canonical(actor.location.directory) !== this.rootReal) throw new Error("The launch author is not in this project; nothing started.")
      if (actor.parentID) throw new Error("Goal launch requires a root authoring session; no child goal was created.")
      const reviews = this.launches.all(sessionID)
      const displayed = reviews.flatMap((p) => {
        const bound = this.store.recent(p.slug, 1000).findLast((event) => event.type === "launch-form-bound" && event.decisionId === p.id && event.lock === p.lock)
        return bound ? [{ id: p.id, slug: p.slug, lock: p.lock, fresh: p.fresh, at: Number(bound.t) }] : []
      })
      const source = ownerLaunchMessage(await this.ctx.session.context({ sessionID }), displayed, { slug, lock: loaded.lock, fresh })
      if (!source) return undefined
      const reviewed = this.launches.get(source.reviewId)!
      if (!["pending", "interrupted", "expired"].includes(reviewed.status)) throw new Error(`The displayed launch review is ${reviewed.status}; no old instruction was replayed.`)
      if (reviewed.issuerPID !== process.pid && processAlive(reviewed.issuerPID)) throw new Error("Another live server owns the displayed launch review; nothing started.")
      if ([...this.launches.all(), ...this.decisions.all(), ...this.amendmentReviews.all()].some((p) => p.ownerMessageID === source.id))
        throw new Error("That actual owner message was already consumed; no launch replayed.")
      if ([...this.runs.values()].some((state) => state.slug === slug && !isTerminal(state.status))) throw new Error("That goal is already live; no new run or approval was created.")
      const here = this.runs.get(sessionID)
      if (here && !isTerminal(here.status)) throw new Error("This session owns a live goal; manage it or choose an exact native fresh-session review. No chat launch or replacement was inferred.")
      // T198: on the 2.0 path interrupting the question tool removed the
      // displayed review's form before this ran. A native form (2.6) holds no
      // turn and stays open, so only it is set aside here; any other pending
      // form still refuses. It is cancelled once the owner message is bound.
      const reviewForm = reviewed.formID && this.nativeReviewForms.has(reviewed.formID) ? reviewed.formID : undefined
      if ([...this.factsOf(sessionID).forms].some((id) => id !== reviewForm)) throw new Error("An owner form is still pending; its dismissal is not launch consent.")
      const now = Date.now()
      // A distinct fresh owner message creates a new authorization receipt.
      // The expired timed review and its unconsumed form answer stay spent.
      const request = this.launches.create({ sessionID, slug, lock: loaded.lock, fresh, title: loaded.contract.title,
        question: reviewed.question, createdAt: now, expiresAt: now + this.options.launchApprovalMs, issuerPID: process.pid })
      const bound = this.launches.bindOwnerMessage(request.id, source.id)
      if (!bound) {
        this.launches.update(request.id, { status: "failed", result: "Owner launch instruction could not be reserved; nothing started." })
        throw new Error("Owner launch instruction could not be reserved; nothing started.")
      }
      this.store.ledger(slug, { type: "owner-message-consumed", ownerMessageID: source.id, decisionId: bound.id,
        reviewedDecisionId: reviewed.id, actorSessionID: sessionID, lock: bound.lock, fresh, action: "launch" })
      // The displayed review is spent by this chat launch: close its native
      // form so a later answer cannot reach it (form.cancelled interrupts it).
      if (reviewForm) {
        await (this.ctx.session as any).form?.cancel?.({ sessionID, formID: reviewForm }).catch(() => {})
        this.nativeReviewForms.delete(reviewForm)
      }
      return bound
    })
    if (!admission) return undefined
    await this.resolveLaunch(admission, {}, true)
    return this.launches.get(admission.id)?.result ?? "Inspect the launch receipt; no success was inferred."
  }

  private async resolveLaunch(request: LaunchRequest, answer: Record<string, unknown>, ownerChat = false) {
    request = this.launches.get(request.id) ?? request
    if (request.status !== "pending") return // replay, including during execution
    if (request.issuerPID !== process.pid && processAlive(request.issuerPID)) return // another live session server owns it
    const value = request.fieldKey ? answer[request.fieldKey] : undefined
    const selected = ownerChat && request.ownerMessageID ? launchChoices[0] : selectedReviewChoice(request, launchChoices, answer)
    if (request.expiresAt < Date.now()) {
      await this.launchDisposition(request, "expired", "Launch review expired. Prepare a fresh review; nothing started.", "launch-expired")
      return
    }
    if (!selected || selected.value === "revise") {
      const comment = typeof value === "string" ? value : "Owner requested revision."
      this.launches.update(request.id, { status: "commented", comment })
      await this.launchDisposition(request, "commented", `Draft revision requested; nothing launched. Commentary: ${comment}`, "launch-revision-requested")
      await this.ctx.session.prompt({ sessionID: request.sessionID, text: `Revise the draft goal ${request.slug} with the write-goal interview. Owner commentary: ${JSON.stringify(comment)}. Nothing launched; show the revised contract before another launch review.`, skills: [{ id: "write-goal" }] } as any)
      return
    }
    if (selected.value === "save") {
      await this.launchDisposition(request, "rejected", "Draft saved; nothing launched.", "launch-declined")
      return
    }
    const loaded = this.load(request.slug)
    if ("error" in loaded || loaded.lock !== request.lock) {
      await this.launchDisposition(request, "failed", "The draft changed since review; nothing launched. Prepare a new review of the current contract.", "launch-changed")
      return
    }
    try {
      const reserved = this.launches.reserve(request.id)
      if (!reserved) {
        const current = this.launches.get(request.id)!
        if (current.status === "expired") {
          await this.launchDisposition(current, "expired", "Launch review expired at reservation. Prepare a fresh review; nothing started.", "launch-expired")
        } else if (current.status === "pending") {
          await this.launchDisposition(current, "failed", "Launch reservation refused: another admission owns this draft/session. No second launch started; inspect the active launch receipt.", "launch-reservation-refused")
        } else {
          const result = `Launch reservation refused: review is ${current.status}. Approval was not replayed.`
          this.store.ledger(request.slug, { type: "launch-reservation-refused", decisionId: request.id, status: current.status, result })
          this.noticeM(request.sessionID, M.launchOutcome(request.slug, current.status, result))
          await this.transcript(request.sessionID, `◎ ${result}`)
        }
        return
      }
      this.store.ledger(request.slug, { type: "launch-reserved", decisionId: request.id, sessionID: request.sessionID, lock: request.lock, fresh: request.fresh })
      this.launchActivity(request.id, { phase: "starting", since: Date.now(), detail: "Owner-approved admission starting; no new run exists yet.", completed: 0, total: 0 })
      await this.transcript(request.sessionID, `◎ Launch ${request.slug}: owner-approved admission starting (decision ${request.id}). Rehearsing checks before creating a new run; this is not running yet.`)
      const binding = { expectedLock: request.lock, decisionId: request.id }
      const result = request.fresh ? await this.startClean(request.sessionID, request.slug, binding) : await this.startGoal(request.sessionID, request.slug, "tool", binding)
      const ok = result.startsWith('Goal "') || result.startsWith("Started clean")
      await this.launchDisposition(request, ok ? "succeeded" : "failed", result, ok ? "launch-succeeded" : "launch-failed", { sessionID: request.sessionID, lock: request.lock, fresh: request.fresh, ok, result })
    } catch (error) {
      const result = String(error)
      await this.launchDisposition(request, "failed", result, "launch-failed", { ok: false, result })
    }
  }

  /** The question tool call re-asks an engine review this session holds (decision, launch or amendment): one question, its exact choices. */
  private ownsQuestion(sessionID: string, input: any): boolean {
    const q = input?.questions
    if (!Array.isArray(q) || q.length !== 1 || !Array.isArray(q[0]?.options)) return false
    const asks = (question: string, choices: ReadonlyArray<{ label: string }>) => question === q[0].question && q[0].options.length === choices.length && choices.every((c) => q[0].options.some((o: any) => o.label === c.label))
    return this.decisions.all(sessionID).some((p) => p.status === "pending" && !reviewExpired(p) && asks(p.question, p.message.choices))
      || this.launches.all(sessionID).some((p) => p.status === "pending" && p.expiresAt >= Date.now() && asks(p.question, launchChoices))
      || this.amendmentReviews.all(sessionID).some((p) => p.status === "pending" && !reviewExpired(p) && asks(p.question, this.amendmentReviews.choicesFor(p)))
  }

  private async resolveDecisionForm(request: DecisionRequest, answer: Record<string, unknown>) {
    if (request.status === "withdrawn") {
      // T313: an answer to a withdrawn decision's old form is refused, never executed.
      const message = `Decision ${request.id} was withdrawn by session ${request.withdrawnBy} before it was answered; nothing executed.`
      this.store.ledger(request.slug, { type: "decision-form-operation-failed", decision: request.id, ok: false, message })
      this.noticeM(request.sessionID, M.ownerOperationFailed(message))
      void this.rpc?.events.emit("decision.failed", { sessionID: request.sessionID, decisionId: request.id, message }).catch(() => {})
      return
    }
    if (!["pending", "expired"].includes(request.status) || request.issuerPID !== process.pid && processAlive(request.issuerPID)) return
    if (request.status === "expired" || reviewExpired(request)) {
      const message = "Decision review expired; nothing executed. Request the exact review again."
      this.decisions.close(request.id, { status: "expired", result: message }, "expired", message)
      this.store.ledger(request.slug, { type: "decision-form-operation-failed", decision: request.id, ok: false, message })
      this.noticeM(request.sessionID, M.ownerOperationFailed(message))
      void this.rpc?.events.emit("decision.failed", { sessionID: request.sessionID, decisionId: request.id, message }).catch(() => {})
      return
    }
    const selected = selectedReviewChoice(request, decisionChoices(request), answer)
    const chosen = selected ? request.message.choices[Number(selected.value)] : undefined
    this.store.ledger(request.slug, { type: "decision-form-answered", decision: request.id, kind: request.kind, picked: chosen?.label ?? "(commentary)", ...(chosen?.act ? { act: chosen.act } : {}) })
    if (chosen?.act) {
      void this.ownerAct(request.sessionID, chosen.act as any, chosen.arg, "form", request.id, "form").then((result) => {
        if (!result.ok) {
          this.store.ledger(request.slug, { type: "decision-form-operation-failed", decision: request.id, action: chosen.act, ok: false, message: result.message })
          this.noticeM(request.sessionID, M.ownerOperationFailed(result.message))
          void this.rpc?.events.emit("decision.failed", { sessionID: request.sessionID, decisionId: request.id, message: result.message }).catch(() => {})
        }
      }).catch((error) => this.noticeM(request.sessionID, M.ownerOperationFailed(String(error))))
    } else {
      const value = request.fieldKey ? answer[request.fieldKey] : undefined
      if ((request.kind === "owner-operation" || STATUS_FREE_KINDS.has(request.kind)) && chosen?.label === "Cancel operation") {
        this.decisions.close(request.id, { status: "rejected", result: "Owner cancelled; no operation executed." }, "form-guidance")
        this.store.ledger(request.slug, { type: "decision-declined", decision: request.id, actionExecuted: false })
        this.republishOpenDecision(request.sessionID)
        return
      }
      this.decisions.interruptForm(request.id)
      this.decisions.update(request.id, { comment: typeof value === "string" ? value : "Invalid answer; no operation authorized.", result: "Guidance/commentary only; the owner decision is still open." })
      this.pendingFormDecisions.delete(request.sessionID)
      // Do not claim resolution or close the other surface. The same
      // unresolved decision remains recoverable and will be re-presented.
    }
  }

  /**
   * v0.8.0 C3: a stale decision is silenced, never re-presented. "Stale" is
   * answered/expired/superseded or bound to a generation that moved; a merely
   * dismissed review (interrupted) is still unanswered and is restored.
   */
  private silenceDecision(request: DecisionRequest, stale: { code: string; reason: string }) {
    if (stale.code === "answered") return
    const status = stale.code === "expired" ? "expired" : stale.code === "superseded" || stale.code === "moot" ? "cancelled" : "failed"
    this.decisions.close(request.id, { status: status as any, result: stale.reason }, stale.code === "moot" ? "moot" : stale.code === "expired" ? "expired" : "superseded",
      `Owner decision ${request.id} (${request.title}, goal ${request.slug}) was closed: ${stale.reason}. Nothing executed.`)
    this.store.ledger(request.slug, { type: "decision-silenced", decision: request.id, kind: request.kind, code: stale.code, reason: stale.reason, actionExecuted: false })
  }

  /** T317: every settled decision, by any path (DecisionStore.close, create's
   *  supersede, withdraw, reserve's expiry), is announced here and only here; the
   *  session's pending maps let it go, so no surface keeps holding it. */
  private announceSettled(request: DecisionRequest, close: { via: string; message?: string }) {
    if (this.pendingDecisions.get(request.sessionID)?.id === request.id) this.pendingDecisions.delete(request.sessionID)
    if (this.pendingFormDecisions.get(request.sessionID)?.decisionId === request.id) this.pendingFormDecisions.delete(request.sessionID)
    void this.rpc?.events.emit("decision.resolved", { sessionID: request.sessionID, kind: request.kind, decisionId: request.id, via: close.via, ...(close.message ? { message: close.message } : {}) }).catch(() => {})
  }

  /** T317: a run that reached a terminal state leaves the open decisions raised
   *  about it live moot (an owner abort left open when the run completes cannot
   *  execute): each is closed, and announced, as moot. */
  private closeMootDecisions(state: RunState) {
    for (const p of this.decisions.all()) {
      if (p.slug !== state.slug || p.target.runId !== state.runId || p.kind === "complete" || !["pending", "interrupted"].includes(p.status)) continue
      const stale = staleDecision(p, p.target, this.decisionTarget(p.slug))
      if (stale.stale) this.closeStale(p, stale)
    }
  }

  private async recoverDecisions() {
    const api = (this.ctx.session as any).form
    for (const p of this.decisions.all()) {
      if (p.issuerPID !== process.pid && processAlive(p.issuerPID)) continue
      if (p.status === "executing") {
        // Lifecycle actions are not blindly replayable after a crash.
        this.decisions.close(p.id, { status: "failed", result: "Operation interrupted with an uncertain outcome. Inspect target state before a new owner operation." }, "failed")
        this.store.ledger(p.slug, { type: "decision-operation-interrupted", decision: p.id, ok: false })
        continue
      }
      if (!["pending", "interrupted"].includes(p.status)) continue
      const current = this.decisionTarget(p.slug)
      const stale = staleDecision(p, p.target, current)
      if (stale.stale) { this.silenceDecision(p, stale); continue }
      this.publishDecision(p)
      if (p.formID && typeof api?.get === "function") {
        try {
          const form = await api.get({ sessionID: p.sessionID, formID: p.formID })
          if (form.state?.status === "answered") { await this.resolveDecisionForm(p, form.state.answer); continue }
          if (form.state?.status === "pending") { this.factsOf(p.sessionID).forms.add(p.formID); continue }
        } catch { /* Core question forms can disappear on reload. */ }
      }
      const next = this.decisions.reopenForm(p.id)
      if (next) await this.askDecisionForm(next.sessionID, next.slug, next.kind, next.id, next.message)
    }
  }

  /**
   * T313: the session that raised a pending owner-operation decision (a
   * confirmation its own goal_manage call asked for), or a lead above it, withdraws it
   * before the owner answers. Engine-raised decisions (a review, a protected
   * change, completion) are the owner's and are not withdrawn here. Withdrawn
   * is final: the form closes, the decision is never re-presented, and its old
   * form, nonce or dialog is refused as withdrawn. Nothing executes.
   */
  private async withdrawDecision(sessionID: string, decisionId: string): Promise<string> {
    return this.serial(async () => {
      const request = this.decisions.get(decisionId)
      if (!request) throw new Error(`Unknown decision ${decisionId}; nothing was withdrawn.`)
      if (request.kind !== "owner-operation")
        throw new Error(`Decision ${decisionId} is a ${request.kind} decision the engine raised; only the owner answers it. Nothing was withdrawn.`)
      if (this.isOwnerRaised(request))
        throw new Error(`Decision ${decisionId} is a confirmation the owner started (a /goal command or the TUI manager); only the owner answers it. Nothing was withdrawn.`)
      if (!["pending", "interrupted"].includes(request.status))
        throw new Error(`Decision ${decisionId} is already ${request.status}; nothing was withdrawn. ${request.result ?? ""}`.trim())
      const as = await this.withdrawerOf(request, sessionID)
      if (!as) throw new Error(`Only the session that raised decision ${decisionId} (${request.sessionID}), or a lead above it, can withdraw it; this session is neither. Nothing was withdrawn.`)
      const by = as === "raiser" ? `session ${sessionID}` : `session ${sessionID}, a lead above raising session ${request.sessionID}`
      const message = `Owner decision ${request.id} (${request.title}, goal ${request.slug}) was withdrawn by ${by} before it was answered; nothing executed and it will not be asked again.`
      this.decisions.expectClose(decisionId, "withdrawn", message)
      const withdrawn = this.decisions.withdraw(decisionId, sessionID, `Withdrawn by ${by} before the owner answered; nothing executed.`)
      if (!withdrawn) this.decisions.forgetClose(decisionId)
      if (!withdrawn) throw new Error(`Decision ${decisionId} was answered or settled meanwhile; nothing was withdrawn.`)
      // Closing an open form ends the question turn waiting on it; the pause it causes names this withdrawal (onInterrupted).
      if (withdrawn.formID) this.factsOf(withdrawn.sessionID).withdrawn = { decision: withdrawn.id, by: sessionID, at: Date.now() }
      this.withdrawDecisionForm(withdrawn, { any: true })
      if (this.pendingDecisions.get(withdrawn.sessionID)?.id === withdrawn.id) this.pendingDecisions.delete(withdrawn.sessionID)
      if (this.pendingFormDecisions.get(withdrawn.sessionID)?.decisionId === withdrawn.id) this.pendingFormDecisions.delete(withdrawn.sessionID)
      this.store.ledger(withdrawn.slug, { type: "decision-withdrawn", decision: withdrawn.id, kind: withdrawn.kind, raisedBy: withdrawn.sessionID, withdrawnBy: sessionID, as, actionExecuted: false })
      await this.transcript(withdrawn.sessionID, `◎ ${message}`)
      this.republishOpenDecision(withdrawn.sessionID)
      return message
    })
  }

  /** T316: ownerRaised, with the origin read from the decision's ledger line. */
  private isOwnerRaised(request: DecisionRequest): boolean {
    return ownerRaised(request, this.store.all(request.slug).find((e) => e.type === "decision" && e.decisionId === request.id)?.origin)
  }

  /** T317: a decision whose choices stay valid while the run's status moves: a
   *  status-free kind, or a confirmation the owner started. */
  private survivesStatusMove(request: DecisionRequest): boolean {
    return STATUS_FREE_KINDS.has(request.kind) || request.kind === "owner-operation" && this.isOwnerRaised(request)
  }

  /** T316: a pending confirmation the owner raised in this session. A new
   *  decision would cancel it (T197 supersede), so a session's own request is
   *  refused while it stands. */
  private ownerHeldDecision(sessionID: string): DecisionRequest | undefined {
    return this.decisions.all(sessionID).find((p) => {
      if (!["pending", "interrupted"].includes(p.status) || reviewExpired(p) || p.kind !== "owner-operation" || !this.isOwnerRaised(p)) return false
      // T317: one made stale meanwhile (a lead aborted or archived the run directly) is closed as moot and holds nothing.
      const stale = staleDecision(p, p.target, this.decisionTarget(p.slug))
      if (stale.stale) this.closeStale(p, stale)
      return !stale.stale
    })
  }

  /** T317: silence a stale open decision and close every surface showing it. */
  private closeStale(request: DecisionRequest, stale: { code: string; reason: string }) {
    this.silenceDecision(request, stale)
    this.withdrawDecisionForm(request, { any: true })
    if (this.pendingDecisions.get(request.sessionID)?.id === request.id) this.pendingDecisions.delete(request.sessionID)
    if (this.pendingFormDecisions.get(request.sessionID)?.decisionId === request.id) this.pendingFormDecisions.delete(request.sessionID)
  }

  /** T317: once a session's request closes, the decision it stood beside (pending, or
   *  dismissed) is the session's open card again; a question that never opened is asked. */
  private republishOpenDecision(sessionID: string) {
    const request = this.decisions.all(sessionID).filter((p) => ["pending", "interrupted"].includes(p.status) && !reviewExpired(p))
      .sort((a, b) => b.createdAt - a.createdAt)[0]
    if (!request) return
    const stale = staleDecision(request, request.target, this.decisionTarget(request.slug))
    if (stale.stale) return this.closeStale(request, stale)
    this.publishDecision(request)
    if (request.status === "pending" && !request.formID) {
      // Its question never opened: it is asked now, or when the session next goes idle (reaskDecisionForm).
      askedDecisionIds.delete(request.id)
      void this.askDecisionForm(sessionID, request.slug, request.kind, request.id, request.message)
    }
  }

  /** T317: a granted decision that moved the run on closes the decisions it stood
   *  beside that it left unanswerable (their run status moved; status-free kinds and
   *  owner-started confirmations stay), as superseded; the rest is published again. */
  private settleBeside(sessionID: string, granted: string) {
    for (const p of this.decisions.all(sessionID)) {
      if (p.id === granted || !["pending", "interrupted"].includes(p.status) || this.survivesStatusMove(p)) continue
      const current = this.decisionTarget(p.slug)
      const stale = staleDecision(p, p.target, current)
      if (stale.stale) this.closeStale(p, stale)
      else if (current.status !== p.target.status)
        this.closeStale(p, { code: "superseded", reason: `decision ${granted} moved the run from ${p.target.status} to ${current.status}` })
    }
    this.republishOpenDecision(sessionID)
  }

  /** T297: a pending confirmation the owner started on this run, in any session.
   *  The internal decider never retires past it: a decided abort would end the run
   *  under a card the owner still holds. It holds across status moves (T320, T317).
   *  Engine-raised decisions are not considered by this check. T321: one made stale
   *  meanwhile (the run ended under it) is closed as moot and holds nothing, as in
   *  ownerHeldDecision. */
  private heldDecisionForRun(selected: Pick<GoalSummary, "key">, state: RunState): DecisionRequest | undefined {
    return this.decisions.all().find((p) => {
      if (!["pending", "interrupted"].includes(p.status) || reviewExpired(p) || p.kind !== "owner-operation" || !this.isOwnerRaised(p)
        || p.extra.targetKey !== selected.key || p.target.lock !== state.lock || p.target.runId !== state.runId || p.target.sessionID !== state.sessionID) return false
      const stale = staleDecision(p, p.target, this.decisionTarget(p.slug))
      if (stale.stale) this.closeStale(p, stale)
      return !stale.stale
    })
  }

  /** T313: "raiser" for the session that raised it; "lead" for a session above
   *  the raiser: its host parent chain, or the parent or a lead above the goal
   *  the raiser works. Undefined for anyone else. */
  private async withdrawerOf(request: DecisionRequest, sessionID: string): Promise<"raiser" | "lead" | undefined> {
    if (sessionID === request.sessionID) return "raiser"
    for (let id = request.sessionID, hops = 0; hops < 16; hops++) {
      let info: any
      try { info = await this.ctx.session.get({ sessionID: id } as any) } catch { break }
      const parent = (info?.data ?? info)?.parentID
      if (!parent || parent === request.sessionID) break
      if (parent === sessionID) return "lead"
      id = parent
    }
    const run = this.knownRuns().find((r) => r.slug === request.target.slug && r.runId === request.target.runId)
    if (!run) return undefined
    const raiser = await this.standingIn(run, request.sessionID)
    const actor = await this.standingIn(run, sessionID)
    return (raiser === "worker" || raiser === "descendant") && (actor === "parent" || actor === "ancestor") ? "lead" : undefined
  }

  private async reviewDecision(sessionID: string, decisionId?: string) {
    const amendment = decisionId ? this.amendmentReviews.get(decisionId) : this.amendmentReviews.all(sessionID).filter((p) => ["pending", "interrupted", "expired"].includes(p.status)).sort((a, b) => b.createdAt - a.createdAt)[0]
    const launch = decisionId ? this.launches.get(decisionId) : this.launches.all(sessionID).filter((p) => ["pending", "interrupted", "expired"].includes(p.status)).sort((a, b) => b.createdAt - a.createdAt)[0]
    const decision = decisionId ? this.decisions.get(decisionId) : this.decisions.all(sessionID).filter((p) => ["pending", "interrupted", "expired"].includes(p.status)).sort((a, b) => b.createdAt - a.createdAt)[0]
    if (amendment && (decisionId || amendment.createdAt >= Math.max(launch?.createdAt ?? 0, decision?.createdAt ?? 0))) return this.amendmentFlow.reviewAmendment(sessionID, amendment)
    if (launch && (decisionId || !decision || launch.createdAt >= decision.createdAt)) return this.reviewLaunch(sessionID, launch)
    const request = decisionId ? this.decisions.get(decisionId) : this.decisions.all(sessionID).filter((p) => ["pending", "interrupted", "expired"].includes(p.status)).sort((a, b) => b.createdAt - a.createdAt)[0]
    if (!request || request.sessionID !== sessionID) throw new Error("No pending engine decision in this session; inspect the selected goal's status.")
    // A settled operation can legitimately change target status; report its
    // receipt before comparing the still-unanswered review's mutable target.
    if (!["pending", "interrupted", "expired"].includes(request.status))
      throw new Error(`Decision review is ${request.status}; old choices cannot be replayed. ${request.result ?? "Inspect the recorded outcome; no operation executed."}`)
    const current = this.decisionTarget(request.slug)
    // v0.8.0 C3: expired / superseded / already-answered decisions are never
    // re-presented. The caller can request a fresh review only through the
    // operation that creates a new decision, never by replaying this one.
    const stale = staleDecision(request, request.target, current)
    if (stale.stale) {
      this.silenceDecision(request, stale)
      throw new Error(`${stale.reason}. No decision was re-presented; inspect the current goal status or request a fresh review.`)
    }
    if (current.lock !== request.target.lock || current.runId !== request.target.runId || current.sessionID !== request.target.sessionID || (!this.survivesStatusMove(request) && current.status !== request.target.status)) throw new Error("The reviewed target changed; old choices cannot be reused. Inspect current goal status.")
    // Legacy rejected-criterion forms offered approval without its ID. A
    // failed choice is not consent for a newly inferred argument: replace
    // only the exact stopped target with a fresh criterion-bound question.
    if (request.kind === "needs_review" && request.message.choices.some((c) => c.act === "approve" && !c.arg)) {
      const state = runOf(this.reads, request.slug, request.target.runId)
      const contract = state && this.contractOf(state)
      const ids = request.extra.criteria
      if (!state || state.status !== "needs_review" || !contract || !Array.isArray(ids) || !ids.length
        || ids.some((id) => typeof id !== "string" || !contract.criteria.some((c) => c.id === id)))
        throw new Error("The legacy review lacks validated criterion identities; no approval or new review was inferred.")
      if (request.formID) await (this.ctx.session as any).form?.cancel?.({ sessionID, formID: request.formID }).catch(() => {})
      this.pendingFormDecisions.delete(sessionID)
      // T325: re-read the exact run after the form cancel; another process may have moved it meanwhile.
      this.decide(sessionID, request.slug, "needs_review", M.needsReview(state.reason ?? "criterion review", [...new Set(ids)]), request.extra, undefined, runOf(this.reads, state.slug, state.runId) ?? state)
      this.store.ledger(request.slug, { type: "decision-review-replaced", previousDecision: request.id, reason: "legacy approval missing criterion; new explicit owner choice required" })
      return "Legacy unbound approval replaced with a new criterion-specific native review. The old answer was not replayed; nothing was approved or executed."
    }
    if (request.status === "pending" && request.formID) return "The exact review is already present in the native composer. No operation was authorized or executed."
    this.decisions.reopenForm(request.id)
    this.pendingFormDecisions.delete(sessionID)
    // An explicit review request is a NEW presentation even if this process
    // already asked once. Clear the once-per-process marker so the direct ask
    // (or the deferred re-ask at turn end, when this call is mid-turn) really
    // presents it. Without this, a dismissal could never be restored.
    askedDecisionIds.delete(request.id)
    this.publishDecision(request)
    await this.askDecisionForm(sessionID, request.slug, request.kind, request.id, request.message)
    return "The same pending decision has been re-presented natively. No choice, approval, rejection or operation was inferred."
  }

  // ───────────────────────────── amendments and divergence (src/engine/amendment-flow.ts)

  private async presentAmendment(request: AmendmentRequest) {
    const nativeForm = this.nativeFormApi()
    try {
      if (typeof nativeForm?.create === "function") {
        const form = await nativeForm.create({ sessionID: request.sessionID, title: `${request.recovery ? "Recover" : "Amend"} ${request.slug}?`, metadata: { goalDecisionID: request.id }, fields: [{ key: "action", title: request.question, type: "string", custom: true,
          // T198: offer each option under its label, as the question tool does. Bare
          // internal values ("accept") equal what an owner may type as custom
          // commentary, and a typed answer must never select consent.
          options: this.amendmentReviews.choicesFor(request).map((c) => ({ value: c.label, label: c.label, description: c.description })) }] })
        this.nativeReviewForms.add(form.id)
        this.amendmentReviews.bind(form)
        this.store.ledger(request.slug, { type: "amendment-review-presented", decisionId: request.id, formID: (form as any)?.id ?? null, sessionID: request.sessionID })
      } else {
        const payload = { questions: [{ header: "Goal", question: request.question, options: this.amendmentReviews.choicesFor(request).map((c) => ({ label: c.label, description: c.description })) }] }
        await this.ctx.session.prompt({ sessionID: request.sessionID, text: `Ask the owner with the question tool using this exact JSON. The host alone applies the selected amendment; do not edit goal.yaml or call an owner action afterwards.\nGOAL_FORM_JSON:${JSON.stringify(payload)}`, resume: true, metadata: { goal: { kind: "amendment-review", decisionId: request.id } } } as any)
        this.store.ledger(request.slug, { type: "amendment-review-dispatched", decisionId: request.id, sessionID: request.sessionID })
      }
    } catch (error) {
      this.store.ledger(request.slug, { type: "amendment-review-present-failed", decisionId: request.id, sessionID: request.sessionID, error: String(error).slice(0, 400) })
      throw error
    }
  }

  // ───────────────────────────── starting and admitting turns

  /**
   * T059: start clean. The engine creates a NEW session owned by the goal,
   * pins the run to that session (T049: the run map keys the new session) and
   * the kickoff admission prompts there — a fresh context with none of the
   * writing session's accumulated history. The invoking session is never
   * cleared (OpenCode exposes no clear-in-place API; that is a TUI command)
   * and stays untouched apart from one notice naming where to look.
   */
  private async startClean(fromSessionID: string, slug: string, options: StartOptions = {}): Promise<string> {
    // Not wrapped in serial(): startGoal below takes the queue, and the queue
    // is not reentrant — nesting would deadlock. session.create is safe
    // outside the queue; everything stateful flows through startGoal.
    let agent: string | undefined, model: Handoff["model"], fallback: string | undefined
    try {
      const info: any = await this.ctx.session.get({ sessionID: fromSessionID } as any)
      const source = info?.data ?? info
      if (typeof source.agent === "string") agent = source.agent
      if (typeof source.model?.providerID === "string" && typeof source.model?.id === "string") model = { providerID: source.model.providerID, id: source.model.id, ...(typeof source.model.variant === "string" ? { variant: source.model.variant } : {}) }
      if (!agent || !model) fallback = "Source model/agent unavailable in session metadata; the missing selection uses host defaults."
    } catch { fallback = "Source session metadata unavailable; the fresh session uses host defaults." }
    const created: any = await this.ctx.session.create({ title: `goal kickoff · ${slug}`, ...(agent ? { agent } : {}), ...(model ? { model } : {}) } as any)
    const targetID: string | undefined = created?.id ?? created?.data?.id
    if (!targetID) return `Could not open a new session for "${slug}" — nothing started. Run /goal start ${slug} in this session instead.`
    const handoff: Handoff = { fromSessionID, toSessionID: targetID, ...(agent ? { agent } : {}), ...(model ? { model } : {}), ...(fallback ? { fallback } : {}) }
    this.store.ledger(slug, { type: "clean-start-attempt", from: fromSessionID, to: targetID, ...(options.decisionId ? { decisionId: options.decisionId } : {}) })
    const message = await this.startGoal(targetID, slug, "command", { ...options, handoff })
    if (!message.startsWith("Goal \"")) return message
    const state = this.runs.get(targetID)!
    this.store.ledger(slug, { type: "clean-start", from: fromSessionID, to: targetID, runId: state.runId, ...(options.decisionId ? { decisionId: options.decisionId } : {}) })
    await this.transcript(fromSessionID, `◎ Goal ${slug} launched in a NEW root session ${targetID}. Original history remains here. Use the Goals manager or open that session to follow the run.${fallback ? ` Handoff fallback: ${fallback}` : ""}`)
    void this.rpc?.events.emit("handoff", { fromSessionID, toSessionID: targetID, slug, runId: state.runId, ...(fallback ? { fallback } : {}) }).catch(() => {})
    this.noticeM(fromSessionID, M.cleanStarted(targetID, slug))
    return `Started clean — ${message} The kickoff prompt landed in the new session "${targetID}"; this session stays untouched.`
  }

  async startGoal(sessionID: string, slug: string, source: "command" | "tool", options: StartOptions = {}): Promise<string> {
    return this.serial(() => this.startGoalLocked(sessionID, slug, source, options))
  }

  /** The start path without the queue lock — callable from inside ownerAct,
   *  which already holds it (the queue is not reentrant). */
  private async startGoalLocked(sessionID: string, slug: string, source: "command" | "tool", options: StartOptions = {}): Promise<string> {
    // T213: admission is shared with the runtime's bin (src/engine/start.ts):
    // every check is made there, in the same order, for both callers, and the
    // run's row is written before anything that announces it. Each side used to
    // check only its own view of the store. What stays here is this engine's
    // richer kickoff on the admitted run: workstreams, the handoff, the CLEO
    // linkage and the kickoff prompt.
    const ports: StartPorts = { root: this.root, runs: this.runs, store: this.store, cache: this.loaded, launches: () => this.launches.all(), witness: (state) => this.witnessLineage(state), hostRecord: (state, exec) => void writeStartRecord(this.attr, state, exec) }
    const admitted = await admitStart(ports, {
      slug,
      sessionID,
      source,
      adapter: { capabilities: this.adapter.capabilities, identity: () => this.adapter.identity({ version: this.packageVersion }) },
      expectedLock: options.expectedLock,
      acknowledgeSupersede: options.acknowledgeSupersede,
      onPredecessorSuperseded: (predecessor) => {
        clearTimeout(this.timers.get(predecessor.sessionID))
        this.runs.delete(predecessor.sessionID)
        this.registry.update(this.rootReal, predecessor.slug, { title: predecessor.title, status: "superseded", ...(predecessor.runId ? { runId: predecessor.runId } : {}), archived: true, updatedAt: Date.now() })
      },
      interrupted: () => this.disposed,
      onProgress: (progress) => this.launchActivity(options.decisionId, progress),
    })
    if (!admitted.ok) {
      // T050: superseding a live predecessor is an explicit owner decision
      if (admitted.supersedeAck)
        this.decide(sessionID, slug, "supersede-ack", M.supersedeAck(slug, admitted.supersedeAck.predecessor, admitted.supersedeAck.status), { predecessor: admitted.supersedeAck.predecessor })
      return admitted.reason
    }
    const { state, contract, exec, rehearsal } = admitted
    // T169: a declared workstream belongs to the run from the start — pending
    // until its brief is sent. No workstream means the run is unchanged.
    const plannedWorkstreams = planWorkstreams(contract)
    if (plannedWorkstreams.length)
      state.workstreams = Object.fromEntries(plannedWorkstreams.map((workstream) => [workstream.id, { id: workstream.id, task: workstream.task, worker: workstream.worker, status: "pending" as const }]))
    if (options.handoff) state.handoff = options.handoff
    // T207: the parent is the session the host saw invoke this fresh start;
    // a session that starts its own goal in place is its worker, not parent.
    if (options.handoff?.fromSessionID && options.handoff.fromSessionID !== sessionID) state.parentSessionID = options.handoff.fromSessionID
    // v0.8.0 D1: a fresh launch carries a handoff built from what the host
    // already knows, so the new session does not have to rediscover it.
    if (options.handoff) this.workstreams.writeHandoff(state, contract, options.handoff, exec, rehearsal)
    // T027 / v0.5.0: record the CLEO linkage and health (CLI-only). A project
    // with no CLEO CLI records nothing and behaves EXACTLY as before; a project
    // with the CLI gets an honest state, and nothing is ever installed here.
    const events: LedgerInput[] = []
    const health = await cleoHealth(this.root, defaultRunner)
    if (health.state !== "cli-absent") {
      const link = cleoLinkEvent(await cleoFacts(this.root, defaultRunner))
      if (link) events.push(link)
      events.push({ type: "cleo-health", state: health.state, ...(health.cli.version ? { version: health.cli.version } : {}), ...(health.projectId ? { projectId: health.projectId } : {}) })
    }
    const committed = commitStart(ports, admitted, { sessionID, source }, { ...(options.decisionId ? { startFields: { decisionId: options.decisionId } } : {}), events })
    if (!committed.ok) return committed.reason
    this.runs.set(sessionID, state)
    this.reflect(state)
    this.noticeM(sessionID, M.goalStarted(contract.title))
    if (!this.factsOf(sessionID).busy) await this.admit(state, "kickoff")
    return `Goal "${contract.title}" started (run ${state.runId}). The host drives the loop from here: work toward the outcome, record progress with goal_progress, and call goal_claim when every criterion holds.`
  }

  /** What persist does after a write it did not make: the run is accounted, indexed and shown. */
  private reflect(state: RunState): void {
    account(state)
    if (!isActive(state.status)) state.activity = undefined // T053: no stale tracer on stopped/terminal states
    this.registry.update(this.rootReal, state.slug, { title: state.title, status: state.status, ...(state.runId ? { runId: state.runId } : {}), ...(state.lock ? { lock: state.lock } : {}), ...(state.priority ? { priority: state.priority } : {}), updatedAt: Date.now() })
    this.emitUpdate(state)
  }

  /**
   * T038: owner-approved amendment. The owner edits goal.yaml out-of-band, then
   * `/goal amend` proposes (diff summary) and `/goal amend confirm` re-locks:
   * atomic generation-bound records, ledger trail, and the explicit branch
     * decision — prior evidence is retained for unchanged oracle semantics;
     * changed statements, checks or roles reset to unknown and re-verify.
   */
  private async amendGoal(state: RunState, confirmed: boolean): Promise<string> {
    const read = this.store.readContract(state.slug)
    if (!read) return `no contract on disk for ${state.slug}`
    if (!read.contract) return `goal.yaml for "${state.slug}" is invalid:\n${formatIssues(read.issues)}\nThe run keeps its current lock; fix goal.yaml and amend again.`
    const next = read.contract
    const nextLock = read.lock
    if (nextLock === state.lock) return "Nothing to amend: goal.yaml is byte-identical to the locked contract."

    const prior = this.contractOf(state)!
    const { unchanged, changed, added, removed, summary } = amendmentDiff(prior, next)

    if (!confirmed) {
      state.amendments.push({ change: summary, rationale: "proposed; awaiting /goal amend confirm", at: Date.now(), status: "proposed" })
      this.persist(state, { announce: [{ type: "amend-proposed", turn: state.turn, summary }] })
      this.decide(state.sessionID, state.slug, "amend-proposed", M.amendProposed(summary), {}, undefined, state)
      return `Proposed amendment: ${summary}\nReview the diff, then run /goal amend confirm to re-lock (generation ${state.amendments.filter((a) => a.status === "accepted").length + 1}).`
    }

    const generation = state.amendments.filter((a) => a.status === "accepted").length + 1
    const at = Date.now()
    const oldLock = state.lock
    // atomic, generation-bound record + evidence snapshot
    Object.assign(state, amendedState(state, prior, next, nextLock, "owner-confirmed via /goal amend confirm", at))
    delete state.claim
    delete state.verdict
    if (!next.priority) delete state.priority
    this.store.evidence(state.slug, state.runId, `amendment-${generation}-${at}`, { generation, oldLock, newLock: nextLock, at, by: "owner", summary, changed, added, removed, unchanged, contract: read.text })
    this.store.writeContractSnapshot(state.slug, state.runId, nextLock, read.text)
    // the in-memory contract cache must serve the amended contract from the next request on
    this.loaded.set(state.slug, { contract: next, lock: nextLock, text: read.text })
    this.persist(state, { announce: [{ type: "amended", turn: state.turn, generation, oldLock, newLock: nextLock, summary, contractProvider: contractProvider() }] })
    this.emitUpdate(state)
    this.amendmentFlow.invalidateOldDecision(state)
    this.noticeM(state.sessionID, M.amended(generation, summary))
    await this.transcript(state.sessionID, `◎ owner amended the contract (generation ${generation}): ${summary}. Changed criteria reset to unknown and re-verify on the next claim; re-read the contract before acting.`)
    return `Amended ${state.slug} (generation ${generation}): ${summary}. Changed criteria reset to unknown and re-verify on the next claim.`
  }

  /**
   * v0.8.0 C2: the accepted generation continues immediately. The run was
   * paused while its review was staged; this clears that pause, records the
   * resume, and admits the ordinary continuation — all in the acceptance act.
   * A verifying run is left alone (its verdict decides), and a terminal run is
   * never revived.
   */
  private async resumeAccepted(state: RunState, decisionId: string) {
    const live = this.runs.get(state.sessionID)
    if (!live || live.runId !== state.runId || isTerminal(live.status) || live.status === "verifying") return false
    if (!this.contractOf(live)) return false
    live.wait = undefined
    setStatus(live, "running", "owner accepted an amendment")
    this.persist(live, { announce: [
      { type: "resumed", by: "owner amendment", decisionId, lock: live.lock, turn: live.turn },
      { type: "amendment-resumed", decisionId, lock: live.lock, turn: live.turn },
    ] })
    await this.admit(live, "resume")
    return true
  }

  // ───────────────────────────── continuation (v0.8.0 C4/C5)

  private async admit(state: RunState, kind: PendingKind) {
    if (this.disposed || !isActive(state.status)) return
    const contract = this.contractOf(state)
    if (!contract) {
      setStatus(state, "paused", "contract unavailable")
      this.persist(state)
      return
    }
    if (!state.pending || state.pending.kind !== kind) {
      state.turn += 1
      state.pending = { messageID: ascendingId("msg"), turn: state.turn, at: Date.now(), kind }
    }
    if (state.status !== "running") setStatus(state, "running")
    state.activity = { kind: "turn", since: Date.now(), detail: kind }
    let note = renderTailNote(state, contract, kind as TailKind, Date.now(), this.store.roots.goalsRel)
    // The seam: the continuation this path sends is the OpenCode adapter's
    // session-prompt surface. The text is the same as before; the seam owns the
    // mechanism, so a harness without one can say so instead of inventing it.
    const continuation = this.adapter.continuation(kind as TailKind, note)
    if (continuation.kind === "session-prompt") note = continuation.reason
    else this.store.ledger(state.slug, { type: "continuation-unsupported", harness: this.adapter.name, kind })
    // v0.8.0 D1: the kickoff carries the handoff digest. It is volatile tail
    // content for turn 1 only, so the system block stays byte-stable.
    if (kind === "kickoff" && state.handoff?.file) {
      try {
        const digest = handoffDigest(readFileSync(join(this.store.locate(state.slug), state.handoff.file), "utf8"))
        note = `<goal_handoff>\n${digest}\n</goal_handoff>\n\n${note}`
      } catch { /* the handoff is optional context; never block the kickoff */ }
    }
    this.notes.set(state.sessionID, note)
    state.compacted = false
    this.persist(state, { announce: [{ type: "admit", kind, turn: state.turn, messageID: state.pending.messageID }] })
    // T169: dispatch declared workstreams once, before the turn starts.
    void this.workstreams.dispatchWorkstreams(state, contract).catch((error) =>
      this.store.ledger(state.slug, { type: "workstream-dispatch-error", error: String(error).slice(0, 300) }),
    )
    try {
      // S2 + T041: a fixed id makes a retried admission idempotent, and the
      // continuation lands as ONE synthetic notice row in the transcript
      // (research §0.6) instead of a user message; resume drives the turn.
      // Falls back to a plain prompt on hosts without synthetic resume.
      const payload = {
        sessionID: state.sessionID,
        id: state.pending.messageID,
        text: triggerText(state, contract, kind as TailKind),
        description: `goal ${kind} · ${state.slug} · turn ${state.turn}`,
        metadata: { goal: { slug: state.slug, run: state.runId, turn: state.turn, kind } },
        resume: true,
      }
      try {
        await this.ctx.session.synthetic(payload as any)
      } catch {
        await this.ctx.session.prompt(payload as any)
      }
      // An accepted prompt is not a successful model execution. Reducing
      // the failure streak here cancelled every execution failure and made
      // provider errors retry forever (observed turns 10–36 in dogfood).
    } catch (error) {
      state.counters.failures += 1
      this.persist(state, { announce: [{ type: "admit-failed", turn: state.turn, error: String(error) }] })
      if (state.counters.failures >= this.options.maxPromptFailures) {
        setStatus(state, "paused", `could not send a continuation: ${String(error).slice(0, 200)}`)
        this.noticeM(state.sessionID, M.pausedAdmissionError(state.reason ?? "admission failed"))
      } else this.schedule(state, 2000 * 2 ** state.counters.failures, kind)
      this.persist(state)
    }
  }

  private schedule(state: RunState, delayMs: number, kind: PendingKind) {
    const key = state.sessionID
    const waiting = state.wait !== undefined
    clearTimeout(this.timers.get(key))
    // T053: the tracer counts down the cooldown before the next turn
    if (isActive(state.status) && state.status !== "waiting") {
      state.activity = { kind: "cooldown", since: Date.now(), until: Date.now() + delayMs, detail: kind }
      this.persist(state)
    }
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key)
        void this.serial(async () => {
          const live = this.runs.get(key)
          if (this.disposed || !live || live.runId !== state.runId || !isActive(live.status) || live.status === "verifying" || (waiting && !live.wait)) return
          // Keep one quiet timer while execution/forms hold the session;
          // an expired deadline must not disappear without a future wake.
          const facts = this.factsOf(key)
          if (facts.busy || facts.forms.size > 0) return this.schedule(live, 1000, kind)
          // A pending claim wins over a wake/retry once execution releases
          // ownership; never admit another worker to satisfy that claim.
          if (live.claim) {
            const contract = this.contractOf(live)
            if (contract) {
              live.pending = undefined
              this.notes.delete(key)
              await this.verify(live, contract, "claim")
            }
            return
          }
          if (live.status === "waiting" && live.wait && live.wait.until > Date.now())
            return this.schedule(live, live.wait.until - Date.now(), kind)
          if (live.status === "waiting") {
            live.wait = undefined
            setStatus(live, "running")
          }
          await this.admit(live, kind)
        })
      }, delayMs),
    )
  }

  // ───────────────────────────── events (S1: filter to this location)

  private async eventLoop() {
    while (!this.disposed) {
      try {
        for await (const event of this.ctx.event.subscribe({ signal: this.controller.signal } as any) as AsyncIterable<any>) {
          if (this.disposed) return
          const dir = event?.location?.directory
          if (dir && dir !== this.root && canonical(dir) !== this.rootReal) continue
          // Never await slow work (verification) here: state changes are already
          // serialized by `serial`, and the stream must keep flowing.
          void this.onEvent(event).catch((error) => this.store.ledger("_errors", { type: "event-error", event: event?.type, error: String(error) }))
        }
      } catch (error) {
        if (this.disposed) return
        await Bun.sleep(1000)
      }
    }
  }

  private async onEvent(event: any) {
    const type: string = event.type
    const data = event.data ?? {}
    switch (type) {
      case "form.created": {
        const sid = data.form?.sessionID
        if (!sid) return
        this.factsOf(sid).forms.add(data.form.id)
        // T198: a native review form was already bound by its creator, so
        // bind() finds nothing left to bind; it is still this review's form.
        const launch = this.launches.bind(data.form) ?? this.launches.byForm(sid, data.form.id)
        if (launch) {
          this.store.ledger(launch.slug, { type: "launch-form-bound", decisionId: launch.id, formID: launch.formID, sessionID: sid, lock: launch.lock, fresh: launch.fresh })
          await this.unholdLaunchChat(launch)
          return
        }
        const amendment = this.amendmentReviews.bind(data.form) ?? this.amendmentReviews.byForm(sid, data.form.id)
        if (amendment) {
          this.store.ledger(amendment.slug, { type: "amendment-form-bound", decisionId: amendment.id, formID: amendment.formID })
          await this.unholdAmendmentChat(amendment)
          return
        }
        // T197: a native decision form was bound by its creator already.
        const decision = this.decisions.bind(data.form) ?? this.decisions.byForm(sid, data.form.id)
        if (decision) {
          const pending = this.pendingFormDecisions.get(sid)
          if (pending?.decisionId === decision.id) pending.formID = data.form.id
          this.store.ledger(decision.slug, { type: "decision-form-bound", decision: decision.id, formID: data.form.id })
          return
        }
        this.bindLegacyLaunchForm(data.form)
        // T075: this form answers the session's pending decision (the
        // question-tool prompt askDecisionForm sent) — remember the id so
        // only ITS reply dispatches the act
        const state = this.runs.get(sid)
        if (state && isActive(state.status)) {
          this.noticeM(sid, M.awaitingAnswer(String(data.form?.question ?? "a question from the worker")))
          this.emitUpdate(state)
        }
        return
      }
      case "form.replied": {
        const f = this.factsOf(data.sessionID)
        f.forms.delete(data.id)
        const answers = Object.values(data.answer ?? {}).flatMap((v) => (Array.isArray(v) ? v : [v])).map(String)
        f.lastFormAnswer = { labels: answers, at: Date.now() }
        const launch = this.launches.byForm(data.sessionID, data.id)
        if (launch) {
          await this.resolveLaunch(launch, data.answer ?? {})
          this.flushDeferred(data.sessionID)
          return // never mint a second legacy approval from this answer
        }
        const amendment = this.amendmentReviews.byForm(data.sessionID, data.id)
        if (amendment) {
          await this.amendmentFlow.resolveAmendment(amendment, data.answer ?? {})
          this.flushDeferred(data.sessionID)
          return
        }
        // T075: a reply to a DECISION form dispatches the same rpc act the
        // TUI dialog carries — answering either surface resolves both.
        const decision = this.decisions.byForm(data.sessionID, data.id)
        if (decision) {
          await this.resolveDecisionForm(decision, data.answer ?? {})
          this.flushDeferred(data.sessionID)
          return
        }
        // T069: commands that deferred behind the form run now — unless the
        // reply itself started a new turn (busy flips before the flush)
        this.flushDeferred(data.sessionID)
        // The recommended suffix remains supported, but commentary or a
        // label in a different field/form cannot mint approval. Seal the
        // legacy candidate at form creation, never at the later start call.
        const legacy = this.legacyLaunchForms.get(data.id)
        this.legacyLaunchForms.delete(data.id)
        if (legacy && legacy.sessionID === data.sessionID && data.answer?.[legacy.fieldKey] === legacy.value) {
          const approvedAt = Date.now()
          writeLaunchApproval(this.approvalStore, data.sessionID, { at: approvedAt, label: legacy.label, slug: legacy.slug, lock: legacy.lock, fresh: false, formID: data.id })
        }
        const state = this.runs.get(data.sessionID)
        if (state) this.emitUpdate(state)
        return
      }
      case "form.cancelled": {
        const f = this.factsOf(data.sessionID)
        f.forms.delete(data.id)
        this.legacyLaunchForms.delete(data.id)
        f.cancelledAt = Date.now()
        const launch = this.launches.byForm(data.sessionID, data.id)
        if (launch?.status === "pending") {
          // Core also emits this on host reload, with no owner-rejection
          // signal. Preserve an explicit interrupted review, never consent
          // or a fabricated owner refusal. Recovery asks the same review.
          this.launches.interruptForm(launch.id)
          this.store.ledger(launch.slug, { type: "launch-interrupted", decisionId: launch.id, previousFormID: data.id })
        }
        const amendment = this.amendmentReviews.byForm(data.sessionID, data.id)
        if (amendment?.status === "pending" && !amendment.ownerMessageID) {
          this.amendmentReviews.interruptForm(amendment.id)
          this.store.ledger(amendment.slug, { type: "amendment-review-interrupted", decisionId: amendment.id, previousFormID: data.id })
        }
        const decision = this.decisions.byForm(data.sessionID, data.id)
        if (decision?.status === "pending") {
          this.decisions.interruptForm(decision.id)
          this.pendingFormDecisions.delete(data.sessionID)
          this.store.ledger(decision.slug, { type: "decision-form-interrupted", decision: decision.id, previousFormID: data.id })
        }
        this.flushDeferred(data.sessionID)
        return
      }
    }
    const sid: string | undefined = data.sessionID
    if (!sid) return
    if (type === "session.execution.started") {
      const facts = this.factsOf(sid)
      facts.busy = true
      // T313: a withdrawal names only the interrupt of the turn it closed, never a later turn's.
      facts.withdrawn = undefined
      // T198: a turn belongs to the run only if the run was active when the
      // turn started; an owner chat or read in a paused session is not the run's.
      const run = this.runs.get(sid)
      facts.drives = run ? isActive(run.status) : undefined
      // T197: serialized like turnEnded, so a start never interleaves an end.
      // T310: its starting commit set is read now (beginTurn), not then.
      const begun = this.beginTurn(sid, true)
      void this.serial(() => this.turnStarted(sid, begun))
    }
    if (type === "session.execution.succeeded" || type === "session.execution.failed" || type === "session.execution.interrupted") {
      this.factsOf(sid).busy = false
      this.factsOf(sid).drives = undefined
      // T069: deferred /goal commands run the moment the turn ends — the
      // ack promised exactly that. Before any goal handling so commands for
      // goal-less sessions flush too.
      this.flushDeferred(sid)
      // T075: a decision whose form-ask was skipped because the session was
      // mid-turn gets its native form now (the decision is still unanswered)
      this.reaskDecisionForm(sid)
    }
    if (type === "session.execution.succeeded" || type === "session.execution.failed" || type === "session.execution.interrupted") {
      this.turnBegins.delete(sid)
      void this.serial(() => this.turnEnded(sid))
    }
    const state = this.runs.get(sid)
    if (!state) return
    // T198: turns the run did not drive (an owner chat or read while it is
    // paused) accrue no turn accounting. A turn already in flight when this
    // engine loaded has no start event here; the run's status decides.
    const drives = this.factsOf(sid).drives ?? isActive(state.status)
    switch (type) {
      case "session.inbox.enqueued":
        return this.serial(() => onEnqueued(this.loopHost(), state, data))
      case "session.tool.called":
        if (drives) state.turnFacts.tools += 1
        return
      case "session.usage.updated": {
        // T013: this event fires per message with cumulative session totals
        // (probed live on 2.0.22 — see docs/dogfood-1.md). The old handler
        // updated memory only, so run.json and the TUI froze at the values
        // captured at goal start (the sentinel 1) for the whole kickoff
        // execution of run 0ffe5ac6e001. Baseline = the cumulative total at
        // goal start; persist and re-render throttled so counters stay live.
        const total = (data.tokens?.input ?? 0) + (data.tokens?.output ?? 0) + (data.tokens?.reasoning ?? 0)
        if (state.usage.baseTokens === null || !drives) {
          // Undriven turns move the baseline, so the run's own count stays put.
          state.usage.baseTokens = total - state.usage.tokens
          state.usage.baseCost = (data.cost ?? 0) - state.usage.cost
          if (!drives) return
        }
        state.usage.tokens = Math.max(0, total - (state.usage.baseTokens ?? 0))
        state.usage.cost = Math.max(0, (data.cost ?? 0) - (state.usage.baseCost ?? 0))
        const now = Date.now()
        if (state.lastUsageEmit === undefined || now - state.lastUsageEmit > 1000) {
          state.lastUsageEmit = now
          this.persist(state)
          this.emitUpdate(state)
        }
        return
      }
      case "session.compaction.ended":
        state.compacted = true
        this.store.ledger(state.slug, { type: "compacted", turn: state.turn })
        return
      case "session.execution.succeeded":
        return this.serial(() => onTurnEnd(this.loopHost(), state))
      case "session.execution.failed":
        return this.serial(() => onFailed(this.loopHost(), state, data.error))
      case "session.execution.interrupted":
        return this.serial(() => onInterrupted(this.loopHost(), state, data.reason))
      case "session.deleted":
        return this.serial(() => {
          if (isTerminal(state.status)) return
          setStatus(state, "aborted", "session deleted")
          this.persist(state, { announce: [{ type: "aborted", reason: "session deleted" }] })
        })
    }
  }

  /** The turn-application port: the options object and the notes, timer and
   *  session-facts maps are passed by reference, never copied. */
  private loopHost(): LoopHost {
    return {
      options: this.options,
      store: this.store,
      notes: this.notes,
      timers: this.timers,
      factsOf: (sessionID) => this.factsOf(sessionID),
      contractOf: (state) => this.contractOf(state),
      executionRoot: (contract) => this.executionRoot(contract),
      persist: (state, options) => this.persist(state, options),
      notice: (sessionID, message) => this.noticeM(sessionID, message),
      transcript: (sessionID, text) => this.transcript(sessionID, text),
      decide: (sessionID, slug, kind, message, extra, state) => this.decide(sessionID, slug, kind, message, extra, undefined, state),
      summarize: (state, contract, continued) => this.summarize(state, contract, continued),
      admit: (state, kind) => this.admit(state, kind),
      schedule: (state, delayMs, kind) => this.schedule(state, delayMs, kind),
      verify: (state, contract, source) => this.verify(state, contract, source),
    }
  }

  // ───────────────────────────── verification


  /** The verified completion: the terminal write, the CLEO bridge, continuation,
   *  the summary and, when nothing continued, the complete card (T317: split out of
   *  verify so the decisions it leaves moot close after the card is published). */
  private async completeVerified(state: RunState, contract: Contract) {
    setStatus(state, "complete", "all required criteria verified")
    // T072: the terminal write happens BEFORE the reporting layer. The
    // complete state used to reach disk only inside summarize()'s try —
    // a reporting failure stranded the run as a zombie "running" on disk,
    // and the next server reload recovered it into "paused" while the run
    // had actually finished: the stale paused/20-of-22 card. persist() also
    // pushes the final `updated` event, so a live TUI converges even if it
    // never sees another transition.
    this.persist(state, { announce: [{ type: "complete", turn: state.turn }] })
    // v0.5.0: automatic at goal completion — a contract that names CLEO tasks
    // records genuine per-gate evidence and completes them through the cleo CLI
    // only. A refusal is journalled and shown verbatim; a closure is never faked.
    const linkedCleo = contract.cleo?.tasks ?? []
    if (linkedCleo.length) {
      const outcomes = await runCleoBridge({ root: this.root, tasks: linkedCleo.map((t) => t.id), links: new Map(linkedCleo.map((t) => [t.id, cleoLinkFor(contract, t)] as const)) })
      this.store.ledger(state.slug, { type: "cleo-bridge", results: outcomes.map((o) => ({ task: o.task, completed: o.completed, blocker: o.blocker ?? null, openAcs: o.openAcs })) })
      await this.transcript(state.sessionID, `◎ CLEO bridge — ${bridgeReport(outcomes)}`)
    }
    // v0.8.0 C4/C5: look for the next work BEFORE the completion is reported.
    // A started CLEO item means no owner question; otherwise the announcement
    // policy runs and the existing completion decision stands.
    const continued = await this.workstreams.continueWork(state, contract)
    const summary = await this.summarize(state, contract, continued)
    // D5: a completion must never offer a stale "Start the next goal". When
    // auto-continuation started a successor, continueWork already reported it;
    // otherwise this is a notification that names a successor already live or
    // says honestly that nothing was started. No completion decision is made.
    if (!continued) {
      const successor = this.workstreams.liveSuccessor(state)
      const caveats = summary ? summary.caveats.length + summary.scopeAudit.length : 0
      this.noticeM(state.sessionID, M.completeFallback(contract.title, caveats, successor?.slug))
      if (successor) {
        this.store.ledger(state.slug, { type: "complete-decision-suppressed", successor: successor.slug, runId: successor.runId ?? null })
      } else {
        this.store.ledger(state.slug, { type: "complete-notification", reason: "no ready item and no live successor" })
        // The fallback keeps Archive/Decompose as real acts, but never offers
        // "Start the next goal": that offer is the stale one D5 removed.
        this.decide(state.sessionID, state.slug, "complete", M.completeDecision(contract.title, Boolean(await cleoFacts(this.root, defaultRunner)), caveats), {}, undefined, state)
      }
    }
    await this.transcript(state.sessionID, `◎ Goal complete — "${contract.title}". Every required criterion was verified by the host${contract.verification.mode !== "host" ? " and the independent verifier" : ""}. The loop has stopped; follow-ups live in the summary dialog and ${relative(this.root, this.store.locate(state.slug)).split(sep).join("/")}/.`)
  }
  private async verify(state: RunState, contract: Contract, source: "claim" | "owner") {
    clearTimeout(this.timers.get(state.sessionID))
    this.timers.delete(state.sessionID)
    state.wait = undefined
    setStatus(state, "verifying", source === "claim" ? "checking your claim" : "owner requested verification")
    state.activity = { kind: "verifying", since: Date.now() }
    this.persist(state, { announce: [{ type: "verify-start", source, turn: state.turn }] })
    this.noticeM(state.sessionID, M.verifying())
    const text = existsSync(this.store.contractPath(state.slug)) ? readFileSync(this.store.contractPath(state.slug), "utf8") : ""
    // The host records its own serving artifact before checks start. The
    // shell check is explicitly bound to this run and process, not the
    // globally discoverable OpenCode service (which may be another server).
    // T115: provenance() itself is read-only; the host owns this evidence write.
    const runtime = await this.provenance(state.sessionID)
    if (!isTerminal(state.status)) this.store.evidence(state.slug, state.runId, "engine-provenance", runtime)
    const checkContext = JSON.stringify({ slug: state.slug, runId: state.runId, sessionID: state.sessionID, lock: state.lock, serverPID: process.pid })
    // Name any environment move since the last verdict (package version, HEAD,
    // the release tag) instead of letting a stale "pass" stand unexplained.
    const environment = captureEnvironment(this.executionRoot(contract), Date.now())
    const environmentLines = environmentLine(compareEnvironment(state.environment, environment))
    const outcome = await verifyClaim(contract, state, {
      root: this.executionRoot(contract),
      contractText: text,
      // T214: a recorded human pass counts only with the approval the engine journaled for it, and only because this engine's adapter keeps the store from the worker.
      ledger: () => this.store.all(state.slug),
      guarded: hasWriteGuard(this.adapter.identity()),
      // T214: and only an approval this process saw the owner give.
      receipts: (criterion) => this.ownerReceipts.get(this.receiptKey(state))?.get(criterion),
      lockProvider: () => lockProviderOf(this.store, state),
      shell: (command, cwd, timeout) => runShell(command, cwd, timeout, { OCGOAL_CHECK_CONTEXT: checkContext }),
      // The seam declares whether an independent verifier child can run here. A
      // harness without one never reaches this line with a verifier criterion:
      // pipeline.ts fails such criteria closed rather than pretending.
      ...(this.adapter.verification.kind === "verifier-child" ? { verifier: (input: Parameters<typeof this.runVerifier>[0]) => this.runVerifier(input) } : {}),
      // T063: every host check refreshes the activity so the tracer shows
      // live progress (check C7 · 7/22) instead of a static "verifying" line
      onProgress: (activity) => {
        state.activity = activity
        this.persist(state)
      },
      environment: environmentLines,
    })
    state.environment = environment
    // T276: a lock only the other provider reproduces is accepted; name the skew once per run.
    if (outcome.lockSkew && state.lockSkew !== outcome.lockSkew.core) {
      state.lockSkew = outcome.lockSkew.core
      this.store.ledger(state.slug, { type: "contract-lock-skew", runId: state.runId, ...outcome.lockSkew, source: "engine" })
    }
    const now = Date.now()
    // T178: the demotion happened inside verifyClaim (the state is the same
    // object). Name it in the ledger whether or not this round re-proved it, so
    // the history shows the old pass was retired instead of silently replaced.
    const demoted = new Map((outcome.demotions ?? []).map((d) => [d.criterion, d] as const))
    const verdictEvents: LedgerInput[] = (outcome.demotions ?? []).map((d) => ({ type: "criterion-stale", criterion: d.criterion, path: d.path, was: d.was, now: d.now, turn: state.turn }))
    const retired: string[] = []
    for (const r of outcome.results) {
      const prev = state.criteria[r.id] ?? { status: "unknown" as const, rejections: 0 }
      const claimed = source === "claim" && !r.pass && r.by !== "human"
      const stale = demoted.get(r.id)
      // T179: a disagreement between the two honest machines is its own state.
      // T178: a demoted proof whose fresh verdict did not re-prove stays stale —
      // never a `fail` that hides the real reason, and never the old `pass`.
      // T214: a recorded human pass that verification would not honour is retired
      // to `unknown`, never left standing as a pass the board would show. That is
      // also where a pass recorded before a restart, or written from outside, is
      // retired: this process saw no approval for it, and nothing at startup
      // touches run records, so a second server cannot wipe the first's real ones.
      const refused = !r.pass && r.by === "human" && prev.by === "human" && prev.status === "pass"
      if (refused) retired.push(r.id)
      const status = r.pass ? "pass" : r.by === "human" ? (refused ? "unknown" : prev.status) : r.by === "disputed" ? "disputed" : stale ? "stale" : "fail"
      const detail =
        r.by === "disputed" && r.dispute
          ? `${r.detail}; host passed: ${r.dispute.host.split("\n")[0]}`
          : stale && !r.pass
            ? `${demotionReason(stale)}; this round: ${r.detail}`
            : r.detail
      state.criteria[r.id] = {
        status,
        by: r.by,
        at: now,
        detail: detail.slice(0, 600),
        rejections: r.pass ? 0 : prev.rejections + (claimed ? 1 : 0),
        ...(r.evidence ? { evidence: r.evidence } : !r.pass && prev.evidence ? { evidence: prev.evidence } : {}),
      }
    }
    this.store.evidence(state.slug, state.runId, `verify-turn-${state.turn}-${now}`, { source, claim: state.claim ?? null, outcome: { ...outcome, results: outcome.results.map((r) => ({ ...r, raw: undefined })) } })
    state.verdict = { at: now, turn: state.turn, passed: outcome.passed, lines: outcome.lines }
    state.claim = undefined
    verdictEvents.push({ type: "verdict", passed: outcome.passed, lines: outcome.lines.slice(0, 10) })
    if (retired.length) verdictEvents.push({ type: "criterion-reapproval-needed", criteria: retired, why: "recorded without an approval this engine process saw the owner give" })
    this.persist(state, { announce: verdictEvents })

    // T179: a disputed criterion is a question for the owner, not a verdict the
    // worker can fix. Stop the loop and present the exact disagreement.
    const disputed = outcome.results.filter((r) => r.by === "disputed" && this.required(contract).has(r.id)).map((r) => r.id)
    if (disputed.length) {
      setStatus(state, "needs_review", `host and verifier disagree on ${disputed.join(", ")}`)
      this.persist(state, { announce: [{ type: "disputed", criteria: disputed, turn: state.turn }] })
      this.decide(state.sessionID, state.slug, "needs_review", M.disputed(disputed), { criteria: disputed }, undefined, state)
      // T284: summarize() persists the stop, then journals its summary line: that is the stop's last write. A second write here overwrote whatever landed after it.
      if (!(await this.summarize(state, contract))) this.persist(state)
      return
    }

    if (outcome.passed) {
      // T317: the decisions this completion leaves moot close after the complete card
      // is published (the ordering rule of decide), so a queued summary never opens before it.
      this.completing.add(state.runId)
      try { await this.completeVerified(state, contract) } finally {
        this.completing.delete(state.runId)
        this.closeMootDecisions(state)
      }
      return
    }
    const onlyHuman = outcome.integrity.length === 0 && outcome.results.every((r) => r.pass || r.by === "human" || !this.required(contract).has(r.id))
    if (onlyHuman && outcome.needsHuman.length) {
      setStatus(state, "needs_review", `owner sign-off needed: ${outcome.needsHuman.join(", ")}`)
      this.decide(state.sessionID, state.slug, "needs_review", M.needsSignOff(outcome.needsHuman), { criteria: outcome.needsHuman }, undefined, state)
      // T284: as above, summarize()'s write is the stop's last; only a failed summary leaves the write to this line.
      if (!(await this.summarize(state, contract))) this.persist(state)
      return
    }
    const stuck = Object.entries(state.criteria).filter(([, s]) => s.rejections >= contract.verification.max_rejections).map(([id]) => id)
    if (stuck.length) {
      setStatus(state, "needs_review", `${stuck.join(", ")} rejected ${contract.verification.max_rejections} times`)
      this.decide(state.sessionID, state.slug, "needs_review", M.needsReview(state.reason ?? "repeated rejections", stuck), { criteria: stuck }, undefined, state)
      if (!(await this.summarize(state, contract))) this.persist(state)
      return
    }
    // T197: integrity failed only on protected paths changed in committed
    // history since the baseline (not the worker's edits): offer the owner a
    // one-click bless of the exact path at the exact commit, or a rebase.
    const committed = outcome.integrity.length > 0 && outcome.integrity.every((l) => l.startsWith("protected paths were modified"))
      ? this.committedProtectedChange(state, contract) : undefined
    if (source === "owner") {
      setStatus(state, "paused", "verification did not pass; resume to keep working")
      // T050: an owner-requested verify that fails is a decision point —
      // resume with the verdict in hand, amend the check, or abort.
      if (committed) this.offerProtectedChange(state, committed, [{ label: "Resume goal", run: "/goal resume", act: "resume" }])
      else this.decide(state.sessionID, state.slug, "paused-after-verdict", M.pausedAfterVerdict(state.verdict?.lines[0] ?? "see the verdict lines"), {}, undefined, state)
      return this.persist(state)
    }
    setStatus(state, "running")
    if (committed) this.offerProtectedChange(state, committed)
    this.noticeM(state.sessionID, M.claimRejected(state.verdict?.lines?.find((l) => !l.startsWith("INTEGRITY"))?.split("\n")[0] ?? "see the HOST VERDICT lines"))
    // T052: the verdict lands as a transcript notice row the agent reads next
    // turn — persistent, not a toast.
    await this.transcript(state.sessionID, `◎ HOST VERDICT — did not pass: ${state.verdict?.lines.find((l) => !l.startsWith("INTEGRITY"))?.split("\n")[0] ?? "see the verdict lines"}.\n${state.verdict?.lines.slice(0, 5).join("\n")}\nFix the failed criteria, then goal_claim again.${committed ? `\nThe protected change to ${committed.paths.map((p) => p.path).join(", ")} is committed history, not your edit: the owner was offered a one-click bless. Do not restore or edit those paths; work on the other criteria or goal_wait.` : ""}`)
    await this.admit(state, "verdict")
  }

  private required(contract: Contract) {
    return new Set([...contract.criteria.filter((c) => c.essential).map((c) => c.id), ...contract.invariants.map((c) => c.id)])
  }

  /** S7: a hidden read-only agent in a child session; its only extra tool is goal_verdict. */
  private async runVerifier(input: { contract: Contract; state: RunState; criteria: Contract["criteria"]; host: Array<{ id: string; pass: boolean; detail: string; by: string }> }) {
    const { contract, state, criteria, host } = input
    // T044: the child request carries an explicitly resolved model. On the
    // owner's main host the hidden agent's implicit resolution produced four
    // entirely empty exchanges (no text, no tool call) with GLM via zai;
    // an explicit model rides on every child create so the request can never
    // depend on the agent's own (possibly absent) resolution.
    // T107: the contract may name the verifier's model and effort. A name that
    // cannot be parsed falls back to the resolved default with the reason
    // journalled, so a typo never blocks verification.
    const named = contractVerifierModel(contract.verification)
    let model: { ref: { providerID: string; id: string; variant?: string }; label: string } | undefined = named.ref ? { ref: named.ref, label: named.label! } : undefined
    if (!model) {
      model = await this.resolveVerifierModel(state.sessionID)
      if (named.reason) this.store.ledger(state.slug, { type: "verifier-model-fallback", turn: state.turn, requested: named.requested ?? contract.verification.model ?? null, reason: named.reason, used: model?.label ?? null })
    }
    // T053: the tracer shows the child running while it works
    state.activity = { kind: "verifier-child", since: Date.now(), ...(model ? { detail: model.label } : {}) }
    this.persist(state)
    // Contract-listed extra READ-ONLY roots get their own agent: the same
    // deny-all rules plus external_directory allows for exactly those roots.
    const readRoots = contract.verification.read.map((p) => resolve(this.root, p))
    const agentName = readRoots.length ? await this.scopedVerifierAgent(readRoots) : this.options.verifierAgent
    const child: any = await this.ctx.session.create({ parentID: state.sessionID, agent: agentName, title: `goal verify · ${contract.id}`, ...(model ? { model: model.ref } : {}) } as any)
    const childID: string = child?.id ?? child?.data?.id
    this.verifierInbox.delete(childID)
    this.store.ledger(state.slug, { type: "verifier-model", turn: state.turn, model: model?.label ?? null })
    // T109: the verifier has only read/glob/grep, so a criterion that asks about
    // commit history was unanswerable and burned the round budget. The host
    // supplies a digest in the prompt AND saves a quotable copy inside the
    // project, so the verifier needs no shell and no external path.
    const digest = await gitDigest(this.root)
    let digestRel: string | undefined
    try {
      digestRel = relative(this.root, this.store.evidence(state.slug, state.runId, `git-history-turn-${state.turn}-${Date.now()}`, { schema: "opencode-goal/git-history/v1", digest }))
    } catch { digestRel = undefined }
    const lines: string[] = []
    lines.push("You are an independent completion verifier. You did not do this work and you gain nothing if it passes. Fail closed: a criterion is proven only if you can quote file text that proves it.")
    lines.push(`Goal outcome: ${contract.outcome}`)
    lines.push("Criteria to judge:")
    for (const c of criteria) lines.push(`- ${c.id}: ${c.statement}${c.check.kind === "verifier" ? `\n    question: ${c.check.ask}` : "\n    (the host check passed; confirm the work genuinely satisfies the statement, not just the check)"}`)
    lines.push("Host check results (trusted):")
    for (const r of host) lines.push(`- ${r.id} ${r.pass ? "PASS" : "FAIL"}: ${r.detail.split("\n")[0]}`)
    if (state.claim) {
      lines.push("The worker's claim (untrusted; check it, do not believe it):")
      lines.push(`  ${state.claim.summary}`)
      for (const [id, note] of Object.entries(state.claim.evidence)) lines.push(`  ${id}: ${note}`)
    }
    lines.push(`Repository history digest (host-provided and authoritative; you have no shell):\n${digest}`)
    if (digestRel) lines.push(`A quotable copy is saved inside the project at ${digestRel}; read it and quote a line from it when a criterion is about commit history.`)
    if (readRoots.length) lines.push(`Besides the project, the owner lets you READ (never write) these paths: ${readRoots.join(", ")}. Every other path outside the project is denied.`)
    lines.push("Use read, glob and grep to inspect the repository. Then call goal_verdict exactly once with one entry per criterion above: verdict proven, not_proven or contradicted; a one-line reason; and for proven, evidence items with the file path (relative to the project root) and a verbatim quote of at least one full line. Do not answer in prose instead of calling the tool. If the tool is unavailable or fails, reply with ONLY a fenced json block as your final message: ```json {\"verdicts\":[{\"id\":\"C1\",\"verdict\":\"proven\",\"reason\":\"...\",\"evidence\":[{\"path\":\"relative/path\",\"quote\":\"verbatim line\"}]}]} ```")
    try {
      // T044: empty exchanges are retried once and always recorded — a silent
      // empty round is never accepted as an answer. Housekeeping (v0.3.1):
      // verifierTimeoutMs is the PER-ROUND budget (240s default — the two
      // provider hangs of the last run each burned a 120s round and were
      // retried too late); each of the two rounds gets the full budget, and
      // plugin/project config overrides it (ctx.options merge in the ctor).
      const perRoundMs = Math.max(Math.max(1, this.options.verifierMinRoundMs), this.options.verifierTimeoutMs)
      let round = 0
      let verdicts: VerifierVerdict[] = []
      let by: "verifier" | "verifier-fallback" = "verifier"
      // T016: persist the child transcript so a silent or prose-answering
      // verifier is diagnosable from the evidence, never a mystery again.
      let messages: unknown[] = []
      let outcome: "done" | "timeout" = "done"
      let retried = false
      while (round < 2) {
        round++
        const text =
          round === 1
            ? lines.join("\n")
            : "Your previous reply was empty — no text and no tool call came back. Answer now. Call goal_verdict exactly once with one entry per criterion from the original request (verdict proven, not_proven or contradicted; a one-line reason; for proven, evidence items with the file path relative to the project root and a verbatim quote of at least one full line). If the tool is unavailable or fails, reply with ONLY a fenced json block in the sanctioned shape. Another empty reply is a failure."
        await this.ctx.session.prompt({ sessionID: childID, text, resume: true } as any)
        const timeout = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), perRoundMs))
        outcome = await Promise.race([this.ctx.session.wait({ sessionID: childID } as any).then(() => "done" as const), timeout])
        if (outcome === "timeout") {
          // A verifier that CALLS goal_verdict just after the budget must still
          // be heard: one real round finished and was thrown away as a timeout.
          const grace = new Promise<void>((resolve) => setTimeout(resolve, this.options.verifierGraceMs))
          await Promise.race([this.ctx.session.wait({ sessionID: childID } as any).then(() => undefined).catch(() => undefined), grace])
          try { messages = ((await this.ctx.session.context({ sessionID: childID } as any)) ?? []) as unknown[] } catch { /* recorded as unavailable below */ }
          verdicts = this.verifierInbox.get(childID) ?? []
          if (verdicts.length) { outcome = "done"; break }
          await this.ctx.session.interrupt({ sessionID: childID } as any).catch(() => {})
          break
        }
        verdicts = this.verifierInbox.get(childID) ?? []
        try {
          messages = ((await this.ctx.session.context({ sessionID: childID } as any)) ?? []) as unknown[]
        } catch {
          // transcript unavailable on this host; the fallback simply has less to work with
        }
        if (verdicts.length) break
        if (exchangeEmpty(messages)) {
          this.store.ledger(state.slug, { type: "verifier-empty", turn: state.turn, round })
          if (round === 1) {
            retried = true
            continue
          }
        }
        break
      }
      if (!verdicts.length) {
        // A child that DID call goal_verdict but landed after the round budget
        // is still an answer: read it back from the captured transcript.
        const fromTranscript = verdictsFromTranscript(messages, new Set(criteria.map((c) => c.id)))
        if (fromTranscript.length) {
          verdicts = fromTranscript
          by = "verifier-fallback"
          this.store.ledger(state.slug, { type: "verifier-fallback", turn: state.turn, count: fromTranscript.length, from: "transcript" })
        }
      }
      if (!verdicts.length) {
        const parsed = parseFallbackVerdicts(messages, new Set(criteria.map((c) => c.id)))
        if (parsed.length) {
          verdicts = parsed
          by = "verifier-fallback"
          this.store.ledger(state.slug, { type: "verifier-fallback", turn: state.turn, count: parsed.length })
        }
      }
      const cause = verifierCause(messages, [this.root, ...readRoots])
      const transcript = this.store.evidence(state.slug, state.runId, `verifier-transcript-turn-${state.turn}-${Date.now()}`, { childID, done: outcome, by, rounds: round, retried, model: model?.label ?? null, ...(cause ? { cause } : {}), messages: compactTranscript(messages) })
      this.store.ledger(state.slug, { type: "verifier-transcript", turn: state.turn, by, rounds: round, retried, model: model?.label ?? null, file: transcript, ...(cause ? { cause } : {}) })
      const error = verdicts.length
        ? undefined
        : outcome === "timeout"
          ? `verifier timed out${cause ? ` — ${cause}` : messages.length ? ` after ${messages.length} transcript message(s); see ${transcript}` : " with no transcript available"}`
          : exchangeEmpty(messages)
            ? `verifier exchange was empty after ${round} round(s); recorded under evidence/ — never silent`
            : "verifier did not call goal_verdict"
      return { verdicts, by, ...(verdicts.length ? {} : { error: error! }) }
    } finally {
      this.verifierInbox.delete(childID)
      await this.ctx.session.remove({ sessionID: childID } as any).catch(() => {})
    }
  }

  /**
   * T044: resolve the model the verifier child runs on, explicitly. Prefers
   * the parent session's live model (it is answering the worker's turns, so
   * it works on this host), then the location default. Returns the ref for
   * session.create plus a human-readable label for the ledger.
   */
  private async resolveVerifierModel(sessionID: string): Promise<{ ref: { providerID: string; id: string; variant?: string }; label: string } | undefined> {
    const of = (m: unknown) => {
      const model = m as { providerID?: string; id?: string; variant?: string } | null | undefined
      if (!model?.providerID || !model?.id) return undefined
      const variant = model.variant ? { variant: String(model.variant) } : {}
      return { ref: { providerID: String(model.providerID), id: String(model.id), ...variant }, label: `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}` }
    }
    try {
      const info: any = await this.ctx.session.get({ sessionID } as any)
      const resolved = of(info?.model ?? info?.data?.model)
      if (resolved) return resolved
    } catch {
      // parent session info unavailable; try the location default
    }
    try {
      const picked: any = await this.ctx.model.default()
      const resolved = of(picked?.data ?? picked)
      if (resolved) return resolved
    } catch {
      // no default resolvable either; create falls back to the host's implicit resolution
    }
    return undefined
  }

  // ───────────────────────────── owner actions (command, RPC)

  /** T194: the goals this session has a recorded stake in — it launched the
   *  goal (a fresh start or a launch review), authored an amendment for it, or
   *  an owner decision for it is open here. Nothing is inferred. */
  private ownedSlugs(sessionID: string, live: RunState[]): Set<string> {
    return new Set([
      ...this.launches.all(sessionID),
      ...this.amendmentReviews.all(sessionID),
      ...this.decisions.all(sessionID).filter((p) => ["pending", "interrupted"].includes(p.status)),
      ...live.filter((r) => r.handoff?.fromSessionID === sessionID),
    ].map((p) => p.slug))
  }

  async ownerAct(sessionID: string, action: "pause" | "resume" | "abort" | "verify" | "approve" | "reject" | "amend" | "archive" | "attach" | "start" | "start-next" | "decompose" | "revert" | "rebase" | "bless" | "migrate", arg?: string, via: "form" | "dialog" = "dialog", decisionId?: string, source: "command" | "rpc" | "form" = "rpc"): Promise<{ ok: boolean; message: string }> {
    return this.serial(async () => {
      const pending = this.pendingDecisions.get(sessionID)
      const request = this.decisions.get(decisionId ?? pending?.id ?? "")
      if (decisionId && (!request || request.sessionID !== sessionID)) return { ok: false, message: "Unknown decision or wrong owner session; nothing executed." }
      const offered = request?.message.choices.some((c) => c.act === action && (c.arg ?? "") === (arg ?? ""))
      if (decisionId && !offered) return { ok: false, message: "That operation was not offered by this decision; nothing executed." }
      let reserved: DecisionRequest | undefined
      if (request && offered) {
        if (request.status === "withdrawn") return { ok: false, message: `Decision ${request.id} was withdrawn by session ${request.withdrawnBy}; nothing executed.` }
        if (!["pending", "interrupted"].includes(request.status)) return { ok: false, message: "Decision already resolved, expired or executing; nothing executed." }
        const target = action === "start" && arg ? request.candidates[arg] ?? request.target : request.target
        const current = this.decisionTarget(target.slug)
        // T197: status-free kinds stay bound to the exact run and lock; each act checks its own status.
        // T317: so do confirmations the owner started; an engine decision raised beside one (needs_review) does not void it.
        const statusMoved = !this.survivesStatusMove(request) && current.status !== target.status
        // ...and to the baseline they were offered on: a bless or rebase offered
        // before the baseline moved must not move it again (or back).
        const baseMoved = STATUS_FREE_KINDS.has(request.kind) && typeof request.extra.base === "string"
          && [...this.runs.values()].find((s) => s.runId === target.runId)?.base.commit !== request.extra.base
        if (current.lock !== target.lock || current.runId !== target.runId || current.sessionID !== target.sessionID || statusMoved || baseMoved) {
          this.decisions.close(request.id, { status: "failed", result: "Decision target changed since review; inspect and request a new decision." }, "failed", "Decision target changed since review; nothing executed.")
          this.withdrawDecisionForm(request, { any: true })
          return { ok: false, message: "Decision target changed since review; nothing executed." }
        }
        if (request.status === "interrupted") this.decisions.reopenForm(request.id)
        reserved = this.decisions.reserve(request.id)
        if (!reserved) return { ok: false, message: "Decision expired or reserved by another server; nothing executed." }
      }
      let result: { ok: boolean; message: string }
      const targeted = typeof reserved?.extra.targetKey === "string" ? this.list().find((g) => g.key === reserved.extra.targetKey) : undefined
      if (reserved?.extra.targetKey && !targeted) {
        this.decisions.close(reserved.id, { status: "failed", result: "Selected goal generation no longer exists." }, "failed")
        return { ok: false, message: "Selected goal generation no longer exists; nothing executed." }
      }
      try { result = await this.ownerActLocked(sessionID, action, arg, reserved && action === "start" && arg ? reserved.candidates[arg]?.lock : undefined, targeted, { decided: !!reserved, source }) }
      catch (error) { result = { ok: false, message: `Owner operation failed: ${String(error)}` } }
      if (reserved) {
        if (result.ok) this.decisions.close(reserved.id, { status: "succeeded", result: result.message }, via, result.message)
        else this.decisions.update(reserved.id, { status: "interrupted", result: result.message })
        this.store.ledger(reserved.slug, { type: result.ok ? "decision-resolved" : "decision-attempt", decision: reserved.id, kind: reserved.kind, action, ...(arg ? { arg } : {}), ok: result.ok, message: result.message }, { archived: result.ok && action === "archive" })
        if (result.ok) {
          // T197: answered elsewhere (a typed command, the TUI): withdraw its native form.
          this.withdrawDecisionForm(reserved)
          this.settleBeside(sessionID, reserved.id)
        } else {
          this.decisions.reopenForm(reserved.id)
          if (this.pendingFormDecisions.get(sessionID)?.decisionId === reserved.id) this.pendingFormDecisions.delete(sessionID)
        }
      } else if (pending && !result.ok) {
        this.store.ledger(pending.slug, { type: "decision-attempt", decision: pending.id, kind: pending.kind, action, ok: false, message: result.message })
      }
      return result
    })
  }

  /** T207: where the acting session stands in the goal's spawn lineage, from
   *  host-recorded parents and the session's own parentID chain. "unknown"
   *  when that chain cannot be read: a sensitive act then fails closed.
   *
   *  T214: the lineage is the engine's own record and nothing else. A run
   *  record on disk can be written from outside OpenCode, and its lines say
   *  who may act: a forged `parentSessionID` used to turn another session into
   *  the goal's parent, whose approval was then journaled. So the lines of
   *  every record are those this engine witnessed (src/engine/lineage-store.ts),
   *  and only a run it witnessed takes part in a lineage at all. A run it
   *  witnessed nowhere has no parent here: the standing is unknown. The run
   *  need not be held in memory, though: one started through the bin after
   *  startup, or by another engine, is read from disk, and that read has
   *  already given it the store's lines. What is judged is the record as
   *  resolved, not whether this engine holds it. */
  private async standingIn(state: RunState, sessionID: string): Promise<Standing | "unknown"> {
    if (!this.witnessed.has(this.witnessKey(state))) return "unknown"
    const chain = [sessionID]
    for (let id = sessionID, hops = 0; hops < 16; hops++) {
      let info: any
      try { info = await this.ctx.session.get({ sessionID: id } as any) } catch { return "unknown" }
      const session = info?.data ?? info
      if (!session) return "unknown"
      const parent = session.parentID
      if (!parent || chain.includes(parent)) break
      chain.push(parent)
      id = parent
    }
    return standingOf(goalLineage(state, this.knownRuns().filter((run) => this.witnessed.has(this.witnessKey(run)))), chain)
  }

  /** Every run the host knows: disk, with the live in-memory copies winning. */
  private knownRuns(): RunState[] {
    const disk = this.store.slugs().map((slug) => this.store.readRun(slug)).filter((r): r is RunState => !!r)
    return [...new Map([...disk, ...this.runs.values()].map((r) => [`${r.slug}:${r.runId}`, r] as const)).values()]
  }

  /** T197: live runs whose contract delegates an act; only they need commit attribution. */
  private delegatingRuns(): Array<{ state: RunState; root: string }> {
    return [...this.runs.values()].flatMap((state) => {
      if (isTerminal(state.status)) return []
      const contract = this.contractOf(state)
      return contract?.autonomy.delegate?.length ? [{ state, root: this.executionRoot(contract) }] : []
    })
  }

  /** T197: a turn started. Every turn already in flight (here, or recorded
   *  by an earlier engine) taints it and is tainted by it; the commit objects
   *  that exist now are read, so only those created during it are its own. */
  private async turnStarted(sid: string, begun?: Promise<Map<string, Set<string> | undefined>>) {
    const early = begun ? await begun : new Map<string, Set<string> | undefined>()
    const objects = new Map<string, Set<string>>()
    for (const { root } of this.delegatingRuns()) if (!objects.has(root)) { const o = early.has(root) ? early.get(root) : await commitObjects(root); if (o) objects.set(root, o) }
    // Records are read after the awaits, so a turn begun meanwhile is kept.
    const runs = this.delegatingRuns().map((r) => ({ ...r, record: this.attr.read(r.state.runId) }))
    if (!runs.length) return
    // Turns this engine began are judged from its own serialized view
    // (this.openTurns), never from the record its start events wrote ahead.
    const recorded = new Set(runs.flatMap((r) => r.record?.openTurns ?? []).filter((s) => !this.begunHere.has(s)))
    recorded.delete(sid) // a new turn of a session means its earlier one ended
    const others = new Set([...this.openTurns.keys(), ...recorded])
    others.delete(sid)
    for (const [other, turn] of this.openTurns) if (other !== sid) turn.tainted = true
    this.openTurns.set(sid, { objects, tainted: others.size > 0 })
    for (const { state, record } of runs) if (record && !record.openTurns.includes(sid)) this.attr.write(state.runId, { ...record, openTurns: [...record.openTurns, sid] })
  }

  /** T310: a turn's starting commit set is read when its start event arrives
   *  (or, failing that, before its first tool runs: execute.before awaits it),
   *  never when the serial queue reaches turnStarted: by then the turn may
   *  have committed, and its commit would count as already there. The turn is
   *  also marked open in the record now, so the record never shows it closed
   *  before turnEnded journals it. */
  private beginTurn(sid: string, start = false): Promise<Map<string, Set<string> | undefined>> | undefined {
    const known = this.turnBegins.get(sid)
    // A set begun by an earlier start event whose end never arrived is stale:
    // a new start reads afresh. One begun by this turn's first tool is kept.
    if (known && !(start && known.start)) return known.begun
    const runs = this.delegatingRuns()
    if (!runs.length) return undefined
    // A turn the record already lists as open was opened by an earlier engine
    // (a reload mid-turn): it keeps tainting the turns that overlap it.
    if (!runs.some(({ state }) => this.attr.read(state.runId)?.openTurns.includes(sid))) this.begunHere.add(sid)
    for (const { state } of runs) {
      const record = this.attr.read(state.runId)
      if (record && !record.openTurns.includes(sid)) this.attr.write(state.runId, { ...record, openTurns: [...record.openTurns, sid] })
    }
    const begun = (async () => {
      const objects = new Map<string, Set<string> | undefined>()
      for (const { root } of runs) if (!objects.has(root)) objects.set(root, await commitObjects(root))
      return objects
    })()
    this.turnBegins.set(sid, { begun, start })
    return begun
  }

  /** T197: a turn ended. The commit objects created during it are journaled
   *  as the worker's when its session stands in the worker lineage, else as
   *  the lead's when no other turn overlapped it; anything else stays
   *  unattributed. Audit only: no act is granted on it (it only widens the
   *  identities a GitHub reviewer must stand outside of). A worker mark is
   *  never replaced. */
  private async turnEnded(sid: string) {
    const turn = this.openTurns.get(sid)
    this.openTurns.delete(sid)
    this.begunHere.delete(sid)
    for (const { state, root } of this.delegatingRuns()) {
      if (!this.attr.read(state.runId)) continue
      const before = turn?.objects.get(root)
      const now = before ? await commitObjects(root) : undefined
      const created = before && now ? [...now].filter((sha) => !before.has(sha)) : []
      const standing = created.length ? await this.standingIn(state, sid) : "unknown"
      // T310: read after the awaits, so a turn another start event began
      // meanwhile (beginTurn) is not written away.
      const record = this.attr.read(state.runId)
      if (!record) continue
      const wasOpen = record.openTurns.includes(sid)
      record.openTurns = record.openTurns.filter((s) => s !== sid)
      if (!created.length) { if (wasOpen) this.attr.write(state.runId, record); continue }
      const worker = standing === "worker" || standing === "descendant"
      const lead = !worker && !turn!.tainted && standing !== "unknown"
      const credited = worker || lead ? created : []
      const as = worker ? "worker" as const : "lead" as const
      const kept = state.base.commit ? notAncestors(root, Object.keys(record.attribution), state.base.commit) : undefined
      const attribution = Object.fromEntries(Object.entries(record.attribution).filter(([sha]) => !kept || kept.has(sha)))
      for (const sha of credited) if (attribution[sha]?.as !== "worker") attribution[sha] = { by: sid, as }
      const left = created.filter((sha) => !credited.includes(sha))
      // T310: journaled before the record closes the turn, so a reader that
      // sees the turn closed (another process) also sees its journal entry.
      // A stop in between leaves the turn open: the next engine taints.
      this.store.ledger(state.slug, { type: "commits-attributed", runId: state.runId, sessionID: sid, as: credited.length ? as : "none",
        ...(left.length ? { unattributed: left.slice(0, 50), why: standing === "unknown" ? "standing unknown" : "another turn overlapped" } : {}),
        commits: credited.slice(0, 50), count: credited.length })
      this.attr.write(state.runId, { ...record, attribution })
    }
  }

  /** T216: who counts as the goal's lineage for a cleo review verdict: its
   *  sessions (worker, below it, above it), and the Cleo-Session/Cleo-Agent
   *  trailers of the protected commits and of every commit the host credited
   *  to one of those sessions. */
  private reviewLineage(state: RunState, contract: Contract, record: AttributionRecord | undefined, commits: CommitFacts[]): ReviewLineage {
    const lineage = goalLineage(state, this.knownRuns())
    const sessions = new Set([...lineage.workers, ...lineage.descendants, ...lineage.ancestors])
    const cleo = new Set<string>()
    const add = (trailers: string) => { for (const m of trailers.matchAll(/^Cleo-(?:Session|Agent):\s*(\S+)/gim)) cleo.add(m[1]!) }
    for (const c of commits) add(c.trailers)
    const ours = Object.entries(record?.attribution ?? {}).filter(([, a]) => sessions.has(a.by)).map(([sha]) => sha)
    const root = this.executionRoot(contract)
    for (const sha of ours.slice(0, 200)) for (const c of rangeCommits(root, `${sha}^`, sha) ?? []) add(c.trailers)
    return { sessions, cleo }
  }

  /** T197/T216: the GitHub proof for the act's target, computed in the host
   *  mirror (src/server/github-proof.ts): the credited steps, or one refused
   *  entry. Nothing to prove when the target changes no protected path. The
   *  worktree's commits only widen the lineage a reviewer must stand outside. */
  private async withGithubProof(state: RunState, contract: Contract, record: AttributionRecord | undefined, range: { from?: string; to?: string; protectedChange?: boolean; commits: CommitFacts[] }): Promise<CommitFacts[]> {
    if (!range.protectedChange || !range.from || !range.to) return []
    // A run that recorded no package prefix is proven at the repository top
    // only when it runs there; in a subdirectory it is refused (round 8).
    const root = this.executionRoot(contract)
    const pinned = proofPrefix(record?.prefix, showPrefix(root))
    if ("why" in pinned) return [{ sha: range.to, trailers: "", github: { verified: false, why: pinned.why } }]
    const { prefix } = pinned
    return githubProof({ root, mirror: this.attr.mirror, remote: record?.remote, base: range.from, to: range.to, protect: contract.protect, prefix, lineage: this.reviewLineage(state, contract, record, range.commits), tools: this.proofTools })
  }

  /** T197: the protected-path commits a delegated act covers: base..target for
   *  a rebase, base..commit touching that one path for a bless (merges
   *  included, diffed against each parent). The range is unknown when git
   *  cannot list it or the target does not descend from the baseline (a
   *  rewind), so the act is refused, never waved through on an empty list. */
  private delegationRange(state: RunState, contract: Contract, action: string, arg: string | undefined): { known: boolean; why?: string; from?: string; to?: string; protectedChange?: boolean; commits: CommitFacts[] } {
    const root = this.executionRoot(contract)
    const from = state.base.commit
    const [first = "", second] = (arg ?? "").trim().split(/\s+/)
    const path = action === "bless" ? repoPath(first) : undefined
    const to = resolveCommit(root, (action === "bless" ? second : first) || "HEAD")
    const ends = { ...(from ? { from } : {}), ...(to ? { to } : {}) }
    if (action === "bless" && !path) return { known: false, why: "the bless path is not a repository-relative path", ...ends, commits: [] }
    if (!from) return { known: false, why: "the run has no baseline", ...ends, commits: [] }
    if (!to) return { known: false, why: "the target is not a commit", ...ends, commits: [] }
    const descends = isAncestor(root, from, to)
    if (descends !== true) return { known: false, why: descends === false ? `${to.slice(0, 12)} does not descend from the baseline ${from.slice(0, 12)}` : "git could not compare the target with the baseline", ...ends, commits: [] }
    const listed = rangeCommits(root, from, to)
    if (!listed) return { known: false, why: "git could not list the commits in the range", ...ends, commits: [] }
    const changed = filesBetween(root, from, to)
    if (!changed) return { known: false, why: "git could not diff the target against the baseline", ...ends, commits: [] }
    const guarded = (p: string) => path ? p === path : matchesAny(p, contract.protect)
    return { known: true, ...ends, protectedChange: changed.some(guarded), commits: listed.filter((c) => c.paths.some(guarded)).map((c) => ({ sha: c.sha, trailers: c.trailers })) }
  }

  /** T197: protected paths whose ONLY change since the baseline is committed
   *  history (the working copy equals HEAD), with each one's provenance.
   *  undefined when any changed protected path has an uncommitted edit, was
   *  deleted, or is untracked: that is the worker's to restore. */
  private committedProtectedChange(state: RunState, contract: Contract) {
    if (!contract.protect.length) return undefined
    const root = this.executionRoot(contract)
    const base = state.base.commit
    const head = headCommit(root)
    if (!base || !head || base === head) return undefined
    const blessed = (f: string) => !!state.blessed?.some((b) => b.path === f && worktreeBlob(root, f) === b.blob)
    const touched = changedSince(root, base).filter((f) => matchesAny(f, contract.protect) && !blessed(f))
    if (!touched.length) return undefined
    const commits = rangeCommits(root, base, head) ?? []
    const paths: Array<{ path: string; added: number; removed: number; commits: Array<{ sha: string; author: string; subject: string }> }> = []
    for (const path of touched.slice(0, 8)) {
      const atHead = blobAt(root, head, path)
      if (!atHead || worktreeBlob(root, path) !== atHead || blobAt(root, base, path) === atHead) return undefined
      paths.push({ path, ...numstat(root, base, head, path), commits: commits.filter((c) => c.paths.includes(path)).map((c) => ({ sha: c.sha, author: c.author, subject: c.subject })) })
    }
    return touched.length > 8 ? undefined : { base, head, paths }
  }

  /** T197: offer the one-click bless/rebase form for a committed protected
   *  change, once per distinct change; the question names every path, the
   *  commit and its provenance. */
  private offerProtectedChange(state: RunState, change: NonNullable<ReturnType<GoalApp["committedProtectedChange"]>>, extra: Array<{ label: string; run: string; act?: string; arg?: string }> = []) {
    const message = M.protectedCommitted(state.slug, change.base, change.head, change.paths, extra)
    const same = this.decisions.all(state.sessionID).find((p) => p.kind === "protected-change" && p.slug === state.slug && ["pending", "interrupted"].includes(p.status)
      && p.target.runId === state.runId && JSON.stringify(p.message.choices) === JSON.stringify(message.choices))
    if (same) return
    this.decide(state.sessionID, state.slug, "protected-change", message, { paths: change.paths.map((p) => p.path), commit: change.head, base: change.base }, undefined, state)
  }

  /** T197: after a bless or rebase, close the committed-change reviews it
   *  answered, and offer a fresh one for any path still left. */
  private settleProtectedReviews(state: RunState, contract: Contract) {
    for (const p of this.decisions.all()) {
      if ((p.kind !== "protected-change" && p.kind !== "owner-acts") || p.slug !== state.slug || !["pending", "interrupted"].includes(p.status)) continue
      this.decisions.close(p.id, { status: "cancelled", result: "Settled by a bless or rebase of this run; a fresh review covers any path still changed." }, "superseded")
      this.withdrawDecisionForm(p, { any: true })
      this.store.ledger(state.slug, { type: "decision-silenced", decision: p.id, kind: p.kind, code: "settled", reason: "a bless or rebase settled it", actionExecuted: false })
    }
    const left = this.committedProtectedChange(state, contract)
    // After the act's own decision bookkeeping, so the new form is not skipped.
    if (left) setTimeout(() => { if (!this.disposed) this.offerProtectedChange(state, left) }, 0)
  }

  /** T197 (AC3): one native form with every owner act that applies to the
   *  session's goal now (or the goal named by key), each with its context:
   *  resume, approve/reject per open criterion, bless per committed protected
   *  path, and rebase. Typed /goal commands and the RPC stay. */
  async presentOwnerActs(sessionID: string, key?: string): Promise<{ ok: boolean; message: string; decisionId?: string }> {
    const live = [...this.runs.values()].filter((r) => !isTerminal(r.status))
    const summary = key ? this.list().find((g) => g.key === key) : undefined
    if (key && !summary) return { ok: false, message: "That goal is not in this project; nothing was offered." }
    let state = summary ? runOf(this.reads, summary.slug, summary.runId) : this.stateFor(sessionID)
    if (!state) {
      const target = resolveOwnerTarget({ action: "resume", live, owned: this.ownedSlugs(sessionID, live), known: new Set(this.store.slugs()) })
      if ("state" in target) state = target.state
    }
    if (!state || isTerminal(state.status)) return { ok: false, message: "No single live goal to act on from this session; open the form from the goal's session, or pass its key." }
    const contract = this.contractOf(state)
    const choices: Array<{ label: string; run: string; act: string; arg?: string }> = []
    const context = [`Status: ${state.status}${state.reason ? ` (${state.reason})` : ""}; run ${state.runId}; baseline ${state.base.commit?.slice(0, 12) ?? "none"}.`]
    if (!ownerCan(state, "resume") && state.status !== "budget_limited" && state.status !== "backstop_limited")
      choices.push({ label: `Resume ${state.slug}`, run: `/goal resume ${state.slug} — continue from ${state.status}`, act: "resume" })
    for (const c of contract?.criteria ?? []) {
      const s = state.criteria[c.id]
      if (s?.status === "pass" || (c.check.kind !== "human" && state.status !== "needs_review")) continue
      const detail = `${c.check.kind}, ${s?.status ?? "unknown"}: ${c.statement.slice(0, 120)}`
      choices.push({ label: `Approve ${c.id}`, run: `/goal approve ${c.id} ${state.slug} — ${detail}`, act: "approve", arg: c.id })
      choices.push({ label: `Reject ${c.id}`, run: `/goal reject ${c.id} ${state.slug} — ${detail}`, act: "reject", arg: c.id })
    }
    if (contract && !ownerCan(state, "bless")) {
      const root = this.executionRoot(contract)
      const change = this.committedProtectedChange(state, contract)
      for (const p of change?.paths ?? [])
        choices.push({ label: `Bless ${p.path} at ${change!.head.slice(0, 12)}`, run: `/goal bless ${state.slug} ${p.path} ${change!.head} — +${p.added} -${p.removed}; ${p.commits.slice(0, 3).map((c) => `${c.sha.slice(0, 12)} ${c.author} "${c.subject.slice(0, 60)}"`).join("; ") || "no single commit"}`, act: "bless", arg: `${p.path} ${change!.head}` })
      const head = headCommit(root)
      if (head && head !== state.base.commit) {
        const protectedFiles = state.base.commit ? filesBetween(root, state.base.commit, head)?.filter((f) => matchesAny(f, contract.protect)) : undefined
        const scope = !protectedFiles ? ", protected paths unknown (git could not diff the range)" : protectedFiles.length ? `, protected: ${protectedFiles.slice(0, 5).join(", ")}` : ", no protected path in range"
        choices.push({ label: `Rebase baseline to ${head.slice(0, 12)}`, run: `/goal rebase ${state.slug} ${head} — accepts every change before it${scope}`, act: "rebase", arg: head })
      }
    }
    if (!choices.length) return { ok: false, message: `Nothing for the owner to decide on ${state.slug} (${state.status}); pause, verify and abort stay on the palette.` }
    const goalKey = this.list().find((g) => g.slug === state!.slug && g.runId === state!.runId && !g.archived)?.key
    // Bound to the baseline it was offered on: a later bless or rebase settles it.
    const ask = this.decide(sessionID, state.slug, "owner-acts", M.ownerActs(state.slug, state.title, context.join("\n"), choices), { ...(state.base.commit ? { base: state.base.commit } : {}), ...(goalKey ? { targetKey: goalKey } : {}) }, undefined, state)
    const decisionId = this.pendingDecisions.get(sessionID)?.id // published synchronously by decide
    const asked = await ask
    if (!asked && typeof this.nativeFormApi()?.create === "function") {
      // Never report a form that did not open: the acts would fail silently.
      if (decisionId) {
        this.decisions.close(decisionId, { status: "cancelled", result: "No form could open in this session (another form holds it)." }, "superseded")
      }
      return { ok: false, message: `No form opened for ${state.slug}: another form holds this session. Answer or dismiss it, then open the owner acts again; nothing executed.` }
    }
    return { ok: true, message: `Owner acts for ${state.slug} offered as a form (${choices.length} acts); nothing executes until one is chosen.`, ...(decisionId ? { decisionId } : {}) }
  }

  /** T214: a run's key among the witnessed: its goal and its run. */
  private witnessKey(state: RunState): string { return `${state.slug}\u0000${state.runId}` }

  /**
   * T214: what this engine witnessed of a run's lineage, or undefined when it
   * witnessed nothing (src/engine/lineage-store.ts). This is the gate every
   * record passes as it enters memory from disk: the lines that say who
   * launched a run and who worked it are the engine's own, never a record's,
   * because a record can be written from outside OpenCode. A run with nothing
   * witnessed has no parent here.
   */
  private witnessedOf(state: RunState): Lineage | undefined {
    const seen = this.lineage.get(this.lineageProject, state.slug, state.runId)
    if (!seen) return undefined
    this.witnessed.add(this.witnessKey(state))
    return lineageOf(seen)
  }

  /**
   * T214: the lineage a run loaded at startup carries. What this engine
   * witnessed for it, or, on first sight, the record's own, adopted and
   * journaled: the store holds nothing for a run started before it existed or
   * arrived by disk from another machine, and a lead that drives existing
   * goals keeps its standing. From then on the store is authoritative, and a
   * later edit of the record changes nothing. A forgery planted before first
   * sight is the accepted limit.
   */
  private lineageAtSight(state: RunState): Lineage | undefined {
    const sight = sightOf(this.lineage, this.lineageProject, state)
    if (sight.refused) {
      // another run of this goal is already witnessed: this record is not adopted, and that entry stays.
      // T263: what the record claimed, and was dropped, is journaled so the owner can see what was lost.
      this.store.ledger(state.slug, {
        type: "lineage-adoption-refused", source: "record", sight: "first", runId: state.runId, lock: state.lock, heldRuns: sight.refused, reason: "the store already holds another run of this goal",
        dropped: lineageFields(lineageOf(state)),
      })
      return undefined
    }
    if (sight.adopted) {
      this.store.ledger(state.slug, {
        type: "lineage-adopted", source: "record", sight: "first", kept: sight.kept, runId: state.runId, lock: state.lock,
        ...lineageFields(sight.lineage),
      })
    }
    this.witnessed.add(this.witnessKey(state))
    return sight.lineage
  }

  /** T214: record what the engine just observed of a run: a fresh start, an
   *  attach, a handoff. The engine is the lineage store's only writer. */
  private witnessLineage(state: RunState): void {
    this.witnessed.add(this.witnessKey(state))
    try {
      this.lineage.witness(this.lineageProject, { slug: state.slug, ...lineageOf(state), ...(state.lock ? { lock: state.lock } : {}), witnessedAt: Date.now(), witnessedBy: process.pid })
    } catch (error) {
      // The held record keeps its lines for as long as this engine lives. If
      // the file stays unwritten, the run has no lineage after a restart and a
      // parent act on it is refused until the lead re-links it: it fails closed.
      console.error(`[goal] lineage store not written for ${state.slug}: ${String(error).slice(0, 200)}`)
    }
  }

  /** T214: why a session's standing toward a run is unknown, with the way out. */
  private unknownStanding(run: RunState, action: string): string {
    return this.witnessed.has(this.witnessKey(run))
      ? `Refused: the acting session's ancestry could not be read, so its standing toward goal "${run.slug}" is unknown. Act from a session the host can read. Nothing changed.`
      : `Refused: this server holds no lineage for goal "${run.slug}": its record was not adopted (the ledger says why), so no session is its recorded parent here. The owner runs /goal ${action} ${run.slug} from the composer. Nothing changed.`
  }

  /** T207: the facts actRefusal judges, read from the contract and git. */
  private actFacts(state: RunState, contract: Contract | undefined, action: string, arg: string | undefined, standing: Standing): ActFacts {
    const parent = parentOf(state)
    const facts = { action, standing, slug: state.slug, ...(parent ? { parent } : {}) }
    if (!contract) return facts
    const root = this.executionRoot(contract)
    if (action === "approve" || action === "reject") {
      const id = (arg ?? "").trim().split(/\s+/)[0]?.toUpperCase()
      const criterion = contract.criteria.find((c) => c.id === id)
      return criterion ? { ...facts, criterionKind: criterion.check.kind } : facts
    }
    if (action === "bless") return { ...facts, protectedChange: true }
    if (action === "rebase") {
      const commit = resolveCommit(root, (arg ?? "").trim() || "HEAD")
      if (!commit) return facts
      const from = state.base.commit
      // A git error is unknown, and unknown is treated as a protected change.
      const files = from ? filesBetween(root, from, commit) : undefined
      const touched = files ? files.some((f) => matchesAny(f, contract.protect)) : contract.protect.length > 0
      return { ...facts, protectedChange: touched }
    }
    return facts
  }

  /** T226: the owner-act port (src/engine/owner-actions.ts); the shared maps are the same objects. */
  private get ownerActionHost(): OwnerActionHost {
    return {
      timers: this.timers,
      runs: this.runs,
      loaded: this.loaded,
      store: this.store,
      registry: this.registry,
      amendmentReviews: this.amendmentReviews,
      root: this.root,
      rootReal: this.rootReal,
      persist: (state, options) => this.persist(state, options),
      notice: (sessionID, message) => this.noticeM(sessionID, message),
      transcript: (sessionID, text) => this.transcript(sessionID, text),
      factsOf: (sessionID) => this.factsOf(sessionID),
      executionRoot: (contract) => this.executionRoot(contract),
      admit: (state, kind) => this.admit(state, kind),
      verify: (state, contract, source) => this.verify(state, contract, source),
      amendGoal: (state, confirmed) => this.amendGoal(state, confirmed),
      revertPolicyChange: (state) => this.amendmentFlow.revertPolicyChange(state),
      reviewAmendment: (sessionID, request) => this.amendmentFlow.reviewAmendment(sessionID, request),
      startAmendmentInterview: (sessionID, slug) => this.goalIntent(sessionID, `amend the check for goal ${slug}; interview me about the change, then stage a validated diff with goal_propose_amendment. Do not edit the live contract or infer acceptance.`),
      ownerWord: (state, criterion, action) => this.rememberOwnerWord(state, criterion, action),
    }
  }

  private async ownerActLocked(sessionID: string, action: Parameters<GoalApp["ownerAct"]>[1], arg?: string, expectedLock?: string, selected?: GoalSummary, act: { decided?: boolean; source?: "command" | "tool" | "rpc" | "form"; agent?: string; decider?: DeciderAct } = {}): Promise<{ ok: boolean; message: string }> {
      // T067: the complete decision's "start the next goal" dispatches the
      // write-goal interview right here — the owner picks the next goal from
      // the dialog instead of typing /goal new.
      if (action === "start-next") {
        await this.ctx.session.prompt({ sessionID, text: `Start the next goal: interview the owner for what they want done next (the write-goal skill guides the frontier rounds; no draft exists yet).`, skills: [{ id: "write-goal" }] } as any).catch(() => {})
        return { ok: true, message: "Dispatched the write-goal interview — the next question lands in this session." }
      }
      // T070: "Decompose with CLEO" was a dead-end guidance row at the
      // complete decision — picking it only toasted. It is a real act now:
      // the decomposition prompt lands in THIS session, and the next turn
      // files the completed goal's follow-ups as CLEO tasks.
      if (action === "decompose") {
        const state0 = this.runs.get(sessionID)
        const slug = state0?.slug ?? (arg ?? "").trim()
        const cleo = await cleoFacts(this.root, defaultRunner)
        if (!cleo) return { ok: false, message: "No .cleo workspace in this project — install CLEO first, then Decompose works as an act." }
        if (!slug) return { ok: false, message: "Which goal? /goal decompose <slug> (or run it from the goal's session)." }
        this.store.ledger(slug, { type: "decompose-dispatched", by: "owner", from: sessionID })
        await this.ctx.session
          .prompt({
            sessionID,
            text: [
              // T204: the folder THIS goal lives in — the active store, or the
              // legacy one for a pre-flip goal that stays readable in place.
              `CLEO-DECOMPOSE the goal "${slug}": read ${relative(this.root, this.store.locate(slug)).split(sep).join("/")}/ (the latest summary under evidence/, the ledger, and goal.yaml) and decompose the follow-ups into CLEO tasks.`,
              "For each follow-up (the summary's Follow-ups section, any discussed-but-unproven plan steps, and the non-goals the owner may want next): run `cleo add --type task --title <summary> --acceptance <how to prove it>` (plus `--parent <epic>` when the board has one), then link related tasks with `cleo relates add` where order matters.",
              "The goal folder is owner-owned history — read it, never edit it. Report the filed task ids when done.",
            ].join("\n"),
          } as any)
          .catch(() => {})
        return { ok: true, message: `Dispatched the CLEO decomposition of "${slug}" — the next turn files the follow-ups as tasks.` }
      }
      // T188: a store migration is a project-level move, not a per-run
      // transition. The native review is bound to the exact plan digest, and
      // the move copies only what that review listed. It runs before goal
      // resolution because the folders it moves are history, not this run.
      if (action === "migrate") return migrateStoreLocked({ root: this.root, roots: this.store.roots }, (arg ?? "").trim())
      // T060: the start picker's dialog dispatches act "start" with the slug
      // as arg — the standard start path, in THIS session. startGoalLocked,
      // not startGoal: ownerAct already holds the queue (not reentrant).
      if (action === "start") {
        const slug = selected?.slug ?? (arg ?? "").trim().split(/\s+/)[0]
        if (!slug) return { ok: false, message: "Which goal? /goal start with no argument opens the picker." }
        const message = await this.startGoalLocked(sessionID, slug, "command", { expectedLock })
        return { ok: message.startsWith('Goal "'), message }
      }
      // T049: attach pulls a live goal into THIS session so every surface
      // (palette, card, panel, /goal commands) works here. The run keeps its
      // ledger, evidence and progress; only the owning session moves.
      if (action === "attach") {
        const currentHere = this.runs.get(sessionID)
        if (currentHere && !isTerminal(currentHere.status)) return { ok: false, message: `This session already has goal "${currentHere.slug}" (${currentHere.status}). Abort it first with /goal abort.` }
        const slug = selected?.slug ?? (arg ?? "").trim().split(/\s+/)[0]
        if (!slug) {
          const attachable = this.list().filter((g) => g.attachable)
          return { ok: false, message: attachable.length ? `Which goal? ${attachable.map((g) => `${g.slug} (${g.status})`).join(", ")} — /goal attach <slug>` : `No attachable goal: none is live in ${this.store.roots.goalsRel}/.` }
        }
        const target = [...this.runs.values()].find((r) => r.slug === slug && !isTerminal(r.status))
        if (!target) return { ok: false, message: `No live goal "${slug}" here. /goal list shows what exists.` }
        if (this.amendmentReviews.all().some((p) => p.slug === target.slug && ["pending", "interrupted", "executing"].includes(p.status))) return { ok: false, message: "Resolve the selected goal's staged amendment before moving its owning session." }
        if (isActive(target.status)) return { ok: false, message: `"${slug}" is ${target.status} mid-turn; wait for the turn to end (or pause it from the goal's session), then attach.` }
        const from = target.sessionID
        this.amendmentFlow.invalidateOldDecision(target, "goal ownership attached into a different session")
        this.runs.delete(from)
        const timer = this.timers.get(from)
        if (timer) {
          this.timers.delete(from)
          this.timers.set(sessionID, timer)
        }
        const note = this.notes.get(from)
        if (note) {
          this.notes.delete(from)
          this.notes.set(sessionID, note)
        }
        target.sessionID = sessionID
        // T207: a session that ran this goal stays its worker after it moves.
        target.workers = [...new Set([...(target.workers ?? []), from])].filter((s) => s !== sessionID)
        this.runs.set(sessionID, target)
        this.witnessLineage(target)
        this.persist(target, { announce: [{ type: "attached", from, to: sessionID, by: "owner" }] })
        this.noticeM(sessionID, M.attached(target.title, target.status))
        await this.transcript(sessionID, `◎ owner attached the goal "${target.title}" (${target.status}) to this session. It continues here from now on — re-read the contract and run.json before acting.`)
        this.emitUpdate(target)
        return { ok: true, message: `Goal "${target.slug}" attached to this session (${target.status}).` }
      }
       let state = selected ? runOf(this.reads, selected.slug, selected.runId) : this.stateFor(sessionID)
       if (selected && !state) return { ok: false, message: "The selected goal has no live run to manage." }
      // T173: an owner action may have resolved the generation from disk (a
      // hot-load never witnessed it). Mirror it only now, after the action's
      // own guards, so the continuation and hooks share one object.
      // T214: a record resolved from disk already carries the engine's own
      // lineage lines and none of its own (Store.readRun), so a forged parent
      // is neither believed nor written back by this act.
      if (state && !adopt(this.runs, state) && this.runs.get(state.sessionID)?.runId !== state.runId)
        return { ok: false, message: `Session ${state.sessionID} already owns a different live goal; nothing executed.` }
      if (!state) {
        // T049: goals escape their session, so with no goal here the target is
        // inferred before the owner is asked for a slug (T194): the goal the
        // owner names, else the unique goal this session has a recorded stake
        // in that needs the owner, else the project's unique live goal. A
        // refusal names only this session's candidates.
        const live = [...this.runs.values()].filter((r) => !isTerminal(r.status))
        const target = resolveOwnerTarget({ action, arg, live, owned: this.ownedSlugs(sessionID, live), known: new Set([...this.store.slugs(), ...this.store.archivedSlugs()]) })
        if ("state" in target) { state = target.state; arg = target.arg }
        else if (target.refusal === "not-live") return { ok: false, message: `No live goal "${target.slug}". Live goal(s): ${live.map((r) => r.slug).join(", ") || "none"}.` }
        else if (!live.length) return { ok: false, message: "No goal in this session. Start one with /goal start <slug> or write one with /goal new <what you want>." }
        else return { ok: false, message: ownerTargetRefusal(action, target.owned, target.waiting, live.length) }
      }
      const refused = await ownerActionGuard(this.ownerActionHost, { sessionID, action, arg, state })
      if (refused) return refused
      const contract = this.contractOf(state)
      // T207: separation of duties for the agent surface. The worker model
      // reaches a goal only through tools, so a TOOL act from the worker (or
      // anything it spawned) never judges its own goal, and a tool act from
      // the lineage above it signs off kind:human criteria only and never
      // accepts a protected change. A typed /goal command (the composer), an
      // RPC act (the TUI and owner surface) and a native decision the host
      // bound and reserved keep the shipped owner flow, audited.
      const run = state
      const typed = act.source !== "tool"
      const standing = isSensitive(action) || act.source === "tool" ? await this.standingIn(run, sessionID) : "outside"
      const verdictId = (arg ?? "").trim().split(/\s+/)[0]?.toUpperCase()
      const unknownCriterion = (action === "approve" || action === "reject") && !contract?.criteria.some((c) => c.id === verdictId)
      // T197: the contract may delegate rebase and bless to a non-worker lead.
      // A delegated tool act from the parent, a lead above it, or a session
      // outside the lineage runs when every protected-path commit in its range
      // has the GitHub proof (merged on the pinned default branch through a PR
      // reviewed from outside the lineage), and is journaled with the
      // delegation it used. The worker and its descendants are refused by
      // actRefusal before delegation.
      let delegation: Record<string, unknown> | undefined
      if (isSensitive(action) && !act.decided && !typed && !unknownCriterion) {
        const facts = standing === "unknown" ? undefined : this.actFacts(run, contract, action, arg, standing)
        let refusal = !facts ? this.unknownStanding(run, action) : actRefusal(facts)
        let judged: unknown
        const lineageLead = (standing === "parent" || standing === "ancestor") && !!facts?.protectedChange
        const lead = standing === "outside" || lineageLead
        const delegated = !!contract && isDelegable(action) && !!contract.autonomy.delegate?.includes(action)
        let entry = "autonomy.delegate"
        if (facts && lead && act.source === "tool" && contract && isDelegable(action) && (delegated || lineageLead)) {
          // T216: a lineage lead with no delegation may still act over a
          // protected change on the GitHub proof alone (reviewedDecision).
          const record = this.attr.read(run.runId)
          const range = this.delegationRange(run, contract, action, arg)
          const commits = range.known ? await this.withGithubProof(run, contract, record, range) : range.commits
          const known = { known: range.known, ...(range.why ? { why: range.why } : {}) }
          const decision = delegated
            ? delegationDecision({ action, delegate: contract.autonomy.delegate, standing, slug: run.slug, commits, range: known })
            : reviewedDecision({ action, standing, slug: run.slug, commits, range: known })
          if (!delegated) entry = "github-review"
          if (decision?.allowed) {
            refusal = undefined
            delegation = { class: action, entry, lock: run.lock, standing, ...(range.from ? { from: range.from } : {}), ...(range.to ? { to: range.to } : {}), commits: decision.judged }
          } else if (decision) {
            refusal = decision.reason
            judged = decision.judged
          }
        }
        if (refusal) {
          this.store.ledger(run.slug, { type: "lineage-refused", action, actorSessionID: sessionID, ...(act.agent ? { agent: act.agent } : {}), standing, source: act.source ?? "rpc", authority: "guardrail", runId: run.runId, lock: run.lock, ...(arg ? { arg } : {}), ...(judged ? { delegation: { class: action, entry, refused: true, commits: judged } } : {}) })
          return { ok: false, message: refusal }
        }
      }
      const ownerSurface = typed && isSensitive(action) && (standing === "worker" || standing === "descendant")
      // T297: an abort or an archive the internal decider judged routine (manageGoal's decided retire).
      // Only those two acts ever run on a decider's word: every sensitive act keeps each check above,
      // which is keyed on isSensitive(action) and never consults act.decider.
      const deciderAct = act.decider && isRetireAction(action) ? act.decider : undefined
      const parentAct = (ok?: boolean) => {
        const base = { action, actorSessionID: sessionID, ...(act.agent ? { agent: act.agent } : {}), source: act.source ?? "rpc", authority: "guardrail",
          runId: run.runId, lock: run.lock, ...(arg ? { arg } : {}), ...(ok === undefined ? {} : { ok }) }
        if (deciderAct) this.store.ledger(run.slug, { type: "authority-act", ...base, authority: "decider", standing: deciderAct.standing, decider: deciderAct.decider, decisionId: deciderAct.decisionId, confidence: deciderAct.confidence })
        else if (standing === "parent" || standing === "ancestor") this.store.ledger(run.slug, { type: "parent-act", ...base, standing, parentOf: run.sessionID, ...(delegation ? { delegation } : {}) })
        else if (ownerSurface) this.store.ledger(run.slug, { type: "authority-act", ...base, standing: act.source === "command" ? "worker-session-typed" : act.source === "form" ? "worker-session-form" : "worker-session-rpc" })
        else if (delegation) this.store.ledger(run.slug, { type: "authority-act", ...base, standing: "delegate", delegation })
      }
      // An archive moves the folder, so its receipt is written before the move.
      if (action === "archive") parentAct()
      const result = await applyOwnerAction(this.ownerActionHost, { sessionID, action, arg, state: run, contract, delegation, ...(deciderAct ? { decider: deciderAct } : {}) })
      if (action !== "archive") parentAct(result.ok)
      // T197: a bless or rebase settles the committed-change review it answered.
      if (result.ok && (action === "bless" || action === "rebase") && contract) this.settleProtectedReviews(run, contract)
      return result
  }

  // ───────────────────────────── registrations

  /** Read from THIS plugin's server/location, never the shell's unrelated
   * shared service. Pin bytes captured at setup rather than trusting a
   * version label, or whichever cache folder has the newest timestamp. */
  private async provenance(sessionID?: string): Promise<RuntimeProvenance> {
    const listed: any = await this.ctx.plugin.list({ location: { directory: this.root } } as any)
    const entries = Array.isArray(listed) ? listed : listed?.data ?? []
    const entry = entries.find((p: any) => p.id === "open-goal" || p.id === "opencode-goal")
    const source = entry?.source ?? { type: "unknown" }
    const state = sessionID ? this.stateFor(sessionID) : undefined
    const result: RuntimeProvenance = {
      schema: "opencode-goal/provenance/v1", serverPID: process.pid,
      openCodeVersion: this.ctx.app.version, location: this.root,
      packageRoot: this.packageRoot,
      packageVersion: this.packageVersion,
      capturedAt: this.capturedAt, observedAt: Date.now(),
      source: { type: source.type, ...(source.target ? { target: source.target } : {}), ...(source.version ? { version: source.version } : {}), ...(source.outdated !== undefined ? { outdated: source.outdated } : {}) },
      artifacts: this.artifacts,
      status: entry?.state?.status ?? "unknown",
      features: { server: entry?.features?.server === true, tui: entry?.features?.tui === true, rpc: entry?.features?.rpc === true },
      ...(state ? { sessionID: state.sessionID, runId: state.runId, lock: state.lock, ...(state.harness ? { harness: state.harness } : {}) } : {}),
    }
    // T115: this is a READ-ONLY probe. It returns the runtime identity and
    // writes NOTHING under .opencode/goals, so no read can look like an agent
    // hand-edit. The host records the evidence itself during verification
    // (verify() → recordProvenance), where a write is expected and owned.
    return result
  }

  private async scopedVerifierAgent(roots: string[]): Promise<string> {
    const name = `${this.options.verifierAgent}-${createHash("sha256").update(roots.join("\n")).digest("hex").slice(0, 10)}`
    if (this.scopedVerifierAgents.has(name)) return name
    const variants = (root: string) => { const plain = root.replace(/^\/private(?=\/(?:var|tmp)\/)/, ""); return /^\/(?:var|tmp)\//.test(plain) ? [plain, `/private${plain}`] : [root] }
    this.registrations.push(await this.ctx.agent.transform((editor: any) => {
      editor.update(name, (agent: any) => {
        agent.name = "Goal verifier (scoped)"
        agent.description = "Independent read-only verifier with owner-listed extra read roots."
        readOnlyVerifier(agent)
        for (const entry of roots.flatMap((root) => variants(root).flatMap((path) => [
          { action: "external_directory", resource: path, effect: "allow" },
          { action: "external_directory", resource: `${path}/*`, effect: "allow" },
        ]))) grant(agent.permissions, entry)
      })
    }))
    this.scopedVerifierAgents.add(name)
    return name
  }

  private async registerAgents() {
    const name = this.options.verifierAgent
    this.registrations.push(
      await this.ctx.agent.transform((editor: any) => {
        editor.update(name, (agent: any) => {
          agent.name = "Goal verifier"
          agent.description = "Independent read-only verifier for goal completion claims."
          readOnlyVerifier(agent)
        })
        for (const agent of editor.list()) {
          if (String(agent.id) === name || String(agent.id).startsWith(`${name}-`)) continue
          editor.update(String(agent.id), (item: any) => grant(item.permissions, { action: "goal_verdict", resource: "*", effect: "deny" }))
        }
      }),
    )
  }

  private async registerSkill() {
    const path = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills", "write-goal", "SKILL.md")
    if (!existsSync(path)) return
    const raw = readFileSync(path, "utf8")
    const front = /^---\n([\s\S]*?)\n---\n?/.exec(raw)
    const meta = front ? ((Bun as any).YAML.parse(front[1]) ?? {}) : {}
    const content = front ? raw.slice(front[0].length) : raw
    this.registrations.push(
      await this.ctx.skill.transform((editor: any) => {
        if (editor.get("write-goal")) return
        editor.add({ id: "write-goal", name: String(meta.name ?? "write-goal"), description: String(meta.description ?? "Write a goal contract for goal mode."), path, content })
      }),
    )
  }

  private async registerCommand() {
    this.registrations.push(
      await this.ctx.command.transform((editor: any) => {
        editor.add({
          name: "goal",
          description: "Goal mode: /goal new <what you want> · start <slug> · status · pause · resume · verify · abort · approve <C#> · list",
          execute: async ({ sessionID, prompt }: any) => {
            const text = String(prompt?.text ?? "").trim()
            await this.command(sessionID, text)
          },
        })
      }),
    )
  }

  async command(sessionID: string, text: string) {
    const known = [...this.store.slugs(), ...this.store.archivedSlugs()]
    if (!directGoalCommand(text, known)) return this.goalIntent(sessionID, text)
    const [head = "", ...rest] = text.split(/\s+/)
    const arg = rest.join(" ").trim()
    const sub = head.toLowerCase()
    // T069: acknowledge + defer while a turn or form holds the session
    if (this.deferIfHeld(sessionID, text, sub)) return
    // Results go to the TUI as notices, never into the transcript: a synthetic
    // message here would land inside the turn the command just started.
    const say = async (message: string, level: "info" | "success" | "warning" | "error" = "info") => this.notice(sessionID, message, level)
    switch (sub) {
      case "status": {
        const state = this.stateFor(sessionID)
        if (!state) return say(listText(this.list()) || "No goal in this session. /goal new <what you want> writes one; /goal start <slug> runs an existing one.")
        // T171 — a contract with a cleo block also shows the read-only rollup.
        const rollup = await cleoRollupFor(this.contractOf(state), state)
        const view = this.view(state)
        void this.rpc?.events.emit("notice", { sessionID, level: "info", text: view ? statusText(view, rollup) : `${state.slug}: ${state.status}`, panel: true }).catch(() => {})
        return
      }
      case "list": {
        const archived = this.registry.list().filter((g) => g.project === this.rootReal && g.archived)
        const live = listText(this.list()) || `No live goals in ${this.store.roots.goalsRel}/.`
        const all = arg.toLowerCase() === "all"
        const archivedText = all
          ? archived.map((g) => `${g.slug} — archived (${g.status})`).join("\n")
          : archived.length
            ? `${archived.length} archived goal(s): ${archived.map((g) => g.slug).join(", ")} (/goal list all)`
            : ""
        return say([live, archivedText].filter(Boolean).join("\n"))
      }
      case "migrate": {
        // T188: the dry run prints the plan and writes nothing; `confirm`
        // offers the native owner decision that performs the reviewed move.
        const result = await this.migrateStore(sessionID, arg === "confirm")
        if ("dryRun" in result) return say(describeMigrationPlan(result), "info")
        return say(result.message, result.ok ? "success" : "warning")
      }
      case "reload":
      case "reconcile": {        // T173: the explicit, supported reconcile. A hot-load can leave a
        // pre-existing session without its surface or with stale memory; this
        // re-announces the surface and mirrors disk without a service restart.
        return say(await this.reconcile(sessionID), "success")
      }
      case "new":
      case "write": {
        if (!arg) return this.goalIntent(sessionID, "")
        // T033: admission probe before the interview — exact existence and
        // ranked similarity over live + archived goals, prepended for the
        // write-goal interview to surface as owner options.
        const candidates = [
          ...this.store.slugs().map((slug) => {
            const runState = this.store.readRun(slug)
            const read = this.store.readContract(slug)
            return { slug, title: runState?.title ?? read?.contract?.title ?? slug, ...(runState ? { status: runState.status } : {}) }
          }),
          ...this.store.archivedSlugs().map((slug) => {
            const read = this.store.readContract(slug)
            return { slug, title: read?.contract?.title ?? slug, status: "archived", archived: true as const }
          }),
          ...this.registry.list().filter((g) => g.project === this.rootReal).map((g) => ({ slug: g.slug, title: g.title, ...(g.status ? { status: g.status } : {}), ...(g.archived ? { archived: true as const } : {}) })),
        ]
        const deduped = [...new Map(candidates.map((c) => [c.slug, c])).values()]
        const slugHint = arg.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64)
        const note = admissionNote(arg, slugHint, deduped)
        // T168: the /goal new entry point uses the one shared interview engine.
        // It sees the project inventory before asking, so an existing goal is
        // continued or optimized rather than duplicated.
        const engine = "Before asking anything, call goal_interview with the owner's words (and the named goal, if any). It returns mode new/continue/optimize and ONLY the decisions still open; follow its directive and never re-ask what an existing contract answers."
        const first = [arg, engine, note].filter(Boolean).join("\n\n")
        await this.ctx.session.prompt({ sessionID, text: first, skills: [{ id: "write-goal" }] } as any)
        return
      }
      case "start": {
        if (!arg) {
          // T060: no-arg /goal start used to be a dead usage line; it now
          // opens the startable-goal picker — a keyboard-selectable dialog
          // (the T050 decision machinery) wired to the start path via
          // act "start". Startable = contract here, not archived, no live
          // run anywhere (starting a goal another session owns is refused).
          const startable = this.store.slugs()
            .filter((slug) => {
              const live = [...this.runs.values()].some((r) => r.slug === slug && !isTerminal(r.status))
              if (live) return false
              const saved = this.store.readRun(slug)
              return !saved || isTerminal(saved.status)
            })
            .map((slug) => {
              const read = this.store.readContract(slug)
              const valid = Boolean(read?.contract) && read!.issues.every((i) => i.level !== "error")
              // T061: drafts order by priority then the goal.yaml mtime.
              let updatedAt = 0
              try {
                // T204: the contract lives in the store this project resolved.
                updatedAt = statSync(this.store.contractPath(slug)).mtimeMs
              } catch {}
              return { slug, title: read?.contract?.title ?? slug, valid: valid as boolean, priority: read?.contract?.priority as "low" | "medium" | "high" | undefined, updatedAt }
            })
            .sort((a, b) => byPriorityThenRecency(a, b))
          if (!startable.length) {
            this.decide(sessionID, "(none)", "start-picker", M.startPickerEmpty(this.store.slugs().length))
            return say(`No startable goal — /goal new <what you want done> writes one.`, "warning")
          }
          this.decide(sessionID, "(picker)", "start-picker", M.startPicker(startable))
          return say(startable.map((g) => `${g.slug}${g.priority ? ` [${g.priority}]` : ""} — ${g.title}${g.valid ? "" : " (validation problems)"}`).join("\n"), "info")
        }
        const tokens = arg.split(/\s+/)
        const slug0 = tokens[0]!
        const acknowledgeSupersede = tokens.includes("acknowledge-supersede")
        if (!this.store.slugs().includes(slug0) && this.store.archivedSlugs().includes(slug0))
          return say(`"${slug0}" exists, archived at .opencode/goals-archive/${slug0}/ (history intact; it WAS a goal here). Move it back or write a superseding goal.`, "warning")
        // T059: start clean — the engine opens a NEW session owned by the
        // goal, pins the run to it and prompts the kickoff there. Nothing
        // clears the current session (no such API exists); it stays untouched.
        if (tokens.includes("fresh") && this.store.slugs().includes(slug0)) {
          const message = await this.startClean(sessionID, slug0)
          return say(message, message.startsWith("Started") ? "success" : "error")
        }
        const message = await this.startGoal(sessionID, slug0, "command", { acknowledgeSupersede })
        return say(message, message.startsWith("Goal \"") ? "success" : "error")
      }
      case "validate": {
        const slug = arg.split(/\s+/)[0]
        if (!slug) return say("Usage: /goal validate <slug>", "warning")
        const read = this.store.readContract(slug)
        return say(read ? formatIssues(read.issues) : `no goal named ${slug}`, read?.contract ? "success" : "error")
      }
      case "pause":
      case "resume":
      case "abort":
      case "verify":
      case "approve":
      case "reject":
      case "amend":
      case "archive":
      case "attach":
      case "revert":
      case "rebase":
      case "bless":
      case "decompose": {
        const result = await this.ownerAct(sessionID, sub as any, arg, "dialog", undefined, "command")
        return say(result.message, result.ok ? "success" : "error")
      }
      case "cleo": {
        const parts = arg.trim().split(/\s+/).filter(Boolean)
        const what = (parts[0] ?? "").toLowerCase()
        const health = await cleoHealth(this.root, defaultRunner)
        if (!what) return say(cleoHealthReport(health))
        if (what === "install" || what === "init") {
          if (health.state === "initialized") return say(`CLEO is already initialized in this project — there is nothing to ${what}. /goal cleo re-checks.`)
          if (what === "init" && health.state === "cli-absent") return say(`Cannot initialize: the cleo CLI is not on PATH. Run /goal cleo install first, or install it yourself: ${CLEO_INSTALL_COMMAND}`, "warning")
          const command = what === "install" ? CLEO_INSTALL_COMMAND : CLEO_INIT_COMMAND
          const result = await runShell(command, this.root, 600)
          const after = await cleoHealth(this.root, defaultRunner)
          const detail = (result.stderr || result.stdout).trim().split("\n").slice(-6).join("\n")
          return say([`Ran on your explicit choice: ${command}`, `exit ${result.exit}${result.timedOut ? " (timed out)" : ""}`, after.detail, detail].filter(Boolean).join("\n"), result.exit === 0 ? "success" : "error")
        }
        if (what === "rollup") {
          // T171 — read-only; never writes and never invents a status.
          const slug = parts[1]
          const state = slug ? ([...this.runs.values()].find((r) => r.slug === slug) ?? this.store.readRun(slug)) : this.stateFor(sessionID)
          if (!state) return say(slug ? `No goal "${slug}" here.` : "No goal in this session. /goal start <slug> runs one.", "warning")
          const rollup = await cleoRollupFor(this.contractOf(state), state)
          return say(rollup ? cleoRollupReport(rollup) : `${state.slug} has no cleo saga/epics/tasks in its contract, so there is nothing to roll up.`, rollup ? "info" : "warning")
        }
        if (what === "sync") {
          const rest = parts.slice(1)
          // T### links a task; T###@<sha> supplies the implementing commit for a
          // legacy task no commit message names (the case that defeated the
          // manual pass).
          const refs = rest.filter((p) => /^[A-Z]{1,4}\d+(?:@[0-9a-f]{4,40})?$/.test(p))
          const taskIds = refs.map((r) => r.split("@")[0]!)
          const commitByTask: Record<string, string> = {}
          for (const r of refs) { const [id, sha] = r.split("@"); if (id && sha) commitByTask[id] = sha }
          const slugHint = rest.find((p) => !refs.includes(p))
          const state = slugHint ? [...this.runs.values()].find((r) => r.slug === slugHint && !isTerminal(r.status)) ?? this.store.readRun(slugHint) : this.runs.get(sessionID)
          const contract = state ? this.contractOf(state) : undefined
          const links = new Map((contract?.cleo?.tasks ?? []).map((t) => [t.id, cleoLinkFor(contract, t)] as const))
          const tasks = taskIds.length ? taskIds : [...links.keys()]
          if (!tasks.length) {
            const subjects = (await gitText(this.root, ["log", "--format=%s", "-n", "200"])).split("\n").filter(Boolean)
            const suggestions = suggestLinkedTasks(subjects)
            return say([`Which CLEO tasks? /goal cleo sync <slug> T123[ @sha] … — or name them in the goal's cleo.tasks block.`, suggestions.length ? `This project's commits reference: ${suggestions.join(", ")}` : "No commit here references a CLEO task id."].join("\n"), "warning")
          }
          const outcomes = await runCleoBridge({ root: this.root, tasks, links, commitByTask })
          return say(bridgeReport(outcomes), outcomes.every((o) => o.completed) ? "success" : "error")
        }
        return say("Usage: /goal cleo [install|init|sync [<slug>] [T### …]|rollup [<slug>]]", "warning")
      }
      case "help":
        return say(goalHelp({
          version: `v${this.packageVersion}`,
          goalsRel: this.store.roots.goalsRel,
          archiveRel: this.store.roots.archiveRel,
          legacyGoalsRel: this.store.roots.legacy.goalsRel,
          legacyArchiveRel: this.store.roots.legacy.archiveRel,
        }), "info")
      default:
        // Anything else is a request to write a goal from these words.
        await this.ctx.session.prompt({ sessionID, text, skills: [{ id: "write-goal" }] } as any)
    }
  }

  private async goalIntent(sessionID: string, text: string) {
    const state = this.stateFor(sessionID)
    const inventory = this.list().map((g) => ({ slug: g.slug, title: g.title, status: g.status, sessionID: g.sessionID }))
    const prompt = [
      "Goal entry — interpret the owner's intent, not merely the first word.",
      text ? `Owner's original words: ${JSON.stringify(text)}` : "No idea was supplied. Ask with native selectable options whether to create a goal or manage an existing goal, then ask for the idea if creating.",
      `Current session goal: ${state ? `${state.slug} (${state.status})` : "none"}. Project inventory: ${JSON.stringify(inventory)}`,
      "Before asking anything, call goal_interview with the owner's words (and a target when they named an existing goal). It returns the mode (new, continue, optimize), every decision the existing contract already answers, and ONLY the open ones. Follow its directive: continue resumes/repairs the existing run; optimize stages goal_propose_amendment on its exact run/lock and never writes a second goal.",
      "For a new idea, use the write-goal interview, validate and review the exact contract, then prepare a host-bound launch decision. For an existing goal request, resolve the target explicitly and use guarded typed goal operations; ask only for a genuine decision or unresolved target. For amendments, read the selected goal's current contract and run lock, then call goal_propose_amendment with the replacement YAML and rationale. Resolve actual owner chat accept/reject/revision with goal_resolve_amendment for the exact pending decisionId; the host fetches and consumes genuine consent once. Never invent a sidebar Accept, ask for manual goal commands, hand-edit a live contract, or treat review restoration as acceptance.",
      "Preserve the original words in intent.verbatim. Never execute this text as a shell command. A fresh start means a new session; the original history is not cleared.",
    ].join("\n")
    await this.ctx.session.prompt({ sessionID, text: prompt, skills: [{ id: "write-goal" }], metadata: { goal: { kind: "owner-intent" } } } as any)
  }

  list(): GoalSummary[] {
    return projectInventory(this.store, this.runs.values(), { launches: this.launches.all() })
  }

  /** One goal's full inventory record, with its criteria/constraints details. */
  private async goalDetails(key: string): Promise<GoalSummary | null> {
    return (await this.withSessionMetadata(projectInventory(this.store, this.runs.values(), { detailsForKey: key, launches: this.launches.all() }).filter((g) => g.key === key)))[0] ?? null
  }

  private async withSessionMetadata(rows: GoalSummary[]): Promise<GoalSummary[]> {
    // Read metadata from THIS connected server. A configured agent in YAML
    // is not proof of the agent actually attached to the recorded session.
    const info = new Map<string, any>()
    for (const sessionID of new Set(rows.flatMap((g) => g.sessionID ? [g.sessionID] : []))) {
      try { info.set(sessionID, await this.ctx.session.get({ sessionID } as any)) }
      catch (error: any) { info.set(sessionID, { unavailable: true, missing: /not.found/i.test(String(error?.type ?? error?.message ?? error)) }) }
    }
    return rows.map((row): GoalSummary => {
      if (!row.sessionID) return row
      const got = info.get(row.sessionID), session = got?.data ?? got
      if (!session || session.unavailable) return { ...row, sessionState: session?.missing ? "missing" : "unknown" }
      const directory = session.location?.directory
      const sessionState = typeof directory === "string" ? canonical(directory) === this.rootReal ? "present" : "elsewhere" : "unknown"
      return { ...row, sessionState, ...(typeof session.agent === "string" ? { agent: session.agent } : {}), ...(typeof session.title === "string" ? { sessionTitle: session.title } : {}) }
    })
  }

  // ───────────────────────────── store migration (T188)

  /**
   * T188: the goal-side migration surface.
   *
   * Without `confirm` this is the `ocg migrate` dry run: it returns the plan
   * and writes nothing. With `confirm` it offers a NATIVE owner decision bound
   * to the exact plan digest; only the owner's form answer (the same authority
   * path as pause/resume/amend) executes the copy. A worker tool call can
   * never supply that confirmation.
   */
  private async migrateStore(sessionID: string, confirm: boolean) {
    return this.serial(async () => {
      const planned = storeMigrationPlan(this.approvalStore)
      if ("refusal" in planned) return { ok: false, actionExecuted: false, message: planned.refusal }
      const { plan } = planned
      if (!confirm) return plan
      if (!plan.totals.migratable)
        return { ok: false, actionExecuted: false, plan,
          message: `Nothing is migratable${plan.goals.length ? `: ${plan.goals.map((goal) => `${goal.slug} (${goal.reason ?? "not migratable"})`).join(", ")}` : ": the legacy store holds no goal folders"}. Nothing moved.` }
      // T325: this session's current run (an ended run whose goal was restarted elsewhere is not it), else a live one.
      const state = this.stateFor(sessionID) ?? [...this.runs.values()].find((run) => !isTerminal(run.status))
      if (!state)
        return { ok: false, actionExecuted: false,
          message: "Open this project's goal (or start one) so the migration review is bound to a real generation; nothing moved." }
      const digest = migrationPlanDigest(plan)
      const existing = this.decisions.all(sessionID).find((p) => ["pending", "interrupted"].includes(p.status) && !reviewExpired(p)
        && p.kind === "owner-operation" && p.extra.migrationDigest === digest
        && p.message.choices.some((c) => c.act === "migrate"))
      if (existing) {
        this.publishDecision(existing)
        if (existing.status === "pending") void this.askDecisionForm(sessionID, existing.slug, existing.kind, existing.id, existing.message)
        return { ok: true, pending: true, decisionId: existing.id, plan,
          message: "The exact migration review is already pending in the Composer; no second review or move was created." }
      }
      this.decide(sessionID, state.slug, "owner-operation", M.storeMigration(plan, digest), { targetKey: targetOf(state).key, migrationDigest: digest, raisedBy: "owner" }, "migrate", state)
      const decisionId = this.pendingDecisions.get(sessionID)?.id
      return { ok: true, pending: true, decisionId, plan,
        message: `Native migration review offered: ${plan.totals.migratable} goal folder(s) from ${plan.source.goals}/ into ${plan.target.goals}/. Nothing moved until the owner answers.` }
    })
  }

  private async manageGoal(sessionID: string, action: ManageAction, target: GoalTarget, forceReview = false, commit?: string, extra: { arg?: string; agent?: string } = {}) {
    return this.serial(async () => {
      if (!/^[a-f0-9]{64}$/.test(target.lock)) return { ok: false, message: "Invalid target lock; nothing executed." }
      try {
        const actor: any = await this.ctx.session.get({ sessionID } as any)
        if (canonical((actor?.data ?? actor)?.location?.directory ?? "") !== this.rootReal) return { ok: false, message: "The managing session is not in this project; nothing executed." }
      } catch { return { ok: false, message: "The managing session is unavailable; nothing executed." } }
      const selected = this.list().find((g) => g.key === target.key)
      const missing = selected ? (["runId", "sessionID"] as const).filter((field) => selected[field] !== undefined && target[field] === undefined) : []
      if (missing.length) return { ok: false, actionExecuted: false,
        message: `Missing target identity: ${missing.join(", ")}. Supply the complete key/runId/lock/sessionID from fresh goal_inventory; nothing executed.` }
      if (!selected || selected.lock !== target.lock || selected.runId !== target.runId || selected.sessionID !== target.sessionID)
        return { ok: false, actionExecuted: false, ...(selected ? { target: { key: selected.key, runId: selected.runId, sessionID: selected.sessionID, lock: selected.lock } } : {}),
          message: `Selected goal identity changed; the goal is a NEW generation since the tuple you passed${selected?.runId === target.runId ? ` (lock ${target.lock.slice(0, 12)} → ${String(selected?.lock).slice(0, 12)})` : ""}. The goal KEY is live:<slug>:<runId>, not the bare slug. Retry goal_manage with the refreshed target above, or read it from goal_status.` }
      if (!selected.valid || selected.archived || !selected.runId) {
        // T106: a goal whose only fault is that the disk differs from its lock
        // is not "read-only"; the divergence has exactly one supported fix and
        // it must be named here instead of a generic refusal.
        const liveGoal = [...this.runs.values()].find((s) => s.slug === selected.slug && !isTerminal(s.status))
        const divergent = liveGoal && divergenceOf(this.store, liveGoal)
        if (liveGoal && divergent)
          return { ok: false, actionExecuted: false, target: targetOf(liveGoal), message: `${divergenceRefusal(liveGoal, divergent)} No ${action} was executed.` }
        // T163/D9 repair: the locked bytes themselves may fail the CURRENT
        // validator even though the disk was never edited (a generation locked
        // by an older, laxer parser). That is not a read-only draft and not a
        // divergence; name the invalid key and the one supported fix.
        if (liveGoal) {
          const disk = this.store.readContract(liveGoal.slug)
          if (disk && disk.lock === liveGoal.lock && !disk.contract)
            return { ok: false, actionExecuted: false, target: targetOf(liveGoal),
              message: `The locked contract of "${liveGoal.slug}" is invalid under this plugin version, so no ${action} can run:\n${formatIssues(disk.issues)}\nThe disk bytes ARE the locked generation (SHA256 ${liveGoal.lock.slice(0, 12)}…), so there is nothing to recover. Fix only the named key(s) and stage a validated replacement with goal_propose_amendment {"slug":"${liveGoal.slug}","expectedLock":"${liveGoal.lock}","yaml":"<full corrected goal.yaml>"}; the owner reviews and accepts it, which re-locks the run. No hand-edit and no ${action} was executed.` }
        }
        return { ok: false, message: "This selected goal is read-only (draft, archived or invalid); review/launch a valid draft instead." }
      }
      const state = selected ? runOf(this.reads, selected.slug, selected.runId) : this.stateFor(sessionID)
      if (!state) return { ok: false, message: "The selected run is unavailable; no other goal was used as a fallback." }
      // T183/T207: a tool call may rebase, bless, approve or reject only from
      // the goal's host-recorded parent or a lead above it. A worker could
      // otherwise launder its own claim (rebase after an INTEGRITY failure,
      // approve its own work).
      const standing = forceReview && isParentAct(action) ? await this.standingIn(state, sessionID) : "outside"
      const asParent = forceReview && (standing === "parent" || standing === "ancestor")
      // T197: a session outside the lineage runs an act the contract delegates
      // (autonomy.delegate) through this tool; ownerActLocked checks the range.
      const delegate = forceReview && !asParent && standing === "outside" && isDelegable(action) && !!this.contractOf(state)?.autonomy.delegate?.includes(action)
      if (forceReview && isSensitive(action) && !asParent && !delegate) {
        const refusal = standing === "worker" || standing === "descendant"
          ? actRefusal({ action, standing, slug: state.slug, ...(parentOf(state) ? { parent: parentOf(state) } : {}) })
          : standing === "unknown" ? this.unknownStanding(state, action) : undefined
        this.store.ledger(state.slug, { type: "lineage-refused", action, actorSessionID: sessionID, ...(extra.agent ? { agent: extra.agent } : {}), standing, source: "tool", authority: "guardrail", runId: state.runId, lock: state.lock })
        return { ok: false, actionExecuted: false, message: refusal ?? `A ${action} through goal_manage is reserved to the goal's recorded parent session (the session that launched it fresh) or a lead above it; this session is neither. The owner runs /goal ${action} … ${state.slug} from a session outside the goal's lineage. Nothing changed.` }
      }
      const unavailable = action === "attach" ? !selected.attachable ? "Only a stopped live goal can attach." : undefined : ownerCan(state, action)
      if (unavailable) return { ok: false, message: unavailable }
      if (action === "verify" && state.status === "verifying") return { ok: false, message: "The selected goal is already verifying." }
      if (action === "resume" || action === "verify") {
        // T106/C2: a divergence is its own cause with its own fix; offering
        // the impossible amendment review (or a resume choice) first wastes
        // the round. The staged review stays pending and revives after recovery.
        const divergent = divergenceOf(this.store, state)
        if (divergent) return { ok: false, actionExecuted: false, target: targetOf(state),
          message: `${divergenceRefusal(state, divergent)} No ${action} question or amendment review was offered.` }
        const amendment = this.amendmentReviews.all().find((p) => p.slug === state.slug && ["pending", "interrupted", "executing"].includes(p.status))
        if (amendment) {
          // An owned review never actually presented can offer restoration,
          // not the impossible resume. Foreign/held reviews get no question.
          if (forceReview && amendment.sessionID === sessionID && !amendment.formID && ["pending", "interrupted"].includes(amendment.status)
            && !this.ownerHeldDecision(sessionID)
            && !this.decisions.all(sessionID).some((p) => ["pending", "interrupted"].includes(p.status) && p.extra.amendmentId === amendment.id))
            this.decide(sessionID, state.slug, "owner-operation", { id: "goal.amendment.prerequisite", level: "warning",
              text: "An amendment is awaiting review; resume is not available until its disposition. Restore the exact review without accepting or resuming it.",
              choices: [{ label: "Review pending amendment", act: "amend", arg: `review:${amendment.id}`, run: "show the exact staged diff; no approval or resume" },
                { label: "Keep stopped", run: "leave the run and staged contract unchanged" }] }, { targetKey: selected.key, amendmentId: amendment.id, raisedBy: "session" }, "tool", runOf(this.reads, state.slug, state.runId) ?? state)
          return { ok: false, actionExecuted: false, requiredReview: { id: amendment.id, sessionID: amendment.sessionID, kind: "amendment" },
            message: amendment.status === "executing"
            ? "An accepted amendment is committing; inspect its recovery receipt. No impossible resume review was offered."
            : `Resolve amendment ${amendment.id} in its authoring session ${amendment.sessionID} before ${action}. If that session is unavailable, stage the validated diff in a live session for a NEW owner review; no old approval transfers. No ${action} question was offered.` }
        }
      }
      // T207: the recorded parent (or a lead above it) executes directly, with
      // no human: the same owner transition, journaled as a parent-act.
      if (asParent || delegate) {
        const argument = action === "rebase" ? commit : action === "bless" || action === "approve" || action === "reject" ? extra.arg : undefined
        const result = await this.ownerActLocked(sessionID, action, argument, undefined, selected, { source: "tool", ...(extra.agent ? { agent: extra.agent } : {}) })
        this.store.ledger(selected.slug, { type: "manager-action", actorSessionID: sessionID, targetRunId: selected.runId, action, ok: result.ok, message: result.message, as: standing })
        return result
      }
      if (forceReview && action === "resume" && state.sessionID === sessionID) {
        const generationAt = Math.max(state.createdAt, ...state.amendments.filter((a) => a.status === "accepted").map((a) => a.at),
          ...this.store.recent(state.slug, 1000).filter((e) => e.type === "paused").map((e) => Number(e.t) || 0))
        const messages: any = await this.ctx.session.context({ sessionID } as any)
        const review = this.decisions.all(sessionID).filter((p) => ["pending", "interrupted"].includes(p.status) && !reviewExpired(p)
          && p.kind === "owner-operation" && p.extra.targetKey === selected.key && p.target.lock === state.lock
          && p.target.runId === state.runId && p.target.sessionID === sessionID && p.target.status === state.status
          && p.message.choices.some((c) => c.act === "resume")).sort((a, b) => b.createdAt - a.createdAt)[0]
        const consent = ownerResumeMessage(messages?.data ?? messages, generationAt, review)
        if (consent && !this.decisions.all(sessionID).some((p) => p.ownerMessageID === consent.id)) {
          const message = M.managerOperation("resume", selected.title), now = Date.now()
          const request = this.decisions.create({ sessionID, slug: state.slug, kind: "owner-operation", lock: state.lock,
            target: this.decisionTarget(state.slug, runOf(this.reads, state.slug, state.runId) ?? state), candidates: {}, title: message.id, message,
            extra: { targetKey: selected.key }, ownerMessageID: consent.id, question: consent.text,
            createdAt: now, expiresAt: 0, expiryPolicy: "target", issuerPID: process.pid })
          const reserved = this.decisions.reserve(request.id)
          if (!reserved) return { ok: false, message: "The owner request was already consumed; no operation executed." }
          // Consume BEFORE attempting: a failed operation cannot turn an old
          // sentence into reusable worker authority after a restart.
          this.store.ledger(state.slug, { type: "owner-message-consumed", ownerMessageID: consent.id, decisionId: request.id,
            actorSessionID: sessionID, targetRunId: state.runId, lock: state.lock, action: "resume" })
          let result: { ok: boolean; message: string }
          try { result = await this.ownerActLocked(sessionID, "resume", undefined, undefined, selected) }
          catch (error) { result = { ok: false, message: `Owner operation failed: ${String(error)}` } }
          this.decisions.close(request.id, { status: result.ok ? "succeeded" : "failed", result: result.message }, result.ok ? "dialog" : "failed", result.message)
          this.store.ledger(state.slug, { type: result.ok ? "decision-resolved" : "decision-attempt", decision: request.id,
            kind: request.kind, action: "resume", via: "owner-message", ok: result.ok, message: result.message })
          return result
        }
      }
      if (forceReview || action === "abort" || action === "archive") {
        const existing = this.decisions.all(sessionID).find((p) => ["pending", "interrupted"].includes(p.status) && !reviewExpired(p)
          && p.kind === "owner-operation" && p.extra.targetKey === selected.key && p.target.lock === state.lock
          && p.target.runId === state.runId && p.target.sessionID === state.sessionID && p.target.status === state.status
          && p.message.choices.some((c) => c.act === action))
        if (existing) {
          // T313: the owner's click (the RPC) adopts a confirmation the session raised, so it is no longer the session's to withdraw.
          if (!forceReview && existing.extra.raisedBy !== "owner") this.decisions.markOwnerRaised(existing.id)
          this.publishDecision(existing)
          if (existing.status === "pending") void this.askDecisionForm(sessionID, selected.slug, existing.kind, existing.id, existing.message)
          return { ok: true, pending: true, decisionId: existing.id, message: "The exact native decision is already pending in the Composer; no second review or operation was created." }
        }
        // T316: a session's own request never supersedes a confirmation the owner started; that one stands.
        const held = forceReview ? this.ownerHeldDecision(sessionID) : undefined
        if (held) return { ok: false, actionExecuted: false, pendingDecisionId: held.id,
          message: `Decision ${held.id} (${held.title}) is a confirmation the owner started and is still pending; a new request from this session would cancel it, so this ${action} request was refused and nothing was raised. It stands until the owner answers it.` }
        // T297 AC5: a routine retire a session asked for is decided inside the system first; the owner's
        // confirmation is created only when the decider did not decide it, and then says why. The owner's
        // own click (the RPC, the TUI manager) never meets the decider: it is the owner's act, recorded as such.
        const retire = forceReview && isRetireAction(action) ? await this.decideRetireAct(sessionID, state, action, selected, extra, "tool") : undefined
        if (retire?.kind === "held") return { ok: false, actionExecuted: false, pendingDecisionId: retire.decisionId,
          message: `Decision ${retire.decisionId} is a confirmation on this run that the owner or the engine started and that is still pending in another session. The internal decider never retires past it, so this ${action} request was refused: nothing was raised or decided. It stands until the owner answers it.` }
        if (retire?.kind === "executed") {
          // The trace every executed manage act leaves; an archive already moved the folder.
          this.store.ledger(selected.slug, { type: "manager-action", actorSessionID: sessionID, targetRunId: selected.runId, action, ok: retire.result.ok, message: retire.result.message, as: "decider" }, { archived: action === "archive" })
          return retire.result
        }
        // T313: the RPC (the TUI manager) is the owner's surface; only a tool call is the session's own request.
        // T325: the exact run as it stands after the decider's ask (another process may have moved its status), not the copy read before it.
        this.decide(sessionID, selected.slug, "owner-operation", M.managerOperation(action, selected.title), { targetKey: selected.key, raisedBy: forceReview ? "session" : "owner" }, forceReview ? "tool" : "tui", runOf(this.reads, state.slug, state.runId) ?? state)
        const decisionId = this.pendingDecisions.get(sessionID)?.id
        const fallback = retire?.kind === "fallback" ? retire : undefined
        if (fallback) this.store.ledger(selected.slug, retireFallbackEvent(fallback.decision, fallback.facts))
        return { ok: true, pending: true, decisionId, message: `Native ${action} confirmation offered for ${selected.slug}; no operation executed yet.${fallback ? ` Waiting for the owner's confirmation because ${retireFallbackWhy(fallback.decision)}.` : ""}` }
      }
      const result = await this.ownerActLocked(sessionID, action, action === "attach" ? selected.slug : action === "rebase" ? commit : undefined, undefined, selected)
      this.store.ledger(selected.slug, { type: "manager-action", actorSessionID: sessionID, targetRunId: selected.runId, action, ok: result.ok, message: result.message })
      return result
    })
  }

  private async unholdAmendmentChat(request: AmendmentRequest) {
    const current = this.amendmentReviews.get(request.id), state = this.runs.get(request.targetSessionID)
    const forms = this.factsOf(request.sessionID).forms
    if (!current?.chatAdmissionMessageID || !current.formID || forms.size !== 1 || !forms.has(current.formID)
      || !state || isTerminal(state.status) || state.runId !== current.runId || state.lock !== current.lock) return
    const messageID = current.chatAdmissionMessageID
    if (!this.amendmentReviews.takeChatAdmission(current.id, messageID)) return
    // The owner's admitted message may already be queued behind this form.
    // Stopping dispatch as well would strand that same authentic reply.
    await this.ctx.session.interrupt({ sessionID: current.sessionID, resume: true } as any)
    this.store.ledger(current.slug, { type: "amendment-chat-unheld", decisionId: current.id, previousFormID: current.formID,
      sourceMessageID: messageID, actionExecuted: false, reason: "explicit owner chat admitted; typed persisted-message validation still required" })
  }

  private async unholdLaunchChat(request: LaunchRequest) {
    const current = this.launches.get(request.id), forms = this.factsOf(request.sessionID).forms
    if (!current?.chatAdmissionMessageID || !current.formID || forms.size !== 1 || !forms.has(current.formID)) return
    const loaded = this.load(current.slug)
    if ("error" in loaded || loaded.lock !== current.lock) return
    const messageID = current.chatAdmissionMessageID
    if (!this.launches.takeChatAdmission(current.id, messageID)) return
    await this.ctx.session.interrupt({ sessionID: current.sessionID, resume: true })
    this.store.ledger(current.slug, { type: "launch-chat-unheld", decisionId: current.id, sourceMessageID: messageID,
      previousFormID: current.formID, actionExecuted: false, reason: "explicit chat admitted; actual persisted owner validation still required" })
  }

  private async registerHooks() {
    // A pending question holds generation. Let a genuine explicit chat reply
    // reach the agent; interruption is not acceptance and spends no consent.
    this.registrations.push(await this.ctx.session.hook("prompt", async (event: any) => {
      if (event.metadata?.goal) return
      const launch = this.launches.all(event.sessionID).filter((p) => ["pending", "interrupted", "expired"].includes(p.status))
        .sort((a, b) => b.createdAt - a.createdAt)[0]
      if (launch) {
        const loaded = this.load(launch.slug)
        const shown = this.store.recent(launch.slug, 1000).findLast((e) => e.type === "launch-form-bound" && e.decisionId === launch.id)
        const candidate = [{ id: event.messageID, type: "user", text: event.prompt.text, time: { created: Date.now() } }]
        const intent = shown && !("error" in loaded) && loaded.lock === launch.lock
          ? ownerLaunchMessage(candidate, [{ id: launch.id, slug: launch.slug, lock: launch.lock, fresh: launch.fresh, at: Number(shown.t) }], launch) : undefined
        const noted = this.launches.noteChatAdmission(launch.id, intent ? event.messageID : undefined)
        if (intent && noted) await this.unholdLaunchChat(noted)
      }
      const requests = this.amendmentReviews.all(event.sessionID).filter((p) => ["pending", "interrupted"].includes(p.status) && !reviewExpired(p) && !p.recovery)
      if (requests.length !== 1) return
      const request = requests[0]!, state = this.runs.get(request.targetSessionID)
      if (!state || isTerminal(state.status)
        || state.runId !== request.runId || state.lock !== request.lock || request.issuerPID !== process.pid && processAlive(request.issuerPID)) return
      const candidate = [{ id: event.messageID, type: "user", text: event.prompt.text, time: { created: Date.now() } }]
      const intent = ownerAmendmentMessage(candidate, request, "accept") ?? ownerAmendmentMessage(candidate, request, "reject")
        ?? (/^(?:please\s+)?(?:change|amend|revise|instead)\b/i.test(event.prompt.text.trim()) ? ownerAmendmentMessage(candidate, request, "comment") : undefined)
      const noted = this.amendmentReviews.noteChatAdmission(request.id, intent ? event.messageID : undefined)
      if (!intent || !noted) return
      this.store.ledger(request.slug, { type: "amendment-chat-admission", decisionId: request.id, sourceMessageID: event.messageID, actionExecuted: false })
      await this.unholdAmendmentChat(noted)
    }))
    // R5 + S3: render the contract into every request for sessions with a live goal.
    this.registrations.push(
      await this.ctx.session.hook("context", (event: any) => {
        const state = this.stateFor(event.sessionID)
        if (!state || isTerminal(state.status) || state.status === "aborted") return
        const contract = this.contractOf(state)
        if (!contract) return
        event.system.push({ type: "text", text: renderSystemBlock(contract, state.lock, this.store.roots.goalsRel) })
        const note = this.notes.get(event.sessionID)
        if (!note || !isActive(state.status)) return
        // Just before the turn's own prompt, so the note keeps one position for
        // every step of the turn and the cached prefix before it stays warm.
        let at = event.messages.length
        for (let i = event.messages.length - 1; i >= 0; i--)
          if (event.messages[i]?.role === "user") {
            at = i
            break
          }
        event.messages.splice(at, 0, makeUserMessage(event.messages, note))
      }),
    )
    this.registrations.push(
      await this.ctx.session.hook("compaction", (event: any) => {
        const state = this.stateFor(event.sessionID)
        const contract = state && this.contractOf(state)
        if (!state || !contract || isTerminal(state.status)) return
        event.system.push({ type: "text", text: `${renderSystemBlock(contract, state.lock, this.store.roots.goalsRel)}\n\nPreserve in the summary: the goal "${contract.title}" is ${state.status}; progress so far: ${state.progress?.note ?? "none recorded"}; next: ${state.progress?.next ?? "continue the plan"}.` })
      }),
    )
    this.registrations.push(
      await this.ctx.tool.hook("execute.before", async (event: any) => {
        // T310: no tool of a turn runs before the turn's starting commit set is read.
        await this.beginTurn(event.sessionID)
        const state = this.runs.get(event.sessionID)
        const live = [...this.runs.values()].filter((s) => !isTerminal(s.status))
        const contract = state && this.contractOf(state)
        if (event.tool === "question" && state && contract && isActive(state.status) && contract.autonomy.questions === "defer" && !this.ownsQuestion(event.sessionID, event.input))
          // T075 exception: the ENGINE-initiated decision form (askDecisionForm's
          // prompt) is the owner's ask — the worker's own questions stay deferred.
          throw new Error("Goal mode defers questions to the owner during a run. Make the most reasonable reversible choice and note it as an assumption in goal_progress, or call goal_block if this truly needs the owner.")
        // T037/T150: the goal folder and protected paths. (T197: the host's
        // record and GitHub mirror live outside the worktree; HostGuard below.)
        const paths = targetPaths(event.tool, event.input, [this.store.roots.goalsRel, this.store.roots.legacy.goalsRel], [this.lineage.path])
        for (const p of paths) {
          // T214: the lineage store is outside the project and written only by the engine.
          if (this.lineage.covers(p.startsWith("~") ? p : isAbsolute(p) ? p : resolve(this.root, p)))
            throw new Error("The goal lineage store is written only by the engine: who launched and worked a goal is the engine's record, not a file to edit. Nothing changed.")
          const rel = relative(this.root, resolve(this.root, p))
          if (rel === ".." || rel.startsWith("../")) continue
          // T037/T150: the goal folder stays untouchable for the whole life of
          // the run — including stopped states — in BOTH stores during the
          // transition. The classifier names which root a path belongs to.
          const kind = storePathKind(this.store.roots, rel)
          const ownedRunPath = live.some((s) => {
            const dirRel = relative(this.root, this.store.locate(s.slug))
            return rel === dirRel || rel.startsWith(`${dirRel}/`)
          })
          const ownerReceipt = (kind === "active" || kind === "legacy") && /(^|\/)\.(?:owner-|launch-approvals)/.test(rel)
          if (kind === "active-archive" || kind === "legacy-archive" || ownerReceipt || ownedRunPath || (state && !isTerminal(state.status) && (kind === "active" || kind === "legacy")))
            throw new Error("The goal contract and run state are owned by the owner and the host. Do not edit a live goal folder, owner consent records or archived history. Run state changes go through goal_progress, goal_wait, goal_block, goal_flag, goal_claim, goal_manage or goal_recover_divergence; a contract change goes through goal_propose_amendment for native owner acceptance.")
          // A goal-less manager session may propose a diff, but it is not a
          // loophole for editing another session's protected oracle.
          if (live.some((s) => this.contractOf(s)?.protect.some((g) => globMatch(rel, g))))
            throw new Error(`${rel} is protected by the goal contract (an oracle the worker may not change). If it is wrong, call goal_flag.`)
        }
        // T197: the host store (record, pinned remote, mirror), by every
        // canonical spelling (src/server/host-guard.ts).
        const hostRefusal = this.hostGuard.check(event.tool, event.input, this.root)
        if (hostRefusal) throw new Error(hostRefusal)
      }),
    )
  }

  private async registerRpc() {
    try {
      const registration: any = await (this.ctx.rpc as any).register(GoalRpc, {
        provenance: async (input: { sessionID?: string }) => this.provenance(input.sessionID),
        snapshot: async (input: { sessionID: string }) => {
          const state = this.stateFor(input.sessionID)
          const launches = this.launches.all(input.sessionID).map(launchView)
          // T317: the session's open decisions with an act, so a TUI that reconnected holds exactly these.
          const decisions = this.decisions.all(input.sessionID).filter((p) => ["pending", "interrupted"].includes(p.status) && !reviewExpired(p) && p.message.choices.some((c) => c.act)).map((p) => p.id)
          return { view: state ? (this.view(state) ?? null) : null, launches, decisions, engine: { id: this.instanceId, startedAt: this.capturedAt, recovered: this.startupRecovered, ...contractProviderStatus() } }
        },
        list: async () => ({ goals: await this.withSessionMetadata(this.list()), directory: this.root }),
        details: async (input: { key: string }) => ({ goal: await this.goalDetails(input.key) }),
        review: async (input: { sessionID: string; decisionId?: string }) => {
          try { return { ok: true, message: await this.reviewDecision(input.sessionID, input.decisionId) } }
          catch (error) { return { ok: false, message: String(error instanceof Error ? error.message : error), actionExecuted: false } }
        },
        manage: async (input: { sessionID: string; action: ManageAction; target: GoalTarget; commit?: string }) => this.manageGoal(input.sessionID, input.action, input.target, false, input.commit),
        migrate: async (input: { sessionID: string; confirm?: boolean }) => this.migrateStore(input.sessionID, input.confirm === true),
        act: async (input: { sessionID: string; action: any; arg?: string; decisionId?: string }) => this.ownerAct(input.sessionID, input.action, input.arg, "dialog", input.decisionId),
        acts: async (input: { sessionID: string; key?: string }) => this.serial(() => this.presentOwnerActs(input.sessionID, input.key)),
      })
      this.rpc = registration
      this.registrations.push(registration)
    } catch {
      // RPC is optional: without it the server still runs goals; the TUI shows nothing.
    }
  }

  // ───────────────────────────── T297: the flag path's internal decision

  /**
   * T297: the internal decider the flag path asks — System One through the
   * cleo CLI (T298). No council panel runs in-process yet, so the chain holds
   * that one adapter; every attempt is journalled on the goal as it is made.
   */
  private internalDecider(slug: string): Decider {
    return deciderChain([systemOneDecider({ runCleo: cleoRun })], (event) => this.store.ledger(slug, event))
  }

  /**
   * T297 (AC2): the sessions the host lists, each with the session that
   * spawned it (engine/authority.ts listHostSessions). A plain subagent the
   * worker spawned never ran a goal, so no run record names it; only the
   * host's list does. The result says whether the list is whole: a missing,
   * failed, malformed or unsettled list (2 s deadline) is incomplete, and the
   * decider request then says so, so a panel declines rather than trust it.
   */
  private hostSessions(mustInclude: string): Promise<HostSessionList> {
    return listHostSessions(this.ctx.session, this.root, mustInclude)
  }

  /**
   * T297: goal_flag, on a run the guard let flag. A flag the contract lets the
   * run decide goes to the internal decider first; src/engine/flag-decision.ts
   * says which, asks, gates and maps the outcome. A pass, or a retirement the
   * contract also decides, is applied here and the owner is TOLD (a notice and
   * a transcript line), never asked. Everything else is today's stop for the
   * owner (flagCriterion), with the decider's reason journalled. Called
   * inside `serial`.
   */
  private async flagGoal(host: WorkerToolHost, state: RunState, args: any): Promise<string> {
    const contract = this.contractOf(state)
    const flag = decidableFlag(contract, args)
    if (!flag.ok || !contract) return flagCriterion(host, state, args)
    const { criterion } = flag
    // T322: a confirmation the owner started on this run, still pending in any session, stands: the decider is not asked.
    const held = this.heldDecisionForRun(targetOf(state), state)
    if (held) return `Decision ${held.id} is a confirmation on this run that the owner started and that is still pending. The internal decider never decides past it, so this goal_flag on ${criterion.id} was refused: nothing was recorded or decided. It stands until the owner answers it.`
    const threshold = decideThreshold(contract.autonomy)
    // Nobody from the goal's lineage may decide its flag: not the worker, not what it spawned, not what is above it.
    // The lineage is read from run records; what the worker spawned without ever running a goal only the host's session list names.
    const lineage = goalLineage(state, this.knownRuns())
    // An incomplete host list fails closed: the request says so, and a panel declines it (System One is no panel).
    const listed = await this.hostSessions(state.sessionID)
    const exclude = spawnedSessions([state.sessionID, ...lineage.workers, ...lineage.descendants, ...lineage.ancestors], listed.sessions)
    const excludeIncomplete = listed.complete ? undefined : listed.why
    const facts = { runId: state.runId, lock: state.lock, turn: state.turn, kind: flag.kind, reason: flag.reason, exclude, ...(excludeIncomplete ? { excludeIncomplete } : {}) }
    const text = flagStateText({
      contract,
      state,
      criterion,
      kind: flag.kind,
      reason: flag.reason,
      receipts: readHostReceipts(join(this.store.locate(state.slug), "evidence", state.runId), criterion.id),
    })
    // The CLEO task the criterion proves, when it names one: the recorded decision is linked to it.
    const task = criterion.proves?.[0]?.split("#")[0]
    const decision = gateFlagDecision(
      await decideFlag(this.internalDecider(state.slug), criterion.id, (question) => ({
        question,
        state: text,
        threshold,
        author: state.sessionID,
        exclude,
        ...(excludeIncomplete ? { excludeIncomplete } : {}),
        ...(task ? { task } : {}),
        goal: { slug: state.slug, runId: state.runId },
      })),
      contract.autonomy,
    )
    // The engine was disposed under the decision (a reload): nothing it held is current any more.
    if (this.disposed) throw new Error("The goal engine stopped while deciding this flag; nothing was recorded. Call goal_flag again.")
    if (decision.kind === "fallback") {
      const out = flagCriterion(host, state, args)
      this.store.ledger(state.slug, flagFallbackEvent(decision, facts))
      const why = decision.answer === "no" ? deciderFinding(decision.detail).replace(/[.\s]+$/, "") : decision.detail
      await this.transcript(state.sessionID, `◎ ${criterion.id} flag not decided inside the system (${decision.reason}${decision.decisionId ? ` ${decision.decisionId}` : ""}: ${why}); the goal is stopped for the owner's review.`)
      return out
    }
    state.flags.push({ criterion: criterion.id, kind: flag.kind, reason: flag.reason, at: Date.now() })
    const recorded = { type: "flag", ...state.flags.at(-1)! }
    if (decision.kind === "passed") {
      state.criteria[criterion.id] = { status: "pass", by: "decider", at: Date.now(), detail: decidedDetail(decision), rejections: 0 }
      host.persist(state, { announce: [recorded, criterionDecidedEvent(decision, facts, threshold)] })
      this.noticeM(state.sessionID, M.criterionDecided(criterion.id, decision.decider, decision.decisionId, decision.confidence))
      await this.transcript(state.sessionID, `◎ ${criterion.id} decided internally: passed by ${decision.decider} (decision ${decision.decisionId}, confidence ${decision.confidence}). The flag was routine: the check, not the statement, was wrong or moved, and verification will not re-check it. The goal continues; the owner was not asked.`)
      return `Flag decided internally: ${criterion.id} is passed (${decidedDetail(decision)}). The goal is still ${state.status}; continue with the remaining work and claim when it is all done.`
    }
    clearTimeout(this.timers.get(state.sessionID))
    this.timers.delete(state.sessionID)
    state.wait = undefined
    setStatus(state, "aborted", retireReason(decision))
    host.persist(state, { announce: [recorded, retireDecidedEvent(decision, facts, threshold), { type: "aborted", reason: "retired by internal decision", decisionId: decision.decisionId }] })
    this.noticeM(state.sessionID, M.goalRetired(criterion.id, state.reason ?? ""))
    await this.transcript(state.sessionID, `◎ goal ${state.reason} The run is moot for ${criterion.id}: it cannot be met, and the outcome is superseded or no longer wanted. Stop working on this goal; the ledger and evidence stay on disk.`)
    await this.summarize(state, contract)
    return `Flag decided internally: the run is moot for ${criterion.id}. The goal is retired (aborted): ${state.reason} Stop working on it and end your turn.`
  }

  // ───────────────────────────── T297: the retire path's internal decision (AC5)

  /**
   * T297 AC5: the abort or archive goal_manage would confirm with the owner.
   * When the contract lists `retire` in autonomy.decide and no kind:human
   * criterion waits for the owner, the internal decider is asked first
   * (src/engine/retire-decision.ts says which, asks and maps the answer). A
   * confident yes runs the act on the owner-act path with NO owner form — the
   * one way a run's own worker retires it — and journals the decision; the
   * decider's word authorizes an abort or an archive and nothing else. A no,
   * an undecided answer or a failed decider is today's confirmation, with the
   * reason journaled. undefined: the retire is not decidable; nothing changed
   * and the decider was not asked. Called inside `serial`, after manageGoal's
   * authority checks for the act, and before any confirmation is created.
   */
  private async decideRetireAct(sessionID: string, state: RunState, action: RetireAction, selected: GoalSummary, extra: { arg?: string; agent?: string }, source: "tool" | "rpc"): Promise<{ kind: "executed"; result: { ok: boolean; actionExecuted: boolean; decisionId: string; message: string } } | { kind: "fallback"; decision: RetireFallback; facts: RetireEventFacts } | { kind: "held"; decisionId: string } | undefined> {
    const contract = this.contractOf(state)
    if (!contract || !decidableRetire(contract, state).ok) return undefined
    // A confirmation the owner or the engine started on this run, still pending in any session, stands: the decider is not asked.
    const held = this.heldDecisionForRun(selected, state)
    if (held) return { kind: "held", decisionId: held.id }
    const threshold = decideThreshold(contract.autonomy)
    const standing = await this.standingIn(state, sessionID)
    // Nobody from the goal's lineage may decide its retire: not the caller, not what it spawned, not what is above it.
    // The lineage is read from run records; a plain subagent that never ran a goal only the host's session list names.
    const lineage = goalLineage(state, this.knownRuns())
    const listed = await this.hostSessions(sessionID)
    const exclude = spawnedSessions([sessionID, ...lineage.workers, ...lineage.descendants, ...lineage.ancestors], listed.sessions)
    // A list the host could not read whole is said so on the request: a panel declines rather than trust it.
    const excludeIncomplete = listed.complete ? undefined : listed.why
    const facts: RetireEventFacts = { runId: state.runId, lock: state.lock, turn: state.turn, action, actorSessionID: sessionID, standing, exclude, ...(excludeIncomplete ? { excludeIncomplete } : {}) }
    const decision = await decideRetire(this.internalDecider(state.slug), {
      question: RETIRE_QUESTION,
      state: retireStateText({ contract, state, action, reason: extra.arg }),
      threshold,
      author: sessionID,
      exclude,
      ...(excludeIncomplete ? { excludeIncomplete } : {}),
      ...(contract.cleo?.tasks[0] ? { task: contract.cleo.tasks[0].id } : {}),
      goal: { slug: state.slug, runId: state.runId },
    })
    // The engine was disposed under the decision (a reload): nothing it held is current any more.
    if (this.disposed) throw new Error("The goal engine stopped while deciding this retire; nothing was recorded. Call goal_manage again.")
    if (decision.kind === "fallback") return { kind: "fallback", decision, facts }
    // The act runs on the owner-act path; that path's own guards (ownerCan, a staged amendment) still apply.
    const result = await this.ownerActLocked(sessionID, action, undefined, undefined, selected, { source, ...(extra.agent ? { agent: extra.agent } : {}), decider: { decider: decision.decider, decisionId: decision.decisionId, confidence: decision.confidence, standing, reason: retireReason(decision) } })
    if (!result.ok) return { kind: "executed", result: { ok: false, actionExecuted: false, decisionId: decision.decisionId, message: `The retire was decided inside the system (decision ${decision.decisionId}) but the ${action} did not run: ${result.message}` } }
    // An archive moved the folder: its line goes to the archived ledger.
    this.store.ledger(state.slug, retireActDecidedEvent(decision, facts, threshold), { archived: action === "archive" })
    // An abort's own transcript line already names the decider; an archive has none, so it gets this one.
    if (action === "archive") await this.transcript(state.sessionID, retireNotice(decision))
    return { kind: "executed", result: { ok: true, actionExecuted: true, decisionId: decision.decisionId, message: retireDecidedMessage(decision, action, result.message) } }
  }

  // ───────────────────────────── worker tools (S7: native names, codemode off)

  private async registerTools() {
    // The seam declares whether this harness's agent can call OCG tools by name.
    // A path without tools (the CLEO tick) is not this engine at all, so this is
    // the honest guard rather than registering tools nothing could call.
    if (!this.adapter.capabilities.tools) {
      this.store.ledger("_errors", { type: "tools-unsupported", harness: this.adapter.name })
      return
    }
    // T062: goal tools are registered codemode:false — they never exist in
    // Code Mode's catalog. A live run mis-routed goal_claim through `execute`
    // and got a misleading Unknown-tool error, so every description says so.
    const hint = " Called directly by name — never available inside Code Mode/execute."
    const tool = (name: string, description: string, input: Record<string, unknown>, execute: (args: any, context: any) => Promise<string | Record<string, unknown>>, extra: Record<string, unknown> = {}) => ({
      name,
      description: `${description}${hint}`,
      options: { namespace: "goal", codemode: false, ...extra },
      input: { type: "object", additionalProperties: false, ...input },
      execute: async (args: any, context: any) => {
        // T173: nothing may act on a half-recovered engine. Tools are only
        // registered after recovery, so this is a second lock, not the gate.
        if (!this.ready) throw new Error("The goal engine is not ready to act: it is still recovering this project's runs, or shutting down. Nothing was changed.")
        const out = await execute(args ?? {}, context)
        return typeof out === "string" ? { content: out } : { content: json(out), metadata: out }
      },
    })
    const forSession = (context: any) => this.runs.get(context.sessionID)
    const guard = (context: any, action: Parameters<typeof modelCan>[1]) => {
      const state = forSession(context)
      const why = modelCan(state, action)
      if (why) throw new Error(why)
      return state!
    }
    const workerHost: WorkerToolHost = {
      contractOf: (state) => this.contractOf(state),
      persist: (state, options) => this.persist(state, options),
      notice: (sessionID, message) => this.noticeM(sessionID, message),
      blockerRepeats: this.options.blockerRepeats,
    }

    const tools = [
      tool("manage", "Request a supported lifecycle operation on the EXACT selected project goal. Use goal_inventory for target key/runId/lock/sessionID (it lists live goals by default; pass terminal:true to see terminal and archived goals, e.g. to archive or inspect one). A current, explicit owner resume/continue message can authorize one resume of that same session/run/lock; the host reads and consumes the original message, never worker-supplied consent. Otherwise a native owner decision is prepared — except that under autonomy.decide: retire an abort or archive is decided inside the system first, from the host's record and the caller's reason (arg): a moot, superseded or unmeetable run is retired with no confirmation, and any other answer still prepares the owner's. The goal's recorded PARENT session (the session that launched it fresh), or a lead above it, executes pause/resume/verify/abort/archive/rebase/bless/approve/reject directly, journaled as a parent-act: approve/reject apply only to kind:human criteria, and a bless (or a rebase whose range touches protected paths) from a session in the goal's lineage, the parent included, runs only when every protected-path commit in its range merged on the run's pinned GitHub default branch through a PR with a met cleo review verdict, on the PR's GitHub head, from a session outside the lineage; otherwise only the owner's session or a lead outside the lineage accepts a protected change. A tool call from the goal's own worker, or any session spawned below it, is refused rebase/bless/approve/reject on that goal. When the contract's autonomy.delegate names rebase or bless, a non-worker lead (the parent, a lead above it, or a session outside the lineage) runs that act here, journaled with the delegation it used, under that same GitHub proof for every protected-path commit in its range. Cannot waive host or verifier checks.", { properties: { action: { type: "string", enum: ["pause", "resume", "verify", "attach", "abort", "archive", "rebase", "bless", "approve", "reject"] }, target: GoalRpc.methods.manage.input.properties.target, commit: { type: "string", maxLength: 200, description: "rebase only: the commit the run's baseline moves to (default HEAD)" }, arg: { type: "string", maxLength: 2000, description: "bless: '<protected path> [commit]'; approve/reject: '<C#> [reason]'; abort/archive: '<why this run is moot, superseded or cannot meet its outcome>' (read only under autonomy.decide: retire)" } }, required: ["action", "target"] }, async (args, context) => {
        // After reload this instance may have missed execution.started. A
        // model tool call proves the turn is still busy; resume must not
        // enqueue a competing kickoff alongside this owner-approved work.
        this.factsOf(context.sessionID).busy = true
        return this.manageGoal(context.sessionID, args.action, args.target, true, args.commit ? String(args.commit) : undefined, { ...(args.arg ? { arg: String(args.arg) } : {}), ...(context.agent ? { agent: String(context.agent) } : {}) })
      }),
      tool("inventory", "Read the goal contracts in THIS project, live first: by default every live goal (draft, running/waiting/verifying, paused, blocked, needs_review, limited) as its exact goal_manage target (key/runId/lock/sessionID) plus a one-line summary, and only a COUNT of terminal/archived goals. terminal:true also lists terminal/archived goals; key returns that one goal's full record (intent, outcome, steps, criteria, metadata). Goal contracts are not CLEO tasks; never infer a goal parent from a task ID. Unknown/missing metadata is reported honestly; this performs no lifecycle operation.", { properties: { terminal: { type: "boolean", description: "Also list terminal (complete/failed/aborted/superseded) and archived goals." }, key: { type: "string", maxLength: 300, description: "One goal's exact key: return its full record instead of the summary." }, offset: { type: "integer", minimum: 0, description: "Skip this many rows of each list (25 are shown at a time); the hint names the next offset." } } }, async (args) => {
        if (typeof args.key === "string") {
          const goal = await this.goalDetails(args.key)
          return goal ? { goal } : { goal: null, message: `No goal has key ${args.key}. Call goal_inventory for current keys (terminal:true for terminal or archived goals); a key changes when a run restarts or is archived.` }
        }
        return inventoryDigest(await this.withSessionMetadata(this.list()), { includeTerminal: args.terminal === true, offset: typeof args.offset === "number" ? args.offset : 0 })
      }),
      tool("review", "Re-present this session's pending engine decision in a native owner form after dismissal/commentary. Optional decisionId selects the exact review; this never approves, resumes or executes an operation. Expired reviews need a new review; changed target generations are refused. withdraw:true with a decisionId takes back a pending confirmation this session's own goal_manage call raised, before the owner answers, from that session or a lead above it: it closes the form, is never asked again, and executes nothing. Engine-raised decisions and confirmations the owner started (a /goal command or the TUI manager) are refused. If the raising session's turn is waiting on the open question form, closing it ends that turn and the run pauses, its reason 'interrupted: decision <id> was withdrawn by session <id>'; a lead can resume it.", { properties: { decisionId: { type: "string", minLength: 1, maxLength: 256 }, withdraw: { type: "boolean", description: "Withdraw the decision named by decisionId instead of re-presenting it." } } }, async (args, context) => {
        if (args.withdraw === true) {
          if (!args.decisionId) throw new Error("withdraw needs the exact decisionId; nothing was withdrawn.")
          return this.withdrawDecision(context.sessionID, String(args.decisionId))
        }
        return this.reviewDecision(context.sessionID, args.decisionId ? String(args.decisionId) : undefined)
      }),
      tool("resolve_amendment", "Resolve an exact staged amendment from the actual owner's latest Composer chat. The host fetches that user message and binds it once; tool-supplied text, quoted/conditional/stale/replayed consent cannot authorize anything. No sidebar/manual command or fabricated form reply. The host honors explicit owner continuation (resume/continue/get it done) after accepting this reviewed next lock even if the optional hint is omitted or false. A true continueGoal hint still requires that same actual owner directive; it never approves criteria.", {
        properties: { decisionId: { type: "string", minLength: 1, maxLength: 256 }, action: { type: "string", enum: ["accept", "reject", "comment"] }, continueGoal: { type: "boolean" } }, required: ["decisionId", "action"],
      }, async (args, context) => this.amendmentFlow.resolveAmendmentChat(context.sessionID, { decisionId: String(args.decisionId), action: args.action, continueGoal: args.continueGoal === true })),
      tool("propose_amendment", "Stage a validated replacement YAML contract as a reviewed diff for a selected live goal. Does NOT edit goal.yaml or grant consent. Exact owner accept/reject/comment is required; changed statements/checks reset proof and the goal remains stopped. Never call an owner accept operation yourself.", { properties: { slug: { type: "string", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$", maxLength: 64 }, expectedLock: { type: "string", pattern: "^[a-f0-9]{64}$" }, yaml: { type: "string", minLength: 1, maxLength: 200000 }, rationale: { type: "string", minLength: 1, maxLength: 2000 } }, required: ["slug", "expectedLock", "yaml", "rationale"] }, async (args, context) => this.amendmentFlow.proposeAmendment(context.sessionID, { slug: String(args.slug), expectedLock: String(args.expectedLock), yaml: String(args.yaml), rationale: String(args.rationale) })),
      tool("recover_divergence", "When a live goal's disk goal.yaml differs from its locked contract (an edit made outside the engine), offer the owner a native review of the exact difference and last-writer provenance: Adopt disk version, Restore locked version or Leave unchanged. Callable from any live session of this project. No earlier proposal or approval counts. Inside an owner-set autonomy policy that includes recover, an in-policy difference is adopted directly, journalled and owner-revertible. Never edit goal.yaml yourself.", { properties: { slug: { type: "string", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$", maxLength: 64 }, expectedLock: { type: "string", pattern: "^[a-f0-9]{64}$" } }, required: ["slug", "expectedLock"] }, async (args, context) => this.amendmentFlow.recoverDivergence(context.sessionID, { slug: String(args.slug), expectedLock: String(args.expectedLock) })),
      tool("interview", "One question/decision engine for the write-goal interview across new, continue and optimize. Call it after recon and before asking anything: it returns the mode, the exact existing goal/run/lock when there is one, every decision the contract already answers (never re-ask those), and ONLY the open questions plus the one supported next step. Optimize never drafts a second goal: it directs the change to goal_propose_amendment on the exact existing run/lock. Read-only — it never writes goal.yaml.", {
        properties: {
          mode: { type: "string", enum: [...INTERVIEW_MODES], description: "The owner's explicit choice: new, continue or optimize. Omit to let the project inventory/triage decide." },
          slug: { type: "string", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$", maxLength: 64, description: "The existing goal the owner named, if any." },
          title: { type: "string", maxLength: 200 },
          intent: { type: "string", maxLength: 4000, description: "The owner's words for a new idea, verbatim." },
          outcome: { type: "string", maxLength: 4000, description: "The outcome the owner already stated, if any." },
          change: { type: "object", additionalProperties: false, properties: { text: { type: "string", maxLength: 4000 }, topics: { type: "array", items: { type: "string", enum: [...INTERVIEW_TOPICS] } } }, description: "Optimize only: the requested change and the decisions it touches; only those reopen." },
          contradicts: { type: "array", items: { type: "string", enum: [...INTERVIEW_TOPICS] }, description: "Answers the owner's words now contradict; reopen exactly these." },
        },
      }, async (args) => interviewPlan({
        list: () => this.list(),
        readContract: (slug) => this.store.readContract(slug),
        runOf: (slug, runId) => runOf(this.reads, slug, runId),
        contractOf: (state) => this.contractOf(state),
        ledger: (slug, event) => { this.store.ledger(slug, event) },
      }, args)),
      tool("prepare_launch", "Validate and stage an exact goal contract for native owner review and same/fresh-session launch. Runs the project goal inventory + intent/outcome triage first and refuses a duplicate as continue/repair/consolidate with the existing goal/run/lock named; only genuinely new work reaches owner review. The host executes the owner's choice directly, including after reload or an interrupted question result. Preparation is not permission to start or approve yourself.", { properties: { slug: { type: "string", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$", maxLength: 64 }, fresh: { type: "boolean" } }, required: ["slug"] }, async (args, context) => this.prepareLaunch(context.sessionID, String(args.slug), args.fresh === true)),
      tool("provenance", "Report the actual server PID, location, installed Git revision and loaded server/UI/skill artifact hashes for this goal session. Never substitute an unscoped shared-service or newest-cache lookup for this evidence.", { properties: {} }, async (_args, context) => ({ ...await this.provenance(context.sessionID) })),
      // T188: read-only on purpose. A migration relocates owner-owned history;
      // only the owner's native confirmation can authorize the move, so a
      // confirm argument from the worker is refused instead of executed.
      tool("migrate", "Read-only store-migration plan: what /goal migrate would copy from the legacy store into the active one. Finished and draft goals are listed as movable; live, unreadable and conflicting runs are skipped. A move requires the OWNER's native confirmation — a worker cannot supply it.", { properties: { confirm: { type: "boolean", description: "Ignored and refused: only a native owner decision can authorize the move." } } }, async (args) => {
        if (args.confirm === true)
          return { ok: false, refused: true, actionExecuted: false,
            message: "A store migration moves owner-owned goal history; only the owner's native confirmation can authorize it. Nothing was moved. Ask the owner to run /goal migrate confirm and answer the review." }
        const planned = storeMigrationPlan(this.approvalStore)
        return "refusal" in planned ? { ok: false, actionExecuted: false, message: planned.refusal } : planned.plan
      }),
      tool("status", "Show the active goal: status, criteria board, plan, budget, last verdict. Cheap; use it after a compaction or when unsure what remains.", { properties: {} }, async (_args, context) => {
        // T173: after a hot-load this process may never have witnessed the run.
        // The read resolves from disk instead of claiming no goal is running.
        const state = this.stateFor(context.sessionID)
        // T242: which contract runtime serves (and why the bundled copy does) is
        // visible even with no goal running.
        if (!state) return { status: "none", message: "No goal is running in this session.", ...contractProviderStatus() }
        const view = this.view(state) ?? { status: state.status }
        // T207: the most recent authority acts (parent acts and guardrail refusals).
        const authorityActs = this.store.recent(state.slug, 1000).filter((e) => e.type === "parent-act" || e.type === "lineage-refused" || e.type === "authority-act" || e.type === "decision-withdrawn").slice(-5)
        // T239: which goal/v1 contract runtime serves this process.
        return { ...view, ...(authorityActs.length ? { authorityActs } : {}), ...contractProviderStatus() }
      }),
      tool(
        "progress",
        "Record progress only on the active goal in this session. Check goal_status after interruption/reload; a goal waiting for the owner's review (needs_review, for example after goal_flag) still records progress notes without changing its status; other stopped or terminal goals return recorded:false with their exact status and no mutation. Do not retry a stopped goal or infer resume permission. Keep note and next within 400 characters each; plan progress is not host-proven criteria.",
        {
          properties: {
            step: { type: "string", description: "Plan step id, e.g. S2" },
            step_done: { type: "boolean", description: "true when the step is finished" },
            note: { type: "string", maxLength: 400, description: "What changed this turn (one line)" },
            next: { type: "string", maxLength: 400, description: "The next concrete action" },
          },
          required: ["note"],
        },
        async (args, context) =>
          this.serial(() => {
            const selected = forSession(context)
            const unavailable = modelCan(selected, "progress")
            if (unavailable) return { ok: false, recorded: false, status: selected?.status ?? "none", message: unavailable,
              nextAction: selected && !isTerminal(selected.status) ? "Owner may resume this exact goal; do not retry progress while stopped." : "Inspect goal_status; no progress was recorded.",
              ...(selected ? { slug: selected.slug, runId: selected.runId } : {}) }
            return recordProgress(workerHost, selected!, args)
          }),
      ),
      tool(
        "claim",
        "Claim the goal is complete. Give evidence per criterion (what you ran or inspected and what it showed). Then END YOUR TURN: the host runs every check itself and an independent verifier reviews the rest. Never claim to escape the loop.",
        {
          properties: {
            summary: { type: "string", maxLength: 2000 },
            evidence: { type: "object", description: "Map of criterion id → evidence note, e.g. {\"C1\": \"npm test: 84 passed\"}", additionalProperties: { type: "string", maxLength: 1000 } },
          },
          required: ["summary", "evidence"],
        },
        async (args, context) =>
          this.serial(() => {
            const state = guard(context, "claim")
            return recordClaim(workerHost, state, args)
          }),
      ),
      tool(
        "block",
        "Report a blocker that only the owner can resolve (a missing credential, an access grant, a product decision). Use a short stable key so repeats are counted; after 3 consecutive reports the goal stops and asks the owner. Hard or slow work is not a blocker.",
        {
          properties: {
            key: { type: "string", maxLength: 80, description: "Stable key, e.g. missing-stripe-key" },
            reason: { type: "string", maxLength: 500 },
            needs: { type: "string", enum: ["decision", "credential", "access", "external"] },
          },
          required: ["key", "reason"],
        },
        async (args, context) =>
          this.serial(() => {
            const state = guard(context, "block")
            return reportBlocker(workerHost, state, args)
          }),
      ),
      tool(
        "flag",
        "Flag a criterion that is contradictory, impossible or unsafe as written. Use this instead of gaming a check. The goal stops for the owner to review, UNLESS the contract's autonomy.decide names flag and the kind is contradictory or impossible and a criterion is named: then the engine first asks its internal decider yes/no (is the flag routine, meaning only its check or something the check depends on is wrong or has moved; does the statement hold going only by the host's recorded evidence; is the run moot). A confident answer passes the criterion or retires the run without asking the owner; anything less, and every unsafe flag, still stops for the owner. The decider judges the host's own record, with your reason as your unverified claim: nothing you write decides it.",
        {
          properties: {
            criterion: { type: "string" },
            kind: { type: "string", enum: ["contradictory", "impossible", "unsafe"] },
            reason: { type: "string", maxLength: 800 },
          },
          required: ["kind", "reason"],
        },
        async (args, context) =>
          this.serial(async () => {
            const state = guard(context, "flag")
            return this.flagGoal(workerHost, state, args)
          }),
      ),
      tool(
        "wait",
        "Pause the loop without spending tokens while an external process runs (a build, a deploy, CI). The host resumes the goal after the given seconds.",
        {
          properties: {
            seconds: { type: "number", minimum: 10, maximum: 3000 },
            reason: { type: "string", maxLength: 300 },
          },
          required: ["seconds", "reason"],
        },
        async (args, context) =>
          this.serial(() => {
            const state = guard(context, "wait")
            return scheduleWait(workerHost, state, args)
          }),
      ),
      tool(
        "validate",
        "Validate a goal's contract by slug and report every problem. Use while writing a goal.",
        { properties: { slug: { type: "string", maxLength: 64 } }, required: ["slug"] },
        async (args) => {
          const read = this.store.readContract(String(args.slug))
          if (!read) return `No file at ${this.store.roots.goalsRel}/${args.slug}/goal.yaml`
          return `${formatIssues(read.issues)}${read.contract ? `\nlock ${read.lock.slice(0, 12)} · ${read.contract.criteria.length} criteria (${read.contract.criteria.filter((c) => isHostCheck(c.check)).length} host-checked), ${read.contract.invariants.length} invariants` : ""}`
        },
      ),
      tool(
        "start",
        `Start a validated goal only after genuine owner approval: a bound native choice, an explicit actual owner chat instruction for the exact previously displayed contract/session/mode, or the owner's /goal start. The host fetches and consumes chat itself once; expired form answers, worker text and changed targets cannot authorize it. With fresh: true the reviewed mode must create a NEW goal session, preserving this one.`,
        { properties: { slug: { type: "string", maxLength: 64 }, fresh: { type: "boolean", description: "Start clean: open a new session owned by the goal, prompt the kickoff there, leave this session untouched" } }, required: ["slug"] },
        async (args, context) => {
          this.factsOf(context.sessionID).busy = true
          const chat = await this.launchFromOwnerChat(context.sessionID, String(args.slug), args.fresh === true)
          if (chat !== undefined) return chat
          const approval = launchApproval(this.approvalStore, context.sessionID, this.options.launchApprovalMs)
          if (!approval) {
            // T068: a refusal names what was observed so the agent can
            // self-correct instead of guessing between never-asked, wrong
            // label and expired. An expired approval leaves its record on
            // disk (any age); a wrong label is known from the last form
            // answer in memory.
            const seen = this.factsOf(context.sessionID).lastFormAnswer
            const diskRecord = readLaunchApprovals(this.approvalStore)[context.sessionID]
            const matched = (label?: string) => !!label && (label === LAUNCH_LABEL || label.startsWith(LAUNCH_LABEL))
            const detail = diskRecord && matched(diskRecord.label) && Date.now() - diskRecord.at > this.options.launchApprovalMs
              ? `the approval expired (a ${Math.round(this.options.launchApprovalMs / 60_000)}-minute window; restarts keep it until then)`
              : !seen || seen.labels.some(matched)
                ? "no launch approval was seen in this session"
                : `the owner's last answer was ${JSON.stringify(seen.labels[0] ?? "")}, which does not start with "${LAUNCH_LABEL}"`
            throw new Error(
              `Launching a goal needs the owner's approval: ${detail}. Use a fresh exact native review, or an explicit actual owner start instruction for the already displayed unchanged draft. No expired choice was replayed; restarting does not authorize it.`,
            )
          }
          if (!approval.slug || !approval.lock || approval.fresh !== false || approval.slug !== String(args.slug) || args.fresh === true)
            throw new Error("Legacy launch approval does not bind this goal/contract/mode. Use goal_prepare_launch for an exact native review; nothing started.")
          clearLaunchApproval(this.approvalStore, context.sessionID)
          return this.startGoal(context.sessionID, String(args.slug), "tool", { expectedLock: approval.lock, decisionId: `legacy:${approval.formID}` })
        },
      ),
      tool(
        "verdict",
        "Verifier only: record your verdict for every criterion you were asked to judge.",
        {
          properties: {
            verdicts: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  id: { type: "string" },
                  verdict: { type: "string", enum: ["proven", "not_proven", "contradicted"] },
                  reason: { type: "string", maxLength: 600 },
                  evidence: { type: "array", items: { type: "object", additionalProperties: false, properties: { path: { type: "string" }, quote: { type: "string", maxLength: 2000 } }, required: ["path", "quote"] } },
                },
                required: ["id", "verdict"],
              },
            },
          },
          required: ["verdicts"],
        },
        async (args, context) => {
          if (String(context.agent) !== this.options.verifierAgent && !this.scopedVerifierAgents.has(String(context.agent))) throw new Error("goal_verdict is reserved for the goal verifier.")
          const verdicts: VerifierVerdict[] = (args.verdicts ?? []).map((v: any) => ({ id: String(v.id).toUpperCase(), verdict: v.verdict, ...(v.reason ? { reason: String(v.reason) } : {}), evidence: Array.isArray(v.evidence) ? v.evidence.map((e: any) => ({ path: String(e.path), quote: String(e.quote) })) : [] }))
          this.verifierInbox.set(String(context.sessionID), verdicts)
          return "Verdict recorded. You are done; end your turn."
        },
        { permission: "goal_verdict" },
      ),
    ]

    this.registrations.push(
      await this.ctx.tool.transform((editor: any) => {
        for (const t of tools) editor.add(t)
      }),
    )
  }
}

// ───────────────────────────── helpers

/** Build a user message for the context hook from the host's own Message class. */
function makeUserMessage(messages: any[], text: string): any {
  const sample = messages.find((m) => m?.role === "user") ?? messages[0]
  const Ctor = sample?.constructor
  if (Ctor && typeof Ctor.user === "function") return Ctor.user(text)
  return { role: "user", content: [{ type: "text", text }] }
}

