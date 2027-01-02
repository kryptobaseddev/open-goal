// Run state for one goal and the rules about who may change it. The worker
// model can report progress, claim, block, flag and wait; only the owner (or the
// host acting on owner policy) can start, resume, pause, abort or approve.
import { uptime } from "node:os"
import type { Contract } from "../contract/types"
import type { HarnessIdentity } from "./harness-identity"
import type { LockSkew } from "../contract/provider"
import type { LedgerInput } from "./store"
import type { GoalExternalWait } from "../contract/goal-wait"
import { restsOnBlocker, restsOnOrder } from "./unblock"

export type Status =
  | "running"
  | "waiting"
  | "verifying"
  | "paused"
  | "blocked"
  | "needs_review"
  | "budget_limited"
  | "backstop_limited"
  | "complete"
  | "failed"
  | "aborted"
  | "superseded"

export const ACTIVE: readonly Status[] = ["running", "waiting", "verifying"]
export const TERMINAL: readonly Status[] = ["complete", "failed", "aborted", "superseded"]
export const isActive = (s: Status) => ACTIVE.includes(s)
export const isTerminal = (s: string) => (TERMINAL as readonly string[]).includes(s)

/** The newest run by `updatedAt` (the first one listed on a tie), skipping
 *  absent records; with `live` (the default) only non-terminal runs count. */
export function newestRun(runs: Iterable<RunState | undefined>, live = true): RunState | undefined {
  let newest: RunState | undefined
  for (const run of runs) if (run && (!live || !isTerminal(run.status)) && (!newest || (run.updatedAt ?? 0) > (newest.updatedAt ?? 0))) newest = run
  return newest
}

/** Criterion board: `stale` = a proof no longer binds the bytes it cited; `disputed` = host passed but verifier did not, for the owner to settle. */
export type CriterionStatus = "unknown" | "pass" | "fail" | "claimed" | "stale" | "disputed"

export type CriterionState = {
  status: CriterionStatus
  /** T297: `decider` is a pass the internal decider gave a routine flag; verification honours it only with the run's `criterion-decided` ledger line. */
  by?: "host" | "verifier" | "verifier-fallback" | "human" | "disputed" | "decider"
  at?: number
  detail?: string
  /** sha256 of every file the verifier cited when this criterion was proven, keyed by path; optional so older runs still parse. */
  evidence?: { files: Record<string, string>; at?: number }
  rejections: number
  /** T430: where this criterion stood first, when it came here by a split or combine. */
  from?: { goal: string; run: string; criterion: string }
}

/** How a decider-given pass reads wherever a criterion is listed: the recorded decider, decision and confidence; undefined otherwise. Pure. */
export const decidedNote = (c: { status?: string; by?: string; detail?: string }): string | undefined =>
  c?.status === "pass" && c?.by === "decider" ? c.detail?.trim() || "decided internally" : undefined

export type PendingKind = "kickoff" | "continue" | "verdict" | "recovery" | "wrapup" | "resume" | "unblock"

/** The exact process that produced a run.json generation; the start wall clock makes a reused PID a different writer. */
export type RunWriter = { pid: number; startedAt: number; sessionID: string }

/** T398: which lead run launched a run, and how start found it: named by --parent-run (flag), the parent session's one
 *  running goal in the project (local) or on the machine (lineage), several such goals (ambiguous), or none. A run whose
 *  id is null is never matched to a lead by its session alone (src/cli/children.ts). */
export type ParentRun = { id: string | null; source: "flag" | "local" | "lineage" | "ambiguous" | "none" }
export const PARENT_RUN_SOURCES: readonly ParentRun["source"][] = ["flag", "local", "lineage", "ambiguous", "none"]

export type Handoff = { fromSessionID: string; toSessionID: string; agent?: string; model?: { providerID: string; id: string; variant?: string }; fallback?: string; /** v0.8.0: the generated handoff document, relative to the goal folder. */ file?: string }

/** How far a tick has parsed the transcript, and when (`at`); `anchor` is sha256 of the first 4 KB and the 4 KB before `offset` (none: one full read). */
export type TranscriptCursor = { path: string; ino: number; offset: number; anchor?: string; at?: number }

/** Who started the run, for whom, under which delegation and from where, as the starting surface gave them; recorded, not enforced. */
export type StartProvenance = { actor?: string; onBehalfOf?: string; delegation?: string; source?: string; agent?: string }

