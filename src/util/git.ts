// Worktree fingerprints: progress is measured by authoritative state change,
// not by how much the model talked.
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { type BigIntStats, closeSync, constants, type Dirent, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { CANONICAL_ARCHIVE_REL, CANONICAL_GOALS_REL, LEGACY_ARCHIVE_REL, LEGACY_GOALS_REL, STORE_CONFIG_REL, goalStatePaths, resolveStoreRoots } from "../engine/store-root"

/** The legacy goal-state exclude, still used by `changedSince` so a protect/diff check keeps reporting edits made through the legacy path. */
const LEGACY_GOAL_STATE = ":(exclude).opencode/goals"

/** The resolved goal-state paths (active, archive, legacy) as project-relative POSIX paths; a config the resolver rejects falls back to the built-in roots. */
export function storeExcludePaths(cwd: string): string[] {
  // T381: with no .cleo/goal-store.json entry at all (lstat finds none, so existsSync would not either) resolveStoreRoots answers the
  // built-in roots whatever else is on disk; answering them here spares its realpath, once per linked worktree per measurement.
  try {
    if (!lstatSync(join(cwd, STORE_CONFIG_REL), { throwIfNoEntry: false })) return [...new Set([CANONICAL_GOALS_REL, CANONICAL_ARCHIVE_REL, LEGACY_GOALS_REL, LEGACY_ARCHIVE_REL])]
  } catch {
    // resolveStoreRoots decides.
  }
  try {
    return goalStatePaths(resolveStoreRoots(cwd))
  } catch {
    return [CANONICAL_GOALS_REL, CANONICAL_ARCHIVE_REL, LEGACY_GOALS_REL, LEGACY_ARCHIVE_REL]
  }
}

/** The same set as git pathspec exclusions, for a `--` pathspec list. */
const storePathspecs = (cwd: string) => storeExcludePaths(cwd).map((rel) => `:(exclude)${rel}`)

/** T307: the environment git runs in; absent means this process's own (spawn's default). */
export type GitEnv = Readonly<Record<string, string | undefined>>
const envOption = (env: GitEnv | undefined) => (env ? { env: env as NodeJS.ProcessEnv } : {})

function git(cwd: string, args: string[], env?: GitEnv): { ok: boolean; out: string; code: number | null } {
  // node:child_process so Node runs it too; quotePath=false keeps non-ASCII paths matchable; --no-replace-objects stops refs/replace standing in for a commit or tree.
  const result = spawnSync("git", ["--no-replace-objects", "-c", "core.quotePath=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024, ...envOption(env) })
  return { ok: result.status === 0, out: result.stdout ?? "", code: result.status }
}

/** Git output exceeded the 64 MiB cap: a fingerprint needing it is unknown (never progress), not a hash of a prefix that moves with the cut. */
export class GitOutputOverflow extends Error {
  /** How a turn record and a stall reason name it (T289): a repo that stays over the cap says why it stalls. */
  get gap(): string {
    return `the repository fingerprint (${this.message}, so no change in it can be measured)`
  }
}

/** Non-blocking git with the sync form's argv and encoding (byte-identical fingerprints), `input` on its stdin; output over the cap rejects with GitOutputOverflow. */
function gitAsync(cwd: string, args: string[], env?: GitEnv, input?: string): Promise<{ ok: boolean; out: string; code: number | null }> {
  const max = 64 * 1024 * 1024
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn("git", ["--no-replace-objects", "-c", "core.quotePath=false", ...args], { cwd, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], ...envOption(env) })
    } catch {
      return resolve({ ok: false, out: "", code: null })
    }
    if (input !== undefined) {
      child.stdin!.on("error", () => {})
      child.stdin!.end(input)
    }
    const chunks: Buffer[] = []
    let size = 0
    child.stdout!.on("data", (chunk: Buffer) => {
      if (size > max) return
      size += chunk.length
      if (size <= max) return void chunks.push(chunk)
      chunks.length = 0
      child.kill()
    })
    child.stderr!.resume()
    child.on("error", () => resolve({ ok: false, out: Buffer.concat(chunks).toString("utf8"), code: null }))
    // The subcommand names it: the first argument that is neither an option nor a -c value.
    const command = args.find((arg, i) => !arg.startsWith("-") && args[i - 1] !== "-c")
    child.on("close", (code) => (size > max ? reject(new GitOutputOverflow(`git ${command} printed more than 64 MiB in ${cwd}`)) : resolve({ ok: code === 0, out: Buffer.concat(chunks).toString("utf8"), code })))
  })
}

/** T268: `fn` over `items` with at most `limit` in flight; results keep input order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i]!)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker))
  return out
}

export const isRepo = (cwd: string, env?: GitEnv) => git(cwd, ["rev-parse", "--is-inside-work-tree"], env).out.trim() === "true"

/** The work-tree root for `cwd` (a linked worktree's own root), so a bound workspace must BE a work-tree root, not a subdirectory. */
export const topLevel = (cwd: string): string | undefined => {
  const r = git(cwd, ["rev-parse", "--show-toplevel"])
  return r.ok ? r.out.trim() : undefined
}

export const headCommit = (cwd: string): string | undefined => {
  const r = git(cwd, ["rev-parse", "HEAD"])
  return r.ok ? r.out.trim() : undefined
}

