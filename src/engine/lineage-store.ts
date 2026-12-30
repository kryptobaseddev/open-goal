// The lineage the engine OBSERVES (who launched a goal and which sessions worked it, which
// decides who may act as its parent), kept outside the project. A run record can be written by a
// worker on another harness that shares the project, so neither the record nor memory filled from
// it may be believed. This file, beside the goal registry, is written only by the engine and keyed
// by project, goal and run. While the engine runs, every record read from disk takes these lines
// and none of its own (Store.readRun). At startup each run's lineage comes from here; a run the
// file holds nothing for (started before the file existed, or arrived from another machine) is
// adopted at first sight so a lead driving existing goals keeps its standing, but not when the
// file already holds another run of the same goal (what an accidentally restored record looks
// like). A run with no lineage has no parent: a parent act by tool is refused; the owner acts
// from the composer.
//
// Boundary: these guards stop accidental changes, not a deliberate same-user forger, who can write
// any file the user can (this one included) and whose record is believed at a restart: the
// accepted limit. The tool write guard denies OpenCode's tools this path (src/engine/write-guard.ts).
//
// Accepted lock race: with crash leftovers (a dead lock and a dead `.break`) plus several writers
// pausing at exact points between a judgement and its rename, a writer whose witness() returned
// true can still lose its entry to a merge that never saw it; it is remembered for this engine's
// life and written again at the next witness. And a lock moved aside and put back by removeIfSame
// can name an owner that finished but whose process lives: never judged stale, it blocks other
// writers (witness() returns false after the wait) until that process exits.
import { basename, dirname, join, resolve } from "node:path"
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { opencodeDataDir } from "./attribution-store"
import { PARENT_RUN_SOURCES, type Handoff, type ParentRun, type RunState } from "./state"

/** The lines of a run that say who launched it and who worked it. Nothing empty is kept. */
export type Lineage = { runId: string; sessionID: string; parentSessionID?: string; parentRun?: ParentRun; workers?: string[]; handoff?: Handoff }

/** What the engine observed for one run of one goal, and when. */
export type Witnessed = Lineage & { slug: string; lock?: string; witnessedAt: number; witnessedBy: number; /** T398: when the engine first saw this run; kept by every later witness of it (witnessedAt is the last). */ firstWitnessedAt?: number }

export type LineageData = { version: 1; projects: Record<string, { runs: Record<string, Record<string, Witnessed>>; updatedAt: number }> }

/** In OpenCode's data directory (XDG_DATA_HOME/opencode), beside the goal registry; OCGOAL_LINEAGE may move it. */
export const lineagePath = (env: Record<string, string | undefined> = process.env) => join(opencodeDataDir(env), "goal-lineage.json")

/** T263: how long a lock file that names no owner may stand before it is taken as left by a writer that died creating it. */
export const LINEAGE_LOCK_STALE_MS = 5000

/** The owner a lock file names, or undefined when it names none (unreadable, or not yet written). */
function ownerOf(raw: string): { pid: number; startedAt: number; token: string } | undefined {
  try {
    const owner = JSON.parse(raw)
    return typeof owner?.pid === "number" && typeof owner.token === "string" ? owner : undefined
  } catch {
    return undefined
  }
}
const lockOwner = (path: string) => { try { return ownerOf(readFileSync(path, "utf8")) } catch { return undefined } }

/** Whether a process is alive: signal 0 is delivered nowhere, only checked. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as { code?: string }).code === "EPERM"
  }
}

/** Create `path` exclusively (O_EXCL), naming this process as its owner with `token`. Resolves what
 *  was written; throws EEXIST when it exists. */
export function claim(path: string, token: string): string {
  const raw = JSON.stringify({ pid: process.pid, startedAt: Date.now(), token })
  const fd = openSync(path, "wx", 0o600)
  try {
    writeSync(fd, raw)
  } finally {
    closeSync(fd)
  }
  return raw
}

/** Remove the lock at `path` only if it is the one read as `raw`, never by path after a check: it is
 *  moved to a name of this caller's own (one rename, so one caller wins), read there, and put back
 *  with link() when it is not that lock (EEXIST: another holds the name now, and the lock moved is
 *  lost to its owner, which sees so by its own token). True when it removed that lock. */
