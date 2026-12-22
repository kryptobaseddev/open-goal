// T214 — the lineage the engine OBSERVES, kept outside the project.
//
// Who launched a goal, and which sessions worked it, decides who may act on
// it as its parent. Those lines live in the run record, and a run record can
// be written from outside OpenCode by a worker on another harness that shares
// the project. Reading them from the record let a forged parent be believed;
// reading them from memory that had been filled from the record, at startup or
// through the reconcile, let a forged parent complete the goal after a reload.
//
// So the engine keeps what it observed, in its own file beside the goal
// registry under OpenCode's data directory: written only by the engine, keyed
// by project, goal and run. While the engine runs, every record read from
// disk takes these lines and none of its own (Store.readRun), so a parent
// written into a record, or a run folder planted beside a goal, changes
// nothing. At startup the lineage of every run is taken from this file; and
// a run the file holds nothing for (one started before the file existed, or
// arrived by disk from another machine) is adopted at that first sight, so a
// lead that drives existing goals keeps its standing. It is not adopted when
// the file already holds another run of the same goal, which is what an
// accidentally restored or rewritten record looks like. A run that ends up
// with no lineage has no parent here: a parent act on it by tool is refused,
// and the owner acts from the composer.
//
// The boundary, stated: these guards stop an agent accidentally changing goal
// state while trying to help. They are not airtight against a deliberate
// same-user forger, who can write any file the user can, this one included,
// and whose record is believed at a restart: that is the accepted limit
// (ADR-097 O1). The tool write guard denies OpenCode's tools this path
// (src/engine/write-guard.ts).
import { basename, dirname, join, resolve } from "node:path"
import { mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import type { Handoff, RunState } from "./state"

/** The lines of a run that say who launched it and who worked it. Nothing empty is kept. */
export type Lineage = { runId: string; sessionID: string; parentSessionID?: string; workers?: string[]; handoff?: Handoff }

/** What the engine observed for one run of one goal, and when. */
export type Witnessed = Lineage & { slug: string; lock?: string; witnessedAt: number; witnessedBy: number }

export type LineageData = { version: 1; projects: Record<string, { runs: Record<string, Record<string, Witnessed>>; updatedAt: number }> }

/** Beside the goal registry (src/engine/registry.ts). An environment variable may move it, and tests move this one too. */
export const DEFAULT_LINEAGE_PATH = join(homedir(), ".local", "share", "opencode", "goal-lineage.json")

/** A record or a witnessed entry: whatever can carry the lineage lines. */
type LineageBearer = Pick<RunState, "runId" | "sessionID" | "parentSessionID" | "workers" | "handoff">

/** The lineage lines of a run, as the engine holds them. */
export function lineageOf(state: LineageBearer): Lineage {
  return {
    runId: state.runId,
    sessionID: state.sessionID,
    ...(state.parentSessionID ? { parentSessionID: state.parentSessionID } : {}),
    ...(state.workers?.length ? { workers: [...new Set(state.workers)] } : {}),
    ...(state.handoff ? { handoff: state.handoff } : {}),
  }
}

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0

/** An entry is taken only whole: a torn or hand-edited entry is no entry, never a half one. */
function whole(value: unknown, slug: string, runId: string): value is Witnessed {
  if (!value || typeof value !== "object") return false
  const seen = value as Record<string, unknown>
  if (seen.slug !== slug || seen.runId !== runId || !text(seen.sessionID)) return false
  if (seen.parentSessionID !== undefined && !text(seen.parentSessionID)) return false
  if (seen.workers !== undefined && !(Array.isArray(seen.workers) && seen.workers.every(text))) return false
  if (seen.handoff !== undefined && !(seen.handoff && typeof seen.handoff === "object")) return false
  return true
}

const lines = (value: Lineage | undefined) =>
  value
    ? JSON.stringify([value.runId, value.sessionID, value.parentSessionID ?? null, [...new Set(value.workers ?? [])].sort(), value.handoff ? JSON.stringify(value.handoff) : null])
    : "[]"

/** Whether two lineages say the same thing, order of workers aside. */
export function sameLineage(a: Lineage | undefined, b: Lineage | undefined): boolean {
  return lines(a) === lines(b)
}

/** Gives `target` `source`'s lineage lines and none of its own, in place; everything else is untouched. */
export function applyLineage(target: RunState, source: Lineage | undefined): RunState {
  delete target.parentSessionID
  delete target.workers
  delete target.handoff
  if (source?.parentSessionID) target.parentSessionID = source.parentSessionID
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
  /** The file as last found unreadable, by its generation, so it is moved aside once and not on every read. */
  private corrupt?: { stamp: string; aside: boolean }
  /** What this engine witnessed during its life, by project, goal and run. Used whenever the file holds
   *  no entry, so a corrupt or unwritable file never costs a lead its sign-off while this engine lives. */
  private readonly remembered = new Map<string, Witnessed>()

  constructor(
    readonly path = process.env.OCGOAL_LINEAGE ?? DEFAULT_LINEAGE_PATH,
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
      return { version: 1, projects: {} }
    }
    if (this.cached?.stamp === stamp) return this.cached.data
    let data: LineageData = { version: 1, projects: {} }
    let readable = false
    try {
      const value = JSON.parse(readFileSync(this.path, "utf8"))
      if (value?.version === 1 && value.projects && typeof value.projects === "object") {
        data = value as LineageData
        readable = true
      }
    } catch {
      readable = false
    }
    if (!readable) {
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
    if (this.corrupt && !this.corrupt.aside) return false
    // Read, merge and write under one file generation: a write that lands
    // between is merged again rather than lost. Whether the entry is already
    // there is judged by the file alone; what is written also carries what
    // this engine remembers and the file lacks.
    for (let attempt = 0; attempt < 2; attempt++) {
      const file = this.readFile()
      if (file.projects[projectRoot]?.runs[seen.slug]?.[seen.runId] && sameLineage(file.projects[projectRoot]!.runs[seen.slug]![seen.runId], seen)) return true
      const data = this.withRemembered(file)
      const project = data.projects[projectRoot] ?? { runs: {}, updatedAt: 0 }
      const next: LineageData = {
        version: 1,
        projects: { ...data.projects, [projectRoot]: { runs: { ...project.runs, [seen.slug]: { ...(project.runs[seen.slug] ?? {}), [seen.runId]: seen } }, updatedAt: seen.witnessedAt } },
      }
      if (this.stamp() !== this.cached?.stamp) continue
      try {
        this.write(next)
      } catch {
        return false
      }
      this.cached = undefined
      // read back: another engine's rename may have replaced the file under ours
      const after = this.readFile().projects[projectRoot]?.runs[seen.slug]?.[seen.runId]
      if (after && sameLineage(after, seen)) return true
    }
    return false
  }

  /** Whether a path, as a tool named it, is this store's file: what no agent tool may write. */
  covers(path: string): boolean {
    const expanded = path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path
    return resolve(expanded) === resolve(this.path)
  }
}