export type RunState = {
  version: 1
  slug: string
  title: string
  /** T061: copied from the contract at start so the registry/rebuild keep it. */
  priority?: "low" | "medium" | "high"
  /** Which harness produced this run and what it can deliver; optional so older runs still parse. */
  harness?: HarnessIdentity
  /**
   * T212: the harness session this run's Stops are bound to: sealed at start when a session is recorded
   * (`ocg start --session` / an engine start on a tick harness), otherwise by the first Stop that drives it from the Stop
   * payload's own session id (which the model does not write). A run bound to one session is never driven by another
   * session's Stop, so a killed tick's run is recovered by the Stop of the session it belongs to.
   */
  bound?: { harness: string; sessionID: string; at: number }
  sessionID: string
  runId: string
  lock: string
  /** Monotonic generation: every accepted host write stamps the next; a writer may replace the row only when disk is not ahead of its snapshot (absent: 0). */
  revision?: number
  /**
   * T249 review: the tick verification this `verifying` run belongs to. Its token is bound to the tick's verify-start
   * and survives a later run bump (an `ocg claim` write) that does not change the verification; cleared when the tick's
   * verdict or owner verify begins. A legacy verifying run has none.
   */
  verifyTick?: { token: string; at: number; pid?: number; deadlineAt?: number }
  /** T433: a Stop recorded this turn and has not answered it yet. Still set at the next Stop, that hook was killed: the agent was never told to go on. */
  unanswered?: true
  /** T401: the continuation driver and terminal the first driven Stop recorded; a later Stop naming another terminal is refused. */
  driver?: { kind: "orca"; terminal: string; at: number }
  /** T461: the ledger lines of the last take-over, each with its `takeoverAt`. They are appended after the run is written; what a killed take-over left out is added by the next one. */
  takeoverLines?: LedgerInput[]
  /** T172: the process that wrote the bytes this snapshot carries. */
  writtenBy?: RunWriter
  /** T172: wall clock of the accepted write that produced these bytes. */
  writtenAt?: number
  status: Status
  reason?: string
  createdAt: number
  updatedAt: number
  turn: number
  /** T447: turns whose Stop found the goal resting or waiting; the turn budget does not count them. */
  restTurns?: number
  activeMs: number
  activeSince: number | null
  usage: { tokens: number; cost: number; baseTokens: number | null; baseCost: number | null }
  /** `startedAt`: T448, when the work this run measures began (epoch ms); a split or combine carries its oldest source's, absent: `createdAt`. */
  base: { commit?: string; startedAt?: number }
  fingerprint?: string
  /** T462: `voids`: verifier rounds in a row that gave no verdict that counts. */
  counters: { noProgress: number; failures: number; voids?: number }
  wrapup: boolean
  /** T407: `unblocks` counts the unblock turns already scheduled for this blocker key (drives backoff and the one-time peer request). */
  blocker?: { key: string; count: number; reason: string; needs?: string; lastTurn: number; unblocks?: number; /** T441: the timer wait during which the goal rests because of this blocker. */ rest?: string }
  criteria: Record<string, CriterionState>
  steps: Record<string, "pending" | "active" | "done">
  progress?: { note: string; next?: string; at: number; turn: number }
  verdict?: { at: number; turn: number; passed: boolean; lines: string[] }
  /**
   * The environment captured at the last verdict. Optional and additive: a run
   * written before this field existed simply has none, and the next verdict
   * captures one without claiming a change.
   */
  environment?: { at: number; packageVersion?: string; head?: string; tagCommit?: string; tagOnHead?: boolean }
  claim?: { at: number; turn: number; summary: string; evidence: Record<string, string> }
  /** T462: the verifier round that still judges the open claim, in a process of its own; the Stop after it takes its verdict. */
  round?: { id: string; claimAt: number; lock: string; at: number; until: number; pid: number }
  /** T408: the CLEO T15869 descriptor (goal_wait writes a timer one); a run.json from before T408 may hold the legacy {until, reason}. */
  wait?: GoalExternalWait | { until: number; reason: string }
  /** T408: the run's wait generation fence: set to a registered wait's generation, bumped by the resume that wins. */
  waitGeneration?: number
  pending?: { messageID: string; turn: number; at: number; kind: PendingKind }
  turnFacts: { tools: number; goalCalls: number; stepsChanged: boolean; progressRecorded: boolean }
  /** The tick's transcript cursor; a run without one (or missing totals or anchor) gets a full read that writes it. */
  transcript?: TranscriptCursor
  steers: number
  compacted: boolean
  /** last wall-clock ms the TUI/rpc was refreshed by a usage.recorded burst (T013) */
  lastUsageEmit?: number
  /** T053: what the engine is doing right now — feeds the live activity tracer. */
  activity?: { kind: "turn" | "verifying" | "verifier-child" | "cooldown" | "waiting"; since: number; until?: number; detail?: string }
  flags: Array<{ criterion?: string; kind: string; reason: string; at: number }>
  /** Owner-blessed protected paths: each is exempt from the integrity check only while its working copy equals the blessed blob. */
  blessed?: Array<{ path: string; commit: string; blob: string; at: number }>
  amendments: Array<{ change: string; rationale: string; at: number; status: "proposed" | "accepted" | "rejected" }>
  handoff?: Handoff
  /** T430: the goals this one's criteria moved to, one entry per split or combine and goal: the criterion's id here and its id there. */
  became?: Array<{ move: string; goal: string; run: string; criteria: Record<string, string>; /** T446: the same for the steps. */ steps?: Record<string, string> }>
  /** T446: the timer wait during which the goal rests because everything open in it waits for another goal, and how often in a row it did. */
  orderRest?: { waitId: string; count: number }
  /** T459: a rest ended by itself and nobody has worked on the goal since, so its wall clock still stands (a Stop harness without a driver goes on at its next prompt). */
  unattended?: true
  /** The session that launched this run, as the host observed it; never taken from a tool argument or the contract. */
  parentSessionID?: string
  /** T398: the lead run that launched this run, and how start found it (parent-run.ts ParentRun): set whenever the run has a parent session, with id null when no single running goal of that session could be named. */
  parentRun?: ParentRun
  /** T207: sessions this run was attached away from; they stay its workers. */
  workers?: string[]
  /** T277: the start's provenance. Optional and additive: a run started without it has none. */
  provenance?: StartProvenance
  /** v0.8.0: peer availability announcements and the candidates they produced. */
  peer?: {
    lastAt?: number
    outstanding?: { id: string; at: number }
    lastReplyAt?: number
    /** Bounded best-effort polling of the outstanding announcement. */
    polls?: number
    candidates?: Array<{ source: "peer"; project: string; taskId?: string; title: string; from?: string; messageId?: string; at?: number }>
  }
  /** What each declared workstream has returned; optional so older runs still parse. */
  workstreams?: Record<string, import("./workstreams").WorkstreamState>
  /** T276: the core provider whose lock skew this run has journalled (contract-lock-skew, once per run). */
  lockSkew?: string
}

