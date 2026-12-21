// T197/T216 — delegated and lineage owner acts over protected changes.
//
// The owner may delegate named act classes (rebase, bless) to a lead agent so
// a goal never waits on a human (contract `autonomy.delegate`). ADR-097 A1
// section 8 keeps two rules:
//
//   - the worker of a goal, and anything spawned below it, is never a
//     delegate (it would bless its own oracle edits);
//   - a delegated act over a protected path needs every protected-path commit
//     in its range proven outside the worker run.
//
// What proves it (owner decision, T197 review round 2):
//
//   BLESS (delegated, and T216's lineage bless): only GitHub. Every
//   protected-path commit in range is reachable from the freshly fetched
//   remote default branch AND arrived through a merged PR that carries a met
//   cleo review verdict, on every criterion of EVERY task it closes (Closes:
//   lines; Refs: never counts), from a session outside the goal's lineage. A gh,
//   network or cleo failure is unknown, and refused. The owner keeps their
//   own bless.
//
//   REBASE (delegated): the GitHub proof above, or the host's local record:
//   an ancestor of the run's start commit, or a commit the host credited to a
//   lead turn. A lead turn is credited only with commits whose objects were
//   created during that turn, that the lead's own shell call attested (the
//   host's reference-transaction hook records the refs that call's own git
//   processes commit, before any repo hook runs; a process without that
//   environment, such as a worker's leftover background job, an IDE, another
//   tool, or a repo hook the call chains to, attests nothing), by a session outside the worker lineage, while no other
//   turn was in flight. A commit created during a worker-lineage turn is
//   marked the worker's and is never downgraded. Anything else is
//   unattributable and refused. The local record lives outside the worktree
//   in host storage; a missing or unreadable record refuses.
//   T216: a lineage lead (parent or ancestor) with no delegation may rebase
//   over a protected change through the GitHub proof only.
//
// Residual limits (fail-open cases this cannot see, documented on purpose;
// the round-3 review accepts the first and third):
//   1. a worker process running as the same OS user that reads the lead's
//      environment, or peeks into the host's attestation directory (it is
//      write+search only, so this takes a deliberate chmod), while the lead's
//      shell call runs, could attest its own commit made inside that window;
//   2. a shell write whose target is computed at run time is refused outright
//      only while a live run delegates (autonomy.delegate: the host store and
//      the attestation carry weight only then). In a protect-only run it is
//      refused only when its words name a guarded spelling, so ordinary work
//      such as `cp $f backup/` keeps running; a computed path with no guarded
//      word in it is not refused there. Every literal, symlinked, aliased or
//      $HOME/~/XDG spelling is refused in every run (src/server/host-guard.ts);
//   3. "outside the goal's lineage" for a cleo reviewer is judged against the
//      identities the host knows for the lineage: its OpenCode session ids and
//      the Cleo-Session / Cleo-Agent trailers of commits the host attributed to
//      a lineage session. A lineage agent reviewing under an unrelated CLEO
//      identity it never committed with is not recognised.
//
// Pure on purpose; pinned by test/unit/delegation.test.ts.
import type { RangeCommit } from "../util/git"
import { DELEGABLE_ACTS, type DelegableAct } from "../contract/types"
import type { Standing } from "./authority"

export const isDelegable = (action: string): action is DelegableAct => (DELEGABLE_ACTS as readonly string[]).includes(action)

/** Who the host saw make a commit: a turn of `by`, judged worker or lead. */
export type Attribution = { by: string; as: "worker" | "lead" }

/** The GitHub proof for one commit. */
export type GithubProof =
  | { verified: true; pr: number; tasks: string[]; reviewer: { sessionId: string; agentId?: string } }
  | { verified: false; why: string; pr?: number }

export type Provenance = {
  /** Sessions of the goal's worker and of every goal spawned below it. */
  workerSessions: ReadonlySet<string>
  /** Run ids of those goals. */
  workerRuns: ReadonlySet<string>
  /** The run's recorded start commit; absent: never recorded (or the host record is unreadable). */
  startCommit?: string
}

/** One protected-path commit in range, with the facts read from git, the
 *  host's record and GitHub. */
export type CommitFacts = Pick<RangeCommit, "sha" | "trailers"> & { beforeStart: boolean | undefined; seen?: Attribution; github?: GithubProof }

