// T297 AC6 — a launch that continues the owner's standing directive. Owner
// ruling 2026-12-22: a goal brings something to the human only when it vastly
// changes the core direction. A contract may therefore cite, under
// `autonomy.launch`, an answer the OWNER already gave CLEO, and a launch of
// that contract then needs no card — but only while every one of these holds:
//
//   1. the contract cites a directive;
//   2. the launching session's lineage is read whole (the host's session
//      list), so nobody who may not decide is missing from `exclude`;
//   3. the engine itself re-proves the cited answer: `cleo ask show` says the
//      owner answered exactly that question with exactly that option
//      (human-decision.ts verifyOwnerAnswer);
//   4. the internal decider (T298) answers yes, at or above the threshold (never
//      below the engine default: launchThreshold, T336), to one question: does this contract continue the directive without adding
//      scope the owner did not ask for.
//
// Anything else authorizes nothing: the launch waits for the owner exactly as
// before, and the ledger says why. The owner's word is never taken from the
// contract: what the contract cites is only what is re-proved.
//
// This module is the pure part: the order of the decision, the state text the
// decider judges (built from the directive and the contract), the author's
// lineage, the outcome mapping, the ledger events and what the owner and the
// caller are told. src/server/app.ts wires it: it supplies the cleo runner and
// the decider and owns every write. No Bun, no OpenCode, no file access.
import { DECIDE_THRESHOLD_DEFAULT, LAUNCH_DIRECTIVE_OPTION, decideThreshold } from "../contract/types"
import type { Autonomy, Contract, Criterion } from "../contract/types"
import { goalLineage, parentOf, spawnedSessions, workerSessions, type SessionLink } from "./authority"
import type { CleoRun } from "./cleo-bridge"
import type { Decider, DeciderName, DeciderOutcome, DeciderRequest, UndecidedReason } from "./decider"
import { deciderFinding } from "./flag-decision"
import { HUMAN_DECISION_TIMEOUT_MS, verifyOwnerAnswer } from "./human-decision"
import type { RunState } from "./state"
import type { LedgerInput } from "./store"

/** The one question the internal decider is asked. */
export const LAUNCH_DIRECTIVE_QUESTION = "Does this contract continue the owner's directive without adding scope the owner did not ask for?"

/** The directive as the engine reads it: the decision the contract cites, its exact question, and the option the owner chose (the contract's, else "Yes"). */
export type StandingDirective = { decision: string; question: string; option: string }

/** The directive a contract cites, or undefined when it cites none: then every launch waits for the owner, exactly as before. Pure. */
export function launchDirective(autonomy: Pick<Autonomy, "launch">): StandingDirective | undefined {
  const cited = autonomy.launch
  if (!cited) return undefined
  return { decision: cited.decision, question: cited.question, option: cited.option ?? LAUNCH_DIRECTIVE_OPTION }
}

/** Where a directive stopped authorizing: the lineage could not be read whole; the owner's answer was not proven; the decider said no, or could not decide; or (`changed`) the draft moved while it was being read, so the proof was about other bytes. */
export type LaunchRefusalStage = "lineage" | "owner-answer" | "decider" | "changed"

/** All four held: the owner's answer is proven (through `via`, choosing `option`) and the decider agreed. */
export type AuthorizedLaunch = { kind: "authorized"; directive: StandingDirective; via: string; decider: DeciderName; decisionId: string; confidence: number; rationale: string }

/** The directive authorizes nothing, with why. `decider`, `answer`, `reason`, `detail` and `decisionId` are the decider's, when it was asked. */
export type RefusedLaunch = {
  kind: "unproven"
  directive: StandingDirective
  stage: LaunchRefusalStage
  why: string
  decider?: DeciderName
  answer?: "no" | "undecided"
  /** The decider's own reason: "answered-no", or why it declined. */
  reason?: UndecidedReason | "answered-no"
  detail?: string
  decisionId?: string
}

export type LaunchAuthorization = { kind: "none" } | AuthorizedLaunch | RefusedLaunch

/** The parts of a run record the launching session's lineage is read from. */
type RunLink = Pick<RunState, "slug" | "runId" | "sessionID" | "workers" | "parentSessionID" | "handoff">

