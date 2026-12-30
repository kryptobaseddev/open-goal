// `ocg status --json <slug>`: one goal's state as `open-goal.status/v1`, read-only; every case answers the same shape, inapplicable fields null, never absent.
import { isUnheld, isTerminal, type RunState, type StartProvenance, type Status } from "../engine/state"
import { isExternalWait, waitEvaluatorStatus, waitStallOf, waitSummary, waitUntil, type WaitEvaluatorStatus, type WaitStall, type WaitSummary } from "../engine/goal-wait"
import type { LedgerEvent, Store } from "../engine/store"
import { SLUG_SHAPE } from "../engine/start"
import { checkLockSettled, parseContract } from "../contract/provider"
import type { Contract } from "../contract/types"
import { stopHookOf, withStopHook, type StopHookStatus } from "./stop-hook"
import { existsSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

export const GOAL_STATE_SCHEMA = "open-goal.status/v1"

/**
 * A status read with no honest answer. E_STATUS: the slug is not a goal id. E_STATE_CORRUPT: a run.json exists but is not
 * a readable v1 run, so it is never reported as missing. Any other failure (I/O on the run or its ledger) is the bin's E_INTERNAL.
 */
export class GoalStateError extends Error {
  constructor(readonly code: "E_STATUS" | "E_STATE_CORRUPT", message: string) {
    super(message)
  }
}

/** T275: the fields status/v1 reports from a run, each with the type it must have. */
const RUN_FIELDS = { runId: "string", lock: "string", status: "string", turn: "number", updatedAt: "number" } as const

/** The run in one tier, or undefined when there is none; a run.json that is there but unreadable throws (T275: `ocg start` too). */
export function readTier(store: Store, slug: string, archived: boolean): RunState | undefined {
  const options = archived ? { archived: true } : {}
  const raw = store.readRunRaw(slug, options)
  if (!raw) return undefined
  const run = store.readRun(slug, options)
  const missing = run ? Object.entries(RUN_FIELDS).filter(([key, type]) => typeof (run as Record<string, unknown>)[key] !== type).map(([key]) => key) : []
  if (run && !missing.length) return run
  const where = archived ? "archived run.json" : "run.json"
  throw new GoalStateError("E_STATE_CORRUPT", raw.duplicates.length ? `the ${where} for "${slug}" repeats keys (${raw.duplicates.join(", ")}); it is not read as a run` : missing.length ? `the ${where} for "${slug}" lacks ${missing.join(", ")}; it is not read as a run` : `the ${where} for "${slug}" is not a readable version-1 run record`)
}

/** What holds the run from moving on its own: a blocker, a wait, or a pending continuation. */
export type GoalHold =
  | { kind: "blocker"; reason: string; count: number; needs: string | null }
  | { kind: "wait"; reason: string; until: number }
  | { kind: "pending"; reason: string; since: number }

/** T368: one locked plan step, in contract order, with its run.json status. */
export type GoalPlanStep = { id: string; title: string; status: "pending" | "active" | "done" }

/** T368: the last progress note from run.json, with `next` absent when none was recorded. */
export type GoalProgress = { note: string; next?: string; at: number; turn: number }

/** T368: the plan steps from the locked contract with the run's recorded statuses, in contract order; [] when the
 *  locked contract has no plan, and null when no locked contract could be read (the caller reports the reason). */
export function planStepsOf(contract: Contract | undefined, run: Pick<RunState, "steps">): GoalPlanStep[] | null {
  if (!contract) return null
  return contract.plan.map((step) => ({ id: step.id, title: step.title, status: run.steps?.[step.id] ?? "pending" }))
}

/** T368: the last progress note recorded in run.json, or null when none was recorded. */
export function progressOf(run: Pick<RunState, "progress">): GoalProgress | null {
  const p = run.progress
  if (!p) return null
  return { note: p.note, ...(p.next !== undefined ? { next: p.next } : {}), at: p.at, turn: p.turn }
}

/** T426: how many of a run's criteria passed. Both status shapes count here, so they agree. */
export function criteriaCount(run: Pick<RunState, "criteria">): { proven: number; total: number } {
  const states = Object.values(run.criteria ?? {}).filter((c) => c && typeof c === "object")
  return { proven: states.filter((c) => c.status === "pass").length, total: states.length }
}

/** T368: what a read-only status reply read for steps: the locked contract, or why none could be used. Never the
 *  unlocked goal.yaml when it diverged from the run's lock. */
export type LockedContractRead = { contract?: Contract; reason?: string; /** T431: what the file says and the contract does not hold. */ unread?: string[] }

/** T368: the run's locked contract for status steps: the disk generation when its lock matches, else the run's
 *  recorded evidence snapshot (active or archived). An unreadable or invalid goal.yaml is a reason, not an exception;
 *  a diverged goal.yaml never lends its steps, with or without a snapshot. */
export function readLockedContract(store: Pick<Store, "readContract" | "locate" | "archivedPath">, run: Pick<RunState, "slug" | "runId" | "lock">, archived = false): LockedContractRead {
  let disk: ReturnType<Pick<Store, "readContract">["readContract"]> | undefined
  let readError: string | undefined
  try {
    disk = store.readContract(run.slug, archived ? { archived: true } : {})
  } catch (error) {
    readError = error instanceof Error ? error.message : String(error)
  }
  if (disk?.contract && disk.lock === run.lock) return { contract: disk.contract, ...(disk.unread ? { unread: disk.unread } : {}) }
  const dir = archived ? store.archivedPath(run.slug) : store.locate(run.slug)
  let snapshotError: string | undefined
  for (const file of [`contract-${run.lock}.yaml`, "contract.yaml"]) {
    const path = join(dir, "evidence", run.runId, file)
    if (!existsSync(path)) continue
    try {
      const raw = readFileSync(path, "utf8")
      const parsed = parseContract(raw, { slug: run.slug })
      if (parsed.contract && checkLockSettled(raw, run.lock).ok) return { contract: parsed.contract, ...(parsed.unread ? { unread: parsed.unread } : {}) }
      if (!parsed.contract) snapshotError ??= `locked contract snapshot ${file} is invalid`
    } catch (error) {
      snapshotError ??= `locked contract snapshot ${file} could not be read (${error instanceof Error ? error.message : String(error)})`
    }
  }
  if (disk?.contract && disk.lock !== run.lock) return { reason: "goal.yaml changed since the run's contract was locked and no locked contract snapshot was found; the locked plan and criteria are unavailable" }
  if (readError) return { reason: `goal.yaml could not be read (${readError}); the locked plan and criteria are unavailable` }
  if (disk && !disk.contract) {
    const detail = disk.issues.slice(0, 3).map((issue) => issue.message).filter(Boolean).join("; ")
    return { reason: `goal.yaml could not be parsed${detail ? ` (${detail})` : ""}; the locked plan and criteria are unavailable` }
  }
  return { reason: snapshotError ? `${snapshotError}; the locked plan and criteria are unavailable` : "no goal.yaml or locked contract snapshot was found; the locked plan and criteria are unavailable" }
}

/**
 * T345: a run bound to a harness session, as `ocg status` reports it: the bound session, how many Stops were recorded
 * from it (0 means none has arrived), and a plain note saying so. A run whose session never stops is not silently
 * goal-less: status names the bound session and says that no Stop from it has arrived.
 */
export type BoundRunStatus = {
  harness: string
  sessionID: string
  at: number
  /** Stops recorded from the bound session (a run bound on a Stop counts that Stop). */
  stops: number
  seen: boolean
  note: string
}

/** T456: the one session whose Stops drive a live run, and the way on when that session is gone or came back under another id. */
export type RunSession = { sessionID: string; note: string }

/** T456: the session a run belongs to, bound or only recorded; undefined for a run OpenCode drives, which has its own hand-over. */
export function sessionOf(run: Pick<RunState, "bound" | "sessionID" | "harness" | "slug">): RunSession | undefined {
  const sessionID = run.bound?.sessionID ?? run.sessionID
  if (!sessionID || run.harness?.name === "opencode") return undefined
  const way = `cleo-goal takeover ${run.slug}`
  return { sessionID, note: isUnheld(run) ? `no session holds this goal yet; to work on it: ${way}` : `only session ${sessionID} drives this goal; from another one, also when that session came back under a new id: ${way}` }
}

/** T345: the bound-session view of a run from its ledger; undefined when the run is not bound. */
export function boundStatusOf(run: Pick<RunState, "bound" | "turn" | "runId">, ledger: readonly LedgerEvent[]): BoundRunStatus | undefined {
  const bound = run.bound
  if (!bound) return undefined
  const started = ledger.findLastIndex((e) => e.type === "start" && e.runId === run.runId)
  const sinceStart = started === -1 ? ledger : ledger.slice(started + 1)
  // T345 review: count only Stops tagged with the bound session, and only since the latest rebinding: an untagged turn
  // from before T345 or a turn of the previous session never counts as a Stop of the new binding.
  const rebound = sinceStart.findLastIndex((e) => e.type === "rebound" && e.runId === run.runId)
  const since = rebound >= 0 ? sinceStart.slice(rebound + 1) : sinceStart
  const stops = since.filter((e) => (e.type === "turn" && e.kind === "tick" && e.boundSessionID === bound.sessionID) || (e.type === "held" && e.boundSessionID === bound.sessionID)).length
  const seen = stops > 0
  return {
    harness: bound.harness,
    sessionID: bound.sessionID,
    at: bound.at,
    stops,
    seen,
    note: seen ? `bound to harness session ${bound.sessionID}; ${stops} Stop${stops === 1 ? "" : "s"} arrived` : `bound to harness session ${bound.sessionID}; no Stop from it has arrived`,
  }
}

/** T401: a running run whose continuation driver has not started its next turn: the newest drive line, how long ago, and why. */
export type DriveStall = {
  reason: "driving" | "drive-failed" | "drive-result" | "drive-skipped" | "drive-refused" | "driver-mismatch" | "drive-claim"
  turn: number | null
  since: number
  note: string
}

/** T401: how long a drive may go without a newer turn before status flags it (past the reporter's 10-minute idle wait and its send). */
export const DRIVE_STALL_MS = 15 * 60_000

const DRIVE_LINES = new Set(["driving", "drive-failed", "drive-result", "drive-skipped", "drive-refused", "driver-mismatch"])

/**
 * T401: the stall of a running run whose newest drive line is an intent, a failed start, a failed send, a skip the worker
 * was left unprompted by (an unreadable run, a rebind mid-drive), a refused terminal or a driver mismatch, with no turn after
 * it for more than DRIVE_STALL_MS. Also a turn whose drive claim (`claimedAt`: the drive-claim-<turn> marker's time) was
 * taken with no drive line after it: the tick died between the claim and its intent line.
 */
export function driveStallOf(run: Pick<RunState, "status" | "runId"> & { slug?: string }, ledger: readonly LedgerEvent[], now: number, claimedAt?: (turn: number) => number | undefined): DriveStall | undefined {
  if (run.status !== "running") return undefined
  const started = ledger.findLastIndex((e) => e.type === "start" && e.runId === run.runId)
  const since = started === -1 ? ledger : ledger.slice(started + 1)
  const lastTurn = since.findLastIndex((e) => e.type === "turn")
  const at = since.findLastIndex((e) => DRIVE_LINES.has(e.type))
  const old = (t: number) => Number.isFinite(t) && now - t > DRIVE_STALL_MS
  const rebind = `cleo-goal rebind-driver ${run.slug ?? "<slug>"} --terminal <the worker's term_...>`
  if (lastTurn !== -1 && claimedAt) {
    const turn = Number(since[lastTurn]!.turn)
    const claimed = Number.isFinite(turn) ? claimedAt(turn) : undefined
    const drivenAfter = since.slice(lastTurn + 1).some((e) => DRIVE_LINES.has(e.type) && Number(e.turn) === turn)
    if (claimed !== undefined && !drivenAfter && old(claimed))
      return {
        reason: "drive-claim",
        turn,
        since: claimed,
        note: `no turn for ${Math.floor((now - claimed) / 60_000)} min after turn ${turn}: its drive was claimed but no reporter was recorded (the tick stopped between the claim and its intent line), so nothing will prompt the worker. Retry by prompting the worker once in its terminal (the next Stop drives as usual); if its pane is gone, first ${rebind}`,
      }
  }
  if (at === -1 || at < lastTurn) return undefined
  const line = since[at]!
  const unprompted = line.type === "drive-skipped" && (line.unreadable === true || line.rebound === true)
  if ((line.type === "drive-skipped" && !unprompted) || (line.type === "drive-result" && line.ok === true)) return undefined
  if (!old(line.t)) return undefined
  const turn = Number.isFinite(Number(line.turn)) ? Number(line.turn) : null
  const minutes = Math.floor((now - line.t) / 60_000)
  const what =
    line.type === "driving"
      ? "the continuation reporter recorded no outcome"
      : line.type === "drive-failed"
        ? `the continuation reporter did not start (${String(line.error ?? "no reason recorded")})`
        : line.type === "drive-result"
          ? `the prompt was not delivered (stage ${String(line.stage ?? "unknown")}, exit ${String(line.exit ?? "none")}${line.stderrTail ? `: ${String(line.stderrTail).slice(-200)}` : ""})`
          : line.type === "drive-skipped"
            ? line.rebound === true
              ? `the driver was rebound while this drive waited, so its prompt was not typed (${String(line.reason ?? "")}); prompt the worker once in its new terminal`
              : `the reporter could not read the run and typed nothing (${String(line.reason ?? "no reason recorded")})`
            : line.type === "drive-refused"
              ? line.expected === null || line.expected === undefined
                ? `the Stop named no session of the run, so it could not bind terminal ${String(line.got)}; from the run's own session, ${String(line.fix ?? rebind)}`
                : `the Stop's terminal ${String(line.got)} is not the run's ${String(line.expected)}; if that pane is gone, rebind from the run's own session: ${String(line.fix ?? rebind)}`
              : String(line.text ?? "the Stop's continuation driver does not match the start's")
  return { reason: line.type as DriveStall["reason"], turn, since: line.t, note: `no turn for ${minutes} min after turn ${turn ?? "?"}: ${what}` }
}

/** T401: when the drive claim for a turn of `run` was taken (its marker's mtime), for driveStallOf. */
export function driveClaimTime(dir: string, runId: string): (turn: number) => number | undefined {
  return (turn) => {
    try {
      return statSync(join(dir, "evidence", runId, `drive-claim-${turn}`)).mtimeMs
    } catch {
      return undefined
    }
  }
}

/**
 * T249: a run left `verifying` by a verify-start from before T212 (the event carries no producer `by`) or by a tick
 * verify-start from released v0.14.3 (by "tick", no run revision recorded), so no tick recovers it. Status surfaces it
 * to the owner with the exact owner commands that recover it.
 */
export type StrandedVerification = {
  reason: "legacy-verify-start" | "legacy-tick-verify-start"
  since: number | null
  note: string
  resume: string
  abort: string
}

/** T249: the stranded-verifying recovery view of a run from its ledger; undefined unless it is a legacy stranded run. */
export function strandedVerification(
  run: Pick<RunState, "status" | "slug" | "updatedAt">,
  ledger: readonly LedgerEvent[],
): StrandedVerification | undefined {
  if (run.status !== "verifying") return undefined
  const last = ledger.findLast((e) => e.type === "verify-start")
  if (!last) return undefined
  const by = typeof last.by === "string" ? last.by.trim() : ""
  const legacyNoProducer = !by
  const legacyTickNoRevision = by === "tick" && typeof last.revision !== "number"
  if (!legacyNoProducer && !legacyTickNoRevision) return undefined
  const resume = `/goal resume ${run.slug}`
  const abort = `/goal abort ${run.slug}`
  const origin = legacyTickNoRevision ? "a tick verify-start from before T249 (no run revision recorded, as in released v0.14.3)" : "a verify-start from before T212 (no verifier producer recorded)"
  return {
    reason: legacyTickNoRevision ? "legacy-tick-verify-start" : "legacy-verify-start",
    since: run.updatedAt ?? null,
    note: `goal ${run.slug} was left verifying by ${origin}, so no tick recovers it automatically: run ${resume} to return it to running, or ${abort} to stop it.`,
    resume,
    abort,
  }
}

export type GoalStateJson = {
  schema: typeof GOAL_STATE_SCHEMA
  slug: string
  /** live: a run that is not finished; finished: a terminal run, archived or not; missing: no run (status says whether a draft contract exists). */
  state: "live" | "finished" | "missing"
  /** The run's status; "draft" when only a goal.yaml exists; null when there is nothing. */
  status: Status | "draft" | null
  runId: string | null
  lock: string | null
  harness: string | null
  turn: number | null
  /** The newest Stop tick the ledger recorded for the run. */
  lastTick: { at: number; turn: number } | null
  holds: GoalHold[]
  /** T368: the locked plan's steps (id, title, status) in contract order; empty when none or missing; null when no locked
   *  contract could be read (goal.yaml unreadable/invalid or diverged with no snapshot), with `stepsReason` saying why. */
  steps: GoalPlanStep[] | null
  /** T368: why `steps` is null; absent when steps is an array. */
  stepsReason?: string
  /** T368: the last progress note and next action recorded in run.json; null when none. */
  progress: GoalProgress | null
  updatedAt: number | null
  /** T426: additive and optional: the goal's title and how many of its criteria passed, equal to the reply without a slug.
   *  All three are null for a missing goal, and when they are not known, with `provenReason` saying why; never 0 of 0. */
  title?: string | null
  proven?: number | null
  total?: number | null
  provenReason?: string
  /** T277: additive and optional, the one key that may be absent: the start's provenance, only when the run recorded one. */
  provenance?: StartProvenance
  /** T345: additive and optional: the bound harness session and whether a Stop from it has arrived. */
  bound?: BoundRunStatus
  /** T456: optional and additive; the session a live run belongs to, and how another one takes it over. */
  session?: RunSession
  /** T421: additive and optional: a live run's Stop dispatcher, on a harness that needs one. */
  stopHook?: StopHookStatus
  /** T249: additive and optional: set only for a run left verifying by a legacy stranded verify-start. */
  recovery?: StrandedVerification
  /** T401: additive and optional: set only for a running run whose continuation driver has stalled. */
  driveStall?: DriveStall
  /** T408: additive and optional: the run's descriptor wait (kind, awaits, nextCheckAt, checks, lastError). */
  wait?: WaitSummary
  /** T425: additive and optional: whether the host wait has a live evaluator process. */
  waitEvaluator?: WaitEvaluatorStatus
  /** T408: additive and optional: set only for a waiting run whose host-evaluated wait nobody is checking, with the remedy. */
  waitStall?: WaitStall
}

/** The goal's ledger, from wherever its folder is (active or archived); tolerant of a torn line, and (T275) of one that is not an object. */
function ledgerOf(dir: string): LedgerEvent[] {
  const path = join(dir, "ledger.jsonl")
  if (!existsSync(path)) return []
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        const event: unknown = JSON.parse(line)
        return event !== null && typeof event === "object" ? [event as LedgerEvent] : []
      } catch {
        return []
      }
    })
}

