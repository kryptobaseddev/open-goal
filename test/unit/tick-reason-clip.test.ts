import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { clipTailNote, renderTailNote, FULL_CRITERIA_COMMAND } from "../../src/contract/render"
import { adapterFor } from "../../src/engine/harness"
import { initialRun, type RunState } from "../../src/engine/state"
import { tick, REASON_CAP, type TickStore } from "../../src/engine/tick"
import type { VerifyOutcome } from "../../src/verify/pipeline"

// T359: CLEO's Stop dispatcher caps a forwarded reason at 4000 chars and reads the goal_status block structure.
// Over the cap the tick keeps the plan, holds and STOPs, budget and progress counts and the closing tag, replacing
// only the criteria list with the stable two-line contract:
//   Criteria: <marks only>  (as many as fit; attribution dropped where that lets more fit)
//   Criteria omitted: <N> criteria omitted (<proven>/<total> proven) — run `cleo-goal status --json` for the full criteria list.
// Under the cap the output is byte-identical.

const SLUG = "demo"
const CLAUDE = adapterFor("claude").capabilities
const STOP = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_A" })
const FULL_LIST_TAIL = ` — run \`${FULL_CRITERIA_COMMAND}\` for the full criteria list.`

function contractFor(n: number) {
  const text = `schema: goal/v1
id: ${SLUG}
title: Tick reason clipping
intent:
  verbatim: "x"
outcome: all criteria hold
non_goals: [z]
criteria:
${Array.from({ length: n }, (_, i) => `  - id: C${i + 1}\n    statement: criterion ${i + 1}\n    check: {kind: file, path: "proof.txt"}`).join("\n")}
plan:
  - {id: S1, title: First}
  - {id: S2, title: Second}
budget: {turns: 80, wall: 8h}
`
  const parsed = parseContract(text, { slug: SLUG })
  return { contract: parsed.contract!, lock: parsed.lock }
}

const C329 = contractFor(329)
const C1000 = contractFor(1000)

const dirs: string[] = []
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))
function project(): string {
  const root = mkdtempSync(join(tmpdir(), "ocg-t359-"))
  dirs.push(root)
  mkdirSync(join(root, ".opencode", "goals", SLUG), { recursive: true })
  return root
}

function stateFor(contract: (typeof C329)["contract"], lock: string, pass: number, over: Partial<RunState> = {}): RunState {
  const state = initialRun(contract, { sessionID: "ses_A", runId: "2a63e611a001", lock, now: 999_000, harness: { name: "claude", version: null, capabilities: null } })
  contract.criteria.forEach((c, i) => {
    state.criteria[c.id] = { status: i < pass ? "pass" : "fail", by: "host", at: 1, rejections: 0 }
  })
  state.turn = 23
  state.steps = { S1: "done", S2: "active" }
  state.progress = { at: 1, turn: 22, note: "STOP. Await review.", next: "continue" }
  state.blocker = { key: "await-owner", count: 1, reason: "STOP. No release.", lastTurn: 22 }
  state.verdict = { at: 1, turn: 22, passed: false, lines: ["C330 fail", "STOP. Fix the build."] }
  return { ...state, ...over }
}

const okOutcome = (lines: string[]): VerifyOutcome =>
  ({ passed: false, needsHuman: [], integrity: [], results: [{ id: "C1", pass: false, by: "host", detail: "C1 fail" }], lines, required: new Set(["C1"]), demotions: [], lockSkew: undefined }) as unknown as VerifyOutcome

const MARKS_329 = Array.from({ length: 329 }, (_, i) => `✓ C${i + 1}`).join("  ")
const MARKS_1000_FIT = Array.from({ length: 436 }, (_, i) => `✓ C${i + 1}`).join("  ")

/**
 * What CLEO's Stop dispatcher parses (cleocode packages/cleo/src/cli/stop-dispatch-entry.ts parseTick +
 * goalContinuation, T15711): JSON stdout → decision block + reason; the first "Criteria: " line must be marks-only
 * for goalContinuation to read it, and the closing tag must be present.
 */
function cleoParseStop(stdout: string): { kind: "block" | "final"; reason?: string; header?: string[]; closing?: boolean; marks?: string[]; progress?: string } {
  const text = stdout.trim()
  let answer: any
  try {
    answer = JSON.parse(text)
  } catch {
    return { kind: "final" }
  }
  if (!answer || typeof answer !== "object") return { kind: "final" }
  if (answer.decision !== "block" || typeof answer.reason !== "string") return { kind: "final" }
  const reason: string = answer.reason
  const header = /^<goal_status turn="(\d{1,12})" run="([a-f0-9]{12})">$/m.exec(reason)
  const criteriaLines = reason.split("\n").filter((line) => line.startsWith("Criteria: "))
  const board = criteriaLines.length === 1 ? criteriaLines[0]!.slice("Criteria: ".length) : undefined
  const marks = board?.split("  ")
  const validMarks = !!marks && marks.every((mark) => /^[✓✗◐⚠⚖·] [\w.-]+(?: \([\w.-]+\))?$/.test(mark))
  const closing = reason.includes("</goal_status>")
  const parsed = { kind: "block" as const, reason: reason.slice(0, 4_000), header: header ? [...header] : undefined, closing, marks, progress: undefined as string | undefined }
  if (header && validMarks && closing) {
    const passed = marks!.filter((mark) => mark.startsWith("✓")).length
    const plan = /^Plan: (.+)$/m.exec(reason)?.[1]
    const stage = plan?.split(" · ").find((step) => step.endsWith(" active"))?.split(" ")[0]
    parsed.progress = `run ${header[2]}, turn ${header[1]}, ${passed}/${marks!.length} proven, active stage ${stage ?? "none"}`
  }
  return parsed
}

