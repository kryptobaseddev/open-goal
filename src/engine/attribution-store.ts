// The host's per-run record lives OUTSIDE the worktree (which the worker can write,
// run.json included), in host storage under the OpenCode data directory, one file per
// project and run: the start commit, the origin URL pinned at start (the only repository
// the GitHub proof reads), and the commits the host saw each turn make. The attribution is
// audit only: it never grants an act. A missing or unreadable record reads as none, and
// refuses what needs it. Both commitStart callers (engine and bin) write it via StartPorts.hostRecord.
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Attribution } from "./delegation"
import type { RunState } from "./state"
import { remoteUrl, showPrefix } from "../util/git"

export type AttributionRecord = {
  /** The commit the run launched from; only its ancestors predate the run. */
  startCommit: string
  /** Commits the host saw created during a turn, and whose (audit only). Pruned by ancestry, never by count. */
  attribution: Record<string, Attribution>
  /** Sessions with a turn in flight when last written; a turn overlapping any of them credits nothing. */
  openTurns: string[]
  /** The origin URL when the run started; the GitHub proof reads only this repository. */
  remote?: string
  /** The execution root's path inside its repository (git rev-parse --show-prefix), pinned at start: protect globs are relative to it. */
  prefix?: string
}

/** The OpenCode data directory (XDG_DATA_HOME/opencode, as OpenCode resolves it). */
export const opencodeDataDir = (env: Record<string, string | undefined> = process.env) => join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode")

export class AttributionStore {
  readonly dir: string
  /** Every project's records and mirrors: the write guard covers it all. */
  readonly home: string
  /** T264: the pre-T264 key (the root as spelled), read when the canonical one has no record. */
  private readonly legacy?: string
  constructor(projectRoot: string, dataDir = opencodeDataDir()) {
    // Pinned once, canonical: the write guard compares real paths against it.
    const home = join(dataDir, "open-goal")
    try { mkdirSync(home, { recursive: true }) } catch {}
    let real = home
    try { real = realpathSync.native(home) } catch {}
    this.home = real
    // Keyed by the root's real path, so the bin (real cwd) and the host (OpenCode's spelling) find one record.
    const key = (root: string) => join(this.home, "delegation", createHash("sha256").update(root).digest("hex").slice(0, 16))
    let canonical = projectRoot
    try { canonical = realpathSync.native(projectRoot) } catch {}
    this.dir = key(canonical)
    if (canonical !== projectRoot) this.legacy = key(projectRoot)
  }
  private runFile(runId: string, dir = this.dir) { return join(dir, "runs", `${runId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`) }

  /** The run's record; undefined when missing, unreadable or malformed (fail closed). */
  read(runId: string): AttributionRecord | undefined {
    return this.readFrom(runId, this.dir) ?? (this.legacy ? this.readFrom(runId, this.legacy) : undefined)
  }

  private readFrom(runId: string, dir: string): AttributionRecord | undefined {
    try {
      const raw = JSON.parse(readFileSync(this.runFile(runId, dir), "utf8"))
      if (typeof raw?.startCommit !== "string" || !raw.startCommit || typeof raw.attribution !== "object" || !Array.isArray(raw.openTurns)) return undefined
      return { startCommit: raw.startCommit, attribution: raw.attribution, openTurns: raw.openTurns.filter((s: unknown) => typeof s === "string"), ...(typeof raw.remote === "string" && raw.remote ? { remote: raw.remote } : {}), ...(typeof raw.prefix === "string" ? { prefix: raw.prefix } : {}) }
    } catch {
      return undefined
    }
  }

  /** Atomic write; false when the store cannot be written. */
  write(runId: string, record: AttributionRecord): boolean {
    try {
      mkdirSync(join(this.dir, "runs"), { recursive: true })
      const file = this.runFile(runId)
      writeFileSync(`${file}.tmp`, JSON.stringify(record))
      renameSync(`${file}.tmp`, file)
      return true
    } catch {
      return false
    }
  }

  /** The host-owned bare mirror the default branch is fetched into. */
  get mirror() { return join(this.dir, "mirror.git") }

}

/** The record a start writes (start commit, origin, package prefix) for both commitStart callers; none without a start commit, false when nothing was written. */
export function writeStartRecord(store: AttributionStore, state: RunState, exec: string): boolean {
  if (!state.base.commit) return false
  try {
    const remote = remoteUrl(exec), prefix = showPrefix(exec)
    return store.write(state.runId, { startCommit: state.base.commit, attribution: {}, openTurns: [], ...(remote ? { remote } : {}), ...(prefix !== undefined ? { prefix } : {}) })
  } catch {
    return false
  }
}
