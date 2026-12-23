// T297 — the flag path's internal decision. Owner ruling 2026-12-22: a goal
// brings something to the human only when it vastly changes the core
// direction. A flag whose cause lies OUTSIDE the criterion's statement (a check
// that compares against a version that moved on) is routine, and the engine
// decides it inside the system instead of stopping for the owner.
//
// This module is the pure part: which flags are decidable, the three yes/no
// questions and their order, the state text the decider judges (built from
// what the HOST recorded, with the worker's word labelled as its claim), the
// outcome mapping and the ledger events. src/server/app.ts wires it: it
// supplies the decider (T298), applies an outcome to the run and owns every
// write. No Bun, no OpenCode; node:fs only reads the run's own host receipts.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import type { Autonomy, Contract, Criterion } from "../contract/types"
import type { Decider, DeciderName, DeciderOutcome, DeciderRequest, UndecidedReason } from "./decider"
import type { CriterionState, RunState } from "./state"
import type { LedgerInput } from "./store"

/** The questions, asked in this order; the first "no" or undecided answer ends the decision. */
export const FLAG_QUESTIONS = {
  routine: "Is this flag routine: the criterion's statement still describes what the owner wants, and only its check, or something the check depends on, is wrong or has moved?",
  holds: "Going only by the host's own recorded evidence, does the criterion's statement hold for this run?",
  moot: "Is this run moot for this criterion: it cannot be met, and the outcome is superseded or no longer wanted?",
} as const

export type FlagStage = keyof typeof FLAG_QUESTIONS

/** The kinds the engine may decide. "unsafe" is never one: safety is the owner's. */
const DECIDABLE_KINDS = ["contradictory", "impossible"] as const

export type DecidableFlag = { ok: true; criterion: Criterion; kind: (typeof DECIDABLE_KINDS)[number]; reason: string }

/**
 * Which goal_flag calls go to the decider. Everything else is today's stop for
 * the owner: the contract does not list `flag` in `autonomy.decide`, the kind
 * is unsafe, no criterion is named, the id is not a criterion (an invariant is
 * the owner's rail, not a routine check), or the criterion is `kind: human`
 * (CORE_DIRECTION's "human-criterion"). Pure.
 */
export function decidableFlag(
  contract: Contract | undefined,
  args: { kind?: unknown; criterion?: unknown; reason?: unknown },
): DecidableFlag | { ok: false; why: string } {
  const kind = String(args.kind ?? "")
  if (kind !== "contradictory" && kind !== "impossible") return { ok: false, why: "an unsafe flag is never decided internally" }
  if (!contract?.autonomy.decide?.includes("flag")) return { ok: false, why: "the contract does not decide flags inside the system" }
  const id = String(args.criterion ?? "").toUpperCase()
  if (!id) return { ok: false, why: "the flag names no criterion" }
  const criterion = contract.criteria.find((c) => c.id === id)
  if (!criterion) return { ok: false, why: `${id} is not a criterion the run may decide` }
  if (criterion.check.kind === "human") return { ok: false, why: "a kind:human criterion is the owner's to decide" }
  return { ok: true, criterion, kind, reason: String(args.reason ?? "").slice(0, 800) }
}

/** The most receipts read, and the most bytes shown of each. */
export const RECEIPT_FILES = 8
export const RECEIPT_BYTES = 8 * 1024
/** Host receipts about the run's checks. Never the contract copies, amendment records or a verifier's prose. */
const RECEIPT_NAME = /^(?:engine-provenance|verify-(?:turn|tick)-.*|rehearsal)\.json$/

export type HostReceipt = { name: string; excerpt: string }

/** The verdict lines about one criterion: its own line and the indented lines under it. Pure. */
export function verdictLinesFor(lines: readonly string[], criterion: string): string[] {
  const out: string[] = []
  let on = false
  for (const line of lines) {
    if (/^\S/.test(line)) on = line.startsWith(`${criterion} `)
    if (on) out.push(line)
  }
  return out
}

type Json = Record<string, any>

