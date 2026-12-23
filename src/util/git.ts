// Worktree fingerprints: progress is measured by authoritative state change,
// not by how much the model talked.
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { CANONICAL_ARCHIVE_REL, CANONICAL_GOALS_REL, LEGACY_ARCHIVE_REL, LEGACY_GOALS_REL, goalStatePaths, resolveStoreRoots } from "../engine/store-root"

/** The legacy goal-state exclude, still used by `changedSince` so a protect/diff check keeps reporting edits made through the legacy path. */
const LEGACY_GOAL_STATE = ":(exclude).opencode/goals"

/** The resolved goal-state paths (active, archive, legacy) as project-relative POSIX paths; a config the resolver rejects falls back to the built-in roots. */
export function storeExcludePaths(cwd: string): string[] {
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

/** Non-blocking git with the sync form's argv and encoding (byte-identical fingerprints); output over the cap rejects with GitOutputOverflow. */
function gitAsync(cwd: string, args: string[], env?: GitEnv): Promise<{ ok: boolean; out: string; code: number | null }> {
  const max = 64 * 1024 * 1024
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn("git", ["--no-replace-objects", "-c", "core.quotePath=false", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"], ...envOption(env) })
    } catch {
      return resolve({ ok: false, out: "", code: null })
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
    child.on("close", (code) => (size > max ? reject(new GitOutputOverflow(`git ${args[0]} printed more than 64 MiB in ${cwd}`)) : resolve({ ok: code === 0, out: Buffer.concat(chunks).toString("utf8"), code })))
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

/** One worktree's tree state; with `track`, also its tracked paths (T339's probe set), or undefined when they cannot be probed. */
type TreeDetail = { hash: string; untracked: string[]; tracked?: string[]; ignoredDirs?: string[] }

/** `ls-files --stage -z` as paths; undefined for a gitlink (a submodule's dirty state is not a stat of one path). */
function trackedPaths(out: string): string[] | undefined {
  const paths: string[] = []
  for (const entry of out.split("\0")) {
    if (!entry) continue
    const tab = entry.indexOf("\t")
    if (tab === -1 || entry.startsWith("160000 ")) return undefined
    paths.push(entry.slice(tab + 1))
  }
  return paths
}

/** The directories `status --ignored=matching` names as ignored by their own pattern (git never looks inside them), work-tree-root relative. */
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

async function treeDetail(cwd: string, env: GitEnv | undefined, track: boolean): Promise<TreeDetail> {
  const exclude = storePathspecs(cwd)
  // T339: the tracked listing never fails the fingerprint; a listing it cannot read only means no probe.
  const listing = track ? gitAsync(cwd, ["ls-files", "--stage", "-z", "--", ".", ...exclude], env).then((r) => (r.ok ? trackedPaths(r.out) : undefined), () => undefined) : undefined
  // --no-optional-locks: this status never refreshes the index, which would leave the probe racy.
  const ignored = track ? gitAsync(cwd, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=normal", "--", ".", ...exclude], env).then((r) => (r.ok ? ignoredDirectories(r.out) : undefined), () => undefined) : undefined
  const [diff, untracked] = (await Promise.all([gitAsync(cwd, ["diff", "HEAD", "--no-color", "--", ".", ...exclude], env), gitAsync(cwd, ["ls-files", "--others", "--exclude-standard", "--", ".", ...exclude], env)])).map((r) => r.out)
  const listed = untracked.split("\n").filter(Boolean)
  const contents = listed.slice(0, 500).map((file) => {
    try {
      const stat = statSync(`${cwd}/${file}`)
      return `${file}:${stat.size}:${Math.trunc(stat.mtimeMs)}`
    } catch {
      return file
    }
  })
  const hash = createHash("sha256").update(diff).update(contents.join("\n")).digest("hex").slice(0, 20)
  const [tracked, ignoredDirs] = await Promise.all([listing, ignored])
  return { hash, untracked: listed, tracked, ignoredDirs }
}

/** Hash of one worktree's staged/unstaged diff plus untracked file sizes and mtimes, excluding every goal store root (goal-state writes are not progress). */
export async function treeState(cwd: string, env?: GitEnv): Promise<string> {
  return (await treeDetail(cwd, env, false)).hash
}

type WorktreeDetail = { text: string; trees?: { path: string; detail: TreeDetail }[] }

async function worktreeDetail(cwd: string, concurrency: number, top: string | Promise<string | undefined> | undefined, env: GitEnv | undefined, track: boolean): Promise<WorktreeDetail> {
  const listing = gitAsync(cwd, ["worktree", "list", "--porcelain"], env)
  // A listing that overflows while `top` is awaited is still raised below, by the await of `listing`, never as an unhandled rejection.
  listing.catch(() => {})
  const known = await top
  const [root, list] = await Promise.all([known === undefined ? gitAsync(cwd, ["rev-parse", "--show-toplevel"], env) : undefined, listing])
  const self = known ?? (root!.ok ? root!.out.trim() : cwd)
  const blocks = list.out.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean)
  let trees: WorktreeDetail["trees"] = []
  const signed = await mapLimit(blocks, concurrency, async (block) => {
    const lines = block.split("\n").map((line) => line.trim()).filter(Boolean)
    const path = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length)
    if (!path) {
      trees = undefined
      return block
    }
    if (path === self) return block
    const detail = await treeDetail(path, env, track)
    trees?.push({ path, detail })
    return `${block}\n${detail.hash}`
  })
  return { text: signed.join("\n\n"), trees }
}

/** HEAD/branch and dirty state of every linked worktree except cwd's (hashed by `fingerprint`): their work is invisible to the root diff,
 *  and without this uncommitted work there would not count as progress and would trip the stall auto-pause.
 *  Read `concurrency` at a time with identical output; `top` is cwd's work-tree root when the caller already has it, or a
 *  promise of it (T330: the listing starts before the caller's probe ends; undefined then asks git as if no top was passed). */
export async function worktreeSignature(cwd: string, concurrency = 8, top?: string | Promise<string | undefined>, env?: GitEnv): Promise<string> {
  return (await worktreeDetail(cwd, concurrency, top, env, false)).text
}

/** Hash of HEAD, diff, untracked files and every linked worktree's state, excluding goal state; undefined (no progress) when git output exceeds 64 MiB. */
export async function fingerprint(cwd: string): Promise<string | undefined> {
  try {
    return await measuredFingerprint(cwd)
  } catch (error) {
    if (error instanceof GitOutputOverflow) return undefined
    throw error
  }
}

// T339: a stat probe in front of the git calls, for a caller that asks for it (`probe: true`: the tick's advance check only; the engine's
// onTurnEnd, start and resume always measure with git). After a measured fingerprint, the paths that decide it are stat'd: each
// worktree's .git/HEAD and the ref it names, the index, packed-refs, the repository and user git config and ignore files, every tracked
// file in scope, every untracked file git listed, and every directory git would look in at any depth (all but .git, a nested
// repository, a store root and a directory `status --ignored=matching` names as ignored by its own pattern), so a file added anywhere,
// in an empty directory tree or beside ignored files, moves a directory mtime. The next call whose probe reads the same (inode, mode,
// size, mtime and ctime in nanoseconds, and the HEAD and ref contents) returns that fingerprint without spawning git. The probe is taken
// after the git calls and kept only when no probed path changed since about `PROBE_RACY_MS` before they started (racy git), so an edit
// during or after them is never hidden. Any doubt runs git: a probe path it cannot read, an environment that moves the repository
// (GIT_DIR and the like), a gitlink, a reftable or symbolic ref, a bare worktree, a listing it cannot read or more than
// `PROBE_MAX_PATHS` paths. Limit: a probe is reused for at most `PROBE_MAX_AGE_MS` and `PROBE_MAX_HITS` calls, then git runs again;
// inside that bound a change the probe does not stat is not seen: a system gitconfig or /etc/gitattributes, a core.excludesFile,
// core.attributesFile or include.path outside the default paths, and a filesystem whose clock is not this machine's.
const PROBE_MAX_PATHS = 4000
const PROBE_MAX_AGE_MS = 30_000
const PROBE_MAX_HITS = 20
const PROBE_RACY_MS = 50
/** A timestamp with no sub-second part suggests a whole-second filesystem: then a path must be 2 s old to be trusted. */
const PROBE_RACY_COARSE_MS = 2000
const PROBE_CACHE_SIZE = 64
type Probe = { stats: string[]; reads: string[] }
const probes = new Map<string, { probe: Probe; snapshot: string; fp: string; at: number; hits: number }>()

/** Git variables that do not change which repository, index or config git reads; any other GIT_* variable means no probe. */
const PROBE_SAFE_GIT_ENV = /^GIT_(AUTHOR_|COMMITTER_|EDITOR$|SEQUENCE_EDITOR$|PAGER$|TERMINAL_PROMPT$|ASKPASS$|SSH|MERGE_AUTOEDIT$)/

/** The probe cache key: cwd and the environment git resolves the repository, config and binary from; undefined when that cannot be probed. */
function probeKey(cwd: string, env: GitEnv | undefined): string | undefined {
  const vars = env ?? process.env
  const gitVars: string[] = []
  for (const [name, value] of Object.entries(vars)) {
    if (!name.startsWith("GIT_") || value === undefined) continue
    if (!PROBE_SAFE_GIT_ENV.test(name)) return undefined
    gitVars.push(`${name}=${value}`)
  }
  return JSON.stringify([resolve(cwd), vars.PATH ?? "", vars.HOME ?? "", vars.XDG_CONFIG_HOME ?? "", gitVars.sort()])
}

/** One path's stat line ("-" when absent); undefined when it cannot be read, which is doubt. */
function statOf(path: string): { line: string; newest: bigint; whole: boolean } | undefined {
  try {
    const s = lstatSync(path, { bigint: true })
    // Math.max takes no bigint.
    let newest = s.ctimeNs
    if (s.mtimeNs > newest) newest = s.mtimeNs
    return { line: `${s.ino}:${s.mode}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`, newest, whole: s.mtimeNs % 1_000_000_000n === 0n }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === "ENOENT" || code === "ENOTDIR" ? { line: "-", newest: 0n, whole: false } : undefined
  }
}

function readOf(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8")
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === "ENOENT" || code === "ENOTDIR" ? "-" : undefined
  }
}

/** The probe read now, with the newest timestamp it saw; undefined when any path cannot be read. */
function readProbe(probe: Probe): { snapshot: string; newest: bigint; whole: boolean } | undefined {
  const lines: string[] = []
  let newest = 0n
  let whole = false
  for (const path of probe.stats) {
    const s = statOf(path)
    if (!s) return undefined
    lines.push(s.line)
    if (s.newest > newest) newest = s.newest
    whole ||= s.whole
  }
  for (const path of probe.reads) {
    const text = readOf(path)
    if (text === undefined) return undefined
    lines.push(text)
  }
  return { snapshot: lines.join("\n"), newest, whole }
}

/** Adds one worktree's git files and tree to the probe; false when it cannot be probed. `scope` is the directory git listed from. */
function probeTree(top: string, cwd: string, detail: TreeDetail, stats: Set<string>, reads: Set<string>): boolean {
  if (!detail.tracked || !detail.ignoredDirs) return false
  // Git prints real paths (the root, and status paths under it); the walk compares against them, so it starts from cwd's real path.
  const scope = realpathSync(cwd)
  const dotGit = join(top, ".git")
  const kind = lstatSync(dotGit)
  let gitDir = dotGit
  if (kind.isFile()) {
    const pointer = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, "utf8"))
    if (!pointer) return false
    gitDir = resolve(top, pointer[1]!.trim())
    stats.add(dotGit)
  } else if (!kind.isDirectory()) return false
  const commonText = readOf(join(gitDir, "commondir"))
  if (commonText === undefined) return false
  const commonDir = commonText === "-" ? gitDir : resolve(gitDir, commonText.trim())
  if (existsSync(join(commonDir, "reftable"))) return false
  const head = readFileSync(join(gitDir, "HEAD"), "utf8")
  const ref = /^ref: (refs\/heads\/\S+)\s*$/.exec(head)?.[1]
  if (ref) {
    const target = readOf(join(commonDir, ref))
    if (target === undefined || target.startsWith("ref:")) return false
    reads.add(join(commonDir, ref))
    stats.add(join(commonDir, ref))
  } else if (!/^[0-9a-f]{40,64}\s*$/.test(head)) return false
  reads.add(join(gitDir, "HEAD"))
  for (const path of [join(gitDir, "HEAD"), join(gitDir, "index"), join(gitDir, "config.worktree"), join(gitDir, "locked"), join(commonDir, "packed-refs"), join(commonDir, "config"), join(commonDir, "info", "exclude"), join(commonDir, "worktrees")]) stats.add(path)
  const store = storeExcludePaths(scope).map((rel) => join(scope, rel))
  const ignored = new Set(detail.ignoredDirs.map((rel) => join(top, rel)))
  const skipped = (dir: string) => ignored.has(dir) || store.some((root) => dir === root || dir.startsWith(`${root}/`)) || existsSync(join(dir, ".git"))
  const dirs = new Set<string>([scope])
  for (const rel of [...detail.tracked, ...detail.untracked]) {
    const path = join(scope, rel)
    stats.add(path)
    for (let dir = dirname(path); dir.length > scope.length && !dirs.has(dir); dir = dirname(dir)) dirs.add(dir)
    if (stats.size + dirs.size > PROBE_MAX_PATHS) return false
  }
  // Every directory git would look in, at any depth: all but .git, a nested repository, a store root and a directory ignored by its own
  // pattern. A directory that holds only ignored files, or nothing yet, is walked too, so a file added anywhere below moves a mtime.
  const walk = [scope]
  const seen = new Set(walk)
  for (let i = 0; i < walk.length; i++) {
    for (const entry of readdirSync(walk[i]!, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === ".git") continue
      const child = join(walk[i]!, entry.name)
      if (seen.has(child)) continue
      seen.add(child)
      if (skipped(child)) continue
      dirs.add(child)
      walk.push(child)
    }
    if (stats.size + dirs.size > PROBE_MAX_PATHS) return false
  }
  for (const dir of dirs) stats.add(dir)
  return stats.size <= PROBE_MAX_PATHS
}

