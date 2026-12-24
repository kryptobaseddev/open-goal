// `cleo-goal status --json`: the read contract CLEO parses (schemaVersion 1).
// CLEO never reads run.json directly; this is the only shape it relies on, so
// a field change here is a schemaVersion bump.
import { parseContract } from "../contract/provider"
import type { Contract } from "../contract/types"
import { budgetUse, newestRun, type CriterionStatus, type RunState, type Status } from "../engine/state"
import type { HarnessIdentity } from "../engine/harness-identity"
import { aggregate, workstreamRows } from "../engine/workstreams"
import { cleoReader, readRollup, rollupInput, type CleoReader, type CleoRollup, type CleoRollupTargets, type GoalCriterionRollup } from "../engine/cleo-rollup"
import { Store } from "../engine/store"
import { cleoRunner } from "./cleo-runner"
import { boundStatusOf, goalState, strandedVerification, type BoundRunStatus, type GoalStateJson, type StrandedVerification } from "./goal-state"

export { GoalStateError, GOAL_STATE_SCHEMA, type BoundRunStatus, type GoalStateJson, type GoalHold, type StrandedVerification } from "./goal-state"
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
  /** T249: optional and additive; present only for a run left verifying by a legacy stranded verify-start. */
  recovery?: StrandedVerification
  turn: number
  reason: string | null
  criteria: StatusCriterion[]
  proven: number
  total: number
  /** The read-only CLEO evidence rollup; present only when the contract has a `cleo:` block and CLEO answered. */
  cleo?: CleoRollup
  /** Declared workstreams; a run without workstreams omits the field. */
  workstreams?: Array<{ id: string; title: string; task: string; worker: string; done_when: string; status: string; reason?: string; at?: number }>
  workstreamsProven?: { total: number; accepted: number; rejected: number; pending: number; proven: boolean }
  budget: { ratio: number; parts: Array<{ name: string; used: number; limit: number }> }
  verdict: { passed: boolean; lines: string[]; turn: number } | null
  blocker: { key: string; count: number; reason: string } | null
  updatedAt: number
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

/** The contract generation the run locked (the disk copy may have moved on). */
function lockedContract(store: Store, run: RunState): Contract | undefined {
  const disk = store.readContract(run.slug)
  if (disk?.contract && disk.lock === run.lock) return disk.contract
  try {
    return parseContract(store.lockedText(run.slug, run.runId, run.lock), { slug: run.slug }).contract ?? disk?.contract
  } catch {
    return disk?.contract
  }
}

/** The run and its locked contract, read once per call and shared by the rollup input and the reply. */
export type StatusView = { run: RunState; contract: Contract | undefined } | undefined

export function statusView(store: Store): StatusView {
  const run = selectRun(store)
  return run ? { run, contract: lockedContract(store, run) } : undefined
}

/** Build the status reply for the project the store belongs to. */
export function goalStatus(store: Store, now = Date.now(), extras: { cleo?: CleoRollup } = {}, view: StatusView = statusView(store)): GoalStatusJson {
  if (!view) return NONE
  const { run, contract } = view
  const declared = contract
    ? [...contract.criteria.map((c) => ({ c, invariant: false })), ...contract.invariants.map((c) => ({ c, invariant: true }))]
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
  const states = Object.values(run.criteria).filter((c) => c && typeof c === "object")
  const budget = contract ? budgetUse(run, contract, now) : { ratio: 0, parts: [] }
  const workstreams = contract ? workstreamRows(contract, run.workstreams) : []
  let bound: BoundRunStatus | undefined
  let recovery: StrandedVerification | undefined
  if (run.bound || run.status === "verifying") {
    let events: ReturnType<Store["recent"]> = []
    try {
      events = store.recent(run.slug, 5000)
    } catch {
      events = []
    }
    if (run.bound) bound = boundStatusOf(run, events)
    if (run.status === "verifying") recovery = strandedVerification(run, events)
  }
  return {
    schemaVersion: STATUS_SCHEMA_VERSION,
    goal: run.slug,
    runId: run.runId,
    title: run.title,
    status: run.status,
    ...(run.priority ? { priority: run.priority } : {}),
    ...(run.harness ? { harness: run.harness } : {}),
    ...(bound ? { bound } : {}),
    ...(recovery ? { recovery } : {}),
    turn: run.turn,
    reason: run.reason ?? null,
    criteria,
    proven: states.filter((c) => c.status === "pass").length,
    total: states.length,
    ...(extras.cleo ? { cleo: extras.cleo } : {}),
    ...(workstreams.length ? { workstreams, workstreamsProven: aggregate(Object.values(run.workstreams ?? {})) } : {}),
    budget: { ratio: budget.ratio, parts: budget.parts.map((p) => ({ name: p.name, used: p.used, limit: p.limit })) },
    verdict: run.verdict ? { passed: run.verdict.passed, lines: run.verdict.lines, turn: run.verdict.turn } : null,
    blocker: run.blocker ? { key: run.blocker.key, count: run.blocker.count, reason: run.blocker.reason } : null,
    updatedAt: run.updatedAt,
  }
}

/** T171 — the read-only inputs the CLI passes to `readRollup`, from the locked contract and run state; no CLEO call happens here. */
export function statusRollupInput(store: Store, view: StatusView = statusView(store)): { targets: CleoRollupTargets; goal: GoalCriterionRollup[] } | undefined {
  return view ? rollupInput(view.contract, view.run) : undefined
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
  if (slug !== undefined) return goalState(store, slug)
  // No cleo block: no CLI spawn. With one, re-read after the rollup's await so a run that moved meanwhile is reported as it is now.
  const view = statusView(store)
  const input = statusRollupInput(store, view)
  const rollup = input ? await readRollup(input.targets, cleo ?? cleoReader(cleoRunner(env.OCGOAL_CLEO_BIN ?? "cleo", undefined, projectRoot)), input.goal) : undefined
  return goalStatus(store, Date.now(), rollup ? { cleo: rollup } : {}, input ? statusView(store) : view)
}
