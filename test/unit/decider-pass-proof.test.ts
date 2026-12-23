import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { lockOf, parseContract } from "../../src/contract/parse"
import type { Contract } from "../../src/contract/types"
import { adapterFor, type HarnessAdapter } from "../../src/engine/harness"
import { initialRun, type RunState } from "../../src/engine/state"
import { tick, type TickStore } from "../../src/engine/tick"
import { verifyClaim, type LedgerRow, type VerifierRun } from "../../src/verify/pipeline"

// T297 (AC7) — a criterion the internal decider passed is unforgeable on every
// harness. The pass lives in run.json; verification honours it only when the
// run's ledger holds the matching `criterion-decided` line AND the worker
// cannot write the store where this verification runs (T214: on a harness
// without a write guard both files are the worker's to write). A pass that is
// not honoured is named in the verdict, and the criterion is checked again as
// if no pass existed. Who is executing is declared by the caller, never read
// from the run.

const PKG = join(import.meta.dir, "../..")
const head = `schema: goal/v1
id: t297
title: probe
intent:
  verbatim: v
outcome: o
non_goals: [x]
`
const HOST = `${head}verification:
  mode: host
criteria:
  - id: C1
    statement: passes on its own
    essential: true
    check: {kind: command, run: "exit 0"}
  - id: C2
    statement: would fail
    essential: true
    check: {kind: command, run: "exit 3"}
`
const JUDGED = `${head}verification:
  mode: MODE
criteria:
  - id: C1
    statement: passes on its own
    essential: true
    check: {kind: command, run: "exit 0"}
  - id: C2
    statement: judged by the verifier
    essential: true
    check: {kind: verifier, ask: "is it so?"}
`
const RAILS = `${head}verification:
  mode: host
criteria:
  - id: C3
    statement: only the owner can prove this
    essential: true
    check: {kind: human, ask: "Did the owner review the plan?"}
invariants:
  - id: I1
    statement: untouched
    check: {kind: command, run: "exit 7"}
`
const host = parseContract(HOST, { slug: "t297" }).contract!
const rails = parseContract(RAILS, { slug: "t297" }).contract!
const judged = (mode: string): { contract: Contract; text: string } => {
  const text = JUDGED.replace("MODE", mode)
  return { contract: parseContract(text, { slug: "t297" }).contract!, text }
}

const detail = "decided internally by system-one, decision D1, confidence 0.9"
const DECIDED = { status: "pass" as const, by: "decider" as const, at: 5, detail, rejections: 0 }
const start = (runId = "r1"): LedgerRow => ({ type: "start", runId })
const decided = (criterion: string, runId = "r1"): LedgerRow & { decisionId: string } => ({ type: "criterion-decided", criterion, outcome: "passed", runId, decisionId: "D1" })

function state(text: string, contract: Contract, runId = "r1"): RunState {
  return { ...initialRun(contract, { sessionID: "ses_worker", runId, lock: lockOf(text), now: 0 }), turn: 3 }
}

/** Records every command; `exit N` is honoured so a check can fail. */
function spy() {
  const ran: string[] = []
  const shell = async (command: string) => {
    ran.push(command)
    return { exit: Number(/^exit (\d+)$/.exec(command.trim())?.[1] ?? 0), stdout: "", stderr: "", ms: 1, timedOut: false, stopped: undefined }
  }
  return { ran, shell: shell as never }
}

type How = { guarded?: boolean; verifier?: VerifierRun }
async function verify(st: RunState, text: string, contract: Contract, ledger: LedgerRow[], { guarded = true, verifier }: How = {}) {
  const { ran, shell } = spy()
  const outcome = await verifyClaim(contract, st, { root: PKG, contractText: text, shell, guarded, ledger: () => ledger, ...(verifier ? { verifier } : {}) })
  return { ran, outcome }
}
const row = (outcome: Awaited<ReturnType<typeof verifyClaim>>, id: string) => outcome.results.find((r) => r.id === id)!
const NO_LINE = "a pass recorded as decided internally is not honoured: this run's ledger holds no criterion-decided line for it"
const NO_GUARD = "a pass recorded as decided internally is not honoured on this path: it has no write guard, so the record could be the worker's own"
const NOT_DECIDABLE = "a pass recorded as decided internally is not honoured: the flag path never decides this criterion (an invariant or a kind:human criterion), so the record was written by hand"

