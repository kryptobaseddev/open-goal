import { describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { githubProofs, githubRepo, prTasks, type ProofRun } from "../../src/server/github-proof"

// T197/T216 (owner decision): a delegated or lineage bless needs each
// protected-path commit on the freshly fetched remote default branch, merged
// through a PR with a met cleo review verdict from a reviewer outside the
// goal's lineage. Every gh, git or cleo failure is unknown, and unknown never
// proves anything.

const SHA = "a".repeat(40)
const lineage = { sessions: new Set(["ses_worker", "ses_lead"]), cleo: new Set(["lead-agent", "ses_cleo_lead"]) }
type Answers = Record<string, { stdout?: unknown; exit?: number }>
function fake(answers: Answers): { run: ProofRun; calls: string[] } {
  const calls: string[] = []
  const run: ProofRun = async (command, args) => {
    const key = [command, ...args].join(" ")
    calls.push(key)
    const hit = Object.entries(answers).filter(([k]) => key.startsWith(k)).sort((a, b) => b[0].length - a[0].length)[0]?.[1]
    if (!hit) return { stdout: "", exit: command === "git" ? 0 : 1 }
    return { stdout: typeof hit.stdout === "string" ? hit.stdout : JSON.stringify(hit.stdout ?? ""), exit: hit.exit ?? 0 }
  }
  return { run, calls }
}
const verdict = (reviewer: { sessionId: string; agentId?: string }, over: Record<string, unknown> = {}) => ({ details: { prNumber: 7, verdict: "met", headSha: "h7", reviewer, ...over } })
const happy = (entries: unknown[]): Answers => ({
  "gh api repos/acme/widgets/commits/": { stdout: [{ number: 7, merged_at: "2026-12-01T00:00:00Z", base: { ref: "main" }, body: "Closes: T900 AC1,AC2\nRefs: T901" }] },
  "gh api repos/acme/widgets": { stdout: { default_branch: "main" } },
  "cleo review check 7 --task T900,T901": { stdout: { success: true, data: { ready: true, checks: [{ taskId: "T900", headSha: "h7" }, { taskId: "T901", headSha: "h7" }] } } },
  "cleo log --operation review.verdict --task T900": { stdout: { success: true, data: { entries } } },
  "cleo log --operation review.verdict --task T901": { stdout: { success: true, data: { entries: [] } } },
})
const prove = (answers: Answers, remote: string | undefined = "git@github.com:acme/widgets.git") => {
  const f = fake(answers)
  return githubProofs({ root: "/p", mirror: join(mkdtempSync(join(tmpdir(), "ocg-mirror-")), "m.git"), remote, shas: [SHA], lineage }, f.run).then((m) => ({ proof: m.get(SHA)!, calls: f.calls }))
}

describe("githubRepo and prTasks", () => {
  test("only GitHub remotes name a repository", () => {
    expect(githubRepo("https://github.com/acme/widgets.git")).toBe("acme/widgets")
    expect(githubRepo("git@github.com:acme/widgets")).toBe("acme/widgets")
    expect(githubRepo("ssh://git@github.com/acme/widgets.git")).toBe("acme/widgets")
    expect(githubRepo("/srv/git/widgets.git")).toBeUndefined()
    expect(githubRepo("https://gitlab.com/acme/widgets.git")).toBeUndefined()
  })
  test("Closes: and Refs: lines name the tasks", () => {
    expect(prTasks("Body\nCloses: T197 AC1,AC2,AC3\nCloses: T216 AC1,AC2\nRefs: T12")).toEqual(["T197", "T216", "T12"])
    expect(prTasks("mentions T5 in prose")).toEqual([])
  })
})

describe("githubProofs (T216)", () => {
  test("verified: on the fetched default branch, merged PR, met verdict from outside the lineage", async () => {
    const { proof, calls } = await prove(happy([verdict({ sessionId: "ses_reviewer", agentId: "reviewer-1" })]))
    expect(proof).toEqual({ verified: true, pr: 7, tasks: ["T900", "T901"], reviewer: { sessionId: "ses_reviewer", agentId: "reviewer-1" } })
    // The default branch is fetched fresh from the recorded remote into the host mirror.
    expect(calls.some((c) => c.startsWith("git fetch --no-tags -q --end-of-options git@github.com:acme/widgets.git +refs/heads/main:refs/heads/main"))).toBe(true)
    expect(calls).toContain(`git merge-base --is-ancestor ${SHA} refs/heads/main`)
  })
  test("refused: a verdict from inside the lineage, by OpenCode session, CLEO session or agent", async () => {
    for (const reviewer of [{ sessionId: "ses_lead" }, { sessionId: "ses_cleo_lead" }, { sessionId: "ses_x", agentId: "lead-agent" }]) {
      const { proof } = await prove(happy([verdict(reviewer)]))
      expect(proof.verified).toBe(false)
      expect(!proof.verified && proof.why).toContain("come only from the goal's lineage")
    }
  })
  test("refused: no verdict, an unmet one, one on another head or PR, or a review cleo says is not ready", async () => {
    for (const entries of [[], [verdict({ sessionId: "ses_r" }, { verdict: "unmet" })], [verdict({ sessionId: "ses_r" }, { headSha: "old" })], [verdict({ sessionId: "ses_r" }, { prNumber: 8 })]]) {
      const { proof } = await prove(happy(entries))
      expect(proof).toMatchObject({ verified: false, pr: 7, why: "PR #7 has no met cleo review verdict on its head" })
    }
    const notReady = { ...happy([verdict({ sessionId: "ses_r" })]), "cleo review check 7 --task T900,T901": { stdout: { success: true, data: { ready: false, checks: [] } } } }
    expect((await prove(notReady)).proof).toMatchObject({ verified: false, why: expect.stringContaining("missing or incomplete") })
  })
  test("refused: not on the default branch, no merged PR into it, or a PR naming no task", async () => {
    const off = { ...happy([verdict({ sessionId: "ses_r" })]), "git merge-base --is-ancestor": { exit: 1 } }
    expect((await prove(off)).proof).toMatchObject({ verified: false, why: expect.stringContaining("not on acme/widgets's default branch main") })
    for (const pulls of [[], [{ number: 7, merged_at: null, base: { ref: "main" }, body: "Closes: T900" }], [{ number: 7, merged_at: "x", base: { ref: "dev" }, body: "Closes: T900" }]]) {
      const answers = { ...happy([verdict({ sessionId: "ses_r" })]), "gh api repos/acme/widgets/commits/": { stdout: pulls } }
      expect((await prove(answers)).proof).toMatchObject({ verified: false, why: "no merged PR into main carries it" })
    }
    const noTask = { ...happy([verdict({ sessionId: "ses_r" })]), "gh api repos/acme/widgets/commits/": { stdout: [{ number: 7, merged_at: "x", base: { ref: "main" }, body: "no directive" }] } }
    expect((await prove(noTask)).proof).toMatchObject({ verified: false, why: expect.stringContaining("names no task") })
  })
  test("unknown is refused: gh down, fetch failure, cleo failure, a non-GitHub or missing remote", async () => {
    const cases: Array<[Answers, string | undefined, string]> = [
      [{ ...happy([]), "gh api repos/acme/widgets": { exit: 1 } }, undefined, "unknown: gh could not read"],
      [{ ...happy([]), "git fetch": { exit: 128 } }, undefined, "could not be fetched"],
      [{ ...happy([]), "gh api repos/acme/widgets/commits/": { exit: 1 } }, undefined, "unknown: gh could not list"],
      [{ ...happy([]), "cleo review check 7 --task T900,T901": { exit: 4 } }, undefined, "unknown: cleo could not check"],
      [{ ...happy([]), "cleo log --operation review.verdict --task T900": { exit: 1 } }, undefined, "unknown: cleo could not read"],
    ]
    for (const [answers, , why] of cases) expect((await prove(answers)).proof).toMatchObject({ verified: false, why: expect.stringContaining(why) })
    expect((await prove(happy([]), "/srv/widgets.git")).proof).toMatchObject({ verified: false, why: expect.stringContaining("not a GitHub repository") })
    expect((await prove(happy([]), "")).proof).toMatchObject({ verified: false, why: expect.stringContaining("recorded no remote") })
  })
})
