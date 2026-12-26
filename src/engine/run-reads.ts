// Disk-backed run reads over the in-memory run map and the store: which copy a read sees. Pure apart from store reads: no host effect, no Bun, no writes.
import { isTerminal, type RunState, type Status } from "./state"
import type { Store } from "./store"

/** The read part of the store these rules take (the read half of `TickStore`). */
export type RunStoreReader = Pick<Store, "readRun" | "slugs">

/** The engine's run map, keyed by session, and the store it mirrors. `runs` is
 *  the engine's own Map, passed by reference. */
export type RunReads = { runs: Map<string, RunState>; store: RunStoreReader }

/** The run.json on disk, or undefined when absent or unreadable. A read must
 *  never throw because one goal folder is torn. */
export function diskRun(store: RunStoreReader, slug: string, options: { archived?: boolean } = {}): RunState | undefined {
  try { return store.readRun(slug, options) } catch { return undefined }
}

/** True when the in-memory copy is current: the same generation the disk
 *  holds and not older than it. A changed runId or lock means memory is a
 *  stale generation; a newer disk write within one generation means memory
 *  missed it. A memory copy whose live run.json is gone (the goal was archived,
 *  aborted and moved, or the folder was removed) is stale, never fresh: the
 *  live store, not the engine's old heap, is the source of truth. Otherwise
 *  memory wins (it may carry a mid-turn field that has not been persisted yet). */
export function runIsFresh(store: RunStoreReader, state: RunState | undefined): boolean {
  if (!state) return false
  const disk = diskRun(store, state.slug)
  if (!disk) return false
  if (disk.runId !== state.runId || disk.lock !== state.lock) return false
  return recency(disk) <= recency(state)
}

/** Rule shared by every read path: a terminal in-memory sibling never shadows a live run. */
export function shadowSafe(memory: RunState, disk: RunState): boolean {
  return !isTerminal(memory.status) && isTerminal(disk.status)
}

export function recency(state: RunState): number {
  return Number(state.updatedAt ?? state.createdAt ?? 0)
}

/** The disk run that names this session, preferring a live generation and
 *  then the most recently touched one. One session can own several goals
 *  over time; a finished sibling must not shadow the current run. */
export function findRunForSession(store: RunStoreReader, sessionID: string): RunState | undefined {
  let best: RunState | undefined
  for (const slug of store.slugs()) {
    const disk = diskRun(store, slug)
    if (!disk || disk.sessionID !== sessionID) continue
    if (!best) { best = disk; continue }
    const bestLive = !isTerminal(best.status), diskLive = !isTerminal(disk.status)
    if (bestLive !== diskLive) { if (diskLive) best = disk; continue }
    if (recency(disk) > recency(best)) best = disk
  }
  return best
}

/**
 * Resolve THIS session's run for a READ. Memory wins only when it is the generation on disk; empty or stale memory falls back to disk.
 * Mutates nothing (no ledger, run.json or resume decision); write paths adopt explicitly through adopt() after their guards.
 */
export function stateFor(reads: RunReads, sessionID: string | undefined): RunState | undefined {
  if (!sessionID) return undefined
  const held = reads.runs.get(sessionID)
  if (!held) return findRunForSession(reads.store, sessionID)
  if (runIsFresh(reads.store, held)) return held
  const disk = diskRun(reads.store, held.slug)
  if (disk && shadowSafe(held, disk)) return held
  return findRunForSession(reads.store, sessionID)
}

/** Read a run by its exact generation: memory when it is that generation,
 *  otherwise the disk copy. Never bypasses a guard. */
export function runOf(reads: RunReads, slug: string, runId: string | undefined): RunState | undefined {
  const held = [...reads.runs.values()].find((s) => s.slug === slug && s.runId === runId)
  if (held && runIsFresh(reads.store, held)) return held
  const disk = diskRun(reads.store, slug)
  if (disk?.runId === runId) return disk
  // T406: with no live run.json a held copy is retired history, never the current run; the archived copy may answer.
  if (!disk) {
    const archived = diskRun(reads.store, slug, { archived: true })
    return archived?.runId === runId ? archived : undefined
  }
  return held
}

