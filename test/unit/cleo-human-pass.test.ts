import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { lockOf, parseContract } from "../../src/contract/parse"
import type { HumanDecisionProof } from "../../src/engine/human-decision"
import { initialRun, type RunState } from "../../src/engine/state"
import { verifyClaim, type HumanDecisionCheck, type LedgerRow } from "../../src/verify/pipeline"

// T278 — a sign-off routed through CLEO, at verification. `ocg approve` writes
// the same two files a forger writes on a harness without a write guard
// (run.json: pass by a human; ledger: an approve line), so the files alone
// still prove nothing (T214). The line names its CLEO decision
// (`source: "ocg"`), and verification honours it only after the engine itself
// re-verifies that decision (`decision`, the engine's cleo runner). Proven, it
// is honoured exactly like the owner's word, with or without a write guard or
// a receipt this process saw; not proven, it is not honoured and the verdict
// line names the decision. Verification never writes.

const PKG = join(import.meta.dir, "../..")
const HEAD = `schema: goal/v1
id: t278
title: probe
intent:
  verbatim: v
outcome: o
non_goals: [x]
verification:
  mode: host
criteria:
  - id: C1
    statement: a host-checked criterion
    check: {kind: command, run: "exit 0"}
  - id: C2
    statement: only a person can prove this
    check: {kind: human, ask: "Did the owner review the plan?"}
`
/** A routine human criterion (C2). */
const ROUTINE = HEAD
/** The same, with an owner-named one (C3). */
const NAMED = `${HEAD}  - id: C3
    statement: the owner alone accepts this
    check: {kind: human, ask: "Do you, the owner, accept it?", owner: true}
`
const text = (named?: boolean) => (named ? NAMED : ROUTINE)
const contract = (named = false) => parseContract(text(named), { slug: "t278" }).contract!

const PASS = { status: "pass" as const, by: "human" as const, rejections: 0 }
const FAIL = { status: "fail" as const, by: "human" as const, rejections: 0 }
const start = (runId = "r1"): LedgerRow => ({ type: "start", runId })
const approve = (criterion: string, extra: Partial<LedgerRow> = {}): LedgerRow => ({ type: "approve", criterion, runId: "r1", ...extra })
const reject = (criterion: string, extra: Partial<LedgerRow> = {}): LedgerRow => ({ type: "reject", criterion, runId: "r1", ...extra })
const routed = { source: "ocg", decision: "D1" }

const PROVEN: HumanDecisionProof = { proven: true, decider: "decider", recorder: "agent ses_lead" }
const UNPROVEN: HumanDecisionProof = { proven: false, why: "cleo memory decision-get D1 → its recorder session ses_worker is in the goal's lineage" }

function state(named = false, runId = "r1"): RunState {
  return initialRun(contract(named), { sessionID: "ses_worker", runId, lock: lockOf(text(named)), now: 0 })
}

/** A host shell spy: every command passes and is recorded. */
function spy() {
  const ran: string[] = []
  const shell = async (command: string) => {
    ran.push(command)
    return { exit: 0, stdout: "", stderr: "", ms: 1 }
  }
  return { ran, shell }
}

type How = {
  ledger: LedgerRow[]
  /** The engine's cleo re-verification; absent means the path cannot re-verify. */
  decision?: (check: HumanDecisionCheck) => Promise<HumanDecisionProof>
  /** What this process saw the owner decide, per criterion. */
  seen?: (id: string) => "approve" | "reject" | undefined
  unguarded?: boolean
  named?: boolean
}
async function verify(st: RunState, { ledger, decision, seen, unguarded, named }: How) {
  const { ran, shell } = spy()
  const asked: HumanDecisionCheck[] = []
  const outcome = await verifyClaim(contract(named), st, {
    root: PKG,
    contractText: text(named),
    shell: shell as never,
    guarded: !unguarded,
    ledger: () => ledger,
    receipts: (criterion) => seen?.(criterion),
    ...(decision ? { decision: async (check) => { asked.push(check); return decision(check) } } : {}),
  })
  const row = (id: string) => outcome.results.find((r) => r.id === id)!
  return { ran, outcome, row, asked }
}

