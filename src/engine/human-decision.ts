// T278 — a kind:human criterion decided through CLEO.
//
// Owner ruling 2026-12-22: a goal brings something to the human only when it
// vastly changes the core direction, and a human path stays only where the
// contract explicitly names the owner. A kind:human criterion is routine
// unless it carries `owner: true`: the owner may still answer it, and so may
// a decider CLEO accepted from outside the goal's lineage (System One or a
// non-author council panel, T298, or a lead). This is the one module that
// binds a CLEO decision to one criterion of one run and proves it:
//
//   humanQuestion / humanAskRequest   the exact question every path carries
//   pendingHumanDecisions             what a live run still waits for
//   verifyOwnerAnswer                 read 1 alone: the owner's own answer to
//                                     one question (T297 AC6 reuses it)
//   verifyHumanDecision               two read-only cleo CLI reads, in order,
//                                     each bounded, each failing closed
//
// Who may settle a routine criterion is proved, not asserted: the owner's own
// answer; or a stored decision recorded by an agent the owner's environment
// accepts (acceptedDecisionAgents) from outside the lineage, and only where
// the lineage is known to be whole. List only agent ids that no worker in
// this project runs as, because any process can set CLEO_AGENT_ID for its own
// cleo call. The engine's own decider records carry no identity and are
// refused as stored decisions until CLEO can attest the recorder.
//
// T335: a worker shell inherits the environment of the process that spawned
// it, so a cleo call from that shell records under that process's
// CLEO_AGENT_ID or CLEO_SESSION_ID, which no run record names. The rule is
// applied by the processes whose children are workers: each refuses a stored
// decision recorded under its own identity (ownCleoIdentity, read from its
// own environment and never from a contract or a run record). The engine and
// the tick do; `ocg approve|reject` does not, because it runs in the
// caller's shell, whose environment is the caller's own (a lead records a
// decision and then approves it there), and every receipt it writes is
// re-verified by the engine under the engine's environment before it is
// honoured. The owner's own answer (read 1) is never affected.
//
// Both reads parse CLEO's confirmed shapes (T15597), so their argv and the
// parsing of their answers live here and nowhere else. The cleo CLI
// (2026.12.18) has neither command yet; until it ships them, only test stubs
// answer. `ask show <id> --json` returns {id, task, question, options, answer:
// {option, note}, answeredBy, via, source, answeredAt, sessionId}.
// `memory decision-get <id> --json` returns {id, decision, rationale,
// decidedBy, confirmationState, linkedTask, scope, createdAt, recorder:
// {sessionId, agentId}}, with `supersededBy` when a successor is named. The
// recorder is the recording call itself: its bound CLEO session (null when
// the call was unbound) and its CLEO_AGENT_ID (null when unset). A flat
// top-level `sessionId` or `agent` is not CLEO's shape and is never read. No
// Bun, no OpenCode, no file access: the caller supplies the cleo runner
// (src/cli/cleo-runner.ts for the bin, src/server/cleo-host.ts for the
// engine). Nothing here writes.

import type { Contract, Criterion, HumanCheck } from "../contract/types"
import { cleoRefusal, type CleoRun } from "./cleo-bridge"
import { envelope } from "./cleo-rollup"
import { TIMED_OUT, within } from "./decider"
import { isTerminal, type RunState } from "./state"
import { why } from "../util/why"

export type HumanAct = "approve" | "reject"

/** A kind:human criterion of a contract. */
export type HumanCriterion = Criterion & { check: HumanCheck }
export const isHumanCriterion = (c: Criterion): c is HumanCriterion => c.check.kind === "human"

type GoalRef = { slug: string; runId: string }
type Asked = Pick<Criterion, "id"> & { check: Pick<HumanCheck, "ask"> }

/** T278: the one question a decision for `criterion` of this run carries, exactly. A CLEO record must quote it, so a decision is bound to one criterion of one run. */
export function humanQuestion(goal: GoalRef, criterion: Asked): string {
  return `[goal ${goal.slug} run ${goal.runId}] ${criterion.id}: ${criterion.check.ask}`
}

