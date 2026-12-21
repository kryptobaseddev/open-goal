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
function fake(answers: Answers): { run: ProofRun; calls: string[]; envs: Array<Record<string, string> | undefined> } {
  const calls: string[] = []
  const envs: Array<Record<string, string> | undefined> = []
  const run: ProofRun = async (command, args, _cwd, _t, env) => {
    const key = [command, ...args].join(" ")
    calls.push(key)
    envs.push(command === "git" ? undefined : env)
    const hit = Object.entries(answers).filter(([k]) => key.startsWith(k)).sort((a, b) => b[0].length - a[0].length)[0]?.[1]
    if (!hit) return { stdout: "", exit: command === "git" ? 0 : 1 }
    return { stdout: typeof hit.stdout === "string" ? hit.stdout : JSON.stringify(hit.stdout ?? ""), exit: hit.exit ?? 0 }
  }
  return { run, calls, envs }
}
const verdict = (reviewer: { sessionId: string; agentId?: string }, over: Record<string, unknown> = {}) => ({ details: { prNumber: 7, verdict: "met", headSha: "h7", ac: "AC1", reviewer, ...over } })
const outsider = { sessionId: "ses_reviewer", agentId: "reviewer-1" }
/** Every criterion of both closed tasks met by an outside reviewer, unless overridden. */
const allMet = (reviewer: { sessionId: string; agentId?: string } = outsider) => ({ T900: [verdict(reviewer), verdict(reviewer, { ac: "AC2" })], T901: [verdict(reviewer)] })
const happy = (t900: unknown[] = allMet().T900, t901: unknown[] = allMet().T901, body = "Closes: T900 AC1,AC2\nCloses: T901 AC1"): Answers => ({
  "gh api repos/acme/widgets/commits/": { stdout: [{ number: 7, merged_at: "2026-12-01T00:00:00Z", base: { ref: "main" }, body }] },
  "gh api repos/acme/widgets": { stdout: { default_branch: "main" } },
  "cleo review check 7 --task T900,T901": { stdout: { success: true, data: { ready: true, checks: [{ taskId: "T900", headSha: "h7", met: ["AC1", "AC2"], gaps: [], notClaimed: [] }, { taskId: "T901", headSha: "h7", met: ["AC1"], gaps: [], notClaimed: [] }] } } },
  "cleo review check 7 --task T900": { stdout: { success: true, data: { ready: true, checks: [{ taskId: "T900", headSha: "h7", met: ["AC1", "AC2"], gaps: [], notClaimed: [] }] } } },
  "cleo log --operation review.verdict --task T900": { stdout: { success: true, data: { entries: t900 } } },
  "cleo log --operation review.verdict --task T901": { stdout: { success: true, data: { entries: t901 } } },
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
  test("only Closes: lines name the tasks; Refs: is partial delivery", () => {
    expect(prTasks("Body\nCloses: T197 AC1,AC2,AC3\nCloses: T216 AC1,AC2\nRefs: T12")).toEqual(["T197", "T216"])
    expect(prTasks("mentions T5 in prose")).toEqual([])
  })
})

