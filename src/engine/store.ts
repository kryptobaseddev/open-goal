// A goal is a folder: <goals>/<slug>/ holds the owner's contract (goal.yaml)
// and the plugin's run.json, ledger.jsonl and evidence/. Where <goals> lives is
// a project setting resolved once in store-root.ts; today, with nothing
// configured, it is still `.opencode/goals`, so existing projects are untouched.
import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import type { ParseOptions, ParseResult } from "../contract/parse"
import { checkLockSettled, contractProvider, parseContract } from "../contract/provider"
import type { RunState, RunWriter } from "./state"
import { holdFile, type Lineage, withLineage } from "./lineage-store"
import type { AmendmentRequest } from "./amendments"
import { resolveStoreRoots, type StoreRoots } from "./store-root"
import { writeAtomic } from "../util/atomic"
import { type ProbeSlot, type ProbeWait, parseProbe, type SavedProbe, serializeProbe, type TreeCache } from "../util/git"
import { ADR_DECISIONS_PATH } from "../contract/adr-guard"

/** T342: the tick's stat probe, the one that last missed, and the probe's state (a rebuild's wait, or unsupported for a run), beside run.json. */
const PROBE_FILES = ["probe.json", "probe.stale.json", "probe.state.json", "probe.trees.json"] as const

function readStateFile(path: string): (Partial<ProbeWait> & { unsupported?: string; run?: string }) | undefined {
  try {
    const state = JSON.parse(readFileSync(path, "utf8")) as unknown
    return state && typeof state === "object" ? state : undefined
  } catch {
    return undefined
  }
}

function readProbeFile(path: string): SavedProbe | undefined {
  try {
    return parseProbe(readFileSync(path, "utf8"))
  } catch {
    return undefined
  }
}

/** T346: the linked worktrees' last reads and the instant the run last made progress by its fingerprint. */
export type KeptTrees = { trees: TreeCache; since: number }

export type LedgerEvent = { t: number; type: string; [key: string]: unknown }

/** T172: one generation of a run row, as a refusal receipt names it. */
export type RunGeneration = {
  revision: number
  runId: string
  lock: string
  status: string
  updatedAt: number
  writtenAt?: number
  writtenBy?: RunWriter
}

/** A ledger event before its timestamp is stamped. */
export type LedgerInput = { type: string; t?: number; [key: string]: unknown }

/** Append a run.json transition's ledger events only AFTER the write landed, so "the ledger shows X" implies "run.json reflects X"; a refused
 *  write's only line is its stale-write receipt, and a crash between the two leaves state without its event (readers tolerate that). */
export function announceAfterWrite(ledger: (event: LedgerInput) => void, written: boolean, events: LedgerInput[] = []) {
  if (written) for (const event of events) ledger(event)
}

export type RunWriteOutcome =
  | { written: true; revision: number }
  | {
      written: false
      /** True the first time this process refuses this (writer, disk) pair. */
      journalled: boolean
      /** `stale`: same run, disk generation ahead. `superseded`: another run owns the row. `archived`: this run was archived (T396). `busy`: another process was writing it all the while (T437); try again. */
      reason: "stale" | "superseded" | "archived" | "busy"
      mine: RunGeneration
      disk: RunGeneration
    }

export const runGeneration = (state: Pick<RunState, "revision" | "runId" | "lock" | "status" | "updatedAt" | "writtenAt" | "writtenBy">): RunGeneration => ({
  revision: state.revision ?? 0,
  runId: state.runId,
  lock: state.lock,
  status: state.status,
  updatedAt: state.updatedAt,
  ...(state.writtenAt !== undefined ? { writtenAt: state.writtenAt } : {}),
  ...(state.writtenBy ? { writtenBy: state.writtenBy } : {}),
})

/** The highest revision mentioned by a file we cannot parse. Used ONLY to keep
 * the counter monotonic across a corruption repair — never to refuse a write. */
function revisionsInText(text: string): number {
  let max = 0
  for (const match of text.matchAll(/"revision"\s*:\s*(\d+)/g)) max = Math.max(max, Number(match[1]))
  return Number.isFinite(max) ? max : 0
}

function parseRunText(text: string): RunState | undefined {
  try {
    const value = JSON.parse(text)
    return value?.version === 1 ? (value as RunState) : undefined
  } catch {
    return undefined
  }
}

/** T339: the last parse of each goal.yaml in this process, reused only for the very same text, ADR decisions file, provider and options;
 *  a hit hands out a copy and replays the parse's YAML warnings, so a caller sees exactly what a fresh parse gives. */
const contractParses = new Map<string, { text: string; adr: string | undefined; result: ParseResult; warnings: string[] }>()