/** The request `cleo ask <task> --request` parks: the question and its two answers. */
export type HumanAskRequest = { question: string; options: Array<{ label: string; description: string }>; recommended: string }

/** T278: the request an orchestrator parks so the owner can answer this criterion where CLEO asks. */
export function humanAskRequest(goal: GoalRef, criterion: Asked): HumanAskRequest {
  return {
    question: humanQuestion(goal, criterion),
    options: [
      { label: "Approve", description: `Record ${criterion.id} as passed.` },
      { label: "Reject", description: `Record ${criterion.id} as failed; put the reason in the note.` },
    ],
    recommended: "Approve",
  }
}

/** T278: whether a criterion is recorded as decided by a human: a pass or a fail `by: "human"`. Anything else (unknown, stale, a host or verifier result) is unsettled. */
export function humanSettled(state: Pick<RunState, "criteria">, id: string): boolean {
  const recorded = state.criteria[id]
  return recorded?.by === "human" && (recorded.status === "pass" || recorded.status === "fail")
}

/** One unsettled human criterion, with the question to route and the request that parks it. */
export type PendingHumanDecision = { criterion: HumanCriterion; question: string; request: HumanAskRequest }

/** T278: the human criteria of a live run that nobody has settled (humanSettled), in contract order. A finished run has none. */
export function pendingHumanDecisions(contract: Contract, state: Pick<RunState, "slug" | "runId" | "status" | "criteria">): PendingHumanDecision[] {
  if (isTerminal(state.status)) return []
  return contract.criteria.filter(isHumanCriterion).filter((c) => !humanSettled(state, c.id)).map((c) => ({ criterion: c, question: humanQuestion(state, c), request: humanAskRequest(state, c) }))
}

/**
 * T278: the goal's lineage as far as a run record states it: every identity
 * the record carries about who ran, launched, wrote or started the run — the
 * run's session, the session that wrote its row, the parent that launched it,
 * every session it was attached away from or handed to, the agent its worker
 * was handed to, and the CLEO identities its start recorded (who asked for
 * the start, which agent asked, for whom). A CLEO record whose recorder
 * session, or agent, is one of these was written from inside the lineage.
 */
export function humanLineage(run: Pick<RunState, "sessionID" | "writtenBy" | "parentSessionID" | "workers" | "handoff" | "provenance">): string[] {
  const ids = [run.sessionID, run.writtenBy?.sessionID, run.parentSessionID, ...(run.workers ?? []), run.handoff?.fromSessionID, run.handoff?.toSessionID, run.handoff?.agent, run.provenance?.actor, run.provenance?.agent, run.provenance?.onBehalfOf]
  return [...new Set(ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim()))]
}

export type HumanDecisionRequest = {
  /** The CLEO decision id the receipt names. */
  decisionId: string
  act: HumanAct
  goal: GoalRef
  /** The criterion as the locked contract states it; `owner` is true only for an owner-named criterion. */
  criterion: { id: string; statement: string; ask: string; owner: boolean }
  /** T278: the goal's lineage (humanLineage, and what else the caller knows): the recorder session of a stored decision must not be among these, nor its agent. */
  lineage: string[]
  /**
   * T278: why the lineage may be incomplete (the host's session list failed
   * closed: engine/authority.ts listHostSessions). A plain subagent the worker
   * spawned is in the lineage while no run record names it, so when this is
   * set no stored decision is proven: a recorder cannot be shown to be outside
   * the lineage. The owner's own answer is unaffected.
   */
  lineageIncomplete?: string
  /**
   * T278: the CLEO agent ids a stored decision may be recorded under
   * (acceptedDecisionAgents: the owner's environment, never a contract or a
   * run record). Empty means none is: no stored decision is proven. A
   * missing value is read as empty.
   */
  acceptedAgents: string[]
  /**
   * T335: the CLEO identity of the process that verifies, from its own
   * environment (ownCleoIdentity), never a contract's or a run record's. A
   * stored decision recorded under its agent or its session is refused:
   * every shell this process spawned inherited that environment, so the
   * record may be a worker's. The engine and the tick pass theirs; the bin
   * passes none, since it runs in the caller's shell. A request that carries
   * none is read as no identity of its own and bars nothing. The owner's own
   * answer is never affected.
   */
  ownIdentity: { agent?: string; session?: string }
}

