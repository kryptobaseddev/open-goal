// `cleo-goal status --json`: the read contract CLEO parses (schemaVersion 1).
// CLEO never reads run.json directly; this is the only shape it relies on, so
// a field change here is a schemaVersion bump.
import { existsSync } from "node:fs"
import { join } from "node:path"
import type { Contract } from "../contract/types"
import { budgetUse, isTerminal, newestRun, type CriterionStatus, type RunState, type Status } from "../engine/state"
import { tickAdapter } from "../engine/harness"
import type { HarnessIdentity } from "../engine/harness-identity"
import { aggregate, workstreamRows } from "../engine/workstreams"
import { cleoReader, readRollup, rollupInput, type CleoReader, type CleoRollup, type CleoRollupTargets, type GoalCriterionRollup } from "../engine/cleo-rollup"
import { SLUG_SHAPE } from "../engine/start"
import { Store } from "../engine/store"
import { liveRun } from "../engine/tick"
import { why } from "../util/why"
import { cleoRunner } from "./cleo-runner"
import { stopHookOf, withStopHook, type StopHookStatus } from "./stop-hook"
import { isExternalWait, waitEvaluatorStatus, waitStallOf, waitSummary, type WaitStall, type WaitSummary } from "../engine/goal-wait"
import { boundStatusOf, criteriaCount, driveClaimTime, driveStallOf, goalState, GoalStateError, planStepsOf, progressOf, readLockedContract, readTier, sessionOf, strandedVerification, type BoundRunStatus, type DriveStall, type GoalPlanStep, type GoalProgress, type GoalStateJson, type RunSession, type StrandedVerification } from "./goal-state"

export type { StopHookStatus } from "./stop-hook"
export type { WaitStall, WaitSummary } from "../engine/goal-wait"
export { GoalStateError, GOAL_STATE_SCHEMA, type BoundRunStatus, type DriveStall, type GoalPlanStep, type GoalProgress, type GoalStateJson, type GoalHold, type StrandedVerification } from "./goal-state"
export type { CleoReader, CleoTaskRecord, CleoEvidenceAtom, CleoSagaMember, CleoSagaCounts, CleoRollup } from "../engine/cleo-rollup"

export const STATUS_SCHEMA_VERSION = 1

export type StatusCriterion = {
  id: string
  statement: string
  status: CriterionStatus
  essential: boolean
  invariant: boolean
  by: string | null
  detail: string | null
}

export type GoalStatusJson = {
  schemaVersion: typeof STATUS_SCHEMA_VERSION
  goal: string | null
  runId: string | null
  title: string
  status: Status | "none"
  priority?: "low" | "medium" | "high"
  /** Which harness produced this run and what it can do; optional, so a run without it keeps schemaVersion 1. */
  harness?: HarnessIdentity
  /** T345: optional and additive; present only for a run bound to a harness session. */
  bound?: BoundRunStatus
  /** T456: optional and additive; the session a live run belongs to, and how another one takes it over. */
  session?: RunSession
  /** T421: optional and additive; a live run's Stop dispatcher, on a harness that needs one. */
  stopHook?: StopHookStatus
  /** T249: optional and additive; present only for a run left verifying by a legacy stranded verify-start. */
  recovery?: StrandedVerification
  /** T401: optional and additive; present only for a running run whose continuation driver has stalled. */
  driveStall?: DriveStall
  /** T408: optional and additive; the run's descriptor wait (kind, awaits, nextCheckAt, checks, lastError). */
  wait?: WaitSummary
  /** T425: optional and additive; whether the host wait has a live evaluator process. */
  waitEvaluator?: { pid: number | null; live: boolean }
  /** T408: optional and additive; present only for a waiting run whose host-evaluated wait nobody is checking. */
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
  /** T368: the locked plan's steps (id, title, status) in contract order; [] when none; null when no locked contract
   *  could be read, with `stepsReason` saying why. */
  steps: GoalPlanStep[] | null
  /** T368: why `steps` is null; absent when steps is an array. */
  stepsReason?: string
  /** T368: the last progress note and next action recorded in run.json; null when none. */
  progress: GoalProgress | null
  /** The read-only CLEO evidence rollup; present only when the contract has a `cleo:` block and CLEO answered. */
  cleo?: CleoRollup
  /** Declared workstreams; a run without workstreams omits the field. */
  workstreams?: Array<{ id: string; title: string; task: string; worker: string; done_when: string; status: string; reason?: string; at?: number }>
  workstreamsProven?: { total: number; accepted: number; rejected: number; pending: number; proven: boolean }
  budget: { ratio: number; parts: Array<{ name: string; used: number; limit: number }> } | null
  verdict: { passed: boolean; lines: string[]; turn: number } | null
  blocker: { key: string; count: number; reason: string } | null
  updatedAt: number
  /** T438: optional and additive; the goal asked for by slug lies in the archive, so nothing continues it. */
  archived?: true
}

