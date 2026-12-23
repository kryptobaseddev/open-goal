import { describe, expect, test } from "bun:test"
import { parseContract } from "../../src/contract/parse"
import { deciderChain, type Decider, type DeciderOutcome, type DeciderRequest } from "../../src/engine/decider"
import {
  RETIRE_ACTIONS,
  RETIRE_QUESTION,
  decidableRetire,
  decideRetire,
  isRetireAction,
  retireDecidedEvent,
  retireDecidedMessage,
  retireFallbackEvent,
  retireFallbackWhy,
  retireNotice,
  retireStateText,
  type RetireDecision,
} from "../../src/engine/retire-decision"
import { initialRun, type RunState } from "../../src/engine/state"

// T297 AC5 — the retire path's internal decision, pure half. An abort or an
// archive of a moot run is routine: under autonomy.decide: [retire] the engine
// asks its internal decider one yes/no question about a state it builds
// itself, and maps the answer to one outcome. Everything here is pure.

const GOAL = `schema: goal/v1
id: moot
title: Release proof
intent:
  verbatim: "prove the release"
outcome: the release notes cite the shipped version and the tag exists
non_goals: [anything else]
criteria:
  - id: C1
    statement: RELEASE.md cites the shipped version
    essential: true
    check: {kind: command, run: "grep -q '0.13.1' RELEASE.md"}
  - id: C2
    statement: the release notes read as a full page
    essential: false
    check: {kind: verifier, ask: "Do the notes read as a full page?"}
  - id: C3
    statement: the owner signed the release
    essential: false
    check: {kind: human, ask: "Did the owner sign the release?"}
invariants:
  - id: I1
    statement: package.json is untouched
    check: {kind: diff, paths: [package.json]}
plan:
  - {id: S1, title: Write the notes, proves: [C1, C2]}
  - {id: S2, title: Ask for sign-off, proves: [C3]}
autonomy: {decide: [flag, retire], decide_threshold: 0.8}
verification: {mode: host}
`
const contractOf = (goal: string) => parseContract(goal, { slug: "moot" }).contract!
const contract = contractOf(GOAL)

function state(over: Partial<RunState> = {}): RunState {
  const base = initialRun(contract, { sessionID: "ses_worker", runId: "run-1", lock: "a".repeat(64), now: 0 })
  return { ...base, turn: 4, status: "running", ...over }
}

describe("AC5: which retires the engine may decide itself", () => {
  test("only an abort or an archive is a retire", () => {
    expect(RETIRE_ACTIONS).toEqual(["abort", "archive"])
    expect(["abort", "archive"].map(isRetireAction)).toEqual([true, true])
    expect(["pause", "resume", "approve", "reject", "bless", "rebase", "", "Abort"].map(isRetireAction)).toEqual([false, false, false, false, false, false, false, false])
  })

  test("the contract must list retire in autonomy.decide", () => {
    const signed = state({ criteria: { ...state().criteria, C3: { status: "pass", by: "human", detail: "approved by the owner", rejections: 0 } } })
    expect(decidableRetire(contract, signed)).toEqual({ ok: true })
    expect(decidableRetire(contractOf(GOAL.replace("decide: [flag, retire]", "decide: [flag]")), signed)).toEqual({ ok: false, why: "the contract does not decide retires inside the system" })
    expect(decidableRetire(contractOf(GOAL.replace("autonomy: {decide: [flag, retire], decide_threshold: 0.8}\n", "")), signed)).toEqual({ ok: false, why: "the contract does not decide retires inside the system" })
    expect(decidableRetire(undefined, signed)).toEqual({ ok: false, why: "the contract does not decide retires inside the system" })
  })

  test("a kind:human criterion waits for the owner until the owner approves it: the contract named the owner", () => {
    // never touched, and the record the host writes for an unsigned one
    expect(decidableRetire(contract, state())).toMatchObject({ ok: false, why: "C3 is a kind:human criterion the owner has not approved; the contract named the owner" })
    expect(decidableRetire(contract, state({ criteria: { ...state().criteria, C3: { status: "unknown", by: "human", detail: "awaiting owner sign-off", rejections: 0 } } }))).toMatchObject({ ok: false })
    // a rejection is the owner's word, but the criterion still waits for the owner's approval
    expect(decidableRetire(contract, state({ criteria: { ...state().criteria, C3: { status: "fail", by: "human", detail: "rejected by the owner: no", rejections: 0 } } }))).toMatchObject({ ok: false })
    // approved: nothing of the owner's is waiting
    expect(decidableRetire(contract, state({ criteria: { ...state().criteria, C3: { status: "pass", by: "human", detail: "approved by the owner", rejections: 0 } } }))).toEqual({ ok: true })
  })

  test("a contract with no human criterion is decidable whatever the run's state", () => {
    const plain = contractOf(GOAL.replace("check: {kind: human, ask:", "check: {kind: verifier, ask:"))
    expect(plain.criteria.some((c) => c.check.kind === "human")).toBe(false)
    expect(decidableRetire(plain, state({ status: "needs_review", reason: "C2 flagged contradictory: the ask overlaps C1" }))).toEqual({ ok: true })
    expect(decidableRetire(plain, state({ status: "complete" }))).toEqual({ ok: true })
  })
})

