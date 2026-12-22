import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { renderSystemBlock } from "../../src/contract/render"
import { classifyChange } from "../../src/engine/policy"
import { delegationDecision, judgeCommit, repoPath, reviewedDecision, type CommitFacts, type GithubProof } from "../../src/engine/delegation"

// T197 — audited delegation of named owner act classes (contract
// autonomy.delegate) to a non-worker lead, never a worker. A delegated bless
// or rebase over a protected path, and T216's lineage bless or rebase, take
// the GitHub proof alone (owner decisions, review rounds 2 and 4): no local
// ancestry, attribution or date makes a commit outside the lineage.

const valid = await Bun.file(join(import.meta.dir, "..", "fixtures", "valid.goal.yaml")).text()
const parsed = (line: string) => parseContract(`${valid}\n${line}\n`)
const commit = (sha: string, over: Partial<CommitFacts> = {}): CommitFacts => ({ sha, trailers: "", ...over })
const verified: GithubProof = { verified: true, pr: 7, tasks: ["T1"], reviewer: { sessionId: "ses_reviewer", agentId: "reviewer" } }
const decide = (over: Partial<Parameters<typeof delegationDecision>[0]> = {}) => delegationDecision({ action: "rebase", delegate: ["bless", "rebase"], standing: "parent", slug: "g", commits: [], range: { known: true }, ...over })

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
  test("outside only on the GitHub proof; a missing or failed proof is unattested", () => {
    expect(judgeCommit(commit("c1", { github: verified }))).toMatchObject({ verdict: "outside", pr: 7, why: expect.stringContaining("reviewer") })
    expect(judgeCommit(commit("c2", { github: { verified: false, why: "unknown: gh could not list" } }))).toMatchObject({ verdict: "unattested", why: "unknown: gh could not list" })
    expect(judgeCommit(commit("c3")).verdict).toBe("unattested")
  })
})

describe("repoPath (round 5, LOW)", () => {
  test("normalizes the bless path; refuses absolute and parent paths", () => {
    expect(repoPath("dir/./oracle.txt")).toBe("dir/oracle.txt")
    expect(repoPath("./oracle.txt")).toBe("oracle.txt")
    expect(repoPath("a//b/../oracle.txt")).toBe("a/oracle.txt")
    for (const bad of ["", "/etc/passwd", "../x", "a/../../x", ".", "..", "a\\b"]) expect(repoPath(bad)).toBeUndefined()
  })
})

describe("delegationDecision (T197)", () => {
  test("not delegated: the caller's rules apply unchanged", () => {
    expect(decide({ delegate: undefined })).toBeUndefined()
    expect(decide({ delegate: ["bless"] })).toBeUndefined()
    expect(decide({ action: "bless", delegate: ["rebase"] })).toBeUndefined()
    expect(decide({ action: "approve" })).toBeUndefined()
  })
  test("a non-worker lead is allowed when every protected commit has the GitHub proof", () => {
    for (const action of ["rebase", "bless"])
      for (const standing of ["parent", "ancestor", "outside"] as const)
        expect(decide({ action, standing, commits: [commit("c-gh", { github: verified })] })).toMatchObject({ allowed: true, act: action, judged: [{ sha: "c-gh", verdict: "outside", pr: 7 }] })
  })
  test("the worker, and anything spawned below it, is never a delegate", () => {
    for (const standing of ["worker", "descendant"] as const)
      expect(decide({ standing, commits: [commit("c-gh", { github: verified })] })).toMatchObject({ allowed: false, reason: expect.stringContaining("never covers the goal's own worker") })
  })
  test("round 4: a delegated rebase without the GitHub proof is refused, naming the missing review", () => {
    const d = decide({ commits: [commit("c-gh", { github: verified }), commit("c-local", { github: { verified: false, why: "it is not on acme/widgets's default branch main" } })] })
    // One matcher: bun's toMatchObject writes the asymmetric matcher back into the received object.
    expect(d).toMatchObject({ allowed: false, reason: expect.stringMatching(/delegated rebase needs[\s\S]*the review is missing for c-local \(it is not on[\s\S]*Nothing changed\./) })
    expect(decide({ commits: [commit("c-gh-down", { github: { verified: false, why: "unknown: gh could not read acme/widgets's default branch" } })] })).toMatchObject({ allowed: false, reason: expect.stringContaining("unknown: gh could not read") })
  })
  test("an unknown range or an unreadable standing fails closed", () => {
    expect(decide({ range: { known: false, why: "git could not list the commits in the range" } })).toMatchObject({ allowed: false, reason: expect.stringContaining("git could not list") })
    expect(decide({ standing: "unknown" })).toMatchObject({ allowed: false })
  })
})

describe("the GitHub proof (owner decision; T216)", () => {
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