const NONE: GoalStatusJson = {
  schemaVersion: STATUS_SCHEMA_VERSION,
  goal: null,
  runId: null,
  title: "",
  status: "none",
  turn: 0,
  reason: null,
  criteria: [],
  proven: 0,
  total: 0,
  steps: [],
  progress: null,
  budget: { ratio: 0, parts: [] },
  verdict: null,
  blocker: null,
  updatedAt: 0,
}

/** The run to report: the newest live run, else the newest finished one. */
export function selectRun(store: Store): RunState | undefined {
  const runs = store.slugs().map((slug) => store.readRun(slug))
  return newestRun(runs) ?? newestRun(runs, false)
}

/** The run and its locked contract, read once per call and shared by the rollup input and the reply. `contract` keeps
 *  the prior status read's fallback for workstreams/rollup; `stepsContract` is strict: the locked contract only, never
 *  an unlocked changed goal.yaml, with `stepsReason` when unavailable (T373 uses it for criteria text, T377 for budget). */
export type StatusView = { run: RunState; contract: Contract | undefined; stepsContract: Contract | undefined; stepsReason?: string; /** T438 */ archived?: true } | undefined

/** T438: the run of one named goal, in the store or else archived. */
function namedRun(store: Store, slug: string): { run: RunState | undefined; archived: boolean } {
  if (!SLUG_SHAPE.test(slug)) throw new GoalStateError("E_STATUS", `"${slug}" is not a goal id. Use lower-case letters, digits and dashes, starting with a letter or a digit.`)
  const active = readTier(store, slug, false)
  return active ? { run: active, archived: false } : { run: readTier(store, slug, true), archived: true }
}

export function statusView(store: Store, slug?: string): StatusView {
  const { run, archived } = slug === undefined ? { run: selectRun(store), archived: false } : namedRun(store, slug)
  if (!run) return undefined
  const locked = readLockedContract(store, run, archived)
  let contract = locked.contract
  if (!contract) {
    try {
      contract = store.readContract(run.slug, archived ? { archived: true } : {})?.contract
    } catch {
      contract = undefined
    }
  }
  return { run, contract, stepsContract: locked.contract, stepsReason: locked.reason, ...(archived ? { archived: true } : {}) }
}

