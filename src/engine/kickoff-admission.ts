// Kickoff triage and interview admission (T167, T168): the store-backed
// adapter over the pure `kickoff-triage.ts` and `interview.ts`. Pattern A:
// the host passes the project inventory as a callback (read fresh at every
// call, exactly as before) plus the contract/run readers and the ledger write.
// No Bun, no OpenCode. Moved out of app.ts unchanged (T222, slice 6 of
// docs/research/app-split-plan.md).
import type { Contract } from "../contract/types"
import type { GoalSummary } from "../rpc"
import { INTERVIEW_TOPICS, decideInterviewMode, planInterview, type GoalAnswers, type InterviewMode, type InterviewTopic } from "./interview"
import { triageKickoff, type TriageAssessment, type TriageGoal } from "./kickoff-triage"
import { isTerminal, type RunState, type Status } from "./state"
import type { LedgerInput, Store } from "./store"

export type InterviewDeps = {
  /** The project inventory — called each time it is read, never cached. */
  list: () => GoalSummary[]
  readContract(slug: string): ReturnType<Store["readContract"]>
  runOf(slug: string, runId: string): RunState | undefined
  contractOf(state: RunState): Contract | undefined
  ledger(slug: string, event: LedgerInput): void
}

/** T167: the same project inventory `goal_inventory` reports, reduced to the
 *  fields kickoff triage needs. Read fresh at every kickoff: a goal created
 *  since the last launch must be able to stop a duplicate. */
export function kickoffTriage(summaries: GoalSummary[], slug: string, contract: Contract, options: { includeDrafts?: boolean } = {}): TriageAssessment {
  const goals: TriageGoal[] = summaries.map((g) => ({
    slug: g.slug,
    title: g.title,
    status: g.status,
    ...(g.intent ? { intent: g.intent } : {}),
    ...(g.outcome ? { outcome: g.outcome } : {}),
    ...(g.runId ? { runId: g.runId } : {}),
    ...(g.lock ? { lock: g.lock } : {}),
    ...(g.sessionID ? { sessionID: g.sessionID } : {}),
    ...(g.archived ? { archived: true } : {}),
    ...(g.valid === false ? { valid: false } : {}),
    ...(g.issues ? { issues: g.issues } : {}),
  }))
  // The candidate's own folder is excluded: launching a draft is not a
  // duplicate of itself. A `supersedes` pointer is an owner replacement.
  return triageKickoff(
    { slug, title: contract.title, intent: contract.intent.verbatim, outcome: contract.outcome, ...(contract.supersedes ? { supersedes: contract.supersedes } : {}) },
    goals,
    options,
  )
}

/** T168: the existing goal's answers, as the shared interview sees them.
 *  Only an explicitly stated field counts: a parser default is not an owner
 *  decision, so `verification`, `budget` and `autonomy` are read from the raw
 *  text while criteria/protect/non-goals/escalation come from the contract. */
export function interviewAnswers(deps: InterviewDeps, slug: string): GoalAnswers | undefined {
  const row = deps.list().find((g) => !g.archived && g.slug === slug)
  if (!row) return undefined
  const read = deps.readContract(slug)
  const run = row.runId ? deps.runOf(slug, row.runId) : undefined
  const contract = run ? deps.contractOf(run) ?? read?.contract : read?.contract
  const text = read?.text ?? ""
  const explicit = (key: string) => new RegExp(`^${key}:`, "m").test(text)
  return {
    slug,
    status: row.status,
    ...(row.runId ? { runId: row.runId } : {}),
    ...(row.lock ? { lock: row.lock } : {}),
    ...(contract ? {
      intent: contract.intent.verbatim,
      outcome: contract.outcome,
      criteria: contract.criteria.length,
      ...(explicit("verification") ? { evidence: contract.verification.mode } : {}),
      protect: contract.protect,
      invariants: contract.invariants.length,
      nonGoals: contract.non_goals,
      escalation: contract.stop.escalate_when,
      autonomy: explicit("autonomy"),
      budget: explicit("budget"),
      ...(contract.priority ? { priority: contract.priority } : {}),
    } : {}),
    ...(row.issues?.length ? { issues: row.issues } : {}),
  }
}