function criteriaContractCheck(reason: string) {
  const lines = reason.split("\n")
  const headers = lines.filter((line) => line.startsWith("Criteria: "))
  expect(headers).toHaveLength(1)
  const marks = headers[0]!.slice("Criteria: ".length).split("  ")
  expect(marks.length).toBeGreaterThan(0)
  expect(marks.every((mark) => /^[✓✗◐⚠⚖·] [\w.-]+(?: \([\w.-]+\))?$/.test(mark))).toBe(true)
  const omitted = lines.find((line) => line.startsWith("Criteria omitted: "))
  expect(omitted).toBeDefined()
  expect(omitted!.startsWith("Criteria: ")).toBe(false)
  return { criteriaLine: headers[0]!, marks, omitted: omitted! }
}

describe("the tick reason is clipped structurally, never cutting the goal_status closing tag (T359)", () => {
  test("329 passed criteria: plan, holds, STOPs, budget and progress counts and closing tag are kept; the stable two criterion lines replace the list", () => {
    const state = stateFor(C329.contract, C329.lock, 329)
    const note = renderTailNote(state, C329.contract, "continue", 2_000, ".opencode/goals", CLAUDE)
    expect(note.length).toBeGreaterThan(REASON_CAP)
    const clipped = clipTailNote(note, REASON_CAP)
    expect(clipped.length).toBeLessThanOrEqual(REASON_CAP)
    // every non-criteria line is byte-identical and in order
    const nonCriteria = (text: string) => text.split("\n").filter((line) => !line.startsWith("Criteria: ") && !line.startsWith("Criteria omitted: "))
    expect(nonCriteria(clipped)).toEqual(nonCriteria(note))
    expect(clipped).toContain("<goal_status turn=\"23\" run=\"2a63e611a001\">")
    expect(clipped).toContain("Budget: turns 23/80")
    expect(clipped).toContain("Plan: S1 done · S2 active")
    expect(clipped).toContain("Last progress (turn 22): STOP. Await review.")
    expect(clipped).toContain("HOST VERDICT (turn 22):")
    expect(clipped).toContain("STOP. Fix the build.")
    expect(clipped).toContain('Reported blocker "await-owner" ×1: STOP. No release.')
    expect(clipped.endsWith("</goal_status>")).toBe(true)
    // both criterion lines pinned byte-for-byte
    expect(clipped).toContain(`Criteria: ${MARKS_329}`)
    expect(clipped).toContain(`Criteria omitted: 0 criteria omitted (329/329 proven)${FULL_LIST_TAIL}`)
    expect(criteriaContractCheck(clipped).marks).toHaveLength(329)
    // CLEO's parser structure and exact progress counts on this shape
    const parsed = cleoParseStop(JSON.stringify({ decision: "block", reason: clipped }))
    expect(parsed.kind).toBe("block")
    expect(parsed.progress).toBe("run 2a63e611a001, turn 23, 329/329 proven, active stage S2")
    expect(parsed.reason).toBe(clipped)
    expect(parsed.closing).toBe(true)
  })

  test("1000 criteria with 600 proven: the marks-only line holds as many as fit and the omitted line carries the true totals, pinned byte-for-byte", () => {
    const state = stateFor(C1000.contract, C1000.lock, 600)
    const note = renderTailNote(state, C1000.contract, "continue", 2_000, ".opencode/goals", CLAUDE)
    expect(note.length).toBeGreaterThan(REASON_CAP)
    const clipped = clipTailNote(note, REASON_CAP)
    expect(clipped.length).toBeLessThanOrEqual(REASON_CAP)
    const { criteriaLine, marks, omitted } = criteriaContractCheck(clipped)
    expect(criteriaLine).toBe(`Criteria: ${MARKS_1000_FIT}`)
    expect(marks).toHaveLength(436)
    expect(omitted).toBe(`Criteria omitted: 564 criteria omitted (600/1000 proven)${FULL_LIST_TAIL}`)
    expect(clipped).toContain("Plan: S1 done · S2 active")
    expect(clipped).toContain("STOP. Await review.")
    expect(clipped.endsWith("</goal_status>")).toBe(true)
    // parser structure: the first Criteria line is marks-only and parses; the omitted line is not a Criteria line
    const parsed = cleoParseStop(JSON.stringify({ decision: "block", reason: clipped }))
    expect(parsed.kind).toBe("block")
    expect(parsed.marks).toEqual(marks)
    expect(parsed.header?.[1]).toBe("23")
    expect(parsed.closing).toBe(true)
  })

  test("a 6000-character STOP stays in full; the criteria lines stay marks-only plus true totals, pinned byte-for-byte", () => {
    const stop = `STOP. ${"wait for the lab. ".repeat(360)}End.` // > 6000 chars
    expect(stop.length).toBeGreaterThan(6_000)
    const state = stateFor(C1000.contract, C1000.lock, 600, {
      progress: { at: 1, turn: 22, note: stop },
      blocker: undefined,
      verdict: undefined,
    })
    const note = renderTailNote(state, C1000.contract, "continue", 2_000, ".opencode/goals", CLAUDE)
    const clipped = clipTailNote(note, REASON_CAP)
    expect(clipped.length).toBeGreaterThan(REASON_CAP)
    expect(clipped).toContain(stop)
    expect(clipped).toContain(`Last progress (turn 22): ${stop}`)
    expect(clipped).toContain("Plan: S1 done · S2 active")
    expect(clipped.endsWith("</goal_status>")).toBe(true)
    const { criteriaLine, marks, omitted } = criteriaContractCheck(clipped)
    expect(criteriaLine).toBe("Criteria: ✓ C1")
    expect(marks).toEqual(["✓ C1"])
    expect(omitted).toBe(`Criteria omitted: 999 criteria omitted (600/1000 proven)${FULL_LIST_TAIL}`)
    const parsed = cleoParseStop(JSON.stringify({ decision: "block", reason: clipped }))
    expect(parsed.kind).toBe("block")
    expect(parsed.marks).toEqual(["✓ C1"])
  })

  test("under the cap the output is byte-identical to renderTailNote", () => {
    const small = contractFor(1)
    const state = stateFor(small.contract, small.lock, 1)
    const note = renderTailNote(state, small.contract, "continue", 2_000, ".opencode/goals", CLAUDE)
    expect(note.length).toBeLessThan(REASON_CAP)
    expect(clipTailNote(note, REASON_CAP)).toBe(note)
    expect(clipTailNote("short text", REASON_CAP)).toBe("short text")
  })

  test("both tick call sites use the structural clip: continuation and verification feedback", async () => {
    const make = (contract: (typeof C329)["contract"], state: RunState) => {
      const runs = new Map([[SLUG, state]])
      const events: Array<{ type: string }> = []
      const store: TickStore = {
        slugs: () => [...runs.keys()],
        readRun: (slug) => runs.get(slug),
        writeRun: (s) => void runs.set(s.slug, { ...s }),
        readContract: () => ({ contract, text: "" }),
        ledger: (_slug, event) => void events.push(event as { type: string }),
        evidence: () => "evidence.json",
      }
      return { store, runs, events }
    }
    const contState = stateFor(C329.contract, C329.lock, 329, { turn: 1 })
    const h = make(C329.contract, contState)
    const cont = await tick({ root: project(), store: h.store, env: { CLEO_HOOK_PROVIDER: "claude-code" }, payload: STOP, fingerprint: () => undefined, now: 2_000 })
    const contReason = JSON.parse(cont.stdout).reason as string
    expect(contReason.length).toBeLessThanOrEqual(REASON_CAP)
    expect(contReason).toContain("Plan: S1 done · S2 active")
    expect(contReason).toContain("STOP. Await review.")
    expect(contReason).toContain('Reported blocker "await-owner"')
    expect(contReason).toContain(`Criteria: ${MARKS_329}`)
    expect(contReason).toContain(`Criteria omitted: 0 criteria omitted (329/329 proven)${FULL_LIST_TAIL}`)
    expect(contReason.endsWith("</goal_status>")).toBe(true)
    expect(cleoParseStop(cont.stdout).kind).toBe("block")

    const verdictState = stateFor(C329.contract, C329.lock, 329, { turn: 4, claim: { at: 1, turn: 4, summary: "done", evidence: { C1: "ok" } } })
    const hv = make(C329.contract, verdictState)
    const verdict = await tick({
      root: project(),
      store: hv.store,
      env: { CLEO_HOOK_PROVIDER: "claude-code" },
      payload: STOP,
      fingerprint: () => undefined,
      now: 2_000,
      verify: async () => okOutcome(["C1 fail", "STOP. Fix the build."]),
    })
    const verdictReason = JSON.parse(verdict.stdout).reason as string
    expect(verdictReason.length).toBeLessThanOrEqual(REASON_CAP)
    expect(verdictReason).toContain("HOST VERDICT")
    expect(verdictReason).toContain("STOP. Fix the build.")
    expect(verdictReason).toContain("Plan: S1 done · S2 active")
    expect(verdictReason).toContain("Criteria omitted: 0 criteria omitted (328/329 proven)")
    expect(verdictReason.endsWith("</goal_status>")).toBe(true)
    const parsedVerdict = cleoParseStop(verdict.stdout)
    expect(parsedVerdict.kind).toBe("block")
    expect(parsedVerdict.reason).toBe(verdictReason)
  })
})
