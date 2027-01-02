// T290: the declarations of @cleocode/goal/status (dist/status.js), self-contained:
// they import nothing, so a consumer under any moduleResolution (NodeNext
// included) gets these exact types and nothing from src/. Hand-kept; build:cli
// copies this file to dist/status.d.ts, and test/unit/status-api-types.test.ts
// fails typecheck when a type here drifts from src/cli/status.ts.

export type Status = "running" | "waiting" | "verifying" | "paused" | "blocked" | "needs_review" | "budget_limited" | "backstop_limited" | "complete" | "failed" | "aborted" | "superseded"
export type CriterionStatus = "unknown" | "pass" | "fail" | "claimed" | "stale" | "disputed"
export type StartProvenance = { actor?: string; onBehalfOf?: string; delegation?: string; source?: string; agent?: string }
export type HarnessName = "opencode" | "claude" | "codex" | "hermes" | "kimi" | "antigravity" | "pi" | "t3code" | "unknown"
export type HarnessIdentity = { name: HarnessName; version: string | null; capabilities: string[] | null; continuationLimit?: number; continuationDriver?: "orca" }
export type CleoGate = "implemented" | "testsPassed" | "qaPassed"

/** One CLEO evidence atom; the rollup reads `kind` and, for `satisfies`, `targetAcAlias`. */
export type CleoEvidenceAtom = { kind?: string; targetAcAlias?: string }

/**
 * A task as CLEO's full record carries it (`cleo show <id> --full`), trimmed to what
 * the rollup reads. No index signature and null where CLEO has null, so CLEO's own
 * Task and TaskRecord assign to it as they are.
 */
export type CleoTaskRecord = {
  id?: string
  title?: string
  status?: string
  /** Only the count matters: row N is `AC<N>`. */
  acceptance?: unknown[]
  verification?: {
    gates?: Partial<Record<CleoGate, boolean | null>>
    evidence?: Partial<Record<CleoGate, { atoms?: CleoEvidenceAtom[] }>>
  } | null
}

/** One row of `cleo saga members <saga>` (`data.members[]`). */
export type CleoSagaMember = { epicId: string }

/** CLEO's `cleo saga rollup <saga>` aggregate (`data`); no `total` means no aggregate. */
export type CleoSagaCounts = { total: number; done?: number; active?: number; blocked?: number; pending?: number; completionPct?: number }

type Read<T> = T | null | undefined | Promise<T | null | undefined>
/** T292: the typed reads the rollup needs; a method that throws or returns undefined is listed in `unread`. */
export type CleoReader = {
  /**
   * One task's record. For a saga or an epic only `title` and `status` are read; for a
   * declared task outside the epics (when `tasks` is absent) the full record.
   */
  task(id: string): Read<CleoTaskRecord>
  /** Optional batch: the full records of the declared tasks outside the epics, in one read. */
  tasks?(ids: string[]): Read<CleoTaskRecord[]>
  /** Every direct child of an epic, as full records. */
  children(epicId: string): Read<CleoTaskRecord[]>
  sagaMembers(sagaId: string): Read<CleoSagaMember[]>
  rollup(sagaId: string): Read<CleoSagaCounts>
}

export type GoalCriterionRollup = { id: string; statement: string; status: CriterionStatus; essential: boolean; proves: string[] }
export type CleoTaskProof = {
  id: string
  title: string
  status: string
  proven: boolean
  gates: Record<CleoGate, boolean>
  unprovenGates: CleoGate[]
  evidenceAtoms: number
  acs: { total: number; proven: number; open: string[] }
}
export type CleoProofTotals = { tasks: number; proven: number; unproven: number; closed: number; acs: { total: number; proven: number; unproven: number } }
export type CleoEpicRollup = { id: string; title?: string; status?: string; tasks: CleoTaskProof[]; proof: CleoProofTotals }
export type CleoSagaRollup = {
  id: string
  title?: string
  status?: string
  cleo?: { total: number; done: number; active: number; blocked: number; pending: number; completionPct: number }
  epics: CleoEpicRollup[]
  proof: CleoProofTotals
}
export type CleoRollup = {
  schemaVersion: 1
  source: "cleo-cli"
  goal: GoalCriterionRollup[]
  saga: CleoSagaRollup | null
  epics: CleoEpicRollup[]
  tasks: CleoTaskProof[]
  totals: CleoProofTotals
  unread: string[]
}

export declare const STATUS_SCHEMA_VERSION = 1
export type StatusCriterion = { id: string; statement: string; status: CriterionStatus; essential: boolean; invariant: boolean; by: string | null; detail: string | null }