/** Build the status reply for the project the store belongs to. */
export function goalStatus(store: Store, now = Date.now(), extras: { cleo?: CleoRollup; env?: Readonly<Record<string, string | undefined>> } = {}, view: StatusView = statusView(store)): GoalStatusJson {
  if (!view) return NONE
  const { run, contract } = view
  const lockedContract = view.stepsContract
  const steps = planStepsOf(lockedContract, run)
  const declared = lockedContract
    ? [...lockedContract.criteria.map((c) => ({ c, invariant: false })), ...lockedContract.invariants.map((c) => ({ c, invariant: true }))]
    : []
  const criteria: StatusCriterion[] = declared.map(({ c, invariant }) => {
    const state = run.criteria[c.id]
    return {
      id: c.id,
      statement: c.statement,
      status: state?.status ?? "unknown",
      essential: c.essential,
      invariant,
      by: state?.by ?? null,
      detail: state?.detail ?? null,
    }
  })
  const budget = lockedContract ? budgetUse(run, lockedContract, now) : undefined
  const workstreams = contract ? workstreamRows(contract, run.workstreams) : []
  let bound: BoundRunStatus | undefined
  let recovery: StrandedVerification | undefined
  let driveStall: DriveStall | undefined
  // T401: a run started with a driver can stall before any drive binds a terminal (a first-Stop driver-mismatch).
  const driven = Boolean(run.driver || run.harness?.continuationDriver)
  // Nothing continues an archived run, so what would hold or drive it is not asked.
  const moving = !view.archived
  if (moving && (run.bound || run.status === "verifying" || driven)) {
    let events: ReturnType<Store["recent"]> = []
    try {
      events = store.recent(run.slug, 5000)
    } catch {
      events = []
    }
    if (run.bound) bound = boundStatusOf(run, events)
    if (run.status === "verifying") recovery = strandedVerification(run, events)
    if (driven) driveStall = driveStallOf(run, events, now, driveClaimTime(store.locate(run.slug), run.runId))
  }
  const session = moving && !isTerminal(run.status) ? sessionOf(run) : undefined
  const waitStall = moving ? waitStallOf(run, now) : undefined
  const waiting = moving && run.status === "waiting"
  const stopHook = !moving || isTerminal(run.status) ? undefined : stopHookOf(run.harness?.name, store.root, extras.env)
  return {
    schemaVersion: STATUS_SCHEMA_VERSION,
    goal: run.slug,
    runId: run.runId,
    title: run.title,
    status: run.status,
    ...(run.priority ? { priority: run.priority } : {}),
    ...(run.harness ? { harness: run.harness } : {}),
    ...(bound ? { bound: withStopHook(bound, stopHook) } : {}),
    ...(session ? { session } : {}),
    ...(stopHook ? { stopHook } : {}),
    ...(recovery ? { recovery } : {}),
    ...(driveStall ? { driveStall } : {}),
    ...(waiting && isExternalWait(run.wait) ? { wait: waitSummary(run.wait) } : {}),
    ...(waiting && isExternalWait(run.wait) && run.wait.evaluation === "host" ? { waitEvaluator: waitEvaluatorStatus(join(store.locate(run.slug), "evidence", run.runId), run.wait) } : {}),
    ...(waitStall ? { waitStall } : {}),
    turn: run.turn,
    ...(run.restTurns ? { restTurns: run.restTurns } : {}),
    reason: run.reason ?? null,
    criteria,
    ...(lockedContract ? {} : { criteriaReason: view.stepsReason ?? "the locked contract is unavailable" }),
    ...criteriaCount(run),
    steps,
    ...(steps === null ? { stepsReason: view.stepsReason ?? "the locked contract is unavailable" } : {}),
    progress: progressOf(run),
    ...(extras.cleo ? { cleo: extras.cleo } : {}),
    ...(workstreams.length ? { workstreams, workstreamsProven: aggregate(Object.values(run.workstreams ?? {})) } : {}),
    budget: budget ? { ratio: budget.ratio, parts: budget.parts.map((p) => ({ name: p.name, used: p.used, limit: p.limit })) } : null,
    ...(lockedContract ? {} : { budgetReason: view.stepsReason ?? "the locked contract is unavailable" }),
    verdict: run.verdict ? { passed: run.verdict.passed, lines: run.verdict.lines, turn: run.verdict.turn } : null,
    blocker: run.blocker ? { key: run.blocker.key, count: run.blocker.count, reason: run.blocker.reason } : null,
    updatedAt: run.updatedAt,
    ...(view.archived ? { archived: true as const } : {}),
  }
}

/** T346: what `ocg status --json --summary` prints: the live goal in a bounded object (every string capped), no criteria and no CLEO read. */
export type GoalStatusSummary = {
  schemaVersion: typeof STATUS_SCHEMA_VERSION
  summary: true
  goal: string | null
  runId: string | null
  title: string
  status: Status | "none"
  turn: number
  reason: string | null
  proven: number
  total: number
  activeStep: { id: string; title: string } | null
  blocker: { key: string; count: number; reason: string } | null
  updatedAt: number
}

/** The longest string a summary carries, so a summary stays a few KiB whatever the goal holds. */
export const SUMMARY_TEXT_CAP = 280
const cap = (text: string) => (text.length > SUMMARY_TEXT_CAP ? `${text.slice(0, SUMMARY_TEXT_CAP - 1)}…` : text)

