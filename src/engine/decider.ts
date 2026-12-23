// T298 — the internal decider: routine goal decisions answered without the owner.
//
// Owner ruling 2026-12-22: the goal system never brings a mundane decision to a
// human. A routine question goes to CLEO's own decision tooling instead, behind
// ONE typed interface (`Decider`), so the flag path (T297) can consume it
// without knowing which adapter answered:
//
//   1. System One through the cleo CLI (`cleo decide status`, then
//      `cleo decide ask`): a bounded deadline, a bounded spend, and only a
//      well-formed typed provider answer at or above the threshold is honoured.
//   2. A non-author council panel: the panel runner is a port; its verdict is
//      validated (ct-consensus-voter rules: rationale and evidence per vote,
//      confidence in [0, 1], contested within 0.1) before it decides anything.
//
// Every honoured answer is recorded in the CLEO decision system
// (`cleo memory decision-store`), and only a recorded decision is honoured; the
// goal ledger entry names that decision id. CLI only: the engine never opens
// .cleo, and this module holds no Bun or OpenCode import (the host supplies the
// cleo runner and the panel).

import { cleoRefusal, type CleoRun } from "./cleo-bridge"
import { envelope } from "./cleo-rollup"
import type { LedgerInput } from "./store"

export type DeciderName = "system-one" | "council"

/** One routine yes/no question. */
export type DeciderRequest = {
  /** The yes/no question. */
  question: string
  /** The state judged: what happened and what the contract says about it. */
  state: string
  /** Minimum confidence in [0, 1] an answer needs to be honoured. */
  threshold: number
  /** The session or agent that raised the question: never on the panel. */
  author: string
  /** The author's lineage: its parent chain and its sub-sessions or agents (e.g. engine/authority.ts goalLineage), as ids or id prefixes. A voter whose id equals or starts with the author or any entry may not sit on the panel. */
  exclude: string[]
  /** Set when `exclude` may be incomplete (the host's session list was missing, failed, malformed or did not settle), saying why. A panel declines such a request: a session the author spawned might be missing from `exclude` and could vote. */
  excludeIncomplete?: string
  /** The CLEO task the decision is linked to, when the goal has one. */
  task?: string
  /** The goal and run the question belongs to; named in the recorded decision so CLEO's text dedupe never merges two goals' decisions. */
  goal: { slug: string; runId: string }
}

/** Why an adapter declined to decide; the caller moves on (or to the owner). */
export type UndecidedReason =
  | "unconfigured" // System One has no provider
  | "unavailable" // the CLI or the panel could not answer at all
  | "over-budget" // the spend cap or the per-decision bound
  | "timeout"
  | "malformed" // not a well-formed typed answer
  | "below-threshold"
  | "contested" // the panel's top two answers within 0.1
  | "invalid-verdict" // the panel's verdict failed validation
  | "unrecorded" // CLEO refused to record it, so it is not honoured
  | "incomplete-lineage" // the request's exclude may miss a session the author spawned, so no panel may sit on it

export type DeciderOutcome =
  | { decided: true; decider: DeciderName; answer: boolean; confidence: number; decisionId: string; rationale: string; costUsd?: number }
  | { decided: false; decider: DeciderName; reason: UndecidedReason; detail: string }

/** The one interface every adapter, and their chain, implements. */
export interface Decider {
  decide(request: DeciderRequest): Promise<DeciderOutcome>
}

const TIMED_OUT = Symbol("timeout")
/** The promise's value, or TIMED_OUT once ms pass (the work is abandoned, not awaited). */
async function within<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), ms) })
  try {
    return await Promise.race([work, deadline])
  } finally {
    clearTimeout(timer)
  }
}

const why = (error: unknown) => (error instanceof Error ? error.message : String(error))
const unit = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1
const text = (s: unknown): s is string => typeof s === "string" && s.trim().length > 0
const yesNo = (answer: boolean) => (answer ? "yes" : "no")
/** Averaged support is floating point (0.7 * 3 / 3 is 0.6999…): compare with this tolerance, so a panel exactly at a bound meets it. */
const EPSILON = 1e-9
/** The author and its lineage, trimmed: nobody here may sit on the panel. */
const excluded = (request: Pick<DeciderRequest, "author" | "exclude">) => [...new Set([request.author, ...(request.exclude ?? [])].map((id) => id.trim()).filter(Boolean))]