/** Keeps the probe for a measured fingerprint when every path in it is older than the git calls (minus the racy window). */
function rememberProbe(key: string, fp: string, started: number, cwd: string, top: string, self: TreeDetail, others: WorktreeDetail["trees"], env: GitEnv | undefined) {
  try {
    if (!others) return
    const stats = new Set<string>()
    const reads = new Set<string>()
    if (!probeTree(top, cwd, self, stats, reads)) return
    for (const { path, detail } of others) if (!probeTree(path, path, detail, stats, reads)) return
    const vars = env ?? process.env
    const config = vars.XDG_CONFIG_HOME || (vars.HOME ? join(vars.HOME, ".config") : undefined)
    if (vars.HOME) stats.add(join(vars.HOME, ".gitconfig"))
    if (config) for (const name of ["config", "ignore", "attributes"]) stats.add(join(config, "git", name))
    const probe = { stats: [...stats], reads: [...reads] }
    const read = readProbe(probe)
    if (!read) return
    const window = read.whole ? PROBE_RACY_COARSE_MS : PROBE_RACY_MS
    if (read.newest >= BigInt(started - window) * 1_000_000n) return
    probes.delete(key)
    if (probes.size >= PROBE_CACHE_SIZE) probes.delete(probes.keys().next().value!)
    probes.set(key, { probe, snapshot: read.snapshot, fp, at: Date.now(), hits: 0 })
  } catch {
    // Any probe we cannot build is doubt: the next call runs git.
  }
}

