import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { lockOf, parseContract } from "../../src/contract/parse"
import type { CleoRun } from "../../src/engine/cleo-bridge"
import { HUMAN_DECISION_TIMEOUT_MS, acceptedDecisionAgents, humanAskRequest, humanDecisionRequest, humanLineage, humanQuestion, isHumanCriterion, ownCleoIdentity, pendingHumanDecisions, verifyHumanDecision, verifyOwnerAnswer, type HumanDecisionProof, type HumanDecisionRequest } from "../../src/engine/human-decision"
import { initialRun, type RunState } from "../../src/engine/state"
import { verifyClaim, type LedgerRow } from "../../src/verify/pipeline"

// T278 — a kind:human criterion decided through CLEO. One module binds a CLEO
// decision to one criterion of one run and proves it through two read-only
// cleo CLI calls (src/engine/human-decision.ts); here the cleo runner is a
// stub, so every answer shape is scripted. Whatever cannot be proven fails
// closed: the question goes back to the owner as before.

const TEXT = `schema: goal/v1
id: demo
title: a sign-off settled through CLEO
intent:
  verbatim: "let a lead settle the review"
outcome: the marker is reviewed and accepted
non_goals: [anything else]
criteria:
  - id: C1
    statement: marker.txt exists
    check: {kind: file, path: marker.txt}
  - id: C2
    statement: a reviewer approved the marker
    check: {kind: human, ask: "Was the marker approved?"}
  - id: C3
    statement: the owner personally accepted the result
    check: {kind: human, ask: "Do you, the owner, accept the result?", owner: true}
verification: {mode: host}
`
const contract = parseContract(TEXT, { slug: "demo", decisions: [] }).contract!
const C1 = contract.criteria[0]!
const [C2, C3] = contract.criteria.filter(isHumanCriterion)

const GOAL = { slug: "demo", runId: "run-1" }
const QUESTION = "[goal demo run run-1] C2: Was the marker approved?"
const OWNER_QUESTION = "[goal demo run run-1] C3: Do you, the owner, accept the result?"
const DECISION = "D9"

const ownerAnswer = (extra: Record<string, unknown> = {}) => ({ id: DECISION, question: QUESTION, answer: { option: "Approve" }, answeredBy: "owner", via: "ask-tool", ...extra })
/** The recording call behind the default stored record: the lead's agent, from the lead's session. CLEO returns the recorder nested (T15597). */
const LEAD_CALL = { sessionId: "ses_lead", agentId: "open-goal-lead" }
/**
 * A stored decision as `cleo memory decision-get --json` returns it (T337, CLEO T15597): the recorder is nested,
 * `recorder: {sessionId, agentId}`, by default the lead's own call: the one agent whose records are accepted.
 */
const stored = (extra: Record<string, unknown> = {}) => ({ id: DECISION, confirmationState: "accepted", decidedBy: "agent", decision: `${QUESTION} → yes`, recorder: { ...LEAD_CALL }, ...extra })
/** The same decision, recorded by another call: `recorder` is what CLEO returns for it. */
const by = (recorder: Record<string, unknown>) => stored({ recorder })

const ok = (data: unknown) => ({ stdout: `${JSON.stringify({ success: true, data })}\n`, exit: 0 })
const missing = (id: string) => ({ stdout: `${JSON.stringify({ success: false, error: { code: "E_NOT_FOUND", message: `decision ${id} not found` } })}\n`, exit: 4 })

type Reply = { stdout: string; exit: number } | Promise<{ stdout: string; exit: number }>
/** A cleo CLI that answers each call as `answer` says and records every argv. */
function stub(answer: (argv: string[]) => Reply = () => missing(DECISION)) {
  const calls: string[][] = []
  const runCleo: CleoRun = async (argv) => {
    calls.push(argv)
    return answer(argv)
  }
  return { calls, runCleo }
}
/** A cleo that knows no owner's answer for D9 and answers `record` from memory. */
const memoryOnly = (record: unknown) => stub((argv) => (argv[0] === "ask" ? missing(DECISION) : ok(record)))
/** A cleo that answers `record` for `ask show` (and is never asked for a stored decision when that proves the owner). */
const askOnly = (record: unknown) => stub((argv) => (argv[0] === "ask" ? ok(record) : missing(DECISION)))

/** The request as the engine, the bin or the tick would build it for a test: the agent every test record is under is accepted, and the verifier carries no CLEO identity of its own. */
const ACCEPTED = { OCGOAL_DECIDER_AGENTS: "open-goal-lead" }
const request = (extra: Partial<HumanDecisionRequest> = {}): HumanDecisionRequest => ({
  decisionId: DECISION,
  act: "approve",
  goal: GOAL,
  criterion: { id: "C2", statement: C2.statement, ask: "Was the marker approved?", owner: false },
  lineage: ["ses_worker"],
  acceptedAgents: acceptedDecisionAgents(ACCEPTED),
  ownIdentity: {},
  ...extra,
})

