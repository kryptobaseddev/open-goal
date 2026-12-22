// T197/T216 (owner decisions): the GitHub proof a delegated or lineage bless
// or rebase needs. It reads NOTHING from the worktree's object store: the
// pinned repository's default branch (and each reviewed PR's head) is fetched
// fresh into a host-owned bare mirror, and every set of protected paths is
// computed there (--no-replace-objects). The act's target must carry exactly
// the protected set (all of it, not only the touched paths) that a merged PR
// left on the default branch at its GitHub merge commit, and every
// first-parent step back to the baseline's protected set must belong to a PR
// whose every closed criterion has a met cleo review verdict, on the PR head
// GitHub reports, from a reviewer outside the goal's lineage. Every proof
// process runs with an environment the host builds, never the inherited one:
// no GIT_*, no system or global git config, HOME and XDG_CONFIG_HOME in an
// empty host-owned dir, only https, no fsmonitor, hooks or replace objects;
// gh gets the host's own config dir and an explicit repository; git, gh and
// cleo are resolved once at host start (root-owned directories first, then
// absolute PATH entries, or the host's own OPEN_GOAL_PROOF_PATH) and pinned
// by realpath and sha256, re-verified before every proof process. Every failure (gh, network, git, cleo) is unknown,
// and unknown is never a proof.
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import type { CommitFacts, GithubProof } from "../engine/delegation"
import { matchesAny } from "../util/git"

export type ProofRun = (command: string, args: string[], cwd: string, timeoutMs: number, env: Record<string, string>) => Promise<{ stdout: string; exit: number }>

/** Spawn with a cwd, a hard timeout and exactly `env`; never throws. */
export const spawnRun: ProofRun = (command, args, cwd, timeoutMs, env) =>
  new Promise((resolve) => {
    try {
      const child = Bun.spawn([command, ...args], { cwd, stdout: "pipe", stderr: "ignore", stdin: "ignore", env })
      const timer = setTimeout(() => child.kill(), timeoutMs)
      Promise.all([new Response(child.stdout).text(), child.exited])
        .then(([stdout, exit]) => resolve({ stdout, exit: Number(exit) }))
        .catch(() => resolve({ stdout: "", exit: 1 }))
        .finally(() => clearTimeout(timer))
    } catch {
      resolve({ stdout: "", exit: 127 })
    }
  })

/** What the proof runs, pinned once at host start from the host's own
 *  environment: absolute binaries, the base environment, an empty host-owned
 *  HOME for git, and gh's config dir. `pins` holds each binary's realpath and
 *  sha256 taken at start (re-verified before every proof process). `missing`
 *  names a binary that was not found; the proof then refuses. */
export type ProofTools = { git: string; gh: string; cleo: string; node?: string; env: Record<string, string>; home: string; ghConfigDir: string; pins?: Record<string, { real: string; sha256: string }>; missing?: string[] }

/** A directory a binary is preferred from: absolute, root-owned, and not
 *  writable by group or others. */
export function trustedDir(dir: string): boolean {
  if (!isAbsolute(dir)) return false
  try {
    const s = statSync(realpathSync(dir))
    return s.isDirectory() && s.uid === 0 && (s.mode & 0o022) === 0
  } catch {
    return false
  }
}

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex")

/** git, gh and cleo, resolved once at host start (lead decision, round 6).
 *  OPEN_GOAL_PROOF_PATH in the host's own environment, when set, names the
 *  directories (a relative entry there is resolved against the project root).
 *  Otherwise the host's PATH: root-owned directories first, then its other
 *  ABSOLUTE entries (a Homebrew prefix, ~/.local/bin); a relative entry is
 *  never used. Trust on first use: a worker cannot change the host process's
 *  start environment, and each binary is pinned by realpath and sha256 here,
 *  so a later swap is caught by `verifyTools`. */