describe("a sign-off routed through CLEO is honoured only when the engine re-verifies its decision (T278)", () => {
  test("proven: honoured exactly like the owner's word, with no receipt this process saw, and its check is never re-run", async () => {
    const st = state()
    st.criteria.C1 = PASS
    st.criteria.C2 = PASS
    const { ran, outcome, row, asked } = await verify(st, { ledger: [start(), approve("C1"), approve("C2", routed)], decision: async () => PROVEN })
    // only C2 is routed, and only C2 is a kind:human check: one question, naming the decision, the act and the criterion as the contract states it
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({ decisionId: "D1", act: "approve", criterion: { id: "C2", statement: "only a person can prove this", essential: true, check: { kind: "human", ask: "Did the owner review the plan?" } } })
    expect(ran).toEqual(["exit 0"]) // C1's forged word is not routed: its check ran again; C2's never does
    expect(row("C1")).toMatchObject({ pass: true, by: "host" })
    expect(row("C2")).toMatchObject({ pass: true, by: "human", detail: "approved through CLEO decision D1 by decider (agent ses_lead)" })
    expect(outcome.needsHuman).toEqual([])
    expect(outcome.passed).toBe(true)
    expect(outcome.lines.join("\n")).not.toContain("C2")
  })

  test("proven on a tick harness too: no write guard and no receipt, because the proof is CLEO's record", async () => {
    const st = state()
    st.criteria.C2 = PASS
    const { outcome, row } = await verify(st, { ledger: [start(), approve("C2", routed)], decision: async () => PROVEN, unguarded: true })
    expect(row("C2")).toMatchObject({ pass: true, by: "human" })
    expect(row("C2").detail).not.toContain("no write guard")
    expect(outcome.needsHuman).toEqual([])
    expect(outcome.passed).toBe(true)
  })

  test("proven by the owner's own answer, on an owner-named criterion: the decision names who decided", async () => {
    const st = state(true)
    st.criteria.C2 = PASS
    st.criteria.C3 = PASS
    const { outcome, row, asked } = await verify(st, { ledger: [start(), approve("C2"), approve("C3", { source: "ocg", decision: "D3" })], named: true, decision: async () => ({ proven: true, decider: "owner", recorder: "owner via ask-tool" }), seen: (id) => (id === "C2" ? "approve" : undefined) })
    expect(asked.map((c) => c.criterion.id)).toEqual(["C3"]) // C2's word is the owner's own, given here: nothing to re-verify
    expect(row("C3")).toMatchObject({ pass: true, by: "human", detail: "approved through CLEO decision D3 by owner (owner via ask-tool)" })
    expect(outcome.passed).toBe(true)
  })

  test("not proven: a made-up decision id buys nothing, and the verdict line names it", async () => {
    const st = state()
    st.criteria.C2 = PASS
    const forged = { source: "ocg", decision: "D-made-up" }
    const { outcome, row, asked } = await verify(st, { ledger: [start(), approve("C2", forged)], decision: async (check) => ({ proven: false, why: `cleo ask show ${check.decisionId} → exit 4: decision ${check.decisionId} not found; cleo memory decision-get ${check.decisionId} → exit 4: decision ${check.decisionId} not found` }) })
    expect(asked).toEqual([{ decisionId: "D-made-up", act: "approve", criterion: expect.objectContaining({ id: "C2" }) }])
    expect(row("C2")).toMatchObject({ pass: false, by: "human" })
    expect(row("C2").detail).toBe("A human pass routed through CLEO decision D-made-up is not honoured: cleo ask show D-made-up → exit 4: decision D-made-up not found; cleo memory decision-get D-made-up → exit 4: decision D-made-up not found")
    expect(outcome.needsHuman).toEqual(["C2"])
    expect(outcome.passed).toBe(false)
    expect(outcome.lines.join("\n")).toContain("C2 FAILED [human]")
    expect(outcome.lines.join("\n")).toContain("D-made-up")
  })

  test("not proven outranks whatever else the files say: a receipt, a guard and a real approval never rescue it", async () => {
    const st = state()
    st.criteria.C2 = PASS
    // the last word is routed and unproven: an earlier plain approval this process saw does not carry it
    const { row, asked } = await verify(st, { ledger: [start(), approve("C2"), approve("C2", routed)], decision: async () => UNPROVEN, seen: () => "approve" })
    expect(asked).toHaveLength(1)
    expect(row("C2")).toMatchObject({ pass: false })
    expect(row("C2").detail).toContain("not honoured: cleo memory decision-get D1 → its recorder session ses_worker is in the goal's lineage")
  })

  test("a path that cannot re-verify honours no routed word, and one whose cleo call fails honours none either", async () => {
    const st = state()
    st.criteria.C2 = PASS
    const none = await verify(st, { ledger: [start(), approve("C2", routed)], seen: () => "approve" })
    expect(none.row("C2")).toMatchObject({ pass: false })
    expect(none.row("C2").detail).toBe("A human pass routed through CLEO decision D1 is not honoured: the decision was not re-verified on this path")
    const thrown = await verify(st, { ledger: [start(), approve("C2", routed)], decision: async () => { throw new Error("spawn cleo ENOENT") } })
    expect(thrown.row("C2")).toMatchObject({ pass: false })
    expect(thrown.row("C2").detail).toContain("not honoured: the cleo CLI could not be asked (spawn cleo ENOENT)")
    const sync = await verify(st, { ledger: [start(), approve("C2", routed)], decision: (() => { throw new Error("cleo is not installed") }) as never })
    expect(sync.row("C2").detail).toContain("could not be asked (cleo is not installed)")
  })

  test("only the last word counts: the owner's later rejection stands, and a routed word names its decision", async () => {
    const st = state()
    st.criteria.C2 = PASS
    const later = await verify(st, { ledger: [start(), approve("C2", routed), reject("C2")], decision: async () => PROVEN, seen: () => "reject" })
    expect(later.asked).toEqual([]) // the last word is the owner's own: nothing is routed
    expect(later.row("C2")).toMatchObject({ pass: false })
    expect(later.row("C2").detail).toContain("last recorded decision on this criterion in this run is a rejection")
    const noDecision = await verify(st, { ledger: [start(), approve("C2", { source: "ocg" })], decision: async () => PROVEN, seen: () => "approve" })
    expect(noDecision.asked).toEqual([])
    expect(noDecision.row("C2").detail).toBe("a human pass is not honoured: its last recorded word says it was routed through CLEO but names no decision")
    const anotherRun = await verify(st, { ledger: [start(), approve("C2", { ...routed, runId: "r0" })], decision: async () => PROVEN })
    expect(anotherRun.asked).toEqual([])
    expect(anotherRun.row("C2")).toMatchObject({ pass: false })
    const beforeStart = await verify(st, { ledger: [approve("C2", routed), start()], decision: async () => PROVEN })
    expect(beforeStart.row("C2")).toMatchObject({ pass: false })
  })
})