describe("which recorder agents are accepted is owner configuration (T278: OCGOAL_DECIDER_AGENTS)", () => {
  test("unset or empty accepts nobody, so by default only the owner's own answer settles anything", () => {
    expect(acceptedDecisionAgents({})).toEqual([])
    expect(acceptedDecisionAgents({ OCGOAL_DECIDER_AGENTS: undefined })).toEqual([])
    expect(acceptedDecisionAgents({ OCGOAL_DECIDER_AGENTS: "" })).toEqual([])
    expect(acceptedDecisionAgents({ OCGOAL_DECIDER_AGENTS: " , , " })).toEqual([])
  })

  test("one agent, or several: comma-separated, trimmed, blanks dropped, duplicates kept once, first order kept", () => {
    expect(acceptedDecisionAgents(ACCEPTED)).toEqual(["open-goal-lead"])
    expect(acceptedDecisionAgents({ OCGOAL_DECIDER_AGENTS: "release-lead" })).toEqual(["release-lead"])
    expect(acceptedDecisionAgents({ OCGOAL_DECIDER_AGENTS: "release-lead,council-chair , release-lead" })).toEqual(["release-lead", "council-chair"])
    expect(acceptedDecisionAgents({ OCGOAL_DECIDER_AGENTS: " b, ,a,b,, a ," })).toEqual(["b", "a"])
  })

  test("only OCGOAL_DECIDER_AGENTS is read: no other variable in the environment accepts an agent", () => {
    expect(acceptedDecisionAgents({ CLEO_AGENT_ID: "open-goal-lead", CLEO_SESSION_ID: "ses_x", OCGOAL_CLEO_BIN: "cleo" })).toEqual([])
    expect(Object.keys(ACCEPTED)).toEqual(["OCGOAL_DECIDER_AGENTS"])
  })

  test("an accepted agent is named in the recorder; with the variable unset the same decision is refused by name", async () => {
    expect(await verifyHumanDecision(memoryOnly(stored()).runCleo, request())).toMatchObject({ proven: true, recorder: "agent ses_lead (open-goal-lead)" })
    const unset = request({ acceptedAgents: acceptedDecisionAgents({}) })
    const proof = await verifyHumanDecision(memoryOnly(stored()).runCleo, unset)
    expect(proof.proven).toBe(false)
    if (proof.proven) throw new Error("proven")
    expect(proof.why).toContain('no recorder agent is accepted, so a stored decision proves nothing (OCGOAL_DECIDER_AGENTS lists none; this one was recorded by "open-goal-lead")')
  })
})

describe("the question every path carries (T278)", () => {
  test("humanQuestion and humanAskRequest are exactly the strings a decision is bound to", () => {
    expect(humanQuestion(GOAL, C2)).toBe(QUESTION)
    expect(humanAskRequest(GOAL, C2)).toEqual({
      question: QUESTION,
      options: [
        { label: "Approve", description: "Record C2 as passed." },
        { label: "Reject", description: "Record C2 as failed; put the reason in the note." },
      ],
      recommended: "Approve",
    })
    // another run, another criterion: another question, so a decision cannot be carried over
    expect(humanQuestion({ slug: "demo", runId: "run-2" }, C2)).not.toBe(QUESTION)
    expect(humanQuestion(GOAL, C3)).toBe(OWNER_QUESTION)
  })

  test("pendingHumanDecisions lists the human criteria a live run has not settled, and nothing else", () => {
    const run = initialRun(contract, { sessionID: "ses_worker", runId: "run-1", lock: "lock", now: 0 })
    const ids = (state: RunState) => pendingHumanDecisions(contract, state).map((p) => p.criterion.id)
    expect(ids(run)).toEqual(["C2", "C3"]) // C1 is a host check
    run.criteria.C2 = { status: "pass", by: "human", rejections: 0 }
    run.criteria.C3 = { status: "fail", by: "human", rejections: 2 }
    expect(ids(run)).toEqual([]) // settled by a pass and by a fail
    run.criteria.C2 = { status: "unknown", by: "human", rejections: 0 } // retired at verification: pending again
    run.criteria.C3 = { status: "pass", by: "host", rejections: 0 } // nobody's decision
    expect(ids(run)).toEqual(["C2", "C3"])
    expect(pendingHumanDecisions(contract, { ...run, status: "complete" })).toEqual([])
    expect(pendingHumanDecisions(contract, run)[0]).toMatchObject({ criterion: { id: "C2" }, question: QUESTION, request: { recommended: "Approve" } })
  })

  test("humanLineage is every identity the run record states: its sessions, the handoff agent, and the CLEO identities of its start", () => {
    const run = { ...initialRun(contract, { sessionID: "ses_worker", runId: "run-1", lock: "lock", now: 0 }), parentSessionID: "ses_parent", workers: ["ses_old", "ses_worker"], writtenBy: { pid: 1, startedAt: 1, sessionID: "ses_worker" } }
    expect(humanLineage(run)).toEqual(["ses_worker", "ses_parent", "ses_old"])
    expect(humanLineage({ ...run, handoff: { fromSessionID: "ses_parent", toSessionID: "ses_worker", agent: "builder" } })).toEqual(["ses_worker", "ses_parent", "ses_old", "builder"])
    expect(humanLineage(initialRun(contract, { sessionID: "ses_only", runId: "r", lock: "l" }))).toEqual(["ses_only"])
    // T278 review round 2: who asked CLEO to start the run, with which agent, for whom, are the run's own identities too
    const started = { ...run, provenance: { actor: "ses_cleo_lead", agent: "lead-agent", onBehalfOf: "ses_cleo_owner" } }
    expect(humanLineage(started)).toEqual(["ses_worker", "ses_parent", "ses_old", "ses_cleo_lead", "lead-agent", "ses_cleo_owner"])
    expect(humanLineage({ ...run, provenance: { source: "cleo goal start", delegation: "D001" } })).toEqual(["ses_worker", "ses_parent", "ses_old"]) // neither is an identity
    expect(humanLineage({ ...run, provenance: { actor: " ses_cleo_lead ", agent: "ses_worker" } })).toEqual(["ses_worker", "ses_parent", "ses_old", "ses_cleo_lead"])
  })
})

