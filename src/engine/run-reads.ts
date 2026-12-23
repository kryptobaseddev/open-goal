// Disk-backed run reads over the engine's in-memory run map and the store
// (T173): which copy of a run a read sees. Pure apart from the store reads: no
// host effect, no Bun, no ledger or run.json write. Moved out of app.ts
// unchanged (T219, slice 3 of docs/research/app-split-plan.md).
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
 *  missed it. Otherwise memory wins (it may carry a mid-turn field that has
 *  not been persisted yet). */
export function runIsFresh(store: RunStoreReader, state: RunState | undefined): boolean {
  if (!state) return false
  const disk = diskRun(store, state.slug)
  if (!disk) return true
  if (disk.runId !== state.runId || disk.lock !== state.lock) return false
  return recency(disk) <= recency(state)
}

/** T072 rule shared by every read path: a terminal in-memory sibling never
 *  shadows a live run. */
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

/** T173: resolve THIS session's run for a READ. Memory wins only when it is
 *  the generation on disk; an empty or stale memory falls back to disk. The
 *  lookup mutates nothing — no ledger write, no run.json write, no resume
 *  decision. Write paths adopt explicitly through adopt() after their guards. */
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
  return disk?.runId === runId ? disk : held
}

/** The project's live run for a slug, from memory when it is current and
 *  from disk otherwise. */
export function liveRunOf(reads: RunReads, slug: string): RunState | undefined {
  const held = [...reads.runs.values()].find((s) => s.slug === slug && !isTerminal(s.status))
  const disk = diskRun(reads.store, slug)
  if (disk && !isTerminal(disk.status) && (!held || disk.runId !== held.runId || disk.lock !== held.lock)) return disk
  return held ?? (disk && !isTerminal(disk.status) ? disk : undefined)
}

/** T325: the slug's current generation, whatever its status: the live run,
 *  else the generation on disk (memory's copy when it is current), else any
 *  copy memory holds. A goal ended in one session and started again from
 *  another leaves both runs in the session-keyed map; the ended one never
 *  stands in for the current one. */
export function currentRunOf(reads: RunReads, slug: string): RunState | undefined {
  const disk = diskRun(reads.store, slug)
  return liveRunOf(reads, slug) ?? (disk ? runOf(reads, slug, disk.runId) : undefined) ?? [...reads.runs.values()].find((s) => s.slug === slug)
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