/** Why a request cannot be decided at all (a threshold outside [0, 1], NaN included, or a blank author), else undefined. Pure. */
export function invalidRequest(request: DeciderRequest): string | undefined {
  if (!unit(request.threshold)) return `the threshold ${String(request.threshold)} is not a number in [0, 1]`
  if (!text(request.goal?.slug) || !text(request.goal?.runId)) return "the request names no goal slug and run id"
  // A blank author with an empty exclude leaves nobody excluded, so the author's lineage could vote.
  if (!text(request.author)) return "the request names no author"
  if (!Array.isArray(request.exclude) || !request.exclude.every((id) => typeof id === "string")) return "the request carries no author lineage (exclude)"
  return undefined
}

/**
 * Record a decision through `cleo memory decision-store` (accepted, linked to
 * the task when there is one). Returns CLEO's decision id, or why it refused.
 */
export async function recordDecision(
  runCleo: CleoRun,
  input: { decision: string; rationale: string; alternatives: string; decidedBy: "agent" | "council"; task?: string },
  timeoutMs: number,
): Promise<{ id: string } | { error: string }> {
  const argv = [
    "memory", "decision-store",
    "--decision", input.decision,
    "--rationale", input.rationale,
    "--alternatives", input.alternatives,
    "--confirmation-state", "accepted",
    "--decided-by", input.decidedBy,
    ...(input.task ? ["--linked-task", input.task] : []),
  ]
  let out: { stdout: string; exit: number } | typeof TIMED_OUT
  try {
    out = await within(runCleo(argv), timeoutMs)
  } catch (error) {
    return { error: `cleo memory decision-store failed: ${why(error)}` }
  }
  if (out === TIMED_OUT) return { error: `cleo memory decision-store did not answer within ${timeoutMs} ms` }
  const id = out.exit === 0 ? envelope(out.stdout)?.data?.id : undefined
  return text(id) ? { id } : { error: `cleo memory decision-store → exit ${out.exit}: ${cleoRefusal(out.stdout)}` }
}

const decisionText = (request: DeciderRequest, answer: boolean) => `[goal ${request.goal.slug} run ${request.goal.runId}] ${request.question} → ${yesNo(answer)}`

export type SystemOneOptions = {
  runCleo: CleoRun
  /** Deadline for each CLI call (status, ask, decision-store), ms; also passed to ask as --timeout-ms. Default 10000. */
  timeoutMs?: number
  /** The most one decision may cost, USD: needed free under the monthly cap, and the answer's cost must not exceed it. Default 0.01. */
  maxSpendUsd?: number
  /** A System One profile (`<provider>/<name>`) for `decide ask`; default the active one. `decide status` has no --profile flag, so the cap and reachability read are the active profile's. */
  profile?: string
}

/**
 * Adapter 1: System One through the cleo CLI. `cleo decide status` first (an
 * unconfigured or unreachable provider, or a reached cap, never asks), then one
 * `cleo decide ask`. Honoured only when the provider (not CLEO's heuristic
 * fallback) returns a typed `noul` answer whose confidence reaches the
 * threshold, within the deadline and the spend bound, and CLEO records it.
 */
