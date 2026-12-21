// T197/T216 — delegated and lineage owner acts over protected changes.
//
// The owner may delegate named act classes (rebase, bless) to a lead agent so
// a goal never waits on a human (contract `autonomy.delegate`). ADR-097 A1
// section 8 keeps two rules:
//
//   - the worker of a goal, and anything spawned below it, is never a
//     delegate (it would bless its own oracle edits);
//   - a delegated act over a protected path needs every protected-path commit
//     in its range proven outside the goal's lineage.
//
// What proves it (owner decisions, T197 review rounds 2 and 4): only GitHub,
// for a delegated bless AND a delegated rebase, and for T216's lineage bless
// or rebase. Every protected-path commit in range is reachable from the
// pinned remote's default branch, freshly fetched into a host-owned mirror,
// AND arrived through a merged PR that carries a met cleo review verdict, on
// every criterion of EVERY task it closes (Closes: lines; Refs: never counts),
// from a session outside the goal's lineage, with gh and cleo pinned to that
// repository (GH_REPO). A gh, network or cleo failure is unknown, and
// refused. The owner keeps their own rebase and bless.
//
// The host's local commit attribution (src/server/attribution-store.ts) is
// audit only: it journals which session's turn made which commits
// (commits-attributed) and widens the lineage a reviewer must stand outside
// of; it never grants an act.
//
// Residual limits (fail-open cases this cannot see, documented on purpose):
//   1. a shell write whose target is computed at run time (a variable, a
//      substitution, a loop) is refused only when its words name a guarded
//      spelling of the host store; a computed path with no guarded word in it
//      is not refused. Every literal, symlinked, aliased or $HOME/~/XDG
//      spelling is refused (src/server/host-guard.ts);
//   2. "outside the goal's lineage" for a cleo reviewer is judged against the
//      identities the host knows for the lineage: its OpenCode session ids,
//      the Cleo-Session / Cleo-Agent trailers of the protected commits, and
//      those of commits the host attributed to a lineage session. A lineage
//      agent reviewing under an unrelated CLEO identity it never committed
//      with is not recognised.
//
// Pure on purpose; pinned by test/unit/delegation.test.ts.
import type { RangeCommit } from "../util/git"
import { DELEGABLE_ACTS, type DelegableAct } from "../contract/types"
import type { Standing } from "./authority"

export const isDelegable = (action: string): action is DelegableAct => (DELEGABLE_ACTS as readonly string[]).includes(action)

/** Who the host saw make a commit (audit only): a turn of `by`, judged worker or lead. */
export type Attribution = { by: string; as: "worker" | "lead" }

/** The GitHub proof for one commit. */
export type GithubProof =
  | { verified: true; pr: number; tasks: string[]; reviewer: { sessionId: string; agentId?: string } }
  | { verified: false; why: string; pr?: number }

/** One protected-path commit in range, with its GitHub proof. */
export type CommitFacts = Pick<RangeCommit, "sha" | "trailers"> & { github?: GithubProof }

export type CommitJudgement = { sha: string; verdict: "outside" | "unattested"; why: string; pr?: number }

/** The GitHub proof as a judgement: the only proof a delegated or lineage act takes. */
export function judgeCommit(c: CommitFacts): CommitJudgement {
  const g = c.github
  if (g?.verified) return { sha: c.sha, verdict: "outside", why: `merged in PR #${g.pr} with a met cleo review by ${g.reviewer.agentId ?? g.reviewer.sessionId}, outside the goal's lineage`, pr: g.pr }
  return { sha: c.sha, verdict: "unattested", why: g?.why ?? "it has no GitHub proof (merged PR with a cleo review verdict from outside the lineage)", ...(g?.pr ? { pr: g.pr } : {}) }
}

export type DelegationDecision =
  | { allowed: true; act: DelegableAct; judged: CommitJudgement[] }
  | { allowed: false; act: DelegableAct; reason: string; judged: CommitJudgement[] }

const listed = (judged: CommitJudgement[]) => judged.slice(0, 5).map((j) => `${j.sha.slice(0, 12)} (${j.why})`).join(", ")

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
  range: { known: boolean; why?: string }
}): DelegationDecision | undefined {
  const { action, slug } = input
  if (!isDelegable(action) || !input.delegate?.includes(action)) return undefined
  const refuse = (reason: string, judged: CommitJudgement[] = []): DelegationDecision => ({ allowed: false, act: action, reason: `Refused (delegation): ${reason} The owner's form, or a session outside goal "${slug}"'s lineage, can still ${action}. Nothing changed.`, judged })
  if (input.standing === "worker" || input.standing === "descendant")
    return refuse(`autonomy.delegate never covers the goal's own worker or a session spawned below it.`)
  if (input.standing === "unknown") return refuse("the acting session's ancestry could not be read, so it cannot be shown to be a non-worker lead.")
  if (!input.range.known) return refuse(`the range of this act is unknown: ${input.range.why ?? "git could not list it"}.`)
  const judged = input.commits.map(judgeCommit)
  const unattested = judged.filter((j) => j.verdict === "unattested")
  if (unattested.length)
    return refuse(`a delegated ${action} needs every protected-path commit merged on the default branch through a PR with a cleo review verdict from a session outside the goal's lineage; the review is missing for ${listed(unattested)}.`, judged)
  return { allowed: true, act: action, judged }
}

/**
 * T216: a lineage lead (the recorded parent or a lead above it) with no
 * delegation may bless or rebase over a protected change only when every
 * protected-path commit in range has the GitHub proof. undefined when the
 * act is not a lineage act over a protected change.
 */
export function reviewedDecision(input: {
  action: string
  standing: Standing | "unknown"
  slug: string
  commits: ReadonlyArray<CommitFacts>
  range: { known: boolean; why?: string }
}): { allowed: boolean; reason?: string; judged: CommitJudgement[] } | undefined {
  const { action, slug } = input
  if ((action !== "bless" && action !== "rebase") || (input.standing !== "parent" && input.standing !== "ancestor")) return undefined
  const refuse = (why: string, judged: CommitJudgement[] = []) => ({ allowed: false, judged, reason: `Refused: this ${action} covers a protected change, and this session is in goal "${slug}"'s lineage. The lineage may accept it only when every protected-path commit merged on the default branch through a PR carrying a cleo review verdict from a session outside the lineage; ${why} The owner's session, or a lead outside this goal's lineage, can (/goal ${action} … ${slug}). Nothing changed.` })
  if (!input.range.known) return refuse(`the range is unknown (${input.range.why ?? "git could not list it"}).`)
  const judged = input.commits.map(judgeCommit)
  const missing = judged.filter((j) => j.verdict !== "outside")
  if (missing.length) return refuse(`the review is missing for ${listed(missing)}.`, judged)
  return { allowed: true, judged }
}