describe("AC5: the state the decider judges", () => {
  const flagged = state({
    status: "needs_review",
    reason: "C2 flagged contradictory: the ask overlaps\nC1 and a second line",
    turn: 6,
    flags: [{ criterion: "C2", kind: "contradictory", reason: "the ask overlaps C1", at: 1_700_000_000_000 }],
    progress: { note: "C1 is proven.\nC2 cannot be, the ask is a duplicate.", next: "wait for the owner", at: 1_700_000_000_000, turn: 5 },
    steps: { S1: "done", S2: "active" },
    criteria: {
      ...state().criteria,
      C1: { status: "pass", by: "host", at: 1_600, detail: "grep -q '0.13.1' RELEASE.md → exit 0", rejections: 0 },
      C2: { status: "fail", by: "host", at: 1_600, detail: "not proven", rejections: 2 },
    },
  })

  test("the host's record first, the caller's word last and labelled; every line on one line", () => {
    const text = retireStateText({ contract, state: flagged, action: "abort", reason: "the owner moved to 0.13.2\nin chat" })
    const lines = text.split("\n")
    expect(lines[0]).toBe('Goal "Release proof" (moot), run run-1, turn 6.')
    expect(lines[1]).toBe("Outcome the owner wants: the release notes cite the shipped version and the tag exists")
    expect(lines[2]).toBe("Host's record of the run: needs_review — C2 flagged contradictory: the ask overlaps C1 and a second line.")
    expect(lines[3]).toBe("Act asked for: abort.")
    expect(lines.slice(4, 6)).toEqual([
      "Flags the worker raised (NOT verified; 1 recorded):",
      `  - C2: contradictory at ${new Date(1_700_000_000_000).toISOString()}: the ask overlaps C1`,
    ])
    expect(lines[6]).toBe("Worker's last progress note (NOT verified; turn 5): C1 is proven. C2 cannot be, the ask is a duplicate.")
    expect(lines.slice(7)).toEqual([
      "Host's record of each criterion:",
      "  - C1 (command, essential): pass by host at 1970-01-01T00:00:01.600Z; grep -q '0.13.1' RELEASE.md → exit 0; rejected 0 time(s).",
      "  - C2 (verifier, optional): fail by host at 1970-01-01T00:00:01.600Z; not proven; rejected 2 time(s).",
      "  - C3 (human, optional): unknown; rejected 0 time(s).",
      "  - I1 (diff, invariant): unknown; rejected 0 time(s).",
      "Plan steps:",
      "  - S1 done: Write the notes",
      "  - S2 active: Ask for sign-off",
      "Caller's claim (NOT verified; the session asking for this abort): the owner moved to 0.13.2 in chat",
    ])
    expect(text.indexOf("Caller's claim")).toBeGreaterThan(text.indexOf("Plan steps"))
  })

  test("nothing recorded is said so, and a caller that gave no reason says that too", () => {
    const text = retireStateText({ contract, state: state(), action: "archive" })
    expect(text).toContain("Host's record of the run: running.")
    expect(text).toContain("Flags the worker raised (NOT verified; 0 recorded):\n  (none recorded)")
    expect(text).toContain("Worker's last progress note (NOT verified): (none recorded)")
    expect(text).toContain("  - S1 active: Write the notes\n  - S2 pending: Ask for sign-off")
    expect(text.endsWith("Caller's claim (NOT verified; the session asking for this archive): no reason given")).toBe(true)
  })

  test("an old run record without flags still reads", () => {
    const { flags: _flags, ...bare } = state()
    const text = retireStateText({ contract, state: { ...bare, flags: undefined } as unknown as RunState, action: "abort" })
    expect(text).toContain("Flags the worker raised (NOT verified; 0 recorded):\n  (none recorded)")
  })
})