export function systemOneDecider(options: SystemOneOptions): Decider {
  const timeoutMs = options.timeoutMs ?? 10_000
  const maxSpendUsd = options.maxSpendUsd ?? 0.01
  const profile = options.profile ? ["--profile", options.profile] : [] // decide ask only: decide status rejects it (E_UNKNOWN_FLAG)
  const undecided = (reason: UndecidedReason, detail: string): DeciderOutcome => ({ decided: false, decider: "system-one", reason, detail })
  const call = async (argv: string[]) => {
    try {
      return await within(options.runCleo(argv), timeoutMs)
    } catch (error) {
      return { stdout: `cleo ${argv.slice(0, 2).join(" ")} failed: ${why(error)}`, exit: 127 }
    }
  }
  return {
    async decide(request) {
      const invalid = invalidRequest(request)
      if (invalid) return undecided("malformed", invalid)
      // 1. Is System One configured, reachable and under its cap? (`decide status` exits 1 unless reachable.)
      const status = await call(["decide", "status"])
      if (status === TIMED_OUT) return undecided("timeout", `cleo decide status did not answer within ${timeoutMs} ms`)
      const probe = envelope(status.stdout)?.data
      if (!probe || !text(probe.state)) return undecided("unavailable", `cleo decide status → exit ${status.exit}: ${cleoRefusal(status.stdout)}`)
      if (probe.state === "unconfigured") return undecided("unconfigured", "no System One provider is configured (cleo decide config)")
      if (probe.state !== "reachable") return undecided("unavailable", `the System One provider is ${probe.state}`)
      // CLEO omits spend when its spend ledger cannot be read, and then every site falls back: fail closed the same way.
      const spend = probe.spend
      // "absent" is a fresh machine before its first billed call (the figures are still complete); anything else is unreadable.
      if (probe.spendLedger !== undefined && probe.spendLedger !== "ok" && probe.spendLedger !== "absent") return undecided("over-budget", `the System One spend ledger is ${String(probe.spendLedger)}; spend cannot be bounded (cleo decide budget reset)`)
      if (typeof spend?.capMicros !== "number" || typeof spend.spentMicros !== "number") return undecided("over-budget", "cleo decide status reported no spend against the cap; spend cannot be bounded")
      if (spend.capReached) return undecided("over-budget", `the System One monthly cap is reached (${spend.spentMicros} of ${spend.capMicros} micro-dollars)`)
      const free = spend.capMicros - spend.spentMicros - (spend.reservedMicros ?? 0)
      if (free < maxSpendUsd * 1e6) return undecided("over-budget", `${free} micro-dollars left under the monthly cap; one decision may cost up to ${maxSpendUsd * 1e6}`)

      // 2. One typed question, under the same deadline.
      const asked = await call(["decide", "ask", "--state", request.state, "--question", request.question, "--timeout-ms", String(timeoutMs), ...profile])
      if (asked === TIMED_OUT) return undecided("timeout", `cleo decide ask did not answer within ${timeoutMs} ms`)
      const data = asked.exit === 0 ? envelope(asked.stdout)?.data : undefined
      if (!data) return undecided("unavailable", `cleo decide ask → exit ${asked.exit}: ${cleoRefusal(asked.stdout)}`)
      if (data.source !== "provider" && data.source !== "cache")
        return undecided("malformed", `the answer came from CLEO's ${String(data.source)} heuristic${data.fallbackReason ? ` (${data.fallbackReason})` : ""}, not from System One`)
      const answer = data.answer
      if (answer?.type !== "noul" || typeof answer.value !== "boolean" || !unit(answer.confidence))
        return undecided("malformed", `not a typed yes/no answer with a confidence in [0, 1]: ${JSON.stringify(answer)}`)
      if (!(typeof data.costUsd === "number" && data.costUsd >= 0 && data.costUsd <= maxSpendUsd))
        return undecided("over-budget", data.costUsd === undefined ? "the answer reported no cost, so its spend cannot be bounded" : `the answer cost ${data.costUsd} USD; one decision may cost up to ${maxSpendUsd}`)
      if (answer.confidence < request.threshold)
        return undecided("below-threshold", `System One answered ${yesNo(answer.value)} with confidence ${answer.confidence}, below the threshold ${request.threshold}`)

      // 3. Recorded, or not honoured.
      const rationale = `System One (${data.profile ?? "active profile"}${data.model ? `, ${data.model}` : ""}) answered ${yesNo(answer.value)} with confidence ${answer.confidence} (threshold ${request.threshold})${data.requestId ? `; provider request ${data.requestId}` : ""}. Raised by ${request.author}. State: ${request.state}`
      const recorded = await recordDecision(options.runCleo, { decision: decisionText(request, answer.value), rationale, alternatives: yesNo(!answer.value), decidedBy: "agent", task: request.task }, timeoutMs)
      if ("error" in recorded) return undecided("unrecorded", recorded.error)
      return { decided: true, decider: "system-one", answer: answer.value, confidence: answer.confidence, decisionId: recorded.id, rationale, costUsd: data.costUsd }
    },
  }
}

