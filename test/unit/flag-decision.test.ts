import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BUNDLED_PROVIDER, withDecide } from "../../src/contract/provider"
import { parseContract, type ParseResult } from "../../src/contract/parse"
import { DECIDE_THRESHOLD_DEFAULT, decideThreshold, type Autonomy } from "../../src/contract/types"
import { councilDecider, deciderChain, systemOneDecider, validateVerdict, type Decider, type DeciderOutcome, type DeciderRequest } from "../../src/engine/decider"
import { goalLineage, listHostSessions, spawnedSessions } from "../../src/engine/authority"
import type { CleoRun } from "../../src/engine/cleo-bridge"
import {
  FLAG_QUESTIONS,
  RECEIPT_BYTES,
  criterionDecidedEvent,
  decidableFlag,
  decidedDetail,
  decidedPassRow,
  decideFlag,
  deciderFinding,
  flagFallbackEvent,
  flagStateText,
  gateFlagDecision,
  readHostReceipts,
  receiptExcerpt,
  retireDecidedEvent,
  retireReason,
  verdictLinesFor,
  type FlagDecision,
} from "../../src/engine/flag-decision"
import type { LedgerInput } from "../../src/engine/store"
import { initialRun, type RunState } from "../../src/engine/state"

// T297 — the flag path's internal decision (AC1-AC4, AC6, AC7's pure half). A
// flag whose cause lies outside the criterion's statement is routine: the
// engine asks its internal decider three yes/no questions in order and maps
// the answers to one outcome. Everything here is pure or reads a temp folder.

const GOAL = `schema: goal/v1
id: flagged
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
autonomy: {decide: [flag, retire], decide_threshold: 0.8}
verification: {mode: host}
`
const contract = parseContract(GOAL, { slug: "flagged" }).contract!

const dirs: string[] = []
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

function state(over: Partial<RunState> = {}): RunState {
  const base = initialRun(contract, { sessionID: "ses_worker", runId: "run-1", lock: "a".repeat(64), now: 0 })
  return { ...base, turn: 4, status: "running", ...over }
}

describe("AC6: which flags the engine may decide itself", () => {
  test("a contradictory or impossible flag naming a criterion, under autonomy.decide: flag, is decidable", () => {
    expect(decidableFlag(contract, { kind: "contradictory", criterion: "c1", reason: "the pin moved to 0.13.2" })).toEqual({
      ok: true,
      criterion: contract.criteria[0],
      kind: "contradictory",
      reason: "the pin moved to 0.13.2",
    })
    expect(decidableFlag(contract, { kind: "impossible", criterion: "C2", reason: "x" })).toMatchObject({ ok: true, kind: "impossible" })
  })

  test("safety is never decided internally: an unsafe flag goes to the owner", () => {
    expect(decidableFlag(contract, { kind: "unsafe", criterion: "C1", reason: "erases prod" })).toEqual({ ok: false, why: "an unsafe flag is never decided internally" })
    expect(decidableFlag(contract, { kind: "contradictory", criterion: "C1", reason: "x" })).not.toEqual(decidableFlag(contract, { kind: "unsafe", criterion: "C1", reason: "x" }))
  })

  test("a contract without flag in autonomy.decide decides nothing, exactly today's behaviour", () => {
    const quiet = parseContract(GOAL.replace("decide: [flag, retire]", "decide: [retire]"), { slug: "flagged" }).contract!
    expect(decidableFlag(quiet, { kind: "impossible", criterion: "C1", reason: "x" })).toEqual({ ok: false, why: "the contract does not decide flags inside the system" })
    expect(decidableFlag(undefined, { kind: "impossible", criterion: "C1", reason: "x" })).toMatchObject({ ok: false })
    const absent = parseContract(GOAL.replace("autonomy: {decide: [flag, retire], decide_threshold: 0.8}", "autonomy: {}"), { slug: "flagged" }).contract!
    expect(decidableFlag(absent, { kind: "impossible", criterion: "C1", reason: "x" })).toMatchObject({ ok: false })
  })

  test("an unnamed criterion, an invariant and a kind:human criterion are the owner's", () => {
    expect(decidableFlag(contract, { kind: "impossible", reason: "no id" })).toEqual({ ok: false, why: "the flag names no criterion" })
    expect(decidableFlag(contract, { kind: "impossible", criterion: "I1", reason: "invariant" })).toEqual({ ok: false, why: "I1 is not a criterion the run may decide" })
    expect(decidableFlag(contract, { kind: "impossible", criterion: "C9", reason: "unknown" })).toEqual({ ok: false, why: "C9 is not a criterion the run may decide" })
    expect(decidableFlag(contract, { kind: "impossible", criterion: "C3", reason: "sign-off" })).toEqual({ ok: false, why: "a kind:human criterion is the owner's to decide" })
  })

  test("the worker's reason is bounded like the flag it becomes", () => {
    expect(decidableFlag(contract, { kind: "impossible", criterion: "C1", reason: "x".repeat(5000) })).toMatchObject({ ok: true, reason: "x".repeat(800) })
    expect(decidableFlag(contract, { kind: "impossible", criterion: "C1" })).toMatchObject({ ok: true, reason: "" })
  })
})