export function removeIfSame(path: string, raw: string, mine: string): boolean {
  const aside = `${path}.stale-${mine}`
  try {
    renameSync(path, aside)
  } catch {
    return false // gone already, or taken by another
  }
  let moved: string | undefined
  try { moved = readFileSync(aside, "utf8") } catch {}
  const same = moved === raw
  if (!same) try { linkSync(aside, path) } catch {}
  try { unlinkSync(aside) } catch {}
  return same
}

/** T437: hold the lock file `path` for a short piece of work shared with other processes. "busy" when a live process still holds it after `waitMs`;
 *  undefined when no lock can be made there at all. A lock whose owner died is taken over (a process of another container cannot be told from a dead one). */
export function holdFile(path: string, waitMs = 2000): { release: () => void } | "busy" | undefined {
  const token = randomUUID()
  const from = Date.now()
  for (;;) {
    try {
      const raw = claim(path, token)
      return { release: () => void removeIfSame(path, raw, token) }
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") return undefined
    }
    const waited = Date.now() - from
    if (waited > waitMs) return "busy"
    // A live owner is done within a millisecond or two; only one that is not may be dead.
    if (waited > 50) breakStale(path)
    pause(2)
  }
}

/** ps reports a start time to the second: a process started this close after a lock was taken may be its owner. */
const START_TOLERANCE_MS = 2000
const starts = new Map<number, { start: number | undefined; at: number }>()
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/** When the process with `pid` started, in epoch ms, from `ps -o lstart=` (macOS and Linux), or
 *  undefined when it cannot be read. Kept a second, so a writer waiting on a lock does not run ps
 *  on every poll. */
/** Whether the live process with `pid` started after `at` (epoch ms): the pid was reused. False when its start cannot be read. */
export function startedAfter(pid: number, at: number): boolean {
  const start = processStart(pid)
  return start !== undefined && start > at + START_TOLERANCE_MS
}

export function processStart(pid: number): number | undefined {
  const known = starts.get(pid)
  if (known && Date.now() - known.at < 1000) return known.start
  let start: number | undefined
  try {
    // In UTC and the C locale, so the text is read the same everywhere: "Tue Dec 22 20:52:09 2026".
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, TZ: "UTC", LC_ALL: "C" } })
    const at = /([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+(\d{4})\s*$/.exec(out.trim())
    const month = at ? MONTHS.indexOf(at[1]!) : -1
    start = at && month >= 0 ? Date.UTC(Number(at[6]), month, Number(at[2]), Number(at[3]), Number(at[4]), Number(at[5])) : undefined
  } catch {
    start = undefined
  }
  starts.set(pid, { start, at: Date.now() })
  return start
}

/** Whether a lock file (as read: `raw`) was left by an owner that is gone: the process it names is
 *  not alive, or the live process with that pid started after the lock was taken (the pid was
 *  reused), or it names none and is older than LINEAGE_LOCK_STALE_MS. A live owner's never is. When
 *  a start time cannot be read, liveness alone decides. */
function left(raw: string, path: string): boolean {
  // T311: a lock written before owners were named holds a bare pid: liveness alone decides.
  const legacy = /^\d+$/.test(raw) ? { pid: Number(raw) } : undefined
  const owner = ownerOf(raw) ?? legacy
  // This process never holds a lock between calls, so its own pid names one left behind.
  if (owner) {
    if (owner.pid === process.pid || !alive(owner.pid)) return true
    return "startedAt" in owner && typeof owner.startedAt === "number" && startedAfter(owner.pid, owner.startedAt)
  }
  try {
    return Date.now() - statSync(path).mtimeMs > LINEAGE_LOCK_STALE_MS
  } catch {
    return false
  }
}

/** Break a lock left by a writer that is gone: one breaker at a time claims `<lock>.break`, and removes only the very file judged (removeIfSame). */
export function breakStale(path: string, judged: (what: string) => void = () => {}): void {
  const guard = `${path}.break`
  const token = randomUUID()
  let mine: string
  try {
    mine = claim(guard, token)
  } catch (error) {
    if ((error as { code?: string }).code !== "EEXIST") return
    let raw: string
    try { raw = readFileSync(guard, "utf8") } catch { return }
    if (left(raw, guard)) {
      judged(guard) // a test's seam: the order a breaker can be overtaken in
      removeIfSame(guard, raw, token)
    }
    return
  }
  try {
    let raw: string
    try {
      raw = readFileSync(path, "utf8")
    } catch {
      return // released in between
    }
    if (!left(raw, path)) return
    judged(path)
    if (lockOwner(guard)?.token === token) removeIfSame(path, raw, token)
  } finally {
    removeIfSame(guard, mine, token)
  }
}