/** One panellist's vote. */
export type CouncilVote = { voter: string; answer: boolean; confidence: number; rationale: string; evidence: string[] }
/** What the panel port returns once validated. */
export type CouncilVerdict = { votes: CouncilVote[] }
/** What the panel is asked: the question, and who may not sit on it. */
export type CouncilBrief = { question: string; state: string; threshold: number; exclude: string[]; task?: string }
/** The port that runs a council panel (ct-council / ct-consensus-voter in a host; scripted in tests). */
export interface CouncilPanel {
  convene(brief: CouncilBrief): Promise<unknown>
}

/**
 * Validate a panel's raw verdict. Every vote names a distinct voter who is not
 * the request's author or in its lineage (`exclude`), a yes/no answer, a confidence in [0, 1], a rationale
 * and at least one evidence item; at least `minVoters` votes. Pure.
 */
export function validateVerdict(raw: unknown, request: Pick<DeciderRequest, "author" | "exclude">, minVoters: number): { ok: true; verdict: CouncilVerdict } | { ok: false; error: string } {
  const votes = (raw as { votes?: unknown } | null)?.votes
  if (!Array.isArray(votes)) return { ok: false, error: "the verdict has no votes list" }
  const seen = new Set<string>()
  const barred = excluded(request)
  for (const [i, vote] of votes.entries()) {
    const v = vote as Partial<CouncilVote> | null
    if (!v || !text(v.voter)) return { ok: false, error: `vote ${i + 1} names no voter` }
    const voter = v.voter.trim()
    if (barred.some((id) => voter.startsWith(id))) return { ok: false, error: `${voter} is the question's author or in its lineage and cannot sit on its panel` }
    if (seen.has(voter)) return { ok: false, error: `${voter} voted twice` }
    seen.add(voter)
    if (typeof v.answer !== "boolean") return { ok: false, error: `${v.voter}'s answer is not yes/no` }
    if (!unit(v.confidence)) return { ok: false, error: `${v.voter}'s confidence is not in [0, 1]` }
    if (!text(v.rationale)) return { ok: false, error: `${v.voter} gave no rationale` }
    if (!Array.isArray(v.evidence) || !v.evidence.length || !v.evidence.every(text)) return { ok: false, error: `${v.voter} cited no evidence` }
  }
  if (votes.length < minVoters) return { ok: false, error: `${votes.length} vote(s); the panel needs at least ${minVoters}` }
  return { ok: true, verdict: { votes: votes as CouncilVote[] } }
}

/** Each answer's support: the sum of its voters' confidence over the whole panel. Pure. */
export function tallyVerdict(verdict: CouncilVerdict): { answer: boolean; support: number; other: number } {
  const n = verdict.votes.length
  const of = (answer: boolean) => verdict.votes.filter((v) => v.answer === answer).reduce((sum, v) => sum + v.confidence, 0) / n
  const yes = of(true), no = of(false)
  return yes >= no ? { answer: true, support: yes, other: no } : { answer: false, support: no, other: yes }
}

export type CouncilOptions = {
  panel: CouncilPanel
  runCleo: CleoRun
  /** Fewest valid votes a verdict needs. Default 3. */
  minVoters?: number
  /** Deadline for the panel, ms. Default 600000. */
  timeoutMs?: number
  /** Deadline for recording the decision, ms. Default 10000. */
  recordTimeoutMs?: number
}