describe("the owner's answer is read first (T278)", () => {
  test("accepted for approve and for reject, through ask-tool and through mbx-owner with a source", async () => {
    const approve = askOnly(ownerAnswer())
    expect(await verifyHumanDecision(approve.runCleo, request())).toEqual({ proven: true, decider: "owner", recorder: "owner via ask-tool" })
    expect(approve.calls).toEqual([["ask", "show", DECISION, "--json"]]) // proven: the stored decision is never asked for
    const reject = askOnly(ownerAnswer({ answer: { option: "Reject" } }))
    expect(await verifyHumanDecision(reject.runCleo, request({ act: "reject" }))).toEqual({ proven: true, decider: "owner", recorder: "owner via ask-tool" })
    const mbx = askOnly(ownerAnswer({ via: "mbx-owner", source: "mbx 01ABC from owner@macbook" }))
    expect(await verifyHumanDecision(mbx.runCleo, request())).toEqual({ proven: true, decider: "owner", recorder: "owner via mbx-owner" })
  })

  test("the owner's answer settles an owner-named criterion too, where no stored decision can", async () => {
    const cli = askOnly({ ...ownerAnswer(), question: OWNER_QUESTION })
    const named = request({ criterion: { id: "C3", statement: C3.statement, ask: "Do you, the owner, accept the result?", owner: true } })
    expect(await verifyHumanDecision(cli.runCleo, named)).toMatchObject({ proven: true, decider: "owner" })
    const memory = memoryOnly({ ...stored(), decision: `${OWNER_QUESTION} → yes` })
    const refusal = await verifyHumanDecision(memory.runCleo, named)
    expect(refusal.proven).toBe(false)
    expect(memory.calls.map((c) => c.slice(0, 2).join(" "))).toEqual(["ask show"]) // a stored decision is not even asked for
  })
})

describe("a stored decision from outside the lineage settles a routine criterion (T278)", () => {
  test("two reads in order, each with its exact argv; the recorder is named with its agent", async () => {
    const cli = memoryOnly(stored())
    expect(await verifyHumanDecision(cli.runCleo, request())).toEqual({ proven: true, decider: "decider", recorder: "agent ses_lead (open-goal-lead)" })
    expect(cli.calls).toEqual([["ask", "show", DECISION, "--json"], ["memory", "decision-get", DECISION, "--json"]])
    const council = memoryOnly(stored({ decidedBy: "council" }))
    expect(await verifyHumanDecision(council.runCleo, request())).toEqual({ proven: true, decider: "decider", recorder: "council ses_lead (open-goal-lead)" })
    const reject = memoryOnly(stored({ decision: `${QUESTION} → no` }))
    expect(await verifyHumanDecision(reject.runCleo, request({ act: "reject" }))).toMatchObject({ proven: true, decider: "decider" })
  })
})

describe("a stored decision needs a named, accepted recorder (T278: fail closed)", () => {
  const refused = async (cli: ReturnType<typeof stub>, why: string, req = request()) => {
    const proof = await verifyHumanDecision(cli.runCleo, req)
    expect(proof.proven).toBe(false)
    if (proof.proven) throw new Error("proven")
    expect(proof.why).toContain(why)
  }

  test("an agent that is accepted is named in the recorder; the list comes from what the request names, nowhere else", async () => {
    expect(await verifyHumanDecision(memoryOnly(stored()).runCleo, request())).toMatchObject({ proven: true, recorder: "agent ses_lead (open-goal-lead)" })
    // a listed agent's record is accepted because the list names it, and the same record is refused when the list does not
    const chair = memoryOnly(by({ sessionId: "ses_council", agentId: "council-chair" }))
    expect(await verifyHumanDecision(chair.runCleo, request({ acceptedAgents: acceptedDecisionAgents({ OCGOAL_DECIDER_AGENTS: "release-lead, council-chair" }) }))).toMatchObject({ proven: true, recorder: "agent ses_council (council-chair)" })
    expect(await verifyHumanDecision(chair.runCleo, request({ acceptedAgents: acceptedDecisionAgents({ OCGOAL_DECIDER_AGENTS: "release-lead" }) }))).toMatchObject({
      proven: false,
      why: expect.stringContaining('its recorder agent "council-chair" is not an accepted decider agent (OCGOAL_DECIDER_AGENTS lists: release-lead)'),
    })
  })

  test("a record with no agent is refused, however valid the rest is", async () => {
    // recorder.agentId absent, blank or not a string (null is refused the same way: the T337 cases below)
    const { agentId: _agentId, ...noAgent } = LEAD_CALL
    await refused(memoryOnly(by(noAgent)), "it names no recorder agent, and only a decision recorded by an accepted agent (open-goal-lead) counts")
    await refused(memoryOnly(by({ sessionId: "ses_lead", agentId: "  " })), "it names no recorder agent")
    await refused(memoryOnly(by({ sessionId: "ses_lead", agentId: 7 })), "it names no recorder agent")
  })

  test("an agent that is not accepted is refused by name, a worker's own included", async () => {
    await refused(memoryOnly(by({ sessionId: "ses_lead", agentId: "worker-subagent" })), 'its recorder agent "worker-subagent" is not an accepted decider agent (OCGOAL_DECIDER_AGENTS lists: open-goal-lead)')
    await refused(memoryOnly(by({ sessionId: "ses_lead", agentId: "open-goal-lead-2" })), 'its recorder agent "open-goal-lead-2" is not an accepted decider agent')
    await refused(memoryOnly(by({ sessionId: "ses_lead", agentId: "builder" })), 'its recorder agent "builder" is not an accepted decider agent')
    // accepted, and in the lineage all the same: what the worker was handed to is part of the lineage
    await refused(memoryOnly(by({ sessionId: "ses_lead", agentId: "builder" })), "its recorder agent builder is in the goal's lineage", request({ lineage: ["ses_worker", "builder"], acceptedAgents: ["builder"] }))
  })

  test("AC3, review round 2: a record by the CLEO session or agent the run's own start named is inside the lineage", async () => {
    // the run was started through `ocg start --actor ses_cleo_lead --agent lead-agent --on-behalf-of ses_cleo_owner`: its provenance bars those
    const lineage = humanLineage({ ...initialRun(contract, { sessionID: "ses_worker", runId: "run-1", lock: "lock" }), provenance: { actor: "ses_cleo_lead", agent: "lead-agent", onBehalfOf: "ses_cleo_owner" } })
    expect(lineage).toEqual(["ses_worker", "ses_cleo_lead", "lead-agent", "ses_cleo_owner"])
    const lead = { acceptedAgents: acceptedDecisionAgents({ OCGOAL_DECIDER_AGENTS: "lead-agent,other-agent" }) }
    // the starter's session, with its agent accepted
    await refused(memoryOnly(by({ sessionId: "ses_cleo_lead", agentId: "lead-agent" })), "its recorder session ses_cleo_lead is in the goal's lineage", request({ ...lead, lineage }))
    // the starter's agent, from a session the record does not name
    await refused(memoryOnly(by({ sessionId: "ses_nowhere", agentId: "lead-agent" })), "its recorder agent lead-agent is in the goal's lineage", request({ ...lead, lineage }))
    // the one it was started for
    await refused(memoryOnly(by({ sessionId: "ses_cleo_owner", agentId: "other-agent" })), "its recorder session ses_cleo_owner is in the goal's lineage", request({ ...lead, lineage }))
    // a session and an agent that are none of those, with the agent accepted, still settle it
    expect(await verifyHumanDecision(memoryOnly(by({ sessionId: "ses_nowhere", agentId: "other-agent" })).runCleo, request({ ...lead, lineage }))).toMatchObject({ proven: true, recorder: "agent ses_nowhere (other-agent)" })
  })

  test("with no accepted agent, or none named, every stored decision proves nothing", async () => {
    await refused(memoryOnly(stored()), "no recorder agent is accepted, so a stored decision proves nothing", request({ acceptedAgents: [] }))
    await refused(memoryOnly(stored()), "no recorder agent is accepted, so a stored decision proves nothing", request({ acceptedAgents: [" ", ""] }))
    // a request that names none at all is read as none
    const none = await verifyHumanDecision(memoryOnly(stored()).runCleo, { ...request(), acceptedAgents: undefined as unknown as string[] })
    expect(none.proven).toBe(false)
    if (none.proven) throw new Error("proven")
    expect(none.why).toContain("no recorder agent is accepted")
    // and it is the record that is refused, whatever else it says: the refusal does not depend on its other fields
    await refused(memoryOnly(stored({ confirmationState: "proposed" })), "no recorder agent is accepted", request({ acceptedAgents: [] }))
  })
})

