// T197/T216 (owner decision): the GitHub proof a delegated or lineage bless
// needs. A protected-path commit is proven outside the goal's lineage only
// when it is reachable from the remote default branch, fetched fresh into a
// host-owned mirror (so no worktree config, ref or remote can stand in for
// it), and arrived through a merged PR that carries a met cleo review verdict
// from a reviewer outside the goal's lineage. Every failure (gh, network,
// git, cleo) is unknown, and unknown is never a proof.
import { existsSync, mkdirSync } from "node:fs"
import type { GithubProof } from "../engine/delegation"

export type ProofRun = (command: string, args: string[], cwd: string, timeoutMs?: number, env?: Record<string, string>) => Promise<{ stdout: string; exit: number }>

/** Spawn with a cwd and a hard timeout; never throws. */
export const spawnRun: ProofRun = (command, args, cwd, timeoutMs = 30_000, env) =>
  new Promise((resolve) => {
    try {
      const child = Bun.spawn([command, ...args], { cwd, stdout: "pipe", stderr: "ignore", stdin: "ignore", ...(env ? { env: { ...process.env, ...env } } : {}) })
      const timer = setTimeout(() => child.kill(), timeoutMs)
      Promise.all([new Response(child.stdout).text(), child.exited])
        .then(([stdout, exit]) => resolve({ stdout, exit: Number(exit) }))
        .catch(() => resolve({ stdout: "", exit: 1 }))
        .finally(() => clearTimeout(timer))
    } catch {
      resolve({ stdout: "", exit: 127 })
    }
  })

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
 * The GitHub proof for each sha. `remote` is the URL recorded when the run
 * started; `mirror` is a host-owned bare repository the default branch is
 * fetched into; `root` is where cleo runs.
 */
export async function githubProofs(input: { root: string; mirror: string; remote: string | undefined; shas: string[]; lineage: ReviewLineage }, run: ProofRun = spawnRun): Promise<Map<string, GithubProof>> {
  const all = (why: string) => new Map(input.shas.map((sha) => [sha, { verified: false, why } as GithubProof]))
  if (!input.shas.length) return new Map()
  if (!input.remote) return all("the run recorded no remote when it started, so no default branch can prove it")
  const repo = githubRepo(input.remote)
  if (!repo) return all(`the run's remote ${input.remote} is not a GitHub repository`)
  const meta = await run("gh", ["api", `repos/${repo}`], input.root, 30_000, { GH_REPO: repo })
  const branch = meta.exit === 0 ? json(meta.stdout)?.default_branch : undefined
  if (typeof branch !== "string" || !branch || branch.startsWith("-")) return all(`unknown: gh could not read ${repo}'s default branch`)
  try { if (!existsSync(input.mirror)) mkdirSync(input.mirror, { recursive: true }) } catch { return all("unknown: the host mirror could not be created") }
  if (!existsSync(`${input.mirror}/HEAD`) && (await run("git", ["init", "--bare", "-q", input.mirror], input.mirror)).exit !== 0) return all("unknown: the host mirror could not be initialised")
  const fetched = await run("git", ["fetch", "--no-tags", "-q", "--end-of-options", input.remote, `+refs/heads/${branch}:refs/heads/${branch}`], input.mirror, 180_000)
  if (fetched.exit !== 0) return all(`unknown: ${repo}'s ${branch} could not be fetched`)
  const proofs = new Map<string, GithubProof>()
  const reviews = new Map<number, GithubProof>()
  for (const sha of input.shas) {
    const reachable = await run("git", ["merge-base", "--is-ancestor", sha, `refs/heads/${branch}`], input.mirror)
    if (reachable.exit !== 0) { proofs.set(sha, { verified: false, why: `it is not on ${repo}'s default branch ${branch}` }); continue }
    const listed = await run("gh", ["api", `repos/${repo}/commits/${sha}/pulls`], input.root, 30_000, { GH_REPO: repo })
    const pulls = listed.exit === 0 ? json(listed.stdout) : undefined
    if (!Array.isArray(pulls)) { proofs.set(sha, { verified: false, why: `unknown: gh could not list the pull requests of ${sha.slice(0, 12)}` }); continue }
    const pr = pulls.find((p: any) => p?.merged_at && p?.base?.ref === branch && Number.isInteger(p?.number))
    if (!pr) { proofs.set(sha, { verified: false, why: `no merged PR into ${branch} carries it` }); continue }
    if (!reviews.has(pr.number)) reviews.set(pr.number, await reviewed({ ...input, repo }, pr.number, String(pr.body ?? ""), run))
    proofs.set(sha, reviews.get(pr.number)!)
  }
  return proofs
}