describe("AC6: autonomy.decide_threshold", () => {
  const repo = join(import.meta.dir, "../..")
  const valid = GOAL.replace("autonomy: {decide: [flag, retire], decide_threshold: 0.8}", "autonomy: {decide: [flag]}")
  const parsed = (line: string) => parseContract(`${valid}\n${line}\n`, { decisions: [] })
  const errors = (line: string) => parsed(line).issues.filter((i) => i.level === "error").map((i) => `${i.path}: ${i.message}`)

  test("absent is the default 0.75 and writes no key; a value in [0.5, 1) is kept", () => {
    expect(DECIDE_THRESHOLD_DEFAULT).toBe(0.75)
    const quiet = parseContract(valid, { slug: "flagged" }).contract!
    expect("decide_threshold" in quiet.autonomy).toBe(false)
    expect(decideThreshold(quiet.autonomy)).toBe(0.75)
    expect(contract.autonomy.decide_threshold).toBe(0.8)
    expect(decideThreshold(contract.autonomy)).toBe(0.8)
    for (const value of ["0.5", "0.75", "0.99"]) expect(parsed(`autonomy: {decide_threshold: ${value}}`).contract!.autonomy.decide_threshold).toBe(Number(value))
  })

  test("outside the range it is a parse error naming the field, and no contract comes back", () => {
    for (const [value, shown] of [["0.49", "0.49"], ["1", "1"], ["1.5", "1.5"], ["-1", "-1"], ["0.3", "0.3"], ["high", "high"], ["true", "true"], ["", ""]] as const) {
      const found = errors(`autonomy: {decide_threshold: ${value}}`)
      expect(found, `decide_threshold: ${value}`).toEqual([`autonomy.decide_threshold: decide_threshold must be a number from 0.5 (inclusive) to below 1 (got ${shown || "null"})`])
      expect(parsed(`autonomy: {decide_threshold: ${value}}`).contract).toBeUndefined()
    }
    expect(errors("autonomy: {decide_threshold: [0.8]}")).toEqual(["autonomy.decide_threshold: decide_threshold must be a number from 0.5 (inclusive) to below 1 (got 0.8)"])
    expect(errors("autonomy: {decide_threshold: {min: 0.8}}")[0]).toContain("autonomy.decide_threshold")
  })

  test("the threshold is covered by the lock", () => {
    expect(parsed("autonomy: {decide_threshold: 0.9}").lock).not.toBe(parsed("").lock)
    expect(parsed("autonomy: {decide_threshold: 0.9}").lock).not.toBe(parsed("autonomy: {decide_threshold: 0.8}").lock)
  })

  test("a core that drops the field keeps it, and its error, from the bundled copy", () => {
    const dropped = BUNDLED_PROVIDER.impl.parseContract(valid, { slug: "flagged" })
    expect(dropped.contract!.autonomy.decide_threshold).toBeUndefined() // `valid` sets none
    const kept = withDecide({ ...dropped, contract: { ...dropped.contract!, autonomy: { ...dropped.contract!.autonomy, decide: undefined, decide_threshold: undefined } } }, `${valid}\nautonomy: {decide: [flag], decide_threshold: 0.6}\n`, { decisions: [] })
    expect(kept.contract!.autonomy).toMatchObject({ decide: ["flag"], decide_threshold: 0.6 })
    const refused = withDecide(dropped, `${valid}\nautonomy: {decide: [flag], decide_threshold: 0.2}\n`, { decisions: [] })
    expect(refused.contract).toBeUndefined()
    expect(refused.issues.map((i) => i.path)).toContain("autonomy.decide_threshold")
    // a core that already carries both fields is left alone
    const whole: ParseResult = { ...dropped, contract: { ...dropped.contract!, autonomy: { ...dropped.contract!.autonomy, decide: ["flag"], decide_threshold: 0.9 } } }
    expect(withDecide(whole, `${valid}\nautonomy: {decide_threshold: 0.2}\n`, { decisions: [] })).toBe(whole)
  })
})

describe("AC6: the state text is the host's record, with the worker's word labelled as its claim", () => {
  const verdict = {
    at: 5,
    turn: 3,
    passed: false,
    lines: ["INTEGRITY: none", "C1 FAILED [host] RELEASE.md cites the shipped version", "    run 1/1: output lacks \"0.13.1\"", "C2 FAILED [verifier] the release notes read as a full page", "    not proven"],
  }

  test("it names the outcome, the criterion and its check, the host's record and its own verdict lines for that criterion", () => {
    const st = state({ verdict, criteria: { ...state().criteria, C1: { status: "fail", by: "host", at: 1_700_000_000_000, detail: "run 1/1: output lacks \"0.13.1\"", rejections: 2 } } })
    const text = flagStateText({ contract, state: st, criterion: contract.criteria[0]!, kind: "contradictory", reason: "the pin moved to 0.13.2" })
    expect(text).toContain('Goal "Release proof" (flagged), run run-1, turn 4.')
    expect(text).toContain("Outcome the owner wants: the release notes cite the shipped version and the tag exists")
    expect(text).toContain("Criterion C1 (essential): RELEASE.md cites the shipped version")
    // the check exactly as the contract holds it (the parser fills a command check's default expectation)
    expect(text).toContain(`Check: ${JSON.stringify(contract.criteria[0]!.check)}`)
    expect(text).toContain('Check: {"kind":"command","run":"grep -q \'0.13.1\' RELEASE.md"')
    expect(text).toContain("Host's record for C1: fail by host at " + new Date(1_700_000_000_000).toISOString() + "; run 1/1: output lacks \"0.13.1\"; rejected 2 time(s).")
    expect(text).toContain("Host's last verdict lines for C1 (turn 3):\n  C1 FAILED [host] RELEASE.md cites the shipped version\n      run 1/1: output lacks \"0.13.1\"")
    expect(text).not.toContain("C2 FAILED")
    expect(text).not.toContain("INTEGRITY")
    // the worker's word is last, and labelled
    expect(text.endsWith("Worker's claim (NOT verified; the worker raised this flag): C1 is contradictory. Reason: the pin moved to 0.13.2")).toBe(true)
  })

  test("with no verdict and no receipts it says so, never inventing evidence", () => {
    const text = flagStateText({ contract, state: state(), criterion: contract.criteria[1]!, kind: "impossible", reason: "no notes" })
    expect(text).toContain("Host's record for C2: unknown; rejected 0 time(s).")
    expect(text).toContain("Host's last verdict lines for C2:\n  (none recorded)")
    expect(text).toContain("  (none recorded)\nWorker's claim")
    expect(text).toContain("Criterion C2 (optional): ")
  })

  test("only the lines of the named criterion, with what is indented under them, are its verdict lines", () => {
    expect(verdictLinesFor(verdict.lines, "C1")).toEqual(["C1 FAILED [host] RELEASE.md cites the shipped version", "    run 1/1: output lacks \"0.13.1\""])
    expect(verdictLinesFor(verdict.lines, "C2")).toEqual(["C2 FAILED [verifier] the release notes read as a full page", "    not proven"])
    expect(verdictLinesFor(verdict.lines, "C10")).toEqual([]) // C1's lines are not C10's
    expect(verdictLinesFor(verdict.lines, "C3")).toEqual([])
  })
})