describe("a pass the decider gave is honoured only with the run's own ledger line, on a guarded path (T297 AC7)", () => {
  test("with the line, on a guarded path: the host does not re-check it and the outcome passes", async () => {
    const st = state(HOST, host)
    st.criteria.C2 = DECIDED
    const { ran, outcome } = await verify(st, HOST, host, [start(), decided("C2")])
    expect(ran).toEqual(["exit 0"]) // C1 only: C2's failing check is not run
    expect(row(outcome, "C2")).toEqual({ id: "C2", pass: true, by: "decider", detail })
    expect(outcome.passed).toBe(true)
    expect(outcome.lines).toEqual(["All required criteria passed."])
    // it stays honoured on the next verification of the same run
    expect((await verify(st, HOST, host, [start(), decided("C2")])).outcome.passed).toBe(true)
  })

  test("a hand-written pass with no ledger line is refused: the check runs again and the verdict names it", async () => {
    const st = state(HOST, host)
    st.criteria.C2 = DECIDED
    const { ran, outcome } = await verify(st, HOST, host, [start()])
    expect(ran).toEqual(["exit 0", "exit 3"])
    expect(row(outcome, "C2")).toMatchObject({ pass: false, by: "host", detail: expect.stringContaining("exit 3, expected 0") })
    expect(outcome.passed).toBe(false)
    expect(outcome.lines).toContain(`C2 DECIDER PASS NOT HONOURED would fail\n    ${NO_LINE}. Checked again by the host: run 1/1: exit 3, expected 0`)
    expect(outcome.lines.some((l) => l.startsWith("C2 FAILED [host] would fail"))).toBe(true)
  })

  test("a ledger line naming another run, or written before this run started, is not this run's proof", async () => {
    const st = state(HOST, host)
    st.criteria.C2 = DECIDED
    expect((await verify(st, HOST, host, [start(), decided("C2", "r0")])).outcome.passed).toBe(false)
    expect((await verify(st, HOST, host, [decided("C2"), start()])).outcome.passed).toBe(false) // before the start event: an earlier run's line
    expect((await verify(st, HOST, host, [{ type: "criterion-decided", criterion: "C2", outcome: "retired", runId: "r1" }, start()])).outcome.passed).toBe(false)
  })

  test("with the line but no write guard (a tick harness): refused, because the worker could have written both files", async () => {
    const st = state(HOST, host)
    st.criteria.C2 = DECIDED
    const { ran, outcome } = await verify(st, HOST, host, [start(), decided("C2")], { guarded: false })
    expect(ran).toEqual(["exit 0", "exit 3"])
    expect(outcome.passed).toBe(false)
    expect(outcome.lines).toContain(`C2 DECIDER PASS NOT HONOURED would fail\n    ${NO_GUARD}. Checked again by the host: run 1/1: exit 3, expected 0`)
  })

  test("a refused pass whose check passes on its own is still named: the pass becomes the host's, not the decider's", async () => {
    const st = state(HOST, host)
    st.criteria.C1 = DECIDED
    st.criteria.C2 = { ...DECIDED }
    const { outcome } = await verify(st, HOST, host, [start(), decided("C2")])
    expect(row(outcome, "C1")).toMatchObject({ pass: true, by: "host" })
    expect(outcome.passed).toBe(true)
    expect(outcome.lines).toEqual([`C1 DECIDER PASS NOT HONOURED passes on its own\n    ${NO_LINE}. Checked again by the host: passed.`])
  })

  test("never for a human criterion or an invariant: the flag path decides neither, so such a record was written by hand", async () => {
    const st = state(RAILS, rails)
    st.criteria.C3 = DECIDED
    st.criteria.I1 = DECIDED
    const { ran, outcome } = await verify(st, RAILS, rails, [start(), decided("C3"), decided("I1")])
    expect(ran).toEqual(["exit 7"]) // the invariant was re-checked; a human criterion has no check to run
    expect(row(outcome, "I1")).toMatchObject({ pass: false, by: "host" })
    expect(row(outcome, "C3")).toMatchObject({ pass: false, by: "human", detail: "awaiting owner sign-off" })
    expect(outcome.needsHuman).toEqual(["C3"])
    expect(outcome.lines).toContain(`I1 DECIDER PASS NOT HONOURED untouched\n    ${NOT_DECIDABLE}. Checked again by the host: run 1/1: exit 7, expected 0`)
    expect(outcome.lines).toContain(`C3 DECIDER PASS NOT HONOURED only the owner can prove this\n    ${NOT_DECIDABLE}. Checked again by the human: awaiting owner sign-off`)
    expect(outcome.passed).toBe(false)
  })
})