/** The duplicated keys last found in each run.json text in this process, reused only for the very same text. */
/** T389: per path, the last run.json bytes and their duplicate keys, with the stat line they were read under (set only once the
 *  file's ctime is older than RUN_SETTLED_NS, so a same-size rewrite inside one timestamp tick can never match). */
const runScans = new Map<string, { text: string; duplicates: string[]; line?: string }>()
const RUN_SETTLED_NS = 2_000_000_000n
/** T389: the stat the run-read memo keys on; tests swap it to model a filesystem (FAT reports ctime as mtime). */
export const runStat: { stat: (path: string) => import("node:fs").BigIntStats } = { stat: (path) => statSync(path, { bigint: true }) }

/** A file's text, or undefined when it cannot be read. */
function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}

/** T455: an mbx wait's receipt token is kept in the goal's folder under this prefix (goal-wait.ts keepReceiptToken). */
export const RECEIPT_TOKEN_PREFIX = ".receipt-"
/** T455: remove every kept receipt token but the one of the wait the run still waits on, so none outlives its wait. Never throws. */
export function dropReceiptTokens(dir: string, state?: Pick<RunState, "status" | "wait">): void {
  try {
    const keep = state?.status === "waiting" && state.wait && typeof (state.wait as { waitId?: unknown }).waitId === "string" ? `${RECEIPT_TOKEN_PREFIX}${(state.wait as { waitId: string }).waitId}.token` : undefined
    for (const name of readdirSync(dir)) if (name.startsWith(RECEIPT_TOKEN_PREFIX) && name !== keep) rmSync(join(dir, name), { force: true })
  } catch {
    // a folder that cannot be read keeps what it has; the next write tries again
  }
}

export class Store {
  readonly goalsDir: string
  readonly archiveDir: string
  readonly roots: StoreRoots
  /** T172: this process's identity as a run writer. */
  private readonly writerStartedAt = Date.now() - Math.round(process.uptime() * 1000)
  /** One durable receipt per (writer, disk) generation pair per process, so a refused burst cannot flood the ledger. */
  private readonly refused = new Set<string>()
  /** T339: the bytes this Store last wrote to each run.json and the state they hold, for writeRun's skipUnchanged. */
  private readonly lastRunWrite = new Map<string, { bytes: string; state: string }>()
  private readonly logLine: (line: string) => void
  /** T307: how readContract parses: the ADR projection root and where YAML warnings go; absent means the working directory and process.emitWarning, as always. */
  private readonly contractOptions: Pick<ParseOptions, "projectRoot" | "onWarning">
  /** T429: called after a run or its ledger was written, with the goal's slug; it must not throw or wait. */
  onChange?: (slug: string) => void

  constructor(readonly root: string, roots: StoreRoots = resolveStoreRoots(root), options: { log?: (line: string) => void; contract?: Pick<ParseOptions, "projectRoot" | "onWarning"> } = {}) {
    this.roots = roots
    this.goalsDir = roots.goals
    this.archiveDir = roots.archive
    this.logLine = options.log ?? ((line) => process.stderr.write(`${line}\n`))
    this.contractOptions = options.contract ?? {}
  }

  dir(slug: string) {
    return join(this.goalsDir, slug)
  }

  /** The folder an existing goal lives in (active or legacy store), so resuming a legacy run never copies it; a new slug resolves to the active store. */
  locate(slug: string, options: { archived?: boolean } = {}): string {
    const base = options.archived ? this.archiveDir : this.goalsDir
    const legacyBase = options.archived ? this.roots.legacy.archive : this.roots.legacy.goals
    const active = join(base, slug)
    if (base === legacyBase) return active
    if (existsSync(join(active, "goal.yaml")) || existsSync(join(active, "run.json"))) return active
    const legacy = join(legacyBase, slug)
    if (existsSync(join(legacy, "goal.yaml")) || existsSync(join(legacy, "run.json"))) return legacy
    return active
  }

  /** T451: the project-relative goals folder a goal really stands in, for every text that names it: the project's store, or the legacy one for a goal that is still there. */
  relOf(slug: string, options: { archived?: boolean } = {}): string {
    const { legacy } = this.roots
    const roots = this.locate(slug, options) === join(options.archived ? legacy.archive : legacy.goals, slug) ? legacy : this.roots
    return options.archived ? roots.archiveRel : roots.goalsRel
  }

  contractPath(slug: string) {
    return join(this.locate(slug), "goal.yaml")
  }