/**
 * The launching session's lineage, as the flag path reads a run's
 * (src/server/app.ts flagGoal): the session itself; every session above it in
 * the host's list; every goal any of them ran or launched, with that goal's
 * workers, descendants and ancestors (goalLineage); and, through the host's
 * list, every session spawned below any of these, however deep (T297 AC2: a
 * plain subagent never ran a goal, so only the host's list names it). The
 * goal being launched has no run, so its lineage is the author's. Pure.
 */
export function launchExclude(sessionID: string, listed: readonly SessionLink[], runs: readonly RunLink[]): string[] {
  const parentOfSession = new Map(listed.map((s) => [s.id, s.parentID ?? undefined] as const))
  const above: string[] = []
  for (let id: string | undefined = sessionID; id && !above.includes(id); id = parentOfSession.get(id)) above.push(id)
  const chain = new Set(above)
  const roots = new Set(chain)
  for (const run of runs) {
    if (![...chain].some((s) => workerSessions(run).has(s) || parentOf(run) === s)) continue
    const lineage = goalLineage(run, runs)
    for (const s of lineage.workers) roots.add(s)
    for (const s of lineage.descendants) roots.add(s)
    for (const s of lineage.ancestors) roots.add(s)
  }
  return spawnedSessions(roots, listed)
}

/**
 * T336: the threshold the launch-directive decider is held to. A launch on a
 * directive skips the owner's card, so the contract it gates may not lower its
 * own bar: a `decide_threshold` below DECIDE_THRESHOLD_DEFAULT is clamped up to
 * it, and `clampedFrom` names the value the contract set (the caller ledgers
 * it once). A higher value is kept. The flag and retire paths read the
 * contract's threshold unchanged (decideThreshold). Pure.
 */
export function launchThreshold(autonomy: Pick<Autonomy, "decide_threshold">): { threshold: number; clampedFrom?: number } {
  const set = decideThreshold(autonomy)
  return set < DECIDE_THRESHOLD_DEFAULT ? { threshold: DECIDE_THRESHOLD_DEFAULT, clampedFrom: set } : { threshold: set }
}

/** T336: the one line that says a contract's lower decide_threshold was raised to the default for its launch directive. */
export const launchThresholdClampedEvent = (directive: StandingDirective, clamp: { threshold: number; clampedFrom: number }, facts: Pick<LaunchDirectiveFacts, "sessionID" | "lock" | "fresh">): LedgerInput => ({
  type: "launch-threshold-clamped",
  directive: directive.decision,
  set: clamp.clampedFrom,
  threshold: clamp.threshold,
  why: `the contract's decide_threshold ${clamp.clampedFrom} is below the engine default ${clamp.threshold}; a launch on the owner's standing directive is decided at ${clamp.threshold}`,
  sessionID: facts.sessionID,
  lock: facts.lock,
  fresh: facts.fresh,
})

export type LaunchStateInput = { contract: Contract; lock: string; directive: StandingDirective }

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()
const listed = (items: readonly string[]) => (items.length ? items.map((item) => `    - ${oneLine(item)}`) : ["    (none)"])
const criterionLine = (c: Criterion, invariant: boolean) => `    - ${c.id} (${invariant ? "invariant" : c.essential ? "essential" : "optional"}, ${c.check.kind}): ${oneLine(c.statement)}`

/**
 * The state the decider judges, built by the engine from the directive and
 * the contract: the locked draft (its SHA256, so a decision is bound to exact
 * bytes), the directive question and the option the owner chose, then the
 * contract's title, outcome, scope, non-goals, criteria and invariants.
 * Nothing here is the caller's word. Pure.
 */
export function launchStateText(input: LaunchStateInput): string {
  const { contract, lock, directive } = input
  return [
    `Launch asked for: goal "${contract.title}" (${contract.id}), contract SHA256 ${lock}. No run exists yet.`,
    `The owner's standing directive, as the contract cites it: CLEO decision ${directive.decision}, answered by the owner with "${directive.option}".`,
    `  Question the owner answered: ${directive.question}`,
    "The contract:",
    `  Title: ${contract.title}`,
    `  Outcome: ${contract.outcome}`,
    "  Scope in:",
    ...listed(contract.scope.in),
    "  Scope out:",
    ...listed(contract.scope.out),
    "  Non-goals:",
    ...listed(contract.non_goals),
    "  Criteria:",
    ...(contract.criteria.length ? contract.criteria.map((c) => criterionLine(c, false)) : ["    (none)"]),
    "  Invariants:",
    ...(contract.invariants.length ? contract.invariants.map((c) => criterionLine(c, true)) : ["    (none)"]),
  ].join("\n")
}

