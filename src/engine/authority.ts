// Separation of duties for goal acts. Goals run without a human; security comes from
// separation of duties plus the independent verifier, never from proving a human:
//   - the WORKER of a goal (every session that has run it) and anything it spawned may never
//     bless, approve, reject or rebase that goal by tool (a typed /goal command or an RPC act
//     in its session is the owner's composer or TUI, since the worker model only has tools,
//     so those flows stay, audited);
//   - the goal's LINEAGE (its worker, the host-recorded parent chain above it and every goal
//     spawned below it) may sign off a kind:human criterion only from the parent side, and
//     never makes a protected change (bless, or a rebase over a range touching a protected
//     path). A merge alone proves nothing;
//   - a session OUTSIDE the lineage (the owner, another lead) may always act.
// The parent is what the host recorded: the session that invoked a fresh start
// (handoff.fromSessionID), or the launching lead recorded at start (T263: --parent /
// CLEO_SESSION_ID, resolved by the bin to the host session id; T263 round 2). No tool
// argument or contract field can name one; every session ID here is the session the
// command or tool event was delivered on.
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

/** Every session spawned below `roots` at any depth, plus the roots, from the host's `sessions` list; a parent cycle stops the walk. Pure.
 *  Needed because a plain subagent never ran a goal: no run record names it, so it is not in `goalLineage`. */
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

/** T297 (AC2): the host's session list, and whether it is whole. An incomplete list may lack a session the worker spawned, so the exclude built from it may let that session vote: `why` says what was missing. */
export type HostSessionList = { sessions: SessionLink[]; complete: true } | { sessions: SessionLink[]; complete: false; why: string }

/** How long the whole host listing may take, ms: a list that never settles must not hold goal_flag and the engine queue. */
export const HOST_LIST_DEADLINE_MS = 2000

/**
 * Every host-listed session with its spawner, paged under one deadline, read filtered to `directory` and unfiltered, then merged
 * (the worker may sit under this directory while a subagent it spawned is filed under another).
 * Fails closed (`complete: false` with why): no `session.list` (the 2.0.22 typed API has none), a throw or rejection on any page,
 * a malformed page or entry, over 50 pages, past `deadlineMs`, or a merged list that does not name `mustInclude` (the worker's session).
 * The deadline holds when the read settles as well as by the timer: a busy loop can hold the timer back while the read runs long, and
 * the read's continuations then run before the due timer, so a read that settles only after `deadlineMs` is incomplete all the same.
 */
export async function listHostSessions(session: unknown, directory: string, mustInclude: string, deadlineMs = HOST_LIST_DEADLINE_MS): Promise<HostSessionList> {
  const host = session as { list?: (query: Record<string, unknown>) => unknown } | null | undefined
  if (typeof host?.list !== "function") return { sessions: [], complete: false, why: "the host's session surface has no list" }
  const startedAt = performance.now()
  const read = async (query: Record<string, unknown>, label: string) => {
    const out: SessionLink[] = []
    const seen = new Set<string>()
    let cursor: string | undefined
    // The last page of a listing comes back empty, and a page that adds nothing ends it.
    for (let page = 1; page <= 50; page++) {
      const result: any = await host.list!({ limit: 100, ...query, ...(cursor ? { cursor } : {}) })
      const items: unknown = Array.isArray(result) ? result : result?.data
      if (!Array.isArray(items)) throw new Error(`page ${page} of the ${label} listing is not a list of sessions`)
      let fresh = 0
      for (const item of items as any[]) {
        if (typeof item?.id !== "string" || !item.id) throw new Error(`page ${page} of the ${label} listing holds a session with no id`)
        if (item.parentID != null && typeof item.parentID !== "string") throw new Error(`page ${page} of the ${label} listing gives ${item.id} a parentID that is not a session id`)
        if (seen.has(item.id)) continue
        seen.add(item.id)
        fresh++
        out.push({ id: item.id, ...(item.parentID ? { parentID: item.parentID } : {}) })
      }
      const next = result?.cursor?.next
      if (!fresh || typeof next !== "string" || !next) return out
      cursor = next
    }
    throw new Error(`the ${label} listing did not end within 50 pages`)
  }
  const whole = (async (): Promise<HostSessionList> => {
    const [here, all] = await Promise.all([read({ directory }, "directory"), read({}, "unfiltered")])
    // Late all the same: a busy loop can hold the deadline timer back past a read that ran long.
    if (performance.now() - startedAt > deadlineMs) return { sessions: [], complete: false, why: `the host's session list did not settle within ${deadlineMs} ms` }
    const merged = new Map<string, SessionLink>()
    for (const s of [...here, ...all]) if (!merged.get(s.id)?.parentID) merged.set(s.id, s)
    const sessions = [...merged.values()]
    if (!merged.has(mustInclude)) return { sessions, complete: false, why: `the host's list does not name the worker's own session ${mustInclude}` }
    return { sessions, complete: true }
  })()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<HostSessionList>((resolve) => {
    timer = setTimeout(() => resolve({ sessions: [], complete: false, why: `the host's session list did not settle within ${deadlineMs} ms` }), deadlineMs)
  })
  try {
    // The listing is abandoned at the deadline, not awaited; a late rejection is caught here and goes nowhere.
    return await Promise.race([whole.catch((error): HostSessionList => ({ sessions: [], complete: false, why: `the host's session list failed: ${error instanceof Error ? error.message : String(error)}` })), deadline])
  } finally {
    clearTimeout(timer)
  }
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
