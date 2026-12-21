// T197 — delegated owner acts (contract `autonomy.delegate`).
//
// The owner may delegate named act classes (rebase, bless) to a lead agent so
// a goal never waits on a human. ADR-097 A1 section 8 keeps two rules:
//
//   - the worker of a goal, and anything spawned below it, is never a
//     delegate (it would bless its own oracle edits);
//   - a delegated bless, or a rebase whose range touches a protected path,
//     still needs every protected-path commit in the range to be outside the
//     worker run.
//
// "Outside" is proven two ways only, and never by a date:
//   - ancestry: the commit is an ancestor of the run's recorded start commit
//     (it existed before the run began);
//   - a host record: the host saw the commit appear, on any ref, during a
//     turn of a session that stands outside the worker lineage while no other
//     turn was in flight.
// A trailer naming a worker session or run, or a host record of a worker
// turn, marks the commit as the worker's. Anything else is unattributed and
// refused. A run with no recorded start commit refuses every delegated act.
//
// Pure on purpose; pinned by test/unit/delegation.test.ts.
import type { RangeCommit } from "../util/git"
import { DELEGABLE_ACTS, type DelegableAct } from "../contract/types"
import type { Standing } from "./authority"

export const isDelegable = (action: string): action is DelegableAct => (DELEGABLE_ACTS as readonly string[]).includes(action)

/** Who the host saw make a commit: a turn of `by`, judged worker or lead. */
export type Attribution = { by: string; as: "worker" | "lead" }

export type Provenance = {
  /** Sessions of the goal's worker and of every goal spawned below it. */
  workerSessions: ReadonlySet<string>
  /** Run ids of those goals. */
  workerRuns: ReadonlySet<string>
  /** The run's recorded start commit; absent: never recorded. */
  startCommit?: string
}

/** One protected-path commit in range, with the facts read from git and the
 *  host's records: whether it is an ancestor of the start commit (undefined:
 *  git could not tell) and who the host saw make it. */
export type CommitFacts = Pick<RangeCommit, "sha" | "trailers"> & { beforeStart: boolean | undefined; seen?: Attribution }

export type CommitJudgement = { sha: string; verdict: "outside" | "worker" | "unattested"; why: string }

const tokens = (text: string) => new Set(text.split(/[^A-Za-z0-9_-]+/).filter(Boolean))

/** Whose commit this is, as far as the host can prove. Worker evidence wins. */
export function judgeCommit(commit: CommitFacts, p: Provenance): CommitJudgement {
  const sha = commit.sha
  if (commit.seen?.as === "worker" || (commit.seen && p.workerSessions.has(commit.seen.by)))
    return { sha, verdict: "worker", why: `the host saw it appear during a turn of worker session ${commit.seen.by}` }
  const named = tokens(commit.trailers)
  const session = [...p.workerSessions].find((s) => named.has(s))
  if (session) return { sha, verdict: "worker", why: `its trailer names worker session ${session}` }
  const runId = [...p.workerRuns].find((r) => named.has(r))
  if (runId) return { sha, verdict: "worker", why: `its trailer names worker run ${runId}` }
  if (commit.beforeStart === true) return { sha, verdict: "outside", why: "an ancestor of the run's start commit" }
  if (commit.seen?.as === "lead") return { sha, verdict: "outside", why: `the host saw it appear during a turn of session ${commit.seen.by}, outside the worker lineage` }
  return { sha, verdict: "unattested", why: commit.beforeStart === undefined ? "git could not tell whether it predates the run" : "made after the run started, and the host has no record that a session outside the worker lineage made it" }
}

export type DelegationDecision =
  | { allowed: true; act: DelegableAct; judged: CommitJudgement[] }
  | { allowed: false; act: DelegableAct; reason: string; judged: CommitJudgement[] }

/**
 * Whether a delegated act may run. undefined when the contract does not
 * delegate this act (the caller's own rules apply unchanged).
 * `commits` are the protected-path commits in the act's range; `range` is
 * known: false (with why) when git could not list it, or the target is not a
 * descendant of the baseline.
 */
export function delegationDecision(input: {
  action: string
  delegate?: readonly string[]
  standing: Standing | "unknown"
  slug: string
  commits: ReadonlyArray<CommitFacts>
  provenance: Provenance
  range: { known: boolean; why?: string }
}): DelegationDecision | undefined {
  const { action, slug } = input
  if (!isDelegable(action) || !input.delegate?.includes(action)) return undefined
  const refuse = (reason: string, judged: CommitJudgement[] = []): DelegationDecision => ({ allowed: false, act: action, reason: `Refused (delegation): ${reason} The owner's form, or a session outside goal "${slug}"'s lineage, can still ${action}. Nothing changed.`, judged })
  if (input.standing === "worker" || input.standing === "descendant")
    return refuse(`autonomy.delegate never covers the goal's own worker or a session spawned below it.`)
  if (input.standing === "unknown") return refuse("the acting session's ancestry could not be read, so it cannot be shown to be a non-worker lead.")
  if (!input.provenance.startCommit) return refuse("the run has no recorded start commit, so no commit can be shown to predate it.")
  if (!input.range.known) return refuse(`the range of this act is unknown: ${input.range.why ?? "git could not list it"}.`)
  const judged = input.commits.map((c) => judgeCommit(c, input.provenance))
  const worker = judged.filter((j) => j.verdict === "worker")
  if (worker.length)
    return refuse(`a protected-path commit in the range was made by the worker run: ${worker.slice(0, 5).map((j) => `${j.sha.slice(0, 12)} (${j.why})`).join(", ")}.`, judged)
  const unattested = judged.filter((j) => j.verdict === "unattested")
  if (unattested.length)
    return refuse(`a protected-path commit in the range is not proven to be outside the worker run: ${unattested.slice(0, 5).map((j) => `${j.sha.slice(0, 12)} (${j.why})`).join(", ")}.`, judged)
  return { allowed: true, act: action, judged }
}
