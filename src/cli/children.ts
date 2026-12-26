// T398: the recursive goal check. A lead goal's worker goals record the lead's session as their parent (cleo-goal start
// --parent), and the engine witnesses that lineage machine-wide, across projects and worktrees. `cleo-goal children`
// reads it, finds every worker goal of a lead, reads each worker's run where it lives, and answers whether all are
// complete. A lead contract proves its workers with a host check (kind: command, run: cleo-goal children <lead> --min N),
// so a lead finishes only after its workers do, and a worker may itself be a lead: the tree verifies bottom-up.
import { isTerminal, type RunState } from "../engine/state"
import type { LineageData } from "../engine/lineage-store"

export type ChildGoal = { project: string; slug: string; runId: string; status: string; harness: string | null; sessionID: string }
export type ChildrenReport = {
  lead: string
  sessionID: string
  min: number
  total: number
  complete: number
  /** Every worker goal is complete and there are at least `min` of them. */
  ok: boolean
  children: ChildGoal[]
  /** Why ok is false, one line each. */
  missing: string[]
}

/** Reads one goal's run where it lives (the live store, else its archive); undefined when it cannot be read. */
export type RunReader = (project: string, slug: string, runId: string) => RunState | undefined

/** The worker goals whose recorded parent is `sessionID`, newest run of each goal, with their state read where they live. */
export function childrenOf(lead: { slug: string; sessionID: string }, lineage: LineageData, readRun: RunReader, min = 1): ChildrenReport {
  const children: ChildGoal[] = []
  const missing: string[] = []
  for (const [project, entry] of Object.entries(lineage.projects)) {
    for (const [slug, runs] of Object.entries(entry.runs)) {
      const mine = Object.values(runs).filter((run) => run.parentSessionID === lead.sessionID && run.sessionID !== lead.sessionID)
      if (!mine.length) continue
      const newest = mine.reduce((a, b) => (b.witnessedAt > a.witnessedAt ? b : a))
      const run = readRun(project, slug, newest.runId)
      if (!run) {
        missing.push(`${slug} (${project}): its run ${newest.runId} cannot be read`)
        children.push({ project, slug, runId: newest.runId, status: "unreadable", harness: null, sessionID: newest.sessionID })
        continue
      }
      children.push({ project, slug, runId: run.runId, status: run.status, harness: run.harness?.name ?? null, sessionID: run.sessionID })
      if (run.status !== "complete") missing.push(`${slug} is ${run.status}${isTerminal(run.status) ? " (finished without proof)" : ""}`)
    }
  }
  children.sort((a, b) => a.slug.localeCompare(b.slug) || a.project.localeCompare(b.project))
  const complete = children.filter((c) => c.status === "complete").length
  if (children.length < min) missing.unshift(`${children.length} worker goal(s) recorded ${lead.slug} as their parent; at least ${min} required`)
  return { lead: lead.slug, sessionID: lead.sessionID, min, total: children.length, complete, ok: children.length >= min && complete === children.length, children, missing }
}