/** The environment variable that names the accepted recorder agents: comma-separated CLEO agent ids. */
export const ACCEPTED_DECISION_AGENTS_VAR = "OCGOAL_DECIDER_AGENTS"

/**
 * T278: the CLEO agent ids whose stored decisions may settle a routine human
 * criterion, from the owner's environment (`OCGOAL_DECIDER_AGENTS`):
 * comma-separated, trimmed, blank items dropped, de-duplicated, first order
 * kept. Unset or empty gives `[]`, and an empty list proves no stored
 * decision: only the owner's own answer settles anything until the owner
 * names an agent. This is read from the environment of the process that
 * verifies (the engine's, the bin's, the tick's) and never from a contract or
 * a run record, which a worker could write. List only ids that no worker in
 * this project runs as: any process can set CLEO_AGENT_ID for its own cleo
 * call, so an agent id is the caller's word.
 */
export function acceptedDecisionAgents(env: Record<string, string | undefined>): string[] {
  return [...new Set((env[ACCEPTED_DECISION_AGENTS_VAR] ?? "").split(",").map((id) => id.trim()).filter(Boolean))]
}

/**
 * T335: the CLEO identity of a process whose children are workers (the
 * engine's, the tick's), from its own environment: `CLEO_AGENT_ID` and
 * `CLEO_SESSION_ID`, trimmed. Unset or blank means the key is absent. Every
 * shell such a process spawned inherited both, so a cleo call from one of
 * them records under this identity: a stored decision under it may be a
 * worker's, and no such process may honour its own. The bin, which runs in
 * the caller's shell, has no identity of its own to pass.
 */
export function ownCleoIdentity(env: Record<string, string | undefined>): { agent?: string; session?: string } {
  const agent = env.CLEO_AGENT_ID?.trim()
  const session = env.CLEO_SESSION_ID?.trim()
  return { ...(agent ? { agent } : {}), ...(session ? { session } : {}) }
}

/** T278: a contract criterion as the decision request states it. A check that is not `kind: human` carries no question, and verifyHumanDecision refuses it. */
export function humanDecisionCriterion(criterion: Criterion): HumanDecisionRequest["criterion"] {
  const human = isHumanCriterion(criterion)
  return { id: criterion.id, statement: criterion.statement, ask: human ? criterion.check.ask : "", owner: human && criterion.check.owner === true }
}

/**
 * T278, T335: the request the tick proves a routed word with. The tick has
 * no host session list, so its lineage is the run record's own (humanLineage)
 * and it never reports the lineage incomplete; and its children are workers,
 * so the accepted agents and its own CLEO identity (ownCleoIdentity) are read
 * from `env`, the tick's own environment, never from a contract or a run
 * record. The bin builds its own request and passes no identity: it runs in
 * the caller's shell.
 */
export function humanDecisionRequest(run: RunState, env: Record<string, string | undefined>, check: { decisionId: string; act: HumanAct; criterion: Criterion }): HumanDecisionRequest {
  return {
    decisionId: check.decisionId,
    act: check.act,
    goal: { slug: run.slug, runId: run.runId },
    criterion: humanDecisionCriterion(check.criterion),
    lineage: humanLineage(run),
    acceptedAgents: acceptedDecisionAgents(env),
    ownIdentity: ownCleoIdentity(env),
  }
}