/** T168: ONE question/decision engine for new, continue and optimize. It is
 *  read-only: it decides the mode (T167 triage and/or the owner's explicit
 *  choice), resolves what an existing contract already answers, and returns
 *  only the open decisions plus the one supported next step. It never writes
 *  a contract — a live change still goes through goal_propose_amendment. */
export function interviewPlan(deps: InterviewDeps, args: {
  mode?: InterviewMode
  slug?: string
  title?: string
  intent?: string
  outcome?: string
  change?: { text?: string; topics?: string[] }
  contradicts?: string[]
}) {
  const isTopic = (value: string): value is InterviewTopic => (INTERVIEW_TOPICS as readonly string[]).includes(value)
  const slug = args.slug?.trim() || undefined
  const goal = slug ? interviewAnswers(deps, slug) : undefined
  const intent = args.intent?.trim() || undefined
  const outcome = args.outcome?.trim() || undefined
  const change = args.change
    ? { ...(args.change.text?.trim() ? { text: args.change.text.trim() } : {}), ...(Array.isArray(args.change.topics) ? { topics: args.change.topics.filter(isTopic) } : {}) }
    : undefined
  const contradicts = (args.contradicts ?? []).filter(isTopic)
  // A triage is only meaningful with candidate text to compare; the existing
  // target itself is excluded, exactly as goal_prepare_launch does.
  let triage: TriageAssessment | undefined
  if (intent || outcome) {
    const goals: TriageGoal[] = deps.list().filter((g) => !g.archived).map((g) => ({
      slug: g.slug, title: g.title, status: g.status,
      ...(g.intent ? { intent: g.intent } : {}), ...(g.outcome ? { outcome: g.outcome } : {}),
      ...(g.runId ? { runId: g.runId } : {}), ...(g.lock ? { lock: g.lock } : {}),
      ...(g.sessionID ? { sessionID: g.sessionID } : {}),
      ...(g.valid === false ? { valid: false } : {}), ...(g.issues ? { issues: g.issues } : {}),
    }))
    triage = triageKickoff({
      ...(slug ? { slug } : {}),
      title: args.title?.trim() || goal?.outcome || intent || slug || "goal",
      intent: intent ?? "",
      outcome: outcome ?? "",
    }, goals)
  }
  const hasLiveGoal = deps.list().some((g) => !g.archived && g.slug !== goal?.slug && !isTerminal(g.status as Status) && g.status !== "draft")
  const plan = planInterview({
    ...(intent ? { intent } : {}),
    ...(args.title?.trim() ? { title: args.title.trim() } : {}),
    ...(outcome ? { outcome } : {}),
    ...(goal ? { goal } : {}),
    ...(triage ? { triage } : {}),
    ...(args.mode ? { requested: args.mode } : {}),
    ...(change ? { change } : {}),
    ...(contradicts.length ? { contradicts } : {}),
    hasLiveGoal,
  })
  // Never create a goal folder from a read-only plan: ledger only on a goal
  // that exists (or one the triage already resolved).
  const logged = goal?.slug ?? plan.target?.slug
  if (logged)
    deps.ledger(logged, {
      type: "interview-plan", mode: plan.mode, action: plan.action, allowed: plan.allowed,
      open: plan.open.map((s) => s.topic), ...(plan.target ? { target: plan.target } : {}),
    })
  return plan
}

/** One honest refusal naming the decision, the affected goal/run/lock and
 *  the fact that no run was created. */
export function triageRefusal(assessment: TriageAssessment): string {
  const mode = decideInterviewMode({ triage: assessment, requested: "new" })
  return `Launch refused (kickoff triage: ${assessment.decision}). ${assessment.reason} The shared interview resolves this as mode ${mode.mode}; a parallel goal for the same work is refused. No new run was created.`
}
