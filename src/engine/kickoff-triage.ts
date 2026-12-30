// Kickoff triage, pure and deterministic: route a new goal to continue, repair or consolidate an overlapping existing goal, or admit it as new.
// - The candidate's own folder is never its duplicate; launching an existing draft is not a new goal.
// - Archived and terminal (complete/failed/aborted/superseded) generations never block.
// - `supersedes: <slug>@<lock-prefix>` is an explicit owner replacement, so the predecessor is not a duplicate.
// - Overlap is near-identical intent OR outcome, or an identical title when neither contract is readable.
// - One overlap routes to continue (live run or valid draft) or repair (stopped, blocked, divergent, unreadable);
//   two or more route to consolidate, so duplicates merge before another goal is written.
// - `named` is the direct-start rule (T439): the caller named a written goal, so other drafts are alternatives, and only a goal with
//   the same intent words is the same work. Goals that are merely alike are listed in `similar` and never block.

import { similarity, tokenize } from "./similarity"
import { isTerminal } from "./state"

export const TRIAGE_DECISIONS = ["continue", "repair", "consolidate", "new"] as const
export type TriageDecision = (typeof TRIAGE_DECISIONS)[number]

/** Near-identical intent or outcome. Jaccard at 0.6 ignores shared scaffolding
 *  ("make X work") but catches a re-skinned version of the same work. */
export const DEFAULT_OVERLAP = 0.6

export type TriageCandidate = {
  /** The candidate's own existing folder (a draft being launched), if any. */
  slug?: string
  title: string
  intent: string
  outcome: string
  /** "<slug>@<lock-prefix>" — this goal deliberately replaces that one. */
  supersedes?: string
}

export type TriageGoal = {
  slug: string
  title: string
  status: string
  intent?: string
  outcome?: string
  runId?: string
  lock?: string
  sessionID?: string
  archived?: boolean
  /** Inventory's verdict: false for an invalid draft or a divergent run. */
  valid?: boolean
  issues?: string[]
}

export type TriageTarget = { slug: string; status: string; runId?: string; lock?: string }

export type TriageAssessment = {
  decision: TriageDecision
  target?: TriageTarget
  /** Every overlapping goal, most relevant first. More than one ⇒ consolidate. */
  targets: TriageTarget[]
  reason: string
  /** T439: unfinished goals that are alike but do not block this start; only for a named goal, absent when there are none. */
  similar?: TriageTarget[]
}

const ACTIVE = new Set(["running", "waiting", "verifying"])

/** Stable identity for a refusal: the slug, run and lock the owner must act on. */
export function describeTriageTarget(target: TriageTarget): string {
  const run = target.runId ? `run ${target.runId}` : "no run yet"
  const lock = target.lock ? `lock ${target.lock}` : "no lock"
  return `"${target.slug}" (${run}, ${lock}, status ${target.status})`
}

function targetOf(goal: TriageGoal): TriageTarget {
  return {
    slug: goal.slug,
    status: goal.status,
    ...(goal.runId ? { runId: goal.runId } : {}),
    ...(goal.lock ? { lock: goal.lock } : {}),
  }
}

/** Near-identical intent OR outcome. Falls back to the title only when neither
 *  side has a readable contract, so a torn/invalid draft stays comparable. */
export function overlapScore(candidate: TriageCandidate, goal: TriageGoal): number {
  const intent = similarity(candidate.intent, goal.intent ?? "")
  const outcome = similarity(candidate.outcome, goal.outcome ?? "")
  const byContract = Math.max(intent, outcome)
  if (byContract > 0) return byContract
  if (!goal.intent && !goal.outcome) return similarity(candidate.title, goal.title)
  return 0
}

const words = (text: string | undefined): string => (text ?? "").toLowerCase().replace(/\s+/g, " ").trim()

/**
 * T439: the same work: equal intent words. An intent that names nothing ("do it", "go on") tells no two goals apart, so then the outcome
 * decides; and the title when the other goal's contract cannot be read.
 */
export function sameWords(candidate: TriageCandidate, goal: TriageGoal): boolean {
  const pairs = goal.intent || goal.outcome ? [[candidate.intent, goal.intent], [candidate.outcome, goal.outcome]] : [[candidate.title, goal.title]]
  const telling = pairs.find((pair) => pair.some((text) => tokenize(text ?? "").length))
  return !!telling && words(telling[0]) === words(telling[1])
}

