// T197 — delegated owner acts (contract `autonomy.delegate`).
//
// The owner may delegate named act classes (rebase, bless) to a lead agent so
// a goal never waits on a human. ADR-097 A1 section 8 keeps two rules:
//
//   - the worker of a goal, and anything spawned below it, is never a
//     delegate (it would bless its own oracle edits);
//   - a delegated bless, or a rebase whose range touches a protected path,
//     still needs every protected-path commit in the range to be outside the
//     worker run. A commit counts as the worker's when the host saw it appear
//     during a worker turn (an authority record), or when a trailer names a
//     worker session or run. A commit that landed during the run before the
//     host recorded worker turns is unattested, and fails closed.
//
// Pure on purpose; pinned by test/unit/delegation.test.ts.
import type { RangeCommit } from "../util/git"
import { DELEGABLE_ACTS, type DelegableAct } from "../contract/types"
import type { Standing } from "./authority"

export const isDelegable = (action: string): action is DelegableAct => (DELEGABLE_ACTS as readonly string[]).includes(action)

export type Provenance = {
  /** Sessions of the goal's worker and of every goal spawned below it. */
  workerSessions: ReadonlySet<string>
  /** Run ids of those goals. */
  workerRuns: ReadonlySet<string>
  /** Commits the host saw appear during a worker turn of those goals. */
  workerCommits: ReadonlySet<string>
  /** When the run started (ms). */
  runStart: number
  /** Since when the host has recorded this run's worker commits; absent: never. */
  watchedSince?: number
}

export type CommitJudgement = { sha: string; verdict: "outside" | "worker" | "unattested"; why: string }

const second = (ms: number) => Math.floor(ms / 1000) * 1000
const tokens = (text: string) => new Set(text.split(/[^A-Za-z0-9_-]+/).filter(Boolean))

/** Whose commit this is, as far as the host can tell. Worker evidence wins
 *  over any timestamp, because a committer date is set by whoever commits. */
export function judgeCommit(commit: Pick<RangeCommit, "sha" | "committedAt" | "trailers">, p: Provenance): CommitJudgement {
  const sha = commit.sha
  if (p.workerCommits.has(sha)) return { sha, verdict: "worker", why: "the host saw it appear during a worker turn" }
  const named = tokens(commit.trailers)
  const session = [...p.workerSessions].find((s) => named.has(s))
  if (session) return { sha, verdict: "worker", why: `its trailer names worker session ${session}` }
  const runId = [...p.workerRuns].find((r) => named.has(r))
  if (runId) return { sha, verdict: "worker", why: `its trailer names worker run ${runId}` }
  if (commit.committedAt < second(p.runStart)) return { sha, verdict: "outside", why: "committed before the run started" }
  if (p.watchedSince !== undefined && commit.committedAt >= second(p.watchedSince)) return { sha, verdict: "outside", why: "landed outside every recorded worker turn" }
  return { sha, verdict: "unattested", why: "landed during the run before the host recorded worker turns, so its author is unknown" }
}

export type DelegationDecision =
  | { allowed: true; act: DelegableAct; judged: CommitJudgement[] }
  | { allowed: false; act: DelegableAct; reason: string; judged: CommitJudgement[] }

/**
 * Whether a delegated act may run. undefined when the contract does not
 * delegate this act (the caller's own rules apply unchanged).
 * `commits` are the protected-path commits in the act's range; `rangeKnown`
 * is false when the run has no baseline to measure the range from.
 */
export function delegationDecision(input: {
  action: string
  delegate?: readonly string[]
  standing: Standing | "unknown"
  slug: string
  commits: ReadonlyArray<Pick<RangeCommit, "sha" | "committedAt" | "trailers">>
  provenance: Provenance
  rangeKnown: boolean
}): DelegationDecision | undefined {
  const { action, slug } = input
  if (!isDelegable(action) || !input.delegate?.includes(action)) return undefined
  const refuse = (reason: string, judged: CommitJudgement[] = []): DelegationDecision => ({ allowed: false, act: action, reason: `Refused (delegation): ${reason} The owner's form, or a session outside goal "${slug}"'s lineage, can still ${action}. Nothing changed.`, judged })
  if (input.standing === "worker" || input.standing === "descendant")
    return refuse(`autonomy.delegate never covers the goal's own worker or a session spawned below it.`)
  if (input.standing === "unknown") return refuse("the acting session's ancestry could not be read, so it cannot be shown to be a non-worker lead.")
  if (!input.rangeKnown) return refuse("the run has no recorded baseline, so the range of this act is unknown.")
  const judged = input.commits.map((c) => judgeCommit(c, input.provenance))
  const worker = judged.filter((j) => j.verdict === "worker")
  if (worker.length)
    return refuse(`a protected-path commit in the range was made by the worker run: ${worker.slice(0, 5).map((j) => `${j.sha.slice(0, 12)} (${j.why})`).join(", ")}.`, judged)
  const unattested = judged.filter((j) => j.verdict === "unattested")
  if (unattested.length)
    return refuse(`a protected-path commit in the range has no recorded author: ${unattested.slice(0, 5).map((j) => `${j.sha.slice(0, 12)} (${j.why})`).join(", ")}.`, judged)
  return { allowed: true, act: action, judged }
}