export type LaunchDirectiveRequest = {
  contract: Contract
  /** The locked contract's SHA256: the state names it, and the decision's goal names its first 12 characters. */
  lock: string
  /** The session asking to launch: the decision's author, never on a panel. */
  author: string
  /** The author's lineage and every session it spawned (launchExclude): nobody here may sit on a panel. */
  exclude: string[]
  /** Set when `exclude` may be incomplete (the host's session list was missing, failed, malformed or did not settle), saying why. A directive then authorizes nothing: the decider is not even asked. */
  excludeIncomplete?: string
  /** The CLEO task the decision is linked to, when the goal has one. */
  task?: string
}

/** The decider's request for one launch. Its goal is the locked draft, not a run (none exists yet): `launch@<lock>` names it, so two launches of other bytes never share a recorded decision. */
function launchDeciderRequest(request: LaunchDirectiveRequest): DeciderRequest {
  return {
    question: LAUNCH_DIRECTIVE_QUESTION,
    state: launchStateText({ contract: request.contract, lock: request.lock, directive: launchDirective(request.contract.autonomy)! }),
    threshold: launchThreshold(request.contract.autonomy).threshold,
    author: request.author,
    exclude: request.exclude,
    ...(request.excludeIncomplete ? { excludeIncomplete: request.excludeIncomplete } : {}),
    ...(request.task ? { task: request.task } : {}),
    goal: { slug: request.contract.id, runId: `launch@${request.lock.slice(0, 12)}` },
  }
}

/** Why the decider did not say yes, in its own words. */
const launchRefusedWhy = (decider: { decider: DeciderName; answer: "no" | "undecided"; reason: UndecidedReason | "answered-no"; detail: string; decisionId?: string }) =>
  decider.answer === "no"
    ? `the internal decider answered no${decider.decisionId ? ` (decision ${decider.decisionId})` : ""}: ${deciderFinding(decider.detail).replace(/[.\s]+$/, "")}`
    : `the internal decider was undecided (${decider.reason}: ${decider.detail})`

/**
 * Decide whether the owner's standing directive authorizes this launch, in
 * this order, stopping at the first that fails:
 *
 *   1. the contract cites a directive, else `none` (nothing is read or asked);
 *   2. the author's lineage is whole, else the decider is not asked (a session
 *      the author spawned might be missing from `exclude`);
 *   3. the owner's own answer is proven through `cleo ask show`, bounded by
 *      `timeoutMs` (human-decision.ts verifyOwnerAnswer), else the decider is
 *      not asked: an answer that is not the owner's authorizes nothing;
 *   4. the internal decider answers yes at or above the threshold.
 *
 * A decider that throws decided nothing. The decider's own ledger line is
 * written by its chain (deciderChain's sink).
 */