/** The project's live run for a slug, from memory when it is current and
 *  from disk otherwise. T406: a memory copy with no live run.json is not a
 *  live goal, however current it once was. */
export function liveRunOf(reads: RunReads, slug: string): RunState | undefined {
  const held = [...reads.runs.values()].find((s) => s.slug === slug && !isTerminal(s.status))
  const disk = diskRun(reads.store, slug)
  const diskLive = disk && !isTerminal(disk.status) ? disk : undefined
  if (!held) return diskLive
  if (!disk) return undefined
  if (!diskLive) return held
  if (diskLive.runId !== held.runId || diskLive.lock !== held.lock) return diskLive
  // T249 round 3: a newer disk write of the same generation wins over an older memory snapshot (the server may have
  // mirrored a harness run before a tick or owner moved it on). A newer recency, then a newer revision, marks disk ahead.
  return diskAhead(diskLive, held) ? diskLive : held
}

/** T249 round 4: whether the disk copy of the same run is a newer generation than the memory snapshot. */
function diskAhead(disk: RunState, held: RunState): boolean {
  return recency(disk) > recency(held) || (recency(disk) === recency(held) && (disk.revision ?? 0) > (held.revision ?? 0))
}

/** T325: the slug's current generation, whatever its status: the live run,
 *  else the generation on disk (memory's copy when it is current), else any
 *  copy memory holds. A goal ended in one session and started again from
 *  another leaves both runs in the session-keyed map; the ended one never
 *  stands in for the current one. */
export function currentRunOf(reads: RunReads, slug: string): RunState | undefined {
  const disk = diskRun(reads.store, slug)
  // T249 round 4: a newer disk write of the same generation wins even when it finished the run (so a named
  // /goal archive <slug> acts on the finished disk run instead of the server's stale running mirror).
  if (disk) {
    const held = [...reads.runs.values()].find((s) => s.slug === slug && s.runId === disk.runId && s.lock === disk.lock)
    if (held && diskAhead(disk, held)) return disk
  }
  const live = liveRunOf(reads, slug)
  if (live) return live
  if (disk) return runOf(reads, slug, disk.runId)
  // T406: no live run.json: answer with the archived copy when one exists (retired history), never the engine's old heap.
  return diskRun(reads.store, slug, { archived: true })
}

/** A write path resolved this run from disk and its guards passed; mirror it
 *  so the rest of the engine (hooks, continuation) sees the same object. It
 *  never replaces another live generation of the same session. */
export function adopt(runs: Map<string, RunState>, state: RunState): boolean {
  const held = runs.get(state.sessionID)
  if (held === state) return true
  if (held?.runId === state.runId && held.lock === state.lock) return true
  // A same-run amendment changed the lock: replace the stale object. A
  // different generation may replace only a terminal sibling.
  if (held && held.runId !== state.runId && !isTerminal(held.status)) return false
  runs.set(state.sessionID, state)
  return true
}

/** Mirror every goal folder into memory WITHOUT writing anything and without
 *  taking a restart decision. This is the explicit reconcile path. */
export function mirrorDisk(reads: RunReads): Array<{ slug: string; sessionID: string; runId: string; status: Status; changed: boolean }> {
  const out: Array<{ slug: string; sessionID: string; runId: string; status: Status; changed: boolean }> = []
  for (const slug of reads.store.slugs()) {
    const disk = diskRun(reads.store, slug)
    if (!disk) continue
    const held = reads.runs.get(disk.sessionID)
    const current = held === disk
      || held?.runId === disk.runId && held.lock === disk.lock && recency(disk) <= recency(held)
    if (current) {
      const state = held ?? disk
      out.push({ slug, sessionID: state.sessionID, runId: state.runId, status: state.status, changed: false })
      continue
    }
    // A newer in-memory generation is never regressed to older disk bytes.
    if (held && (shadowSafe(held, disk) || recency(held) > recency(disk))) {
      out.push({ slug, sessionID: held.sessionID, runId: held.runId, status: held.status, changed: false })
      continue
    }
    reads.runs.set(disk.sessionID, disk)
    out.push({ slug, sessionID: disk.sessionID, runId: disk.runId, status: disk.status, changed: true })
  }
  return out
}