export function proofTools(hostEnv: Record<string, string | undefined>, root: string, home: string): ProofTools {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(hostEnv)) if (v !== undefined && !/^GIT_/.test(k) && k !== "GH_REPO" && k !== "GH_HOST" && k !== "OPEN_GOAL_PROOF_PATH") env[k] = v
  const asserted = hostEnv.OPEN_GOAL_PROOF_PATH
  const path = (hostEnv.PATH ?? "").split(":").filter(isAbsolute)
  const dirs = asserted ? asserted.split(":").filter(Boolean).map((d) => resolve(root, d)) : [...path.filter(trustedDir), ...path.filter((d) => !trustedDir(d))]
  const missing: string[] = [], pins: NonNullable<ProofTools["pins"]> = {}
  const which = (bin: string) => {
    for (const dir of dirs) {
      const file = join(dir, bin)
      try { if (statSync(file).isFile() && (statSync(file).mode & 0o111)) { const real = realpathSync(file); pins[file] = { real, sha256: sha256(real) }; return file } } catch {}
    }
    missing.push(bin)
    return bin
  }
  const ghConfigDir = hostEnv.GH_CONFIG_DIR || join(hostEnv.XDG_CONFIG_HOME || join(hostEnv.HOME ?? "", ".config"), "gh")
  try { mkdirSync(home, { recursive: true }) } catch {}
  const tools: ProofTools = { git: which("git"), gh: which("gh"), cleo: which("cleo"), env, home, ghConfigDir, pins, ...(missing.length ? { missing } : {}) }
  // node runs cleo: pinned like the others when found, never required.
  const node = which("node")
  if (isAbsolute(node)) tools.node = node
  else missing.pop()
  return tools
}

/** Why a pinned binary may no longer run: its realpath or its sha256 differs
 *  from the one taken at host start. undefined when it is unchanged (or the
 *  command carries no pin: only a caller-built ProofTools, as in tests). */
export function verifyTool(tools: ProofTools, command: string): string | undefined {
  const pin = tools.pins?.[command]
  if (!pin) return tools.pins && isAbsolute(command) && [tools.git, tools.gh, tools.cleo].includes(command) ? `${command} was not pinned at host start` : undefined
  let real: string
  try { real = realpathSync(command) } catch { return `${command} is gone since the host started` }
  if (real !== pin.real) return `${command} now resolves to ${real}, not ${pin.real} as at host start`
  try { if (sha256(real) !== pin.sha256) return `${real} changed since the host started (its sha256 differs)` } catch { return `${real} cannot be read` }
  return undefined
}

/** The environment of one proof process. git: no system or global config,
 *  HOME and XDG_CONFIG_HOME in the empty host dir. gh and cleo: the host's gh
 *  config; cleo (which calls gh) gets the pinned repository. */
/** The child PATH: the directories of the pinned binaries (and of node, which
 *  runs cleo), then the root-owned directories of the host's PATH. */
export function childPath(tools: ProofTools): string {
  // The pinned node's directory first (round 10): cleo's #!/usr/bin/env node
  // then runs on the node that was pinned and is re-verified before cleo.
  const dirs = [...(tools.node ? [tools.node] : []), tools.git, tools.gh, tools.cleo].filter(isAbsolute).map(dirname)
  for (const d of (tools.env.PATH ?? "").split(":")) if (trustedDir(d)) dirs.push(d)
  return [...new Set(dirs)].join(":")
}