export type CommitJudgement = { sha: string; verdict: "outside" | "worker" | "unattested"; why: string; pr?: number }

const tokens = (text: string) => new Set(text.split(/[^A-Za-z0-9_-]+/).filter(Boolean))

/** The GitHub proof as a judgement, for a bless (the only proof it takes). */
function byGithub(c: CommitFacts): CommitJudgement {
  const g = c.github
  if (g?.verified) return { sha: c.sha, verdict: "outside", why: `merged in PR #${g.pr} with a met cleo review by ${g.reviewer.agentId ?? g.reviewer.sessionId}, outside the goal's lineage`, pr: g.pr }
  return { sha: c.sha, verdict: "unattested", why: g?.why ?? "it has no GitHub proof (merged PR with a cleo review verdict from outside the lineage)", ...(g?.pr ? { pr: g.pr } : {}) }
}

/** Whose commit this is, as far as the host can prove. For a bless only the
 *  GitHub proof counts; for a rebase the GitHub proof or the local record. */
export function judgeCommit(commit: CommitFacts, p: Provenance, mode: "bless" | "rebase" = "rebase"): CommitJudgement {
  if (mode === "bless" || commit.github?.verified) return byGithub(commit)
  const sha = commit.sha
  if (commit.seen?.as === "worker" || (commit.seen && p.workerSessions.has(commit.seen.by)))
    return { sha, verdict: "worker", why: `the host saw it created during a turn of worker session ${commit.seen.by}` }
  const named = tokens(commit.trailers)
  const session = [...p.workerSessions].find((s) => named.has(s))
  if (session) return { sha, verdict: "worker", why: `its trailer names worker session ${session}` }
  const runId = [...p.workerRuns].find((r) => named.has(r))
  if (runId) return { sha, verdict: "worker", why: `its trailer names worker run ${runId}` }
  if (commit.beforeStart === true) return { sha, verdict: "outside", why: "an ancestor of the run's start commit" }
  if (commit.seen?.as === "lead") return { sha, verdict: "outside", why: `the lead session ${commit.seen.by}'s own shell call created it, outside the worker lineage` }
  return { sha, verdict: "unattested", why: commit.beforeStart === undefined ? "git could not tell whether it predates the run" : "made after the run started, and neither the host nor GitHub proves a session outside the worker lineage made it" }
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
  provenance: Provenance
  range: { known: boolean; why?: string }
}): DelegationDecision | undefined {
  const { action, slug } = input
  if (!isDelegable(action) || !input.delegate?.includes(action)) return undefined
  const refuse = (reason: string, judged: CommitJudgement[] = []): DelegationDecision => ({ allowed: false, act: action, reason: `Refused (delegation): ${reason} The owner's form, or a session outside goal "${slug}"'s lineage, can still ${action}. Nothing changed.`, judged })
  if (input.standing === "worker" || input.standing === "descendant")
    return refuse(`autonomy.delegate never covers the goal's own worker or a session spawned below it.`)
  if (input.standing === "unknown") return refuse("the acting session's ancestry could not be read, so it cannot be shown to be a non-worker lead.")
  if (action === "rebase" && !input.provenance.startCommit) return refuse("the host's attribution record for this run is missing or unreadable, so no commit can be shown to predate it or to be a lead's.")
  if (!input.range.known) return refuse(`the range of this act is unknown: ${input.range.why ?? "git could not list it"}.`)
  const judged = input.commits.map((c) => judgeCommit(c, input.provenance, action === "bless" ? "bless" : "rebase"))
  const worker = judged.filter((j) => j.verdict === "worker")
  if (worker.length) return refuse(`a protected-path commit in the range was made by the worker run: ${listed(worker)}.`, judged)
  const unattested = judged.filter((j) => j.verdict === "unattested")
  if (unattested.length)
    return refuse(action === "bless"
      ? `a delegated bless needs every protected-path commit merged on the default branch through a PR with a cleo review verdict from a session outside the goal's lineage; missing for ${listed(unattested)}.`
      : `a protected-path commit in the range is not proven to be outside the worker run: ${listed(unattested)}.`, judged)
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
  const judged = input.commits.map(byGithub)
  const missing = judged.filter((j) => j.verdict !== "outside")
  if (missing.length) return refuse(`the review is missing for ${listed(missing)}.`, judged)
  return { allowed: true, judged }
}