function holdsOf(run: RunState, finished: boolean): GoalHold[] {
  if (finished) return []
  const holds: GoalHold[] = []
  if (run.blocker) holds.push({ kind: "blocker", reason: run.blocker.reason, count: run.blocker.count, needs: run.blocker.needs ?? null })
  if (run.wait) holds.push({ kind: "wait", reason: run.wait.reason, until: waitUntil(run.wait) ?? (run.wait as { nextCheckAt: number }).nextCheckAt })
  if (run.pending) holds.push({ kind: "pending", reason: run.pending.kind, since: run.pending.at })
  return holds
}

/**
 * One goal's state. Throws only on a slug that is not a goal id: a path can
 * never be one, so it is refused before the store is touched.
 */
export function goalState(store: Store, slug: string, env: Readonly<Record<string, string | undefined>> = process.env): GoalStateJson {
  if (!SLUG_SHAPE.test(slug)) throw new GoalStateError("E_STATUS", `"${slug}" is not a goal id. Use lower-case letters, digits and dashes, starting with a letter or a digit.`)
  const active = readTier(store, slug, false)
  const archived = active ? undefined : readTier(store, slug, true)
  const run = active ?? archived
  if (!run) {
    const draft = store.readContract(slug) !== undefined
    return { schema: GOAL_STATE_SCHEMA, slug, state: "missing", status: draft ? "draft" : null, runId: null, lock: null, harness: null, turn: null, lastTick: null, holds: [], steps: [], progress: null, title: null, proven: null, total: null, updatedAt: null }
  }
  const dir = active ? store.locate(slug) : store.archivedPath(slug)
  const locked = readLockedContract(store, run, !active)
  const steps = planStepsOf(locked.contract, run)
  const count = criteriaCount(run)
  const provenReason = !locked.contract ? (locked.reason ?? "the locked contract is unavailable") : count.total === 0 ? "run.json records no criteria" : undefined
  // A tick's turn line names no run, so only lines after this run's own start count: a restart's ledger keeps its predecessor's.
  const ledger = ledgerOf(dir)
  const started = ledger.findLastIndex((e) => e.type === "start" && e.runId === run.runId)
  // No start line for this run: no tick can be shown to be its own.
  const tick = started === -1 ? undefined : ledger
    .slice(started + 1)
    .filter((e) => e.type === "turn" && e.kind === "tick")
    .at(-1)
  // An archived run is finished whatever its last status said.
  const finished = isTerminal(run.status) || archived !== undefined
  const recovery = finished ? undefined : strandedVerification(run, ledger)
  const driveStall = finished ? undefined : driveStallOf(run, ledger, Date.now(), driveClaimTime(dir, run.runId))
  const waitStall = finished ? undefined : waitStallOf(run)
  const stopHook = finished ? undefined : stopHookOf(run.harness?.name, store.root, env)
  const bound = boundStatusOf(run, ledger)
  const session = sessionOf(run)
  return {
    schema: GOAL_STATE_SCHEMA,
    slug,
    state: finished ? "finished" : "live",
    status: run.status,
    runId: run.runId,
    lock: run.lock,
    harness: run.harness?.name ?? null,
    turn: run.turn,
    lastTick: tick ? { at: tick.t, turn: Number(tick.turn) } : null,
    holds: holdsOf(run, finished),
    steps,
    ...(steps === null ? { stepsReason: locked.reason ?? "the locked contract is unavailable" } : {}),
    progress: progressOf(run),
    ...(provenReason === undefined ? { title: run.title, ...count } : { title: null, proven: null, total: null, provenReason }),
    updatedAt: run.updatedAt,
    ...(run.provenance ? { provenance: run.provenance } : {}),
    ...(bound ? { bound: withStopHook(bound, stopHook) } : {}),
    ...(finished || !session ? {} : { session }),
    ...(stopHook ? { stopHook } : {}),
    ...(recovery ? { recovery } : {}),
    ...(driveStall ? { driveStall } : {}),
    ...(!finished && isExternalWait(run.wait) ? { wait: waitSummary(run.wait) } : {}),
    ...(!finished && run.status === "waiting" && isExternalWait(run.wait) && run.wait.evaluation === "host" ? { waitEvaluator: waitEvaluatorStatus(join(dir, "evidence", run.runId), run.wait) } : {}),
    ...(waitStall ? { waitStall } : {}),
  }
}
