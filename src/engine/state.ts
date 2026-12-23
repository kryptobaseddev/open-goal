// Run state for one goal and the rules about who may change it. The worker
// model can report progress, claim, block, flag and wait; only the owner (or the
// host acting on owner policy) can start, resume, pause, abort or approve.
import type { Contract } from "../contract/types"
import type { HarnessIdentity } from "./harness-identity"
import type { LockSkew } from "../contract/provider"
import type { LedgerInput } from "./store"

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

/**
 * T178/T179: the criterion board is more than pass/fail. `stale` means a proof
 * that once stood no longer binds the bytes it cited; `disputed` means the host
 * passed the check while the verifier did not — a disagreement only the owner
 * can settle. Both are additive to the older four values, so a run.json written
 * before them still parses.
 */
export type CriterionStatus = "unknown" | "pass" | "fail" | "claimed" | "stale" | "disputed"

export type CriterionState = {
  status: CriterionStatus
  /** T297: `decider` is a pass the internal decider gave a routine flag; verification honours it only with the run's `criterion-decided` ledger line. */
  by?: "host" | "verifier" | "verifier-fallback" | "human" | "disputed" | "decider"
  at?: number
  detail?: string
  /**
   * T178: sha256 of every file the verifier cited when this criterion was
   * proven, keyed by the path it named. Optional and additive — a run written
   * before this field existed simply has none.
   */
  evidence?: { files: Record<string, string>; at?: number }
  rejections: number
}

/**
 * T297 (AC2, review round 2): how a pass the internal decider gave reads
 * wherever a criterion is listed — the status dialog, the dashboard's progress
 * tab, the /goal status text. It is the recorded detail (the decider, its
 * decision and its confidence), so nothing is lost when a toast is gone;
 * undefined for every other criterion. Pure.
 */
export const decidedNote = (c: { status?: string; by?: string; detail?: string }): string | undefined =>
  c?.status === "pass" && c?.by === "decider" ? c.detail?.trim() || "decided internally" : undefined

export type PendingKind = "kickoff" | "continue" | "verdict" | "recovery" | "wrapup" | "resume"

/** T172: the exact process that produced a run.json generation. The start wall
 * clock makes a reused PID a different writer. */
export type RunWriter = { pid: number; startedAt: number; sessionID: string }

export type Handoff = { fromSessionID: string; toSessionID: string; agent?: string; model?: { providerID: string; id: string; variant?: string }; fallback?: string; /** v0.8.0: the generated handoff document, relative to the goal folder. */ file?: string }

/**
 * T270: how far a tick has parsed the run's transcript, and the totals up to
 * there. `anchor` is sha256 of the file's first 4 KB and the 4 KB before
 * `offset`; a cursor without one (an older run) gets one full read.
 */
export type TranscriptCursor = { path: string; ino: number; offset: number; anchor?: string; toolCalls: number; ownerMessages: number; progressCall: boolean }

/**
 * T277 (CLEO decision D001): who started the run, on whose behalf, under which
 * delegation, and from where, exactly as the starting surface gave them. A lead
 * or an orchestrator starts a goal with no human step, so the start says who
 * did it. Recorded, not enforced. Every key is optional.
 */
export type StartProvenance = { actor?: string; onBehalfOf?: string; delegation?: string; source?: string; agent?: string }

export type RunState = {
  version: 1
  slug: string
  title: string
  /** T061: copied from the contract at start so the registry/rebuild keep it. */
  priority?: "low" | "medium" | "high"
  /**
   * v0.9.5: which harness produced this run and what it can deliver. Optional
   * and additive — a run written before this field existed has none and still
   * parses as `version: 1`.
   */
  harness?: HarnessIdentity
  sessionID: string
  runId: string
  lock: string
  /**
   * T172: monotonic generation of this run row. Every accepted host write
   * stamps the next value; a writer may only replace the row when the disk
   * generation it just read is not ahead of the one its snapshot carries.
   * Optional and additive — a run written before this field existed reads as
   * generation 0 and still parses as `version: 1`.
   */
  revision?: number
  /** T172: the process that wrote the bytes this snapshot carries. */
  writtenBy?: RunWriter
  /** T172: wall clock of the accepted write that produced these bytes. */
  writtenAt?: number
  status: Status
  reason?: string
  createdAt: number
  updatedAt: number
  turn: number
  activeMs: number
  activeSince: number | null
  usage: { tokens: number; cost: number; baseTokens: number | null; baseCost: number | null }
  base: { commit?: string }
  fingerprint?: string
  counters: { noProgress: number; failures: number }
  wrapup: boolean
  blocker?: { key: string; count: number; reason: string; needs?: string; lastTurn: number }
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
  wait?: { until: number; reason: string }
  pending?: { messageID: string; turn: number; at: number; kind: PendingKind }
  turnFacts: { tools: number; goalCalls: number; stepsChanged: boolean; progressRecorded: boolean }
  /**
   * T270: the tick's transcript cursor. Optional and additive: a run without
   * one, or with one missing its totals or anchor, gets a full read that writes it.
   */
  transcript?: TranscriptCursor
  steers: number
  compacted: boolean
  /** last wall-clock ms the TUI/rpc was refreshed by a usage.recorded burst (T013) */
  lastUsageEmit?: number
  /** T053: what the engine is doing right now — feeds the live activity tracer. */
  activity?: { kind: "turn" | "verifying" | "verifier-child" | "cooldown" | "waiting"; since: number; until?: number; detail?: string }
  flags: Array<{ criterion?: string; kind: string; reason: string; at: number }>
  /**
   * T193: owner-blessed protected paths. Each entry exempts one protected path
   * from the integrity check only while its working copy equals the blob the
   * owner blessed; any later edit is caught again. Optional and additive.
   */
  blessed?: Array<{ path: string; commit: string; blob: string; at: number }>
  amendments: Array<{ change: string; rationale: string; at: number; status: "proposed" | "accepted" | "rejected" }>
  handoff?: Handoff
  /**
   * T207: the session that launched this run, as the host observed it (the
   * fresh start's invoking session). Never taken from a tool argument or the
   * contract. Optional and additive.
   */
  parentSessionID?: string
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
  /**
   * T169: what each declared workstream has returned. Optional and additive — a
   * run written before this field existed has none and still parses.
   */
  workstreams?: Record<string, import("./workstreams").WorkstreamState>
  /** T276: the core provider whose lock skew this run has journalled (contract-lock-skew, once per run). */
  lockSkew?: string
}