describe("a rejection routed through CLEO, and what is never asked of cleo (T278)", () => {
  test("a proven rejection is named in the verdict; an unproven one is not honoured and names its decision", async () => {
    const st = state()
    st.criteria.C2 = FAIL
    const proven = await verify(st, { ledger: [start(), reject("C2", routed)], decision: async (check) => (check.act === "reject" ? PROVEN : UNPROVEN) })
    expect(proven.asked).toEqual([{ decisionId: "D1", act: "reject", criterion: expect.objectContaining({ id: "C2" }) }])
    expect(proven.row("C2")).toMatchObject({ pass: false, by: "human", detail: "rejected through CLEO decision D1 by decider (agent ses_lead)" })
    expect(proven.outcome.needsHuman).toEqual(["C2"])
    const unproven = await verify(st, { ledger: [start(), reject("C2", { source: "ocg", decision: "D-made-up" })], decision: async () => UNPROVEN })
    expect(unproven.row("C2").detail).toBe("A rejection routed through CLEO decision D-made-up is not honoured: cleo memory decision-get D1 → its recorder session ses_worker is in the goal's lineage")
    // a pass written over a routed rejection: the record and the decision disagree
    const overwritten = state()
    overwritten.criteria.C2 = PASS
    const clash = await verify(overwritten, { ledger: [start(), reject("C2", routed)], decision: async () => PROVEN })
    expect(clash.row("C2")).toMatchObject({ pass: false })
    expect(clash.row("C2").detail).toContain("CLEO decision D1 is proven as a rejection by decider, but C2 is recorded as pass by a human: the record and the decision disagree")
  })

  test("cleo is asked only for a kind:human criterion with a routed word on a recorded pass or fail", async () => {
    const asked = async (st: RunState, ledger: LedgerRow[]) => (await verify(st, { ledger, decision: async () => PROVEN })).asked.map((c) => c.criterion.id)
    // a host-kind criterion: a decision settles nothing, so its check runs again and cleo is not asked
    const host = state()
    host.criteria.C1 = PASS
    expect(await asked(host, [start(), approve("C1", routed)])).toEqual([])
    // nothing recorded, or a word this process saw the owner give
    const none = state()
    expect(await asked(none, [start(), approve("C2", routed)])).toEqual([])
    const plain = state()
    plain.criteria.C2 = PASS
    expect(await asked(plain, [start(), approve("C2")])).toEqual([])
    const retired = state()
    retired.criteria.C2 = { status: "unknown", by: "human", rejections: 0 }
    expect(await asked(retired, [start(), approve("C2", routed)])).toEqual([])
    // recorded and routed: asked
    const recorded = state()
    recorded.criteria.C2 = PASS
    expect(await asked(recorded, [start(), approve("C2", routed)])).toEqual(["C2"])
  })

  test("a routed word on a host-kind criterion is refused without a cleo call, and the check runs again", async () => {
    const st = state()
    st.criteria.C1 = PASS
    st.criteria.C2 = PASS
    const { ran, row } = await verify(st, { ledger: [start(), approve("C1", routed), approve("C2", routed)], decision: async (check) => (check.criterion.id === "C2" ? PROVEN : UNPROVEN) })
    expect(ran).toEqual(["exit 0"])
    expect(row("C1")).toMatchObject({ pass: true, by: "host" })
    expect(row("C2")).toMatchObject({ pass: true, by: "human" })
    expect(row("C2").detail).toContain("approved through CLEO decision D1")
  })
})