/** Whether a merged PR is reviewed: EVERY task it closes is review-ready on
 *  its head with all of its criteria, and each of those criteria carries a met
 *  verdict on that head from a reviewer outside the lineage. cleo and the gh
 *  it calls are pinned to the run's recorded repository (GH_REPO), never the
 *  worktree's remotes. */
async function reviewed(input: { root: string; lineage: ReviewLineage; repo: string }, pr: number, body: string, run: ProofRun): Promise<GithubProof> {
  const tasks = prTasks(body)
  if (!tasks.length) return { verified: false, pr, why: `PR #${pr} closes no task (a Closes: line), so no cleo review verdict binds it` }
  const env = { GH_REPO: input.repo }
  const check = await run("cleo", ["review", "check", String(pr), "--task", tasks.join(",")], input.root, 60_000, env)
  const data = check.exit === 0 ? json(check.stdout) : undefined
  if (data?.success !== true || !Array.isArray(data.data?.checks)) return { verified: false, pr, why: `unknown: cleo could not check the review of PR #${pr}` }
  if (data.data.ready !== true) return { verified: false, pr, why: `PR #${pr}'s cleo review is missing or incomplete (cleo review check is not ready)` }
  const byTask = new Map<string, any>(data.data.checks.map((c: any) => [String(c.taskId).toUpperCase(), c]))
  let reviewer: { sessionId: string; agentId?: string } | undefined
  for (const task of tasks) {
    const c = byTask.get(task.toUpperCase())
    const met: string[] = Array.isArray(c?.met) ? c.met.map(String) : []
    if (!c || !met.length || (Array.isArray(c.gaps) && c.gaps.length) || (Array.isArray(c.notClaimed) && c.notClaimed.length))
      return { verified: false, pr, why: `PR #${pr} closes ${task}, whose criteria are not all met on its head` }
    const log = await run("cleo", ["log", "--operation", "review.verdict", "--task", task, "--limit", "500"], input.root, 60_000, env)
    const entries = log.exit === 0 ? json(log.stdout)?.data?.entries : undefined
    if (!Array.isArray(entries)) return { verified: false, pr, why: `unknown: cleo could not read the review verdicts of ${task}` }
    const inside: string[] = []
    for (const ac of met) {
      const outside = entries.map((e: any) => e?.details).find((d: any) => {
        if (d?.prNumber !== pr || d?.verdict !== "met" || d?.headSha !== c.headSha || String(d?.ac ?? "") !== ac) return false
        const sessionId = String(d.reviewer?.sessionId ?? "")
        const agentId = d.reviewer?.agentId ? String(d.reviewer.agentId) : undefined
        const lineage = !sessionId || input.lineage.sessions.has(sessionId) || input.lineage.cleo.has(sessionId) || (!!agentId && input.lineage.cleo.has(agentId))
        if (lineage && sessionId) inside.push(agentId ?? sessionId)
        return !lineage
      })
      if (!outside) return { verified: false, pr, why: inside.length
        ? `PR #${pr}'s met cleo review verdicts on ${task} ${ac} come only from the goal's lineage (${[...new Set(inside)].join(", ")})`
        : `PR #${pr} has no met cleo review verdict on ${task} ${ac} at its head` }
      reviewer ??= { sessionId: String(outside.reviewer.sessionId), ...(outside.reviewer.agentId ? { agentId: String(outside.reviewer.agentId) } : {}) }
    }
  }
  return { verified: true, pr, tasks, reviewer: reviewer! }
}
