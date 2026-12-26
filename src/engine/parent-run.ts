// T398: which lead RUN launched a goal. A worker goal records its lead's host session (parentSessionID, T263), but one
// session can run one lead goal and then another, so the session alone cannot say which lead's workers a goal belongs
// to. At start, the parent session's running goal is resolved to its runId (parentRunId), first among the project's own
// runs, then machine-wide through the lineage store; `ocg start --parent-run <runId>` names it outright.
// `cleo-goal children` matches workers to the lead run by this id (src/cli/children.ts).
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { workerSessions } from "./authority"
import type { LineageData } from "./lineage-store"
import { isTerminal, type RunState } from "./state"
import type { Store } from "./store"

type SessionBearer = Pick<RunState, "slug" | "runId" | "sessionID" | "workers" | "parentSessionID" | "handoff"> & Partial<Pick<RunState, "provenance">>

/** A CLEO session id (`ses_...`): what a lead's shell names as parent when its host variables name none or several (M4). */
export const isCleoSession = (id: string | undefined): id is string => !!id && id.startsWith("ses_")

/**
 * Every session that speaks for this run as a lead: the sessions that worked it (authority.ts workerSessions), the
 * session a fresh start handed it off from, and the CLEO session its start recorded as actor (a worker started from a
 * CLEO shell whose host variables were ambiguous records that id as its parent).
 */
export function leadSessions(run: SessionBearer): Set<string> {
  const sessions = workerSessions(run)
  if (run.handoff?.fromSessionID) sessions.add(run.handoff.fromSessionID)
  const actor = run.provenance?.actor
  if (isCleoSession(actor)) sessions.add(actor)
  return sessions
}

/** Whether `parent` is a session that works this run, or the CLEO session its start recorded. */
export const drivenBy = (run: SessionBearer, parent: string): boolean => workerSessions(run).has(parent) || (isCleoSession(parent) && run.provenance?.actor === parent)

/** The single runId among `candidates`, or undefined when there is none or more than one (never a guess). */
const single = (candidates: Iterable<string>): string | undefined => {
  const ids = [...new Set(candidates)]
  return ids.length === 1 ? ids[0] : undefined
}

/** The running goal `parent` drives among `runs` (the starting goal's own slug excluded): its runId, when exactly one. */
export function parentRunAmong(parent: string, runs: Iterable<RunState>, startingSlug: string): string | undefined {
  return single([...runs].filter((run) => run.slug !== startingSlug && !isTerminal(run.status) && drivenBy(run, parent)).map((run) => run.runId))
}

/** Machine-wide: the running goal whose witnessed sessions include `parent`, in any project, read where it lives; when exactly one. */
export function parentRunInLineage(parent: string, lineage: LineageData, readRun: (project: string, slug: string, runId: string) => RunState | undefined): string | undefined {
  const found: string[] = []
  for (const [project, entry] of Object.entries(lineage.projects))
    for (const [slug, runs] of Object.entries(entry.runs))
      for (const row of Object.values(runs)) {
        if (!workerSessions(row).has(parent)) continue
        const run = readRun(project, slug, row.runId)
        if (run && !isTerminal(run.status)) found.push(run.runId)
      }
  return single(found)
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