/** Resolve a revision to one full commit sha; a leading "-" is refused and `--end-of-options` keeps it from reading as an option. */
export const resolveCommit = (cwd: string, rev: string): string | undefined => {
  const trimmed = rev.trim()
  if (!trimmed || trimmed.startsWith("-") || !isRepo(cwd)) return undefined
  const r = git(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${trimmed}^{commit}`])
  return r.ok ? r.out.trim() || undefined : undefined
}

/** One worktree's tree state: the changed tracked paths with what each holds now, and the untracked files. With `track`, also its tracked
 *  paths and, for each, the HEAD line a derivation compares it with ("" when it may not derive it), and its ignored directories (either
 *  undefined when it cannot be probed). Every path is work-tree-root relative. */
type TreeDetail = { hash: string; changed: Map<string, string>; contents: string; untracked: string[]; tracked?: string[]; heads?: string[]; ignoredDirs?: string[]; gitlink?: boolean }

/** What a path holds now: its git mode and the blob id of its raw bytes ("gone" when absent or a directory), and whether the bytes hold a
 *  carriage return; undefined when it cannot be read or is neither a regular file nor a symlink (a fifo, socket or device is never
 *  opened: lstat first, then a non-blocking open checked to be a regular file). Git's pass and the derivation both use it. */
function contentOf(abs: string): { line: string; cr: boolean } | undefined {
  try {
    const s = lstatSync(abs)
    if (s.isDirectory()) return { line: "gone", cr: false }
    let bytes: Buffer
    if (s.isSymbolicLink()) bytes = readlinkSync(abs, { encoding: "buffer" })
    else if (!s.isFile()) return undefined
    else {
      const fd = openSync(abs, constants.O_RDONLY | constants.O_NONBLOCK)
      try {
        if (!fstatSync(fd).isFile()) return undefined
        bytes = readFileSync(fd)
      } finally {
        closeSync(fd)
      }
    }
    const id = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex")
    return { line: `${s.isSymbolicLink() ? "120000" : s.mode & 0o100 ? "100755" : "100644"} ${id}`, cr: bytes.includes(13) }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === "ENOENT" || code === "ENOTDIR" ? { line: "gone", cr: false } : undefined
  }
}

/** The hashed text of the changed paths: one sorted "path NUL line" line each. */
const changedText = (changed: Iterable<[string, string]>) => [...changed].map(([path, line]) => `${path}\0${line}\n`).sort().join("")

/** `ls-files --stage -v -z --full-name` as paths and the HEAD line of each (status's for a path it listed, else the index entry's, which
 *  then equals HEAD's); "" for a path a derivation may not judge: assume-unchanged, skip-worktree or unmerged, not in HEAD, not a SHA-1
 *  blob, or an attributes or ignore file. Undefined for a gitlink (a submodule's dirty state is not a stat of one path). */
function trackedPaths(out: string, listed: Map<string, string>): { paths: string[]; heads: string[] } | undefined {
  const paths: string[] = []
  const heads: string[] = []
  for (const entry of out.split("\0")) {
    if (!entry) continue
    const tab = entry.indexOf("\t")
    if (tab === -1 || entry.startsWith("160000 ", 2)) return undefined
    const path = entry.slice(tab + 1)
    // An unmerged path has one entry per stage, together: it is listed once, and never derived.
    if (paths[paths.length - 1] === path) {
      heads[heads.length - 1] = ""
      continue
    }
    paths.push(path)
    const head = listed.get(path) ?? `${entry.slice(2, 8)} ${entry.slice(9, tab - 2)}`
    const plain = entry[0] === "H" && entry[tab - 1] === "0" && head.length === 47 && !/(^|\/)\.git(attributes|ignore)$/.test(path)
    heads.push(plain ? head : "")
  }
  return { paths, heads }
}

// T381: the process memo (see "T381: what one process keeps" below).
/** A memo bounded by the total weight of its entries (an entry's weight: how many paths, names or index entries it holds), the
 *  oldest dropped first, so a repository with very many files keeps only part of itself and is otherwise measured as before. */
class Kept<K, V> {
  private readonly map = new Map<K, { value: V; weight: number }>()
  private total = 0
  constructor(private readonly max: number) {}
  get(key: K): V | undefined {
    return this.map.get(key)?.value
  }
  has(key: K): boolean {
    return this.map.has(key)
  }
  set(key: K, value: V, weight = 1): void {
    const old = this.map.get(key)
    if (old) {
      this.map.delete(key)
      this.total -= old.weight
    }
    if (weight > this.max) return
    this.map.set(key, { value, weight })
    this.total += weight
    for (const [oldest, entry] of this.map) {
      if (this.total <= this.max) break
      this.map.delete(oldest)
      this.total -= entry.weight
    }
  }
}
/** How much each memo keeps: about 10 MB at most for the index, HEAD-tree and directory memos each. */
const MEMO_WEIGHT = 65_536

// T379: a fast clean-tree check for linked worktrees. Reading every linked worktree with four git processes each is the whole cost of
// a probe-miss tick with many worktrees; a clean worktree has no changed tracked path and no untracked file (hash sha256("")), so
// proving that from the worktree list's HEAD, the worktree's index and its files avoids those processes. Any doubt (dirty, staged,
// untracked, ignored, submodule, symlink, unusual index) falls back to treeDetail's git measurement.
const CLEAN_TREE_HASH = createHash("sha256").update("").digest("hex").slice(0, 20)
type IndexEntry = {
  path: string
  mode: number
  sha: string
  ctimeSec: number
  ctimeNsec: number
  mtimeSec: number
  mtimeNsec: number
  dev: number
  ino: number
  uid: number
  gid: number
  size: number
}

/** Reads a v2/v3 git index's entries; undefined for v4, split/sparse/fsmonitor indices, extended flags or any layout doubt. */
function parseGitIndex(buf: Buffer): Map<string, IndexEntry> | undefined {
  if (buf.length < 32 || buf.toString("ascii", 0, 4) !== "DIRC") return undefined
  const version = buf.readUInt32BE(4)
  if (version !== 2 && version !== 3) return undefined
  const count = buf.readUInt32BE(8)
  let at = 12
  const entries = new Map<string, IndexEntry>()
  for (let n = 0; n < count; n++) {
    if (at + 62 > buf.length - 20) return undefined
    const flags = buf.readUInt16BE(at + 60)
    if (flags & 0x8000 || flags & 0x4000) return undefined // assume-valid or extended flags (intent-to-add, skip-worktree)
    if (((flags >> 12) & 3) !== 0) return undefined // unmerged stage
    const nameLen = flags & 0x0fff
    const start = at + 62
    let end: number
    if (nameLen < 0x0fff) {
      end = start + nameLen
      if (end >= buf.length || buf[end] !== 0) return undefined
    } else {
      end = buf.indexOf(0, start)
      if (end < 0) return undefined
    }
    const path = buf.toString("utf8", start, end)
    const entry: IndexEntry = {
      path,
      ctimeSec: buf.readUInt32BE(at),
      ctimeNsec: buf.readUInt32BE(at + 4),
      mtimeSec: buf.readUInt32BE(at + 8),
      mtimeNsec: buf.readUInt32BE(at + 12),
      dev: buf.readUInt32BE(at + 16),
      ino: buf.readUInt32BE(at + 20),
      mode: buf.readUInt32BE(at + 24),
      uid: buf.readUInt32BE(at + 28),
      gid: buf.readUInt32BE(at + 32),
      size: buf.readUInt32BE(at + 36),
      sha: buf.toString("hex", at + 40, at + 60),
    }
    if (entries.has(path)) return undefined
    entries.set(path, entry)
    const len = end - start
    at += (62 + len + 8) & ~7
    if (at > buf.length - 20) return undefined
  }
  while (at < buf.length - 20) {
    if (at + 8 > buf.length - 20) return undefined
    const sig = buf.toString("ascii", at, at + 4)
    const size = buf.readUInt32BE(at + 4)
    if (sig === "link" || sig === "sdir" || sig === "FSMN") return undefined
    at += 8 + size
    if (at > buf.length - 20) return undefined
  }
  if (at !== buf.length - 20) return undefined
  return entries
}

type HeadEntry = { path: string; mode: number; sha: string }

/** One HEAD commit's tracked file entries via ls-tree; undefined (fall back to git per tree) for non-blob entries, symlinks, or errors. */
async function headTreeEntries(cwd: string, sha: string, env: GitEnv | undefined): Promise<Map<string, HeadEntry> | undefined> {
  if (!/^[0-9a-f]{40,64}$/.test(sha)) return undefined
  const r = await gitAsync(cwd, ["ls-tree", "-r", "-z", "--full-tree", sha], env)
  if (!r.ok) return undefined
  const out = new Map<string, HeadEntry>()
  for (const rec of r.out.split("\0")) {
    if (!rec) continue
    const tab = rec.indexOf("\t")
    if (tab < 0) return undefined
    const [mode, type, blob] = rec.slice(0, tab).split(" ")
    if (!mode || !type || !blob || type !== "blob") return undefined
    if (mode !== "100644" && mode !== "100755" && mode !== "120000") return undefined
    const path = rec.slice(tab + 1)
    if (!path || out.has(path)) return undefined
    out.set(path, { path, mode: parseInt(mode, 8), sha: blob })
  }
  return out
}

/** T381: what ls-tree listed for a commit (immutable: a commit names its tree by id), and per commit and set of store excludes, its
 *  tracked entries in git's path order with their HEAD lines and directories; bounded in weight, as a commit's listing can be large. */
const headTreeMemo = new Kept<string, Map<string, HeadEntry>>(MEMO_WEIGHT)
type HeadShape = { paths: string[]; entries: HeadEntry[]; heads: string[]; dirs: Set<string>; tracked: Set<string> }
const headShapeMemo = new Kept<string, HeadShape | undefined>(MEMO_WEIGHT)
function headShape(sha: string, head: Map<string, HeadEntry>, excludes: readonly string[]): HeadShape | undefined {
  const id = `${sha}\0${excludes.join("\0")}`
  if (headShapeMemo.has(id) && headTreeMemo.get(sha) === head) return headShapeMemo.get(id)
  const excluded = (path: string) => excludes.some((root) => path === root || path.startsWith(`${root}/`))
  let shape: HeadShape | undefined
  if (excluded(".gitmodules") || !head.has(".gitmodules")) {
    const paths = [...head.keys()].filter((path) => !excluded(path)).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    const entries = paths.map((path) => head.get(path)!)
    const heads = entries.map((h) => (/\.git(?:attributes|ignore)$/.test(h.path) ? "" : `${h.mode.toString(8)} ${h.sha}`))
    const dirs = new Set<string>()
    for (const path of paths) for (let dir = dirname(path); dir !== "." && dir !== ""; dir = dirname(dir)) dirs.add(dir)
    shape = { paths, entries, heads, dirs, tracked: new Set(paths) }
  }
  headShapeMemo.set(id, shape, (shape?.paths.length ?? 0) + 1)
  return shape
}

/** T381: per linked worktree, its index's entries in HEAD's path order, kept by the index's stat line (git rewrites an index by
 *  renaming a new file over it, and any write moves its ctime), the commit and the excludes: whether the index matches HEAD entry for
 *  entry is then known without reading the index again. The work tree's files are still lstat'd every call. */
const indexMemo = new Kept<string, { id: string; entries: IndexEntry[] | undefined }>(MEMO_WEIGHT)
function indexAgainstHead(indexPath: string, indexStat: Stat, sha: string, shape: HeadShape, excludes: readonly string[], pass: Pass): IndexEntry[] | undefined {
  const id = `${indexStat.line}\0${sha}\0${excludes.join("\0")}`
  const kept = indexMemo.get(indexPath)
  if (kept?.id === id) return kept.entries
  const buf = readFileSync(indexPath)
  // The bytes are the ones the stat line names only when the index did not move while it was read.
  if (statOf(indexPath)?.line !== indexStat.line) return undefined
  const index = parseGitIndex(buf)
  let entries: IndexEntry[] | undefined
  if (index) {
    const excluded = (path: string) => excludes.some((root) => path === root || path.startsWith(`${root}/`))
    let size = 0
    let ok = true
    for (const path of index.keys()) {
      if (excluded(path)) continue
      if (path === ".gitmodules") ok = false
      size++
    }
    if (ok && size === shape.paths.length) {
      entries = []
      for (const h of shape.entries) {
        const ix = index.get(h.path)
        if (!ix || ix.mode !== h.mode || ix.sha !== h.sha) {
          entries = undefined
          break
        }
        entries.push(ix)
      }
    }
  }
  if (settled(indexStat, pass)) indexMemo.set(indexPath, { id, entries }, (entries?.length ?? 0) + 1)
  return entries
}

/** T379: a linked worktree proven clean from its index and files; undefined when anything is dirty, untracked, unusual, or unreadable.
 *  T381: through the process memo (see the T381 rule above): the .git file's text, HEAD's tracked entries, the index's match with them
 *  and each directory's names are reused while their stat lines read the same, so an untouched worktree costs an lstat of its .git,
 *  its index, every tracked file and every directory. Every tracked file is still lstat'd and compared with its index entry's stat
 *  data each call (a content edit moves no directory), and the racy-index rule, the mode, size, symlink target and identity checks of
 *  T379 all still apply. A directory's names are read again whenever its stat moved: a file added, removed or renamed in it moves its
 *  mtime and ctime; an unchanged stat whose names were read while it was racy was never kept. */
function fastCleanTree(top: string, sha: string, head: Map<string, HeadEntry>, excludes: readonly string[], pass: Pass): TreeDetail | undefined {
  try {
    const dot = join(top, ".git")
    const dotStat = cachedStat(dot, pass.cache)
    if (!dotStat?.raw?.isFile()) return undefined
    const text = readKept(dot, pass)
    const pointer = text && text !== "-" ? /^gitdir: (.+)$/m.exec(text) : undefined
    if (!pointer) return undefined
    const gitDir = resolve(top, pointer[1]!.trim())
    const indexPath = join(gitDir, "index")
    const indexStat = cachedStat(indexPath, pass.cache)
    if (!indexStat?.raw?.isFile()) return undefined
    const indexMtime = indexStat.raw.mtimeNs
    const shape = headShape(sha, head, excludes)
    if (!shape) return undefined
    const entries = indexAgainstHead(indexPath, indexStat, sha, shape, excludes, pass)
    if (!entries) return undefined
    const { paths, heads, dirs, tracked } = shape
    for (let i = 0; i < paths.length; i++) {
      const path = paths[i]!
      const h = shape.entries[i]!
      const ix = entries[i]!
      const abs = join(top, path)
      const s = cachedStat(abs, pass.cache)?.raw
      if (!s) return undefined
      const link = s.isSymbolicLink()
      if (h.mode === 0o120000 ? !link : !s.isFile()) return undefined
      if (h.mode !== 0o120000 && (Number(s.mode & 0o111n) ? 0o100755 : 0o100644) !== h.mode) return undefined
      if (link) {
        const target = readlinkSync(abs, { encoding: "buffer" })
        const blob = createHash("sha1").update(`blob ${target.length}\0`).update(target).digest("hex")
        if (blob !== ix.sha) return undefined
      }
      if (s.size !== BigInt(ix.size)) return undefined
      // T379 round 2: git's racy-index rule: an entry whose mtime is at or after the index's own mtime cannot be proven clean.
      if (s.mtimeNs >= indexMtime) return undefined
      const mtimeSec = Number(s.mtimeNs / 1_000_000_000n)
      const mtimeNsec = Number(s.mtimeNs % 1_000_000_000n)
      if (mtimeSec !== ix.mtimeSec || mtimeNsec !== ix.mtimeNsec) return undefined
      const ctimeSec = Number(s.ctimeNs / 1_000_000_000n)
      const ctimeNsec = Number(s.ctimeNs % 1_000_000_000n)
      if (ctimeSec !== ix.ctimeSec || ctimeNsec !== ix.ctimeNsec) return undefined
      if (Number(s.dev & 0xffffffffn) !== ix.dev || Number(s.ino & 0xffffffffn) !== ix.ino) return undefined
      if (Number(s.uid & 0xffffffffn) !== ix.uid || Number(s.gid & 0xffffffffn) !== ix.gid) return undefined
    }
    const excluded = (path: string) => excludes.some((root) => path === root || path.startsWith(`${root}/`))
    const walk = (rel: string): boolean => {
      const listed = namesOf(rel ? join(top, rel) : top, pass)
      if (!listed?.entries) return false
      for (const entry of listed.entries) {
        if (rel === "" && entry.name === ".git") continue
        const child = rel ? `${rel}/${entry.name}` : entry.name
        if (excluded(child)) continue
        if (entry.isDirectory()) {
          if (!dirs.has(child) || !walk(child)) return false
        } else if (entry.isFile() || entry.isSymbolicLink()) {
          if (!tracked.has(child)) return false
        } else return false
      }
      return true
    }
    if (!walk("")) return undefined
    return { hash: CLEAN_TREE_HASH, changed: new Map(), contents: "", untracked: [], tracked: [...paths], heads: [...heads], ignoredDirs: [] }
  } catch {
    return undefined
  }
}

async function treeDetail(cwd: string, top: string | Promise<string>, env: GitEnv | undefined, track: boolean, ignoredKnown = false, known?: () => { paths: string[]; heads: string[] } | undefined): Promise<TreeDetail> {
  const exclude = storePathspecs(cwd)
  // T342: a repository with submodules is measured exactly as before T339 (one diff of HEAD and the work tree, which describes each
  // submodule as git's own diff does, and the untracked listing), and never probed.
  if (hasSubmodules(cwd, env)) return plainDetail(cwd, top, env, exclude)
  // T342: a measurement that builds or trusts a probe never writes the index (diff.autoRefreshIndex=false): a stat-only change is then
  // listed, and its raw bytes match HEAD's blob, which holds only where git converts nothing (a probe's repository). Any other
  // measurement pins it on, as git's default was before T339: git compares by content after its conversions and lists only real changes.
  const refresh = !track
  // T339: the tracked and ignored listings never fail the fingerprint; a listing it cannot read only means no probe.
  const listing = track && !known ? gitAsync(cwd, ["ls-files", "--stage", "-v", "-z", "--full-name", "--", ".", ...exclude], env).then((r) => (r.ok ? r.out : undefined), () => undefined) : undefined
  const ignored = track && !ignoredKnown ? ignoredListing(cwd, env) : undefined
  // T342: `git diff HEAD --raw` names the paths whose content differs from HEAD as git sees it, after its conversions: a path whose stat
  // alone moved (a touch, a git status, staging what is already there, a CRLF save under core.autocrlf=input) is compared by content and
  // not listed (see `refresh`). ls-files names the untracked files. What a listed path holds is then its raw bytes. --no-renames and
  // --no-relative: no setting changes what it lists.
  const [raw, others] = await Promise.all([
    gitAsync(cwd, ["-c", `diff.autoRefreshIndex=${refresh}`, "diff", "HEAD", "--raw", "-z", "--no-abbrev", "--no-renames", "--no-relative", "--", ".", ...exclude], env),
    gitAsync(cwd, ["ls-files", "--others", "--exclude-standard", "-z", "--full-name", "--", ".", ...exclude], env),
  ])
  const root = await top
  const changed = new Map<string, string>()
  const listed = new Map<string, string>()
  const parts = raw.out.split("\0")
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [srcMode = "", dstMode, src = "", , status] = parts[i]!.slice(1).split(" ")
    const path = parts[i + 1]!
    // A gitlink without .gitmodules that differs from HEAD: this measurement is the plain one, as before T339.
    if (srcMode === "160000" || dstMode === "160000") return plainDetail(cwd, root, env, exclude)
    const head = status === "U" || /^0+$/.test(src) ? "" : `${srcMode} ${src}`
    listed.set(path, head)
    // The mode is git's (core.fileMode decides whether an executable bit counts), the blob id the raw bytes'.
    const read = contentOf(join(root, path))?.line
    const line = read === undefined ? `unreadable ${statOf(join(root, path))?.line ?? ""}` : read !== "gone" && dstMode && !/^0+$/.test(dstMode) ? read.replace(/^\d+/, dstMode) : read
    if (line !== head) changed.set(path, line)
  }
  const untracked = others.out.split("\0").filter(Boolean)
  const joined = untrackedContents(root, untracked)
  const hash = createHash("sha256").update(changedText(changed)).update(joined).digest("hex").slice(0, 20)
  const [out, ignoredDirs] = await Promise.all([listing, ignored])
  const tracked = known ? known() : out === undefined ? undefined : trackedPaths(out, listed)
  const gitlink = out !== undefined && tracked === undefined
  return { hash, changed, contents: joined, untracked, tracked: tracked?.paths, heads: tracked?.heads, ignoredDirs, gitlink }
}

/** T342: the measurement before T339, for a repository with submodules: the diff of HEAD and the work tree (diff.autoRefreshIndex pinned
 *  on, git's default) and the untracked entries. Never probed (`gitlink`). */
async function plainDetail(cwd: string, top: string | Promise<string>, env: GitEnv | undefined, exclude: string[]): Promise<TreeDetail> {
  const [diff, others] = await Promise.all([
    gitAsync(cwd, ["-c", "diff.autoRefreshIndex=true", "diff", "HEAD", "--no-color", "--", ".", ...exclude], env),
    gitAsync(cwd, ["ls-files", "--others", "--exclude-standard", "-z", "--full-name", "--", ".", ...exclude], env),
  ])
  const untracked = others.out.split("\0").filter(Boolean)
  const joined = untrackedContents(await top, untracked)
  const hash = createHash("sha256").update(`plain\0${diff.out}`).update(joined).digest("hex").slice(0, 20)
  return { hash, changed: new Map(), contents: joined, untracked, gitlink: true }
}

/** Whether cwd's work tree has a .gitmodules at its top (found in process, by the first .git above cwd), or git is pointed elsewhere
 *  (GIT_DIR, GIT_WORK_TREE), where that cannot be told: either way the plain measurement. */
function hasSubmodules(cwd: string, env: GitEnv | undefined): boolean {
  const vars = env ?? process.env
  if (vars.GIT_DIR || vars.GIT_WORK_TREE) return true
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return existsSync(join(dir, ".gitmodules"))
    if (dirname(dir) === dir) return false
  }
}

/** The first 500 untracked entries as `path:size:mtime` (a nested repository's entry by its directory's own stat), as the fingerprint
 *  hashes them; the probe compares the same text whole. */
function untrackedContents(root: string, untracked: string[]): string {
  return untracked
    .slice(0, 500)
    .map((file) => {
      try {
        const stat = statSync(join(root, file))
        return `${file}:${stat.size}:${Math.trunc(stat.mtimeMs)}`
      } catch {
        return file
      }
    })
    .join("\n")
}

/** The directories `status --ignored=matching` names as ignored by their own pattern (git never looks inside them), work-tree-root
 *  relative; undefined when it cannot be read. --no-optional-locks: it never refreshes the index, which would leave the probe racy. */
function ignoredListing(cwd: string, env: GitEnv | undefined): Promise<string[] | undefined> {
  return gitAsync(cwd, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=normal", "--", ".", ...storePathspecs(cwd)], env).then((r) => (r.ok ? ignoredDirectories(r.out) : undefined), () => undefined)
}

/** The directories `status --ignored=matching` names as ignored by their own pattern, work-tree-root relative. */
function ignoredDirectories(out: string): string[] {
  const dirs: string[] = []
  const entries = out.split("\0")
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    // A rename or copy carries its old path as the next entry.
    if (entry[0] === "R" || entry[0] === "C") i++
    if (entry.startsWith("!! ") && entry.endsWith("/")) dirs.push(entry.slice(3, -1))
  }
  return dirs
}

/** Hash of one worktree's changed tracked paths (the mode and blob id of their raw bytes) plus untracked file sizes and mtimes, excluding
 *  every goal store root (goal-state writes are not progress). */
export async function treeState(cwd: string, env?: GitEnv): Promise<string> {
  const r = await gitAsync(cwd, ["rev-parse", "--show-toplevel"], env)
  return (await treeDetail(cwd, r.ok ? r.out.trim() : cwd, env, false)).hash
}

/** `trees`: the linked worktrees read by this call; `cached`: those answered from the options' cache; `unread`: those with no answer at all;
 *  `moved`: those this call read whose state differs from their last read in the cache; `self`: the work tree measured itself. */
type WorktreeDetail = { text: string; trees?: { path: string; detail: TreeDetail }[]; cached: string[]; unread: string[]; moved: string[]; self: string }

/** T346: per linked worktree (by its listed path), and for the measured work tree itself, the hash its last read gave and when it was read (epoch ms). */
export type TreeCache = Record<string, { hash: string; at: number }>

/** T346: how a caller with a deadline reads the linked worktrees. */
export type WorktreeOptions = {
  /** No further linked worktree's read is started after this instant (epoch ms), except those in `first`. */
  deadlineAt?: number
  /** Real paths of the worktrees read first and whatever the deadline: the run's workspace. */
  first?: string[]
  /** Each read is kept here, and a worktree the deadline leaves unread is answered from here. */
  cache?: TreeCache
  /** Called after each reading with `cache`: the linked worktrees not read (answered from `cache`, or with no answer, and then the
   *  fingerprint is undefined), and the trees read whose state moved since their last read (the work tree itself included). */
  onReading?: (reading: { cached: string[]; unread: string[]; moved: string[] }) => void
}

const realOrSelf = (path: string) => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** T381: the key a git output is kept under: what it is, the probe key (cwd and the environment git resolves the repository, config
 *  and binary from) and cwd's real path; undefined (keep nothing) where there is no probe key (a GIT_DIR or the like). */
function memoId(kind: string, cwd: string, env: GitEnv | undefined): string | undefined {
  const key = probeKey(cwd, env)
  return key === undefined ? undefined : `${kind}\0${key}\0${realOrSelf(cwd)}`
}

// T346: every linked worktree's state is read, as since T116, so uncommitted work in any of them (a CLEO lead's workers in their own
// worktrees outside the project) is progress. Reading them is the whole cost of a tick in a repository with many: on a clone of cleocode
// with 169 worktrees one pass is 15 to 27 s on this machine whatever the parallelism (the kernel's stat of 2.6 million entries; a stat
// walk in this process is slower than git's), past a 30 s Stop deadline once each worktree took four git processes. So a caller with a
// deadline reads the run's workspace first (whatever the deadline), then every other worktree, inside the project or not, least recently
// read first and never read before all, and stops starting reads at the deadline; a worktree it did not read is answered from the cache of
// its last read. The caller is told (`onReading`) which were not read and which read moved since their last read: a move is progress
// whatever else was unread; otherwise such a turn counts neither as progress nor as a stall. One never read leaves the fingerprint
// undefined, so a first read never looks like progress.
async function worktreeDetail(cwd: string, concurrency: number, top: string | Promise<string | undefined> | undefined, env: GitEnv | undefined, track: boolean, options: WorktreeOptions = {}, pass: Pass = newPass()): Promise<WorktreeDetail> {
  // T381: the listing git gave, while every path it rests on reads the same (`listingInputs`); else git lists, and that is kept.
  const listId = memoId("worktree-list", cwd, env)
  const keptList = keptOutput(listId, pass)
  const listing =
    keptList !== undefined
      ? Promise.resolve({ ok: true, out: keptList, code: 0 })
      : ((pre) =>
          gitAsync(cwd, ["worktree", "list", "--porcelain"], env).then((r) => {
            if (r.ok) keepOutput(listId, pre, r.out, pass)
            return r
          }))(listId === undefined ? undefined : before(listingInputs(cwd, env, pass), pass))
  // A listing that overflows while `top` is awaited is still raised below, by the await of `listing`, never as an unhandled rejection.
  listing.catch(() => {})
  const known = await top
  const [root, list] = await Promise.all([known === undefined ? gitAsync(cwd, ["rev-parse", "--show-toplevel"], env) : undefined, listing])
  const self = known ?? (root!.ok ? root!.out.trim() : cwd)
  const blocks = list.out.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean)
  let trees: WorktreeDetail["trees"] = []
  const cached: string[] = []
  const unread: string[] = []
  const moved: string[] = []
  const { cache, deadlineAt } = options
  const pathOf = (block: string) => block.split("\n").map((line) => line.trim()).find((line) => line.startsWith("worktree "))?.slice("worktree ".length)
  const headOf = (block: string) => block.split("\n").map((line) => line.trim()).find((line) => line.startsWith("HEAD "))?.slice("HEAD ".length)
  // T379: one ls-tree per unique HEAD commit (all linked worktrees on the same commit share one process), started lazily. T381: and
  // one per process: a commit's tree is named by its id, so what ls-tree lists for it never changes (`headTreeMemo`).
  const headTrees = new Map<string, Promise<Map<string, HeadEntry> | undefined>>()
  const headTree = (sha: string) => {
    let pending = headTrees.get(sha)
    if (!pending) {
      const kept = headTreeMemo.get(sha)
      pending = kept
        ? Promise.resolve(kept)
        : headTreeEntries(cwd, sha, env).then(
            (entries) => {
              if (entries) headTreeMemo.set(sha, entries, entries.size + 1)
              return entries
            },
            () => undefined,
          )
      headTrees.set(sha, pending)
    }
    return pending
  }
  const first = new Set(options.first ?? [])
  // T349: whether a worktree's cheap signals (HEAD and its ref, index, top directory, packed-refs) moved since its last read.
  const movedSince = (path: string, at: number): boolean => {
    if (!at) return false
    try {
      const dot = join(path, ".git")
      const dotStat = lstatSync(dot)
      let gitDir = dot
      if (dotStat.isFile()) {
        const pointer = /^gitdir: (.+)$/m.exec(readFileSync(dot, "utf8"))
        if (!pointer) return false
        gitDir = resolve(path, pointer[1]!.trim())
      } else if (!dotStat.isDirectory()) return false
      const commonText = readOf(join(gitDir, "commondir"))
      const commonDir = commonText === undefined ? gitDir : commonText === "-" ? gitDir : resolve(gitDir, commonText.trim())
      const signals = [dot, path, join(gitDir, "HEAD"), join(gitDir, "index"), join(commonDir, "packed-refs")]
      const head = readOf(join(gitDir, "HEAD"))
      const ref = head && /^ref: (refs\/heads\/\S+)\s*$/.exec(head)?.[1]
      if (ref) signals.push(join(commonDir, ref))
      return signals.some((file) => {
        try {
          return statSync(file).mtimeMs > at
        } catch {
          return false
        }
      })
    } catch {
      return false
    }
  }
  // The order reads are started in; the text keeps git's listing order. T346/T349 round 2: the workspace stays first; the
  // least-recently-read rotation is always the baseline. A spent deadline (deadlineAt already passed) uses strict rotation,
  // so every tree is read within main's bound; before that, half the read slots are reserved for strict rotation and the other
  // half prioritize moved cheap signals (so moved trees cannot starve the rotation).
  // T381: no realpath when nothing is read first.
  const protectedFirst = (path: string | undefined) => path === undefined || (first.size > 0 && first.has(realOrSelf(path)))
  const atOf = (path: string | undefined) => (path === undefined ? 0 : cache?.[path]?.at ?? 0)
  const baselineRank = (path: string | undefined): [number, number] => [deadlineAt === undefined ? 0 : protectedFirst(path) ? 0 : 1, atOf(path)]
  const priorityRank = (path: string | undefined): [number, number] => {
    if (deadlineAt === undefined || protectedFirst(path)) return [0, 0]
    const at = atOf(path)
    return [at > 0 && movedSince(path!, at) ? 1 : 2, at]
  }
  // T381: each block's rank is taken once, not once per comparison (a realpath or a movedSince read each time).
  const sortBy = (rankOf: (path: string | undefined) => [number, number]) => {
    const ranks = blocks.map((block) => rankOf(pathOf(block)))
    return blocks.map((_, i) => i).sort((a, b) => ranks[a]![0] - ranks[b]![0] || ranks[a]![1] - ranks[b]![1] || a - b)
  }
  const strictOrder = sortBy(baselineRank)
  let order = strictOrder
  if (deadlineAt !== undefined && Date.now() < deadlineAt) {
    const priorityOrder = sortBy(priorityRank)
    const out: number[] = []
    const seen = new Set<number>()
    let mi = 0
    let si = 0
    while (out.length < blocks.length) {
      while (mi < priorityOrder.length && seen.has(priorityOrder[mi]!)) mi++
      if (mi < priorityOrder.length) {
        const idx = priorityOrder[mi++]!
        seen.add(idx)
        out.push(idx)
      }
      while (si < strictOrder.length && seen.has(strictOrder[si]!)) si++
      if (si < strictOrder.length) {
        const idx = strictOrder[si++]!
        seen.add(idx)
        out.push(idx)
      }
    }
    order = out
  }
  const signed: string[] = new Array(blocks.length)
  // At least `concurrency` worktrees are read per call whatever the deadline, least recently read first, so a rotation always completes.
  let started = 0
  await mapLimit(order, concurrency, async (i) => {
    const block = blocks[i]!
    const path = pathOf(block)
    if (!path) {
      trees = undefined
      signed[i] = block
      return
    }
    if (path === self) {
      signed[i] = block
      return
    }
    if (deadlineAt !== undefined && !protectedFirst(path) && started >= concurrency && Date.now() >= deadlineAt) {
      const known = cache?.[path]
      if (known) cached.push(path)
      else unread.push(path)
      signed[i] = `${block}\n${known ? known.hash : "unread"}`
      return
    }
    if (!protectedFirst(path)) started++
    const headSha = headOf(block)
    const head = headSha ? await headTree(headSha) : undefined
    const detail = (head ? fastCleanTree(path, headSha!, head, storeExcludePaths(path), pass) : undefined) ?? (await treeDetail(path, path, env, track))
    trees?.push({ path, detail })
    if (cache) {
      if (cache[path] && cache[path].hash !== detail.hash) moved.push(path)
      cache[path] = { hash: detail.hash, at: Date.now() }
    }
    signed[i] = `${block}\n${detail.hash}`
  })
  if (cache) {
    const listed = new Set(blocks.map(pathOf))
    for (const path of Object.keys(cache)) if (!listed.has(path) && path !== self) delete cache[path]
  }
  return { text: signed.join("\n\n"), trees, cached, unread, moved, self }
}

/** HEAD/branch and dirty state of every linked worktree except cwd's (hashed by `fingerprint`): their work is invisible to the root diff,
 *  and without this uncommitted work there would not count as progress and would trip the stall auto-pause.
 *  Read `concurrency` at a time with identical output; `top` is cwd's work-tree root when the caller already has it, or a
 *  promise of it (T330: the listing starts before the caller's probe ends; undefined then asks git as if no top was passed). */
export async function worktreeSignature(cwd: string, concurrency = 8, top?: string | Promise<string | undefined>, env?: GitEnv): Promise<string> {
  return (await worktreeDetail(cwd, concurrency, top, env, false)).text
}

/** Hash of HEAD, the changed tracked paths, untracked files and every linked worktree's state, excluding goal state; undefined (no progress)
 *  when git output exceeds 64 MiB. */
export async function fingerprint(cwd: string): Promise<string | undefined> {
  try {
    return await measuredFingerprint(cwd)
  } catch (error) {
    if (error instanceof GitOutputOverflow) return undefined
    throw error
  }
}

// T339, T342: a stat probe in front of the git calls, for a caller that passes a slot to keep it in (`probe`: the tick's advance check
// only, which passes the run, so the probe is stored in run.json and a fresh `ocg tick` or `cleo hook stop` process reads it; the engine's
// onTurnEnd, start and resume always measure with git). After a measured fingerprint, the paths that decide it are stat'd: each
// worktree's .git/HEAD and the ref it names, the index, packed-refs, the repository and user git config and ignore files, every tracked
// file in scope, every untracked file git listed, and every directory git would look in at any depth (all but .git, a nested
// repository, a store root and a directory `status --ignored=matching` names as ignored by its own pattern), each by its names, so a file
// added anywhere, in an empty directory tree or beside ignored files, is seen. The next call whose probe reads the same (inode, mode,
// size, mtime and ctime in nanoseconds of each file, the names of each directory, and the HEAD and ref contents) returns that fingerprint
// without spawning git. When only tracked files of cwd's own tree moved, at most `PROBE_MAX_DERIVED` of them, it derives the fingerprint
// from their bytes instead: the mode and blob id of each, against its HEAD line. A mode or type change, a deletion, a carriage return
// (git's text conversion may change it), a file it cannot read, an assume-unchanged, skip-worktree or unmerged entry, an attributes or
// ignore file, or a file that moves while it is read leaves the call to git. A repository where git may convert (asked of git when a
// probe is built: `conversionIn`) is never probed. The probe is taken after the git calls; a path changed
// since about `PROBE_RACY_MS` before they started (racy git) drops it, except a derivable tracked file, which is kept unread so the
// next call reads its bytes. Any doubt runs git: a probe path it cannot read, an environment that moves the repository (GIT_DIR and the
// like), a run whose fingerprint is not the probe's, a gitlink, a reftable or symbolic ref, a bare worktree, a listing it cannot read
// or more than `PROBE_MAX_PATHS` paths. Limit: a probe is reused for at most `PROBE_MAX_AGE_MS` and `PROBE_MAX_HITS` calls, then git
// runs again; inside that bound a change the probe does not stat is not seen: a config file git did not read when the probe was built
// (a new include target), and a filesystem whose clock is not this machine's.
const PROBE_MAX_PATHS = 4000
const PROBE_MAX_DERIVED = 64
/** A Stop tick comes once per agent turn, usually more than a few seconds apart. */
const PROBE_MAX_AGE_MS = 10 * 60_000
const PROBE_MAX_HITS = 20
/** The most calls a rebuild waits after a rebuilt probe missed before it was ever used. */
const PROBE_MAX_BACKOFF = 8
const PROBE_RACY_MS = 50
/** A timestamp with no sub-second part suggests a whole-second filesystem: then a path must be 2 s old to be trusted. */
const PROBE_RACY_COARSE_MS = 2000

/** T342: a probe as run.json keeps it. `stats` are absolute, or relative to `top`; the first `own` are cwd's tracked files, in `base.heads`
 *  order. `lines` are their stat lines ("" for a racy file, read again next call), `texts` the contents of `reads`. `base` is what a
 *  derivation starts from: each own file's HEAD line ("" when it may not be derived), the changed paths with what each held, and the
 *  other hashed parts. `key` hashes the environment git resolves the repository from. */
export type SavedProbe = {
  key: string
  fp: string
  at: number
  hits: number
  top: string
  stats: string[]
  lines: string[]
  reads: string[]
  texts: string[]
  own: number
  /** cwd's tree's directories git ignores by their own pattern, root-relative: the next measurement reuses them (see `ignoredHint`). */
  ignored?: string[]
  /** The untracked entries the fingerprint hashes, compared whole (`untrackedContents`): a nested repository's entry moves with its root. */
  untracked?: string[]
  /** The tracked listing: the first `heads.length` stats with their HEAD lines as `trackedPaths` gave them, reused while the index, HEAD
   *  and its ref read as `lines` of `deps` and `texts` say (both are a function of the index and HEAD only). */
  listing?: { heads: string[]; deps: string[]; lines: string[] }
  /** How many calls the rebuild that made this probe waited (see `measuredFingerprint`). */
  backoff?: number
  /** cwd's git and common directories, whether .git is a file, and the stat lines of what decides where the work tree is (see `knownHead`). */
  git?: { dir: string; common: string; file: boolean; deps: string[]; lines: string[] }
  /** Read from disk: the first `split` stats (the tracked files), their lines and the heads, still as text (see `parseProbe`). */
  rest?: string
  split?: number
  base?: { heads: string[]; changed: Record<string, string>; contents: string; head: string; worktrees: string }
}
/** Where a caller keeps the probe between calls (the tick: the run's probe.json): `fingerprint` is the one the caller last recorded.
 *  `stale` is a probe that missed: never answered from, only reused as hints by the call that rebuilds the probe. */
export type ProbeSlot = { probe?: SavedProbe; fingerprint?: string; stale?: SavedProbe; wait?: ProbeWait; turn?: number; unsupported?: string }
/** After a miss at a caller's `turn`: how many turns the rebuild waits, and the last turn it waits through. */
export type ProbeWait = { backoff: number; until: number }

/** Whether a slot's rebuild still waits: only a caller that counts turns waits. */
export const probeWaits = (wait: ProbeWait | undefined, turn: number | undefined) => wait !== undefined && turn !== undefined && turn <= wait.until

/** Git variables that do not change which repository, index or config git reads; any other GIT_* variable means no probe. */
const PROBE_SAFE_GIT_ENV = /^GIT_(AUTHOR_|COMMITTER_|EDITOR$|SEQUENCE_EDITOR$|PAGER$|TERMINAL_PROMPT$|ASKPASS$|SSH|MERGE_AUTOEDIT$)/

/** The probe key: a hash of cwd and the environment git resolves the repository, config and binary from; undefined when that cannot be probed. */
function probeKey(cwd: string, env: GitEnv | undefined): string | undefined {
  const vars = env ?? process.env
  const gitVars: string[] = []
  for (const [name, value] of Object.entries(vars)) {
    if (!name.startsWith("GIT_") || value === undefined) continue
    if (!PROBE_SAFE_GIT_ENV.test(name)) return undefined
    gitVars.push(`${name}=${value}`)
  }
  return createHash("sha256").update(JSON.stringify([resolve(cwd), vars.PATH ?? "", vars.HOME ?? "", vars.XDG_CONFIG_HOME ?? "", gitVars.sort()])).digest("hex")
}

/** One path read for the probe: its line, its newest timestamp (ns) and whether that is a whole second; a directory's entries too. */
type Stat = { line: string; newest: bigint; whole: boolean; entries?: Dirent[]; raw?: BigIntStats }

/** One path's probe line ("-" when absent; see `dirLine` for a directory, whose names are not read again when `known`, a line read
 *  earlier, has its stat line); undefined when it cannot be read, which is doubt. */
function statOf(path: string, known?: string): Stat | undefined {
  try {
    const first = lstatSync(path, { bigint: true })
    const line = statLine(first)
    if (!first.isDirectory()) return { line, ...stamps(first), raw: first }
    if (known?.startsWith(`${line}/`)) return { line: known, ...stamps(first), raw: first }
    // The names are read before the stat their line carries, so a name added in between moves that stat (racy, or read again next time).
    const entries = readdirSync(path, { withFileTypes: true })
    const s = lstatSync(path, { bigint: true })
    return { line: dirLine(statLine(s), entries), ...stamps(s), entries, raw: s }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === "ENOENT" || code === "ENOTDIR" ? { line: "-", newest: 0n, whole: false } : undefined
  }
}

const statLine = (s: BigIntStats) => `${s.ino}:${s.mode}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`
/** A stat's newest timestamp (Math.max takes no bigint) and whether its mtime is a whole second. */
// biome-ignore lint/complexity/useMathMinMax: the timestamps are bigints
const stamps = (s: BigIntStats) => ({ newest: s.mtimeNs > s.ctimeNs ? s.mtimeNs : s.ctimeNs, whole: s.mtimeNs % 1_000_000_000n === 0n })

function readOf(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8")
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === "ENOENT" || code === "ENOTDIR" ? "-" : undefined
  }
}

type ProbeRead = { lines: string[]; newest: bigint[]; texts: string[]; whole: boolean }

/** T342: the paths this call already read, each after it started: a read taken before git reads a path is as good as one taken after
 *  it, since anything that changes a path after the call started is racy (see `racyLimit`). */
type ReadCache = Map<string, Stat>

/** A path read through the cache; `known` as in `statOf`. */
function cachedStat(path: string, cache: ReadCache, known?: string): Stat | undefined {
  let s = cache.get(path)
  if (!s) {
    s = statOf(path, known)
    if (s) cache.set(path, s)
  }
  return s
}

// T381: what one process keeps between its calls (CLEO's Stop dispatcher imports the tick and calls it once per Stop), so a measurement
// that must read every linked worktree again (the probe missed, or none was kept) costs a few stats per untouched worktree instead of
// git processes, file reads and directory listings. One rule makes every entry sound: an entry is reused only while every path it rests
// on has the stat line it had (inode, mode, size and mtime and ctime in nanoseconds: the probe's `statLine`, a directory's with the
// hash of its names), and was kept only when each of those stats was older than the racy window of the call that read it
// (`racyLimit`: PROBE_RACY_MS, or PROBE_RACY_COARSE_MS on a filesystem with whole-second times). Any later write to such a path sets
// its ctime to a time past that window, so an unchanged line means unchanged bytes (or names), the rule the probe has stood on since
// T339 and git's index on since its racy-git fix. A git output kept this way is also bounded as the probe is (PROBE_MAX_AGE_MS,
// PROBE_MAX_HITS), since it may rest on a file git read that is not named here (a config include target, a system file). Each memo is
// bounded in weight (`Kept`); a process that calls once keeps nothing it uses again.
/** One call's reads (`cache`) and when it started (the racy window's origin). */
type Pass = { cache: ReadCache; started: number }
const newPass = (): Pass => ({ cache: new Map(), started: Date.now() })
/** Whether a stat may be kept: older than the racy window of the call that read it. An absent path ("-") always may. */
const settled = (s: Stat, pass: Pass) => s.newest < racyLimit(pass.started, s.whole)
/** Whether a stat line is a regular file's (the mode is its second field). */
const isRegularLine = (line: string) => (Number(line.split(":")[1]) & 0o170000) === 0o100000

const textMemo = new Kept<string, { line: string; text: string }>(4096)
/** `readOf` through the memo: a regular file's text is read again only when its stat line moved since a settled read. */
function readKept(path: string, pass: Pass): string | undefined {
  const s = cachedStat(path, pass.cache)
  if (!s) return undefined
  if (s.line === "-") return "-"
  const kept = textMemo.get(path)
  if (kept?.line === s.line) return kept.text
  const text = readOf(path)
  if (text === undefined || text === "-") return text
  // The text is kept with the stat taken before it was read, and only when a stat after the read is the same: bytes and line agree.
  if (isRegularLine(s.line) && settled(s, pass) && statOf(path)?.line === s.line) textMemo.set(path, { line: s.line, text })
  return text
}

const dirMemo = new Kept<string, { line: string; entries: Dirent[] }>(MEMO_WEIGHT)
/** A directory's stat with its entries, the names read again only when its stat line moved since a settled read of them: an entry
 *  added, removed or renamed in a directory moves its mtime and ctime (what `statOf` already trusts when it is given a known line). A
 *  file's content edit does not move them, which is why no caller takes an unchanged directory as proof about the files in it. */
function namesOf(dir: string, pass: Pass): Stat | undefined {
  const kept = dirMemo.get(dir)
  let s = cachedStat(dir, pass.cache, kept?.line)
  if (s && !s.entries && s.line.includes("/") && kept?.line === s.line) {
    s = { ...s, entries: kept.entries }
    pass.cache.set(dir, s)
  } else if (s && !s.entries && s.line.includes("/")) {
    s = statOf(dir)
    if (s) pass.cache.set(dir, s)
  }
  if (s?.entries && kept?.line !== s.line && settled(s, pass)) dirMemo.set(dir, { line: s.line, entries: s.entries }, s.entries.length + 1)
  return s
}

/** A git output kept by the stat lines of the paths it was read from; see the T381 rule above. */
type KeptOutput = { paths: string[]; lines: string[]; reals: string[]; resolved: string[]; out: string; at: number; hits: number }
const outputMemo = new Kept<string, KeptOutput>(MEMO_WEIGHT)
/** The output kept under `id` while every path it rests on reads the same; undefined (run git) otherwise. Each path after the first
 *  few is named by the contents of the ones before it (`listingInputs`, `headInputs`), so when those read the same the same paths
 *  are named: stat'ing the kept list is the whole check. */
function keptOutput(id: string | undefined, pass: Pass): string | undefined {
  const kept = id === undefined ? undefined : outputMemo.get(id)
  if (!kept || !(Date.now() - kept.at < PROBE_MAX_AGE_MS) || !(kept.hits < PROBE_MAX_HITS)) return undefined
  for (let i = 0; i < kept.paths.length; i++) if (cachedStat(kept.paths[i]!, pass.cache, kept.lines[i])?.line !== kept.lines[i]) return undefined
  // Git prints paths it resolved through symlinks (the main worktree as the real common directory's parent, a linked worktree's real
  // path): a symlink retargeted or a parent moved behind a compat symlink changes them with no statted file moving.
  for (let i = 0; i < kept.reals.length; i++) if (realOrMissing(kept.reals[i]!) !== kept.resolved[i]) return undefined
  kept.hits++
  return kept.out
}
/** Keeps a git output that succeeded when every path it rests on is settled; `started` precedes the git process, so a path git read
 *  while it changed is racy and keeps nothing. */
function keepOutput(id: string | undefined, inputs: Taken | undefined, out: string, pass: Pass): void {
  if (id === undefined || !inputs) return
  const { paths, lines, reals, resolved } = inputs
  // What was read before git ran is the baseline; it is kept only when it still reads the same after git ran (a change while git read
  // it might be in the output or not). Stat lines are also settled (older than the racy window, as everywhere in the probe).
  for (let i = 0; i < paths.length; i++) {
    const s = cachedStat(paths[i]!, pass.cache)
    if (!s || s.line !== lines[i] || !settled(s, pass) || statOf(paths[i]!, lines[i])?.line !== lines[i]) return
  }
  for (let i = 0; i < reals.length; i++) if (realOrMissing(reals[i]!) !== resolved[i]) return
  // T386: a real path that reads the same after git ran can still have moved while it ran (an ancestor renamed away and back, a
  // symlink retargeted and restored); each ancestor's lstat moves then, so the ancestry must read the same too.
  const now = ancestries(reals)
  for (let i = 0; i < reals.length; i++) if (ancestryMoved(inputs.ancestry[i]!, now[i]!)) return
  outputMemo.set(id, { paths, lines, reals, resolved, out, at: Date.now(), hits: 0 }, paths.length + reals.length + 1)
}

/** Inputs read before git runs: each path's stat line, each real path and each real path's ancestry as they were then. */
type Taken = Inputs & { lines: string[]; resolved: string[]; ancestry: string[] }
function before(inputs: Inputs | undefined, pass: Pass): Taken | undefined {
  if (!inputs) return undefined
  const lines: string[] = []
  for (const path of inputs.paths) {
    const s = cachedStat(path, pass.cache)
    if (!s) return undefined
    lines.push(s.line)
  }
  return { ...inputs, lines, resolved: inputs.reals.map(realOrMissing), ancestry: ancestries(inputs.reals) }
}

/** What a kept output rests on: paths whose stat lines must read the same, and paths whose real path must resolve the same. */
type Inputs = { paths: string[]; reals: string[] }
const realOrMissing = (path: string) => {
  try {
    return realpathSync(path)
  } catch {
    return "\0missing"
  }
}
/** T386: the lstat (device, inode, mtime, ctime) of every directory above `path` up to the root, along the path as written and along
 *  its real path (the path itself is in the stat set already, and git writes inside it while it runs). Compared before and after one
 *  git run by `ancestryMoved`, it catches a move that the real path alone (the same before and after) misses: an ancestor renamed
 *  away and back, or a symlink on the way swapped and restored. It is never compared on reuse. */
function ancestryOf(path: string, seen: Map<string, string>): string {
  // Linked worktrees' gitdir targets share their ancestors (the common directory's worktrees folder and up): each is lstat'd once.
  const line = (p: string) => {
    let known = seen.get(p)
    if (known !== undefined) return known
    try {
      const s = lstatSync(p, { bigint: true })
      known = `${s.isDirectory() ? "d" : "l"}:${s.dev}:${s.ino}:${s.mtimeNs}:${s.ctimeNs}`
    } catch {
      known = "-"
    }
    seen.set(p, known)
    return known
  }
  const walk = (start: string) => {
    const parts: string[] = []
    for (let p = dirname(resolve(start)); ; p = dirname(p)) {
      parts.push(line(p))
      if (dirname(p) === p) break
    }
    return parts.join(",")
  }
  const real = realOrMissing(path)
  return `${walk(path)}|${real.startsWith("\0") ? real : walk(real)}`
}
const ancestries = (paths: string[]) => {
  const seen = new Map<string, string>()
  return paths.map((path) => ancestryOf(path, seen))
}
/** Whether an ancestry moved between two reads: an entry that appeared, vanished or is another file (device or inode), a symlink that
 *  changed at all (a symlink replaced by another can get the freed inode back, as on ext4), or a directory whose ctime moved while its
 *  mtime did not, or whose ctime moved while the folder above it changed its names (a rename there, perhaps with a name added beside it). Renaming a directory (or changing its mode or owner) moves its ctime alone; adding or removing a name
 *  in it moves both, which is the everyday churn of a home or temp directory and is not a move of the path (the stat set sees a
 *  change that matters inside the repository). */
function ancestryMoved(was: string, now: string): boolean {
  if (was === now) return false
  const walksA = was.split("|")
  const walksB = now.split("|")
  if (walksA.length !== walksB.length) return true
  for (let w = 0; w < walksA.length; w++) {
    const a = walksA[w]!.split(",")
    const b = walksB[w]!.split(",")
    if (a.length !== b.length) return true
    for (let i = 0; i < a.length; i++) {
      if (a[i] === b[i]) continue
      const [kindA, devA, inoA, mA, cA] = a[i]!.split(":")
      const [kindB, devB, inoB, mB, cB] = b[i]!.split(":")
      if (cA === undefined || cB === undefined || kindA !== "d" || kindB !== "d" || devA !== devB || inoA !== inoB) return true
      if (cA !== cB && mA === mB) return true
      // A rename also moves the mtime of the folder it happens in, the next entry up; a name added beside it as well does not hide it.
      if (cA !== cB && i + 1 < a.length && a[i + 1]!.split(":")[3] !== b[i + 1]!.split(":")[3]) return true
    }
  }
  return false
}

/** T381: the system config file git reads (`git config --system` names it, in its origin or in the error for an absent one), asked once
 *  per git on PATH; undefined (keep nothing) when it cannot be told. Its gitattributes is beside it. */
const systemConfigs = new Map<string, string | undefined>()
function systemConfig(env: GitEnv | undefined): string | undefined {
  const vars = env ?? process.env
  // Keyed by everything that chooses the file: the git on PATH and the variables that name or disable it.
  const at = JSON.stringify([vars.PATH ?? "", vars.GIT_CONFIG_SYSTEM ?? null, vars.GIT_CONFIG_NOSYSTEM ?? null])
  if (systemConfigs.has(at)) return systemConfigs.get(at)
  let found: string | undefined
  try {
    const r = spawnSync("git", ["config", "--system", "--list", "--show-origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...envOption(env) })
    found = /^file:(\S[^\t]*)\t/m.exec(r.stdout ?? "")?.[1] ?? /unable to read config file '([^']+)'/.exec(r.stderr ?? "")?.[1]
    if (found && !isAbsolute(found)) found = undefined
  } catch {
    found = undefined
  }
  systemConfigs.set(at, found)
  return found
}

/** A work tree's .git, git directory and common directory, read through the memo; undefined when cwd holds no .git (git would search
 *  above it, which these paths do not cover) or anything is unusual. */
function gitDirsOf(cwd: string, pass: Pass): { dot: string; gitDir: string; commonDir: string; paths: string[] } | undefined {
  const dot = join(cwd, ".git")
  const s = cachedStat(dot, pass.cache)
  if (!s?.raw) return undefined
  let gitDir = dot
  if (s.raw.isFile()) {
    const text = readKept(dot, pass)
    const pointer = text && text !== "-" ? /^gitdir: (.+)$/m.exec(text) : undefined
    if (!pointer) return undefined
    gitDir = resolve(cwd, pointer[1]!.trim())
  } else if (!s.raw.isDirectory()) return undefined
  const commonText = readKept(join(gitDir, "commondir"), pass)
  if (commonText === undefined) return undefined
  const commonDir = commonText === "-" ? gitDir : resolve(gitDir, commonText.trim())
  return { dot, gitDir, commonDir, paths: [dot, join(gitDir, "commondir")] }
}

/** The user config files git reads by default (absent ones too, so creating one moves the line). */
function userConfigs(env: GitEnv | undefined): string[] {
  const vars = env ?? process.env
  const xdg = vars.XDG_CONFIG_HOME || (vars.HOME ? join(vars.HOME, ".config") : undefined)
  return [...(vars.HOME ? [join(vars.HOME, ".gitconfig")] : []), ...(xdg ? [join(xdg, "git", "config")] : [])]
}

/** T381: whether any of these config files has an [include] or [includeIf] section. The files it includes (core.bare, core.worktree,
 *  extensions) are not in the stat set, so an answer resting on such a config is never kept. */
function includesConfig(paths: string[], pass: Pass): boolean {
  return paths.some((path) => {
    const text = readKept(path, pass)
    return text === undefined || /^\s*\[\s*include(?:if)?\b/im.test(text)
  })
}

/** The paths a HEAD in `gitDir` resolves through: HEAD, and the loose branch ref it names (else packed-refs, always listed); undefined
 *  for a HEAD that is neither a branch of refs/heads nor a commit, or a branch ref that is itself symbolic. */
function headPaths(gitDir: string, commonDir: string, pass: Pass): string[] | undefined {
  const head = readKept(join(gitDir, "HEAD"), pass)
  if (head === undefined || head === "-") return undefined
  const ref = /^ref: (refs\/heads\/\S+)\s*$/.exec(head)?.[1]
  if (!ref) return /^[0-9a-f]{40,64}\s*$/.test(head) ? [join(gitDir, "HEAD")] : undefined
  const target = readKept(join(commonDir, ref), pass)
  if (target === undefined || target.startsWith("ref:")) return undefined
  return [join(gitDir, "HEAD"), join(commonDir, ref)]
}

/** What decides `rev-parse --is-inside-work-tree --show-toplevel HEAD` in cwd: its .git (cwd must hold one), the git directories,
 *  HEAD and its ref, packed-refs, the repository, worktree and user configs (core.worktree, core.bare), and no reftable. */
function headInputs(cwd: string, env: GitEnv | undefined, pass: Pass): Inputs | undefined {
  const dirs = gitDirsOf(cwd, pass)
  if (!dirs) return undefined
  const head = headPaths(dirs.gitDir, dirs.commonDir, pass)
  if (!head) return undefined
  const { gitDir, commonDir } = dirs
  const system = systemConfig(env)
  if (!system) return undefined
  const configs = [join(commonDir, "config"), join(gitDir, "config.worktree"), ...userConfigs(env), system]
  if (includesConfig(configs, pass)) return undefined
  return { paths: [...dirs.paths, ...head, join(commonDir, "packed-refs"), join(commonDir, "reftable"), ...configs], reals: [gitDir, commonDir] }
}

/** What decides `worktree list --porcelain` in cwd: `headInputs` for the main worktree (its HEAD in the common directory), the
 *  worktrees directory (its names: which worktrees exist), and for each its gitdir file, HEAD and ref, locked file (its reason), and
 *  the .git its gitdir names (whether it is prunable); undefined for a relative gitdir (git resolves it through symlinks) or any doubt. */
function listingInputs(cwd: string, env: GitEnv | undefined, pass: Pass): Inputs | undefined {
  const dirs = gitDirsOf(cwd, pass)
  if (!dirs) return undefined
  const { commonDir } = dirs
  const main = headPaths(commonDir, commonDir, pass)
  if (!main) return undefined
  const system = systemConfig(env)
  if (!system) return undefined
  const configs = [join(commonDir, "config"), join(commonDir, "config.worktree"), ...userConfigs(env), system]
  if (includesConfig(configs, pass)) return undefined
  const paths = [...dirs.paths, ...main, join(commonDir, "packed-refs"), join(commonDir, "reftable"), ...configs]
  // The main worktree is printed from the real common directory, each linked one from its gitdir file's target as git resolves it.
  const reals = [dirs.gitDir, commonDir]
  const root = join(commonDir, "worktrees")
  paths.push(root)
  const listed = namesOf(root, pass)
  if (!listed) return undefined
  for (const entry of listed.entries ?? []) {
    const dir = join(root, entry.name)
    paths.push(join(dir, "gitdir"), join(dir, "locked"))
    if (!entry.isDirectory()) continue
    const gitdir = readKept(join(dir, "gitdir"), pass)
    if (gitdir === undefined) return undefined
    if (gitdir === "-") continue
    const target = gitdir.trim()
    if (!isAbsolute(target)) return undefined
    const head = headPaths(dir, commonDir, pass)
    if (!head) return undefined
    paths.push(target, ...head)
    reals.push(dirname(target))
  }
  return { paths, reals }
}

/** The probe paths read now (or earlier in this call); undefined when any cannot be read. */
function readProbe(stats: string[], reads: string[], pass: Pass): ProbeRead | undefined {
  const { cache } = pass
  const read: ProbeRead = { lines: [], newest: [], texts: [], whole: false }
  for (const path of stats) {
    const s = cachedStat(path, cache)
    if (!s) return undefined
    read.lines.push(s.line)
    read.newest.push(s.newest)
    read.whole ||= s.whole
  }
  for (const path of reads) {
    // T381: through the process memo (see the T381 rule): the text the path's stat line names.
    const text = readKept(path, pass)
    if (text === undefined) return undefined
    read.texts.push(text)
  }
  return read
}

/** The newest timestamp (ns) a probe path may carry and still be trusted by its stat, for a call that started at `started`. */
const racyLimit = (started: number, whole: boolean) => BigInt(started - (whole ? PROBE_RACY_COARSE_MS : PROBE_RACY_MS)) * 1_000_000n

/** A directory's probe line: its stat line, then "/" and a hash of its entries' names and kinds. Only the names decide whether it moved
 *  (an editor's atomic replace of a file moves the directory's mtime but keeps its names); the stat line spares a read of the names
 *  while it stays the same. A file's line holds no "/". */
const dirLine = (stat: string, entries: Dirent[]) =>
  `${stat}/${createHash("sha1").update(entries.map((e) => `${e.isDirectory() ? "d" : e.isSymbolicLink() ? "l" : "f"}${e.name}`).sort().join("\0")).digest("hex")}`

/** Whether two probe lines of one path say the same: equal, or directory lines with the same names. */
const sameLine = (a: string, b: string) => a === b || (a.includes("/") && b.includes("/") && a.slice(a.indexOf("/")) === b.slice(b.indexOf("/")))

/** T342: the last probe's ignored directories and walked directories (absolute), reused while nothing that decides what git ignores
 *  moved: no ignore file, exclude file or config changed, and no ignore file is new. */
type IgnoredHint = { ignored: Set<string>; dirs: Set<string>; lines: Map<string, string>; children: Map<string, string[]>; known: Set<string> }

/** A file that can change what git ignores. */
const IGNORE_SOURCE = /(^|\/)(\.gitignore|exclude|ignore|config|config\.worktree|\.gitconfig)$/

function ignoredHint(last: SavedProbe | undefined, top: string, detail: TreeDetail, cache: ReadCache): IgnoredHint | undefined {
  if (!last?.ignored || last.top !== top || !detail.tracked) return undefined
  const known = new Set<string>()
  const dirs = new Set<string>()
  const lines = new Map<string, string>()
  const children = new Map<string, string[]>()
  for (let i = 0; i < last.stats.length; i++) {
    const path = probePath(last, last.stats[i]!)
    known.add(path)
    if (last.lines[i]!.includes("/")) {
      dirs.add(path)
      lines.set(path, last.lines[i]!)
      const parent = dirname(path)
      const siblings = children.get(parent)
      if (siblings) siblings.push(path)
      else children.set(parent, [path])
    }
    if (!IGNORE_SOURCE.test(path)) continue
    const now = cachedStat(path, cache)
    if (!now || !sameLine(now.line, last.lines[i]!)) return undefined
  }
  for (const rel of [...detail.tracked, ...detail.untracked]) if (/(^|\/)\.gitignore$/.test(rel) && !known.has(join(top, rel))) return undefined
  return { ignored: new Set(last.ignored.map((rel) => join(top, rel))), dirs, lines, children, known }
}

/** Adds one worktree's git files and tree to the probe; undefined when it cannot be probed. `cwd` is the directory git listed from. The
 *  walk's reads go into `cache`; answers the git and common directories and every attributes file in or above the tree. Without git's
 *  ignored directories it walks by `hint`, and answers "unknown" at a directory the hint does not know. */
function probeTree(top: string, cwd: string, detail: TreeDetail, stats: Set<string>, reads: Set<string>, pass: Pass, hint?: IgnoredHint): { gitDir: string; commonDir: string } | Unsupported | "unknown" | undefined {
  const { cache } = pass
  if (detail.gitlink) return { unsupported: "a submodule" }
  if (!detail.tracked || !(detail.ignoredDirs ?? hint)) return undefined
  if (detail.tracked.length + detail.untracked.length > PROBE_MAX_PATHS) return TOO_MANY
  // Git prints real paths (the root, and status paths under it); the walk compares against them, so it starts from cwd's real path.
  const scope = realpathSync(cwd)
  const dotGit = join(top, ".git")
  // T381: the .git, commondir, HEAD and ref texts through the process memo (see the T381 rule): read again when their stat moved.
  const kind = cachedStat(dotGit, cache)?.raw
  if (!kind) return undefined
  let gitDir = dotGit
  if (kind.isFile()) {
    const text = readKept(dotGit, pass)
    if (text === undefined || text === "-") return undefined
    const pointer = /^gitdir: (.+)$/m.exec(text)
    if (!pointer) return { unsupported: "a .git file without a gitdir" }
    gitDir = resolve(top, pointer[1]!.trim())
    stats.add(dotGit)
  } else if (!kind.isDirectory()) return { unsupported: "a .git that is neither a file nor a directory" }
  const commonText = readKept(join(gitDir, "commondir"), pass)
  if (commonText === undefined) return undefined
  const commonDir = commonText === "-" ? gitDir : resolve(gitDir, commonText.trim())
  const reftable = cachedStat(join(commonDir, "reftable"), cache)
  if (!reftable) return undefined
  if (reftable.line !== "-") return { unsupported: "a reftable repository" }
  const head = readKept(join(gitDir, "HEAD"), pass)
  if (head === undefined || head === "-") return undefined
  const ref = /^ref: (refs\/heads\/\S+)\s*$/.exec(head)?.[1]
  if (ref) {
    const target = readKept(join(commonDir, ref), pass)
    if (target === undefined) return undefined
    if (target.startsWith("ref:")) return { unsupported: "a symbolic branch ref" }
    reads.add(join(commonDir, ref))
    stats.add(join(commonDir, ref))
  } else if (!/^[0-9a-f]{40,64}\s*$/.test(head)) return { unsupported: "a HEAD that is neither a branch nor a commit" }
  reads.add(join(gitDir, "HEAD"))
  for (const path of [join(gitDir, "HEAD"), join(gitDir, "index"), join(gitDir, "config.worktree"), join(gitDir, "locked"), join(commonDir, "packed-refs"), join(commonDir, "config"), join(commonDir, "info", "exclude"), join(commonDir, "info", "attributes"), join(commonDir, "worktrees")]) stats.add(path)
  const store = storeExcludePaths(scope).map((rel) => join(scope, rel))
  const ignored = detail.ignoredDirs ? new Set(detail.ignoredDirs.map((rel) => join(top, rel))) : hint!.ignored
  const dirs = new Set<string>([scope])
  for (const rel of [...detail.tracked, ...detail.untracked]) {
    const path = join(top, rel)
    stats.add(path)
    for (let dir = dirname(path); dir.length > scope.length && !dirs.has(dir); dir = dirname(dir)) dirs.add(dir)
    if (stats.size + dirs.size > PROBE_MAX_PATHS) return TOO_MANY
  }
  // Every directory git would look in, at any depth: all but .git, a nested repository, a store root and a directory ignored by its own
  // pattern. A directory that holds only ignored files, or nothing yet, is walked too, so a file added anywhere below is seen.
  // Every .gitignore and .gitattributes git may read is stat'd, an ignored or untracked one too, so an edit in place is seen.
  const sources = (dir: string, has: (path: string) => boolean) => {
    for (const name of [".gitattributes", ".gitignore"]) if (has(join(dir, name))) stats.add(join(dir, name))
  }
  for (let dir = dirname(scope); dir.length >= top.length; dir = dirname(dir)) sources(dir, existsSync)
  const walk = [scope]
  const seen = new Set(walk)
  for (let i = 0; i < walk.length; i++) {
    const dir = walk[i]!
    const was = hint?.lines.get(dir)
    let read = cachedStat(dir, cache, was)
    // A directory whose stat is the last probe's has the same names: its subdirectories are the ones the last walk took.
    let subdirs = read && !read.entries && read.line === was ? hint!.children.get(dir) ?? [] : undefined
    if (!subdirs) {
      if (!read?.entries) {
        read = statOf(dir)
        if (!read?.entries) return undefined
        cache.set(dir, read)
      }
      // A nested repository is git's untracked "dir/" entry, stat'd as such; the walk does not go in.
      if (i > 0 && read.entries.some((e) => e.name === ".git")) continue
      subdirs = read.entries.filter((e) => e.isDirectory() && e.name !== ".git").map((e) => join(dir, e.name))
      const names = new Set(read.entries.map((e) => e.name))
      sources(dir, (path) => names.has(basename(path)))
    } else sources(dir, (path) => hint!.known.has(path))
    // A directory the last probe did not walk may be ignored: git's listing says.
    if (!detail.ignoredDirs && !hint!.dirs.has(dir)) return "unknown"
    dirs.add(dir)
    for (const child of subdirs) {
      if (seen.has(child) || ignored.has(child) || store.some((root) => child === root || child.startsWith(`${root}/`))) continue
      seen.add(child)
      walk.push(child)
    }
    if (stats.size + dirs.size > PROBE_MAX_PATHS) return TOO_MANY
  }
  for (const dir of dirs) {
    if (!seen.has(dir)) sources(dir, existsSync)
    stats.add(dir)
  }
  return stats.size <= PROBE_MAX_PATHS ? { gitDir, commonDir } : TOO_MANY
}

/** T342: a repository the probe cannot stand in for, recorded for the run so later calls measure with git alone (see `ProbeSlot`). */
type Unsupported = { unsupported: string }
const TOO_MANY: Unsupported = { unsupported: `more than ${PROBE_MAX_PATHS} paths` }
const isUnsupported = (value: unknown): value is Unsupported => typeof value === "object" && value !== null && "unsupported" in value

/** The paths the tracked listing depends on besides HEAD's text (in `reads`): the index and the refs a HEAD may resolve through. */
const listingDeps = (tree: { gitDir: string; commonDir: string }) => [join(tree.gitDir, "index"), join(tree.commonDir, "packed-refs")]

/** The paths that decide where cwd's work tree is, besides HEAD: the .git file when it is one, and the configs (core.worktree, core.bare). */
function headDeps(top: string, tree: { gitDir: string; commonDir: string }): string[] {
  const dotGit = join(top, ".git")
  return [...(tree.gitDir === dotGit ? [] : [dotGit]), join(tree.commonDir, "config"), join(tree.gitDir, "config.worktree")]
}

/** T342: what `rev-parse HEAD` prints, from a probe's git directory, while what decides where the work tree is reads as it did: the
 *  commit HEAD names directly, or through a loose branch ref; undefined (rev-parse runs) for anything else, such as a packed ref. */
function knownHead(probe: SavedProbe | undefined, cache: ReadCache): string | undefined {
  try {
    const known = probe?.git
    if (!probe || !known || !Array.isArray(known.deps) || known.deps.length !== known.lines?.length) return undefined
    if (known.deps.some((path, i) => !known.lines[i] || cachedStat(path, cache)?.line !== known.lines[i])) return undefined
    const dotGit = lstatSync(join(probe.top, ".git"))
    if (known.file ? !dotGit.isFile() : !dotGit.isDirectory()) return undefined
    const head = readFileSync(join(known.dir, "HEAD"), "utf8")
    const ref = /^ref: (refs\/heads\/\S+)\s*$/.exec(head)?.[1]
    const commit = (ref ? readOf(join(known.common, ref)) : head)?.trim()
    return commit && /^[0-9a-f]{40}$/.test(commit) ? `${commit}\n` : undefined
  } catch {
    return undefined
  }
}

/** T342: whether the last probe's tracked listing still holds: the index, `packed-refs`, HEAD and its ref read as they did (the listing
 *  depends on nothing else). Reads only what a probe read from disk holds before it is completed. */
function listingKnown(last: SavedProbe | undefined, cache: ReadCache): boolean {
  try {
    const listing = last?.listing
    if (!last || !listing || !Array.isArray(listing.deps) || listing.deps.length !== listing.lines?.length) return false
    if (listing.deps.some((path, i) => !listing.lines[i] || cachedStat(probePath(last, path), cache)?.line !== listing.lines[i])) return false
    return !last.reads.some((path, i) => readOf(probePath(last, path)) !== last.texts[i])
  } catch {
    return false
  }
}

/** The last probe's tracked listing (see `listingKnown`); undefined when it cannot be read. */
function listingOf(last: SavedProbe): { paths: string[]; heads: string[] } | undefined {
  try {
    completeProbe(last)
    const heads = last.listing?.heads
    if (!Array.isArray(heads) || heads.length > last.stats.length) return undefined
    return { paths: last.stats.slice(0, heads.length), heads: [...heads] }
  } catch {
    return undefined
  }
}

/** T342: a probe as its file holds it: two JSON lines, the second the tracked files' stats, lines and heads, so a call that misses on
 *  a directory, a git file or a config never parses them. */
export function serializeProbe(probe: SavedProbe): string {
  if (typeof probe.rest === "string") {
    const { rest, ...head } = probe
    return `${JSON.stringify(head)}\n${rest}`
  }
  const n = Math.max(probe.own, probe.listing?.heads.length ?? 0)
  const head = { ...probe, stats: probe.stats.slice(n), lines: probe.lines.slice(n), split: n, base: probe.base && { ...probe.base, heads: [] }, listing: probe.listing && { ...probe.listing, heads: [] } }
  const rest = { stats: probe.stats.slice(0, n), lines: probe.lines.slice(0, n), heads: probe.base?.heads, listing: probe.listing?.heads }
  return `${JSON.stringify(head)}\n${JSON.stringify(rest)}`
}

/** A probe file's first line, the rest kept as text until `completeProbe`; undefined when it is not one. */
export function parseProbe(text: string): SavedProbe | undefined {
  const nl = text.indexOf("\n")
  if (nl === -1) return undefined
  const probe = JSON.parse(text.slice(0, nl)) as SavedProbe
  if (!probe || typeof probe !== "object" || !Array.isArray(probe.stats) || !Array.isArray(probe.lines)) return undefined
  probe.rest = text.slice(nl + 1)
  return probe
}

/** Puts a parsed probe's tracked files back in front of its stats; throws when they are malformed. */
function completeProbe(probe: SavedProbe): void {
  if (typeof probe.rest !== "string") return
  const rest = JSON.parse(probe.rest) as { stats?: unknown; lines?: unknown; heads?: string[]; listing?: string[] }
  if (!Array.isArray(rest.stats) || !Array.isArray(rest.lines) || rest.stats.length !== rest.lines.length || rest.stats.length !== probe.split) throw new Error("malformed probe")
  probe.stats = [...(rest.stats as string[]), ...probe.stats]
  probe.lines = [...(rest.lines as string[]), ...probe.lines]
  if (probe.base) probe.base.heads = rest.heads ?? []
  if (probe.listing) probe.listing.heads = rest.listing ?? []
  delete probe.rest
  delete probe.split
}

/** Attributes under which git's blob may differ from a file's raw bytes. */
const CONVERTING_ATTRIBUTES = ["text", "eol", "crlf", "filter", "ident", "working-tree-encoding"]
/** Settings git reads as false. */
const gitFalse = (value: string | undefined) => value !== undefined && /^(false|no|off|0|)$/i.test(value.trim())

/** T342: git's effective config in `dir` and the files it read; `Unsupported` for a setting under which git may convert blobs. */
type ConfigFacts = { files: string[]; worktreeConfig: boolean; relativeAttrs?: string; attrTree?: boolean }
async function configFacts(dir: string, env: GitEnv | undefined): Promise<ConfigFacts | Unsupported> {
  const config = await gitAsync(dir, ["config", "--list", "-z", "--show-origin", "--show-scope"], env)
  if (!config.ok) return { unsupported: "a config or attributes git could not list" }
  const values = new Map<string, string | undefined>()
  const files = new Set<string>()
  const fields = config.out.split("\0")
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const origin = fields[i + 1]!
    if (origin.startsWith("file:")) files.add(resolve(dir, origin.slice(5)))
    if (fields[i] === "system" && origin.startsWith("file:")) files.add(join(dirname(resolve(dir, origin.slice(5))), "gitattributes"))
    const entry = fields[i + 2]!
    const cut = entry.indexOf("\n")
    values.set((cut < 0 ? entry : entry.slice(0, cut)).toLowerCase(), cut < 0 ? undefined : entry.slice(cut + 1))
  }
  // Any value but false (true, input, a bare key) converts line endings.
  if (values.has("core.autocrlf") && !gitFalse(values.get("core.autocrlf"))) return { unsupported: "core.autocrlf" }
  if (gitFalse(values.get("core.filemode"))) return { unsupported: "core.fileMode=false" }
  if (gitFalse(values.get("core.symlinks"))) return { unsupported: "core.symlinks=false" }
  const format = values.get("extensions.objectformat")
  if (format !== undefined && format.trim().toLowerCase() !== "sha1") return { unsupported: `an object format of ${format}` }
  // T379 round 2: includes (includeIf onbranch/gitdir) and per-worktree config can differ per worktree; fall back to git.
  if ([...values.keys()].some((key) => key === "include.path" || key.startsWith("includeif.") || (key === "extensions.worktreeconfig" && !gitFalse(values.get(key))))) {
    return { unsupported: "a config with includes or per-worktree config" }
  }
  let relativeAttrs: string | undefined
  for (const key of ["core.attributesfile", "core.excludesfile"]) {
    const value = values.get(key)
    if (!value) continue
    const expanded = value.replace(/^~(?=\/)/, (env ?? process.env).HOME ?? "~")
    files.add(resolve(dir, expanded))
    // T379 round 3: a relative core.attributesFile is resolved in each worktree, not only in the main tree.
    if (key === "core.attributesfile" && !expanded.startsWith("/") && !expanded.startsWith("~")) relativeAttrs = expanded
  }
  return {
    files: [...files],
    worktreeConfig: values.has("extensions.worktreeconfig") && !gitFalse(values.get("extensions.worktreeconfig")),
    ...(relativeAttrs ? { relativeAttrs } : {}),
    // T383: attr.tree names a tree per worktree (e.g. HEAD), so its attributes cannot be shared.
    ...(values.has("attr.tree") ? { attrTree: true } : {}),
  }
}

/** T342: whether any tracked path has an attribute under which git's blob may differ from its raw bytes. */
async function attrsOk(dir: string, tracked: string[], env: GitEnv | undefined): Promise<Unsupported | undefined> {
  if (!tracked.length) return undefined
  const attrs = await gitAsync(dir, ["check-attr", "-z", "--stdin", ...CONVERTING_ATTRIBUTES], env, tracked.map((path) => `${path}\0`).join(""))
  if (!attrs.ok) return { unsupported: "a config or attributes git could not list" }
  const out = attrs.out.split("\0")
  for (let i = 0; i + 2 < out.length; i += 3) if (out[i + 2] !== "unspecified" && out[i + 2] !== "unset") return { unsupported: `the ${out[i + 1]} attribute on ${out[i]}` }
  return undefined
}

/** T379: whether git converts anything in any worktree of the probe, asked once for configs and attributes shared by all the
 *  worktrees (a repository with no per-worktree attributes or config.worktree) instead of two git processes per worktree. */
async function conversionAnswers(top: string, self: TreeDetail, trees: { path: string; detail: TreeDetail }[], env: GitEnv | undefined, pass: Pass): Promise<{ files: string[] }[] | Unsupported> {
  // Any .gitattributes file in a worktree, even an ignored one or one deleted from disk but still in the index, can
  // change its conversion rules; a relative core.attributesFile is also per-worktree.
  const treeHasAttrs = (path: string, detail: TreeDetail) => {
    if ((detail.tracked ?? []).some((rel) => basename(rel) === ".gitattributes")) return true
    const dirs = new Set<string>([path])
    for (const rel of detail.tracked ?? []) for (let d = dirname(rel); d !== "." && d !== ""; d = dirname(d)) dirs.add(join(path, d))
    return [...dirs].some((dir) => existsSync(join(dir, ".gitattributes")))
  }
  const treeAttrs = treeHasAttrs(top, self) || trees.some(({ path, detail }) => treeHasAttrs(path, detail))
  // T381: with no worktree's own .gitattributes, the shared answer is kept for these paths (see the T381 rule) while the config files
  // git read and every attributes file it may read read the same: the repository's info/attributes, the user's default attributes
  // file and the configs git named (which hold core.attributesFile and the system attributes beside the system config). It is kept
  // only when the config named no relative core.attributesFile (that is per worktree) and no attr.tree (attributes from a tree); an
  // unchanged config still names neither.
  let id: string | undefined
  if (!treeAttrs) {
    const union = new Set<string>()
    for (const path of self.tracked ?? []) union.add(path)
    for (const { detail } of trees) for (const path of detail.tracked ?? []) union.add(path)
    const base = memoId("conversion", top, env)
    id = base && `${base}\0${createHash("sha256").update([...union].sort().join("\0")).digest("hex")}`
    const kept = keptOutput(id, pass)
    if (kept !== undefined) return [{ files: JSON.parse(kept) as string[] }]
  }
  // The real git and common directories as they were before git ran (see `before`).
  const preDirs = id === undefined ? undefined : gitDirsOf(top, pass)
  const preReals = preDirs && [preDirs.gitDir, preDirs.commonDir].map(realOrMissing)
  const preAncestry = preDirs && ancestries([preDirs.gitDir, preDirs.commonDir])
  const root = await configFacts(top, env)
  if (isUnsupported(root)) return root
  const perTreeAttrs = Boolean(root.relativeAttrs || root.attrTree) || treeAttrs
  if (!perTreeAttrs) {
    // No worktree has its own .gitattributes: the shared/global attributes rules decide every path, so one check-attr over all paths.
    const union = new Set<string>()
    for (const path of self.tracked ?? []) union.add(path)
    for (const { detail } of trees) for (const path of detail.tracked ?? []) union.add(path)
    const bad = await attrsOk(top, [...union], env)
    if (bad) return bad
    const dirs = gitDirsOf(top, pass)
    const vars = env ?? process.env
    const xdg = vars.XDG_CONFIG_HOME || (vars.HOME ? join(vars.HOME, ".config") : undefined)
    const system = systemConfig(env)
    const paths = dirs && system && [...dirs.paths, ...root.files, ...userConfigs(env), ...(xdg ? [join(xdg, "git", "attributes")] : []), join(dirs.commonDir, "info", "attributes"), join(dirs.commonDir, "config"), join(dirs.gitDir, "config.worktree"), system, join(dirname(system), "gitattributes")]
    // The config files git named are known only after it ran; they are stat'd now and kept only when settled and unchanged after.
    const taken = paths && preReals && !includesConfig([join(dirs.commonDir, "config"), join(dirs.gitDir, "config.worktree"), ...userConfigs(env), system], pass) ? before({ paths, reals: [dirs.gitDir, dirs.commonDir] }, pass) : undefined
    const inputs = taken && preReals && preAncestry ? { ...taken, resolved: preReals, ancestry: preAncestry } : undefined
    keepOutput(id, inputs, JSON.stringify(root.files), pass)
    return [{ files: root.files }]
  }
  // Per-worktree attributes can differ: check every worktree against its own attributes files (never shared), in parallel
  // as main did (T383: sequential check-attr calls cost the probe build on many worktrees).
  const files = new Set(root.files)
  if (root.relativeAttrs) for (const { path } of trees) files.add(resolve(path, root.relativeAttrs))
  const checks = await Promise.all([
    attrsOk(top, self.tracked ?? [], env),
    ...trees.map(({ path, detail }) => attrsOk(path, detail.tracked ?? [], env)),
  ])
  let bad: Unsupported | undefined
  for (const result of checks) if (result) { bad = result; break }
  if (bad) return bad
  return [{ files: [...files] }]
}

/** T381: the linked worktrees' probe paths and reads, walked into sets of their own; `stop` holds what takeProbe answers when one cannot
 *  be probed (undefined: not now). Every read goes through the call's cache, so walking them before cwd's own tree changes nothing. */
type LinkedProbe = { stats: Set<string>; reads: Set<string>; stop?: { value: Unsupported | undefined } }
function linkedProbe(trees: { path: string; detail: TreeDetail }[], pass: Pass): LinkedProbe {
  const out: LinkedProbe = { stats: new Set(), reads: new Set() }
  try {
    for (const { path, detail } of trees) {
      const other = probeTree(path, path, detail, out.stats, out.reads, pass)
      if (!other || other === "unknown" || isUnsupported(other)) {
        out.stop = { value: other === "unknown" ? undefined : other }
        break
      }
    }
  } catch {
    out.stop = { value: undefined }
  }
  return out
}

/** A measured fingerprint's probe, kept when every path in it is older than the git calls (minus the racy window), or is a derivable
 *  tracked file of cwd's tree (kept unread); `Unsupported` for a repository it cannot stand in for (a setting or attribute under which
 *  git's blob may differ from the raw bytes, a submodule, a reftable or symbolic ref, a bare worktree, too many paths); undefined when it
 *  cannot be taken now. */
async function takeProbe(key: string, fp: string, started: number, cwd: string, top: string, head: string, self: TreeDetail, worktrees: WorktreeDetail, env: GitEnv | undefined, pass: Pass, last: SavedProbe | undefined, early?: LinkedProbe): Promise<SavedProbe | Unsupported | undefined> {
  const { cache } = pass
  try {
    if (!worktrees.trees) return { unsupported: "a worktree list without a path" }
    if (self.gitlink || worktrees.trees.some((tree) => tree.detail.gitlink)) return { unsupported: "a submodule" }
    if (!self.tracked || !self.heads || worktrees.trees.some((tree) => !tree.detail.tracked)) return { unsupported: "a tracked listing git could not give" }
    // T342/T379 round 2: git answers whether it converts, before any probe walk (so an unreadable directory does not skip it); shared
    // only when config and attributes are identical across the worktrees and no conversion applies.
    const answers = await conversionAnswers(top, self, worktrees.trees, env, pass)
    if (isUnsupported(answers)) return answers
    const stats = new Set<string>()
    const reads = new Set<string>()
    for (const rel of self.tracked) stats.add(join(top, rel))
    const own = stats.size
    const hint = self.ignoredDirs ? undefined : ignoredHint(last, top, self, cache)
    let mine = probeTree(top, cwd, self, stats, reads, pass, hint)
    if (mine === "unknown" || (!mine && !self.ignoredDirs)) {
      // The hint did not cover the tree: git lists its ignored directories, and the walk starts again.
      self.ignoredDirs = await ignoredListing(cwd, env)
      stats.clear()
      reads.clear()
      for (const rel of self.tracked) stats.add(join(top, rel))
      mine = probeTree(top, cwd, self, stats, reads, pass)
    }
    if (!mine || mine === "unknown" || isUnsupported(mine)) return mine === "unknown" ? undefined : mine
    const ignored = self.ignoredDirs ?? [...hint!.ignored].map((path) => path.slice(top.length + 1))
    // The linked worktrees' paths come after cwd's own, in the order a walk of them added them (`linkedProbe`, often walked already
    // while git measured cwd's tree); a path both name keeps its first place.
    const linked = early ?? linkedProbe(worktrees.trees, pass)
    if (linked.stop) return linked.stop.value
    for (const path of linked.stats) stats.add(path)
    for (const path of linked.reads) reads.add(path)
    if (stats.size > PROBE_MAX_PATHS) return TOO_MANY
    const vars = env ?? process.env
    const config = vars.XDG_CONFIG_HOME || (vars.HOME ? join(vars.HOME, ".config") : undefined)
    // Every config file git read, and the user and system ignore and attributes files, so an edit to any of them misses the probe.
    for (const answer of answers) for (const path of (answer as { files: string[] }).files) stats.add(path)
    for (const path of [join(mine.commonDir, "config"), join(mine.gitDir, "config.worktree")]) stats.add(path)
    if (vars.HOME) stats.add(join(vars.HOME, ".gitconfig"))
    if (config) for (const name of ["config", "ignore", "attributes"]) stats.add(join(config, "git", name))
    const heads = self.heads
    const paths = [...stats]
    const read = readProbe(paths, [...reads], pass)
    if (!read) return undefined
    const limit = racyLimit(started, read.whole)
    for (let i = 0; i < paths.length; i++) {
      if (read.newest[i]! < limit) continue
      if (i >= own || !heads[i]) return undefined
      read.lines[i] = ""
    }
    const relative = (path: string) => (path.startsWith(`${top}/`) ? path.slice(top.length + 1) : path)
    const deps = headDeps(top, mine)
    return {
      key,
      fp,
      at: Date.now(),
      hits: 0,
      top,
      stats: paths.map(relative),
      lines: read.lines,
      reads: [...reads].map(relative),
      texts: read.texts,
      own,
      ignored,
      untracked: self.untracked.slice(0, 500),
      git: { dir: mine.gitDir, common: mine.commonDir, file: deps[0] === join(top, ".git"), deps, lines: deps.map((path) => read.lines[paths.indexOf(path)] ?? "") },
      listing: { heads, deps: listingDeps(mine).map(relative), lines: listingDeps(mine).map((path) => read.lines[paths.indexOf(path)] ?? "") },
      base: { heads, changed: Object.fromEntries(self.changed), contents: self.contents, head, worktrees: worktrees.text },
    }
  } catch {
    // Any probe we cannot build is doubt: the next call runs git.
    return undefined
  }
}

const fingerprintOf = (head: string, tree: string, worktrees: string) => createHash("sha256").update(head).update(tree).update(worktrees).digest("hex").slice(0, 20)

/** The fingerprint the slot's probe gives now: the stored one when the probe reads the same, a derived one when only derivable tracked
 *  files moved; undefined (run git) otherwise. Every path but cwd's own tracked files is read first, so one that moved leaves the call to
 *  git before the rest is read; what it read stays in `cache`. Updates the probe it answered from. */
function probedFingerprint(slot: ProbeSlot, key: string, started: number, cache: ReadCache, hit?: (saved: SavedProbe, tree: string) => void): string | undefined {
  try {
    const saved = slot.probe
    if (!saved || saved.key !== key || saved.fp !== slot.fingerprint || !(Date.now() - saved.at < PROBE_MAX_AGE_MS) || !(saved.hits < PROBE_MAX_HITS)) return undefined
    if (saved.lines.length !== saved.stats.length || saved.texts.length !== saved.reads.length) return undefined
    if (saved.reads.some((path, i) => readOf(probePath(saved, path)) !== saved.texts[i])) return undefined
    // A probe read from disk is checked on its other paths, directories first, before its tracked files are parsed.
    if (typeof saved.rest === "string") {
      for (const dirs of [true, false])
        for (let i = 0; i < saved.stats.length; i++) {
          if (saved.lines[i]!.includes("/") !== dirs) continue
          const s = cachedStat(probePath(saved, saved.stats[i]!), cache, saved.lines[i])
          if (!s || !sameLine(s.line, saved.lines[i]!)) return undefined
        }
      completeProbe(saved)
    }
    if (saved.lines.length !== saved.stats.length || !Array.isArray(saved.untracked) || untrackedContents(saved.top, saved.untracked) !== saved.base?.contents) return undefined
    const stats = saved.stats.map((path) => probePath(saved, path))
    const read: ProbeRead = { lines: [], newest: [], texts: saved.texts, whole: false }
    // Directories first: a new or removed file moves one, so a miss is found before the files are read.
    const order: number[] = []
    for (let i = saved.own; i < stats.length; i++) if (saved.lines[i]!.includes("/")) order.push(i)
    for (let i = saved.own; i < stats.length; i++) if (!saved.lines[i]!.includes("/")) order.push(i)
    for (let i = 0; i < saved.own; i++) order.push(i)
    for (const i of order) {
      const s = cachedStat(stats[i]!, cache, saved.lines[i])
      if (!s || (i >= saved.own && !sameLine(s.line, saved.lines[i]!))) return undefined
      read.lines[i] = s.line
      read.newest[i] = s.newest
      read.whole ||= s.whole
    }
    const limit = racyLimit(started, read.whole)
    // A directory whose names stayed while its stat moved keeps its new stat line once it is old enough, so it is not read again.
    const refresh = (lines: string[]) => {
      for (let i = saved.own; i < stats.length; i++) if (read.lines[i] !== lines[i] && read.newest[i]! < limit) lines[i] = read.lines[i]!
    }
    const moved: number[] = []
    for (let i = 0; i < saved.own; i++) if (read.lines[i] !== saved.lines[i]) moved.push(i)
    if (!moved.length) {
      refresh(saved.lines)
      saved.hits++
      return saved.fp
    }
    const base = saved.base
    if (!base || moved.length > PROBE_MAX_DERIVED) return undefined
    const changed = { ...base.changed }
    const lines = [...saved.lines]
    for (const i of moved) {
      const head = base.heads[i]
      if (!head) return undefined
      const now = contentOf(stats[i]!)
      // A deletion, a mode or type change, a carriage return, or a file that moved while it was read is git's to judge.
      if (!now || now.cr || now.line.slice(0, 7) !== head.slice(0, 7) || statOf(stats[i]!)?.line !== read.lines[i]) return undefined
      const rel = saved.stats[i]!
      if (now.line === head) delete changed[rel]
      else changed[rel] = now.line
      lines[i] = read.newest[i]! < limit ? read.lines[i]! : ""
    }
    const tree = createHash("sha256").update(changedText(Object.entries(changed))).update(base.contents).digest("hex").slice(0, 20)
    saved.fp = fingerprintOf(base.head, tree, base.worktrees)
    refresh(lines)
    saved.lines = lines
    base.changed = changed
    saved.hits++
    hit?.(saved, tree)
    return saved.fp
  } catch {
    return undefined
  }
}

/** T346: a probe hit stats every tree, so it is a full reading: the kept reads take what it answered, the measured work tree's as a
 *  measurement would (`selfHash`) and each linked worktree's from the listing the probe was taken with, all read now. */
function keepProbeHit(trees: TreeCache, saved: SavedProbe, tree: string) {
  const base = saved.base
  if (!base) return
  const at = Date.now()
  const listed = new Set<string>([saved.top])
  trees[saved.top] = { hash: selfHash(base.head, tree), at }
  for (const block of base.worktrees.split("\n\n")) {
    const lines = block.split("\n")
    const path = lines.find((line) => line.trim().startsWith("worktree "))?.trim().slice("worktree ".length)
    if (!path || path === saved.top || lines.length < 2) continue
    listed.add(path)
    trees[path] = { hash: lines.at(-1)!, at }
  }
  for (const path of Object.keys(trees)) if (!listed.has(path)) delete trees[path]
}

/** T346: the kept read of the measured work tree: its HEAD and tree hash. */
const selfHash = (head: string, tree: string) => createHash("sha256").update(head).update("\0").update(tree).digest("hex").slice(0, 20)

/** A stored probe path as an absolute path. */
const probePath = (saved: SavedProbe, path: string) => (isAbsolute(path) ? path : join(saved.top, path))

/** T289: `fingerprint` that rejects with GitOutputOverflow instead of answering undefined, for a turn that names why it could not see.
 *  `probe` (T339, T342) lets the probe kept in that slot stand in for git, and keeps the next one there; without it the call always
 *  measures with git. */
export async function measuredFingerprint(cwd: string, env?: GitEnv, options: { probe?: ProbeSlot } & WorktreeOptions = {}): Promise<string | undefined> {
  const slot = options.probe
  const key = slot ? probeKey(cwd, env) : undefined
  const started = Date.now()
  const cache: ReadCache = new Map()
  const pass: Pass = { cache, started }
  // T342: a repository the probe cannot stand in for is measured with git alone: no probe, no listings, no walk.
  let track = key !== undefined && !slot?.unsupported
  if (slot?.probe && track) {
    const probed = key === undefined ? undefined : probedFingerprint(slot, key, started, cache, options.cache && ((saved, tree) => keepProbeHit(options.cache!, saved, tree)))
    if (probed !== undefined) return probed
    // T342: a probe that missed is not rebuilt by this call, which measures as git alone (no listing, no probe): it is kept as `stale`,
    // and a later call rebuilds the probe with its hints, so a miss costs no more than the git calls. That is the next call, unless the
    // probe missed before it was ever used (a rebuild that was wasted) and the caller counts turns: then the rebuild waits 1, 2, 4, then
    // at most 8 turns.
    const missed = slot.probe
    const backoff = missed.hits > 0 ? 0 : Math.min(Math.max(1, (missed.backoff ?? 0) * 2), PROBE_MAX_BACKOFF)
    slot.wait = { backoff, until: (slot.turn ?? 0) + backoff }
    slot.stale = missed
    delete slot.probe
    track = false
  } else if (probeWaits(slot?.wait, slot?.turn)) track = false
  const hints = slot?.stale
  const last = track && key !== undefined && hints?.key === key ? hints : undefined
  // One rev-parse prints inside-work-tree, root and HEAD a line each; it stops at the first failing option, so fewer than three lines falls back.
  // T330: the status and the worktree listing start with it, not after it (they read nothing it prints but the root, which they await);
  // outside a work tree their answers are dropped, as before, and a rejection is never raised.
  // T342: a probe (or the one that missed) whose work tree has not moved answers what HEAD is without the rev-parse (see `knownHead`).
  const head = key !== undefined && hints?.key === key ? knownHead(hints, cache) : undefined
  // T381: else what rev-parse printed, while what decides it reads the same (`headInputs`, see the T381 rule).
  const revParse = () => {
    const revId = memoId("rev-parse", cwd, env)
    const kept = keptOutput(revId, pass)
    if (kept !== undefined) return Promise.resolve({ ok: true, out: kept, code: 0 })
    const pre = revId === undefined ? undefined : before(headInputs(cwd, env, pass), pass)
    return gitAsync(cwd, ["rev-parse", "--is-inside-work-tree", "--show-toplevel", "HEAD"], env).then((r) => {
      if (r.ok) keepOutput(revId, pre, r.out, pass)
      return r
    })
  }
  const probe = head !== undefined ? Promise.resolve({ head, top: hints!.top as string | undefined }) : revParse().then(({ out }) => {
    const lines = out.split("\n")
    if (lines[0]?.trim() !== "true") return undefined
    lines.pop()
    const head = lines.length >= 3 ? `${lines.pop()}\n` : undefined
    return { head, top: lines.length >= 2 ? lines.slice(1).join("\n").trim() : undefined }
  })
  // Handlers are attached at creation, so an overflow that lands before the probe answers is raised by the await below (or dropped
  // outside a work tree, as before), never as an unhandled rejection. Outside a work tree or in a bare repository this spawns more
  // git processes than it needs; they run together, so the call takes no longer.
  // T342: a last probe that kept the ignored directories lets the measurement skip git's listing of them (see `ignoredHint`).
  // So does one whose index and HEAD read the same for its tracked listing (see `knownListing`).
  const tree = treeDetail(cwd, probe.then((p) => p?.top ?? cwd, () => cwd), env, track, Array.isArray(last?.ignored), last && listingKnown(last, cache) ? () => listingOf(last) : undefined)
  tree.catch(() => {})
  // Outside a work tree the listing is given cwd as its root, so it asks git nothing more; both are settled before the call returns.
  const worktrees = worktreeDetail(cwd, 8, probe.then((p) => (p ? p.top : cwd)), env, track, options, pass)
  worktrees.catch(() => {})
  // T342: while git runs, the last probe is parsed whole and its paths are read for the next one; most of them are in it again.
  let usable = last !== undefined
  try {
    if (last) completeProbe(last)
  } catch {
    usable = false
  }
  if (last && usable)
    for (let i = 0; i < last.stats.length; i++) {
      const path = last.stats[i]
      if (typeof path !== "string") continue
      cachedStat(probePath(last, path), cache, last.lines[i])
    }
  const repo = await probe
  if (!repo) {
    await Promise.allSettled([tree, worktrees])
    return undefined
  }
  // T381: a probe will be taken from a full reading: the linked worktrees are walked for it as soon as they are read, while git may
  // still be measuring cwd's own tree.
  const early = slot && track && key !== undefined ? worktrees.then((w) => (w.trees && !w.cached.length && !w.unread.length ? linkedProbe(w.trees, pass) : undefined), () => undefined) : undefined
  const [headOut, treeOut, worktreesOut] = await Promise.all([repo.head ?? gitAsync(cwd, ["rev-parse", "HEAD"], env).then((r) => r.out), tree, worktrees])
  // T346: a worktree with no answer leaves the fingerprint unknown; one answered from the cache keeps no probe (the next call reads it).
  const partial = worktreesOut.cached.length + worktreesOut.unread.length > 0
  if (options.cache) {
    // The work tree measured itself is read every call: kept too, so its own move is seen while a linked worktree is still unread.
    const own = selfHash(headOut, treeOut.hash)
    const known = options.cache[worktreesOut.self]
    const moved = known && known.hash !== own ? [...worktreesOut.moved, worktreesOut.self] : worktreesOut.moved
    options.cache[worktreesOut.self] = { hash: own, at: Date.now() }
    options.onReading?.({ cached: worktreesOut.cached, unread: worktreesOut.unread, moved })
  }
  // A partial measurement takes no probe, but one already over the probe's path bound records why, so later calls stop listing for one.
  const paths = (detail: TreeDetail) => (detail.tracked?.length ?? 0) + detail.untracked.length
  if (partial && slot && track && paths(treeOut) + (worktreesOut.trees ?? []).reduce((sum, tree) => sum + paths(tree.detail), 0) > PROBE_MAX_PATHS) {
    slot.unsupported = TOO_MANY.unsupported
    delete slot.probe
    delete slot.stale
    delete slot.wait
  }
  if (worktreesOut.unread.length) return undefined
  const fp = fingerprintOf(headOut, treeOut.hash, worktreesOut.text)
  if (slot && track && key !== undefined && repo.top !== undefined && !partial) {
    const saved = await takeProbe(key, fp, started, cwd, repo.top, headOut, treeOut, worktreesOut, env, pass, usable ? last : undefined, await early)
    if (isUnsupported(saved)) {
      slot.unsupported = saved.unsupported
      delete slot.probe
      delete slot.stale
      delete slot.wait
      // This measurement did not let git refresh: where git converts, a path it listed may be a stat-only change, so measure again as
      // every later call does. Once per run, and only with a path listed.
      if (treeOut.changed.size > 0 || worktreesOut.trees?.some((tree) => tree.detail.changed.size > 0)) return measuredFingerprint(cwd, env, options)
    } else if (saved) {
      if (slot.wait?.backoff) saved.backoff = slot.wait.backoff
      delete slot.wait
      slot.probe = saved
      delete slot.stale
    }
  }
  return fp
}

/** A bounded, host-computed git history digest: the verifier has no shell, so the host supplies commit history for it to judge. */
export async function gitDigest(cwd: string, limit = 20): Promise<string> {
  if (!isRepo(cwd)) return "(not a git repository)"
  const head = git(cwd, ["rev-parse", "HEAD"]).out.trim()
  const branch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).out.trim()
  const log = git(cwd, ["log", "-n", String(limit), "--no-color", "--pretty=format:%h %ad %s", "--date=short"]).out.trim()
  const trees = await worktreeSignature(cwd).catch((error: unknown) => {
    if (error instanceof GitOutputOverflow) return `(unknown: ${error.message})`
    throw error
  })
  return [`HEAD ${head}`, `branch ${branch}`, log, trees ? `linked worktrees:\n${trees}` : ""].filter(Boolean).join("\n")
}

/** The blob id of `path` at `commit` (undefined when absent), read as "commit:./path" because a bare "commit:path" is git-root-relative. */
export const blobAt = (cwd: string, commit: string, path: string): string | undefined => {
  if (path.startsWith("-") || commit.startsWith("-")) return undefined
  const r = git(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${commit}:./${path}`])
  return r.ok ? r.out.trim() || undefined : undefined
}