/** Wait, synchronously: the store's callers are synchronous. */
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

/** A record or a witnessed entry: whatever can carry the lineage lines. */
type LineageBearer = Pick<RunState, "runId" | "sessionID" | "parentSessionID" | "parentRun" | "workers" | "handoff">

/** The lineage lines of a run, as the engine holds them. */
export function lineageOf(state: LineageBearer): Lineage {
  return {
    runId: state.runId,
    sessionID: state.sessionID,
    ...(state.parentSessionID ? { parentSessionID: state.parentSessionID } : {}),
    ...(state.parentRun ? { parentRun: { id: state.parentRun.id, source: state.parentRun.source } } : {}),
    ...(state.workers?.length ? { workers: [...new Set(state.workers)] } : {}),
    ...(state.handoff ? { handoff: state.handoff } : {}),
  }
}

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0

/** An entry is taken only whole: a torn or hand-edited entry is no entry, never a half one. */
export function whole(value: unknown, slug: string, runId: string): value is Witnessed {
  if (!value || typeof value !== "object") return false
  const seen = value as Record<string, unknown>
  if (seen.slug !== slug || seen.runId !== runId || !text(seen.sessionID)) return false
  if (seen.parentSessionID !== undefined && !text(seen.parentSessionID)) return false
  if (seen.firstWitnessedAt !== undefined && typeof seen.firstWitnessedAt !== "number") return false
  if (seen.parentRun !== undefined) {
    const run = seen.parentRun as Record<string, unknown> | null
    if (!run || typeof run !== "object" || !(run.id === null || text(run.id)) || !PARENT_RUN_SOURCES.includes(run.source as ParentRun["source"])) return false
  }
  if (seen.workers !== undefined && !(Array.isArray(seen.workers) && seen.workers.every(text))) return false
  if (seen.handoff !== undefined && !(seen.handoff && typeof seen.handoff === "object")) return false
  return true
}

const lines = (value: Lineage | undefined) =>
  value
    ? JSON.stringify([value.runId, value.sessionID, value.parentSessionID ?? null, [...new Set(value.workers ?? [])].sort(), value.handoff ? JSON.stringify(value.handoff) : null, value.parentRun ? [value.parentRun.id, value.parentRun.source] : null])
    : "[]"

/** Whether two lineages say the same thing, order of workers aside. */
export function sameLineage(a: Lineage | undefined, b: Lineage | undefined): boolean {
  return lines(a) === lines(b)
}

/** Gives `target` `source`'s lineage lines and none of its own, in place; everything else is untouched. */
export function applyLineage(target: RunState, source: Lineage | undefined): RunState {
  delete target.parentSessionID
  delete target.parentRun
  delete target.workers
  delete target.handoff
  if (source?.parentSessionID) target.parentSessionID = source.parentSessionID
  if (source?.parentRun) target.parentRun = { ...source.parentRun }
  if (source?.workers?.length) target.workers = [...source.workers]
  if (source?.handoff) target.handoff = source.handoff
  return target
}

/** A copy of `target` with `source`'s lineage lines and none of its own; the rest of `target` as it was. */
export function withLineage<T extends RunState>(target: T, source: Lineage | undefined): T {
  return applyLineage({ ...target }, source) as T
}

/** What a run loaded at startup carries, and whether this was the engine's
 *  first sight of it. The store holds nothing for a run started before the
 *  store existed, or arrived by disk from another machine; on that first
 *  sight the record's own lines are adopted as witnessed, so a lead that
 *  drives existing goals keeps its standing. The adoption is refused when the
 *  store already holds another run of the same goal: a record with a runId
 *  the store never saw, beside one it did, is what an accidentally restored
 *  or rewritten record looks like. Such a run carries no lineage.
 *  `kept` is false when the file could not be written: the engine still
 *  remembers what it witnessed for its own life. A forgery planted before
 *  first sight is the accepted limit (ADR-097 O1). */
export function lineageAtSight(store: LineageStore, projectRoot: string, state: RunState, now = Date.now(), by = process.pid): { lineage: Lineage | undefined; adopted: boolean; kept: boolean; refused?: string[] } {
  const seen = store.get(projectRoot, state.slug, state.runId)
  if (seen) return { lineage: lineageOf(seen), adopted: false, kept: true }
  const held = store.runIdsOf(projectRoot, state.slug)
  if (held.length) return { lineage: undefined, adopted: false, kept: true, refused: held }
  const adopted = lineageOf(state)
  return { lineage: adopted, adopted: true, kept: store.witness(projectRoot, { slug: state.slug, ...adopted, ...(state.lock ? { lock: state.lock } : {}), witnessedAt: now, witnessedBy: by }) }
}

