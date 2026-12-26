// T398: which lead RUN launched a goal. A worker goal records its lead's host session (parentSessionID, T263), but one
// session can run one lead goal and then another, so the session alone cannot say which lead's workers a goal belongs
// to. At start, the parent session's running goal is resolved to its runId (parentRun), first among the project's own
// runs, then machine-wide through the lineage store; `ocg start --parent-run <runId>` names it, checked the same way.
// `cleo-goal children` matches workers to the lead run by this id (src/cli/children.ts).
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { workerSessions } from "./authority"
import type { LineageData } from "./lineage-store"
import { isTerminal, type ParentRun, type RunState } from "./state"
import type { Store } from "./store"

type SessionBearer = Pick<RunState, "slug" | "runId" | "sessionID" | "workers" | "parentSessionID" | "handoff"> & Partial<Pick<RunState, "provenance">>

/** A CLEO session id (`ses_...`): what a lead's shell names as parent when its host variables name none or several (M4). */
export const isCleoSession = (id: string | undefined): id is string => !!id && id.startsWith("ses_")

/**
 * Every session tied to this run as a lead, for matching legacy workers by session (children.ts): the sessions that
 * worked it (authority.ts workerSessions), the session a fresh start handed it off from, and the CLEO session its start
 * recorded as actor (a worker started from a CLEO shell whose host variables were ambiguous records that id as its parent).
 */
export function leadSessions(run: SessionBearer): Set<string> {
  const sessions = workerSessions(run)
  if (run.handoff?.fromSessionID) sessions.add(run.handoff.fromSessionID)
  const actor = run.provenance?.actor
  if (isCleoSession(actor)) sessions.add(actor)
  return sessions
}

/**
 * T398 (R2): whether `parent` drives this run as its lead, so a start naming `parent` may record it. The run is never a
 * child of `parent` (its parentSessionID is not `parent`), and `parent` is its session, one of its `workers[]`, its
 * handoff from or to, or its CLEO `ses_` actor, the last only for a run with no recorded parent (no parentRun id and no
 * parentSessionID): a worker's actor is the shell that launched it, not a session that drives it.
 */
export function drivenBy(run: SessionBearer & Partial<Pick<RunState, "parentRun">>, parent: string): boolean {
  if (run.parentSessionID === parent) return false
  if (workerSessions(run).has(parent) || run.handoff?.fromSessionID === parent) return true
  return isCleoSession(parent) && run.provenance?.actor === parent && !run.parentRun?.id && !run.parentSessionID
}

const unique = (ids: Iterable<string>): string[] => [...new Set(ids)]

/**
 * Machine-wide: every running goal `parent` drives, read where it lives (the lineage rows hold no actor, so a CLEO
 * `ses_` parent reads every witnessed run; a host session reads only the rows that name it).
 */
export function runsDrivenInLineage(parent: string, lineage: LineageData, readRun: (project: string, slug: string, runId: string) => RunState | undefined): RunState[] {
  const found: RunState[] = []
  for (const [project, entry] of Object.entries(lineage.projects))
    for (const [slug, runs] of Object.entries(entry.runs))
      for (const row of Object.values(runs)) {
        if (!isCleoSession(parent) && !drivenBy(row, parent)) continue
        const run = readRun(project, slug, row.runId)
        if (run && run.runId === row.runId && !isTerminal(run.status) && drivenBy(run, parent)) found.push(run)
      }
  return found
}

/**
 * The lead run a start with parent session `parent` records, judged over the project's runs and the machine's together
 * (a local goal never shadows a lead elsewhere). Candidates are the running goals `parent` drives (drivenBy), the
 * starting goal's own slug excluded, less `parent`'s children (R2): a run whose own parentSessionID is `parent`
 * (drivenBy), or whose parentRun or parentSessionID points at another candidate, is a worker, never a lead. `--parent-run` (`named`) must be one of them, else it is refused. Otherwise one candidate is
 * recorded (`local` when it is in the project, else `lineage`); several are `ambiguous` and none is `none`, both
 * with a null id, never a guess.
 */