/** T368: one locked plan step, in contract order, with its run.json status. */
export type GoalPlanStep = { id: string; title: string; status: "pending" | "active" | "done" }
/** T368: the last progress note from run.json, with `next` absent when none was recorded. */
export type GoalProgress = { note: string; next?: string; at: number; turn: number }

/** T421: the Stop dispatcher as the harness's config files say; `missing` means no turn end can reach the goal. */
export type StopHookStatus = {
  state: "installed" | "missing" | "unknown"
  /** Codex only: `recorded` when Codex holds a trust record for the entry (whether it still matches is not checked), else `awaiting`. */
  trust?: "recorded" | "awaiting"
  file: string | null
  note: string
  fix?: string
}

/** T345: a run bound to a harness session: the bound session, how many Stops came from it (0 = none arrived), and a note. */
export type BoundRunStatus = {
  harness: string
  sessionID: string
  at: number
  stops: number
  seen: boolean
  note: string
}

/** T456: the one session whose Stops drive a live run, and the way on when it is gone or came back under another id. */
export type RunSession = { sessionID: string; note: string }

/** T401: a running run whose continuation driver has not started its next turn: the newest drive line, how long ago, and why. */
export type DriveStall = {
  reason: "driving" | "drive-failed" | "drive-result" | "drive-skipped" | "drive-refused" | "driver-mismatch" | "drive-claim"
  turn: number | null
  since: number
  note: string
}

/** T249: a run left verifying by a legacy verify-start (pre-T212 no producer, or a tick line from v0.14.3 with no revision). */
/** T408: a descriptor wait as status shows it. */
export type WaitSummary = {
  waitId: string
  generation: number
  kind: string
  target: string
  awaits: string | null
  reason: string
  evaluation: "host" | "model"
  createdAt: number
  nextCheckAt: number
  checks: number
  lastCheckedAt: number | null
  lastError: string | null
  expiresAt: number | null
}
/** T408: a host-evaluated wait nobody is checking, with the command that restarts its evaluator. */
export type WaitStall = { waitId: string; generation: number; since: number; note: string; remedy: string }
export type StrandedVerification = {
  reason: "legacy-verify-start" | "legacy-tick-verify-start"
  since: number | null
  note: string
  resume: string
  abort: string
}

/** What `ocg status --json` prints (no slug): the live goal, else the newest finished one, else status "none". */
export type GoalStatusJson = {
  schemaVersion: typeof STATUS_SCHEMA_VERSION
  goal: string | null
  runId: string | null
  title: string
  status: Status | "none"
  priority?: "low" | "medium" | "high"
  harness?: HarnessIdentity
  bound?: BoundRunStatus
  /** T456: the session a live run belongs to, and how another one takes it over. */
  session?: RunSession
  /** T421: optional and additive; a live run's Stop dispatcher, on a harness that needs one. */
  stopHook?: StopHookStatus
  recovery?: StrandedVerification
  driveStall?: DriveStall
  /** T408: optional and additive; the run's descriptor wait. */
  wait?: WaitSummary
  /** T425: optional and additive; whether the host wait has a live evaluator process. */
  waitEvaluator?: { pid: number | null; live: boolean }
  /** T408: optional and additive; a waiting run's host-evaluated wait nobody is checking. */
  waitStall?: WaitStall
  turn: number
  /** T447: of `turn`, the Stops that found the goal resting or waiting; the turn budget does not count them. Present only when there are any. */
  restTurns?: number
  reason: string | null
  criteria: StatusCriterion[]
  /** T373: why `criteria` carries no text; absent when the locked contract was read. */
  criteriaReason?: string
  /** T377: why `budget` carries no limits; absent when the locked contract was read. */
  budgetReason?: string
  proven: number
  total: number
  steps: GoalPlanStep[] | null
  stepsReason?: string
  progress: GoalProgress | null
  cleo?: CleoRollup
  workstreams?: Array<{ id: string; title: string; task: string; worker: string; done_when: string; status: string; reason?: string; at?: number }>
  workstreamsProven?: { total: number; accepted: number; rejected: number; pending: number; proven: boolean }
  budget: { ratio: number; parts: Array<{ name: string; used: number; limit: number }> } | null
  verdict: { passed: boolean; lines: string[]; turn: number } | null
  blocker: { key: string; count: number; reason: string } | null
  updatedAt: number
  /** T438: optional and additive; the goal asked for by slug lies in the archive, so nothing continues it. */
  archived?: true
}
/** The schemaVersion 1 object `ocg status --json` prints (no slug), as CLEO names it. */
export type GoalRuntimeStatus = GoalStatusJson