/** The runtime's bin witnesses the start it commits, as the in-process engine
 *  does: the same record, written once by a short-lived process. A file it
 *  cannot write is not fatal here: the run's row is on disk, and it is the
 *  engine that serves the project which a lead's sign-off depends on. */
export function witnessStart(root: string, state: RunState, store: LineageStore = new LineageStore()): boolean {
  try {
    return store.witness(lineageKey(root), { slug: state.slug, ...lineageOf(state), ...(state.lock ? { lock: state.lock } : {}), witnessedAt: Date.now(), witnessedBy: process.pid })
  } catch {
    return false
  }
}

/** The key a project's witnessed lineages are kept under: its real path, so two spellings of one directory are one project. */
export function lineageKey(root: string): string {
  try {
    return realpathSync.native(root)
  } catch {
    return root
  }
}

export class LineageStore {
  /** The last file read, by its modification time, size and inode: two engines may write one file. */
  private cached?: { stamp: string; data: LineageData }
  /** The file as last found unreadable or of an unknown version, by generation, so it is moved aside or logged once; cleared by a later good read. */
  private corrupt?: { stamp: string; aside: boolean }
  /** What this engine witnessed during its life, by project, goal and run. Used whenever the file holds
   *  no entry, so a corrupt or unwritable file never costs a lead its sign-off while this engine lives. */
  private readonly remembered = new Map<string, Witnessed>()

  constructor(
    readonly path = process.env.OCGOAL_LINEAGE ?? lineagePath(),
    private readonly log: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
  ) {}

  private stamp(): string | undefined {
    try {
      const stat = statSync(this.path)
      return `${stat.mtimeMs}:${stat.size}:${stat.ino}`
    } catch {
      return undefined
    }
  }

  private key(projectRoot: string, slug: string, runId: string): string { return `${projectRoot}\u0000${slug}\u0000${runId}` }

  /** The file as it is now, on its own. A file that cannot be read is moved
   *  aside, named and logged, and never written over: what this engine
   *  remembers is written in its place, so no other project's entries are
   *  silently dropped by a merge onto nothing. A file that cannot be moved
   *  aside is left alone and not written. */
  private readFile(): LineageData {
    const stamp = this.stamp()
    if (!stamp) {
      this.cached = undefined
      this.corrupt = undefined
      return { version: 1, projects: {} }
    }
    if (this.cached?.stamp === stamp) return this.cached.data
    let data: LineageData = { version: 1, projects: {} }
    let readable = false
    let version: unknown
    try {
      const value = JSON.parse(readFileSync(this.path, "utf8"))
      if (value?.version === 1 && value.projects && typeof value.projects === "object") {
        data = value as LineageData
        readable = true
      } else if (value && typeof value === "object" && !Array.isArray(value) && value.version !== undefined && value.version !== 1) version = value.version
    } catch {
      readable = false
    }
    if (readable) this.corrupt = undefined
    else if (version !== undefined) {
      // A valid file of an unknown (newer) version is not corrupt: left in place, read as empty, never overwritten.
      this.corrupt = { stamp, aside: false }
      this.log(`[goal] the lineage store ${this.path} is version ${JSON.stringify(version).slice(0, 40)}, which this engine does not know; it is left as it is and not written. Only what this engine witnessed is used.`)
    } else {
      const aside = `${this.path}.corrupt-${Date.now()}`
      let moved = false
      try {
        renameSync(this.path, aside)
        moved = true
      } catch {
        moved = false
      }
      this.corrupt = { stamp, aside: moved }
      this.log(`[goal] the lineage store ${this.path} could not be read; ${moved ? `moved aside as ${aside}` : "and could not be moved aside; it will not be written"}. It is rebuilt from what this engine witnessed.`)
      data = { version: 1, projects: {} }
      if (moved && this.remembered.size) {
        try {
          this.write(this.withRemembered(data))
          this.cached = undefined
          return this.readFile()
        } catch {
          return this.withRemembered(data)
        }
      }
    }
    this.cached = { stamp, data }
    return data
  }