/** T193: the blob id the working copy of `path` would have, or undefined when it is missing. */
export const worktreeBlob = (cwd: string, path: string, env?: GitEnv): string | undefined => {
  if (path.startsWith("-") || !existsSync(join(cwd, path))) return undefined
  const r = git(cwd, ["hash-object", "--", path], env)
  return r.ok ? r.out.trim() || undefined : undefined
}

/** Files that differ between two commits, project-relative via `--relative` (the protect globs' base), dropping files outside the project. */
export function filesBetween(cwd: string, from: string, to: string): string[] | undefined {
  if (from.startsWith("-") || to.startsWith("-")) return undefined
  const r = git(cwd, ["diff", "--name-only", "--relative", "--end-of-options", from, to, "--"])
  return r.ok ? r.out.split("\n").filter(Boolean) : undefined
}

/** The commits in `from..to` (newest first) with author, subject, raw trailers and project-relative files touched. A merge is diffed
 *  against EACH parent (`-m`), so an evil merge's paths are listed; undefined when git fails: the range is unknown, never empty. */
export type RangeCommit = { sha: string; author: string; subject: string; trailers: string; paths: string[] }
export function rangeCommits(cwd: string, from: string, to: string, env?: GitEnv): RangeCommit[] | undefined {
  if (from.startsWith("-") || to.startsWith("-") || !isRepo(cwd, env)) return undefined
  const r = git(cwd, ["log", "--no-color", "-m", "--no-renames", "--relative", "--name-only", "--format=%x1e%H%x1f%an%x1f%s%x1f%(trailers:only,unfold)%x1d", "--end-of-options", `${from}..${to}`, "--"], env)
  if (!r.ok) return undefined
  const bySha = new Map<string, RangeCommit>()
  for (const chunk of r.out.split("\x1e")) {
    if (!chunk.trim()) continue
    const [head = "", files = ""] = chunk.split("\x1d")
    const [raw = "", author = "", subject = "", trailers = ""] = head.split("\x1f")
    const sha = raw.trim()
    if (!sha) continue
    const paths = files.split("\n").map((f) => f.trim()).filter(Boolean)
    const seen = bySha.get(sha)
    if (seen) seen.paths = [...new Set([...seen.paths, ...paths])]
    else bySha.set(sha, { sha, author, subject, trailers: trailers.trim(), paths })
  }
  return [...bySha.values()]
}