describe("AC6: the host's receipts, bounded", () => {
  const receipt = (name: string, data: unknown) => JSON.stringify(data, null, 2)

  test("a verify receipt is reduced to what it says about this criterion: the worker's claim never rides along", () => {
    const data = {
      source: "claim",
      claim: { summary: "WORKER SAID everything passes", evidence: { C1: "WORKER EVIDENCE" } },
      outcome: {
        passed: false,
        integrity: [],
        lines: ["C1 FAILED [host] x", "    output lacks 0.13.1", "C2 FAILED [verifier] y"],
        results: [
          { id: "C1", pass: false, by: "host", detail: "output lacks 0.13.1", raw: { big: true } },
          { id: "C2", pass: false, by: "verifier", detail: "OTHER CRITERION" },
        ],
      },
    }
    const excerpt = receiptExcerpt("verify-turn-3-1700000000000.json", receipt("verify", data), "C1")
    const shown = JSON.parse(excerpt)
    expect(shown).toEqual({ source: "claim", passed: false, integrity: [], criterion: { id: "C1", pass: false, by: "host", detail: "output lacks 0.13.1", raw: { big: true } }, lines: ["C1 FAILED [host] x", "    output lacks 0.13.1"] })
    expect(excerpt).not.toContain("WORKER")
    expect(excerpt).not.toContain("OTHER CRITERION")
    // the tick's receipt carries the outcome itself
    expect(JSON.parse(receiptExcerpt("verify-tick-3.json", JSON.stringify({ passed: true, results: [{ id: "C1", pass: true }] }), "C1"))).toMatchObject({ passed: true, criterion: { id: "C1", pass: true } })
  })

  test("the provenance and rehearsal receipts are reduced to their facts", () => {
    const provenance = JSON.parse(receiptExcerpt("engine-provenance.json", receipt("p", { serverPID: 1, location: "/host/path", openCodeVersion: "2.0.22", packageVersion: "0.14.0", source: { type: "git" }, observedAt: 9, status: "loaded", artifacts: {} }), "C1"))
    expect(provenance).toEqual({ openCodeVersion: "2.0.22", packageVersion: "0.14.0", source: { type: "git" }, observedAt: 9, status: "loaded" })
    expect(provenance).not.toHaveProperty("location")
    const rehearsal = JSON.parse(receiptExcerpt("rehearsal.json", receipt("r", { at: 3, results: [{ id: "C1", pass: false, detail: "red" }, { id: "C2", pass: true }] }), "C1"))
    expect(rehearsal).toEqual({ at: 3, criterion: [{ id: "C1", pass: false, detail: "red" }] })
  })

  test("a receipt is never shown above 8 KB, by bytes, and a non-JSON one is shown as its first bytes", () => {
    const long = receiptExcerpt("verify-turn-1-1.json", receipt("v", { outcome: { lines: ["C1 FAILED [host] " + "é".repeat(9000)] } }), "C1")
    expect(new TextEncoder().encode(long).length).toBeLessThanOrEqual(RECEIPT_BYTES + 32)
    expect(long).toContain("[cut at 8192 bytes]")
    expect(receiptExcerpt("verify-turn-1-1.json", "x".repeat(10000), "C1")).toHaveLength(RECEIPT_BYTES + "… [cut at 8192 bytes]".length)
    expect(receiptExcerpt("rehearsal.json", '{"torn": ', "C1")).toBe('{"torn": ')
  })

  test("only host receipts are read, the newest eight, oldest first; an absent or empty folder is none", () => {
    const dir = mkdtempSync(join(tmpdir(), "flag-receipts-"))
    dirs.push(dir)
    expect(readHostReceipts(join(dir, "missing"), "C1")).toEqual([])
    // older than every verify receipt; four of them are never read at all
    const others = ["engine-provenance.json", "rehearsal.json", "verifier-transcript-turn-2-1.json", "contract.json", "contract-abc.yaml", "amendment-1-x.json", "summary-turn-3-1.json"]
    for (const [i, name] of others.entries()) {
      const file = join(dir, name)
      writeFileSync(file, name === "engine-provenance.json" ? '{"openCodeVersion":"2.0.22"}' : '{"results":[]}')
      utimesSync(file, new Date(1_000 * (i + 1)), new Date(1_000 * (i + 1)))
    }
    for (let i = 1; i <= 9; i++) {
      const file = join(dir, `verify-turn-${i}-${i}.json`)
      writeFileSync(file, `{"outcome":{"results":[{"id":"C1","pass":false,"detail":"turn ${i}"}]}}`)
      utimesSync(file, new Date(10_000 + 1_000 * i), new Date(10_000 + 1_000 * i))
    }
    const read = readHostReceipts(dir, "C1")
    // eleven receipts exist; the newest eight are verify 2..9, read oldest first
    expect(read.map((r) => r.name)).toEqual(["verify-turn-2-2.json", "verify-turn-3-3.json", "verify-turn-4-4.json", "verify-turn-5-5.json", "verify-turn-6-6.json", "verify-turn-7-7.json", "verify-turn-8-8.json", "verify-turn-9-9.json"])
    expect(JSON.parse(read[0]!.excerpt)).toMatchObject({ criterion: { id: "C1", detail: "turn 2" } })
    expect(read.some((r) => /^(contract|verifier-transcript|amendment|summary)/.test(r.name))).toBe(false)
    mkdirSync(join(dir, "empty"), { recursive: true })
    expect(readHostReceipts(join(dir, "empty"), "C1")).toEqual([])
  })
})