/** T278: `proven` names who decided and which record says so; otherwise `why`, for the refusal and the verdict line. */
export type HumanDecisionProof = { proven: true; decider: "owner" | "decider"; recorder: string } | { proven: false; why: string }

/** T278: how long each cleo read may take, ms (the decider's per-call deadline). */
export const HUMAN_DECISION_TIMEOUT_MS = 10_000

const OPTION: Record<HumanAct, string> = { approve: "Approve", reject: "Reject" }
/** T298: how a recorded decision ends. */
const ARROW: Record<HumanAct, string> = { approve: "→ yes", reject: "→ no" }

const record = (value: unknown): Record<string, unknown> | undefined => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined)
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0
const shown = (value: unknown) => (value === undefined ? "nothing" : value === null ? "null" : typeof value === "string" ? `"${value}"` : typeof value === "object" ? JSON.stringify(value) : String(value))
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

/** The option label an answer record names: a string, or the `label` of an option record; undefined when it names none. */
const optionOf = (answer: Record<string, unknown>): string | undefined => {
  const option = typeof answer.option === "string" ? answer.option : record(answer.option)?.label
  return text(option) ? option : undefined
}

/**
 * Why the record of `cleo ask show` is not the owner's answer of exactly
 * `option` to exactly `question`; undefined when it is. `questionWhy` is the
 * reason given when the question differs: any question a caller needs the
 * owner's answer to, or a criterion's.
 */
function ownerAnswerWhy(data: Record<string, unknown>, id: string, question: string, option: string, questionWhy = "its question is not the question asked"): string | undefined {
  if (data.id !== id) return text(data.id) ? `the record names decision ${data.id}, not ${id}` : "the record names no decision id"
  if (data.question !== question) return questionWhy
  if (data.answer === undefined || data.answer === null) return "it is unanswered"
  const answer = record(data.answer)
  if (!answer) return "its answer is not a record"
  const chosen = optionOf(answer)
  if (!chosen) return "its answer names no option"
  if (data.answeredBy !== "owner") return `it was answered by ${shown(data.answeredBy)}, not the owner`
  if (data.via !== "ask-tool" && data.via !== "mbx-owner") return `it was answered through ${shown(data.via)}, which is not an owner channel (ask-tool, or mbx-owner with a source)`
  if (data.via === "mbx-owner" && !text(data.source)) return "it was answered through mbx-owner with no source named"
  if (!same(chosen, option)) return `the owner's answer is "${chosen.trim()}", not ${option.trim()}`
  return undefined
}

/** T337: why an answer of `cleo memory decision-get` is refused as not in CLEO's shape (T15597): its recorder is not the nested `recorder: {sessionId, agentId}`. */
const NOT_CLEO_SHAPE = "its recorder is not in CLEO's shape (recorder: {sessionId, agentId}); a flat sessionId or agent is not read"

/**
 * T337: the recorder of a stored-decision answer, read only where CLEO puts
 * it (T15597): `recorder: {sessionId, agentId}`, each trimmed where it is a
 * string; missing, null or anything else reads as "". A flat top-level
 * `sessionId` or `agent` is never read.
 */
const recorderOf = (data: Record<string, unknown>) => {
  const recorder = record(data.recorder)
  return {
    agent: typeof recorder?.agentId === "string" ? recorder.agentId.trim() : "",
    session: typeof recorder?.sessionId === "string" ? recorder.sessionId.trim() : "",
  }
}

/**
 * Why the record of `cleo memory decision-get` is not an accepted decider's
 * `act` on this criterion; undefined when it is. The recorder is read only
 * from CLEO's nested `recorder` (T337, T15597): an answer outside that shape
 * is refused before anything else is read from it. `decidedBy: "owner"` is
 * refused like any other value: on a stored record that is only the caller's
 * word, and the owner's own answer is read by `ask show`. T278: the recorder
 * must be a named, accepted agent (`accepted`, from the owner's environment),
 * and outside the lineage. T337: a record that names a successor is
 * superseded, though its state still says accepted. T335: a record under
 * `own`, the CLEO identity of the process verifying (the engine's or the
 * tick's), is refused before the accepted list is consulted: every shell that
 * process spawned inherited its environment, so the record may be a worker's.
 * Its session is named first.
 */
