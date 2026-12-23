// T297 — the retire path's internal decision (AC5). Owner ruling 2026-12-22: a
// goal brings something to the human only when it vastly changes the core
// direction. An abort or an archive of a run that is moot, superseded or
// cannot meet its outcome changes no direction, so under `autonomy.decide:
// [retire]` the engine asks its internal decider (T298) one yes/no question
// before it would confirm with the owner, and a confident yes retires the run
// with no owner form.
//
// This module is the pure part: which retires are decidable, the question, the
// state text the decider judges (built from what the HOST recorded, with the
// caller's word labelled as its claim), the outcome mapping, the ledger events
// and what the caller is told. src/server/app.ts wires it: it supplies the
// decider, runs the act on the owner-act path and owns every write. No Bun, no
// OpenCode, no file access.
import type { Contract } from "../contract/types"
import type { Standing } from "./authority"
import type { Decider, DeciderName, DeciderOutcome, DeciderRequest, UndecidedReason } from "./decider"
import { deciderFinding, retireReason } from "./flag-decision"
import type { RunState } from "./state"
import type { LedgerInput } from "./store"

/** The acts that retire a run: abort ends it, archive files a finished one away. Nothing else is ever decided here. */
export const RETIRE_ACTIONS = ["abort", "archive"] as const
export type RetireAction = (typeof RETIRE_ACTIONS)[number]
export const isRetireAction = (action: string): action is RetireAction => (RETIRE_ACTIONS as readonly string[]).includes(action)

/** The one question. */
export const RETIRE_QUESTION = "Is this run moot, superseded or unable to meet its outcome, so that retiring it changes no core direction?"

/**
 * Which abort or archive calls go to the decider. Everything else is today's
 * native confirmation: the contract does not list `retire` in `autonomy.decide`
 * (T299: absent means nothing is decided internally), or a `kind: human`
 * criterion still waits for the owner (CORE_DIRECTION's "human-criterion"): the
 * contract named the owner. A human criterion waits until the owner approves
 * it; the host records an unsigned one as `by: "human"` with another status
 * ("awaiting owner sign-off"). Pure.
 */
export function decidableRetire(contract: Contract | undefined, state: Pick<RunState, "criteria">): { ok: true } | { ok: false; why: string } {
  if (!contract?.autonomy.decide?.includes("retire")) return { ok: false, why: "the contract does not decide retires inside the system" }
  const waiting = contract.criteria.find((c) => {
    const recorded = state.criteria[c.id]
    return c.check.kind === "human" && !(recorded?.by === "human" && recorded.status === "pass")
  })
  if (waiting) return { ok: false, why: `${waiting.id} is a kind:human criterion the owner has not approved; the contract named the owner` }
  return { ok: true }
}