// T335 — the CLEO identity of the process that verifies (ownCleoIdentity, from its own environment). A worker shell
// inherits the environment of the process that spawned it, so a cleo call from that shell records under that process's
// CLEO_AGENT_ID or CLEO_SESSION_ID; the engine and the tick, whose children are workers, refuse such a record. The bin
// runs in the caller's shell and passes no identity (test/host/human-decision-bin.test.ts pins that boundary).
const ROOT = join(import.meta.dir, "..", "..")
/** The refusal that names the record's session as the verifier's own CLEO_SESSION_ID (human-decision.ts storedDecisionWhy). */
const BY_SESSION = `its recorder session "ses_lead" is the CLEO_SESSION_ID of the process verifying it, which every shell it spawned inherited, so the record may be a worker's`
/** The refusal that names the record's agent as the verifier's own CLEO_AGENT_ID. */
const BY_AGENT = `its recorder agent "open-goal-lead" is the CLEO_AGENT_ID of the process verifying it, which every shell it spawned inherited, so the record may be a worker's`
/** A host shell that runs nothing: every command passes. */
const NO_SHELL = (async () => ({ exit: 0, stdout: "", stderr: "", ms: 1 })) as never

describe("the verifier's own CLEO identity (T335: ownCleoIdentity)", () => {
  test("CLEO_AGENT_ID and CLEO_SESSION_ID, trimmed; unset or blank means the key is absent, and each key stands alone", () => {
    expect(ownCleoIdentity({})).toEqual({})
    expect(ownCleoIdentity({ CLEO_AGENT_ID: undefined, CLEO_SESSION_ID: undefined })).toEqual({})
    expect(ownCleoIdentity({ CLEO_AGENT_ID: "", CLEO_SESSION_ID: "   " })).toEqual({})
    expect(ownCleoIdentity({ CLEO_AGENT_ID: "open-goal-lead" })).toEqual({ agent: "open-goal-lead" })
    expect(ownCleoIdentity({ CLEO_SESSION_ID: "ses_lead" })).toEqual({ session: "ses_lead" })
    expect(ownCleoIdentity({ CLEO_AGENT_ID: " open-goal-lead ", CLEO_SESSION_ID: " ses_lead" })).toEqual({ agent: "open-goal-lead", session: "ses_lead" })
    // no other variable is read
    expect(ownCleoIdentity({ OCGOAL_DECIDER_AGENTS: "open-goal-lead", CLEO_HOOK_PROVIDER: "claude-code" })).toEqual({})
  })
})