export function resolveParentRun(parent: string, local: Iterable<RunState>, machine: () => RunState[], startingSlug: string, named?: string): { ok: true; parentRun: ParentRun } | { ok: false; reason: string } {
  const driven = (run: RunState) => run.slug !== startingSlug && !isTerminal(run.status) && drivenBy(run, parent)
  const localRuns = [...local].filter(driven)
  const pool = [...localRuns, ...machine().filter(driven)]
  const pointsAt = (run: RunState, lead: RunState) =>
    lead.runId !== run.runId && ((!!run.parentRun?.id && run.parentRun.id === lead.runId) || (!!run.parentSessionID && (run.parentSessionID === lead.sessionID || run.parentSessionID === lead.handoff?.toSessionID)))
  const child = (run: RunState) => pool.some((lead) => pointsAt(run, lead))
  const leads = new Set(pool.filter((run) => !child(run)).map((run) => run.runId))
  const here = unique(localRuns.map((run) => run.runId).filter((id) => leads.has(id)))
  const all = unique([...here, ...leads])
  if (named !== undefined)
    return all.includes(named) ? { ok: true, parentRun: { id: named, source: "flag" } } : { ok: false, reason: `--parent-run ${named} is not a running goal driven by the parent session ${parent}` }
  if (all.length === 1) return { ok: true, parentRun: { id: all[0]!, source: here.includes(all[0]!) ? "local" : "lineage" } }
  return { ok: true, parentRun: { id: null, source: all.length ? "ambiguous" : "none" } }
}

/**
 * T398 (N1, R1): the lead run a continuation inherits: the goal's previous run (live, held or archived), started again
 * from one of the sessions that worked it (workerSessions; never its actor), as the in-process engine's fresh-start
 * handoff does. Such a start inherits the previous run's lead run instead of resolving the from-session's other goals;
 * a previous run with none gives `none`. admitStart never asks for a bin start (StartRequest.bin).
 */
export function continuedRun(parent: string, previous: RunState | undefined): ParentRun | undefined {
  if (!previous || !workerSessions(previous).has(parent)) return undefined
  return previous.parentRun ? { ...previous.parentRun } : { id: null, source: "none" }
}

/** One run of a goal where it lives: the live folder or the archive, whichever holds `runId`, with that folder's ledger. */
export type FoundRun = { run: RunState; ledger: Array<Record<string, unknown>>; archived: boolean }

/** Read the run `runId` of `slug` from `store`, live first, then archived: a newer live run of the slug never hides an archived one. */
export function findRun(store: Store, slug: string, runId: string): FoundRun | undefined {
  for (const archived of [false, true]) {
    let run: RunState | undefined
    try {
      run = store.readRun(slug, { archived })
    } catch {
      continue
    }
    if (run?.runId !== runId) continue
    return { run, ledger: readLedger(join(archived ? store.archivedPath(slug) : store.locate(slug), "ledger.jsonl")), archived }
  }
  return undefined
}

/** A ledger file's events; a torn or non-object line is skipped, an unreadable file is none. */
function readLedger(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return []
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return []
  }
  return text.split("\n").flatMap((line) => {
    try {
      const event: unknown = JSON.parse(line)
      return event && typeof event === "object" && !Array.isArray(event) ? [event as Record<string, unknown>] : []
    } catch {
      return []
    }
  })
}

/**
 * Whether the ledger records this run's completion: a `complete` event after the run's own `start` line (which names
 * its runId) and before any later start (a goal's ledger spans its restarts). A status alone is not proof (cleo-rollup.ts).
 */
export function ledgerCompletes(ledger: ReadonlyArray<Record<string, unknown>>, runId: string): boolean {
  let inRun = false
  let complete = false
  for (const event of ledger) {
    if (event.type === "start") {
      inRun = event.runId === runId
      if (inRun) complete = false
    } else if (inRun && event.type === "complete" && (event.runId === undefined || event.runId === runId)) complete = true
  }
  return complete
}