type Script = Array<[keyof typeof FLAG_QUESTIONS, DeciderOutcome]>

/** A decider with scripted answers; it records each question it was asked. */
function scripted(answers: Script): Decider & { asked: string[] } {
  const asked: string[] = []
  return {
    asked,
    async decide(request) {
      asked.push(request.question)
      const next = answers.shift()
      if (!next) throw new Error(`asked a fourth question: ${request.question}`)
      expect(request.question).toBe(FLAG_QUESTIONS[next[0]])
      return next[1]
    },
  }
}

const yes = (confidence = 0.9, decisionId = "D701"): DeciderOutcome => ({ decided: true, decider: "system-one", answer: true, confidence, decisionId, rationale: `System One (jev/default) answered yes with confidence ${confidence} (threshold 0.75). Raised by ses_worker. State: everything` })
const no = (confidence = 0.9, decisionId = "D702"): DeciderOutcome => ({ decided: true, decider: "system-one", answer: false, confidence, decisionId, rationale: `System One (jev/default) answered no with confidence ${confidence} (threshold 0.75). Raised by ses_worker. State: everything` })
const low: DeciderOutcome = { decided: false, decider: "system-one", reason: "below-threshold", detail: "System One answered yes with confidence 0.4, below the threshold 0.75" }
const gone: DeciderOutcome = { decided: false, decider: "system-one", reason: "unavailable", detail: "the System One provider is unreachable" }

const request = (question: string): DeciderRequest => ({ question, state: "STATE", threshold: 0.75, author: "ses_worker", exclude: ["ses_worker", "ses_worker:sub-1"], goal: { slug: "flagged", runId: "run-1" } })

