import { describe, expect, test } from "bun:test"
import { parseContract } from "../../src/contract/parse"
import { initialRun } from "../../src/engine/state"
import type { Contract } from "../../src/contract/types"
import { buildPostGoalSummary, findingsFromLedger, provenanceCaveat, type SummaryInput } from "../../src/summary/build"
import { completionAudit } from "../../src/summary/audit"

// T045 — the post-goal summary builder. The run's own data (contract, run
// state, ledger) becomes a summary with per-criterion outcomes WITH
// provenance — owner-approved and fallback-passed criteria carry explicit
// caveats, never silently equal to host-proven — plus the T046 scope audit
// flags, restated non-goals, mid-run ledger findings and follow-up prompts
// including the CLEO-install suggestion when the project has no .cleo
// workspace.

const yaml = `schema: goal/v1
id: sum
title: Summary probe
intent:
  verbatim: v
outcome: the thing is done
non_goals:
  - Relay mode
  - npm publishing
criteria:
  - id: C1
    statement: the file exists
    check: {kind: file, path: done.txt}
  - id: C2
    statement: the owner signed off
    check: {kind: human, ask: "is it good?"}
  - id: C3
    statement: the verifier judged it
    check: {kind: verifier, ask: "is it so?"}
invariants:
  - id: I1
    statement: the suite keeps passing
    check: {kind: command, run: "exit 0"}
plan:
  - {id: S1, title: Do the work, proves: [C1, C3]}
  - {id: S2, title: A step that proves nothing, proves: []}
`

const contract = (): Contract => {
  const parsed = parseContract(yaml, { slug: "sum" })
  if (!parsed.contract) throw new Error("fixture invalid: " + JSON.stringify(parsed.issues))
  return parsed.contract
}

const state = (status = "complete") => {
  const st = initialRun(contract(), { sessionID: "ses_s", runId: "r1", lock: "l", now: 1000 })
  st.status = status as any
  st.turn = 7
  st.criteria.C1 = { status: "pass", by: "host", at: 1, rejections: 0, detail: "exit 0 in 0.0s" }
  st.criteria.C2 = { status: "pass", by: "human", at: 2, rejections: 0, detail: "approved by the owner" }
  st.criteria.C3 = { status: "pass", by: "verifier-fallback", at: 3, rejections: 0, detail: "parsed fallback verdict" }
  st.criteria.I1 = { status: "pass", by: "host", at: 4, rejections: 0, detail: "exit 0 in 0.0s" }
  return st
}

const ledgerEvents = [
  { type: "start", source: "command" },
  { type: "flag", criterion: "C3", kind: "ambiguous", reason: "the ask overlaps C1", turn: 2 },
  { type: "blocked", blocker: { key: "missing-token", reason: "no credential", count: 1 }, turn: 3 },
  { type: "verifier-empty", round: 1, turn: 4 },
  { type: "verifier-fallback", count: 1, turn: 4 },
  { type: "amended", generation: 2, summary: "C4 wording tightened", turn: 5 },
  { type: "verdict", passed: false, turn: 4 },
]

