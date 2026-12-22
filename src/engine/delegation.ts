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
// What proves it (owner decisions, T197 review rounds 2, 4, 5 and 6): only
// GitHub, for a delegated bless AND a delegated rebase, and for T216's lineage
// bless or rebase, read in a host-owned mirror freshly fetched over https from
// the pinned repository, never in the worktree's object store
// (src/server/github-proof.ts). The act's target must carry exactly the
// protected set (all protected paths, not only the touched ones) that a
// merged PR left on the default branch at its GitHub merge commit, and every
// first-parent step back to the baseline's protected set must belong to a PR
// whose every closed criterion (Closes: lines; Refs: never counts) has a met
// cleo review verdict, on the PR head GitHub reports, from a session outside
// the goal's lineage. No ancestry or blob match credits a commit. A gh,
// network, git or cleo failure is unknown, and refused. The owner keeps their
// own rebase and bless.
//
// What this enforces, and what it does not (owner decision, round 6; ADR-097
// O1): delegation ENFORCES against accidental misbehaviour, and only DETECTS
// AND AUDITS a same-user worker that forges CLEO review verdicts in the
// project's .cleo/ store. It does not prevent that forgery: the verdicts are
// read from that store, which a process running as the same OS user can
// write. Binding every verdict to GitHub's PR head and the target to GitHub's
// merged tree limits a forged verdict to content a PR on the pinned
// repository actually merged, and the ledger records every delegated act
// with the proof it used.
//
// The proof's binaries (lead decision, round 6), trust on first use: git, gh
// and cleo are resolved when the host starts, from OPEN_GOAL_PROOF_PATH if the
// host's environment sets it, else from the host's PATH (root-owned
// directories first, then any other ABSOLUTE entry, such as a user-owned
// Homebrew prefix; never a relative entry). Each is pinned by realpath and
// sha256 at start and both are re-verified before every proof process; a
// mismatch refuses the act with the reason. A worker cannot change the host
// process's start environment, and a later swap of a binary is caught by the
// hash. What the host trusted at start is not re-judged.
//
// The host's local commit attribution (src/server/attribution-store.ts) is
// audit only: it journals which session's turn made which commits
// (commits-attributed) and widens the lineage a reviewer must stand outside
// of; it never grants an act.
//
// Residual limits (documented on purpose):
//   1. the shell guard (src/server/host-guard.ts) denies by default: every
//      redirection, environment assignment value, workdir, and argument of a
//      command off a small read-only list that resolves under the host store
//      is refused, by every literal, symlinked, aliased or $HOME/~/XDG
//      spelling; a glob counts when its literal directory can reach the store.
//      A target computed at run time (a variable, a substitution) is refused
//      only when the command's words name a guarded spelling;
//   2. "outside the goal's lineage" for a cleo reviewer is judged against the
//      identities the host knows for the lineage: its OpenCode session ids and
//      the Cleo-Session / Cleo-Agent trailers of the range's commits, of the
//      credited steps and of the PR's own commits, and of commits the host
//      attributed to a lineage session. A lineage agent reviewing under an
//      unrelated CLEO identity it never committed with is not recognised;
//   3. accepted (above): the verdict half reads .cleo/, which a same-user
//      worker can write. Detected and audited, not prevented. In the same
//      class (round 8): a pinned binary is hashed and then executed, so a
//      same-user swap in the instant between the two is not caught (a
//      hash-then-exec TOCTOU window); and only the cleo entry file is hashed,
//      not the JavaScript it imports, nor node beyond its start-time pin.
//
// Pure on purpose; pinned by test/unit/delegation.test.ts.
import { posix } from "node:path"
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

/** One step of the act's GitHub proof (a commit that changed the protected set), with its proof. */
export type CommitFacts = Pick<RangeCommit, "sha" | "trailers"> & { github?: GithubProof }

/** A repository-relative path as git names it: normalized, never absolute and
 *  never above the root. undefined for anything else. */
export function repoPath(raw: string): string | undefined {
  if (!raw || raw.startsWith("/") || raw.includes("\\")) return undefined
  const p = posix.normalize(raw).replace(/\/+$/, "")
  return !p || p === "." || p === ".." || p.startsWith("../") || p.startsWith("/") ? undefined : p
}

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