describe("AC2: the questions are asked in order and the decision stops at the first no or undecided answer", () => {
  test("the three questions are exactly the specified ones", () => {
    expect(FLAG_QUESTIONS).toEqual({
      routine: "Is this flag routine: the criterion's statement still describes what the owner wants, and only its check, or something the check depends on, is wrong or has moved?",
      holds: "Going only by the host's own recorded evidence, does the criterion's statement hold for this run?",
      moot: "Is this run moot for this criterion: it cannot be met, and the outcome is superseded or no longer wanted?",
    })
  })

  test("routine yes, holds yes: passed. The moot question is never asked", async () => {
    const decider = scripted([["routine", yes()], ["holds", yes(0.95, "D702")]])
    const decision = await decideFlag(decider, "C1", request)
    expect(decider.asked).toEqual([FLAG_QUESTIONS.routine, FLAG_QUESTIONS.holds])
    expect(decision).toEqual({ kind: "passed", criterion: "C1", decider: "system-one", decisionId: "D702", confidence: 0.95, rationale: expect.stringContaining("answered yes"), answers: { routine: "yes", holds: "yes", moot: "not asked" } })
  })

  test("routine no: a core-direction flag falls back at once, with the decider's own reason", async () => {
    const decider = scripted([["routine", no(0.95, "D703")]])
    const decision = await decideFlag(decider, "C1", request)
    expect(decider.asked).toEqual([FLAG_QUESTIONS.routine])
    expect(decision).toEqual({ kind: "fallback", criterion: "C1", stage: "routine", answers: { routine: "no", holds: "not asked", moot: "not asked" }, decider: "system-one", answer: "no", reason: "answered-no", detail: expect.stringContaining("answered no"), decisionId: "D703" })
  })

  test("routine undecided (below the threshold, or unavailable): fallback at once, asking nothing further", async () => {
    for (const outcome of [low, gone]) {
      const decider = scripted([["routine", outcome]])
      const decision = await decideFlag(decider, "C1", request)
      expect(decider.asked).toEqual([FLAG_QUESTIONS.routine])
      expect(decision).toMatchObject({ kind: "fallback", stage: "routine", answer: "undecided", reason: outcome.reason, detail: outcome.detail, answers: { routine: "undecided", holds: "not asked", moot: "not asked" } })
      expect(decision).not.toHaveProperty("decisionId")
    }
  })

  test("routine yes, holds undecided (below the threshold, or unavailable): fallback at the holds question, asking nothing further", async () => {
    for (const outcome of [low, gone]) {
      const decider = scripted([["routine", yes()], ["holds", outcome]])
      const decision = await decideFlag(decider, "C1", request)
      expect(decider.asked).toEqual([FLAG_QUESTIONS.routine, FLAG_QUESTIONS.holds])
      expect(decision).toMatchObject({ kind: "fallback", stage: "holds", answer: "undecided", reason: outcome.reason, detail: outcome.detail, answers: { routine: "yes", holds: "undecided", moot: "not asked" } })
      expect(decision).not.toHaveProperty("decisionId")
    }
  })

  test("routine yes, holds no, moot yes: the run is retired", async () => {
    const decider = scripted([["routine", yes()], ["holds", no()], ["moot", yes(0.85, "D704")]])
    const decision = await decideFlag(decider, "C1", request)
    expect(decider.asked).toEqual([FLAG_QUESTIONS.routine, FLAG_QUESTIONS.holds, FLAG_QUESTIONS.moot])
    expect(decision).toEqual({ kind: "retired", criterion: "C1", decider: "system-one", decisionId: "D704", confidence: 0.85, rationale: expect.stringContaining("answered yes"), answers: { routine: "yes", holds: "no", moot: "yes" } })
  })

  test("routine yes, holds no, moot no or undecided: fallback at the moot question", async () => {
    for (const [outcome, answer, reason] of [[no(0.9, "D705"), "no", "answered-no"], [low, "undecided", "below-threshold"]] as const) {
      const decider = scripted([["routine", yes()], ["holds", no()], ["moot", outcome]])
      const decision = await decideFlag(decider, "C1", request)
      expect(decision).toMatchObject({ kind: "fallback", stage: "moot", answer, reason, answers: { routine: "yes", holds: "no", moot: answer } })
    }
  })

  test("a decider that throws decides nothing: the error is the caller's, never a pass", async () => {
    const broken: Decider = { decide: async () => { throw new Error("no provider") } }
    await expect(decideFlag(broken, "C1", request)).rejects.toThrow("no provider")
  })

  test("the chain journals every attempt: System One below the threshold, then the council decides or does not", async () => {
    const events: LedgerInput[] = []
    const councilYes = (decisionId: string): DeciderOutcome => ({ decided: true, decider: "council", answer: true, confidence: 0.85, decisionId, rationale: `A 3-member council (not ses_worker) answered yes with support 0.85 (threshold 0.75). Votes: a: yes (0.9) read the tag history [git tag] | b: yes` })
    const councilLow: DeciderOutcome = { decided: false, decider: "council", reason: "contested", detail: "yes and no are within 0.1 (0.50 vs 0.47)" }
    /** The T298 chain exactly as the engine builds it, with each adapter's answers scripted. */
    const chain = (systemOne: DeciderOutcome[], council: DeciderOutcome[]) => {
      const queue = [systemOne, council].map((list) => [...list])
      const adapters = queue.map((answers) => ({ decide: async (): Promise<DeciderOutcome> => { const next = answers.shift(); if (!next) throw new Error("one attempt per question"); return next } }))
      return deciderChain(adapters, (event) => events.push(event))
    }
    // both decline the first question: one fallback, two journalled attempts
    const first = await decideFlag(chain([low], [councilLow]), "C1", request)
    expect(first).toMatchObject({ kind: "fallback", stage: "routine", decider: "council", answer: "undecided", reason: "contested" })
    expect(events).toMatchObject([
      { type: "internal-decision", decider: "system-one", decided: false, reason: "below-threshold", detail: low.detail, question: FLAG_QUESTIONS.routine },
      { type: "internal-decision", decider: "council", decided: false, reason: "contested", question: FLAG_QUESTIONS.routine },
    ])
    // System One below the threshold every time: the council decides both questions it is asked
    events.length = 0
    const second = await decideFlag(chain([low, low], [councilYes("D710"), councilYes("D711")]), "C1", request)
    expect(second).toMatchObject({ kind: "passed", decider: "council", decisionId: "D711", answers: { routine: "yes", holds: "yes", moot: "not asked" } })
    expect(events.map((e) => [e.decider, e.decided, e.reason ?? e.decisionId, e.question === FLAG_QUESTIONS.routine ? "routine" : "holds"])).toEqual([
      ["system-one", false, "below-threshold", "routine"],
      ["council", true, "D710", "routine"],
      ["system-one", false, "below-threshold", "holds"],
      ["council", true, "D711", "holds"],
    ])
  })
})