  /** T398: the file as it is, for a reader that must never change it: nothing is moved aside, written or merged with
   *  what this process remembers. Not ok (with why) when it is missing, unreadable, not JSON, of an unknown version or
   *  wrongly shaped; a torn or hand-edited entry is dropped (whole) and counted. */
  inspect(): { ok: true; data: LineageData; torn: number } | { ok: false; reason: string } {
    const name = `the lineage store (${basename(this.path)})`
    let value: unknown
    try {
      value = JSON.parse(readFileSync(this.path, "utf8"))
    } catch (error) {
      const code = (error as { code?: string }).code
      return { ok: false, reason: code === "ENOENT" ? `${name} does not exist` : code ? `${name} cannot be read (${code})` : `${name} is not JSON (truncated or corrupt)` }
    }
    const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
    if (!plain(value)) return { ok: false, reason: `${name} is not a JSON object` }
    if (value.version !== 1) return { ok: false, reason: `${name} is version ${JSON.stringify(value.version ?? null).slice(0, 40)}, which this reader does not know` }
    if (!plain(value.projects)) return { ok: false, reason: `${name} has no projects object` }
    let torn = 0
    const projects: LineageData["projects"] = {}
    for (const [project, entry] of Object.entries(value.projects)) {
      if (!plain(entry) || !plain(entry.runs)) return { ok: false, reason: `${name} holds a project entry that is not { runs: {...} }` }
      const runs: Record<string, Record<string, Witnessed>> = {}
      for (const [slug, byRun] of Object.entries(entry.runs)) {
        if (!plain(byRun)) return { ok: false, reason: `${name} holds a goal entry that is not an object of runs` }
        for (const [runId, seen] of Object.entries(byRun)) {
          if (!whole(seen, slug, runId)) {
            torn++
            continue
          }
          runs[slug] = { ...runs[slug], [runId]: seen }
        }
      }
      projects[project] = { runs, updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : 0 }
    }
    return { ok: true, data: { version: 1, projects }, torn }
  }

  /** The file as it is now, with what this engine remembers filling in what the file lacks. */
  read(): LineageData {
    return this.withRemembered(this.readFile())
  }

  /** Write the whole file: a temporary file beside it, published by one rename. */
  private write(data: LineageData): void {
    mkdirSync(dirname(this.path), { recursive: true })
    const tmp = join(dirname(this.path), `.${basename(this.path)}.${process.pid}-${randomUUID()}.tmp`)
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
    renameSync(tmp, this.path)
    this.wrote()
  }

  /** Called once a write is published. A test's seam: another engine's rename landing under ours. */
  protected wrote(): void {}

  /** `data`, with every entry this engine remembers that the file does not
   *  hold whole: absent, or torn. A whole entry in the file is left as it is. */
  private withRemembered(data: LineageData): LineageData {
    if (!this.remembered.size) return data
    const projects = { ...data.projects }
    for (const [key, seen] of this.remembered) {
      const [projectRoot, slug] = key.split("\u0000")
      const project = projects[projectRoot!] ?? { runs: {}, updatedAt: 0 }
      const held = project.runs[slug!]?.[seen.runId]
      if (held && whole(held, slug!, seen.runId)) continue
      projects[projectRoot!] = { runs: { ...project.runs, [slug!]: { ...(project.runs[slug!] ?? {}), [seen.runId]: seen } }, updatedAt: Math.max(project.updatedAt, seen.witnessedAt) }
    }
    return { version: 1, projects }
  }

  /** What the engine observed for one run: the file's entry, or what this
   *  engine remembers; undefined when it is neither. */
  get(projectRoot: string, slug: string, runId: string): Witnessed | undefined {
    const seen = this.read().projects[projectRoot]?.runs[slug]?.[runId]
    // a copy: the engine mutates the records it holds, and the cache is not one of them
    return whole(seen, slug, runId) ? (structuredClone(seen) as Witnessed) : undefined
  }

  /** Every run of a goal the store holds an entry for. */
  runIdsOf(projectRoot: string, slug: string): string[] {
    return Object.keys(this.read().projects[projectRoot]?.runs[slug] ?? {}).sort()
  }

