// T266 — `ocg status --json <slug>`: one goal's state in a stable schema,
// `open-goal.status/v1`, for CLEO to read without parsing prose. Read-only: it
// reads through the engine store and writes nothing. A live goal, a finished one
// (still in the store or archived) and a missing one all answer in the same
// shape; a field that does not apply is null, never absent.
import { isTerminal, type RunState, type StartProvenance, type Status } from "../engine/state"
import type { LedgerEvent, Store } from "../engine/store"
import { SLUG_SHAPE } from "../engine/start"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

export const GOAL_STATE_SCHEMA = "open-goal.status/v1"

/**
 * A status read that has no honest answer. E_STATUS: the slug is not a goal id.
 * E_STATE_CORRUPT: a run.json exists but is not a readable run (invalid JSON,
 * duplicated keys, not version 1, or missing a field status/v1 reports: T275),
 * so it is never reported as missing. Any
 * other failure (an I/O error on the run or its ledger) is the bin's E_INTERNAL.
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
  updatedAt: number | null
  /** T277: additive and optional, the one key that may be absent: the start's provenance, only when the run recorded one. */
  provenance?: StartProvenance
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
  if (run.wait) holds.push({ kind: "wait", reason: run.wait.reason, until: run.wait.until })
  if (run.pending) holds.push({ kind: "pending", reason: run.pending.kind, since: run.pending.at })
  return holds
}

/**
 * One goal's state. Throws only on a slug that is not a goal id: a path can
 * never be one, so it is refused before the store is touched.
 */
export function goalState(store: Store, slug: string): GoalStateJson {
  if (!SLUG_SHAPE.test(slug)) throw new GoalStateError("E_STATUS", `"${slug}" is not a goal id. Use lower-case letters, digits and dashes, starting with a letter or a digit.`)
  const active = readTier(store, slug, false)
  const archived = active ? undefined : readTier(store, slug, true)
  const run = active ?? archived
  if (!run) {
    const draft = store.readContract(slug) !== undefined
    return { schema: GOAL_STATE_SCHEMA, slug, state: "missing", status: draft ? "draft" : null, runId: null, lock: null, harness: null, turn: null, lastTick: null, holds: [], updatedAt: null }
  }
  const dir = active ? store.locate(slug) : store.archivedPath(slug)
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
    updatedAt: run.updatedAt,
    ...(run.provenance ? { provenance: run.provenance } : {}),
  }
}