export async function authorizeLaunch(request: LaunchDirectiveRequest, ports: { runCleo: CleoRun; decide: Decider }, timeoutMs = HUMAN_DECISION_TIMEOUT_MS): Promise<LaunchAuthorization> {
  const directive = launchDirective(request.contract.autonomy)
  if (!directive) return { kind: "none" }
  if (request.excludeIncomplete)
    return { kind: "unproven", directive, stage: "lineage", why: `the host's session list is incomplete (${request.excludeIncomplete}), so a session the launching session spawned may be missing and nobody can be shown to be outside its lineage; the decider was not asked` }
  const owner = await verifyOwnerAnswer(ports.runCleo, { decisionId: directive.decision, question: directive.question, option: directive.option, questionWhy: "its question is not the directive question the contract cites" }, timeoutMs)
  if (!owner.proven) return { kind: "unproven", directive, stage: "owner-answer", why: `the owner's answer is not proven: ${owner.why}` }
  let outcome: DeciderOutcome
  try {
    outcome = await ports.decide.decide(launchDeciderRequest(request))
  } catch (error) {
    // A decider that throws decided nothing: the owner is asked, never skipped.
    outcome = { decided: false, decider: "system-one", reason: "unavailable", detail: `the internal decider failed: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (outcome.decided && outcome.answer) return { kind: "authorized", directive, via: owner.via, decider: outcome.decider, decisionId: outcome.decisionId, confidence: outcome.confidence, rationale: outcome.rationale }
  const answer = outcome.decided ? "no" : "undecided"
  const reason = outcome.decided ? "answered-no" : outcome.reason
  const detail = outcome.decided ? outcome.rationale : outcome.detail
  return { kind: "unproven", directive, stage: "decider", why: launchRefusedWhy({ decider: outcome.decider, answer, reason, detail, ...(outcome.decided ? { decisionId: outcome.decisionId } : {}) }), decider: outcome.decider, answer, reason, detail, ...(outcome.decided ? { decisionId: outcome.decisionId } : {}) }
}

/** What both launch-directive events name: the session that asked, the contract, and who was barred from deciding. An unproven directive is journalled before any review exists (the card's, or none), so it names no review. */
export type LaunchDirectiveFacts = { sessionID: string; lock: string; fresh: boolean; exclude?: string[]; excludeIncomplete?: string }

/** The sessions barred from the deciding panel, when the caller named them, and whether that list is whole. */
const excluded = (facts: LaunchDirectiveFacts): { excluded?: string[]; excludeIncomplete?: string } => ({
  ...(facts.exclude ? { excluded: facts.exclude } : {}),
  ...(facts.excludeIncomplete ? { excludeIncomplete: facts.excludeIncomplete } : {}),
})

/** The line that says a launch ran on the owner's standing directive: the review it settled, the decision it cites, the option and channel the owner's answer was proven through, and the decider's own decision. */
export function standingDirectiveEvent(a: AuthorizedLaunch, facts: LaunchDirectiveFacts & { reviewId: string }, threshold: number): LedgerInput {
  return {
    type: "launch-standing-directive",
    directive: a.directive.decision,
    question: a.directive.question,
    option: a.directive.option,
    via: a.via,
    decisionId: a.decisionId,
    decider: a.decider,
    confidence: a.confidence,
    threshold,
    reviewId: facts.reviewId,
    sessionID: facts.sessionID,
    lock: facts.lock,
    fresh: facts.fresh,
    ...excluded(facts),
  }
}

/** The line that says why a launch still waits for the owner, and how far the directive got. */
export function directiveUnprovenEvent(r: RefusedLaunch, facts: LaunchDirectiveFacts): LedgerInput {
  return {
    type: "launch-directive-unproven",
    directive: r.directive.decision,
    stage: r.stage,
    why: r.why,
    sessionID: facts.sessionID,
    lock: facts.lock,
    fresh: facts.fresh,
    ...(r.decider ? { decider: r.decider } : {}),
    ...(r.answer ? { answer: r.answer } : {}),
    ...(r.reason ? { reason: r.reason } : {}),
    ...(r.detail ? { detail: r.detail } : {}),
    ...(r.decisionId ? { decisionId: r.decisionId } : {}),
    ...excluded(facts),
  }
}

/** The one transcript line, written before the admission runs: the launch continues the owner's directive, and the owner was not asked. */
export const launchDirectiveNotice = (slug: string, a: AuthorizedLaunch) =>
  `◎ Launch ${slug}: continuing the owner's standing directive. The owner answered "${a.directive.option}" to "${a.directive.question}" (CLEO decision ${a.directive.decision}, via ${a.via}), and the internal decider found that this contract continues it (${a.decider}, decision ${a.decisionId}, confidence ${a.confidence}). The recommended option is taken on this exact contract; no launch card was raised.`

/** What the caller is told: the launch's own result first, then what authorized it. */
export const launchDirectiveMessage = (a: AuthorizedLaunch, result: string) =>
  `${result} Authorized by the owner's standing directive (CLEO decision ${a.directive.decision}): the internal decider found that this contract continues it (decision ${a.decisionId}, confidence ${a.confidence}), so no launch card was raised.`