/** Whether `ancestor` is reachable from `descendant` (a commit is its own ancestor); undefined when git cannot tell. */
export function isAncestor(cwd: string, ancestor: string, descendant: string): boolean | undefined {
  if (ancestor.startsWith("-") || descendant.startsWith("-")) return undefined
  const r = git(cwd, ["merge-base", "--is-ancestor", "--end-of-options", ancestor, descendant])
  if (r.ok) return true
  return r.code === 1 ? false : undefined
}

/** Which of `shas` are NOT ancestors of `base` (one rev-list); undefined when git fails. */
export function notAncestors(cwd: string, shas: string[], base: string): Set<string> | undefined {
  if (!shas.length) return new Set()
  if (base.startsWith("-") || shas.some((s) => s.startsWith("-"))) return undefined
  const r = git(cwd, ["rev-list", ...shas, `^${base}`, "--"])
  if (!r.ok) return undefined
  const out = new Set(r.out.split("\n").map((s) => s.trim()).filter(Boolean))
  return new Set(shas.filter((s) => out.has(s)))
}

/** Every commit object in the repository, packed or loose, reachable or not, streamed via cat-file --batch-all-objects (cheaper than rev-list
 *  plus fsck). A commit absent from a turn's starting set was created in it; undefined (nothing credited) on failure, timeout or over `cap`. */