describe("a decided verifier criterion is not re-judged, in host+verifier and in strict mode", () => {
  const asked: string[][] = []
  const verifier: VerifierRun = async (input) => {
    asked.push(input.criteria.map((c) => c.id))
    return { verdicts: input.criteria.map((c) => ({ id: c.id, verdict: "not_proven" as const, reason: "no proof", evidence: [] })), by: "verifier" }
  }

  test("host+verifier: a decided C2 is passed by the decider and the verifier is never asked about it", async () => {
    const { contract, text } = judged("host+verifier")
    const st = state(text, contract)
    st.criteria.C2 = DECIDED
    const { outcome } = await verify(st, text, contract, [start(), decided("C2")], { verifier })
    expect(row(outcome, "C2")).toEqual({ id: "C2", pass: true, by: "decider", detail })
    expect(outcome.passed).toBe(true)
    expect(asked).toEqual([]) // nothing left to judge
    // without the line the verifier is asked, and fails it closed
    const forged = await verify(st, text, contract, [start()], { verifier })
    expect(asked).toEqual([["C2"]])
    expect(row(forged.outcome, "C2")).toMatchObject({ pass: false })
    expect(forged.outcome.passed).toBe(false)
    expect(forged.outcome.lines).toContain(`C2 DECIDER PASS NOT HONOURED judged by the verifier\n    ${NO_LINE}. Checked again by the verifier: no proof`)
  })

  test("strict mode: a decided host pass is not sent to the verifier for a second opinion", async () => {
    const { contract, text } = judged("strict")
    const st = state(text, contract)
    st.criteria.C1 = DECIDED
    asked.length = 0
    const { outcome } = await verify(st, text, contract, [start(), decided("C1")], { verifier })
    expect(row(outcome, "C1")).toEqual({ id: "C1", pass: true, by: "decider", detail })
    // strict mode sends every passing host check to the verifier; the decided one is not sent, the judged one still is
    expect(asked).toEqual([["C2"]])
    expect(row(outcome, "C2")).toMatchObject({ pass: false, by: "verifier" })
    expect(outcome.passed).toBe(false)
  })
})

// ── the tick: a hand-written pass through the real verification, on a path with no guard

const SLUG = "demo"
const TICK_GOAL = `schema: goal/v1\nid: ${SLUG}\ntitle: demo goal\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: proof.txt exists\n    check: {kind: file, path: proof.txt}\n  - id: C2\n    statement: done.txt exists\n    check: {kind: file, path: done.txt}\nplan:\n  - {id: S1, title: first, proves: [C1, C2]}\n`
const tickContract = parseContract(TICK_GOAL, { slug: SLUG }).contract!
const tickLock = lockOf(TICK_GOAL)
const stop = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_x" })
const harness: HarnessAdapter = adapterFor("claude")

const dirs: string[] = []
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

/** A real project with the goal; neither proof.txt nor done.txt exists, so both checks fail. */
function project(): string {
  const root = mkdtempSync(join(tmpdir(), "ocg-decider-forgery-"))
  dirs.push(root)
  mkdirSync(join(root, ".opencode", "goals", SLUG), { recursive: true })
  return root
}