describe("a stored decision recorded under the verifier's own CLEO identity is refused (T335)", () => {
  const PROVEN: HumanDecisionProof = { proven: true, decider: "decider", recorder: "agent ses_lead (open-goal-lead)" }
  const lead = `cleo ask show → exit 4: decision ${DECISION} not found; cleo memory decision-get ${DECISION}: `
  const refused = async (ownIdentity: { agent?: string; session?: string }, sentence: string) => {
    expect(await verifyHumanDecision(memoryOnly(stored()).runCleo, request({ ownIdentity }))).toEqual({ proven: false, why: lead + sentence })
  }

  test("proven with no identity of its own; refused under its agent, its session, or both, each naming its variable; another identity, or none at all, refuses nothing", async () => {
    // the record: by a listed agent, from a session outside the lineage, and the verifier carries no CLEO identity
    expect(await verifyHumanDecision(memoryOnly(stored()).runCleo, request())).toEqual(PROVEN)
    expect(await verifyHumanDecision(memoryOnly(stored()).runCleo, request({ ownIdentity: {} }))).toEqual(PROVEN)
    // each match alone refuses, and both together (the session is named first)
    await refused({ agent: "open-goal-lead" }, BY_AGENT)
    await refused({ session: "ses_lead" }, BY_SESSION)
    await refused({ agent: "open-goal-lead", session: "ses_lead" }, BY_SESSION)
    // compared trimmed and exact, as the lineage is
    await refused({ agent: " open-goal-lead ", session: "  " }, BY_AGENT)
    // an own identity naming some other agent or session refuses nothing, a case-different spelling included
    expect(await verifyHumanDecision(memoryOnly(stored()).runCleo, request({ ownIdentity: { agent: "someone-else", session: "ses_elsewhere" } }))).toEqual(PROVEN)
    expect(await verifyHumanDecision(memoryOnly(stored()).runCleo, request({ ownIdentity: { agent: "Open-Goal-Lead", session: "SES_LEAD" } }))).toEqual(PROVEN)
    // a request that carries no ownIdentity at all (one built before T335) is read as no identity of its own, and does not throw
    const bare: Partial<HumanDecisionRequest> = request()
    delete bare.ownIdentity
    expect(await verifyHumanDecision(memoryOnly(stored()).runCleo, bare as HumanDecisionRequest)).toEqual(PROVEN)
    // the owner's own answer is proven whatever identity the verifier carries: read 1 is never subject to the rule
    const owner = askOnly(ownerAnswer())
    for (const ownIdentity of [{}, { agent: "open-goal-lead", session: "ses_lead" }]) expect(await verifyHumanDecision(owner.runCleo, request({ ownIdentity }))).toEqual({ proven: true, decider: "owner", recorder: "owner via ask-tool" })
    expect(owner.calls).toEqual([
      ["ask", "show", DECISION, "--json"],
      ["ask", "show", DECISION, "--json"],
    ]) // the stored read is never made
  })

  test("T337: the comparison reads recorder.agentId and recorder.sessionId, never a flat field", async () => {
    // a release lead's nested recorder, beside flat fields naming the verifier's own identity (the shape the stubs used before T337)
    const release = stored({ recorder: { sessionId: "ses_release", agentId: "release-lead" }, sessionId: "ses_lead", agent: "open-goal-lead" })
    const verify = (ownIdentity: { agent?: string; session?: string }) => verifyHumanDecision(memoryOnly(release).runCleo, request({ acceptedAgents: ["open-goal-lead", "release-lead"], ownIdentity }))
    expect(await verify({ agent: "release-lead" })).toMatchObject({ proven: false, why: expect.stringContaining('its recorder agent "release-lead" is the CLEO_AGENT_ID of the process verifying it, which every shell it spawned inherited, so the record may be a worker\'s') })
    expect(await verify({ session: "ses_release" })).toMatchObject({ proven: false, why: expect.stringContaining('its recorder session "ses_release" is the CLEO_SESSION_ID of the process verifying it, which every shell it spawned inherited, so the record may be a worker\'s') })
    // the flat fields are not read: an own identity that matches only them refuses nothing
    expect(await verify({ agent: "open-goal-lead", session: "ses_lead" })).toEqual({ proven: true, decider: "decider", recorder: "agent ses_release (release-lead)" })
  })
})

// T337 — the recorder is read as CLEO returns it (T15597): nested, `recorder: {sessionId, agentId}`. recorder.sessionId is
// the bound CLEO session of the recording call, or null when that call was unbound (never derived); recorder.agentId is the
// call's CLEO_AGENT_ID, or null when unset. The flat `sessionId`/`agent` the stubs used before T337 is a shape CLEO never
// returned: it is refused, and nothing reads it.
describe("the recorder is read in CLEO's shape (T337: recorder: {sessionId, agentId})", () => {
  const lead = `cleo ask show → exit 4: decision ${DECISION} not found; cleo memory decision-get ${DECISION}: `
  const NOT_CLEO_SHAPE = "its recorder is not in CLEO's shape (recorder: {sessionId, agentId}); a flat sessionId or agent is not read"
  const NO_AGENT = "it names no recorder agent, and only a decision recorded by an accepted agent (open-goal-lead) counts"
  /** The shape the stubs used before T337, which CLEO never returned: the recorder flat at the top level. Only its refusal is tested. */
  const flat = (extra: Record<string, unknown> = {}) => ({ id: DECISION, confirmationState: "accepted", decidedBy: "agent", decision: `${QUESTION} → yes`, sessionId: "ses_lead", agent: "open-goal-lead", ...extra })
  const refused = async (record: unknown, sentence: string) => {
    const expected: HumanDecisionProof = { proven: false, why: lead + sentence }
    expect(await verifyHumanDecision(memoryOnly(record).runCleo, request())).toEqual(expected)
  }
  const proven: HumanDecisionProof = { proven: true, decider: "decider", recorder: "agent ses_lead (open-goal-lead)" }

  test("the nested shape is proven, its recorder named from the nested fields; a null or blank agent, and a null session (an unbound call), are refused", async () => {
    expect(await verifyHumanDecision(memoryOnly(stored()).runCleo, request())).toEqual(proven)
    // each field is trimmed where CLEO puts it, and a council's record names the council
    expect(await verifyHumanDecision(memoryOnly(by({ sessionId: " ses_lead ", agentId: " open-goal-lead " })).runCleo, request())).toEqual(proven)
    expect(await verifyHumanDecision(memoryOnly(stored({ decidedBy: "council" })).runCleo, request())).toMatchObject({ proven: true, recorder: "council ses_lead (open-goal-lead)" })
    // recorder.agentId null (the call set no CLEO_AGENT_ID) or blank
    await refused(by({ sessionId: "ses_lead", agentId: null }), NO_AGENT)
    await refused(by({ sessionId: "ses_lead", agentId: "  " }), NO_AGENT)
    // recorder.sessionId null: an unbound recording call fails closed, though its agent is accepted
    await refused(by({ sessionId: null, agentId: "open-goal-lead" }), "it names no recorder session")
    // an older row returns null for both
    await refused(by({ sessionId: null, agentId: null }), NO_AGENT)
  })

  test("a flat answer is refused with the shape sentence, as is a recorder that is not a record; no recorder and nothing flat names no agent", async () => {
    await refused(flat(), NOT_CLEO_SHAPE)
    await refused(flat({ sessionId: "ses_lead_outside" }), NOT_CLEO_SHAPE)
    // a recorder that is not a record
    await refused(stored({ recorder: "ses_lead / open-goal-lead" }), NOT_CLEO_SHAPE)
    await refused(stored({ recorder: ["ses_lead", "open-goal-lead"] }), NOT_CLEO_SHAPE)
    await refused(stored({ recorder: null }), NOT_CLEO_SHAPE)
    // no recorder at all and nothing flat: nothing says who recorded it
    const { recorder: _recorder, ...noRecorder } = stored()
    await refused(noRecorder, NO_AGENT)
    // a recorder record with no field in it
    await refused(stored({ recorder: {} }), NO_AGENT)
  })

  test("a record that names a successor is refused though its state says accepted; no successor, a null or an empty one is proven", async () => {
    await refused(stored({ supersededBy: "D-next" }), 'it names successor "D-next", so it is superseded though its state says accepted')
    await refused(stored({ supersededBy: { id: "D-next" } }), 'it names successor {"id":"D-next"}, so it is superseded though its state says accepted')
    for (const supersededBy of [undefined, null, "", "   "]) expect(await verifyHumanDecision(memoryOnly(stored({ supersededBy })).runCleo, request())).toEqual(proven)
  })
})