export function commitObjects(cwd: string, cap = 2_000_000, timeoutMs = 120_000): Promise<Set<string> | undefined> {
  return new Promise((resolve) => {
    const out = new Set<string>()
    let rest = ""
    let done = false
    const finish = (value: Set<string> | undefined) => { if (!done) { done = true; clearTimeout(timer); resolve(value) } }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn("git", ["--no-replace-objects", "-c", "core.quotePath=false", "cat-file", "--batch-all-objects", "--unordered", "--batch-check=%(objecttype) %(objectname)"], { cwd, stdio: ["ignore", "pipe", "ignore"] })
    } catch {
      return resolve(undefined)
    }
    const timer = setTimeout(() => { child.kill(); finish(undefined) }, timeoutMs)
    child.on("error", () => finish(undefined))
    child.stdout!.setEncoding("utf8")
    child.stdout!.on("data", (chunk: string) => {
      const lines = (rest + chunk).split("\n")
      rest = lines.pop() ?? ""
      for (const line of lines) if (line.startsWith("commit ")) out.add(line.slice(7).trim())
      if (out.size > cap) { child.kill(); finish(undefined) }
    })
    child.on("close", (code) => {
      if (rest.startsWith("commit ")) out.add(rest.slice(7).trim())
      finish(code === 0 && out.size <= cap ? out : undefined)
    })
  })
}