  /** Folder names under one goals directory (a folder needs a goal.yaml). */
  private folderSlugs(dir: string): string[] {
    if (!existsSync(dir)) return []
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(join(dir, d.name, "goal.yaml")))
      .map((d) => d.name)
  }

  slugs(): string[] {
    return [...new Set([...this.folderSlugs(this.goalsDir), ...this.folderSlugs(this.roots.legacy.goals)])].sort()
  }

  /** T032: the archive tier sits beside goals/ — demoted, never deleted. */
  archivedSlugs(): string[] {
    return [...new Set([...this.folderSlugs(this.archiveDir), ...this.folderSlugs(this.roots.legacy.archive)])].sort()
  }

  archivedPath(slug: string) {
    return this.locate(slug, { archived: true })
  }

  /** Move a goal folder into the archive tier that sits beside its own store
   *  (ledger and evidence travel along). A legacy run archives beside the
   *  legacy store, so its history stays together. */
  archive(slug: string) {
    const from = this.locate(slug)
    const legacySource = from === join(this.roots.legacy.goals, slug) && this.roots.legacy.goals !== this.goalsDir
    const to = legacySource ? join(this.roots.legacy.archive, slug) : join(this.archiveDir, slug)
    mkdirSync(dirname(to), { recursive: true })
    // The stat probe is a cache of this checkout's run, never history: it does not travel into the archive.
    for (const name of PROBE_FILES) rmSync(join(from, name), { force: true })
    // T455: a receipt token does not travel into the archive either.
    dropReceiptTokens(from)
    renameSync(from, to)
  }

  /** T342: the tick's stat probe, in sidecars beside run.json, so nothing that reads the run parses it: probe.json, or else the probe that
   *  missed (probe.stale.json, whose hints the next measurements reuse); probe.state.json holds how long its rebuild waits, or that the
   *  repository is one the probe cannot stand in for, for the run `run`. Unreadable or malformed is none. */
  readProbe(slug: string, run?: string): Pick<ProbeSlot, "probe" | "stale" | "wait" | "unsupported"> {
    const dir = this.locate(slug)
    const state = readStateFile(join(dir, PROBE_FILES[2]))
    if (state?.unsupported && state.run === run) return { unsupported: state.unsupported }
    const probe = readProbeFile(join(dir, PROBE_FILES[0]))
    if (probe) return { probe }
    const wait = Number.isInteger(state?.until) && Number.isInteger(state?.backoff) ? { backoff: state!.backoff!, until: state!.until! } : undefined
    return { wait, stale: readProbeFile(join(dir, PROBE_FILES[1])) }
  }

  /** Keep what a measurement left in `slot`, given what it was handed (`before`): its probe over probe.json; or else the probe that missed
   *  moved to probe.stale.json, with its wait; or a repository newly found unsupported, recorded for `run` and its probes removed. Each file
   *  is written to a temporary file renamed over it, not fsynced: a probe lost to a crash only means git runs. Never throws. */
  keepProbe(slug: string, before: Pick<ProbeSlot, "probe" | "unsupported">, slot: ProbeSlot, run?: string): void {
    try {
      const dir = this.locate(slug)
      const [current, stale, state] = PROBE_FILES.map((name) => join(dir, name)) as [string, string, string]
      const put = (path: string, text: string) => {
        const tmp = `${path}.${process.pid}.tmp`
        writeFileSync(tmp, text, { mode: 0o600 })
        renameSync(tmp, path)
      }
      if (slot.unsupported) {
        if (before.unsupported) return
        put(state, JSON.stringify({ unsupported: slot.unsupported, run }))
        rmSync(current, { force: true })
        rmSync(stale, { force: true })
        return
      }
      if (slot.probe) {
        put(current, serializeProbe(slot.probe))
        rmSync(stale, { force: true })
        rmSync(state, { force: true })
        return
      }
      if (before.probe && slot.stale === before.probe) {
        renameSync(current, stale)
        if (slot.wait) put(state, JSON.stringify(slot.wait))
      }
    } catch {
      // A probe that cannot be kept only means the next tick runs git.
    }
  }

  /** T346: the tick's cache of each tree's last read (probe.trees.json) and when the run last counted a progress or stall turn (`since`,
   *  epoch ms, 0 before any), for the run `run`; empty when absent or another run's. A read or `since` dated after now (a clock set back)
   *  is dropped: that tree counts as never read, and `since` as now. */
  readTreeCache(slug: string, run?: string): KeptTrees {
    try {
      const saved = JSON.parse(readFileSync(join(this.locate(slug), PROBE_FILES[3]), "utf8")) as { run?: string; trees?: TreeCache; since?: number }
      if (saved?.run !== run || !saved.trees || typeof saved.trees !== "object") return { trees: {}, since: 0 }
      const now = Date.now()
      const trees: TreeCache = {}
      for (const [path, entry] of Object.entries(saved.trees))
        if (typeof entry?.hash === "string" && typeof entry.at === "number" && entry.at <= now) trees[path] = { hash: entry.hash, at: entry.at }
      return { trees, since: typeof saved.since === "number" ? Math.min(saved.since, now) : 0 }
    } catch {
      return { trees: {}, since: 0 }
    }
  }

  /** T346: keeps the cache, renamed over probe.trees.json and not fsynced (a lost cache only means more reads). Never throws. */
  keepTreeCache(slug: string, kept: KeptTrees, run?: string): void {
    try {
      const path = join(this.locate(slug), PROBE_FILES[3])
      const tmp = `${path}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify({ run, ...kept }), { mode: 0o600 })
      renameSync(tmp, path)
    } catch {
      // The next tick reads the worktrees again.
    }
  }

  readContract(slug: string, options: { archived?: boolean } = {}): (ParseResult & { text: string }) | undefined {
    const path = options.archived ? join(this.archivedPath(slug), "goal.yaml") : this.contractPath(slug)
    if (!existsSync(path)) return undefined
    const text = readFileSync(path, "utf8")
    const { onWarning, projectRoot } = this.contractOptions
    const key = JSON.stringify([path, slug, projectRoot ?? null, Boolean(onWarning), contractProvider()])
    const adr = readText(join(projectRoot ?? process.cwd(), ADR_DECISIONS_PATH))
    const cached = contractParses.get(key)
    if (cached && cached.text === text && cached.adr === adr) {
      for (const warning of cached.warnings) onWarning?.(warning)
      return { ...structuredClone(cached.result), text }
    }
    const warnings: string[] = []
    const result = parseContract(text, { slug, ...this.contractOptions, ...(onWarning ? { onWarning: (message: string) => { warnings.push(message); onWarning(message) } } : {}) })
    contractParses.set(key, { text, adr, result: structuredClone(result), warnings })
    return { ...result, text }
  }

  /** The raw bytes plus any duplicated object keys, since JSON.parse silently keeps the last duplicate of a hand merge. */
  readRunRaw(slug: string, options: { archived?: boolean; fresh?: boolean } = {}): { text: string; duplicates: string[] } | undefined {
    const path = join(options.archived ? this.archivedPath(slug) : this.locate(slug), "run.json")
    // T389: a settled run.json whose stat line (device, inode, size, mtime and ctime in ns) reads as it did when its bytes were
    // last read is not read again; any write moves ctime, so the next read sees it.
    let line: string | undefined
    let settledAt = false
    try {
      const st = runStat.stat(path)
      if (st.isFile()) {
        line = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
        // A filesystem whose ctime only mirrors mtime (FAT, exFAT) cannot show a write that put mtime back, so such a file is
        // never kept; on APFS, ext4 and the like, the atomic rename every run write ends with moves ctime past mtime.
        settledAt = !options.fresh && st.ctimeNs !== st.mtimeNs && BigInt(Date.now()) * 1_000_000n - st.ctimeNs > RUN_SETTLED_NS
      }
    } catch {
      return undefined
    }
    const scanned = runScans.get(path)
    if (!options.fresh && line !== undefined && scanned?.line === line) return { text: scanned.text, duplicates: [...scanned.duplicates] }
    const text = readFileSync(path, "utf8")
    const kept = settledAt ? line : undefined
    if (scanned?.text === text) {
      scanned.line = kept
      return { text, duplicates: [...scanned.duplicates] }
    }
    const duplicates = duplicateJsonKeys(text)
    runScans.set(path, { text, duplicates: [...duplicates], line: kept })
    return { text, duplicates }
  }

  /** Lineage a disk record carries: what the engine witnessed for its run, never the record's own lines (an unguarded worker may write them); unset: as written. */
  lineageOf?: (run: RunState) => Lineage | undefined

  readRun(slug: string, options: { archived?: boolean; fresh?: boolean } = {}): RunState | undefined {
    const raw = this.readRunRaw(slug, options)
    if (!raw || raw.duplicates.length) return undefined
    const run = parseRunText(raw.text)
    return run && this.lineageOf ? withLineage(run, this.lineageOf(run)) : run
  }

  /** Keep the exact bytes a corrupt run.json had, beside the run. */
  keepCorruptRun(slug: string, text: string, at = Date.now()): string {
    const dir = this.locate(slug)
    mkdirSync(dir, { recursive: true })
    const path = join(dir, `run.json.corrupt-${at}.json`)
    writeFileSync(path, text, { mode: 0o600 })
    return path
  }

  /**
   * Write the run row, but never over a newer VALID generation: refused when the valid disk row belongs to another run or carries a higher
   * revision (a dying engine's late write once undid an owner's repair). A malformed disk file is not newer, so a repair still writes.
   * A refusal leaves disk untouched and journals one `stale-write` receipt. `replace` is the start path's explicit new-run takeover.
   */
  writeRun(state: RunState, options: { replace?: boolean; skipUnchanged?: boolean } = {}): RunWriteOutcome {
    const slug = state.slug
    // T339: a write of the very state this Store last wrote, over its own bytes still on disk, would only bump the revision and
    // writtenAt; it is skipped. The disk bytes are read and compared whole, so any other writer's change (newer or not) writes as before.
    if (options.skipUnchanged && !options.replace) {
      const path = join(this.locate(slug), "run.json")
      const last = this.lastRunWrite.get(path)
      if (last && last.state === JSON.stringify(state) && readText(path) === last.bytes) return { written: true, revision: state.revision ?? 0 }
    }
    // The stale-write guard always reads the bytes on disk, never the memo (a network filesystem's attribute cache can hide another host's write).
    const raw = this.readRunRaw(slug, { fresh: true })
    const disk = raw && !raw.duplicates.length ? parseRunText(raw.text) : undefined
    const mine = runGeneration(state)
    // T396: an archived run is never written back into the live store (an engine still holding it in memory would
    // resurrect the folder). Checked only when no live run.json exists, so the hot path pays nothing.
    if (!raw && !options.replace) {
      const archived = this.archivedRunOf(state)
      if (archived) return this.refuseArchived(state, mine, archived)
    }
    if (disk && !options.replace) {
      if (disk.runId !== state.runId) return this.refuseStale(state, mine, runGeneration(disk), "superseded")
      if ((disk.revision ?? 0) > (state.revision ?? 0)) return this.refuseStale(state, mine, runGeneration(disk), "stale")
    }
    // Preserve monotonicity across a corruption repair: the unreadable bytes may
    // still name a generation, and the repair must not roll the counter back
    // (which would let a demonstrably old writer look current again).
    const corrupt = raw && !disk ? revisionsInText(raw.text) : 0
    const next = Math.max(state.revision ?? 0, disk?.revision ?? 0, corrupt) + 1
    const now = Date.now()
    const writtenBy: RunWriter = { pid: process.pid, startedAt: this.writerStartedAt, sessionID: state.sessionID }
    const dir = this.locate(slug)
    // T410: remember whether this write created the live folder so an archive landing before the rename can be
    // cleaned up without leaving an empty resurrected directory behind.
    const createdDir = !existsSync(dir)
    mkdirSync(dir, { recursive: true })
    const path = join(dir, "run.json")
    const tmp = `${path}.${process.pid}.${now}.tmp`
    const bytes = `${JSON.stringify({ ...state, revision: next, writtenAt: now, writtenBy }, null, 2)}\n`
    const fd = openSync(tmp, "w", 0o600)
    try {
      writeSync(fd, bytes)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    // One more read just before the rename: a valid newer generation that landed between the check above and this write still wins. T437: the read
    // and the rename are one step for every process, held by a lock file, or two writers could both pass the read and both believe they won.
    // `state` is left exactly as it was until the rename succeeds.
    const held = holdFile(join(dirname(dir), `.${slug}.run.lock`))
    try {
      const again = this.readRun(slug, { fresh: true })
      if (held === "busy") {
        try { unlinkSync(tmp) } catch { /* already gone */ }
        this.logLine(`open-goal: did not write run.json of "${slug}": another process holds its write lock; nothing was changed`)
        return { written: false, journalled: false, reason: "busy", mine, disk: runGeneration(again ?? state) }
      }
      if (again && !options.replace && (again.runId !== state.runId || (again.revision ?? 0) > (state.revision ?? 0))) {
        try { unlinkSync(tmp) } catch { /* already gone */ }
        return this.refuseStale(state, mine, runGeneration(again), again.runId !== state.runId ? "superseded" : "stale")
      }
      // T410: an archive can land between the disk read and mkdirSync (or before this rename). Re-check the archive
      // after mkdir and the temp write, before the rename; refuse, journal archived, drop the temp file and remove the
      // folder this write created, so an archived goal is never resurrected as a stray live folder.
      if (!options.replace && !again) {
        const archived = this.archivedRunOf(state)
        if (archived) {
          try { unlinkSync(tmp) } catch { /* already gone */ }
          // If the archive moved this folder with the temp file inside, remove that temp beside the archived run too.
          try { unlinkSync(join(this.archivedPath(slug), basename(tmp))) } catch { /* not there */ }
          if (createdDir) {
            try { rmdirSync(dir) } catch { /* not empty or already gone */ }
          }
          return this.refuseArchived(state, mine, archived)
        }
      }
      renameSync(tmp, path)
    } finally {
      if (held !== "busy") held?.release()
    }
    state.revision = next
    state.writtenAt = now
    state.writtenBy = writtenBy
    this.lastRunWrite.set(path, { bytes, state: JSON.stringify(state) })
    // T455: only a write after a wait that kept a receipt token looks for tokens to drop; every other write stays a plain write.
    if ((disk?.wait as { receiptTokenKept?: boolean } | undefined)?.receiptTokenKept) dropReceiptTokens(dirname(path), state)
    this.onChange?.(slug)
    return { written: true, revision: next }
  }

  /** T410/T396: the archived generation matching this run, if the run was moved into the archive. */
  private archivedRunOf(state: RunState): RunState | undefined {
    const archivedRaw = this.readRunRaw(state.slug, { archived: true, fresh: true })
    const archived = archivedRaw && !archivedRaw.duplicates.length ? parseRunText(archivedRaw.text) : undefined
    return archived?.runId === state.runId ? archived : undefined
  }

  /** T396/T410: refuse a write of an archived run and journal the archived stale-write receipt beside the archive. */
  private refuseArchived(state: RunState, mine: RunGeneration, archived: RunState): RunWriteOutcome {
    this.logLine(`open-goal: refused a run.json write for "${state.slug}" (run ${state.runId}): the run was archived; the archive was left untouched.`)
    const key = `archived|${state.slug}|${state.runId}|${mine.revision}`
    const journalled = !this.refused.has(key)
    if (journalled) {
      this.refused.add(key)
      this.ledger(state.slug, { type: "stale-write", slug: state.slug, runId: state.runId, reason: "archived", pid: process.pid, writerStartedAt: this.writerStartedAt, sessionID: state.sessionID, mine, action: "archive-left-untouched" }, { archived: true })
    }
    return { written: false, journalled, reason: "archived", mine, disk: runGeneration(archived) }
  }

  /** Journal (once per pair per process), log and name both generations. */
  private refuseStale(state: RunState, mine: RunGeneration, disk: RunGeneration, reason: "stale" | "superseded"): RunWriteOutcome {
    const key = `${state.slug}|${mine.runId}|${mine.revision}|${disk.runId}|${disk.revision}|${disk.writtenAt ?? 0}|${disk.writtenBy?.pid ?? "-"}`
    const journalled = !this.refused.has(key)
    if (journalled) {
      this.refused.add(key)
      this.ledger(state.slug, {
        type: "stale-write", slug: state.slug, runId: state.runId, reason,
        pid: process.pid, writerStartedAt: this.writerStartedAt, sessionID: state.sessionID,
        mine, disk, action: "disk-left-untouched",
      })
      this.logLine(`open-goal: refused a ${reason} run.json write for "${state.slug}" (pid ${process.pid}, session ${state.sessionID}): this writer holds generation ${mine.revision} (lock ${mine.lock.slice(0, 12)}), disk is generation ${disk.revision} (lock ${disk.lock.slice(0, 12)}, writer pid ${disk.writtenBy?.pid ?? "unknown"}). The disk bytes were left untouched.`)
    }
    return { written: false, journalled, reason, mine, disk }
  }

  writeContractSnapshot(slug: string, runId: string, lock: string, text: string) {
    const dir = join(this.locate(slug), "evidence", runId)
    mkdirSync(dir, { recursive: true })
    const path = join(dir, `contract-${lock}.yaml`)
    if (existsSync(path)) return
    writeAtomic(path, text)
  }

  /** Redo an accepted generation from a durable host write-ahead receipt.
   * Recovery runs before hooks admit work: consumers cannot see half of a
   * generation. Neither a new run nor an unexpected third lock is overwritten. */
  commitAmendment(request: AmendmentRequest, hooks: { beforeAdopt?: () => void; adoptFailed?: (error: unknown) => void } = {}): RunState {
    if (!request.commit || request.status !== "executing") throw new Error("Amendment has no host-recorded acceptance")
    const read = this.readContract(request.slug), state = this.readRun(request.slug)
    const next = parseContract(request.nextText, { slug: request.slug })
    // T279: every lock here is checked by either contract provider (checkLockSettled), so a run locked under the other one commits.
    const holds = (text: string, lock: string) => checkLockSettled(text, lock).ok
    if (!next.contract || !holds(request.nextText, request.nextLock)) throw new Error("Approved amendment payload is invalid")
    if (!state || state.runId !== request.runId || state.sessionID !== request.targetSessionID) throw new Error("Amendment target identity changed")
    if (state.lock !== request.lock && state.lock !== request.nextLock) throw new Error("Amendment run lock conflicts with a different generation")
    if (!read || !holds(read.text, request.lock) && !holds(read.text, request.nextLock)) throw new Error("Amendment disk contract changed outside the reviewed generation")
    if (request.commit.state.lock !== request.nextLock || request.commit.state.runId !== state.runId) throw new Error("Invalid host write-ahead state")
    const result = state.lock === request.nextLock ? state : request.commit.state
    // Carry the commit's just-read generation, so a legitimate amendment commit is forward progress even when its snapshot predates it.
    result.revision = Math.max(result.revision ?? 0, state.revision ?? 0)
    // Everything fallible that writes nothing is prepared before beforeAdopt.
    const lockedText = holds(read.text, request.lock) ? read.text : this.lockedText(request.slug, request.runId, request.lock)
    const writesContract = !holds(read.text, request.nextLock)
    // Persist what the new generation supersedes before any reader can see it adopted; a write that then fails or is refused hands it back.
    try {
      hooks.beforeAdopt?.()
      this.writeContractSnapshot(request.slug, request.runId, request.lock, lockedText)
      this.writeContractSnapshot(request.slug, request.runId, request.nextLock, request.nextText)
      if (writesContract) writeAtomic(this.contractPath(request.slug), request.nextText)
      if (state.lock !== request.nextLock) {
        const write = this.writeRun(result)
        if (!write.written) throw new Error(`The run row on disk is a newer generation (${write.disk.revision}) than this accepted amendment (${write.mine.revision}); the accepted generation was not written over it`)
      }
    } catch (error) {
      hooks.adoptFailed?.(error)
      throw error
    }
    const generation = result.amendments.filter((a) => a.status === "accepted").length
    this.evidence(request.slug, request.runId, `amendment-${generation}-${request.id}`, {
      decisionId: request.id, generation, oldLock: request.lock, newLock: request.nextLock,
      by: request.appliedBy ?? "owner", ...(request.policyClasses ? { policyClasses: request.policyClasses } : {}), at: request.commit.acceptedAt, rationale: request.rationale,
      // T465: the session the change was asked in.
      ...(request.sessionID ? { actorSessionID: request.sessionID } : {}),
      ...request.diff, contract: request.nextText,
    })
    if (!this.recent(request.slug, 1000).some((e) => e.type === "amended" && e.decisionId === request.id))
      this.ledger(request.slug, { type: "amended", decisionId: request.id, generation, oldLock: request.lock, newLock: request.nextLock, summary: request.diff.summary, contractProvider: contractProvider(), by: request.appliedBy ?? "owner", ...(request.policyClasses ? { policyClasses: request.policyClasses } : {}), ...(request.recovery ? { recovery: true } : {}), ...(request.sessionID ? { actorSessionID: request.sessionID } : {}) })
    return result
  }

  /** Owner-chosen divergence restore: keep the divergent disk bytes as
   * evidence, then write the locked generation's exact bytes back. */
  restoreLocked(slug: string, runId: string, lock: string, discarded: { text: string; lock: string }): string {
    const locked = this.lockedText(slug, runId, lock)
    const dir = join(this.locate(slug), "evidence", runId)
    mkdirSync(dir, { recursive: true })
    const kept = join(dir, `divergent-${discarded.lock}-${Date.now()}.yaml`)
    writeAtomic(kept, discarded.text)
    const current = this.readContract(slug)
    if (!current || !checkLockSettled(current.text, discarded.lock).ok) throw new Error("Disk contract changed again during restore; nothing written")
    writeAtomic(this.contractPath(slug), locked)
    return kept
  }

  /** The exact bytes of a run's locked contract generation; throws when its snapshot is missing or does not hash to `lock`. */
  lockedText(slug: string, runId: string, lock: string): string {
    const keyed = join(this.locate(slug), "evidence", runId, `contract-${lock}.yaml`)
    const first = join(this.locate(slug), "evidence", runId, "contract.yaml")
    const text = readFileSync(existsSync(keyed) ? keyed : first, "utf8")
    if (!checkLockSettled(text, lock).ok) throw new Error("Prior locked amendment snapshot is unavailable")
    return text
  }

  /** The last n ledger events, oldest first; a torn final line or a non-object JSON line is skipped. */
  recent(slug: string, n: number): LedgerEvent[] {
    const path = join(this.locate(slug), "ledger.jsonl")
    if (!existsSync(path)) return []
    const lines = readFileSync(path, "utf8").trimEnd().split("\n")
    const out: LedgerEvent[] = []
    for (const line of lines.slice(-n)) {
      try {
        const event: unknown = JSON.parse(line)
        if (event && typeof event === "object" && !Array.isArray(event)) out.push(event as LedgerEvent)
      } catch {
        // a half-written trailing line is skipped, never fatal
      }
    }
    return out
  }

  /** The whole ledger, oldest first. T214: a proof is read from the run's own start event, however long the ledger is. */
  all(slug: string): LedgerEvent[] {
    return this.recent(slug, Number.MAX_SAFE_INTEGER)
  }

  /** T396: the archive folder of a goal that has no live folder left, so a held engine's late ledger line or evidence goes
   *  beside the archived run instead of recreating a stray live folder; undefined while the goal is live. */
  private archivedOnly(slug: string): string | undefined {
    const live = this.locate(slug)
    if (existsSync(join(live, "run.json")) || existsSync(join(live, "goal.yaml"))) return undefined
    const archived = this.archivedPath(slug)
    return existsSync(join(archived, "run.json")) ? archived : undefined
  }

  ledger(slug: string, event: LedgerInput, options: { archived?: boolean } = {}) {
    const dir = options.archived ? this.archivedPath(slug) : (this.archivedOnly(slug) ?? this.locate(slug))
    mkdirSync(dir, { recursive: true })
    const path = join(dir, "ledger.jsonl")
    // T370 round 2: a crash can leave a half-written final line. Start a new line before appending, so the next
    // event is its own line instead of being swallowed by the torn one (readers already skip a torn line).
    let prefix = ""
    try {
      const size = statSync(path).size
      if (size > 0) {
        const fd = openSync(path, "r")
        try {
          const last = Buffer.alloc(1)
          readSync(fd, last, 0, 1, size - 1)
          if (last[0] !== 0x0a) prefix = "\n"
        } finally {
          closeSync(fd)
        }
      }
    } catch {
      // absent or unreadable file: append as before
    }
    appendFileSync(path, `${prefix}${JSON.stringify({ t: Date.now(), ...event })}\n`, { mode: 0o600 })
    this.onChange?.(slug)
  }

  readLedger(slug: string, limit = 50): LedgerEvent[] {
    const path = join(this.locate(slug), "ledger.jsonl")
    if (!existsSync(path)) return []
    return readFileSync(path, "utf8")
      .split("\n")
      .filter(Boolean)
      .slice(-limit)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as LedgerEvent]
        } catch {
          return []
        }
      })
  }

  /** T401: claim `name` for a run exactly once across processes: an O_EXCL marker in its evidence folder. False when it exists. */
  claimOnce(slug: string, runId: string, name: string): boolean {
    const dir = join(this.locate(slug), "evidence", runId)
    mkdirSync(dir, { recursive: true })
    try {
      closeSync(openSync(join(dir, name), "wx", 0o600))
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST") return false
      throw error
    }
  }

  evidence(slug: string, runId: string, name: string, data: unknown): string {
    const dir = join(this.archivedOnly(slug) ?? this.locate(slug), "evidence", runId)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${name}.json`)
    const fd = openSync(file, "w", 0o600)
    try {
      writeSync(fd, `${JSON.stringify(data, null, 2)}\n`)
    } finally {
      closeSync(fd)
    }
    return file
  }
}