describe("the tick refuses a stored decision recorded under its own CLEO identity (T335)", () => {
  // The tick's call site (src/cli/tick.ts) builds its request with humanDecisionRequest, from the run record and the tick's
  // own environment: that is the request-building code executed here, wired as the tick wires the verification (no guard,
  // no receipt, the decision re-verified through the tick's own request). The call site itself is never reached with a
  // stored decision: src/engine/tick.ts holds every Stop for a run whose contract has a kind:human criterion before any
  // verification, because no dispatched harness declares humanApproval (test/unit/tick-harness.test.ts and
  // test/host/tick-forged-approval.test.ts pin that), and a criterion that is not kind:human is refused before any cleo call.
  test("with the tick's environment naming the record's agent and session, a routed human pass is not honoured and the reason names the variable; without them it is honoured", async () => {
    const state = initialRun(contract, { sessionID: "ses_worker", runId: "run-1", lock: lockOf(TEXT), now: 0 })
    state.criteria.C2 = { status: "pass", by: "human", at: 1, detail: "approved by the owner", rejections: 0 }
    // the word routed through CLEO: the ledger's approve line names a decision, and the record says C2 passed by a human
    const events: LedgerRow[] = [
      { type: "start", runId: "run-1" },
      { type: "approve", criterion: "C2", runId: "run-1", source: "ocg", decision: DECISION },
    ]
    const tick = { OCGOAL_DECIDER_AGENTS: "open-goal-lead", CLEO_AGENT_ID: "open-goal-lead", CLEO_SESSION_ID: "ses_lead" }
    // the request carries the tick's own identity, read from the tick's environment
    expect(humanDecisionRequest(state, tick, { decisionId: DECISION, act: "approve", criterion: C2 })).toEqual({
      decisionId: DECISION,
      act: "approve",
      goal: GOAL,
      criterion: { id: "C2", statement: C2.statement, ask: "Was the marker approved?", owner: false },
      lineage: ["ses_worker"],
      acceptedAgents: ["open-goal-lead"],
      ownIdentity: { agent: "open-goal-lead", session: "ses_lead" },
    })
    const verify = async (env: Record<string, string | undefined>) => {
      const cli = memoryOnly(stored())
      const outcome = await verifyClaim(contract, state, {
        root: ROOT,
        contractText: TEXT,
        shell: NO_SHELL,
        guarded: false,
        ledger: () => events,
        decision: (asked) => verifyHumanDecision(cli.runCleo, humanDecisionRequest(state, env, asked)),
      })
      return outcome.results.find((r) => r.id === "C2")!
    }
    const barred = await verify(tick)
    expect(barred).toMatchObject({ pass: false, by: "human" })
    expect(barred.detail).toBe(`A human pass routed through CLEO decision ${DECISION} is not honoured: cleo ask show → exit 4: decision ${DECISION} not found; cleo memory decision-get ${DECISION}: ${BY_SESSION}`)
    // only the agent in the tick's environment: that variable is named
    const agentOnly = await verify({ OCGOAL_DECIDER_AGENTS: "open-goal-lead", CLEO_AGENT_ID: "open-goal-lead", CLEO_SESSION_ID: undefined })
    expect(agentOnly.detail).toBe(`A human pass routed through CLEO decision ${DECISION} is not honoured: cleo ask show → exit 4: decision ${DECISION} not found; cleo memory decision-get ${DECISION}: ${BY_AGENT}`)
    // neither variable in the tick's environment: the same routed pass is honoured
    const clean = await verify({ OCGOAL_DECIDER_AGENTS: "open-goal-lead" })
    expect(clean).toMatchObject({ pass: true, by: "human", detail: `approved through CLEO decision ${DECISION} by decider (agent ses_lead (open-goal-lead))` })
  })
})

describe("an incomplete lineage proves no stored decision (T278: fail closed)", () => {
  const UNSETTLED = "the host's session list did not settle within 2000 ms"

  test("a stored decision that would otherwise be proven is refused, quoting why the list is incomplete, and cleo is not even asked for it", async () => {
    const whole = memoryOnly(stored())
    expect((await verifyHumanDecision(whole.runCleo, request())).proven).toBe(true)
    const cli = memoryOnly(stored())
    const proof = await verifyHumanDecision(cli.runCleo, request({ lineageIncomplete: UNSETTLED }))
    expect(proof.proven).toBe(false)
    if (proof.proven) throw new Error("proven")
    expect(proof.why).toBe(`cleo ask show → exit 4: decision ${DECISION} not found; the host's session list is incomplete (${UNSETTLED}), so a recorder cannot be shown to be outside the goal's lineage`)
    expect(cli.calls).toEqual([["ask", "show", DECISION, "--json"]]) // the stored read is not made
    // every other incomplete reason is quoted the same way
    const unnamed = memoryOnly(stored())
    const other = await verifyHumanDecision(unnamed.runCleo, request({ lineageIncomplete: "the host's list does not name the worker's own session ses_worker" }))
    expect(other.proven).toBe(false)
    if (other.proven) throw new Error("proven")
    expect(other.why).toContain("the host's session list is incomplete (the host's list does not name the worker's own session ses_worker), so a recorder cannot be shown to be outside the goal's lineage")
  })

  test("the owner's own answer is unaffected: it is proven while the list is incomplete", async () => {
    const cli = askOnly(ownerAnswer())
    expect(await verifyHumanDecision(cli.runCleo, request({ lineageIncomplete: UNSETTLED }))).toEqual({ proven: true, decider: "owner", recorder: "owner via ask-tool" })
    expect(cli.calls).toEqual([["ask", "show", DECISION, "--json"]])
  })
})