describe("AC3/AC4/AC5: the outcome's detail, reason and ledger events", () => {
  const facts = { runId: "run-1", lock: "a".repeat(64), turn: 4, kind: "contradictory", reason: "the pin moved to 0.13.2" }
  const passed: FlagDecision = { kind: "passed", criterion: "C1", decider: "system-one", decisionId: "D701", confidence: 0.9, rationale: "System One (jev/default) answered yes with confidence 0.9 (threshold 0.75). Raised by ses_worker. State: everything", answers: { routine: "yes", holds: "yes", moot: "not asked" } }
  const retired: FlagDecision = { kind: "retired", criterion: "C1", decider: "council", decisionId: "D703", confidence: 0.85, rationale: "A 3-member council (not ses_worker) answered yes with support 0.85 (threshold 0.75). Votes: a: yes", answers: { routine: "yes", holds: "no", moot: "yes" } }
  const fallback: FlagDecision = { kind: "fallback", criterion: "C1", stage: "routine", answers: { routine: "no", holds: "not asked", moot: "not asked" }, decider: "system-one", answer: "no", reason: "answered-no", detail: "System One (jev/default) answered no with confidence 0.95 (threshold 0.75). Raised by ses_worker. State: everything", decisionId: "D702" }

  test("a decided pass reads as decided internally, naming the decider, the decision and the confidence", () => {
    expect(decidedDetail(passed)).toBe("decided internally by system-one, decision D701, confidence 0.9")
  })

  test("the retire reason names the decision and the decider's finding, without the author or the restated state, bounded", () => {
    expect(deciderFinding(passed.rationale)).toBe("System One (jev/default) answered yes with confidence 0.9 (threshold 0.75).")
    expect(deciderFinding(retired.rationale)).toBe("A 3-member council (not ses_worker) answered yes with support 0.85 (threshold 0.75).")
    expect(deciderFinding("x".repeat(1000))).toHaveLength(300)
    expect(deciderFinding("a\n  b")).toBe("a b")
    expect(retireReason(retired)).toBe("retired by the internal decider (council, confidence 0.85, decision D703): A 3-member council (not ses_worker) answered yes with support 0.85 (threshold 0.75).")
    // exactly one period closes it, whatever the finding ended with
    expect(retireReason({ decider: "system-one", decisionId: "D1", confidence: 0.8, rationale: "the tag moved on" })).toBe("retired by the internal decider (system-one, confidence 0.8, decision D1): the tag moved on.")
    expect(retireReason({ decider: "system-one", decisionId: "D1", confidence: 0.8, rationale: "the tag moved on..  " })).toBe("retired by the internal decider (system-one, confidence 0.8, decision D1): the tag moved on.")
  })

  test("criterion-decided names the criterion, the decider, the decision, the confidence and the three answers", () => {
    const event = criterionDecidedEvent(passed as Extract<FlagDecision, { kind: "passed" }>, facts, 0.8)
    expect(event).toEqual({
      type: "criterion-decided",
      runId: "run-1",
      lock: "a".repeat(64),
      criterion: "C1",
      outcome: "passed",
      turn: 4,
      kind: "contradictory",
      flag: "the pin moved to 0.13.2",
      decider: "system-one",
      decisionId: "D701",
      confidence: 0.9,
      threshold: 0.8,
      rationale: expect.stringContaining("State: everything"),
      answers: { routine: "yes", holds: "yes", moot: "not asked" },
    })
  })

  test("retire-decided carries the reason the run ends with", () => {
    const event = retireDecidedEvent(retired as Extract<FlagDecision, { kind: "retired" }>, facts, 0.8)
    expect(event).toMatchObject({ type: "retire-decided", runId: "run-1", criterion: "C1", decider: "council", decisionId: "D703", confidence: 0.85, answers: { routine: "yes", holds: "no", moot: "yes" }, flag: "the pin moved to 0.13.2" })
    expect(event).not.toHaveProperty("outcome")
    expect(event!.reason).toBe(retireReason(retired))
  })

  test("flag-fallback carries the decider's reason and detail, with the stage it stopped at", () => {
    expect(flagFallbackEvent(fallback as Extract<FlagDecision, { kind: "fallback" }>, facts)).toEqual({
      type: "flag-fallback",
      runId: "run-1",
      lock: "a".repeat(64),
      criterion: "C1",
      turn: 4,
      kind: "contradictory",
      flag: "the pin moved to 0.13.2",
      stage: "routine",
      decider: "system-one",
      answer: "no",
      reason: "answered-no",
      detail: expect.stringContaining("answered no"),
      answers: { routine: "no", holds: "not asked", moot: "not asked" },
      decisionId: "D702",
    })
    const undecided = flagFallbackEvent({ kind: "fallback", criterion: "C2", stage: "holds", answers: { routine: "yes", holds: "undecided", moot: "not asked" }, decider: "system-one", answer: "undecided", reason: "below-threshold", detail: "System One answered yes with confidence 0.4, below the threshold 0.75" }, facts)
    expect(undecided).toMatchObject({ type: "flag-fallback", criterion: "C2", stage: "holds", answer: "undecided", reason: "below-threshold", detail: "System One answered yes with confidence 0.4, below the threshold 0.75" })
    expect("decisionId" in undecided).toBe(false)
  })
})

describe("AC7: the ledger line a decided pass is honoured by", () => {
  const line = (criterion: string, runId?: string) => ({ type: "criterion-decided", criterion, outcome: "passed", ...(runId ? { runId } : {}), decisionId: "D1" })

  test("the last passed line of this run's ledger for the criterion is its proof", () => {
    const rows = [line("C2"), { type: "flag", criterion: "C1" }, { type: "criterion-decided", criterion: "C1", outcome: "passed", decisionId: "D0" }, line("C1"), { type: "criterion-decided", criterion: "C1", outcome: "passed", decisionId: "D9" }]
    expect(decidedPassRow(rows, "C1", "run-1")).toMatchObject({ decisionId: "D9" })
    expect(decidedPassRow([line("C1", "run-0")], "C1", "run-1")).toBeUndefined() // another run's line is not this run's proof
    expect(decidedPassRow([line("C1")], "C1", "run-1")).toMatchObject({ decisionId: "D1" }) // a line naming no run counts, as an approve line does
    expect(decidedPassRow([{ type: "criterion-decided", criterion: "C1", outcome: "retired" }], "C1", "run-1")).toBeUndefined()
    expect(decidedPassRow([line("C2")], "C1", "run-1")).toBeUndefined()
    expect(decidedPassRow([], "C1", "run-1")).toBeUndefined()
  })
})