/** T348: the in-process engine drives only a run recorded for the OpenCode harness (or an older run with no recorded
 *  harness whose latest turn line is not a tick's); a run recorded for a Stop-tick harness (claude, codex, kimi,
 *  hermes, antigravity, pi, t3code, unknown) is driven by its tick, and the OpenCode engine must never admit, continue or pause
 *  it. T348 round 3: a harnessless run ticked by v0.9.4 or earlier is recognised by its latest turn line (type turn,
 *  kind tick) and treated as tick-driven. */
export const opencodeDriven = (state: Pick<RunState, "harness">, events: readonly { type?: unknown; kind?: unknown }[] = []): boolean => {
  if (state.harness) return state.harness.name === "opencode"
  const lastTurn = events.findLast((e) => e?.type === "turn")
  return lastTurn?.kind !== "tick"
}

export function initialRun(contract: Contract, args: { sessionID: string; runId: string; lock: string; commit?: string; harness?: HarnessIdentity; now?: number }): RunState {
  const now = args.now ?? Date.now()
  const first = contract.plan.find((s) => !s.depends_on?.length)
  return {
    version: 1,
    slug: contract.id,
    title: contract.title,
    ...(contract.priority ? { priority: contract.priority } : {}),
    ...(args.harness ? { harness: args.harness } : {}),
    // T212 (review round 1): a run started for a recorded harness session is sealed to it now, so its own Stops drive it
    // and no other session's Stop can take it over.
    ...(args.harness && args.harness.name !== "opencode" && args.sessionID ? { bound: { harness: args.harness.name, sessionID: args.sessionID, at: now } } : {}),
    sessionID: args.sessionID,
    runId: args.runId,
    lock: args.lock,
    revision: 0,
    status: "running",
    createdAt: now,
    updatedAt: now,
    turn: 0,
    activeMs: 0,
    activeSince: now,
    usage: { tokens: 0, cost: 0, baseTokens: null, baseCost: null },
    base: args.commit ? { commit: args.commit } : {},
    counters: { noProgress: 0, failures: 0 },
    wrapup: false,
    criteria: Object.fromEntries([...contract.criteria, ...contract.invariants].map((c) => [c.id, { status: "unknown", rejections: 0 } as CriterionState])),
    steps: Object.fromEntries(contract.plan.map((s) => [s.id, s === first ? "active" : "pending"])),
    turnFacts: { tools: 0, goalCalls: 0, stepsChanged: false, progressRecorded: false },
    steers: 0,
    compacted: false,
    flags: [],
    amendments: [],
  }
}