/** Adapter 2: a non-author council panel whose validated verdict produces the decision. */
export function councilDecider(options: CouncilOptions): Decider {
  const minVoters = options.minVoters ?? 3
  const timeoutMs = options.timeoutMs ?? 600_000
  const recordTimeoutMs = options.recordTimeoutMs ?? 10_000
  const undecided = (reason: UndecidedReason, detail: string): DeciderOutcome => ({ decided: false, decider: "council", reason, detail })
  return {
    async decide(request) {
      const invalid = invalidRequest(request)
      if (invalid) return undecided("malformed", invalid)
      // Fail closed: who may not vote is unknown, so no vote can be checked against it.
      if (request.excludeIncomplete !== undefined) return undecided("incomplete-lineage", `the author's lineage may be incomplete (${request.excludeIncomplete || "no reason given"}), so a vote from a session it spawned could not be refused; the panel was not convened`)
      let raw: unknown
      try {
        raw = await within(options.panel.convene({ question: request.question, state: request.state, threshold: request.threshold, exclude: excluded(request), ...(request.task ? { task: request.task } : {}) }), timeoutMs)
      } catch (error) {
        return undecided("unavailable", `the council panel failed: ${why(error)}`)
      }
      if (raw === TIMED_OUT) return undecided("timeout", `the council panel did not return a verdict within ${timeoutMs} ms`)
      const valid = validateVerdict(raw, request, minVoters)
      if (!valid.ok) return undecided("invalid-verdict", valid.error)
      const { answer, support, other } = tallyVerdict(valid.verdict)
      if (support - other < 0.1 - EPSILON) return undecided("contested", `yes and no are within 0.1 (${support.toFixed(2)} vs ${other.toFixed(2)})`)
      if (support < request.threshold - EPSILON) return undecided("below-threshold", `the council's ${yesNo(answer)} has support ${support.toFixed(2)}, below the threshold ${request.threshold}`)
      const votes = valid.verdict.votes.map((v) => `${v.voter}: ${yesNo(v.answer)} (${v.confidence}) ${v.rationale} [${v.evidence.join("; ")}]`).join(" | ")
      const rationale = `A ${valid.verdict.votes.length}-member council (not ${request.author}) answered ${yesNo(answer)} with support ${support.toFixed(2)} (threshold ${request.threshold}). Votes: ${votes}`
      const recorded = await recordDecision(options.runCleo, { decision: decisionText(request, answer), rationale, alternatives: yesNo(!answer), decidedBy: "council", task: request.task }, recordTimeoutMs)
      if ("error" in recorded) return undecided("unrecorded", recorded.error)
      return { decided: true, decider: "council", answer, confidence: support, decisionId: recorded.id, rationale }
    },
  }
}

/** The goal ledger entry for one decider attempt; a decided one names the CLEO decision id. Pure. */
export function decisionLedgerEvent(request: DeciderRequest, outcome: DeciderOutcome): LedgerInput {
  return outcome.decided
    ? { type: "internal-decision", decider: outcome.decider, decided: true, decisionId: outcome.decisionId, answer: outcome.answer, confidence: outcome.confidence, question: request.question, ...(request.task ? { task: request.task } : {}), ...(outcome.costUsd !== undefined ? { costUsd: outcome.costUsd } : {}) }
    : { type: "internal-decision", decider: outcome.decider, decided: false, reason: outcome.reason, detail: outcome.detail, question: request.question, ...(request.task ? { task: request.task } : {}) }
}

/**
 * The adapters in order (System One first, the council as its fallback): the
 * first decided outcome wins, else the last refusal. Each attempt is written
 * to the goal ledger when a sink is given, so a decision is traceable to its
 * CLEO id and a fallback is journalled.
 */
export function deciderChain(deciders: Decider[], ledger?: (event: LedgerInput) => void): Decider {
  return {
    async decide(request) {
      let last: DeciderOutcome | undefined
      for (const decider of deciders) {
        last = await decider.decide(request)
        ledger?.(decisionLedgerEvent(request, last))
        if (last.decided) return last
      }
      return last ?? { decided: false, decider: "system-one", reason: "unavailable", detail: "no decider is configured" }
    },
  }
}