/** What a receipt says about this criterion, as the host wrote it (no worker text rides along). */
function receiptProjection(name: string, data: unknown, criterion: string): unknown {
  const json = data && typeof data === "object" ? (data as Json) : undefined
  if (!json) return data
  if (name.startsWith("verify-")) {
    // The in-process engine nests its record under `outcome`; the tick writes the outcome itself.
    const outcome = (json.outcome ?? json) as Json
    const results: Json[] = Array.isArray(outcome.results) ? outcome.results : []
    return {
      source: json.source,
      passed: outcome.passed,
      integrity: outcome.integrity,
      criterion: results.find((r) => r?.id === criterion) ?? null,
      lines: verdictLinesFor(Array.isArray(outcome.lines) ? outcome.lines.map(String) : [], criterion),
    }
  }
  if (name === "rehearsal.json") {
    const results: Json[] = Array.isArray(json.results) ? json.results : []
    return { at: json.at, criterion: results.filter((r) => r?.id === criterion) }
  }
  const { openCodeVersion, packageVersion, source, observedAt, status } = json
  return { openCodeVersion, packageVersion, source, observedAt, status }
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** A receipt as the decider sees it: the projection when it is JSON, else its first bytes. Never above RECEIPT_BYTES. Pure. */
export function receiptExcerpt(name: string, text: string, criterion: string): string {
  let shown = text
  try {
    shown = JSON.stringify(receiptProjection(name, JSON.parse(text), criterion))
  } catch {
    // a torn or non-JSON receipt is shown as its first bytes
  }
  const bytes = encoder.encode(shown)
  return bytes.length <= RECEIPT_BYTES ? shown : `${decoder.decode(bytes.subarray(0, RECEIPT_BYTES))}… [cut at ${RECEIPT_BYTES} bytes]`
}

/**
 * The host's receipts of this run under evidence/<runId>/, oldest first, at
 * most RECEIPT_FILES of them. An absent folder, or none yet, is an empty list.
 */
export function readHostReceipts(dir: string, criterion: string): HostReceipt[] {
  if (!existsSync(dir)) return []
  const files = readdirSync(dir)
    .filter((name) => RECEIPT_NAME.test(name))
    .flatMap((name) => {
      const path = join(dir, name)
      try {
        return [{ name, path, at: statSync(path).mtimeMs }]
      } catch {
        return []
      }
    })
    .sort((a, b) => a.at - b.at)
    .slice(-RECEIPT_FILES)
  const out: HostReceipt[] = []
  for (const file of files) {
    let text: string
    try {
      text = readFileSync(file.path, "utf8")
    } catch {
      continue
    }
    out.push({ name: file.name, excerpt: receiptExcerpt(file.name, text, criterion) })
  }
  return out
}

export type FlagStateInput = {
  contract: Contract
  state: Pick<RunState, "runId" | "turn" | "criteria" | "verdict">
  criterion: Criterion
  kind: string
  reason: string
  receipts?: HostReceipt[]
}

/** Free text on one line. */
export const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()
/** " at <ISO time>", or nothing when the time is unknown. */
export const when = (at: number | undefined) => (at === undefined ? "" : ` at ${new Date(at).toISOString()}`)
/** The host's record of one criterion, as the decider reads it. */
export const recordLine = (r: Pick<CriterionState, "status" | "rejections"> & Partial<Pick<CriterionState, "by" | "at" | "detail">>) =>
  `${r.status}${r.by ? ` by ${r.by}` : ""}${when(r.at)}${r.detail ? `; ${oneLine(r.detail)}` : ""}; rejected ${r.rejections} time(s).`
/** What a fallback names of an outcome that was not a yes. */
export const notDecided = (outcome: DeciderOutcome) => ({
  decider: outcome.decider,
  answer: outcome.decided ? ("no" as const) : ("undecided" as const),
  reason: outcome.decided ? ("answered-no" as const) : outcome.reason,
  detail: outcome.decided ? outcome.rationale : outcome.detail,
  ...(outcome.decided ? { decisionId: outcome.decisionId } : {}),
})

/**
 * The state the decider judges, built by the engine from what the host
 * recorded: the outcome, the criterion and its check, the host's record and
 * last verdict lines for it, its receipts, and last the worker's flag, labelled
 * as the worker's claim. Nothing here is the worker's word but that claim. Pure.
 */
export function flagStateText(input: FlagStateInput): string {
  const { contract, state, criterion, kind, reason, receipts = [] } = input
  const recorded = state.criteria[criterion.id] ?? { status: "unknown" as const, rejections: 0 }
  const verdict = state.verdict
  const lines = verdictLinesFor(verdict?.lines ?? [], criterion.id)
  return [
    `Goal "${contract.title}" (${contract.id}), run ${state.runId}, turn ${state.turn}.`,
    `Outcome the owner wants: ${contract.outcome}`,
    `Criterion ${criterion.id} (${criterion.essential ? "essential" : "optional"}): ${criterion.statement}`,
    `Check: ${JSON.stringify(criterion.check)}`,
    `Host's record for ${criterion.id}: ${recordLine(recorded)}`,
    `Host's last verdict lines for ${criterion.id}${verdict ? ` (turn ${verdict.turn})` : ""}:`,
    ...(lines.length ? lines.map((l) => `  ${l}`) : ["  (none recorded)"]),
    `Host receipts under evidence/${state.runId}/ (written by the host; at most ${RECEIPT_FILES} files, each cut at ${RECEIPT_BYTES} bytes):`,
    ...(receipts.length ? receipts.map((r) => `  - ${r.name}: ${oneLine(r.excerpt)}`) : ["  (none recorded)"]),
    `Worker's claim (NOT verified; the worker raised this flag): ${criterion.id} is ${kind}. Reason: ${reason}`,
  ].join("\n")
}

export type FlagAnswer = "yes" | "no" | "undecided"

/** The three answers; "not asked" for a question an earlier answer made moot. */
export type FlagAnswers = Record<FlagStage, FlagAnswer | "not asked">

export type DecidedBy = { decider: DeciderName; decisionId: string; confidence: number; rationale: string }

export type FlagDecision =
  /** Q2 was yes at or above the threshold: the criterion is passed by the decider. */
  | ({ kind: "passed"; criterion: string; answers: FlagAnswers } & DecidedBy)
  /** Q2 was no and Q3 was yes: the run is moot and ends retired. */
  | ({ kind: "retired"; criterion: string; answers: FlagAnswers } & DecidedBy)
  /** Anything else: today's stop for the owner, with why the decider did not decide. */
  | {
      kind: "fallback"
      criterion: string
      answers: FlagAnswers
      /** The question the decision stopped at. */
      stage: FlagStage
      decider: DeciderName
      /** The decider's answer there; "yes" only when the contract overruled it (a retirement it does not decide). */
      answer: "yes" | "no" | "undecided"
      /** The decider's own reason: "answered-no", why it declined, or "retire-not-decided" when the contract kept the run from being retired. */
      reason: UndecidedReason | "answered-no" | "retire-not-decided"
      detail: string
      decisionId?: string
    }

type Aye = DeciderOutcome & { decided: true }
const aye = (outcome: DeciderOutcome): outcome is Aye => outcome.decided && outcome.answer

/**
 * Ask the decider the three questions in order and stop at the first "no" or
 * undecided answer: Q1 routine → Q2 holds → Q3 moot (only when Q2 is no).
 * `request` builds each question's request; the caller owns its state text,
 * threshold and author. The decider's own ledger lines are written by its
 * chain (deciderChain's sink), one per attempt.
 */
export async function decideFlag(decider: Decider, criterion: string, request: (question: string) => DeciderRequest): Promise<FlagDecision> {
  const answers: FlagAnswers = { routine: "not asked", holds: "not asked", moot: "not asked" }
  const ask = async (stage: FlagStage): Promise<DeciderOutcome> => {
    const outcome = await decider.decide(request(FLAG_QUESTIONS[stage]))
    answers[stage] = outcome.decided ? (outcome.answer ? "yes" : "no") : "undecided"
    return outcome
  }
  const fallback = (stage: FlagStage, outcome: DeciderOutcome): FlagDecision => ({
    kind: "fallback",
    criterion,
    stage,
    answers: { ...answers },
    ...notDecided(outcome),
  })
  const decided = (kind: "passed" | "retired", outcome: Aye): FlagDecision => ({
    kind,
    criterion,
    answers: { ...answers },
    decider: outcome.decider,
    decisionId: outcome.decisionId,
    confidence: outcome.confidence,
    rationale: outcome.rationale,
  })

  const routine = await ask("routine")
  if (!aye(routine)) return fallback("routine", routine)
  const holds = await ask("holds")
  if (aye(holds)) return decided("passed", holds)
  // Q2 undecided stops the decision here; Q3 is asked only on a decided "no".
  if (!holds.decided) return fallback("holds", holds)
  const moot = await ask("moot")
  return aye(moot) ? decided("retired", moot) : fallback("moot", moot)
}

/**
 * T297 (AC2): what the engine may apply of the decider's outcome under this
 * contract. The engine decides at most what `autonomy.decide` lists
 * (src/contract/types.ts), so a retirement — the run ended — needs `retire`
 * there. Without it the moot finding goes to the owner exactly as any fallback
 * does, and the fallback line says why it was not applied. Every other outcome
 * passes through: a flag needs `flag`, which `decidableFlag` already asked.
 * Pure; applied by the caller before any outcome touches the run.
 */
export function gateFlagDecision(decision: FlagDecision, autonomy: Pick<Autonomy, "decide">): FlagDecision {
  if (decision.kind !== "retired" || autonomy.decide?.includes("retire")) return decision
  return {
    kind: "fallback",
    criterion: decision.criterion,
    stage: "moot",
    answers: decision.answers,
    decider: decision.decider,
    answer: "yes",
    reason: "retire-not-decided",
    detail: `the decider found the run moot for ${decision.criterion} (decision ${decision.decisionId}, confidence ${decision.confidence}) but this contract does not decide retires inside the system`,
    decisionId: decision.decisionId,
  }
}

/** What run.json and the status show for a criterion the decider passed. */
export const decidedDetail = (d: { decider: DeciderName; decisionId: string; confidence: number }) =>
  `decided internally by ${d.decider}, decision ${d.decisionId}, confidence ${d.confidence}`

/** The decider's own finding in a rationale, before the author and the state it restates; bounded for a status or transcript line (the full rationale is in the ledger). */
export const deciderFinding = (rationale: string) => rationale.split(/ Raised by | Votes: /)[0]!.replace(/\s+/g, " ").slice(0, 300)

/** The run's reason when it is retired: who decided (the decider, its confidence and its decision id) and the decider's finding, ending in exactly one period. */
export const retireReason = (d: { decider: DeciderName; decisionId: string; confidence: number; rationale: string }) =>
  `retired by the internal decider (${d.decider}, confidence ${d.confidence}, decision ${d.decisionId}): ${deciderFinding(d.rationale).replace(/[.\s]+$/, "")}.`

/** What every flag event of this decision names: the run, the worker's flag, and who was barred from deciding it. */
export type FlagEventFacts = {
  runId: string
  lock: string
  turn: number
  kind: string
  reason: string
  /** T297 (AC2): the request's `exclude` — the goal's lineage and every session spawned below it — journalled as `excluded`, so who may not decide is on the record with the decision. */
  exclude?: string[]
  /** T297 (AC2): why `exclude` may be incomplete (the host's session list failed closed), journalled as `excludeIncomplete`. */
  excludeIncomplete?: string
}

/** The sessions barred from deciding, when the caller named them, and whether that list is whole. */
export const excluded = (facts: Pick<FlagEventFacts, "exclude" | "excludeIncomplete">): { excluded?: string[]; excludeIncomplete?: string } => ({
  ...(facts.exclude ? { excluded: facts.exclude } : {}),
  ...(facts.excludeIncomplete ? { excludeIncomplete: facts.excludeIncomplete } : {}),
})

/** The line that proves a criterion was passed by the internal decider: verification honours the pass only with it. */
export function criterionDecidedEvent(d: Extract<FlagDecision, { kind: "passed" }>, facts: FlagEventFacts, threshold: number): LedgerInput {
  return {
    type: "criterion-decided",
    runId: facts.runId,
    lock: facts.lock,
    criterion: d.criterion,
    outcome: "passed",
    turn: facts.turn,
    kind: facts.kind,
    flag: facts.reason,
    decider: d.decider,
    decisionId: d.decisionId,
    confidence: d.confidence,
    threshold,
    rationale: d.rationale,
    answers: d.answers,
    ...excluded(facts),
  }
}

/** The line that says the run ended because the internal decider found it moot for the flagged criterion. */
export function retireDecidedEvent(d: Extract<FlagDecision, { kind: "retired" }>, facts: FlagEventFacts, threshold: number): LedgerInput {
  return {
    type: "retire-decided",
    runId: facts.runId,
    lock: facts.lock,
    criterion: d.criterion,
    turn: facts.turn,
    kind: facts.kind,
    flag: facts.reason,
    decider: d.decider,
    decisionId: d.decisionId,
    confidence: d.confidence,
    threshold,
    rationale: d.rationale,
    answers: d.answers,
    reason: retireReason(d),
    ...excluded(facts),
  }
}

/** The line that says why a flag still went to the owner. */
export function flagFallbackEvent(d: Extract<FlagDecision, { kind: "fallback" }>, facts: FlagEventFacts): LedgerInput {
  return {
    type: "flag-fallback",
    runId: facts.runId,
    lock: facts.lock,
    criterion: d.criterion,
    turn: facts.turn,
    kind: facts.kind,
    flag: facts.reason,
    stage: d.stage,
    decider: d.decider,
    answer: d.answer,
    reason: d.reason,
    detail: d.detail,
    answers: d.answers,
    ...(d.decisionId ? { decisionId: d.decisionId } : {}),
    ...excluded(facts),
  }
}

type DecidedRow = { type: string; criterion?: string; runId?: string; outcome?: unknown }

/**
 * The last line of a run's ledger that proves the decider passed a criterion.
 * A line naming another run is not this run's; the caller scopes the rows to
 * the run (from its start event). Pure.
 */
export function decidedPassRow(rows: readonly DecidedRow[], criterion: string, runId: string): DecidedRow | undefined {
  return rows.findLast((e) => e.type === "criterion-decided" && e.criterion === criterion && e.outcome === "passed" && (e.runId === undefined || e.runId === runId))
}