/** T440: when this computer started. Only a test (NODE_ENV=test) may state another time, in OCGOAL_BOOTED_AT (ms). */
const bootedAt = (): number => {
  const { NODE_ENV, OCGOAL_BOOTED_AT } = process.env
  return NODE_ENV === "test" && OCGOAL_BOOTED_AT ? Number(OCGOAL_BOOTED_AT) : Date.now() - uptime() * 1000
}

/**
 * T440: the active time since `activeSince` that is not booked yet. When the computer was started after the run's last write, the time
 * between the two is left out: nobody worked then. What came before that write counts, whether it was booked or not.
 */
export function sinceActive(state: Pick<RunState, "activeSince" | "updatedAt">, now: number): number {
  if (state.activeSince === null) return 0
  const booted = bootedAt(), seen = Math.max(state.activeSince, state.updatedAt ?? 0)
  return Math.max(0, now - state.activeSince - (booted <= now ? Math.max(0, booted - seen) : 0))
}

/** A session works on the goal now, so its wall clock may run (T459). */
export const atWork = (state: RunState): RunState => {
  state.unattended = undefined
  return state
}
/** T459: whether wall time counts now. Time a goal rests, for a blocker or for another goal, is nobody's work; a wait the worker asked for counts. */
const clockRuns = (state: RunState): boolean => isActive(state.status) && !state.unattended && !(state.status === "waiting" && (restsOnBlocker(state) || restsOnOrder(state)))

/** Book the active (running/waiting/verifying) wall time up to now. Every write does this before it moves `updatedAt`, or the time off could no longer be told. */
export function account(state: RunState, now = Date.now()): RunState {
  if (state.activeSince !== null) {
    // T447: a clock set back leaves the start ahead of now; it is now, so the count goes on instead of standing until the clock catches up.
    if (state.activeSince > now) state.activeSince = now
    state.activeMs += sinceActive(state, now)
    // Never back: time that is booked is not counted again.
    state.activeSince = clockRuns(state) ? Math.max(now, state.activeSince) : null
  } else if (clockRuns(state)) state.activeSince = now
  state.updatedAt = now
  return state
}

/** Move to a new status, keeping the active clock honest. */
export function setStatus(state: RunState, status: Status, reason?: string, now = Date.now()): RunState {
  account(state, now)
  state.status = status
  state.reason = reason
  state.activeSince = clockRuns(state) ? now : null
  if (!isActive(status)) state.pending = undefined
  return state
}

export type OwnerAction = "pause" | "resume" | "abort" | "verify" | "approve" | "reject" | "amend" | "archive" | "revert" | "rebase" | "bless" | "rebind"