function invalid(goal: TriageGoal): boolean {
  return goal.valid === false || (Array.isArray(goal.issues) && goal.issues.length > 0)
}

function overlapping(candidate: TriageCandidate, goals: readonly TriageGoal[], threshold: number): Array<{ goal: TriageGoal; score: number }> {
  const candidateSlug = candidate.slug?.trim().toLowerCase()
  const superseded = candidate.supersedes?.split("@")[0]?.trim().toLowerCase()
  return goals
    .filter((goal) => !goal.archived)
    .filter((goal) => ![candidateSlug, superseded].includes(goal.slug.trim().toLowerCase()))
    .map((goal) => ({ goal, score: overlapScore(candidate, goal) }))
    .filter((match) => match.score >= threshold || sameWords(candidate, match.goal))
    .sort((a, b) => b.score - a.score || a.goal.slug.localeCompare(b.goal.slug))
}

/**
 * The kickoff decision for a candidate goal. Deterministic: the same candidate
 * and inventory always produce the same decision, targets and reason.
 */
export function triageKickoff(
  candidate: TriageCandidate,
  goals: readonly TriageGoal[],
  options: { threshold?: number; named?: boolean; /** Goals this one may run beside, whatever their words; only with `named`. */ alongside?: readonly string[] } = {},
): TriageAssessment {
  const threshold = options.threshold ?? DEFAULT_OVERLAP
  const matches = overlapping(candidate, goals, threshold)
    // A draft is a written proposal, not work in flight. When the owner names
    // an existing draft to start, other drafts are alternatives, not blockers;
    // when a NEW goal is being admitted, a matching draft is the cheaper route
    // and must be surfaced instead of duplicated.
    .filter((match) => !options.named || match.goal.status !== "draft")
  const open = matches.filter((match) => !isTerminal(match.goal.status))
  const blocking = options.named ? open.filter((match) => sameWords(candidate, match.goal) && !options.alongside?.includes(match.goal.slug)) : open
  const alike = open.filter((match) => !blocking.includes(match)).map((match) => targetOf(match.goal))
  const similar = alike.length ? { similar: alike } : {}
  const terminal = matches.filter((match) => isTerminal(match.goal.status))

  const reasonForHistory = terminal.length
    ? ` ${terminal.length === 1 ? "One finished generation" : `${terminal.length} finished generations`} (${terminal.map((m) => `"${m.goal.slug}"`).join(", ")}) overlap${terminal.length === 1 ? "s" : ""}, but finished work does not block a new attempt.`
    : ""

  if (!blocking.length)
    return {
      decision: "new",
      targets: [],
      ...similar,
      reason: alike.length
        ? `No other goal has these words; alike, and running beside it: ${alike.map(describeTriageTarget).join("; ")}.${reasonForHistory}`
        : `No existing goal in this project overlaps this work; it is not a duplicate.${reasonForHistory}`,
    }

  const targets = blocking.map((match) => targetOf(match.goal))
  if (targets.length > 1)
    return {
      decision: "consolidate",
      target: targets[0],
      targets,
      reason: `More than one existing goal covers this work: ${targets.map(describeTriageTarget).join("; ")}. Consolidate them before creating another goal.`,
    }

  const goal = blocking[0]!.goal
  const target = targets[0]!
  if (invalid(goal))
    return {
      decision: "repair",
      target,
      targets,
      reason: `Existing goal ${describeTriageTarget(target)} covers this work but needs repair (${goal.issues?.join("; ") || "its contract or run is invalid"}); repair it instead of creating a duplicate.`,
    }
  if (ACTIVE.has(goal.status))
    return {
      decision: "continue",
      target,
      targets,
      reason: `Existing goal ${describeTriageTarget(target)} is already running this work; continue it instead of creating a duplicate.`,
    }
  if (goal.status === "draft")
    return {
      decision: "continue",
      target,
      targets,
      reason: `Existing draft ${describeTriageTarget(target)} already covers this work; review and launch it instead of writing a duplicate.`,
    }
  return {
    decision: "repair",
    target,
    targets,
    reason: `Existing goal ${describeTriageTarget(target)} covers this work but its run is ${goal.status}; repair or resume it instead of creating a duplicate.`,
  }
}