function storedDecisionWhy(data: Record<string, unknown>, id: string, question: string, act: HumanAct, barred: Set<string>, accepted: readonly string[], own: { agent?: string; session?: string }): string | undefined {
  // A recorder that is not a record, or none at all while a flat sessionId or agent is carried: not CLEO's shape.
  if (data.recorder !== undefined && !record(data.recorder)) return NOT_CLEO_SHAPE
  if (data.recorder === undefined && (data.agent !== undefined || data.sessionId !== undefined)) return NOT_CLEO_SHAPE
  const { agent, session } = recorderOf(data)
  if (!accepted.length) return `no recorder agent is accepted, so a stored decision proves nothing (${ACCEPTED_DECISION_AGENTS_VAR} lists none; this one was recorded by ${agent ? `"${agent}"` : "no named agent"})`
  if (data.id !== id) return text(data.id) ? `the record names decision ${data.id}, not ${id}` : "the record names no decision id"
  if (!agent) return `it names no recorder agent, and only a decision recorded by an accepted agent (${accepted.join(", ")}) counts`
  // T335: recorded under the verifying process's own identity, compared trimmed and exact as the lineage is. Every shell it spawned
  // inherited that environment, so the record may be a worker's; either match alone refuses.
  const ownSession = own.session?.trim()
  if (ownSession && ownSession === session) return `its recorder session "${ownSession}" is the CLEO_SESSION_ID of the process verifying it, which every shell it spawned inherited, so the record may be a worker's`
  const ownAgent = own.agent?.trim()
  if (ownAgent && ownAgent === agent) return `its recorder agent "${agent}" is the CLEO_AGENT_ID of the process verifying it, which every shell it spawned inherited, so the record may be a worker's`
  if (!accepted.includes(agent)) return `its recorder agent "${agent}" is not an accepted decider agent (${ACCEPTED_DECISION_AGENTS_VAR} lists: ${accepted.join(", ")})`
  if (data.confirmationState !== "accepted") return `its confirmation state is ${shown(data.confirmationState)}, not accepted`
  // T337: a successor named is a record superseded, whatever its state still says; absent, null or blank names none.
  const successor = data.supersededBy
  if (successor !== undefined && successor !== null && !(typeof successor === "string" && !successor.trim())) return `it names successor ${shown(successor)}, so it is superseded though its state says accepted`
  if (data.decidedBy === "owner") return 'it says the owner decided it, but on a stored record that is only the caller\'s word: the owner\'s own answer is the only proof of that'
  if (data.decidedBy !== "agent" && data.decidedBy !== "council") return `it was recorded as decided by ${shown(data.decidedBy)}; only an agent (System One) or a council is an accepted decider`
  const decision = typeof data.decision === "string" ? data.decision.trim() : ""
  if (!decision.startsWith(question)) return "its decision text does not name this criterion of this run"
  // The answer is what follows the question: it begins and ends with the arrow T298 writes, so "→ no; → yes" is no yes.
  const tail = decision.slice(question.length).trim()
  if (!tail.startsWith(ARROW[act]) || !tail.endsWith(ARROW[act])) return `its decision does not answer "${ARROW[act]}" (${act})`
  if (!session) return "it names no recorder session"
  if (barred.has(session)) return `its recorder session ${session} is in the goal's lineage`
  if (barred.has(agent)) return `its recorder agent ${agent} is in the goal's lineage`
  return undefined
}