export function proofEnv(tools: ProofTools, kind: "git" | "gh" | "cleo", repo?: string): Record<string, string> {
  // PATH (round 8): only the pinned tools' own directories and the host
  // PATH's root-owned directories; never a relative or other inherited entry.
  const env: Record<string, string> = { ...tools.env, PATH: childPath(tools), GH_CONFIG_DIR: tools.ghConfigDir, GH_PROMPT_DISABLED: "1" }
  // No GIT_* from the host reaches git (proofTools drops them); GIT_COMMON_DIR above all (round 9).
  delete env.GIT_COMMON_DIR
  if (kind === "git") Object.assign(env, { GIT_GRAFT_FILE: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", HOME: tools.home, XDG_CONFIG_HOME: tools.home, GIT_TERMINAL_PROMPT: "0" })
  if (kind === "cleo" && repo) env.GH_REPO = repo
  return env
}

/** The flags every proof git call carries: https only, no fsmonitor, no hooks,
 *  and gh (the host's own) as the only credential helper. */
export const proofGitFlags = (tools: ProofTools) => ["--no-replace-objects", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null", "-c", "core.commitGraph=false", "-c", "fetch.writeCommitGraph=false", "-c", "gc.auto=0",
  "-c", "credential.helper=", "-c", `credential.helper=!'${tools.gh.replace(/'/g, "'\\''")}' auth git-credential`]

/** owner/repo of a GitHub remote URL; undefined for anything else. */
export function githubRepo(url: string): string | undefined {
  const m = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url.trim())
  return m ? `${m[1]}/${m[2]}` : undefined
}

/** The tasks a PR body closes (Closes: lines). A Refs: line is partial
 *  delivery and never proves a change reviewed. */
export function prTasks(body: string): string[] {
  const out = new Set<string>()
  for (const line of body.matchAll(/^\s*Closes\s*:\s*(.+)$/gim)) for (const t of line[1]!.matchAll(/\bT\d+\b/g)) out.add(t[0])
  return [...out]
}

const json = (text: string): any => { try { return JSON.parse(text) } catch { return undefined } }

export type ReviewLineage = {
  /** OpenCode sessions of the goal's lineage (worker, below it, and the chain above it). */
  sessions: ReadonlySet<string>
  /** CLEO session ids and agent handles known to act for the lineage. */
  cleo: ReadonlySet<string>
}

/** The package prefix the proof matches protect globs under: the one the run
 *  recorded at start; with none recorded, "" only when the run executes at the
 *  repository top. A run in a subdirectory with no recorded prefix is refused. */
export function proofPrefix(recorded: string | undefined, current: string | undefined): { prefix: string } | { why: string } {
  if (recorded !== undefined) return { prefix: recorded }
  if (current === "") return { prefix: "" }
  return { why: current === undefined ? "the run recorded no package prefix when it started, and git cannot read where it runs now" : `the run recorded no package prefix when it started, and it runs in a subdirectory (${current}), so GitHub's tree cannot be matched to its protected paths` }
}

const MIRROR_TAINT = ["objects/info/alternates", "objects/info/http-alternates", "info/grafts", "shallow", "commondir", "objects/info/commit-graph", "objects/info/commit-graphs"]
const MIRROR_CONFIG = "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = true\n"

/** The protected set of a commit: every path under `prefix` matching a
 *  protect glob (relative to the prefix), with its object id. Read in the
 *  mirror only. undefined when git cannot read the commit. */
async function protectedSet(git: (args: string[]) => ReturnType<ProofRun>, rev: string, protect: readonly string[], prefix: string): Promise<string | undefined> {
  const r = await git(["ls-tree", "-r", "-z", "--full-tree", "--end-of-options", rev, ...(prefix ? ["--", prefix] : [])])
  if (r.exit !== 0) return undefined
  const set: string[] = []
  for (const entry of r.stdout.split("\0")) {
    const tab = entry.indexOf("\t")
    if (tab < 0) continue
    const full = entry.slice(tab + 1)
    if (prefix && !full.startsWith(prefix)) continue
    const rel = full.slice(prefix.length)
    if (matchesAny(rel, protect as string[])) set.push(`${rel}\u0000${entry.slice(0, tab).split(" ")[2]}`)
  }
  return set.sort().join("\n")
}

const trailerIds = (text: string) => [...text.matchAll(/^Cleo-(?:Session|Agent):\s*(\S+)/gim)].map((m) => m[1]!)

/**
 * The GitHub proof for one act: may the run's protected set move from the
 * baseline's to the target's? Everything is read in the host mirror, freshly
 * fetched from the pinned repository, never in the worktree's object store.
 *
 * The target's protected set (the WHOLE set, not the touched paths) must be
 * exactly the one a reviewed PR merged on the default branch: either the
 * target is on the default branch and the nearest step that changed the set
 * belongs to a PR whose GitHub merge commit lies at or above that step, or
 * the target is a commit of a merged PR whose merge commit has exactly the
 * target's protected set. From there every first-parent step that changed the
 * protected set, back to the baseline's set, must belong to a merged PR that
 * is reviewed on its GitHub head (`reviewed`) and whose merge commit lies in
 * that history. Returns the steps credited; any failure is one unverified entry.
 */
export async function githubProof(input: { root: string; mirror: string; remote: string | undefined; base: string; to: string; protect: readonly string[]; prefix: string; lineage: ReviewLineage; tools: ProofTools }, run: ProofRun = spawnRun): Promise<CommitFacts[]> {
  const fail = (sha: string, why: string, pr?: number): CommitFacts[] => [{ sha, trailers: "", github: { verified: false, why, ...(pr ? { pr } : {}) } }]
  const { tools, to } = input
  // Every proof process first re-verifies its binary's pin; any mismatch
  // refuses the whole act with the reason.
  let tampered: string | undefined
  const pinned: ProofRun = (command, args, cwd, t, env) => {
    // cleo runs on node: its pinned node is re-verified too (round 9).
    const bad = tampered ?? verifyTool(tools, command) ?? (command === tools.cleo && tools.node ? verifyTool(tools, tools.node) : undefined)
    if (bad) { tampered = bad; return Promise.resolve({ stdout: "", exit: 1 }) }
    return run(command, args, cwd, t, env)
  }
  const steps = await proveWith(input, pinned, fail)
  return tampered ? fail(to, `refused: ${tampered}`) : steps
}

async function proveWith(input: Parameters<typeof githubProof>[0], run: ProofRun, fail: (sha: string, why: string, pr?: number) => CommitFacts[]): Promise<CommitFacts[]> {
  const { tools, to, base } = input
  if (!input.remote) return fail(to, "the run recorded no remote when it started, so no default branch can prove it")
  const repo = githubRepo(input.remote)
  if (!repo) return fail(to, `the run's remote ${input.remote} is not a GitHub repository`)
  if (tools.missing?.length) return fail(to, `delegation needs git, gh and cleo on the host's PATH (absolute entries) or OPEN_GOAL_PROOF_PATH when the host starts; not found: ${tools.missing.join(", ")}`)
  const url = `https://github.com/${repo}.git`
  const gh = (args: string[]) => run(tools.gh, args, input.root, 30_000, proofEnv(tools, "gh"))
  const git = (args: string[], timeout = 30_000) => run(tools.git, [...proofGitFlags(tools), ...args], input.mirror, timeout, proofEnv(tools, "git"))
  const meta = await gh(["api", "--hostname", "github.com", `repos/${repo}`])
  const branch = meta.exit === 0 ? json(meta.stdout)?.default_branch : undefined
  if (typeof branch !== "string" || !branch || branch.startsWith("-")) return fail(to, `unknown: gh could not read ${repo}'s default branch`)
  // A reused mirror (round 8) is only objects and refs: one with alternates,
  // grafts or a shallow file is recreated, and its config is rewritten to a
  // fixed bare config on every proof, so no insteadOf or other local setting
  // survives. GIT_GRAFT_FILE=/dev/null and no system or global config too.
  try {
    if (MIRROR_TAINT.some((p) => existsSync(join(input.mirror, p)))) rmSync(input.mirror, { recursive: true, force: true })
    if (!existsSync(input.mirror)) mkdirSync(input.mirror, { recursive: true })
  } catch { return fail(to, "unknown: the host mirror could not be created") }
  if (!existsSync(`${input.mirror}/HEAD`) && (await git(["init", "--bare", "-q", input.mirror])).exit !== 0) return fail(to, "unknown: the host mirror could not be initialised")
  try { writeFileSync(join(input.mirror, "config"), MIRROR_CONFIG) } catch { return fail(to, "unknown: the host mirror's config could not be reset") }
  if (MIRROR_TAINT.some((p) => existsSync(join(input.mirror, p)))) return fail(to, "unknown: the host mirror carries alternates or grafts")
  const fetched = await git(["fetch", "--no-tags", "-q", "--end-of-options", url, `+refs/heads/${branch}:refs/heads/${branch}`], 180_000)
  if (fetched.exit !== 0) return fail(to, `unknown: ${repo}'s ${branch} could not be fetched`)
  const lineage = { sessions: input.lineage.sessions, cleo: new Set(input.lineage.cleo) }
  const sets = new Map<string, string | undefined>()
  const setOf = async (rev: string) => { if (!sets.has(rev)) sets.set(rev, await protectedSet(git, rev, input.protect, input.prefix)); return sets.get(rev) }
  // "On the default branch" is its first-parent history: a merged PR's own
  // commits are reachable too, but only the merge commit is what landed.
  const line = await git(["rev-list", "--first-parent", "-n", "5000", `refs/heads/${branch}`])
  const landed = new Set(line.exit === 0 ? line.stdout.split("\n").filter(Boolean) : [])
  const onBranch = async (rev: string) => landed.has(rev)
  const addTrailers = async (range: string[]) => { const r = await git(["log", "-n", "200", "--format=%B", ...range]); if (r.exit === 0) for (const id of trailerIds(r.stdout)) lineage.cleo.add(id) }
  const pulls = new Map<string, any>()
  const prOf = async (sha: string): Promise<any> => {
    if (pulls.has(sha)) return pulls.get(sha)
    const listed = await gh(["api", "--hostname", "github.com", `repos/${repo}/commits/${sha}/pulls`])
    const all = listed.exit === 0 ? json(listed.stdout) : undefined
    // The PR that landed this commit (its merge commit) wins over one that
    // merely contains it (a stacked rebase-merge lists both).
    const merged = Array.isArray(all) ? all.filter((p: any) => p?.merged_at && p?.base?.ref === branch && Number.isInteger(p?.number) && /^[0-9a-f]{40,64}$/.test(String(p?.merge_commit_sha ?? ""))) : []
    const pr = !Array.isArray(all) ? `unknown: gh could not list the pull requests of ${sha.slice(0, 12)}`
      : merged.find((p: any) => p.merge_commit_sha === sha) ?? merged[0] ?? `no merged PR into ${branch} carries it`
    pulls.set(sha, pr)
    return pr
  }
  const reviews = new Map<number, { proof: GithubProof; head?: string }>()
  const reviewOf = async (pr: any) => {
    if (!reviews.has(pr.number)) {
      const result = await reviewed({ ...input, lineage, repo, url, gh, git, branch, addTrailers }, pr.number, String(pr.body ?? ""), run)
      reviews.set(pr.number, result)
    }
    return reviews.get(pr.number)!
  }
  // An empty protected set never counts as equal (round 8): a wrong package
  // prefix would make every set empty.
  const same = (a: string | undefined, b: string | undefined) => a !== undefined && a !== "" && a === b
  const baseSet = await setOf(base)
  if (baseSet === undefined) return fail(to, `the run's baseline ${base.slice(0, 12)} is not on ${repo}'s default branch ${branch}, so GitHub's history cannot prove what changed since it`)
  let start = to
  if (!(await onBranch(to))) {
    const pr = await prOf(to)
    if (typeof pr === "string") return fail(to, `${to.slice(0, 12)} is not on ${repo}'s default branch ${branch}, and ${pr}`)
    const review = await reviewOf(pr)
    if (!review.proof.verified) return [{ sha: to, trailers: "", github: review.proof }]
    const merged = String(pr.merge_commit_sha)
    if (!(await onBranch(merged))) return fail(to, `unknown: PR #${pr.number}'s merge commit ${merged.slice(0, 12)} is not on ${branch}`, pr.number)
    const mine = await setOf(to)
    if (mine === undefined) return fail(to, `unknown: ${to.slice(0, 12)} could not be read from ${repo}`, pr.number)
    if (!same(mine, await setOf(merged))) return fail(to, `its protected set is not the one PR #${pr.number} merged on ${branch} at ${merged.slice(0, 12)}`, pr.number)
    start = merged
  }
  const chain = await git(["rev-list", "--first-parent", "-n", "201", "--end-of-options", start])
  const shas = chain.exit === 0 ? chain.stdout.split("\n").filter(Boolean) : []
  if (!shas.length) return fail(to, `unknown: ${branch}'s history could not be read`)
  const steps: CommitFacts[] = []
  for (let i = 0; i < shas.length; i++) {
    const c = shas[i]!
    const here = await setOf(c)
    if (here === undefined) return fail(c, `unknown: ${c.slice(0, 12)} could not be read`)
    if (c === base || same(here, baseSet)) return steps.length ? steps : fail(to, `GitHub's ${branch} shows no change to the protected set since the baseline, though the worktree does (wrong package prefix?)`)
    const parent = shas[i + 1]
    if (!parent) return fail(c, i >= 200 ? "unknown: more than 200 steps since the baseline's protected set" : `${branch}'s history never returns to the baseline's protected set`)
    if ((await setOf(parent)) === here) continue
    const pr = await prOf(c)
    if (typeof pr === "string") return fail(c, `it changed the protected set on ${branch}, and ${pr}`)
    const merged = String(pr.merge_commit_sha)
    if (!shas.slice(0, i + 1).includes(merged)) return fail(c, `it is a commit of PR #${pr.number}, whose merge commit ${merged.slice(0, 12)} is not at or above it: the protected set it carries is not the one the PR merged`, pr.number)
    await addTrailers([`${c}^!`])
    const review = await reviewOf(pr)
    if (!review.proof.verified) return [{ sha: c, trailers: "", github: review.proof }]
    steps.push({ sha: c, trailers: "", github: review.proof })
  }
  return fail(to, "unknown: the history could not be walked")
}

/** Whether a merged PR is reviewed: GitHub's head for it is fetched into the
 *  mirror; EVERY task it closes is review-ready on that head with all of its
 *  criteria, and each of those criteria carries a met verdict on that head
 *  from a reviewer outside the lineage. gh is pinned to the run's recorded
 *  repository with -R, and cleo with GH_REPO, never the worktree's remotes. */
async function reviewed(input: { root: string; lineage: ReviewLineage; repo: string; url: string; branch: string; tools: ProofTools; gh: (args: string[]) => ReturnType<ProofRun>; git: (args: string[], timeout?: number) => ReturnType<ProofRun>; addTrailers: (range: string[]) => Promise<void> }, pr: number, body: string, run: ProofRun): Promise<{ proof: GithubProof; head?: string }> {
  const no = (why: string) => ({ proof: { verified: false, pr, why } as GithubProof })
  const tasks = prTasks(body)
  if (!tasks.length) return no(`PR #${pr} closes no task (a Closes: line), so no cleo review verdict binds it`)
  const view = await input.gh(["pr", "view", String(pr), "-R", input.repo, "--json", "headRefOid"])
  const head = view.exit === 0 ? json(view.stdout)?.headRefOid : undefined
  if (typeof head !== "string" || !/^[0-9a-f]{40,64}$/.test(head)) return no(`unknown: gh could not read PR #${pr}'s head on ${input.repo}`)
  const ref = `refs/ocg/pull/${pr}`
  const fetched = await input.git(["fetch", "--no-tags", "-q", "--end-of-options", input.url, `+refs/pull/${pr}/head:${ref}`], 180_000)
  const tip = fetched.exit === 0 ? (await input.git(["rev-parse", "--verify", "-q", ref])).stdout.trim() : ""
  if (tip !== head) return no(`unknown: PR #${pr}'s head ${head.slice(0, 12)} could not be fetched from ${input.repo}`)
  // The PR's own commits name CLEO identities that act for the lineage too.
  await input.addTrailers([head, `^refs/heads/${input.branch}`])
  const env = proofEnv(input.tools, "cleo", input.repo)
  const check = await run(input.tools.cleo, ["review", "check", String(pr), "--task", tasks.join(",")], input.root, 60_000, env)
  const data = check.exit === 0 ? json(check.stdout) : undefined
  if (data?.success !== true || !Array.isArray(data.data?.checks)) return no(`unknown: cleo could not check the review of PR #${pr}`)
  if (data.data.ready !== true) return no(`PR #${pr}'s cleo review is missing or incomplete (cleo review check is not ready)`)
  const byTask = new Map<string, any>(data.data.checks.map((c: any) => [String(c.taskId).toUpperCase(), c]))
  let reviewer: { sessionId: string; agentId?: string } | undefined
  for (const task of tasks) {
    const c = byTask.get(task.toUpperCase())
    const met: string[] = Array.isArray(c?.met) ? c.met.map(String) : []
    if (!c || !met.length || (Array.isArray(c.gaps) && c.gaps.length) || (Array.isArray(c.notClaimed) && c.notClaimed.length))
      return no(`PR #${pr} closes ${task}, whose criteria are not all met on its head`)
    if (c.headSha !== head) return no(`PR #${pr}'s cleo review of ${task} is on ${String(c.headSha ?? "no head").slice(0, 12)}, not GitHub's head ${head.slice(0, 12)}`)
    const log = await run(input.tools.cleo, ["log", "--operation", "review.verdict", "--task", task, "--limit", "500"], input.root, 60_000, env)
    const entries = log.exit === 0 ? json(log.stdout)?.data?.entries : undefined
    if (!Array.isArray(entries)) return no(`unknown: cleo could not read the review verdicts of ${task}`)
    const inside: string[] = []
    for (const ac of met) {
      const outside = entries.map((e: any) => e?.details).find((d: any) => {
        if (d?.prNumber !== pr || d?.verdict !== "met" || d?.headSha !== head || String(d?.ac ?? "") !== ac) return false
        const sessionId = String(d.reviewer?.sessionId ?? "")
        const agentId = d.reviewer?.agentId ? String(d.reviewer.agentId) : undefined
        const lineage = !sessionId || input.lineage.sessions.has(sessionId) || input.lineage.cleo.has(sessionId) || (!!agentId && input.lineage.cleo.has(agentId))
        if (lineage && sessionId) inside.push(agentId ?? sessionId)
        return !lineage
      })
      if (!outside) return no(inside.length
        ? `PR #${pr}'s met cleo review verdicts on ${task} ${ac} come only from the goal's lineage (${[...new Set(inside)].join(", ")})`
        : `PR #${pr} has no met cleo review verdict on ${task} ${ac} at its head`)
      reviewer ??= { sessionId: String(outside.reviewer.sessionId), ...(outside.reviewer.agentId ? { agentId: String(outside.reviewer.agentId) } : {}) }
    }
  }
  return { proof: { verified: true, pr, tasks, reviewer: reviewer! }, head }
}