/** Owner transitions; returns an error string when the action does not apply. */
export function ownerCan(state: RunState, action: OwnerAction): string | undefined {
  switch (action) {
    case "pause":
      // T444: a pause the engine made becomes the owner's, so no take-over or agent resume lifts it any more.
      return isActive(state.status) || pausedByEngine(state) ? undefined : `goal is ${state.status}`
    case "resume":
      return ["paused", "blocked", "needs_review", "budget_limited", "backstop_limited"].includes(state.status) ? undefined : `goal is ${state.status}; only a stopped goal can resume`
    case "abort":
      return isTerminal(state.status) ? `goal is already ${state.status}` : undefined
    case "verify":
      return isTerminal(state.status) ? `goal is ${state.status}` : undefined
    case "revert":
      return isTerminal(state.status) ? `goal is ${state.status}` : state.status === "verifying" ? "goal is verifying; wait for its verdict" : undefined
    case "bless":
    case "rebase":
      // The baseline is what verification measures from, so it never moves mid-verification; terminal history is not rewritten.
      return isTerminal(state.status)
        ? `goal is ${state.status}; a finished run has no baseline to move`
        : state.status === "verifying"
          ? "goal is verifying; wait for its verdict before rebasing the baseline"
          : undefined
    case "amend":
      // Amendment re-locks a live contract; a terminal goal is superseded, never rewritten.
      return isTerminal(state.status) ? `goal is ${state.status}; write a new goal or supersede it instead` : undefined
    case "archive":
      // Demote-never-delete applies to finished work; a live goal is aborted first, never archived mid-flight.
      return isTerminal(state.status) ? undefined : `goal is ${state.status}; abort it before archiving`
    case "approve":
    case "reject":
      return isTerminal(state.status) ? `goal is ${state.status}` : undefined
    case "rebind":
      // T345: the owner may move a live run's bound harness session (a session that never stops), but not mid-verification.
      return isTerminal(state.status) ? `goal is ${state.status}; a finished run has no session to rebind` : state.status === "verifying" ? "goal is verifying; wait for its verdict before rebinding its session" : undefined
  }
}

export type ModelAction = "progress" | "claim" | "block" | "unblock" | "flag" | "wait" | "amend"

/** The worker may only act on a goal that is running in its own session. */
export function modelCan(state: RunState | undefined, action: ModelAction): string | undefined {
  if (!state) return "no goal is running in this session"
  if (isTerminal(state.status)) return `the goal is ${state.status}`
  if (state.status === "verifying" && action !== "progress") return "the host is verifying your last claim; end your turn"
  // A goal awaiting owner review still records progress notes: a note changes no status, criterion or flag.
  if (action === "progress" && state.status === "needs_review") return undefined
  if (!["running", "waiting", "verifying"].includes(state.status)) return `the goal is ${state.status}; the owner must resume it`
  return undefined
}

export const budgetUse = (state: RunState, contract: Contract, now = Date.now()) => {
  const active = state.activeMs + sinceActive(state, now)
  const b = contract.budget
  const parts: Array<{ name: "turns" | "wall" | "tokens" | "cost"; used: number; limit: number }> = []
  // T447: Stops that found the goal resting or waiting did no work on it, so they spend none of its turns.
  if (b.turns) parts.push({ name: "turns", used: state.turn - (state.restTurns ?? 0), limit: b.turns })
  if (b.wallMs) parts.push({ name: "wall", used: active, limit: b.wallMs })
  if (b.tokens) parts.push({ name: "tokens", used: state.usage.tokens, limit: b.tokens })
  if (b.cost_usd) parts.push({ name: "cost", used: state.usage.cost, limit: b.cost_usd })
  const ratio = parts.reduce((max, p) => Math.max(max, p.used / p.limit), 0)
  return { active, parts, ratio }
}

/** T367: the stopped statuses whose Stops hold read-only (no turn, scan or git spawn). */
export const STOP_HELD_STATUSES: readonly Status[] = ["paused", "budget_limited", "backstop_limited"]
export const holdsStopReadOnly = (status: Status): boolean => STOP_HELD_STATUSES.includes(status)

/** T367: why a budget_limited or backstop_limited run cannot resume under `contract`, or undefined when it can.
 *  A held run may resume only after a confirmed amendment lifted the limit: the budget is no longer spent, or the
 *  backstop's missing turn budget is now set above the run's turn count. Other statuses are not a budget hold. */
export function budgetHoldRefusal(state: RunState, contract: Contract | undefined, now = Date.now()): string | undefined {
  if (state.status === "budget_limited") {
    if (contract && budgetUse(state, contract, now).ratio < 1) return undefined
    return "The goal used its budget. Raise budget in goal.yaml and amend it, then resume, or abort it."
  }
  if (state.status === "backstop_limited") {
    const turns = contract?.budget.turns
    if (turns && state.turn < turns) return undefined
    return "The goal stopped at the turn backstop because no budget was set. Set budget.turns in goal.yaml and amend it, then resume, or abort it."
  }
  return undefined
}

/** T433: pauses the engine made because the run, its provider or its host failed; nobody asked for them, so any session may lift one. A repaired run
 *  is not among them: the repair writes the same text over every state, also over a pause the owner made. */