/** The URL configured for `origin`, as written (url.insteadOf not applied); the GitHub proof takes only owner/repo from it. */
export function remoteUrl(cwd: string, remote = "origin"): string | undefined {
  if (remote.startsWith("-")) return undefined
  const r = git(cwd, ["config", "--get", `remote.${remote}.url`])
  return r.ok ? r.out.trim() || undefined : undefined
}


/** T197: the path of `cwd` inside its repository ("" at the top, "pkg/" in a package). */
export function showPrefix(cwd: string): string | undefined {
  const r = git(cwd, ["rev-parse", "--show-prefix"])
  return r.ok ? r.out.trim() : undefined
}

/** T197: lines added and removed in `path` between two commits. */
export function numstat(cwd: string, from: string, to: string, path: string): { added: number; removed: number } {
  if ([from, to, path].some((s) => s.startsWith("-"))) return { added: 0, removed: 0 }
  const [added = "0", removed = "0"] = git(cwd, ["diff", "--numstat", "--relative", from, to, "--", path]).out.split("\n")[0]?.split("\t") ?? []
  return { added: Number(added) || 0, removed: Number(removed) || 0 }
}

/** Files changed relative to `base` (committed, staged, unstaged and untracked),
 *  as paths relative to `cwd`: `--relative` (ls-files already is) so a project
 *  below the git root matches its globs and never sees files outside it.
 *  Only the legacy store is excluded here: `protect` and `diff` checks judge
 *  edits, not progress, so they keep seeing the resolved store. */