const yes = (confidence = 0.9, decisionId = "D801"): DeciderOutcome => ({ decided: true, decider: "system-one", answer: true, confidence, decisionId, rationale: `System One (jev/default) answered yes with confidence ${confidence} (threshold 0.75). Raised by ses_worker. State: everything` })
const no = (confidence = 0.9, decisionId = "D802"): DeciderOutcome => ({ decided: true, decider: "system-one", answer: false, confidence, decisionId, rationale: `System One (jev/default) answered no with confidence ${confidence} (threshold 0.75). Raised by ses_worker. State: everything` })
const low: DeciderOutcome = { decided: false, decider: "system-one", reason: "below-threshold", detail: "System One answered yes with confidence 0.4, below the threshold 0.75" }
const gone: DeciderOutcome = { decided: false, decider: "system-one", reason: "unconfigured", detail: "no System One provider is configured (cleo decide config)" }

/** A decider with one scripted answer; it records the request it was given. */
function scripted(outcome: DeciderOutcome | Error): Decider & { requests: DeciderRequest[] } {
  const requests: DeciderRequest[] = []
  return {
    requests,
    async decide(request) {
      requests.push(request)
      if (outcome instanceof Error) throw outcome
      return outcome
    },
  }
}

const request = (question = RETIRE_QUESTION): DeciderRequest => ({ question, state: "STATE", threshold: 0.8, author: "ses_lead", exclude: ["ses_lead", "ses_worker"], task: "T297", goal: { slug: "moot", runId: "run-1" } })
const facts = { runId: "run-1", lock: "a".repeat(64), turn: 6, action: "abort" as const, actorSessionID: "ses_lead", standing: "outside" as const }

describe("AC5: one question, and what each answer does", () => {
  test("the question is exactly the specified one", () => {
    expect(RETIRE_QUESTION).toBe("Is this run moot, superseded or unable to meet its outcome, so that retiring it changes no core direction?")
  })

  test("a decided yes retires the run, naming the decision", async () => {
    const decider = scripted(yes(0.95, "D803"))
    const decision = await decideRetire(decider, request())
    expect(decider.requests).toEqual([request()]) // the request is passed exactly as the engine built it
    expect(decision).toEqual({ kind: "retired", decider: "system-one", decisionId: "D803", confidence: 0.95, rationale: expect.stringContaining("answered yes") })
  })

  test("a decided no falls back to the owner with the decider's own reason and decision", async () => {
    const decider = scripted(no(0.95, "D804"))
    const decision = await decideRetire(decider, request())
    expect(decision).toEqual({ kind: "fallback", decider: "system-one", answer: "no", reason: "answered-no", detail: expect.stringContaining("answered no"), decisionId: "D804" })
  })

  test("an undecided answer (below the threshold, unconfigured, ...) falls back, with no decision to name", async () => {
    for (const outcome of [low, gone]) {
      const decision = await decideRetire(scripted(outcome), request())
      expect(decision).toEqual({ kind: "fallback", decider: "system-one", answer: "undecided", reason: outcome.reason, detail: outcome.detail })
      expect(decision).not.toHaveProperty("decisionId")
    }
  })

  test("a decider that throws decided nothing: the owner is asked, never skipped", async () => {
    const decision = await decideRetire(scripted(new Error("spawn cleo ENOENT")), request())
    expect(decision).toEqual({ kind: "fallback", decider: "system-one", answer: "undecided", reason: "unavailable", detail: "the internal decider failed: spawn cleo ENOENT" })
  })

  test("through the chain: one internal-decision line per attempt, then the outcome", async () => {
    const events: Array<Record<string, unknown>> = []
    const chain = deciderChain([scripted(low), scripted(yes(0.85, "D805"))], (event) => events.push(event))
    const decision: RetireDecision = await decideRetire(chain, request())
    expect(decision).toMatchObject({ kind: "retired", decisionId: "D805", confidence: 0.85 })
    expect(events).toEqual([
      { type: "internal-decision", decider: "system-one", decided: false, reason: "below-threshold", detail: "System One answered yes with confidence 0.4, below the threshold 0.75", question: RETIRE_QUESTION, task: "T297" },
      { type: "internal-decision", decider: "system-one", decided: true, decisionId: "D805", answer: true, confidence: 0.85, question: RETIRE_QUESTION, task: "T297" },
    ])
  })
})

