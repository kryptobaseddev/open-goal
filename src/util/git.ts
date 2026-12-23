// Worktree fingerprints: progress is measured by authoritative state change,
// not by how much the model talked.
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, statSync } from "node:fs"
import { join } from "node:path"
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

/** Hash of one worktree's staged/unstaged diff plus untracked file sizes and mtimes, excluding every goal store root (goal-state writes are not progress). */
export async function treeState(cwd: string, env?: GitEnv): Promise<string> {
  const exclude = storePathspecs(cwd)
  const [diff, untracked] = (await Promise.all([gitAsync(cwd, ["diff", "HEAD", "--no-color", "--", ".", ...exclude], env), gitAsync(cwd, ["ls-files", "--others", "--exclude-standard", "--", ".", ...exclude], env)])).map((r) => r.out)
  const contents = untracked
    .split("\n")
    .filter(Boolean)
    .slice(0, 500)
    .map((file) => {
      try {
        const stat = statSync(`${cwd}/${file}`)
        return `${file}:${stat.size}:${Math.trunc(stat.mtimeMs)}`
      } catch {
        return file
      }
    })
  return createHash("sha256").update(diff).update(contents.join("\n")).digest("hex").slice(0, 20)
}

/** HEAD/branch and dirty state of every linked worktree except cwd's (hashed by `fingerprint`): their work is invisible to the root diff,
 *  and without this uncommitted work there would not count as progress and would trip the stall auto-pause.
 *  Read `concurrency` at a time with identical output; `top` is cwd's work-tree root when the caller already has it, or a
 *  promise of it (T330: the listing starts before the caller's probe ends; undefined then asks git as if no top was passed). */
export async function worktreeSignature(cwd: string, concurrency = 8, top?: string | Promise<string | undefined>, env?: GitEnv): Promise<string> {
  const listing = gitAsync(cwd, ["worktree", "list", "--porcelain"], env)
  // A listing that overflows while `top` is awaited is still raised below, by the await of `listing`, never as an unhandled rejection.
  listing.catch(() => {})
  const known = await top
  const [root, list] = await Promise.all([known === undefined ? gitAsync(cwd, ["rev-parse", "--show-toplevel"], env) : undefined, listing])
  const self = known ?? (root!.ok ? root!.out.trim() : cwd)
  const blocks = list.out.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean)
  const signed = await mapLimit(blocks, concurrency, async (block) => {
    const lines = block.split("\n").map((line) => line.trim()).filter(Boolean)
    const path = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length)
    if (!path) return block
    if (path === self) return block
    return `${block}\n${await treeState(path, env)}`
  })
  return signed.join("\n\n")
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

/** T289: `fingerprint` that rejects with GitOutputOverflow instead of answering undefined, for a turn that names why it could not see. */
export async function measuredFingerprint(cwd: string, env?: GitEnv): Promise<string | undefined> {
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
  const tree = treeState(cwd, env)
  tree.catch(() => {})
  // Outside a work tree the listing is given cwd as its root, so it asks git nothing more; both are settled before the call returns.
  const worktrees = worktreeSignature(cwd, 8, probe.then((p) => (p ? p.top : cwd)), env)
  worktrees.catch(() => {})
  const repo = await probe
  if (!repo) {
    await Promise.allSettled([tree, worktrees])
    return undefined
  }
  const [headOut, treeOut, worktreesOut] = await Promise.all([repo.head ?? gitAsync(cwd, ["rev-parse", "HEAD"], env).then((r) => r.out), tree, worktrees])
  return createHash("sha256").update(headOut).update(treeOut).update(worktreesOut).digest("hex").slice(0, 20)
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