export function changedSince(cwd: string, base: string | undefined, env?: GitEnv): string[] {
  if (!isRepo(cwd, env)) return []
  const files = new Set<string>()
  if (base) for (const f of git(cwd, ["diff", "--name-only", "--relative", base, "--", ".", LEGACY_GOAL_STATE], env).out.split("\n")) if (f) files.add(f)
  for (const f of git(cwd, ["diff", "--name-only", "--relative", "HEAD", "--", ".", LEGACY_GOAL_STATE], env).out.split("\n")) if (f) files.add(f)
  for (const f of git(cwd, ["ls-files", "--others", "--exclude-standard", "--", ".", LEGACY_GOAL_STATE], env).out.split("\n")) if (f) files.add(f)
  return [...files].sort()
}

/** T448: which of `files` (project-relative) the commit `rev` has; undefined when git cannot say. */
export function inCommit(cwd: string, rev: string, files: readonly string[], env?: GitEnv): Set<string> | undefined {
  if (!files.length) return new Set()
  if (rev.startsWith("-")) return undefined
  const r = git(cwd, ["ls-tree", "-r", "--name-only", rev, "--", ...files.map((f) => `:(literal)${f}`)], env)
  return r.ok ? new Set(r.out.split("\n").filter(Boolean)) : undefined
}