describe("verifyOwnerAnswer: the owner's answer to any one question (T297 AC6)", () => {
  const asked = { decisionId: DECISION, question: QUESTION, option: "Approve" }

  test("proven for an exact question and option, naming the channel and the option the owner chose", async () => {
    const cli = askOnly(ownerAnswer())
    expect(await verifyOwnerAnswer(cli.runCleo, asked)).toEqual({ proven: true, via: "ask-tool", option: "Approve" })
    expect(cli.calls).toEqual([["ask", "show", DECISION, "--json"]])
    const mbx = askOnly(ownerAnswer({ answer: { option: " approve " }, via: "mbx-owner", source: "mbx 01ABC" }))
    expect(await verifyOwnerAnswer(mbx.runCleo, asked)).toEqual({ proven: true, via: "mbx-owner", option: "approve" })
    // a question that is no criterion's: the same read, the same rules
    const other = "[goal demo run run-1] May the launch continue the owner's directive?"
    const general = askOnly({ ...ownerAnswer(), question: other, answer: { option: "Yes, continue" } })
    expect(await verifyOwnerAnswer(general.runCleo, { decisionId: DECISION, question: other, option: "Yes, continue" })).toEqual({ proven: true, via: "ask-tool", option: "Yes, continue" })
  })

  test("refused for another question, another option, an unanswered record and a non-owner answerer", async () => {
    const refused = async (cli: ReturnType<typeof stub>, req: typeof asked, why: string) => {
      const proof = await verifyOwnerAnswer(cli.runCleo, req)
      expect(proof.proven).toBe(false)
      if (proof.proven) throw new Error("proven")
      expect(proof.why).toContain(why)
    }
    await refused(askOnly(ownerAnswer()), { ...asked, question: `${QUESTION} ` }, "its question is not the question asked")
    await refused(askOnly(ownerAnswer()), { ...asked, option: "Reject" }, 'the owner\'s answer is "Approve", not Reject')
    const { answer: _answer, ...unanswered } = ownerAnswer()
    await refused(askOnly(unanswered), asked, "it is unanswered")
    await refused(askOnly(ownerAnswer({ answeredBy: "agent" })), asked, 'it was answered by "agent", not the owner')
    await refused(memoryOnly(stored()), asked, `cleo ask show → exit 4: decision ${DECISION} not found`)
    await refused(askOnly(ownerAnswer({ id: "D8" })), asked, "the record names decision D8, not D9")
    await refused(askOnly(ownerAnswer({ via: "mbx-owner" })), asked, "through mbx-owner with no source named")
  })

  test("a request that names nothing is refused before cleo is asked", async () => {
    const cli = askOnly(ownerAnswer())
    for (const [req, why] of [
      [{ ...asked, decisionId: " " }, "names no decision id"],
      [{ ...asked, question: "" }, "names no question"],
      [{ ...asked, option: "" }, "names no option"],
    ] as const) {
      const proof = await verifyOwnerAnswer(cli.runCleo, req)
      expect(proof.proven).toBe(false)
      if (proof.proven) throw new Error("proven")
      expect(proof.why).toContain(why)
    }
    expect(cli.calls).toEqual([])
  })
})