describe("provenance caveats", () => {
  test("owner-approved and fallback-passed carry caveats; host and verifier do not", () => {
    expect(provenanceCaveat("human")).toContain("approved by the owner")
    expect(provenanceCaveat("verifier-fallback")).toContain("prose fallback")
    expect(provenanceCaveat("host")).toBeUndefined()
    expect(provenanceCaveat("verifier")).toBeUndefined()
    expect(provenanceCaveat(undefined)).toBeUndefined()
  })

  // T297: the internal decider's pass is real but weaker than a host or verifier proof; the summary says so.
  test("a criterion the internal decider passed carries its own caveat and is counted as decided internally, never as a host pass", () => {
    expect(provenanceCaveat("decider")).toContain("decided internally")
    const st = state("complete")
    st.criteria.C3 = { status: "pass", by: "decider", at: 3, rejections: 0, detail: "decided internally by system-one, decision D1, confidence 0.9" }
    const s = buildPostGoalSummary({
      goalsRel: ".cleo/goals",
      contract: contract(),
      state: st,
      ledgerEvents: [
        { type: "flag", criterion: "C3", kind: "contradictory", reason: "the ask overlaps C1", turn: 6 },
        { type: "criterion-decided", criterion: "C3", decider: "system-one", decisionId: "D1", confidence: 0.9, turn: 6 },
      ],
    })
    expect(s.criteria.find((c) => c.id === "C3")).toMatchObject({ status: "pass", by: "decider", caveat: expect.stringContaining("decided internally") })
    expect(s.caveats).toContain("C3 — decided internally on a routine flag: the check was wrong or moved; the statement was not independently re-checked")
    expect(s.wentRight[0]).toBe("4/4 criteria proven (host 2 · owner 1 · decided internally 1)")
    expect(s.headline).toContain("2 with provenance caveats") // the owner's C2 and the decider's C3
    expect(s.findings.map((f) => [f.kind, f.text])).toContainEqual(["criterion-decided", "C3: passed by system-one (decision D1, confidence 0.9) on a routine flag"])
    expect(s.text).toContain("caveat: decided internally on a routine flag")
  })

  test("a run the decider retired says why, in its findings and its digest", () => {
    const s = buildPostGoalSummary({
      goalsRel: ".cleo/goals",
      contract: contract(),
      state: state("aborted"),
      ledgerEvents: [{ type: "retire-decided", criterion: "C3", reason: "retired by internal decision D2: the outcome was superseded", turn: 7 }],
    })
    expect(s.status).toBe("aborted")
    expect(s.findings).toEqual([{ kind: "retire-decided", text: "C3: retired by internal decision D2: the outcome was superseded", at: 7 }])
    expect(s.headline).toBe("goal aborted — 4/4 criteria proven, 0 not yet")
    expect(s.digest).toContain("aborted · 4/4 proven · 7 turns · loop stopped")
    expect(s.wentWrong.at(-1)).toBe("C3: retired by internal decision D2: the outcome was superseded")
  })

  // T297 AC5: the retire path's own line names the act, not a criterion; its fallback is journaled, not a finding.
  test("a retire decided on the retire path (an abort or an archive, no criterion) is a finding naming the act", () => {
    const findings = findingsFromLedger([
      { type: "retire-fallback", action: "abort", answer: "no", reason: "answered-no", detail: "answered no", turn: 4 },
      { type: "retire-decided", action: "abort", decisionId: "D4", reason: "retired by internal decision D4: the run cannot meet its outcome", turn: 5 },
    ])
    expect(findings).toEqual([{ kind: "retire-decided", text: "abort decided inside the system: retired by internal decision D4: the run cannot meet its outcome", at: 5 }])
  })
})

describe("mid-run findings from the ledger", () => {
  test("flags, blockers, empty verifier rounds, fallback parses and amendments surface; noise does not", () => {
    const findings = findingsFromLedger(ledgerEvents)
    const kinds = findings.map((f) => f.kind)
    expect(kinds).toEqual(["flag", "blocked", "verifier-empty", "verifier-fallback", "amended"])
    expect(findings[0]!.text).toContain("C3")
    expect(findings[1]!.text).toContain("missing-token")
    expect(findings[2]!.text).toContain("round 1")
    expect(findingsFromLedger([{ type: "start" }, { type: "turn" }, { type: "verdict" }])).toEqual([])
  })
})