/** The fingerprint the last measurement left, when its probe reads the same and is within its bound; else undefined (run git). */
function probedFingerprint(key: string): string | undefined {
  const cached = probes.get(key)
  if (!cached) return undefined
  const read = Date.now() - cached.at < PROBE_MAX_AGE_MS && cached.hits < PROBE_MAX_HITS ? readProbe(cached.probe) : undefined
  if (read?.snapshot !== cached.snapshot) {
    probes.delete(key)
    return undefined
  }
  cached.hits++
  return cached.fp
}

/** T289: `fingerprint` that rejects with GitOutputOverflow instead of answering undefined, for a turn that names why it could not see.
 *  `probe` (T339) lets a stat probe stand in for git; without it the call always measures with git and leaves the probes alone. */
export async function measuredFingerprint(cwd: string, env?: GitEnv, options: { probe?: boolean } = {}): Promise<string | undefined> {
  const key = options.probe ? probeKey(cwd, env) : undefined
  const probed = key === undefined ? undefined : probedFingerprint(key)
  if (probed !== undefined) return probed
  const started = Date.now()
  const track = key !== undefined
  // One rev-parse prints inside-work-tree, root and HEAD a line each; it stops at the first failing option, so fewer than three lines falls back.
  // T330: the diff, the untracked listing and the worktree listing start with it, not after it (they read nothing it prints but the
  // root, which the worktree signature awaits); outside a work tree their answers are dropped, as before, and a rejection is never raised.
  const probe = gitAsync(cwd, ["rev-parse", "--is-inside-work-tree", "--show-toplevel", "HEAD"], env).then(({ out }) => {
    const lines = out.split("\n")
    if (lines[0]?.trim() !== "true") return undefined
    lines.pop()
    const head = lines.length >= 3 ? `${lines.pop()}\n` : undefined
    return { head, top: head === undefined ? undefined : lines.slice(1).join("\n").trim() }
  })
  // Handlers are attached at creation, so an overflow that lands before the probe answers is raised by the await below (or dropped
  // outside a work tree, as before), never as an unhandled rejection. Outside a work tree or in a bare repository this spawns four
  // git processes where it spawned one; they run together, so the call takes no longer.
  const tree = treeDetail(cwd, env, track)
  tree.catch(() => {})
  // Outside a work tree the listing is given cwd as its root, so it asks git nothing more; both are settled before the call returns.
  const worktrees = worktreeDetail(cwd, 8, probe.then((p) => (p ? p.top : cwd)), env, track)
  worktrees.catch(() => {})
  const repo = await probe
  if (!repo) {
    await Promise.allSettled([tree, worktrees])
    return undefined
  }
  const [headOut, treeOut, worktreesOut] = await Promise.all([repo.head ?? gitAsync(cwd, ["rev-parse", "HEAD"], env).then((r) => r.out), tree, worktrees])
  const fp = createHash("sha256").update(headOut).update(treeOut.hash).update(worktreesOut.text).digest("hex").slice(0, 20)
  if (key !== undefined && repo.top !== undefined) rememberProbe(key, fp, started, cwd, repo.top, treeOut, worktreesOut.trees, env)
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
export function rangeCommits(cwd: string, from: string, to: string): RangeCommit[] | undefined {
  if (from.startsWith("-") || to.startsWith("-") || !isRepo(cwd)) return undefined
  const r = git(cwd, ["log", "--no-color", "-m", "--no-renames", "--relative", "--name-only", "--format=%x1e%H%x1f%an%x1f%s%x1f%(trailers:only,unfold)%x1d", "--end-of-options", `${from}..${to}`, "--"])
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

export const matchesAny = (file: string, globs: string[]) => globs.some((g) => globToRegExp(g.replace(/^\.\//, "")).test(file))
