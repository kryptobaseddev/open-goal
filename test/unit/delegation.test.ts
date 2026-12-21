import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { renderSystemBlock } from "../../src/contract/render"
import { classifyChange } from "../../src/engine/policy"
import { delegationDecision, judgeCommit, type CommitFacts, type Provenance } from "../../src/engine/delegation"

// T197 — audited delegation of named owner act classes (contract
// autonomy.delegate) to a non-worker lead, never a worker. A delegated bless
// or protected rebase still needs every protected-path commit in its range to
// be outside the worker run (ADR-097 A1 section 8): proven by ancestry of the
// run's start commit or a host record of a non-worker turn, never by a date.

const valid = await Bun.file(join(import.meta.dir, "..", "fixtures", "valid.goal.yaml")).text()
const parsed = (line: string) => parseContract(`${valid}\n${line}\n`)
const provenance = (over: Partial<Provenance> = {}): Provenance => ({ workerSessions: new Set(["ses_worker", "ses_spawned"]), workerRuns: new Set(["run1"]), startCommit: "c-start", ...over })
const commit = (sha: string, over: Partial<CommitFacts> = {}): CommitFacts => ({ sha, trailers: "", beforeStart: false, ...over })
const decide = (over: Partial<Parameters<typeof delegationDecision>[0]> = {}) => delegationDecision({ action: "bless", delegate: ["bless", "rebase"], standing: "parent", slug: "g", commits: [], provenance: provenance(), range: { known: true }, ...over })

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
  test("a commit the host saw during a worker turn is the worker's, even an ancestor of the start", () => {
    expect(judgeCommit(commit("c1", { beforeStart: true, seen: { by: "ses_worker", as: "worker" } }), provenance())).toMatchObject({ verdict: "worker", why: expect.stringContaining("ses_worker") })
    expect(judgeCommit(commit("c1", { seen: { by: "ses_spawned", as: "lead" } }), provenance()).verdict).toBe("worker")
  })
  test("a trailer naming a worker or spawned session, or the run, is the worker's", () => {
    expect(judgeCommit(commit("c1", { trailers: "Goal-Session: ses_spawned" }), provenance())).toMatchObject({ verdict: "worker", why: expect.stringContaining("ses_spawned") })
    expect(judgeCommit(commit("c2", { trailers: "Goal-Run: run1" }), provenance()).verdict).toBe("worker")
    expect(judgeCommit(commit("c3", { trailers: "Goal-Session: ses_worker_x", beforeStart: true }), provenance()).verdict).toBe("outside")
  })
  test("outside only by ancestry of the start commit or a host record of a non-worker turn", () => {
    expect(judgeCommit(commit("c4", { beforeStart: true }), provenance())).toMatchObject({ verdict: "outside", why: expect.stringContaining("ancestor") })
    expect(judgeCommit(commit("c5", { seen: { by: "ses_lead", as: "lead" } }), provenance())).toMatchObject({ verdict: "outside", why: expect.stringContaining("ses_lead") })
  })
  test("anything else is unattested: no date, count or missing record makes it outside", () => {
    expect(judgeCommit(commit("c6"), provenance()).verdict).toBe("unattested")
    expect(judgeCommit(commit("c7", { beforeStart: undefined }), provenance())).toMatchObject({ verdict: "unattested", why: expect.stringContaining("could not tell") })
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
      expect(decide({ standing, commits: [commit("c-lead", { seen: { by: "ses_lead", as: "lead" } })] })).toMatchObject({ allowed: true, act: "bless", judged: [{ sha: "c-lead", verdict: "outside" }] })
  })
  test("the worker, and anything spawned below it, is never a delegate", () => {
    for (const standing of ["worker", "descendant"] as const)
      expect(decide({ standing })).toMatchObject({ allowed: false, reason: expect.stringContaining("never covers the goal's own worker") })
  })
  test("a worker-authored protected commit in range refuses, naming it", () => {
    const d = decide({ commits: [commit("c-lead", { beforeStart: true }), commit("c-worker", { seen: { by: "ses_worker", as: "worker" } })] })
    // One matcher: bun's toMatchObject writes the asymmetric matcher back into the received object.
    expect(d).toMatchObject({ allowed: false, reason: expect.stringMatching(/c-worker[\s\S]*Nothing changed\./) })
  })
  test("an unattested commit, an unknown range, no start commit or an unreadable standing fails closed", () => {
    expect(decide({ commits: [commit("c8")] })).toMatchObject({ allowed: false, reason: expect.stringContaining("not proven to be outside") })
    expect(decide({ range: { known: false, why: "git could not list the commits in the range" } })).toMatchObject({ allowed: false, reason: expect.stringContaining("git could not list") })
    expect(decide({ provenance: provenance({ startCommit: undefined }) })).toMatchObject({ allowed: false, reason: expect.stringContaining("no recorded start commit") })
    expect(decide({ standing: "unknown" })).toMatchObject({ allowed: false })
  })
})