describe("githubProofs (T216)", () => {
  test("verified: on the fetched default branch, merged PR, every closed criterion met by an outside reviewer", async () => {
    const f = fake(happy())
    const m = await githubProofs({ root: "/p", mirror: join(mkdtempSync(join(tmpdir(), "ocg-mirror-")), "m.git"), remote: "git@github.com:acme/widgets.git", shas: [SHA], lineage }, f.run)
    expect(m.get(SHA)).toEqual({ verified: true, pr: 7, tasks: ["T900", "T901"], reviewer: outsider })
    // The default branch is fetched fresh from the recorded remote into the host mirror.
    expect(f.calls.some((c) => c.startsWith("git fetch --no-tags -q --end-of-options git@github.com:acme/widgets.git +refs/heads/main:refs/heads/main"))).toBe(true)
    expect(f.calls).toContain(`git merge-base --is-ancestor ${SHA} refs/heads/main`)
    // HIGH 2: gh and cleo are pinned to the recorded repository, never the worktree's remotes.
    expect(f.envs.filter(Boolean).length).toBeGreaterThanOrEqual(5)
    for (const env of f.envs.filter(Boolean)) expect(env).toEqual({ GH_REPO: "acme/widgets" })
  })
  test("HIGH 2: a PR with one of two closed tasks unmet is refused", async () => {
    // T901's only verdict comes from the lineage (cleo still counts it ready).
    expect((await prove(happy(undefined, [verdict({ sessionId: "ses_lead" })]))).proof).toMatchObject({ verified: false, why: expect.stringContaining("T901 AC1 come only from the goal's lineage") })
    // T900 AC2 has no verdict at all.
    expect((await prove(happy([verdict(outsider)]))).proof).toMatchObject({ verified: false, why: "PR #7 has no met cleo review verdict on T900 AC2 at its head" })
    // cleo's check omits a closed task, or reports a gap on it.
    const omitted = { ...happy(), "cleo review check 7 --task T900,T901": { stdout: { success: true, data: { ready: true, checks: [{ taskId: "T900", headSha: "h7", met: ["AC1", "AC2"], gaps: [] }] } } } }
    expect((await prove(omitted)).proof).toMatchObject({ verified: false, why: expect.stringContaining("closes T901, whose criteria are not all met") })
    const gap = { ...happy(), "cleo review check 7 --task T900,T901": { stdout: { success: true, data: { ready: true, checks: [{ taskId: "T900", headSha: "h7", met: ["AC1"], gaps: [{ ac: "AC2" }] }, { taskId: "T901", headSha: "h7", met: ["AC1"], gaps: [] }] } } } }
    expect((await prove(gap)).proof).toMatchObject({ verified: false, why: expect.stringContaining("closes T900") })
  })
  test("HIGH 2: a Refs-only PR is refused; Refs lines never count", async () => {
    expect((await prove(happy(undefined, undefined, "Refs: T900 AC1,AC2\nRefs: T901"))).proof).toMatchObject({ verified: false, why: expect.stringContaining("closes no task") })
    // Closes T900 with Refs T901: only T900 is required, and it alone verifies.
    expect((await prove(happy(undefined, [], "Closes: T900 AC1,AC2\nRefs: T901"))).proof).toMatchObject({ verified: true, tasks: ["T900"] })
  })
  test("refused: a verdict from inside the lineage, by OpenCode session, CLEO session or agent", async () => {
    for (const reviewer of [{ sessionId: "ses_lead" }, { sessionId: "ses_cleo_lead" }, { sessionId: "ses_x", agentId: "lead-agent" }]) {
      const { proof } = await prove(happy(allMet(reviewer).T900, allMet(reviewer).T901))
      expect(proof.verified).toBe(false)
      expect(!proof.verified && proof.why).toContain("come only from the goal's lineage")
    }
  })
  test("refused: no verdict, an unmet one, one on another head, PR or criterion, or a review cleo says is not ready", async () => {
    for (const entries of [[], [verdict(outsider, { verdict: "unmet" })], [verdict(outsider, { headSha: "old" })], [verdict(outsider, { prNumber: 8 })], [verdict(outsider, { ac: "AC9" })]]) {
      const { proof } = await prove(happy(undefined, entries))
      expect(proof).toMatchObject({ verified: false, pr: 7, why: "PR #7 has no met cleo review verdict on T901 AC1 at its head" })
    }
    const notReady = { ...happy(), "cleo review check 7 --task T900,T901": { stdout: { success: true, data: { ready: false, checks: [] } } } }
    expect((await prove(notReady)).proof).toMatchObject({ verified: false, why: expect.stringContaining("missing or incomplete") })
  })
  test("refused: not on the default branch, or no merged PR into it", async () => {
    const off = { ...happy(), "git merge-base --is-ancestor": { exit: 1 } }
    expect((await prove(off)).proof).toMatchObject({ verified: false, why: expect.stringContaining("not on acme/widgets's default branch main") })
    for (const pulls of [[], [{ number: 7, merged_at: null, base: { ref: "main" }, body: "Closes: T900" }], [{ number: 7, merged_at: "x", base: { ref: "dev" }, body: "Closes: T900" }]]) {
      const answers = { ...happy(), "gh api repos/acme/widgets/commits/": { stdout: pulls } }
      expect((await prove(answers)).proof).toMatchObject({ verified: false, why: "no merged PR into main carries it" })
    }
  })
  test("unknown is refused: gh down, fetch failure, cleo failure, a non-GitHub or missing remote", async () => {
    const cases: Array<[Answers, string]> = [
      [{ ...happy(), "gh api repos/acme/widgets": { exit: 1 } }, "unknown: gh could not read"],
      [{ ...happy(), "git fetch": { exit: 128 } }, "could not be fetched"],
      [{ ...happy(), "gh api repos/acme/widgets/commits/": { exit: 1 } }, "unknown: gh could not list"],
      [{ ...happy(), "cleo review check 7 --task T900,T901": { exit: 4 } }, "unknown: cleo could not check"],
      [{ ...happy(), "cleo log --operation review.verdict --task T900": { exit: 1 } }, "unknown: cleo could not read"],
    ]
    for (const [answers, why] of cases) expect((await prove(answers)).proof).toMatchObject({ verified: false, why: expect.stringContaining(why) })
    expect((await prove(happy(), "/srv/widgets.git")).proof).toMatchObject({ verified: false, why: expect.stringContaining("not a GitHub repository") })
    expect((await prove(happy(), "")).proof).toMatchObject({ verified: false, why: expect.stringContaining("recorded no remote") })
  })
})