/** T448: the untracked files of `cwd` (not ignored), project-relative, as `changedSince` lists them. */
export function untrackedFiles(cwd: string, env?: GitEnv): string[] {
  if (!isRepo(cwd, env)) return []
  return git(cwd, ["ls-files", "--others", "--exclude-standard", "--", ".", LEGACY_GOAL_STATE], env).out.split("\n").filter(Boolean)
}

/** T462: the state of the files of a checkout at one moment: its commit, and a stamp of every file that differs from it. */
export type WorkState = { head: string; open: Record<string, string> }

/** Uncommitted files as they are now; undefined when git cannot say. Ignored files and the goal store are left out. */
function openFiles(cwd: string, head: string, env?: GitEnv): string[] | undefined {
  const scope = ["--", ".", LEGACY_GOAL_STATE, ...storePathspecs(cwd)]
  const tracked = git(cwd, ["diff", "--name-only", "--no-renames", "--relative", head, ...scope], env)
  const others = git(cwd, ["ls-files", "--others", "--exclude-standard", ...scope], env)
  return tracked.ok && others.ok ? [...new Set(`${tracked.out}\n${others.out}`.split("\n").filter(Boolean))] : undefined
}

/** Size and times, then the bytes: a file is read again only when the first part differs, and one that was written anew with the same bytes did not change. */
const stampOf = (path: string, was?: string): string => {
  const s = lstatSync(path, { throwIfNoEntry: false })
  if (!s) return "gone"
  const quick = `${s.size}:${s.mtimeMs}:${s.ctimeMs}`
  if (was?.startsWith(`${quick} `)) return was
  const bytes = s.isSymbolicLink() ? readlinkSync(path) : s.isFile() && s.size <= STAMP_BYTES ? readFileSync(path) : undefined
  return `${quick} ${bytes === undefined ? quick : createHash("sha256").update(bytes).digest("hex")}`
}
/** A larger file is told apart by its size and times alone. */
const STAMP_BYTES = 64 * 1024 * 1024
const sameStamp = (a: string, b: string): boolean => a === b || (a !== "gone" && b !== "gone" && a.split(" ")[1] === b.split(" ")[1])

/** Undefined outside a git checkout; throws when there is one and git does not answer. */
export function workState(cwd: string, env?: GitEnv): WorkState | undefined {
  const failed = () => new Error(`git did not answer about ${cwd}`)
  if (!isRepo(cwd, env)) {
    if (existsSync(join(cwd, ".git"))) throw failed()
    return undefined
  }
  const named = git(cwd, ["rev-parse", "--verify", "-q", "HEAD"], env)
  // Before the first commit everything is compared with the empty tree.
  const from = named.ok || named.code !== 1 ? named : git(cwd, ["hash-object", "-t", "tree", "/dev/null"], env)
  const head = from.out.trim(), open = from.ok && head ? openFiles(cwd, head, env) : undefined
  if (!open) throw failed()
  return { head, open: Object.fromEntries(open.map((file) => [file, stampOf(join(cwd, file))])) }
}

/** The files that are not what they were at `was`, committed since or not; a commit of what already lay there changes none. Undefined when git cannot say. */
export function changedFrom(cwd: string, was: WorkState, env?: GitEnv): string[] | undefined {
  const open = openFiles(cwd, was.head, env)
  return open && [...new Set([...open, ...Object.keys(was.open)])].filter((file) => was.open[file] === undefined || !sameStamp(was.open[file]!, stampOf(join(cwd, file), was.open[file]))).sort()
}

/** Minimal glob → RegExp (supports **, *, ?). */
export function globToRegExp(glob: string): RegExp {
  let re = ""
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += glob[i + 2] === "/" ? "(?:.*/)?" : ".*"
        i += glob[i + 2] === "/" ? 2 : 1
      } else re += "[^/]*"
    } else if (c === "?") re += "[^/]"
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&")
  }
  return new RegExp(`^${re}$`)
}

export const matchesAny = (file: string, globs: readonly string[]) => globs.some((g) => globToRegExp(g.replace(/^\.\//, "")).test(file))

/** T432, T434: what one `protect` entry guards: itself, the path before a note ("src/x: do not touch"), and everything in either when it is a folder. */
const guardedBy = (entry: string): string[] =>
  (entry.includes(": ") ? [entry, entry.slice(0, entry.indexOf(": ")).trim()] : [entry]).flatMap((path) => (/[*?]/.test(path) ? [path] : [path, `${path.replace(/\/+$/, "")}/**`]))

/** Whether a contract's `protect` list covers `file`. */
export const isProtected = (file: string, protect: readonly string[]) => protect.some((entry) => matchesAny(file, guardedBy(entry)))

/** T434: the `protect` entries that match no file of the project, so they guard nothing there now. Without git only plain paths are judged. */
export function unguarded(cwd: string, protect: readonly string[], env?: GitEnv): string[] {
  if (!protect.length) return []
  const files = isRepo(cwd, env) ? git(cwd, ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "."], env) : undefined
  const listed = files?.ok ? files.out.split("\0").filter(Boolean) : undefined
  return protect.filter((entry) => {
    // An ignored file is not listed, but it is there.
    if (guardedBy(entry).some((path) => !/[*?]/.test(path) && existsSync(join(cwd, path)))) return false
    return listed ? !listed.some((file) => isProtected(file, [entry])) : !/[*?]/.test(entry)
  })
}

/** One line for whoever reads the contract; "" when every entry guards something. */
export const unguardedNote = (entries: readonly string[]): string =>
  entries.length ? `${entries.length === 1 ? "This protect entry matches" : "These protect entries match"} no file of the project, so ${entries.length === 1 ? "it guards" : "they guard"} nothing now: ${entries.map((entry) => JSON.stringify(entry)).join(", ")}. Write one path or pattern per entry, and a note only as "path: note".` : ""