describe("everything else is not proven, with the reason (T278: fail closed)", () => {
  const refused = async (cli: ReturnType<typeof stub>, why: string, req = request(), timeoutMs?: number) => {
    const proof = await verifyHumanDecision(cli.runCleo, req, timeoutMs)
    expect(proof.proven).toBe(false)
    if (proof.proven) throw new Error("proven")
    expect(proof.why).toContain(why)
  }

  test("AC3: a record whose recorder session is in the goal's lineage", async () => {
    await refused(memoryOnly(by({ sessionId: "ses_worker", agentId: "open-goal-lead" })), "its recorder session ses_worker is in the goal's lineage")
    await refused(memoryOnly(by({ sessionId: " ses_worker ", agentId: "open-goal-lead" })), "is in the goal's lineage")
    // what the worker was handed to is the worker's own agent too, when that agent is an accepted one
    await refused(memoryOnly(by({ sessionId: "ses_lead", agentId: "builder" })), "its recorder agent builder is in the goal's lineage", request({ lineage: ["ses_worker", "builder"], acceptedAgents: ["builder"] }))
  })

  test("an owner-named criterion with only a stored decision", async () => {
    const named = request({ criterion: { id: "C3", statement: C3.statement, ask: "Do you, the owner, accept the result?", owner: true } })
    await refused(memoryOnly(stored({ decision: `${OWNER_QUESTION} → yes` })), "an owner-named criterion is settled by the owner's own answer alone", named)
  })

  test("a decision for another criterion or another run", async () => {
    await refused(memoryOnly(stored({ decision: `${OWNER_QUESTION} → yes` })), "its decision text does not name this criterion of this run")
    await refused(memoryOnly(stored({ decision: "[goal demo run run-2] C2: Was the marker approved? → yes" })), "does not name this criterion of this run")
    await refused(memoryOnly(stored({ decision: "[goal other run run-1] C2: Was the marker approved? → yes" })), "does not name this criterion of this run")
    await refused(memoryOnly(stored({ id: "D8" })), "the record names decision D8, not D9")
    await refused(askOnly(ownerAnswer({ id: "D8" })), "the record names decision D8, not D9")
  })

  test("the wrong act: a '→ no' for approve, and '→ yes' for reject", async () => {
    await refused(memoryOnly(stored({ decision: `${QUESTION} → no` })), 'its decision does not answer "→ yes" (approve)')
    await refused(memoryOnly(stored()), 'its decision does not answer "→ no" (reject)', request({ act: "reject" }))
    // both answers in one text is no answer
    await refused(memoryOnly(stored({ decision: `${QUESTION} → no; → yes` })), "does not answer")
  })

  test("an unanswered question", async () => {
    const { answer: _answer, ...unanswered } = ownerAnswer()
    await refused(askOnly(unanswered), "it is unanswered")
    await refused(askOnly({ ...unanswered, answer: {} }), "its answer names no option")
    await refused(askOnly({ ...unanswered, answer: "Approve" }), "its answer is not a record")
  })

  test("answered by someone other than the owner", async () => {
    await refused(askOnly(ownerAnswer({ answeredBy: "agent" })), 'it was answered by "agent", not the owner')
    await refused(askOnly(ownerAnswer({ answeredBy: undefined })), "answered by nothing, not the owner")
  })

  test("the owner's option is not the act's, or the channel is not the owner's", async () => {
    await refused(askOnly(ownerAnswer({ answer: { option: "Reject" } })), 'the owner\'s answer is "Reject", not Approve')
    await refused(askOnly(ownerAnswer()), "not Reject", request({ act: "reject" }))
    await refused(askOnly(ownerAnswer({ question: OWNER_QUESTION })), "its question is not this criterion's question for this run")
    await refused(askOnly(ownerAnswer({ via: "agent-relay" })), "which is not an owner channel")
    await refused(askOnly(ownerAnswer({ via: "mbx-owner" })), "through mbx-owner with no source named")
  })

  test("decidedBy 'owner' on a stored record is only the caller's word", async () => {
    await refused(memoryOnly(stored({ decidedBy: "owner" })), "on a stored record that is only the caller's word")
    await refused(memoryOnly(stored({ decidedBy: "system" })), "only an agent (System One) or a council is an accepted decider")
    await refused(memoryOnly(stored({ decidedBy: undefined })), "only an agent (System One) or a council is an accepted decider")
  })

  test("a decision that is not accepted", async () => {
    await refused(memoryOnly(stored({ confirmationState: "proposed" })), 'its confirmation state is "proposed", not accepted')
    await refused(memoryOnly(stored({ confirmationState: undefined })), "its confirmation state is nothing, not accepted")
  })

  test("a missing recorder", async () => {
    await refused(memoryOnly(by({ agentId: "open-goal-lead" })), "it names no recorder session")
    await refused(memoryOnly(by({ sessionId: "  ", agentId: "open-goal-lead" })), "it names no recorder session")
  })

  test("a malformed envelope", async () => {
    await refused(stub(() => ({ stdout: "not json at all", exit: 0 })), "returned no usable envelope")
    await refused(stub(() => ({ stdout: JSON.stringify({ success: true, data: "a string" }), exit: 0 })), "returned no usable envelope")
    await refused(stub(() => ({ stdout: JSON.stringify({ success: false, error: { message: "E_DB_CORRUPT" } }), exit: 0 })), "returned no usable envelope")
    await refused(stub(() => ({ stdout: "", exit: 0 })), "returned no usable envelope")
  })

  test("a non-zero exit, a cleo that cannot be run, or one that knows neither read", async () => {
    await refused(stub(() => ({ stdout: "", exit: 127 })), "cleo ask show → exit 127")
    await refused(stub(() => missing(DECISION)), "cleo ask show → exit 4: decision D9 not found")
    const both = stub(() => missing(DECISION))
    await refused(both, "cleo memory decision-get → exit 4: decision D9 not found")
    expect(both.calls).toEqual([
      ["ask", "show", DECISION, "--json"],
      ["memory", "decision-get", DECISION, "--json"],
    ])
    await refused(stub(() => { throw new Error("spawn cleo ENOENT") }), "cleo ask show could not be run (spawn cleo ENOENT)")
  })

  test("a timeout bounds each read: neither read may hang the verification", async () => {
    const hung = stub(() => new Promise(() => {}))
    await refused(hung, "cleo ask show did not answer within 20 ms", request(), 20)
    expect(hung.calls).toHaveLength(2) // the first read is abandoned at its deadline, and the second is bounded the same way
    // The second read is bounded on its own: the first answered, the second never does.
    const second = stub((argv) => (argv[0] === "ask" ? missing(DECISION) : new Promise(() => {})))
    await refused(second, "cleo memory decision-get did not answer within 20 ms", request(), 20)
  })

  test("a request that names nothing provable is refused before cleo is asked", async () => {
    const cli = memoryOnly(stored())
    for (const [req, why] of [
      [request({ decisionId: "  " }), "names no decision id"],
      [request({ act: "sign" as "approve" }), '"sign" is not approve or reject'],
      [request({ goal: { slug: "", runId: "run-1" } }), "names no goal slug and run id"],
      [request({ criterion: { id: "C1", statement: C1.statement, ask: "", owner: false } }), "C1 is not a kind:human check"],
      [request({ lineage: undefined as unknown as string[] }), "carries no lineage"],
    ] as const) {
      await refused(cli, why, req)
    }
    expect(cli.calls).toEqual([])
  })
})

test("each read is bounded by the default deadline when none is given", async () => {
  expect(HUMAN_DECISION_TIMEOUT_MS).toBe(10_000)
  const slow = stub(() => new Promise((resolve) => setTimeout(() => resolve(ok(stored())), 40)))
  expect((await verifyHumanDecision(slow.runCleo, request())).proven).toBe(true)
  const bounded = stub(() => new Promise((resolve) => setTimeout(() => resolve(ok(stored())), 40)))
  const proof = await verifyHumanDecision(bounded.runCleo, request(), 15)
  expect(proof.proven).toBe(false)
})