// Review round 2 on AC2. src/contract/types.ts says the engine decides at most
// what `autonomy.decide` lists: a contract that decides flags and not retires
// must not be ended by the flag path, however moot the decider found the run.
describe("AC2: a retirement needs `retire` in autonomy.decide (the pure mapping)", () => {
  const answers = { routine: "yes", holds: "no", moot: "yes" } as const
  const retired: FlagDecision = { kind: "retired", criterion: "C1", decider: "system-one", decisionId: "D704", confidence: 0.85, rationale: "System One (jev/default) answered yes with confidence 0.85 (threshold 0.75). Raised by ses_worker. State: everything", answers }
  const passed: FlagDecision = { kind: "passed", criterion: "C1", decider: "system-one", decisionId: "D702", confidence: 0.9, rationale: "System One answered yes", answers: { routine: "yes", holds: "yes", moot: "not asked" } }
  const stopped: FlagDecision = { kind: "fallback", criterion: "C1", stage: "routine", answers: { routine: "no", holds: "not asked", moot: "not asked" }, decider: "system-one", answer: "no", reason: "answered-no", detail: "System One answered no", decisionId: "D701" }
  const facts = { runId: "run-1", lock: "a".repeat(64), turn: 4, kind: "impossible", reason: "the notes cannot exist" }

  test("under a contract without retire, a moot finding is a fallback for the owner that says why", () => {
    const gated = gateFlagDecision(retired, { decide: ["flag"] })
    expect(gated).toEqual({
      kind: "fallback",
      criterion: "C1",
      stage: "moot",
      answers,
      decider: "system-one",
      answer: "yes",
      reason: "retire-not-decided",
      detail: "the decider found the run moot for C1 (decision D704, confidence 0.85) but this contract does not decide retires inside the system",
      decisionId: "D704",
    })
    expect(gateFlagDecision(retired, {})).toMatchObject({ kind: "fallback", reason: "retire-not-decided" }) // no decide list at all
    expect(gateFlagDecision(retired, { decide: [] })).toMatchObject({ kind: "fallback", reason: "retire-not-decided" })
  })

  test("with retire listed the retirement passes through untouched, as every other outcome does whatever the contract lists", () => {
    expect(gateFlagDecision(retired, { decide: ["flag", "retire"] })).toBe(retired)
    expect(gateFlagDecision(retired, { decide: ["retire"] })).toBe(retired)
    const listed: Pick<Autonomy, "decide">[] = [{}, { decide: ["flag"] }, { decide: ["retire"] }]
    for (const other of [passed, stopped]) for (const autonomy of listed) expect(gateFlagDecision(other, autonomy)).toBe(other)
  })

  test("the gated outcome is journaled as a fallback line that names the decider's decision and the reason it was not applied", () => {
    const gated = gateFlagDecision(retired, { decide: ["flag"] }) as Extract<FlagDecision, { kind: "fallback" }>
    const line = flagFallbackEvent(gated, facts)
    expect(line).toMatchObject({ type: "flag-fallback", runId: "run-1", criterion: "C1", stage: "moot", decider: "system-one", answer: "yes", reason: "retire-not-decided", decisionId: "D704", answers, detail: expect.stringContaining("does not decide retires inside the system") })
    expect(retireDecidedEvent(retired as Extract<FlagDecision, { kind: "retired" }>, facts, 0.75)).toMatchObject({ type: "retire-decided" }) // what the engine would have written had it applied the retirement
  })
})

// Review round 2 on AC2: `goalLineage` sees sessions that ran a goal. A plain
// subagent the worker spawned never did, so it was missing from the request's
// exclude and the reviewer showed a council vote from it was accepted.
describe("AC2: a subagent the worker spawned may not sit on the deciding panel", () => {
  const goal = { slug: "flagged", runId: "run-1", sessionID: "ses_worker", parentSessionID: "ses_lead", handoff: { fromSessionID: "ses_lead", toSessionID: "ses_worker" } } as RunState
  const sessions = [{ id: "ses_worker" }, { id: "ses_lead" }, { id: "ses_sub", parentID: "ses_worker" }, { id: "ses_sub_deep", parentID: "ses_sub" }, { id: "ses_owner" }]
  const votes = (voter: string) => ({
    votes: [
      { voter, answer: true, confidence: 0.9, rationale: "read the tag history", evidence: ["git tag --list v0.13.*"] },
      { voter: "outsider", answer: true, confidence: 0.9, rationale: "read the tag history", evidence: ["git tag --list v0.13.*"] },
      { voter: "executor", answer: true, confidence: 0.9, rationale: "read the tag history", evidence: ["git tag --list v0.13.*"] },
    ],
  })

  test("the lineage alone names no plain subagent; the spawn tree below the lineage names the worker's subagent and what it spawned", () => {
    const lineage = goalLineage(goal, [goal])
    const alone = [...new Set([goal.sessionID, ...lineage.workers, ...lineage.descendants, ...lineage.ancestors])] // the request's exclude as flagGoal built it from the lineage
    expect(alone).toEqual(["ses_worker", "ses_lead"])
    expect([...spawnedSessions(alone, sessions)].sort()).toEqual(["ses_lead", "ses_sub", "ses_sub_deep", "ses_worker"])
    expect(spawnedSessions(alone, sessions)).not.toContain("ses_owner")
  })

  test("with the spawn tree in exclude the council refuses a vote from the subagent, however deep; the lineage alone let it sit", () => {
    const barred = spawnedSessions(["ses_worker", "ses_lead"], sessions)
    expect(validateVerdict(votes("ses_sub"), { author: "ses_worker", exclude: ["ses_lead"] }, 3)).toMatchObject({ ok: true }) // the hole
    expect(validateVerdict(votes("ses_sub_deep"), { author: "ses_worker", exclude: barred }, 3)).toEqual({ ok: false, error: "ses_sub_deep is the question's author or in its lineage and cannot sit on its panel" })
    expect(validateVerdict(votes("contrarian"), { author: "ses_worker", exclude: barred }, 3)).toMatchObject({ ok: true }) // a voter outside the tree still may
  })

  test("through the council adapter, as the engine chains it: nothing is decided and nothing is recorded", async () => {
    const calls: string[][] = []
    const runCleo: CleoRun = async (argv) => {
      calls.push(argv)
      return { stdout: JSON.stringify({ success: true, data: { id: "D1" } }), exit: 0 }
    }
    const council = councilDecider({ panel: { convene: async () => votes("ses_sub") }, runCleo })
    const outcome = await council.decide({ ...request(FLAG_QUESTIONS.routine), author: "ses_worker", exclude: spawnedSessions(["ses_worker", "ses_lead"], sessions) })
    expect(outcome).toMatchObject({ decided: false, decider: "council", reason: "invalid-verdict", detail: expect.stringContaining("ses_sub is the question's author or in its lineage") })
    expect(calls).toEqual([])
    // and with the spawn tree absent the same panel decides: that is the hole the host session list closes
    expect(await council.decide({ ...request(FLAG_QUESTIONS.routine), author: "ses_worker", exclude: ["ses_lead"] })).toMatchObject({ decided: true, decider: "council", answer: true })
    expect(calls).toHaveLength(1)
  })
})