/** T346: the bounded status summary for the project the store belongs to; the same run, counts and blocker as goalStatus. */
export function statusSummary(store: Store, now = Date.now(), view: StatusView = statusView(store)): GoalStatusSummary {
  const full = goalStatus(store, now, {}, view)
  const active = view ? Object.entries(view.run.steps ?? {}).find(([, step]) => step === "active")?.[0] : undefined
  // T373: the summary renders the locked plan (snapshot), never a diverged unlocked goal.yaml.
  const title = active === undefined ? undefined : (view?.stepsContract?.plan.find((step) => step.id === active)?.title ?? "")
  return {
    schemaVersion: STATUS_SCHEMA_VERSION,
    summary: true,
    goal: full.goal,
    runId: full.runId,
    title: cap(full.title),
    status: full.status,
    turn: full.turn,
    reason: full.reason === null ? null : cap(full.reason),
    proven: full.proven,
    total: full.total,
    activeStep: active === undefined ? null : { id: cap(active), title: cap(title!) },
    blocker: full.blocker ? { key: cap(full.blocker.key), count: full.blocker.count, reason: cap(full.blocker.reason) } : null,
    updatedAt: full.updatedAt,
  }
}

/** T171 — the read-only inputs the CLI passes to `readRollup`, from the locked contract and run state; no CLEO call happens here. */
export function statusRollupInput(store: Store, view: StatusView = statusView(store)): { targets: CleoRollupTargets; goal: GoalCriterionRollup[] } | undefined {
  return view ? rollupInput(view.contract, view.run) : undefined
}

/** T355: what `ocg active --session <id> --json` prints, for CLEO's Stop fast path. Only `state: "none"` means the tick would do nothing. */
export type ActiveGoal = {
  /** active: the tick selects runId and can read its contract; it may still hold it (a human criterion on a tick harness, a run verifying in another live tick).
   *  none: the tick would do nothing for this session, the only state that lets CLEO skip it. unknown: the tick holds without a selected, readable run, or may write; run it. */
  state: "active" | "none" | "unknown"
  /** True only for state "active". */
  active: boolean
  runId: string | null
  /** budgetUse's ratio (the largest of wall, turn, token and cost) for the run as on disk, before the tick counts this Stop; null unless active. */
  budgetRatio: number | null
  /** Why the state is not "active"; null when it is. */
  reason: string | null
}

export type ActiveGoalOptions = { sessionId: string; root?: string; now?: number; harness?: string }

/**
 * T355: the cheap probe CLEO's Stop fast path calls before a tick. It resolves the run exactly as the tick does (liveRun: the run bound
 * to the session, then an unbound run recorded for it) from the run.json files alone, then reads only that
 * run's goal.yaml for its budget, as the tick does. No git, worktree scan, ledger or CLEO read. A blank sessionId is a Stop naming no
 * session (it drives only a single live run whose harness may name none, T457). Never throws: every case where the tick holds without a selected, readable run, may write, or anything fails, is "unknown".
 */
export function activeGoalForSession({ sessionId, root = process.cwd(), now = Date.now(), harness }: ActiveGoalOptions): ActiveGoal {
  const answer = (state: "none" | "unknown", reason: string, runId: string | null = null): ActiveGoal => ({ state, active: false, runId, budgetRatio: null, reason })
  try {
    // The tick holds when the store configuration cannot be resolved (resolveStoreRoots throws in the constructor).
    const store = new Store(root, undefined, { log: () => {}, contract: { projectRoot: root, onWarning: () => {} } })
    if (!existsSync(store.roots.goals) && !existsSync(store.roots.legacy.goals)) return answer("none", `no ${[...new Set([store.roots.goalsRel, store.roots.legacy.goalsRel])].join(" or ")} directory`)
    const log: string[] = []
    const session = String(sessionId ?? "").trim() || undefined
    // T458: as the tick, a Stop naming no session from a harness that always names one drives nothing (the Stop's harness, as CLEO_HOOK_PROVIDER names it).
    const { live, unreadable, elsewhere } = liveRun(store, log, session, harness ?? tickAdapter(process.env).identity().name)
    if (!live) {
      if (unreadable) return answer("unknown", log.join("; ") || "a run record could not be read; the tick holds")
      // T345: the tick may write a bound-unseen ledger line for a run bound elsewhere; deciding that needs the ledger, so the tick decides.
      if (session && elsewhere?.length) return answer("unknown", `no live goal in this session; live goal(s) bound to another session: ${elsewhere.join(", ")}; the tick may record that their session has not stopped`)
      return answer("none", "no live goal for this session")
    }
    // T364 (CLEO #191): a Stop on a budget-limited run returns the tick's hold before any contract read; CLEO must keep that hold.
    if (live.status === "budget_limited") return answer("unknown", `goal ${live.slug} is budget_limited; the tick holds the session until the owner resumes it`, live.runId)
    // T377 AC2: budget comes from the locked contract (matching disk lock or recorded snapshot), never an edited
    // goal.yaml; without one the tick holds a diverged run, so the probe is unknown.
    const locked = readLockedContract(store, live)
    if (!locked.contract) {
      const diverged = locked.reason?.includes("changed since the run's contract was locked")
      return answer("unknown", diverged ? `goal ${live.slug} has no readable locked contract (${locked.reason}); the tick holds` : `goal ${live.slug} has no readable contract; the tick holds`, live.runId)
    }
    return { state: "active", active: true, runId: live.runId, budgetRatio: budgetUse(live, locked.contract, now).ratio, reason: null }
  } catch (error) {
    return answer("unknown", `the goal store cannot be read (${why(error)})`)
  }
}

