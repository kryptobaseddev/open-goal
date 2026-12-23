// T207 — separation of duties for goal acts.
//
// Goals run without a human: a lead or orchestrator acts on the goals it
// launched, and agents manage their own goals. Security comes from separation
// of duties plus the independent verifier, never from proving a human:
//
//   - the WORKER of a goal (every session that has run it) and anything it
//     spawned may never bless, approve, reject or rebase that goal by tool (a
//     typed /goal command or an RPC act in its session is the owner's
//     composer or TUI: the worker model only has tools, so those shipped
//     flows stay, audited);
//   - the goal's LINEAGE (its worker, the host-recorded parent chain above it
//     and every goal spawned below it) may sign off a kind:human criterion only
//     from the parent side, and never makes a protected change (bless, or a
//     rebase over a range that touches a protected path). A merge alone proves
//     nothing; an exception backed by an out-of-lineage review verdict is a
//     follow-up;
//   - a session OUTSIDE the lineage (the owner, another lead) may always act.
//
// The parent is only ever what the host observed: the session that invoked a
// fresh start (handoff.fromSessionID). No tool argument, contract field or
// environment variable can name one; every session ID here is the OpenCode
// session the command or tool event was delivered on. Pinned by test/unit/authority.test.ts.
import type { RunState } from "./state"

/** The acts that judge work: refused to the worker, restricted for lineage. */
export const SENSITIVE_ACTS = ["bless", "approve", "reject", "rebase"] as const
/** What the recorded parent, or a lead above it, executes directly through goal_manage. */
export const PARENT_ACTS = ["pause", "resume", "verify", "abort", "archive", "rebase", "bless", "approve", "reject"] as const
export const isSensitive = (action: string) => (SENSITIVE_ACTS as readonly string[]).includes(action)
export const isParentAct = (action: string) => (PARENT_ACTS as readonly string[]).includes(action)

type RunLink = Pick<RunState, "slug" | "runId" | "sessionID" | "workers" | "parentSessionID" | "handoff">

/** Every session that has run this run: the current owner, sessions it was
 *  attached away from, and the fresh-start target. */
export function workerSessions(run: RunLink): Set<string> {
  return new Set([run.sessionID, ...(run.workers ?? []), ...(run.handoff?.toSessionID ? [run.handoff.toSessionID] : [])].filter(Boolean))
}

/** The host-recorded parent, never one of the run's own workers: a session
 *  that launched its own goal in place IS the worker. */
export function parentOf(run: RunLink): string | undefined {
  const parent = run.parentSessionID
  return parent && !workerSessions(run).has(parent) ? parent : undefined
}

export type Lineage = { slug: string; workers: Set<string>; descendants: Set<string>; ancestors: Set<string>; parent?: string }

/** The goal's spawn lineage from host-recorded parents: its workers, every
 *  session up the parent chain (each parent and the goals it worked), and
 *  every worker of a goal spawned below it, recursively. */
export function goalLineage(target: RunLink, runs: readonly RunLink[]): Lineage {
  const others = runs.filter((r) => !(r.slug === target.slug && r.runId === target.runId))
  const workers = workerSessions(target)
  const descendants = new Set<string>()
  for (let grew = true; grew; ) {
    grew = false
    for (const r of others) {
      const p = parentOf(r)
      if (!p || !(workers.has(p) || descendants.has(p))) continue
      for (const s of workerSessions(r)) if (!workers.has(s) && !descendants.has(s)) { descendants.add(s); grew = true }
    }
  }
  const ancestors = new Set<string>()
  const parent = parentOf(target)
  const queue = parent ? [parent] : []
  while (queue.length) {
    const session = queue.shift()!
    if (ancestors.has(session) || workers.has(session)) continue
    ancestors.add(session)
    for (const r of others) {
      if (!workerSessions(r).has(session)) continue
      for (const s of workerSessions(r)) queue.push(s)
      const up = parentOf(r)
      if (up) queue.push(up)
    }
  }
  return { slug: target.slug, workers, descendants, ancestors, ...(parent ? { parent } : {}) }
}

/** T297: a session as the host lists it, with the session that spawned it. */
export type SessionLink = { id: string; parentID?: string | null }

/**
 * T297 (AC2): every session spawned below `roots` — a session whose parentID
 * chain reaches any of them, however deep — plus the roots themselves. The
 * lineage above is read from run records, and a plain subagent never ran a
 * goal: no record names it, so it is not in `goalLineage` and its vote on the
 * goal's deciding panel was accepted. The host's session list is the source
 * (`sessions`); a parent cycle in that list is followed no further. Pure.
 */
export function spawnedSessions(roots: Iterable<string>, sessions: readonly SessionLink[]): string[] {
  const children = new Map<string, string[]>()
  for (const s of sessions) {
    if (!s?.id || !s.parentID) continue
    children.set(s.parentID, [...(children.get(s.parentID) ?? []), s.id])
  }
  const barred = new Set<string>()
  const queue = [...roots].filter(Boolean)
  while (queue.length) {
    const id = queue.shift()!
    if (barred.has(id)) continue
    barred.add(id)
    queue.push(...(children.get(id) ?? []))
  }
  return [...barred]
}

export type Standing = "worker" | "descendant" | "parent" | "ancestor" | "outside"

/** Where the acting session stands. `chain` is the actor followed by its
 *  session ancestors (parentID), so a subagent the worker spawned counts as
 *  the worker. The strictest match wins. */
export function standingOf(lineage: Lineage, chain: readonly string[]): Standing {
  if (chain.some((s) => lineage.workers.has(s))) return "worker"
  if (chain.some((s) => lineage.descendants.has(s))) return "descendant"
  if (lineage.parent && chain[0] === lineage.parent) return "parent"
  if (chain.some((s) => lineage.ancestors.has(s))) return "ancestor"
  return "outside"
}

export type ActFacts = {
  action: string
  standing: Standing
  slug: string
  parent?: string
  /** approve/reject: the criterion's check kind, when the criterion exists. */
  criterionKind?: string
  /** bless always; rebase when its range touches a protected path. */
  protectedChange?: boolean
}

/** Why the act is refused, naming who can act; undefined when it may run.
 *  Surface-independent: a typed /goal command, the RPC and goal_manage all
 *  get the same answer. */
export function actRefusal(f: ActFacts): string | undefined {
  if (f.standing === "outside" || !isSensitive(f.action)) return undefined
  const outside = `The owner's session, or a lead outside this goal's lineage, can (/goal ${f.action} … ${f.slug}).`
  const parent = f.parent && f.action !== "bless" && f.action !== "rebase" ? ` Its recorded parent session ${f.parent} can sign off a kind:human criterion.` : ""
  if (f.standing === "worker" || f.standing === "descendant")
    return `Refused (separation of duties): this session ${f.standing === "worker" ? "runs" : "was spawned below"} goal "${f.slug}", so it cannot ${f.action} that goal. ${outside}${parent} Nothing changed.`
  if ((f.action === "approve" || f.action === "reject") && f.criterionKind && f.criterionKind !== "human")
    return `Refused: that criterion is a ${f.criterionKind} check; only the host or the independent verifier can decide it, and this session is in goal "${f.slug}"'s lineage. ${outside} Nothing changed.`
  if ((f.action === "bless" || f.action === "rebase") && f.protectedChange)
    return `Refused: this ${f.action} covers a protected change, and this session is in goal "${f.slug}"'s lineage, so it cannot accept it. ${outside} Nothing changed.`
  return undefined
}
