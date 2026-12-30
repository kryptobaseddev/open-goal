// T398: the recursive goal check. A lead goal's worker goals record the lead's host session (parentSessionID) and the
// lead's run (parentRun, resolved at start: src/engine/parent-run.ts), and the engine witnesses that lineage
// machine-wide, across projects and worktrees. `cleo-goal children` reads it without changing it, finds every worker goal
// of the lead's run, reads each worker's run where it lives, and answers whether all are complete. A lead contract proves
// its workers with a host check (kind: command, run: cleo-goal children <lead> --min N), so a lead finishes only after its
// workers do, and a worker may itself be a lead: the tree verifies bottom-up.
//
// Matching: a worker whose start recorded parentRun belongs to the lead run with that id, or to an earlier run of the
// lead that the lead's current run continues (a fresh start), and to no other; a parentRun with a null id (ambiguous or
// none) belongs to no lead. Only a legacy worker (no parentRun at all) falls back to the lead's sessions (authority.ts
// workerSessions, the handoff's from-session, and the CLEO session its start recorded) and must be witnessed after the
// lead's chain began.
// A worker's fresh-start continuation (a new run of the same goal whose parent or handoff is one of the worker's sessions)
// joins it, and the newest run of the chain is the one judged. A worker counts as complete only when its run.json says
// complete, names the goal and session its lineage row does, and its ledger records the completion of that run; runIds
// are counted once. Everything printed is bounded and carries no private path: a project is a hash of its real path and
// its folder name.
import { createHash } from "node:crypto"
import { basename } from "node:path"
import { workerSessions } from "../engine/authority"
import type { LineageData, Witnessed } from "../engine/lineage-store"
import { type FoundRun, leadSessions, ledgerCompletes } from "../engine/parent-run"
import { SLUG_SHAPE } from "../engine/start"
import { isTerminal, type ParentRun, type RunState } from "../engine/state"

export const CHILDREN_USAGE = "usage: cleo-goal children <lead slug> [--min N]"
/** The most children (and missing lines) one report lists; the rest are counted, and `truncated` is set. */
export const CHILDREN_CAP = 200

/** Every code the command answers with; ok answers carry none. Usage exits 2, every other code 1, ok 0. */
export type ChildrenCode = "E_USAGE" | "E_LEAD_NOT_FOUND" | "E_LINEAGE_UNREADABLE" | "E_CHILDREN_INCOMPLETE" | "E_INTERNAL"

export type ProjectLabel = { id: string; name: string }
export type ChildGoal = { project: ProjectLabel; slug: string; runId: string; status: string; harness: string | null; complete: boolean }
export type ChildrenReport = {
  ok: boolean
  code?: "E_CHILDREN_INCOMPLETE"
  lead: string
  runId: string
  min: number
  /** Worker goals found (distinct runs). */
  total: number
  /** Of those, the ones proven complete (distinct runs). */
  complete: number
  children: ChildGoal[]
  /** Why ok is false, one line each. */
  missing: string[]
  /** Lineage entries skipped as torn or hand-edited. */
  torn?: number
  /** children or missing were cut at CHILDREN_CAP. */
  truncated?: boolean
}

/** Where a goal's run is read: the run `runId` of `slug` in `project`, live or archived, with its ledger. */
export type RunReader = (project: string, slug: string, runId: string) => FoundRun | undefined

/** The lead's run as read here, with the project key (a real path) it lives under. */
export type LeadRun = Pick<RunState, "slug" | "runId" | "sessionID" | "workers" | "parentSessionID" | "parentRun" | "handoff" | "createdAt"> & Partial<Pick<RunState, "provenance">> & { project: string }

/** A project as printed: the first 12 hex of sha256 of its real path, and its folder name. Never the path. */
export const projectLabel = (project: string): ProjectLabel => ({ id: createHash("sha256").update(project).digest("hex").slice(0, 12), name: clean(basename(project)) })

/** A string from disk made safe for one line: no control characters, at most 80 characters. */
export const clean = (value: unknown): string =>
  [...String(value)]
    .map((c) => (c.charCodeAt(0) < 32 || (c.charCodeAt(0) >= 127 && c.charCodeAt(0) < 160) ? "?" : c))
    .join("")
    .slice(0, 80)

/** A status as printed: a known shape, else "invalid". */
const statusOf = (value: unknown): string => (typeof value === "string" && /^[a-z_]{1,32}$/.test(value) ? value : "invalid")

