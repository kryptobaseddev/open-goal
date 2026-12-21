import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { renderSystemBlock } from "../../src/contract/render"
import { classifyChange } from "../../src/engine/policy"
import { delegationDecision, judgeCommit, type Provenance } from "../../src/engine/delegation"

// T197 — audited delegation of named owner act classes (contract
// autonomy.delegate) to a non-worker lead, never a worker. A delegated bless
// or protected rebase still needs every protected-path commit in its range to
// be outside the worker run (ADR-097 A1 section 8).

const valid = await Bun.file(join(import.meta.dir, "..", "fixtures", "valid.goal.yaml")).text()
const parsed = (line: string) => parseContract(`${valid}\n${line}\n`)
const START = Date.UTC(2026, 11, 21, 12, 0, 0)
const provenance = (over: Partial<Provenance> = {}): Provenance => ({ workerSessions: new Set(["ses_worker", "ses_spawned"]), workerRuns: new Set(["run1"]), workerCommits: new Set(["c-worker"]), runStart: START, watchedSince: START, ...over })
const commit = (sha: string, at: number, trailers = "") => ({ sha, committedAt: at, trailers })
const decide = (over: Partial<Parameters<typeof delegationDecision>[0]> = {}) => delegationDecision({ action: "bless", delegate: ["bless", "rebase"], standing: "parent", slug: "g", commits: [], provenance: provenance(), rangeKnown: true, ...over })

describe("autonomy.delegate in the contract (T197)", () => {
  test("parses the delegable classes, dedupes, and is absent when not set", () => {
    expect(parsed("autonomy: {delegate: [rebase, bless, rebase]}").contract!.autonomy.delegate).toEqual(["rebase", "bless"])
    expect("delegate" in parsed("").contract!.autonomy).toBe(false)
    expect("delegate" in parsed("autonomy: {delegate: []}").contract!.autonomy).toBe(false)
  })

  test("refuses an unknown class or a non-list, naming the delegable classes", () => {
    expect(parsed("autonomy: {delegate: [approve]}").issues).toContainEqual(expect.objectContaining({ level: "error", path: "autonomy.delegate", message: expect.stringContaining("rebase, bless") }))
    expect(parsed("autonomy: {delegate: bless}").issues).toContainEqual(expect.objectContaining({ level: "error", path: "autonomy.delegate" }))
  })

  test("renders only when set, so existing contracts keep a byte-stable block", () => {
    const a = parsed(""), b = parsed("autonomy: {delegate: [bless]}")
    const without = renderSystemBlock(a.contract!, a.lock)
    const withIt = renderSystemBlock(b.contract!, b.lock)
    expect(without).not.toContain("Delegated owner acts")
    expect(withIt).toContain("Delegated owner acts (owner-set): bless.")
    expect(withIt).toContain("You are never a delegate")
  })

  test("the lock covers it and no agent amendment can change it", () => {
    const a = parsed("autonomy: {amend: [timeout]}"), b = parsed("autonomy: {amend: [timeout], delegate: [bless]}")
    expect(a.lock).not.toBe(b.lock)
    expect(classifyChange(a.contract!, b.contract!).blocked).toContain("the autonomy policy itself changed (owner only)")
  })
})

describe("judgeCommit (T197)", () => {
  test("a commit the host saw during a worker turn is the worker's, whatever its date says", () => {
    expect(judgeCommit(commit("c-worker", START - 60_000), provenance()).verdict).toBe("worker")
  })
  test("a trailer naming a worker or spawned session, or the run, is the worker's", () => {
    expect(judgeCommit(commit("c1", START + 1000, "Goal-Session: ses_spawned"), provenance())).toMatchObject({ verdict: "worker", why: expect.stringContaining("ses_spawned") })
    expect(judgeCommit(commit("c2", START + 1000, "Goal-Run: run1"), provenance()).verdict).toBe("worker")
    expect(judgeCommit(commit("c3", START + 1000, "Goal-Session: ses_worker_x"), provenance()).verdict).toBe("outside")
  })
  test("before the run is outside; during a recorded run outside every turn is outside", () => {
    expect(judgeCommit(commit("c4", START - 5000), provenance()).verdict).toBe("outside")
    expect(judgeCommit(commit("c5", START + 60_000), provenance()).verdict).toBe("outside")
  })
  test("during the run but before the host recorded worker turns is unattested", () => {
    expect(judgeCommit(commit("c6", START + 60_000), provenance({ watchedSince: START + 120_000 })).verdict).toBe("unattested")
    expect(judgeCommit(commit("c7", START + 60_000), provenance({ watchedSince: undefined })).verdict).toBe("unattested")
  })
})

describe("delegationDecision (T197)", () => {
  test("not delegated: the caller's rules apply unchanged", () => {
    expect(decide({ delegate: undefined })).toBeUndefined()
    expect(decide({ delegate: ["rebase"] })).toBeUndefined()
    expect(decide({ action: "approve" })).toBeUndefined()
  })
  test("a non-worker lead is allowed when every protected commit is outside the worker run", () => {
    for (const standing of ["parent", "ancestor", "outside"] as const)
      expect(decide({ standing, commits: [commit("c-lead", START + 60_000)] })).toMatchObject({ allowed: true, act: "bless", judged: [{ sha: "c-lead", verdict: "outside" }] })
  })
  test("the worker, and anything spawned below it, is never a delegate", () => {
    for (const standing of ["worker", "descendant"] as const)
      expect(decide({ standing })).toMatchObject({ allowed: false, reason: expect.stringContaining("never covers the goal's own worker") })
  })
  test("a worker-authored protected commit in range refuses, naming it", () => {
    const d = decide({ commits: [commit("c-lead", START + 60_000), commit("c-worker", START + 90_000)] })
    // One matcher: bun's toMatchObject writes the asymmetric matcher back into the received object.
    expect(d).toMatchObject({ allowed: false, reason: expect.stringMatching(/c-worker[\s\S]*Nothing changed\./) })
  })
  test("an unattested commit, an unknown range or an unreadable standing fails closed", () => {
    expect(decide({ commits: [commit("c8", START + 60_000)], provenance: provenance({ watchedSince: undefined }) })).toMatchObject({ allowed: false, reason: expect.stringContaining("no recorded author") })
    expect(decide({ rangeKnown: false })).toMatchObject({ allowed: false, reason: expect.stringContaining("no recorded baseline") })
    expect(decide({ standing: "unknown" })).toMatchObject({ allowed: false })
  })
})