const ENGINE_PAUSE = /^(?:waits for its first session|stalled|no verdict could count|host restarted|provider usage limit|provider auth error|model unavailable|context overflow|repeated errors|could not send a continuation|contract unavailable|interrupted: (?:host evicted|shutdown))/

/** T444: the start of a stall pause the owner's `autonomy.on_stall: pause` (or `level: conservative`) asks for. It is not an engine pause, so only
 *  the owner lifts it; a stall pause without that rule still is one. */
export const OWNER_STALL = "waits for the owner (autonomy.on_stall: pause): "

/** T430: the session a goal made by a split or combine stands under until the first one takes it. */
export const UNHELD = "unheld:"
export const isUnheld = (run: Pick<RunState, "bound" | "sessionID">): boolean => (run.bound?.sessionID ?? run.sessionID ?? "").startsWith(UNHELD)

/** Whether the engine paused this run, not a person. */
export const pausedByEngine = (run: Pick<RunState, "status" | "reason">): boolean => run.status === "paused" && ENGINE_PAUSE.test(run.reason ?? "")

/** T433: who stopped a paused run and why, for a reader who must know whether to ask somebody. */
export const pauseSaid = (run: Pick<RunState, "reason">): string => {
  const reason = run.reason || "no reason recorded"
  if (reason.startsWith(OWNER_STALL)) return `paused as stalled, and its contract says so (autonomy.on_stall: pause), so it waits for the owner (${reason})`
  if (ENGINE_PAUSE.test(run.reason ?? "")) return `paused by the engine, not by a person (${reason})`
  return /\bby you\b|^owner sent/.test(reason) ? `paused by the owner (${reason})` : `paused and waits for a decision (${reason})`
}

/** T461: what the ledger holds since the session of this run got it: after the last start and the last rebinding. A rebinding that
 *  names its take-over time (takeoverAt) counts from that time, whether it was recovered late or only written late by a slow take-over:
 *  a Stop between the take-over and its ledger line belongs to the new session. One without a time (an owner rebind, an older version)
 *  counts from its line; the latest of them wins. */
export function sinceBinding<E extends LedgerInput>(events: readonly E[], runId: string): E[] {
  const own = events.slice(events.findLastIndex((e) => e.type === "start" && e.runId === runId) + 1)
  const rebound = (e: E) => e.type === "rebound" && e.runId === runId
  // T458: every rebinding from the moment it took effect: its takeoverAt when it names one, else the time of its line.
  const from = (e: E) => Number(e.takeoverAt) || Number(e.t) || 0
  const at = own.findLastIndex((e) => rebound(e) && !e.recovered && !e.takeoverAt)
  const late = Math.max(...own.filter((e) => rebound(e) && (e.recovered || e.takeoverAt)).map(from), 0)
  return late && late >= (own[at]?.t ?? 0) ? own.filter((e) => (e.t ?? 0) >= late) : own.slice(at + 1)
}

/** T367: the owner's resume transition on a stopped run (the engine and `ocg resume` share it). The caller has checked
 *  the guards; the fingerprint, persistence and continuation admission stay with the caller. */
export function resumeRunState(state: RunState, now = Date.now()): RunState {
  state.wait = undefined
  state.orderRest = undefined
  state.unattended = undefined
  state.counters = { noProgress: 0, failures: 0 }
  state.blocker = undefined
  state.wrapup = false
  return setStatus(state, "running", undefined, now)
}

/** T367: a confirmed amendment on a budget/backstop-held run resumes it when the amended contract lifts the
 *  limit; otherwise the run stays held. Returns whether it resumed. */
export function resumeAfterBudgetAmend(state: RunState, amended: Contract, now = Date.now()): boolean {
  if (state.status !== "budget_limited" && state.status !== "backstop_limited") return false
  if (budgetHoldRefusal(state, amended, now) !== undefined) return false
  resumeRunState(state, now)
  return true
}

/** T276: a lock only the other provider reproduces is accepted; journal the skew once per run. */
export function noteLockSkew(run: RunState, skew: LockSkew | undefined, store: { ledger(slug: string, event: LedgerInput): unknown }, source: "tick" | "engine"): void {
  if (!skew || run.lockSkew === skew.core) return
  run.lockSkew = skew.core
  store.ledger(run.slug, { type: "contract-lock-skew", runId: run.runId, ...skew, source })
}