/** Read `children`'s arguments (after the subcommand): one lead slug and at most one `--min N` or `--min=N`, N a plain non-negative integer. Anything else is refused. */
export function parseChildrenArgs(args: readonly string[]): { ok: true; slug: string; min: number } | { ok: false; reason: string } {
  let slug: string | undefined
  let min: number | undefined
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === "--min" || arg.startsWith("--min=")) {
      if (min !== undefined) return { ok: false, reason: "--min is given more than once" }
      const value = arg === "--min" ? args[++i] : arg.slice("--min=".length)
      if (value === undefined || !/^\d{1,9}$/.test(value)) return { ok: false, reason: "--min needs a plain non-negative integer" }
      min = Number(value)
    } else if (arg.startsWith("-")) return { ok: false, reason: `unknown option "${clean(arg)}"` }
    else if (slug !== undefined) return { ok: false, reason: `one lead slug only; "${clean(arg)}" is extra` }
    else slug = arg
  }
  if (slug === undefined) return { ok: false, reason: "a lead slug is required" }
  if (!SLUG_SHAPE.test(slug)) return { ok: false, reason: `"${clean(slug)}" is not a goal id` }
  return { ok: true, slug, min: min ?? 1 }
}

type Row = { project: string; slug: string; row: Witnessed }

/**
 * Whether witnessed run `next` continues `prior` (a later run started from it): it names prior's run as its lead run,
 * or, with no run named and no ambiguity recorded, its parent or handoff-from session is one of prior's sessions.
 */
export function continues(next: Witnessed, prior: Witnessed): boolean {
  const [after, before] = [firstSeen(next), firstSeen(prior)]
  if (next.runId === prior.runId || after === undefined || before === undefined || after < before) return false
  const fromPrior = (session: string | undefined) => !!session && workerSessions(prior).has(session)
  // A fresh-start handoff from one of prior's sessions is the engine's own record of a continuation.
  if (fromPrior(next.handoff?.fromSessionID)) return true
  if (next.parentRun?.id === prior.runId) return true
  // A start that inherited prior's lead run (N1) carries the same parentRun; any other recorded parentRun names another
  // lead run, or an ambiguity, and is never a continuation by session.
  const inherited = !next.parentRun || (next.parentRun.id === (prior.parentRun?.id ?? null) && (next.parentRun.source === (prior.parentRun?.source ?? "none") || next.parentRun.source === "none"))
  return inherited && fromPrior(next.parentSessionID)
}

/** When the engine first saw a run: firstWitnessedAt, else (a row written before it existed) witnessedAt. */
const firstSeen = (row: Witnessed): number | undefined => (typeof row.firstWitnessedAt === "number" ? row.firstWitnessedAt : typeof row.witnessedAt === "number" ? row.witnessedAt : undefined)

/** Grow `chain` from `pool` while `joins(candidate, member)` holds for some member: a run's continuations (or, reversed, what it continues). */
function grow(chain: Witnessed[], pool: Witnessed[], joins: (candidate: Witnessed, member: Witnessed) => boolean): Witnessed[] {
  for (let grew = true; grew; ) {
    grew = false
    for (const candidate of pool)
      if (!chain.includes(candidate) && chain.some((member) => joins(candidate, member))) {
        chain.push(candidate)
        grew = true
      }
  }
  return chain
}