  /** Record what the engine observed. Remembered for this engine's life
   *  whatever the file does. True when the file holds it afterwards: the
   *  write is read back, and merged again once if another writer's file
   *  landed without it. False when the file is unreadable and could not be
   *  moved aside, or could not be written. */
  witness(projectRoot: string, seen: Witnessed): boolean {
    this.remembered.set(this.key(projectRoot, seen.slug, seen.runId), structuredClone(seen))
    // A writer that finds, before it publishes, that its lock was taken from it takes it again and merges again.
    for (let attempt = 0; attempt < 3; attempt++) {
      const lock = this.lock()
      if (!lock) return false
      try {
        const kept = this.merge(projectRoot, seen, lock.owns)
        if (kept !== "lost") return kept
      } finally {
        lock.release()
      }
    }
    return false
  }

  /** Hold `<path>.lock` (O_EXCL, naming pid, start time and token) around a read-merge-write so two writers never drop each other's entry;
   *  a live owner's lock is never broken (breakStale). Resolves `owns` and `release`, or undefined when it cannot be taken. */
  private lock(): { owns: () => boolean; release: () => void } | undefined {
    const path = `${this.path}.lock`
    const token = randomUUID()
    const deadline = Date.now() + 2 * LINEAGE_LOCK_STALE_MS
    try {
      mkdirSync(dirname(this.path), { recursive: true })
    } catch {
      return undefined
    }
    const owns = () => lockOwner(path)?.token === token
    while (Date.now() < deadline) {
      try {
        const raw = claim(path, token)
        return { owns, release: () => { removeIfSame(path, raw, token) } }
      } catch (error) {
        if ((error as { code?: string }).code !== "EEXIST") return undefined
      }
      breakStale(path)
      pause(5)
    }
    return undefined
  }

  private merge(projectRoot: string, seen: Witnessed, owns: () => boolean): boolean | "lost" {
    this.readFile() // a later good read clears what an earlier bad one found
    if (this.corrupt && !this.corrupt.aside) return false
    // Read, merge and write under one file generation: a write that lands
    // between is merged again rather than lost. Whether the entry is already
    // there is judged by the file alone; what is written also carries what
    // this engine remembers and the file lacks.
    const incoming = seen
    for (let attempt = 0; attempt < 2; attempt++) {
      const file = this.readFile()
      // T398 (N3): a later witness of a run keeps what the file already holds for it and the incoming row lacks: the lead
      // run its start recorded (a writer that predates parentRun would drop it) and when the run was first seen.
      const stored = file.projects[projectRoot]?.runs[incoming.slug]?.[incoming.runId]
      const held = whole(stored, incoming.slug, incoming.runId) ? stored : undefined
      seen = {
        ...incoming,
        ...(incoming.parentRun ? {} : held?.parentRun ? { parentRun: held.parentRun } : {}),
      }
      // A first witness's own witnessedAt is its first sighting; a later one keeps the stored first sighting.
      const first = incoming.firstWitnessedAt ?? held?.firstWitnessedAt ?? held?.witnessedAt
      if (first !== undefined && first !== seen.witnessedAt) seen.firstWitnessedAt = first
      else delete seen.firstWitnessedAt
      // already there, read while this writer holds its own lock
      if (file.projects[projectRoot]?.runs[seen.slug]?.[seen.runId] && sameLineage(file.projects[projectRoot]!.runs[seen.slug]![seen.runId], seen)) return owns() ? true : "lost"
      const data = this.withRemembered(file)
      const project = data.projects[projectRoot] ?? { runs: {}, updatedAt: 0 }
      const next: LineageData = {
        version: 1,
        projects: { ...data.projects, [projectRoot]: { runs: { ...project.runs, [seen.slug]: { ...(project.runs[seen.slug] ?? {}), [seen.runId]: seen } }, updatedAt: seen.witnessedAt } },
      }
      if (this.stamp() !== this.cached?.stamp) continue
      this.held()
      if (!owns()) return "lost" // the lock was taken from this writer: publish nothing under it
      try {
        this.write(next)
      } catch {
        return false
      }
      this.cached = undefined
      // True only when the file, read again after the write, holds the entry while this writer
      // still holds a lock with its own token; else another may have merged without it: retry.
      const after = this.readFile().projects[projectRoot]?.runs[seen.slug]?.[seen.runId]
      if (!owns()) return "lost"
      if (after && sameLineage(after, seen)) return true
    }
    return "lost"
  }

  /** Called with the lock held, before the merged file is published. A test's seam: a slow or paused writer. */
  protected held(): void {}

  /** Whether a path, as a tool named it, is this store's file: what no agent tool may write. */
  covers(path: string): boolean {
    const expanded = path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path
    return resolve(expanded) === resolve(this.path)
  }
}
