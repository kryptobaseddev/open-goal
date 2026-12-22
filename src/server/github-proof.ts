// T197/T216 (owner decisions): the GitHub proof a delegated or lineage bless
// or rebase needs. A protected-path commit is proven outside the goal's
// lineage only when it is reachable from the remote default branch, fetched
// fresh into a host-owned mirror (so no worktree config, ref or remote can
// stand in for it), and arrived through a merged PR that carries a met cleo
// review verdict from a reviewer outside the goal's lineage ON THE PR HEAD
// GITHUB REPORTS (round 5): the commit is that head or an ancestor of it, or
// its protected content equals the head's, so a verdict binds only to what
// the reviewer signed. Every proof process runs with an environment the host
// builds, never the inherited one: no GIT_*, no system or global git config,
// HOME and XDG_CONFIG_HOME in an empty host-owned dir, only https, no
// fsmonitor and no hooks; gh gets the host's own config dir, captured at host
// start, and an explicit repository. Every failure (gh, network, git, cleo) is
// unknown, and unknown is never a proof.
import { existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import type { GithubProof } from "../engine/delegation"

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
 *  HOME for git, and gh's config dir. */
export type ProofTools = { git: string; gh: string; cleo: string; env: Record<string, string>; home: string; ghConfigDir: string }

export function proofTools(hostEnv: Record<string, string | undefined>, root: string, home: string): ProofTools {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(hostEnv)) if (v !== undefined && !/^GIT_/.test(k) && k !== "GH_REPO" && k !== "GH_HOST") env[k] = v
  const which = (bin: string) => Bun.which(bin, { PATH: hostEnv.PATH ?? "", cwd: root }) ?? bin
  const ghConfigDir = hostEnv.GH_CONFIG_DIR || join(hostEnv.XDG_CONFIG_HOME || join(hostEnv.HOME ?? "", ".config"), "gh")
  try { mkdirSync(home, { recursive: true }) } catch {}
  return { git: which("git"), gh: which("gh"), cleo: which("cleo"), env, home, ghConfigDir }
}

/** The environment of one proof process. git: no system or global config,
 *  HOME and XDG_CONFIG_HOME in the empty host dir. gh and cleo: the host's gh
 *  config; cleo (which calls gh) gets the pinned repository. */
export function proofEnv(tools: ProofTools, kind: "git" | "gh" | "cleo", repo?: string): Record<string, string> {
  const env: Record<string, string> = { ...tools.env, GH_CONFIG_DIR: tools.ghConfigDir, GH_PROMPT_DISABLED: "1" }
  if (kind === "git") Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", HOME: tools.home, XDG_CONFIG_HOME: tools.home, GIT_TERMINAL_PROMPT: "0" })
  if (kind === "cleo" && repo) env.GH_REPO = repo
  return env
}

/** The flags every proof git call carries: https only, no fsmonitor, no hooks,
 *  and gh (the host's own) as the only credential helper. */