describe("AC5: the ledger lines and what the caller is told", () => {
  test("retire-decided names the act, the decision, the decider, the standing and the reason", async () => {
    const decided = (await decideRetire(scripted(yes(0.9, "D806")), request())) as Extract<RetireDecision, { kind: "retired" }>
    expect(retireDecidedEvent(decided, facts, 0.8)).toEqual({
      type: "retire-decided",
      runId: "run-1",
      lock: "a".repeat(64),
      turn: 6,
      action: "abort",
      actorSessionID: "ses_lead",
      decider: "system-one",
      decisionId: "D806",
      confidence: 0.9,
      threshold: 0.8,
      rationale: decided.rationale,
      standing: "outside",
      reason: "retired by the internal decider (system-one, confidence 0.9, decision D806): System One (jev/default) answered yes with confidence 0.9 (threshold 0.75).",
    })
  })

  test("retire-fallback carries the decider's reason and detail; a decided no also names its decision", async () => {
    const answered = (await decideRetire(scripted(no()), request())) as Extract<RetireDecision, { kind: "fallback" }>
    expect(retireFallbackEvent(answered, facts)).toEqual({
      type: "retire-fallback",
      runId: "run-1",
      lock: "a".repeat(64),
      turn: 6,
      action: "abort",
      actorSessionID: "ses_lead",
      standing: "outside",
      decider: "system-one",
      answer: "no",
      reason: "answered-no",
      detail: answered.detail,
      decisionId: "D802",
    })
    const undecided = (await decideRetire(scripted(low), request())) as Extract<RetireDecision, { kind: "fallback" }>
    expect(retireFallbackEvent(undecided, { ...facts, action: "archive", standing: "unknown" })).toEqual({
      type: "retire-fallback",
      runId: "run-1",
      lock: "a".repeat(64),
      turn: 6,
      action: "archive",
      actorSessionID: "ses_lead",
      standing: "unknown",
      decider: "system-one",
      answer: "undecided",
      reason: "below-threshold",
      detail: "System One answered yes with confidence 0.4, below the threshold 0.75",
    })
  })

  test("both lines journal who was barred from deciding: the request's exclude, and nothing when the caller named none", async () => {
    const barred = ["ses_lead", "ses_worker", "ses_worker:sub-1"]
    const retired = await decideRetire(scripted(yes(0.95, "D806")), request())
    if (retired.kind !== "retired") throw new Error("expected a retired decision")
    expect(retireDecidedEvent(retired, { ...facts, exclude: barred }, 0.8)).toMatchObject({ type: "retire-decided", excluded: barred })
    const answered = await decideRetire(scripted(no(0.95, "D807")), request())
    if (answered.kind !== "fallback") throw new Error("expected a fallback")
    expect(retireFallbackEvent(answered, { ...facts, exclude: barred })).toMatchObject({ type: "retire-fallback", excluded: barred })
    expect(retireFallbackEvent(answered, facts)).not.toHaveProperty("excluded")
    // a list the host could not read whole is journaled as such, on both lines
    const unsettled = "the host's session list did not settle in 2 s"
    expect(retireDecidedEvent(retired, { ...facts, exclude: barred, excludeIncomplete: unsettled }, 0.8)).toMatchObject({ type: "retire-decided", excluded: barred, excludeIncomplete: unsettled })
    expect(retireFallbackEvent(answered, { ...facts, exclude: barred, excludeIncomplete: unsettled })).toMatchObject({ type: "retire-fallback", excluded: barred, excludeIncomplete: unsettled })
    expect(retireDecidedEvent(retired, { ...facts, exclude: barred }, 0.8)).not.toHaveProperty("excludeIncomplete")
  })

  test("the caller is told which happened: retired by the decision, or waiting for the owner because …", async () => {
    const decided = (await decideRetire(scripted(yes(0.9, "D807")), request())) as Extract<RetireDecision, { kind: "retired" }>
    expect(retireDecidedMessage(decided, "archive", "Goal archived: Release proof — /goal list all")).toBe(
      "Archive decided inside the system: retired by the internal decider (system-one, confidence 0.9, decision D807): System One (jev/default) answered yes with confidence 0.9 (threshold 0.75). Goal archived: Release proof — /goal list all The owner was not asked.",
    )
    expect(retireNotice(decided)).toBe(
      "◎ goal archived inside the system: retired by the internal decider (system-one, confidence 0.9, decision D807): System One (jev/default) answered yes with confidence 0.9 (threshold 0.75). The run is moot, superseded or unable to meet its outcome, so the owner was not asked.",
    )
    const answered = (await decideRetire(scripted(no(0.95, "D808")), request())) as Extract<RetireDecision, { kind: "fallback" }>
    expect(retireFallbackWhy(answered)).toBe("the internal decider answered no (decision D808): System One (jev/default) answered no with confidence 0.95 (threshold 0.75)")
    const undecided = (await decideRetire(scripted(low), request())) as Extract<RetireDecision, { kind: "fallback" }>
    expect(retireFallbackWhy(undecided)).toBe("the internal decider was undecided (below-threshold: System One answered yes with confidence 0.4, below the threshold 0.75)")
  })
})