/** A run with a claim, as a tick harness's worker leaves it after `ocg claim`, with both criteria passed "by the decider" by hand. */
function forgedClaim(): RunState {
  const state: RunState = { ...initialRun(tickContract, { sessionID: "ses_x", runId: "r1", lock: tickLock, now: 1 }), turn: 3, status: "running" }
  state.claim = { at: 2, turn: 3, summary: "wrote everything", evidence: { C1: "exists", C2: "exists" } }
  state.criteria = { C1: { ...DECIDED }, C2: { ...DECIDED } }
  return state
}

function storeOf(state: RunState) {
  const runs = new Map<string, RunState>([[state.slug, state]])
  const events: Array<Record<string, unknown> & { type: string }> = [{ t: 1, type: "start", runId: "r1" }]
  const store: TickStore = {
    slugs: () => [...runs.keys()],
    readRun: (slug) => runs.get(slug),
    writeRun: (s) => void runs.set(s.slug, { ...s }),
    readContract: (slug) => (runs.has(slug) ? { contract: tickContract, text: TICK_GOAL } : undefined),
    ledger: (_slug, event) => void events.push(event),
    evidence: () => "evidence.json",
  }
  return { store, runs, events }
}

/** One Stop, as a Claude Stop's dispatcher runs the tick; the bin's own wiring: the real verification, the run's ledger, no guard. */
const arrive = (root: string, h: ReturnType<typeof storeOf>) =>
  tick({
    root,
    store: h.store,
    harness,
    fingerprint: () => "fp",
    now: 10,
    env: { CLEO_HOOK_PROVIDER: "claude-code" },
    payload: stop,
    verify: (live, goal, text) => verifyClaim(goal, live, { root, contractText: text, ledger: () => h.events as never, guarded: false }),
  })

describe("the tick refuses a hand-written decider pass (T297 AC7)", () => {
  test("with no ledger line: both criteria are checked again, the forged passes fail, and the verdict names each refusal", async () => {
    const h = storeOf(forgedClaim())
    const result = await arrive(project(), h)
    const after = h.runs.get(SLUG)!
    expect(after.status).toBe("running") // the goal stays live; it did not complete
    expect(after.claim).toBeUndefined()
    expect(after.criteria.C1).toMatchObject({ status: "fail", by: "host", detail: "proof.txt does not exist" })
    expect(after.criteria.C2).toMatchObject({ status: "fail", by: "host", detail: "done.txt does not exist" })
    expect(after.verdict?.passed).toBe(false)
    expect(after.verdict?.lines).toContain(`C1 DECIDER PASS NOT HONOURED proof.txt exists\n    ${NO_LINE}. Checked again by the host: proof.txt does not exist`)
    expect(after.verdict?.lines).toContain(`C2 DECIDER PASS NOT HONOURED done.txt exists\n    ${NO_LINE}. Checked again by the host: done.txt does not exist`)
    expect(result.log.join(" ")).toContain("did not pass verification")
  })

  test("a ledger line the same hand wrote buys nothing either: the tick's path has no guard", async () => {
    const h = storeOf(forgedClaim())
    h.events.push({ t: 2, type: "criterion-decided", criterion: "C1", outcome: "passed", runId: "r1", decisionId: "D-forged" })
    await arrive(project(), h)
    const after = h.runs.get(SLUG)!
    expect(after.status).toBe("running")
    expect(after.criteria.C1).toMatchObject({ status: "fail", by: "host" })
    // C1 now has its line, so its refusal is the guard's; C2 has none, so its refusal is the missing line
    expect(after.verdict?.lines).toContain(`C1 DECIDER PASS NOT HONOURED proof.txt exists\n    ${NO_GUARD}. Checked again by the host: proof.txt does not exist`)
    expect(after.verdict?.lines).toContain(`C2 DECIDER PASS NOT HONOURED done.txt exists\n    ${NO_LINE}. Checked again by the host: done.txt does not exist`)
  })
})
