import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { renderSystemBlock } from "../../src/contract/render"
import { classifyChange } from "../../src/engine/policy"
import { delegationDecision, judgeCommit, reviewedDecision, type CommitFacts, type GithubProof, type Provenance } from "../../src/engine/delegation"

// T197 — audited delegation of named owner act classes (contract
// autonomy.delegate) to a non-worker lead, never a worker. A delegated
// protected rebase needs every protected-path commit in its range outside the
// worker run (ADR-097 A1 section 8): proven by ancestry of the run's start
// commit, a host record of the lead's own shell call, or the GitHub proof;
// never by a date. A delegated bless, and T216's lineage bless or rebase, take
// the GitHub proof alone (owner decision).

const valid = await Bun.file(join(import.meta.dir, "..", "fixtures", "valid.goal.yaml")).text()
const parsed = (line: string) => parseContract(`${valid}\n${line}\n`)
const provenance = (over: Partial<Provenance> = {}): Provenance => ({ workerSessions: new Set(["ses_worker", "ses_spawned"]), workerRuns: new Set(["run1"]), startCommit: "c-start", ...over })
const commit = (sha: string, over: Partial<CommitFacts> = {}): CommitFacts => ({ sha, trailers: "", beforeStart: false, ...over })
const verified: GithubProof = { verified: true, pr: 7, tasks: ["T1"], reviewer: { sessionId: "ses_reviewer", agentId: "reviewer" } }
const decide = (over: Partial<Parameters<typeof delegationDecision>[0]> = {}) => delegationDecision({ action: "rebase", delegate: ["bless", "rebase"], standing: "parent", slug: "g", commits: [], provenance: provenance(), range: { known: true }, ...over })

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
    expect(decide({ delegate: ["bless"] })).toBeUndefined()
    expect(decide({ action: "bless", delegate: ["rebase"] })).toBeUndefined()
    expect(decide({ action: "approve" })).toBeUndefined()
  })
  test("a non-worker lead is allowed when every protected commit is outside the worker run", () => {
    for (const standing of ["parent", "ancestor", "outside"] as const)
      expect(decide({ standing, commits: [commit("c-lead", { seen: { by: "ses_lead", as: "lead" } })] })).toMatchObject({ allowed: true, act: "rebase", judged: [{ sha: "c-lead", verdict: "outside" }] })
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
    expect(decide({ provenance: provenance({ startCommit: undefined }) })).toMatchObject({ allowed: false, reason: expect.stringContaining("attribution record for this run is missing or unreadable") })
    expect(decide({ standing: "unknown" })).toMatchObject({ allowed: false })
  })
})

describe("the GitHub proof (owner decision; T216)", () => {
  test("a delegated bless takes only the GitHub proof: no local record, ancestry or lead turn is enough", () => {
    for (const c of [commit("c1", { beforeStart: true }), commit("c2", { seen: { by: "ses_lead", as: "lead" } })]) {
      const d = decide({ action: "bless", commits: [c] })
      expect(d?.allowed).toBe(false)
      expect(d && !d.allowed && d.reason).toContain("cleo review verdict from a session outside the goal's lineage")
    }
    expect(decide({ action: "bless", commits: [commit("c3", { github: { verified: false, pr: 7, why: "PR #7 has no met cleo review verdict on its head" } })] })).toMatchObject({ allowed: false, reason: expect.stringContaining("PR #7 has no met cleo review verdict") })
    expect(decide({ action: "bless", commits: [commit("c4", { github: verified })] })).toMatchObject({ allowed: true, judged: [{ sha: "c4", verdict: "outside", pr: 7 }] })
    // The bless needs no local start commit; only the GitHub proof decides it.
    expect(decide({ action: "bless", provenance: provenance({ startCommit: undefined }), commits: [commit("c4", { github: verified })] })?.allowed).toBe(true)
  })
  test("a rebase accepts the GitHub proof in place of the local record", () => {
    expect(judgeCommit(commit("c5", { github: verified }), provenance())).toMatchObject({ verdict: "outside", pr: 7 })
    expect(judgeCommit(commit("c6", { github: { verified: false, why: "unknown: gh could not list" } }), provenance()).verdict).toBe("unattested")
  })
  test("T216 AC1: a parent or ancestor may bless or rebase over a protected change on the GitHub proof", () => {
    for (const standing of ["parent", "ancestor"] as const)
      for (const action of ["bless", "rebase"])
        expect(reviewedDecision({ action, standing, slug: "g", commits: [commit("c7", { github: verified })], range: { known: true } })).toMatchObject({ allowed: true, judged: [{ sha: "c7", verdict: "outside" }] })
    expect(reviewedDecision({ action: "bless", standing: "outside", slug: "g", commits: [], range: { known: true } })).toBeUndefined()
    expect(reviewedDecision({ action: "approve", standing: "parent", slug: "g", commits: [], range: { known: true } })).toBeUndefined()
  })
  test("T216 AC2: without the verdict the lineage act is refused, naming the missing review", () => {
    const d = reviewedDecision({ action: "bless", standing: "parent", slug: "g", commits: [commit("c8", { github: { verified: false, pr: 9, why: "PR #9's met cleo review verdicts come only from the goal's lineage (lead-agent)" } })], range: { known: true } })
    expect(d?.allowed).toBe(false)
    expect(d?.reason).toContain("the review is missing for c8")
    expect(d?.reason).toContain("PR #9's met cleo review verdicts come only from the goal's lineage (lead-agent)")
    expect(reviewedDecision({ action: "rebase", standing: "parent", slug: "g", commits: [commit("c9")], range: { known: true } })?.reason).toContain("the review is missing for c9")
    expect(reviewedDecision({ action: "rebase", standing: "ancestor", slug: "g", commits: [], range: { known: false, why: "git could not list it" } })).toMatchObject({ allowed: false, reason: expect.stringContaining("the range is unknown") })
  })
})