const read = async (runCleo: CleoRun, argv: string[], timeoutMs: number): Promise<{ data: Record<string, unknown> } | { failed: string }> => {
  const label = `cleo ${argv.slice(0, 2).join(" ")}`
  let out: { stdout: string; exit: number } | typeof TIMED_OUT
  try {
    out = await within(runCleo(argv), timeoutMs)
  } catch (error) {
    return { failed: `${label} could not be run (${why(error)})` }
  }
  if (out === TIMED_OUT) return { failed: `${label} did not answer within ${timeoutMs} ms` }
  if (out.exit !== 0) return { failed: `${label} → exit ${out.exit}: ${cleoRefusal(out.stdout)}` }
  const data = record(envelope(out.stdout)?.data)
  return data ? { data } : { failed: `${label} returned no usable envelope` }
}

/** T297 AC6: the owner's answer a caller needs proven: to one decision, one exact question, with one option. */
export type OwnerAnswerRequest = {
  decisionId: string
  question: string
  option: string
  /** The reason given when the record's question is another; default "its question is not the question asked". verifyHumanDecision words it for a criterion. */
  questionWhy?: string
}

/** T297 AC6: `proven` names the channel the owner answered through and the option they chose; otherwise `why`. */
export type OwnerAnswerProof = { proven: true; via: string; option: string } | { proven: false; why: string }

/**
 * T297 AC6: read 1 on its own. Prove, through `cleo ask show <id> --json`,
 * that the OWNER answered exactly `question` with exactly `option`: the
 * record is this decision, its question is this question byte for byte,
 * `answeredBy` is `owner`, `via` is `ask-tool` or `mbx-owner` (with a
 * source), and the option chosen is `option` (trimmed, case-insensitive).
 * Bounded by `timeoutMs`; anything else is "not proven" with the reason, and
 * nothing is written. verifyHumanDecision uses it for its first read.
 */
export async function verifyOwnerAnswer(runCleo: CleoRun, request: OwnerAnswerRequest, timeoutMs = HUMAN_DECISION_TIMEOUT_MS): Promise<OwnerAnswerProof> {
  const decisionId = typeof request.decisionId === "string" ? request.decisionId.trim() : ""
  if (!decisionId) return { proven: false, why: "the receipt names no decision id" }
  if (!text(request.question)) return { proven: false, why: "the request names no question" }
  const option = typeof request.option === "string" ? request.option.trim() : ""
  if (!option) return { proven: false, why: "the request names no option" }
  const asked = await read(runCleo, ["ask", "show", decisionId, "--json"], timeoutMs)
  if ("failed" in asked) return { proven: false, why: asked.failed }
  const notOwner = ownerAnswerWhy(asked.data, decisionId, request.question, option, request.questionWhy)
  if (notOwner) return { proven: false, why: `cleo ask show ${decisionId}: ${notOwner}` }
  return { proven: true, via: String(asked.data.via), option: optionOf(record(asked.data.answer)!)!.trim() }
}

/**
 * T278: prove, through the cleo CLI, that decision `decisionId` settled
 * `criterion` of this run with `act`, and that an accepted decider gave it.
 * Two reads, in this order, each bounded by `timeoutMs`, each failing closed:
 *
 *   1. `cleo ask show <id> --json`: the owner's own answer (verifyOwnerAnswer):
 *      this decision, this exact question, answered by `owner` through
 *      `ask-tool` or `mbx-owner` (with a source), choosing the act's option.
 *      It settles any criterion, an owner-named one included, whatever
 *      `ownIdentity` holds.
 *   2. `cleo memory decision-get <id> --json`: a stored decision (T298), in
 *      CLEO's shape (T15597). It must be this decision, `accepted` with no
 *      successor named (`supersededBy` absent, null or blank), decided by an
 *      `agent` or a `council`, its text this question followed by `→ yes` /
 *      `→ no` for the act, recorded (T337: read only from the nested
 *      `recorder: {sessionId, agentId}`; a flat `sessionId` or `agent` is not
 *      read and an answer that carries one with no recorder is refused) by an
 *      agent the owner's environment accepts (`acceptedAgents`) from a bound
 *      session outside `lineage` (a null `sessionId` is an unbound call and
 *      fails closed), for a criterion the contract did not name the owner
 *      for. With no accepted agent, or while `lineageIncomplete` is set, no
 *      stored decision is proven.
 *      T335: a record under the verifier's own CLEO identity (`ownIdentity`,
 *      the engine's or the tick's CLEO_AGENT_ID or CLEO_SESSION_ID) is refused
 *      before the accepted list is consulted, naming the variable: every
 *      shell that process spawned inherited its environment, so the record
 *      may be a worker's. A request that carries no identity bars nothing,
 *      and the engine and the tick are the ones that pass theirs; the bin
 *      runs in the caller's shell and passes none.
 *
 * Anything else, a missing field, a malformed envelope, a non-zero exit or a
 * timeout is "not proven" with the reason. Nothing is accepted on partial
 * evidence, and nothing is written.
 */