/** T324: what /\s/ matches, without the regex for the ASCII characters a run.json is made of. */
const isSpace = (code: number, ch: string) => code === 32 || (code >= 9 && code <= 13) || (code > 127 && /\s/.test(ch))

/** Duplicated keys inside any JSON object, as dotted paths. A tiny scanner,
 * because JSON itself cannot report them. */
export function duplicateJsonKeys(text: string): string[] {
  const duplicates: string[] = []
  const stack: Array<{ keys: Set<string>; path: string }> = []
  let i = 0, pending = ""
  while (i < text.length) {
    const ch = text[i]!
    if (ch === '"') {
      // T324: copy each run of plain characters in one slice; an escape still keeps only the character after the backslash.
      let j = i + 1, raw = "", from = j
      while (j < text.length) {
        const c = text.charCodeAt(j)
        if (c === 92) { raw += text.slice(from, j) + (text[j + 1] ?? ""); j += 2; from = j; continue }
        if (c === 34) break
        j++
      }
      raw += text.slice(from, Math.min(j, text.length))
      i = j + 1
      // A string is a key when the next non-space character is ':'.
      let k = i
      while (k < text.length && isSpace(text.charCodeAt(k), text[k]!)) k++
      if (text[k] === ":" && stack.length) {
        const level = stack[stack.length - 1]!
        const path = level.path ? `${level.path}.${raw}` : raw
        if (level.keys.has(raw)) duplicates.push(path)
        level.keys.add(raw)
        pending = path
      }
      continue
    }
    if (ch === "{") { stack.push({ keys: new Set(), path: pending }); pending = ""; i++; continue }
    if (ch === "}") { stack.pop(); pending = ""; i++; continue }
    if (ch === "," || ch === ":" || ch === "[" || ch === "]") { if (ch === ",") pending = ""; i++; continue }
    i++
  }
  return [...new Set(duplicates)]
}