export const proofGitFlags = (tools: ProofTools) => ["-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null",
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

/**
 * The GitHub proof for each commit. `remote` is the URL recorded when the run
 * started; `mirror` is a host-owned bare repository the default branch and
 * each PR head are fetched into; `root` is where cleo runs. `paths` are the
 * commit's protected paths.
 */
export async function githubProofs(input: { root: string; mirror: string; remote: string | undefined; commits: Array<{ sha: string; paths: string[] }>; lineage: ReviewLineage; tools: ProofTools }, run: ProofRun = spawnRun): Promise<Map<string, GithubProof>> {
  const all = (why: string) => new Map(input.commits.map((c) => [c.sha, { verified: false, why } as GithubProof]))
  if (!input.commits.length) return new Map()
  if (!input.remote) return all("the run recorded no remote when it started, so no default branch can prove it")
  const repo = githubRepo(input.remote)
  if (!repo) return all(`the run's remote ${input.remote} is not a GitHub repository`)
  const { tools } = input
  const url = `https://github.com/${repo}.git`
  const gh = (args: string[]) => run(tools.gh, args, input.root, 30_000, proofEnv(tools, "gh"))
  const git = (args: string[], timeout = 30_000) => run(tools.git, [...proofGitFlags(tools), ...args], input.mirror, timeout, proofEnv(tools, "git"))
  const meta = await gh(["api", "--hostname", "github.com", `repos/${repo}`])
  const branch = meta.exit === 0 ? json(meta.stdout)?.default_branch : undefined
  if (typeof branch !== "string" || !branch || branch.startsWith("-")) return all(`unknown: gh could not read ${repo}'s default branch`)
  try { if (!existsSync(input.mirror)) mkdirSync(input.mirror, { recursive: true }) } catch { return all("unknown: the host mirror could not be created") }
  if (!existsSync(`${input.mirror}/HEAD`) && (await git(["init", "--bare", "-q", input.mirror])).exit !== 0) return all("unknown: the host mirror could not be initialised")
  const fetched = await git(["fetch", "--no-tags", "-q", "--end-of-options", url, `+refs/heads/${branch}:refs/heads/${branch}`], 180_000)
  if (fetched.exit !== 0) return all(`unknown: ${repo}'s ${branch} could not be fetched`)
  const blob = async (rev: string, path: string) => { const r = await git(["rev-parse", "--verify", "-q", "--end-of-options", `${rev}:${path}`]); return r.exit === 0 ? r.stdout.trim() : "" }
  const proofs = new Map<string, GithubProof>()
  const reviews = new Map<number, { proof: GithubProof; head?: string }>()
  for (const { sha, paths } of input.commits) {
    const reachable = await git(["merge-base", "--is-ancestor", sha, `refs/heads/${branch}`])
    if (reachable.exit !== 0) { proofs.set(sha, { verified: false, why: `it is not on ${repo}'s default branch ${branch}` }); continue }
    const listed = await gh(["api", "--hostname", "github.com", `repos/${repo}/commits/${sha}/pulls`])
    const pulls = listed.exit === 0 ? json(listed.stdout) : undefined
    if (!Array.isArray(pulls)) { proofs.set(sha, { verified: false, why: `unknown: gh could not list the pull requests of ${sha.slice(0, 12)}` }); continue }
    const pr = pulls.find((p: any) => p?.merged_at && p?.base?.ref === branch && Number.isInteger(p?.number))
    if (!pr) { proofs.set(sha, { verified: false, why: `no merged PR into ${branch} carries it` }); continue }
    if (!reviews.has(pr.number)) reviews.set(pr.number, await reviewed({ ...input, repo, url, gh, git }, pr.number, String(pr.body ?? ""), run))
    const review = reviews.get(pr.number)!
    if (!review.proof.verified || !review.head) { proofs.set(sha, review.proof); continue }
    // The verdict binds what the reviewer signed: GitHub's PR head. The commit
    // is that head or below it, or (the merge or squash landing it) carries
    // exactly the head's content on every protected path it changes.
    const head = review.head
    const below = sha === head || (await git(["merge-base", "--is-ancestor", sha, head])).exit === 0
    let same = !below && paths.length > 0
    for (const p of below ? [] : paths) { const a = await blob(sha, p); if (!a || a !== (await blob(head, p))) { same = false; break } }
    proofs.set(sha, below || same ? review.proof : { verified: false, pr: pr.number, why: `it is not PR #${pr.number}'s reviewed head ${head.slice(0, 12)} or below it, and its protected content differs from that head's` })
  }
  return proofs
}

/** Whether a merged PR is reviewed: GitHub's head for it is fetched into the
 *  mirror; EVERY task it closes is review-ready on that head with all of its
 *  criteria, and each of those criteria carries a met verdict on that head
 *  from a reviewer outside the lineage. gh is pinned to the run's recorded
 *  repository with -R, and cleo with GH_REPO, never the worktree's remotes. */
async function reviewed(input: { root: string; lineage: ReviewLineage; repo: string; url: string; tools: ProofTools; gh: (args: string[]) => ReturnType<ProofRun>; git: (args: string[], timeout?: number) => ReturnType<ProofRun> }, pr: number, body: string, run: ProofRun): Promise<{ proof: GithubProof; head?: string }> {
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