export async function verifyHumanDecision(runCleo: CleoRun, request: HumanDecisionRequest, timeoutMs = HUMAN_DECISION_TIMEOUT_MS): Promise<HumanDecisionProof> {
  const decisionId = typeof request.decisionId === "string" ? request.decisionId.trim() : ""
  const refuse = (why: string): HumanDecisionProof => ({ proven: false, why })
  if (!decisionId) return refuse("the receipt names no decision id")
  if (request.act !== "approve" && request.act !== "reject") return refuse(`${shown(request.act)} is not approve or reject`)
  if (!text(request.goal?.slug) || !text(request.goal?.runId)) return refuse("the request names no goal slug and run id")
  if (!text(request.criterion?.id) || !text(request.criterion?.ask)) return refuse(`${request.criterion?.id ?? "the criterion"} is not a kind:human check: a CLEO decision settles nothing else`)
  if (!Array.isArray(request.lineage)) return refuse("the request carries no lineage, so nobody can be shown to be outside it")
  const barred = new Set(request.lineage.filter((id) => typeof id === "string" && id.trim()).map((id) => id.trim()))
  // A missing list of accepted agents is read as empty: nothing is accepted.
  const accepted = Array.isArray(request.acceptedAgents) ? request.acceptedAgents.filter((id) => typeof id === "string" && id.trim()).map((id) => id.trim()) : []
  // T335: the verifier's own CLEO identity. A request that carries none (the bin's) has no identity of its own to bar.
  const own = request.ownIdentity ?? {}
  const question = humanQuestion(request.goal, { id: request.criterion.id, check: { ask: request.criterion.ask } })

  // 1. The owner's answer.
  const owner = await verifyOwnerAnswer(runCleo, { decisionId, question, option: OPTION[request.act], questionWhy: "its question is not this criterion's question for this run" }, timeoutMs)
  if (owner.proven) return { proven: true, decider: "owner", recorder: `owner via ${owner.via}` }
  const lead = `${owner.why}; `

  // 2. A stored decision. An owner-named criterion takes the owner's answer only, and an incomplete lineage
  //    can show no recorder to be outside it, so in either case the read is not even made.
  if (request.criterion.owner) return refuse(`${lead}an owner-named criterion is settled by the owner's own answer alone, never by a stored decision`)
  if (request.lineageIncomplete) return refuse(`${lead}the host's session list is incomplete (${request.lineageIncomplete}), so a recorder cannot be shown to be outside the goal's lineage`)
  const stored = await read(runCleo, ["memory", "decision-get", decisionId, "--json"], timeoutMs)
  if ("failed" in stored) return refuse(lead + stored.failed)
  const notDecider = storedDecisionWhy(stored.data, decisionId, question, request.act, barred, accepted, own)
  if (notDecider) return refuse(`${lead}cleo memory decision-get ${decisionId}: ${notDecider}`)
  const { agent, session } = recorderOf(stored.data)
  return { proven: true, decider: "decider", recorder: `${String(stored.data.decidedBy)} ${session} (${agent})` }
}