/** The worker goals of the lead's run, each judged on the newest run of its chain, read where it lives. */
export function childrenOf(lead: LeadRun, lineage: LineageData, readRun: RunReader, min = 1, torn = 0): ChildrenReport {
  // M-B: the lead's own chain, back through the runs it continues, so workers of an earlier run of the lead count.
  const leadRows = Object.values(lineage.projects[lead.project]?.runs[lead.slug] ?? {})
  const self: Witnessed = leadRows.find((row) => row.runId === lead.runId) ?? {
    slug: lead.slug,
    runId: lead.runId,
    sessionID: lead.sessionID,
    ...(lead.workers ? { workers: lead.workers } : {}),
    ...(lead.handoff ? { handoff: lead.handoff } : {}),
    ...(lead.parentSessionID ? { parentSessionID: lead.parentSessionID } : {}),
    ...(lead.parentRun ? { parentRun: lead.parentRun } : {}),
    witnessedAt: lead.createdAt,
    witnessedBy: 0,
  }
  const leadChain = grow([self], leadRows, (prior, member) => continues(member, prior))
  const leadRuns = new Set(leadChain.map((row) => row.runId))
  const sessions = new Set([...leadSessions(lead), ...leadChain.flatMap((row) => [...leadSessions(row)])])
  const since = Math.min(lead.createdAt, ...leadChain.map(firstSeen).filter((at): at is number => at !== undefined))
  const groups = new Map<string, Row[]>()
  for (const [project, entry] of Object.entries(lineage.projects))
    for (const [slug, runs] of Object.entries(entry.runs)) {
      if (!SLUG_SHAPE.test(slug)) {
        torn += Object.keys(runs).length
        continue
      }
      if (project === lead.project && slug === lead.slug) continue // the lead's own goal is never its worker
      for (const row of Object.values(runs)) {
        const key = `${project}\u0000${slug}`
        groups.set(key, [...(groups.get(key) ?? []), { project, slug, row }])
      }
    }
  // A row that records its lead run matches by id only (a null id: ambiguous or none, matches nothing). A row without
  // one (legacy, or rewritten by a writer that predates parentRun) takes the parentRun its run's own start line recorded,
  // when there is one; only a row with neither falls back to the lead's sessions, first seen after the lead's chain began.
  const recorded = ({ project, slug, row }: Row): ParentRun | undefined => {
    if (row.parentRun) return row.parentRun
    const start = readRun(project, slug, row.runId)?.ledger.find((event) => event.type === "start" && event.runId === row.runId)
    const run = start?.parentRun as Partial<ParentRun> | undefined
    return run && (run.id === null || typeof run.id === "string") && typeof run.source === "string" ? (run as ParentRun) : undefined
  }
  const direct = (candidate: Row) => {
    const { row } = candidate
    if (row.parentRun) return row.parentRun.id !== null && leadRuns.has(row.parentRun.id)
    if (!row.parentSessionID || !sessions.has(row.parentSessionID) || sessions.has(row.sessionID)) return false
    const fromStart = recorded(candidate)
    if (fromStart) return fromStart.id !== null && leadRuns.has(fromStart.id)
    const seenAt = firstSeen(row)
    return seenAt !== undefined && seenAt >= since
  }
  const judged: Row[] = []
  for (const group of groups.values()) {
    const starts = group.filter(direct)
    if (!starts.length) continue
    // M3: a continuation of a run in the chain (a fresh start handed off from one of its sessions) joins it.
    const chain = grow(starts.map((r) => r.row), group.map((r) => r.row), continues)
    const newest = chain.reduce((a, b) => ((firstSeen(b) ?? 0) > (firstSeen(a) ?? 0) ? b : a))
    judged.push(group.find((r) => r.row === newest)!)
  }
  judged.sort((a, b) => a.slug.localeCompare(b.slug) || a.project.localeCompare(b.project))
  const children: ChildGoal[] = []
  const missing: string[] = []
  const found = new Set<string>()
  const proven = new Set<string>()
  // T430: goals that ended in a split or combine, and what they became.
  const ended = new Set<string>()
  const made = new Set<string>()
  for (const { project, slug, row } of judged) {
    const label = projectLabel(project)
    const name = `${slug} (${label.name}#${label.id})`
    const runId = clean(row.runId)
    found.add(row.runId)
    const at = readRun(project, slug, row.runId)
    if (!at) {
      missing.push(`${name}: its run ${runId} cannot be read, live or archived`)
      children.push({ project: label, slug, runId, status: "unreadable", harness: null, complete: false })
      continue
    }
    const { run } = at
    const status = statusOf(run.status)
    // Its criteria live on in other goals, which are judged in its place, whoever their lineage names as lead.
    for (const next of run.became ?? []) {
      made.add(next.run)
      if (judged.some((other) => other.project === project && other.slug === next.goal)) continue
      const known = lineage.projects[project]?.runs[next.goal]?.[next.run]
      const there = known ? undefined : readRun(project, next.goal, next.run)?.run
      judged.push({ project, slug: next.goal, row: known ?? { slug: next.goal, runId: next.run, sessionID: there?.sessionID ?? "", witnessedAt: 0, witnessedBy: 0 } })
    }
    if (status === "superseded" && run.became?.length && run.runId === row.runId) {
      found.delete(row.runId)
      ended.add(row.runId)
      continue
    }
    const problems: string[] = []
    if (run.slug !== slug) problems.push(`${name}: its run.json names goal "${clean(run.slug)}", not this one (a copied folder?)`)
    if (run.runId !== row.runId || run.sessionID !== row.sessionID) problems.push(`${name}: its run.json does not match the witnessed run ${runId} and its session`)
    if (status !== "complete") problems.push(`${name} is ${status}${isTerminal(run.status) ? " (finished without proof)" : ""}`)
    else if (!ledgerCompletes(at.ledger, row.runId)) problems.push(`${name}: run.json says complete, but its ledger records no completion of run ${runId}`)
    missing.push(...problems)
    if (!problems.length) proven.add(row.runId)
    children.push({ project: label, slug, runId, status, harness: typeof run.harness?.name === "string" ? clean(run.harness.name) : null, complete: !problems.length })
  }
  // Two workers made one by a combine still answer for two.
  const original = [...found, ...ended].filter((run) => !made.has(run)).length
  if (Math.max(found.size, original) < min) missing.unshift(`${found.size} worker goal(s) of ${lead.slug} run ${clean(lead.runId)} found; at least ${min} required`)
  const ok = !missing.length
  const truncated = children.length > CHILDREN_CAP || missing.length > CHILDREN_CAP
  const shownMissing = missing.length > CHILDREN_CAP ? [...missing.slice(0, CHILDREN_CAP - 1), `and ${missing.length - CHILDREN_CAP + 1} more`] : missing
  return {
    ok,
    ...(ok ? {} : { code: "E_CHILDREN_INCOMPLETE" as const }),
    lead: lead.slug,
    runId: lead.runId,
    min,
    total: found.size,
    complete: proven.size,
    children: children.slice(0, CHILDREN_CAP),
    missing: shownMissing,
    ...(torn ? { torn } : {}),
    ...(truncated ? { truncated: true } : {}),
  }
}