export declare const GOAL_STATE_SCHEMA = "open-goal.status/v1"
export type GoalHold =
  | { kind: "blocker"; reason: string; count: number; needs: string | null }
  | { kind: "wait"; reason: string; until: number }
  | { kind: "pending"; reason: string; since: number }
/** What `ocg status --json <slug>` prints: one goal in open-goal.status/v1. */
export type GoalStateJson = {
  schema: typeof GOAL_STATE_SCHEMA
  slug: string
  state: "live" | "finished" | "missing"
  status: Status | "draft" | null
  runId: string | null
  lock: string | null
  harness: string | null
  turn: number | null
  /** T447: of `turn`, the Stops that found the goal resting or waiting; the turn budget does not count them. Present only when there are any. */
  restTurns?: number
  lastTick: { at: number; turn: number } | null
  holds: GoalHold[]
  steps: GoalPlanStep[] | null
  stepsReason?: string
  progress: GoalProgress | null
  updatedAt: number | null
  /** T426: optional and additive; as in the reply without a slug, all three null when unknown (`provenReason` says why) or missing. */
  title?: string | null
  proven?: number | null
  total?: number | null
  provenReason?: string
  provenance?: StartProvenance
  bound?: BoundRunStatus
  /** T456: the session a live run belongs to, and how another one takes it over. */
  session?: RunSession
  /** T421: optional and additive; a live run's Stop dispatcher, on a harness that needs one. */
  stopHook?: StopHookStatus
  recovery?: StrandedVerification
  driveStall?: DriveStall
  /** T408: optional and additive; the run's descriptor wait. */
  wait?: WaitSummary
  /** T425: optional and additive; whether the host wait has a live evaluator process. */
  waitEvaluator?: { pid: number | null; live: boolean }
  /** T408: optional and additive; a waiting run's host-evaluated wait nobody is checking. */
  waitStall?: WaitStall
}

/** A status read with no honest answer: E_STATUS (not a goal id) or E_STATE_CORRUPT (an unreadable run.json). */
export declare class GoalStateError extends Error {
  readonly code: "E_STATUS" | "E_STATE_CORRUPT"
  constructor(code: "E_STATUS" | "E_STATE_CORRUPT", message: string)
}

/** T292: cleo answers the rollup's reads in-process; without it the cleo CLI is spawned. */
export type ReadStatusOptions = { slug?: string; env?: Readonly<Record<string, string | undefined>>; cleo?: CleoReader }

/**
 * The object `ocg status --json [<slug>]` prints, read in-process and read-only.
 * The CLEO rollup's `cleo` runs in projectRoot. Throws GoalStateError or an I/O error.
 */
export declare function readStatus(projectRoot: string, opts: ReadStatusOptions & { slug: string }): Promise<GoalStateJson>
export declare function readStatus(projectRoot: string, opts?: ReadStatusOptions & { slug?: undefined }): Promise<GoalRuntimeStatus>
export declare function readStatus(projectRoot: string, opts?: ReadStatusOptions): Promise<GoalRuntimeStatus | GoalStateJson>
/**
 * T438: the complete status (criteria, budget, CLEO rollup) of one named goal, live, finished or archived, whichever other goals are
 * live; what `ocg status --json --full <slug>` prints. A goal that never ran answers status "none". Throws like readStatus.
 */
export declare function readStatusForGoal(projectRoot: string, slug: string, opts?: Omit<ReadStatusOptions, "slug">): Promise<GoalRuntimeStatus>

/**
 * T355: CLEO's Stop fast path may skip the tick only on state "none" (the tick does nothing). "active": the tick selects a live run
 * for this session and can read its contract; it may still hold it (a human criterion on a tick harness, a run verifying in another
 * live tick). "unknown": the tick holds without a selected, readable run, holds a budget_limited run (T364), or may write; run the tick.
 */
export type ActiveGoal = { state: "active" | "none" | "unknown"; active: boolean; runId: string | null; budgetRatio: number | null; reason: string | null }
export type ActiveGoalOptions = { sessionId: string; root?: string; now?: number; harness?: string }
/**
 * T355: what `ocg active --session <id> --json` prints. Resolves the run as the tick does, from run.json files and that one
 * run's goal.yaml; no git, worktree scan or CLEO read. budgetRatio is taken before the tick counts this Stop. Never throws.
 */
export declare function activeGoalForSession(opts: ActiveGoalOptions): ActiveGoal