/** T290: the schemaVersion 1 object `ocg status --json` prints (no slug), as CLEO names it. */
export type GoalRuntimeStatus = GoalStatusJson

/** readStatus options: one goal's slug, the environment (OCGOAL_CLEO_BIN names the cleo CLI), and a CleoReader that answers rollup reads in-process. */
export type ReadStatusOptions = { slug?: string; env?: Readonly<Record<string, string | undefined>>; cleo?: CleoReader }

/**
 * The object `ocg status --json [<slug>]` prints, read in-process: without a slug the live goal (schemaVersion 1, with the CLEO
 * rollup when the contract has a `cleo:` block); with a slug that goal's open-goal.status/v1 state. Read-only, never loads
 * @cleocode/core. Throws GoalStateError (E_STATUS, E_STATE_CORRUPT) or any I/O error.
 */
export async function readStatus(projectRoot: string, opts: ReadStatusOptions & { slug: string }): Promise<GoalStateJson>
export async function readStatus(projectRoot: string, opts?: ReadStatusOptions & { slug?: undefined }): Promise<GoalRuntimeStatus>
export async function readStatus(projectRoot: string, opts?: ReadStatusOptions): Promise<GoalRuntimeStatus | GoalStateJson>
export async function readStatus(projectRoot: string, { slug, env = process.env, cleo }: ReadStatusOptions = {}): Promise<GoalRuntimeStatus | GoalStateJson> {
  const store = new Store(projectRoot)
  if (slug !== undefined) return goalState(store, slug, env)
  return runtimeStatus(projectRoot, store, undefined, env, cleo)
}

/**
 * T438: the complete status (criteria, budget, CLEO rollup) of one named goal, live, finished or archived, whichever other goals are
 * live; what `ocg status --json --full <slug>` prints. A goal that never ran answers status "none". Read-only; throws like readStatus.
 */
export async function readStatusForGoal(projectRoot: string, slug: string, { env = process.env, cleo }: Omit<ReadStatusOptions, "slug"> = {}): Promise<GoalRuntimeStatus> {
  return runtimeStatus(projectRoot, new Store(projectRoot), slug, env, cleo)
}

async function runtimeStatus(projectRoot: string, store: Store, slug: string | undefined, env: Readonly<Record<string, string | undefined>>, cleo: CleoReader | undefined): Promise<GoalRuntimeStatus> {
  // No cleo block: no CLI spawn. With one, re-read after the rollup's await so a run that moved meanwhile is reported as it is now.
  const view = statusView(store, slug)
  const input = statusRollupInput(store, view)
  const rollup = input ? await readRollup(input.targets, cleo ?? cleoReader(cleoRunner(env.OCGOAL_CLEO_BIN ?? "cleo", undefined, projectRoot)), input.goal) : undefined
  const latest = input ? statusView(store, slug) : view
  // goalStatus takes no view as "select one", and another goal's status is no answer for this one.
  return latest ? goalStatus(store, Date.now(), { env, ...(rollup ? { cleo: rollup } : {}) }, latest) : NONE
}