export type RetireStateInput = {
  contract: Contract
  state: Pick<RunState, "runId" | "turn" | "status" | "reason" | "flags" | "progress" | "criteria" | "steps">
  action: RetireAction
  /** The caller's reason for asking, when it gave one: shown last, labelled as its claim. */
  reason?: string
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()
const when = (at: number | undefined) => (at === undefined ? "" : ` at ${new Date(at).toISOString()}`)

/**
 * The state the decider judges, built by the engine from what the host
 * recorded: the goal and its outcome, the run's status and reason, the flags
 * and the last progress note (the worker's own words, labelled), each
 * criterion's status, by and detail, the plan steps, and last the caller's
 * reason, labelled as the caller's claim. Nothing here is the caller's word
 * but that claim. Pure.
 */
export function retireStateText(input: RetireStateInput): string {
  const { contract, state, action, reason } = input
  const flags = state.flags ?? []
  const progress = state.progress
  const criteria = [...contract.criteria, ...contract.invariants]
  return [
    `Goal "${contract.title}" (${contract.id}), run ${state.runId}, turn ${state.turn}.`,
    `Outcome the owner wants: ${contract.outcome}`,
    `Host's record of the run: ${state.status}${state.reason ? ` — ${oneLine(state.reason)}` : ""}.`,
    `Act asked for: ${action}.`,
    `Flags the worker raised (NOT verified; ${flags.length} recorded):`,
    ...(flags.length ? flags.map((f) => `  - ${f.criterion ? `${f.criterion}: ` : ""}${f.kind}${when(f.at)}: ${oneLine(f.reason)}`) : ["  (none recorded)"]),
    `Worker's last progress note (NOT verified${progress ? `; turn ${progress.turn}` : ""}): ${progress ? oneLine(progress.note) : "(none recorded)"}`,
    "Host's record of each criterion:",
    ...(criteria.length
      ? criteria.map((c) => {
          const recorded = state.criteria[c.id] ?? { status: "unknown" as const, rejections: 0 }
          return `  - ${c.id} (${c.check.kind}${contract.invariants.includes(c) ? ", invariant" : c.essential ? ", essential" : ", optional"}): ${recorded.status}${recorded.by ? ` by ${recorded.by}` : ""}${when(recorded.at)}${
            recorded.detail ? `; ${oneLine(recorded.detail)}` : ""
          }; rejected ${recorded.rejections} time(s).`
        })
      : ["  (none)"]),
    "Plan steps:",
    ...(contract.plan.length ? contract.plan.map((s) => `  - ${s.id} ${state.steps[s.id] ?? "pending"}: ${s.title}`) : ["  (none)"]),
    `Caller's claim (NOT verified; the session asking for this ${action}): ${reason ? oneLine(reason) : "no reason given"}`,
  ].join("\n")
}

export type DecidedRetire = { kind: "retired"; decider: DeciderName; decisionId: string; confidence: number; rationale: string }

export type RetireFallback = {
  kind: "fallback"
  decider: DeciderName
  answer: "no" | "undecided"
  /** The decider's own reason: "answered-no", or why it declined. */
  reason: UndecidedReason | "answered-no"
  detail: string
  decisionId?: string
}

export type RetireDecision = DecidedRetire | RetireFallback

/**
 * Ask the decider the one question. A decided yes at or above the threshold
 * retires the run; a decided no, an undecided answer, or a decider that fails
 * is today's confirmation for the owner, with the decider's own reason. The
 * decider's own ledger line is written by its chain (deciderChain's sink).
 */
export async function decideRetire(decider: Decider, request: DeciderRequest): Promise<RetireDecision> {
  let outcome: DeciderOutcome
  try {
    outcome = await decider.decide(request)
  } catch (error) {
    // A decider that throws decided nothing: the owner is asked, never skipped.
    outcome = { decided: false, decider: "system-one", reason: "unavailable", detail: `the internal decider failed: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (outcome.decided && outcome.answer) return { kind: "retired", decider: outcome.decider, decisionId: outcome.decisionId, confidence: outcome.confidence, rationale: outcome.rationale }
  return {
    kind: "fallback",
    decider: outcome.decider,
    answer: outcome.decided ? "no" : "undecided",
    reason: outcome.decided ? "answered-no" : outcome.reason,
    detail: outcome.decided ? outcome.rationale : outcome.detail,
    ...(outcome.decided ? { decisionId: outcome.decisionId } : {}),
  }
}

/** What every retire event of this decision names: the run, the act asked for, who asked from where, and who was barred from deciding. */
export type RetireEventFacts = { runId: string; lock: string; turn: number; action: RetireAction; actorSessionID: string; standing: Standing | "unknown"; /** The request's `exclude`: the goal's lineage and every session spawned below it, journalled as `excluded` with the decision. */ exclude?: string[]; /** Why `exclude` may be incomplete (the host's session list failed closed), journalled as `excludeIncomplete`. */ excludeIncomplete?: string }

/** The sessions barred from the deciding panel, when the caller named them, and whether that list is whole. */
const excluded = (facts: RetireEventFacts): { excluded?: string[]; excludeIncomplete?: string } => ({
  ...(facts.exclude ? { excluded: facts.exclude } : {}),
  ...(facts.excludeIncomplete ? { excludeIncomplete: facts.excludeIncomplete } : {}),
})

/** The decision an abort or archive runs on when the decider, not the owner, authorized it: what the act's own authority line names. */
export type DeciderAct = { decider: DeciderName; decisionId: string; confidence: number; standing: Standing | "unknown"; /** The run's reason and transcript line: who decided, and what was found. */ reason: string }

/** The line that says the run was aborted or archived because the internal decider found it moot. */
export function retireDecidedEvent(d: DecidedRetire, facts: RetireEventFacts, threshold: number): LedgerInput {
  return {
    type: "retire-decided",
    runId: facts.runId,
    lock: facts.lock,
    turn: facts.turn,
    action: facts.action,
    actorSessionID: facts.actorSessionID,
    decider: d.decider,
    decisionId: d.decisionId,
    confidence: d.confidence,
    threshold,
    rationale: d.rationale,
    standing: facts.standing,
    ...excluded(facts),
    reason: retireReason(d),
  }
}

/** The line that says why an abort or archive still went to the owner. */
export function retireFallbackEvent(d: RetireFallback, facts: RetireEventFacts): LedgerInput {
  return {
    type: "retire-fallback",
    runId: facts.runId,
    lock: facts.lock,
    turn: facts.turn,
    action: facts.action,
    actorSessionID: facts.actorSessionID,
    standing: facts.standing,
    ...excluded(facts),
    decider: d.decider,
    answer: d.answer,
    reason: d.reason,
    detail: d.detail,
    ...(d.decisionId ? { decisionId: d.decisionId } : {}),
  }
}

const capitalize = (action: string) => `${action[0]!.toUpperCase()}${action.slice(1)}`

/** What the caller is told when the run was retired by the decision. */
export const retireDecidedMessage = (d: DecidedRetire, action: RetireAction, result: string) =>
  `${capitalize(action)} decided inside the system: ${retireReason(d)} ${result} The owner was not asked.`

/** Why the owner is asked instead: the decider's own words, for the caller's result. */
export function retireFallbackWhy(d: RetireFallback): string {
  return d.answer === "no"
    ? `the internal decider answered no${d.decisionId ? ` (decision ${d.decisionId})` : ""}: ${deciderFinding(d.detail).replace(/[.\s]+$/, "")}`
    : `the internal decider was undecided (${d.reason}: ${d.detail})`
}

/** The one transcript line the goal's session gets when a finished run was archived by the decision (an abort's own line names the decider). */
export const retireNotice = (d: DecidedRetire) =>
  `◎ goal archived inside the system: ${retireReason(d)} The run is moot, superseded or unable to meet its outcome, so the owner was not asked.`