// Review round 3 on AC2: an exclude built from a host list that failed lacks the subagent, so the council must not
// trust it. The request says the list is incomplete, the council declines without convening, and the chain journals why.
describe("AC2: an incomplete host session list fails closed at the council", () => {
  const votes = (voter: string) => ({
    votes: [voter, "outsider", "executor"].map((v) => ({ voter: v, answer: true, confidence: 0.9, rationale: "read the tag history", evidence: ["git tag --list v0.13.*"] })),
  })

  test("a failed list leaves the subagent out of exclude; the council declines, convenes nobody, records nothing, and the chain journals why", async () => {
    const listed = await listHostSessions({ list: async () => { throw new Error("503") } }, "/repo", "ses_worker")
    expect(listed.complete).toBe(false)
    const exclude = spawnedSessions(["ses_worker", "ses_lead"], listed.sessions)
    expect(exclude).not.toContain("ses_sub") // the hole: the subagent is unknown
    const calls: string[][] = []
    let convened = 0
    const runCleo: CleoRun = async (argv) => {
      calls.push(argv)
      return { stdout: JSON.stringify({ success: true, data: { id: "D1" } }), exit: 0 }
    }
    const lines: any[] = []
    const chain = deciderChain([councilDecider({ panel: { convene: async () => { convened++; return votes("ses_sub") } }, runCleo })], (e) => lines.push(e))
    const why = listed.complete ? "" : listed.why
    const outcome = await chain.decide({ ...request(FLAG_QUESTIONS.routine), author: "ses_worker", exclude, excludeIncomplete: why })
    expect(outcome).toMatchObject({ decided: false, decider: "council", reason: "incomplete-lineage", detail: expect.stringContaining("503") })
    expect(convened).toBe(0)
    expect(calls).toEqual([])
    expect(lines).toEqual([expect.objectContaining({ type: "internal-decision", decider: "council", decided: false, reason: "incomplete-lineage", detail: expect.stringContaining("the panel was not convened") })])
    // the same request with the list whole convenes the panel (the vote is then judged on its own)
    await chain.decide({ ...request(FLAG_QUESTIONS.routine), author: "ses_worker", exclude })
    expect(convened).toBe(1)
  })

  test("System One is no panel: an incomplete list does not stop it", async () => {
    const runCleo: CleoRun = async (argv) => {
      if (argv[1] === "status") return { stdout: JSON.stringify({ success: true, data: { state: "reachable", spend: { spentMicros: 0, reservedMicros: 0, capMicros: 1_000_000, capReached: false } } }), exit: 0 }
      if (argv[1] === "ask") return { stdout: JSON.stringify({ success: true, data: { answer: { type: "noul", value: true, confidence: 0.9 }, source: "provider", costUsd: 0.0007 } }), exit: 0 }
      return { stdout: JSON.stringify({ success: true, data: { id: "D2" } }), exit: 0 }
    }
    const outcome = await systemOneDecider({ runCleo }).decide({ ...request(FLAG_QUESTIONS.routine), excludeIncomplete: "the host's session surface has no list" })
    expect(outcome).toMatchObject({ decided: true, decider: "system-one", decisionId: "D2" })
  })

  test("the flag's ledger line journals why exclude may be incomplete", () => {
    const line = flagFallbackEvent({ kind: "fallback", criterion: "C2", stage: "routine", answers: { routine: "undecided", holds: "not asked", moot: "not asked" }, decider: "council", answer: "undecided", reason: "incomplete-lineage", detail: "d" }, { runId: "run-1", lock: "l", turn: 1, kind: "contradictory", reason: "r", exclude: ["ses_worker"], excludeIncomplete: "the host's session list did not settle within 2000 ms" })
    expect(line).toMatchObject({ excluded: ["ses_worker"], excludeIncomplete: "the host's session list did not settle within 2000 ms" })
  })
})