describe("buildPostGoalSummary", () => {
  const build = (over: Partial<SummaryInput> = {}) =>
    buildPostGoalSummary({ goalsRel: ".cleo/goals", contract: contract(), state: state(), ledgerEvents, ...over })

  test("per-criterion outcomes carry by: provenance and caveats only where earned", () => {
    const s = build()
    const by = Object.fromEntries(s.criteria.map((c) => [c.id, c]))
    expect(by.C1).toMatchObject({ status: "pass", by: "host" })
    expect(by.C1.caveat).toBeUndefined()
    expect(by.C2).toMatchObject({ status: "pass", by: "human" })
    expect(by.C2.caveat).toContain("approved by the owner")
    expect(by.C3).toMatchObject({ status: "pass", by: "verifier-fallback" })
    expect(by.C3.caveat).toContain("prose fallback")
    expect(s.caveats).toHaveLength(2)
    expect(s.text).toContain("✓ pass C2 [human]")
    expect(s.text).toContain("caveat: approved by the owner")
  })

  test("a failed criterion renders with its first detail line, never a caveat", () => {
    const st = state()
    st.criteria.C3 = { status: "fail", by: "verifier", at: 3, rejections: 2, detail: "quoted text not found in done.txt\nsecond line" }
    const s = buildPostGoalSummary({ goalsRel: ".cleo/goals", contract: contract(), state: st, ledgerEvents })
    expect(s.text).toContain("✗ fail C3 [verifier]")
    expect(s.text).toContain("quoted text not found in done.txt")
    expect(s.criteria.find((c) => c.id === "C3")!.caveat).toBeUndefined()
  })

  test("the scope audit lands as its own flagged section (T046 hook)", () => {
    const s = build({ scopeAudit: completionAudit(contract(), state()) })
    const step = s.scopeAudit.find((f) => f.kind === "step" && f.id === "S2")
    expect(step).toBeDefined()
    expect(step!.why).toContain("discussed but unproven")
    expect(s.text).toContain("Scope audit — discussed but unproven (flagged, not blocking)")
    expect(s.text).toContain("A step that proves nothing")
    // and the follow-ups point at the leftovers
    expect(s.followUps.join("\n")).toContain("follow-up goal")
  })

  test("non-goals are restated verbatim", () => {
    const s = build()
    expect(s.nonGoals).toEqual(["Relay mode", "npm publishing"])
    expect(s.text).toContain("## Non-goals (deliberately not done)")
    expect(s.text).toContain("- Relay mode")
  })

  test("follow-ups include the CLEO-install suggestion exactly when .cleo is absent", () => {
    const without = build()
    expect(without.followUps.join("\n")).toContain("no .cleo workspace")
    expect(without.followUps.join("\n")).toContain("installing it")
    const withCleo = build({ cleo: { source: "config" } })
    expect(withCleo.followUps.join("\n")).not.toContain("no .cleo workspace")
    expect(withCleo.followUps.join("\n")).toContain("already linked")
  })

  test("follow-ups match the terminal status", () => {
    const review = buildPostGoalSummary({ goalsRel: ".cleo/goals", contract: contract(), state: state("needs_review"), ledgerEvents })
    expect(review.followUps.join("\n")).toContain("/goal approve")
    const limited = buildPostGoalSummary({ goalsRel: ".cleo/goals", contract: contract(), state: state("budget_limited"), ledgerEvents })
    expect(limited.followUps.join("\n")).toContain("budget")
    const complete = build()
    expect(complete.followUps.join("\n")).toContain("/goal new")
  })

  test("the headline counts provenance caveats on completion", () => {
    const s = build()
    expect(s.headline).toContain("4/4 criteria proven")
    expect(s.headline).toContain("2 with provenance caveats")
    expect(s.text).toContain("# Post-goal summary — Summary probe")
    expect(s.text).toContain("Outcome (as contracted): the thing is done")
    expect(s.findings.map((f) => f.kind)).toContain("flag")
  })
})

describe("the human digest", () => {
  const build = (over: Partial<SummaryInput> = {}) =>
    buildPostGoalSummary({ goalsRel: ".cleo/goals", contract: contract(), state: state(), ledgerEvents, ...over })

  test("fits a dialog and answers the four owner questions in order", () => {
    const s = build({ scopeAudit: completionAudit(contract(), state()) })
    const lines = s.digest.split("\n")
    expect(lines.length).toBeLessThanOrEqual(14)
    expect(lines[0]).toContain("✓ complete")
    expect(lines[0]).toContain("4/4 proven")
    expect(lines[0]).toContain("loop stopped")
    expect(lines[1]).toBe(s.completed)
    expect(s.digest).toContain("WENT RIGHT")
    expect(s.digest).toContain("WENT WRONG")
    expect(s.digest).toContain("STILL OPEN")
    expect(s.digest).toContain("NEXT")
    expect(s.digest).toContain("/goal new")
  })

  test("a clean run says so instead of showing empty headings", () => {
    const clean = state()
    const s = buildPostGoalSummary({ goalsRel: ".cleo/goals", contract: contract(), state: clean, scopeAudit: [] })
    expect(s.digest).toContain("nothing — no failed checks")
    expect(s.digest).toContain("nothing blocking")
  })

  test("failures and findings stay visible, capped with a pointer to the panel", () => {
    const broken = state()
    broken.criteria.C3 = { status: "fail", by: "verifier", at: 3, rejections: 2, detail: "quote missing\nmore" }
    broken.criteria.C1 = { status: "fail", by: "host", at: 4, rejections: 1, detail: "exit 1" }
    const s = buildPostGoalSummary({ goalsRel: ".cleo/goals", contract: contract(), state: broken, ledgerEvents })
    expect(s.wentWrong.join("\n")).toContain("C3")
    expect(s.digest).toContain("C3")
    expect(s.digest).toContain("+")
    expect(s.digest).toContain("F9")
  })

  test("the completed line names the linked CLEO task", () => {
    const c = contract()
    c.cleo = { tasks: [{ id: "T042" }] }
    const s = buildPostGoalSummary({ goalsRel: ".cleo/goals", contract: c, state: state() })
    expect(s.completed).toContain("T042")
    expect(s.digest).toContain("TASKS  CLEO T042")
    expect(s.tasks).toContain("CLEO T042")
  })
})