export function initialRun(contract: Contract, args: { sessionID: string; runId: string; lock: string; commit?: string; harness?: HarnessIdentity; now?: number }): RunState {
  const now = args.now ?? Date.now()
  return {
    version: 1,
    slug: contract.id,
    title: contract.title,
    ...(contract.priority ? { priority: contract.priority } : {}),
    ...(args.harness ? { harness: args.harness } : {}),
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
    steps: Object.fromEntries(contract.plan.map((s, i) => [s.id, i === 0 ? "active" : "pending"])),
    turnFacts: { tools: 0, goalCalls: 0, stepsChanged: false, progressRecorded: false },
    steers: 0,
    compacted: false,
    flags: [],
    amendments: [],
  }
}

/** Accumulate active (running/waiting/verifying) wall time. */
export function account(state: RunState, now = Date.now()): RunState {
  if (state.activeSince !== null) {
    state.activeMs += Math.max(0, now - state.activeSince)
    state.activeSince = isActive(state.status) ? now : null
  } else if (isActive(state.status)) state.activeSince = now
  state.updatedAt = now
  return state
}

/** Move to a new status, keeping the active clock honest. */
export function setStatus(state: RunState, status: Status, reason?: string, now = Date.now()): RunState {
  account(state, now)
  state.status = status
  state.reason = reason
  state.activeSince = isActive(status) ? now : null
  if (!isActive(status)) state.pending = undefined
  return state
}

export type OwnerAction = "pause" | "resume" | "abort" | "verify" | "approve" | "reject" | "amend" | "archive" | "revert" | "rebase" | "bless"

/** Owner transitions; returns an error string when the action does not apply. */
export function ownerCan(state: RunState, action: OwnerAction): string | undefined {
  switch (action) {
    case "pause":
      return isActive(state.status) ? undefined : `goal is ${state.status}`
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
      // T183: the baseline is what verification measures from, so moving it
      // while the host is mid-verification would change the answer underneath
      // the running checks. Terminal history is not rewritten.
      return isTerminal(state.status)
        ? `goal is ${state.status}; a finished run has no baseline to move`
        : state.status === "verifying"
          ? "goal is verifying; wait for its verdict before rebasing the baseline"
          : undefined
    case "amend":
      // T038: amendment re-locks a live contract; a terminal goal gets a new
      // goal instead (supersession), never a rewrite of history.
      return isTerminal(state.status) ? `goal is ${state.status}; write a new goal or supersede it instead` : undefined
    case "archive":
      // T032: demote-never-delete applies to finished work; a live goal is
      // aborted first, never archived mid-flight.
      return isTerminal(state.status) ? undefined : `goal is ${state.status}; abort it before archiving`
    case "approve":
    case "reject":
      return isTerminal(state.status) ? `goal is ${state.status}` : undefined
  }
}

export type ModelAction = "progress" | "claim" | "block" | "flag" | "wait" | "amend"

/** The worker may only act on a goal that is running in its own session. */
export function modelCan(state: RunState | undefined, action: ModelAction): string | undefined {
  if (!state) return "no goal is running in this session"
  if (isTerminal(state.status)) return `the goal is ${state.status}`
  if (state.status === "verifying" && action !== "progress") return "the host is verifying your last claim; end your turn"
  // T193: a goal stopped for the owner's review still records progress notes.
  // A note changes no status, criterion or flag, and refusing it left the goal
  // store stale for days while work went on under owner steering.
  if (action === "progress" && state.status === "needs_review") return undefined
  if (!["running", "waiting", "verifying"].includes(state.status)) return `the goal is ${state.status}; the owner must resume it`
  return undefined
}

export const budgetUse = (state: RunState, contract: Contract, now = Date.now()) => {
  const active = state.activeMs + (state.activeSince !== null ? Math.max(0, now - state.activeSince) : 0)
  const b = contract.budget
  const parts: Array<{ name: "turns" | "wall" | "tokens" | "cost"; used: number; limit: number }> = []
  if (b.turns) parts.push({ name: "turns", used: state.turn, limit: b.turns })
  if (b.wallMs) parts.push({ name: "wall", used: active, limit: b.wallMs })
  if (b.tokens) parts.push({ name: "tokens", used: state.usage.tokens, limit: b.tokens })
  if (b.cost_usd) parts.push({ name: "cost", used: state.usage.cost, limit: b.cost_usd })
  const ratio = parts.reduce((max, p) => Math.max(max, p.used / p.limit), 0)
  return { active, parts, ratio }
}

/** T276: a lock only the other provider reproduces is accepted; journal the skew once per run. */
export function noteLockSkew(run: RunState, skew: LockSkew | undefined, store: { ledger(slug: string, event: LedgerInput): unknown }, source: "tick" | "engine"): void {
  if (!skew || run.lockSkew === skew.core) return
  run.lockSkew = skew.core
  store.ledger(run.slug, { type: "contract-lock-skew", runId: run.runId, ...skew, source })
}
