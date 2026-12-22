import { describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { githubProofs, githubRepo, prTasks, proofEnv, proofGitFlags, proofTools, spawnRun, type ProofRun, type ProofTools } from "../../src/server/github-proof"

// T197/T216 (owner decision): a delegated or lineage bless needs each
// protected-path commit on the freshly fetched remote default branch, merged
// through a PR with a met cleo review verdict from a reviewer outside the
// goal's lineage, on the PR head GitHub reports (round 5). Every gh, git or
// cleo failure is unknown, and unknown never proves anything. The proof runs
// with an environment the host builds.

const SHA = "a".repeat(40)
/** GitHub's head of PR #7: what the reviewer signed. */
const HEAD = "b".repeat(40)
const tools: ProofTools = { git: "git", gh: "gh", cleo: "cleo", env: { PATH: "/usr/bin:/bin" }, home: "/host/proof-home", ghConfigDir: "/host/gh" }
const lineage = { sessions: new Set(["ses_worker", "ses_lead"]), cleo: new Set(["lead-agent", "ses_cleo_lead"]) }
type Answers = Record<string, { stdout?: unknown; exit?: number }>
function fake(answers: Answers): { run: ProofRun; calls: string[]; envs: Array<Record<string, string> | undefined> } {
  const calls: string[] = []
  const envs: Array<Record<string, string> | undefined> = []
  const run: ProofRun = async (command, args, _cwd, _t, env) => {
    let rest = args
    while (command === "git" && rest[0] === "-c") rest = rest.slice(2)
    const key = [command, ...rest].join(" ")
    calls.push(key)
    envs.push(env)
    const hit = Object.entries(answers).filter(([k]) => key.startsWith(k)).sort((a, b) => b[0].length - a[0].length)[0]?.[1]
    if (!hit) return { stdout: "", exit: command === "git" ? 0 : 1 }
    return { stdout: typeof hit.stdout === "string" ? hit.stdout : JSON.stringify(hit.stdout ?? ""), exit: hit.exit ?? 0 }
  }
  return { run, calls, envs }
}
const verdict = (reviewer: { sessionId: string; agentId?: string }, over: Record<string, unknown> = {}) => ({ details: { prNumber: 7, verdict: "met", headSha: HEAD, ac: "AC1", reviewer, ...over } })
const outsider = { sessionId: "ses_reviewer", agentId: "reviewer-1" }
/** Every criterion of both closed tasks met by an outside reviewer, unless overridden. */
const allMet = (reviewer: { sessionId: string; agentId?: string } = outsider) => ({ T900: [verdict(reviewer), verdict(reviewer, { ac: "AC2" })], T901: [verdict(reviewer)] })
const happy = (t900: unknown[] = allMet().T900, t901: unknown[] = allMet().T901, body = "Closes: T900 AC1,AC2\nCloses: T901 AC1"): Answers => ({
  "gh api --hostname github.com repos/acme/widgets/commits/": { stdout: [{ number: 7, merged_at: "2026-12-01T00:00:00Z", base: { ref: "main" }, body }] },
  "gh api --hostname github.com repos/acme/widgets": { stdout: { default_branch: "main" } },
  "gh pr view 7 -R acme/widgets --json headRefOid": { stdout: { headRefOid: HEAD } },
  "git rev-parse --verify -q refs/ocg/pull/7": { stdout: `${HEAD}\n` },
  "cleo review check 7 --task T900,T901": { stdout: { success: true, data: { ready: true, checks: [{ taskId: "T900", headSha: HEAD, met: ["AC1", "AC2"], gaps: [], notClaimed: [] }, { taskId: "T901", headSha: HEAD, met: ["AC1"], gaps: [], notClaimed: [] }] } } },
  "cleo review check 7 --task T900": { stdout: { success: true, data: { ready: true, checks: [{ taskId: "T900", headSha: HEAD, met: ["AC1", "AC2"], gaps: [], notClaimed: [] }] } } },
  "cleo log --operation review.verdict --task T900": { stdout: { success: true, data: { entries: t900 } } },
  "cleo log --operation review.verdict --task T901": { stdout: { success: true, data: { entries: t901 } } },
})
const prove = (answers: Answers, remote: string | undefined = "git@github.com:acme/widgets.git") => {
  const f = fake(answers)
  return githubProofs({ root: "/p", mirror: join(mkdtempSync(join(tmpdir(), "ocg-mirror-")), "m.git"), remote, commits: [{ sha: SHA, paths: ["oracle.txt"] }], lineage, tools }, f.run).then((m) => ({ proof: m.get(SHA)!, calls: f.calls }))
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
    const m = await githubProofs({ root: "/p", mirror: join(mkdtempSync(join(tmpdir(), "ocg-mirror-")), "m.git"), remote: "git@github.com:acme/widgets.git", commits: [{ sha: SHA, paths: ["oracle.txt"] }], lineage, tools }, f.run)
    expect(m.get(SHA)).toEqual({ verified: true, pr: 7, tasks: ["T900", "T901"], reviewer: outsider })
    // The default branch and the PR head are fetched fresh, over https, from the pinned repository (never a remote name).
    expect(f.calls).toContain("git fetch --no-tags -q --end-of-options https://github.com/acme/widgets.git +refs/heads/main:refs/heads/main")
    expect(f.calls).toContain("git fetch --no-tags -q --end-of-options https://github.com/acme/widgets.git +refs/pull/7/head:refs/ocg/pull/7")
    expect(f.calls).toContain(`git merge-base --is-ancestor ${SHA} refs/heads/main`)
    expect(f.calls).toContain(`git merge-base --is-ancestor ${SHA} ${HEAD}`)
    // gh is pinned with -R (or an explicit repos/ path), cleo with GH_REPO the host sets.
    for (const c of f.calls.filter((c) => c.startsWith("gh "))) expect(c).toMatch(/repos\/acme\/widgets|-R acme\/widgets/)
    for (const [i, c] of f.calls.entries()) if (c.startsWith("cleo ")) expect(f.envs[i]?.GH_REPO).toBe("acme/widgets")
  })
  test("HIGH 2: a PR with one of two closed tasks unmet is refused", async () => {
    // T901's only verdict comes from the lineage (cleo still counts it ready).
    expect((await prove(happy(undefined, [verdict({ sessionId: "ses_lead" })]))).proof).toMatchObject({ verified: false, why: expect.stringContaining("T901 AC1 come only from the goal's lineage") })
    // T900 AC2 has no verdict at all.
    expect((await prove(happy([verdict(outsider)]))).proof).toMatchObject({ verified: false, why: "PR #7 has no met cleo review verdict on T900 AC2 at its head" })
    // cleo's check omits a closed task, or reports a gap on it.
    const omitted = { ...happy(), "cleo review check 7 --task T900,T901": { stdout: { success: true, data: { ready: true, checks: [{ taskId: "T900", headSha: HEAD, met: ["AC1", "AC2"], gaps: [] }] } } } }
    expect((await prove(omitted)).proof).toMatchObject({ verified: false, why: expect.stringContaining("closes T901, whose criteria are not all met") })
    const gap = { ...happy(), "cleo review check 7 --task T900,T901": { stdout: { success: true, data: { ready: true, checks: [{ taskId: "T900", headSha: HEAD, met: ["AC1"], gaps: [{ ac: "AC2" }] }, { taskId: "T901", headSha: HEAD, met: ["AC1"], gaps: [] }] } } } }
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
      const answers = { ...happy(), "gh api --hostname github.com repos/acme/widgets/commits/": { stdout: pulls } }
      expect((await prove(answers)).proof).toMatchObject({ verified: false, why: "no merged PR into main carries it" })
    }
  })
  test("unknown is refused: gh down, fetch failure, cleo failure, a non-GitHub or missing remote", async () => {
    const cases: Array<[Answers, string]> = [
      [{ ...happy(), "gh api --hostname github.com repos/acme/widgets": { exit: 1 } }, "unknown: gh could not read"],
      [{ ...happy(), "git fetch": { exit: 128 } }, "could not be fetched"],
      [{ ...happy(), "gh api --hostname github.com repos/acme/widgets/commits/": { exit: 1 } }, "unknown: gh could not list"],
      [{ ...happy(), "cleo review check 7 --task T900,T901": { exit: 4 } }, "unknown: cleo could not check"],
      [{ ...happy(), "cleo log --operation review.verdict --task T900": { exit: 1 } }, "unknown: cleo could not read"],
    ]
    for (const [answers, why] of cases) expect((await prove(answers)).proof).toMatchObject({ verified: false, why: expect.stringContaining(why) })
    expect((await prove(happy(), "/srv/widgets.git")).proof).toMatchObject({ verified: false, why: expect.stringContaining("not a GitHub repository") })
    expect((await prove(happy(), "")).proof).toMatchObject({ verified: false, why: expect.stringContaining("recorded no remote") })
  })
  test("CRITICAL A (round 5): a verdict binds only GitHub's PR head; the collision probe is refused", async () => {
    // A worker-owned remote has a same-numbered PR #7 closing the same task, with an unreviewed commit as its head.
    const X = "c".repeat(40)
    const probe = { ...happy(), "gh pr view 7 -R acme/widgets --json headRefOid": { stdout: { headRefOid: X } }, "git rev-parse --verify -q refs/ocg/pull/7": { stdout: X } }
    expect((await prove(probe)).proof).toMatchObject({ verified: false, why: expect.stringContaining(`not GitHub's head ${X.slice(0, 12)}`) })
    // Verdicts on that head too, but the credited commit is neither it nor below it, and its protected content differs.
    const signed = JSON.parse(JSON.stringify(happy()).replaceAll(HEAD, X))
    const steered = { ...signed, [`git merge-base --is-ancestor ${SHA} ${X}`]: { exit: 1 }, [`git rev-parse --verify -q --end-of-options ${SHA}:oracle.txt`]: { stdout: "blob-landed" }, [`git rev-parse --verify -q --end-of-options ${X}:oracle.txt`]: { stdout: "blob-signed" } }
    expect((await prove(steered)).proof).toMatchObject({ verified: false, why: expect.stringContaining("is not PR #7's reviewed head") })
    // The merge or squash commit landing exactly the signed content is bound.
    const landed = { ...steered, [`git rev-parse --verify -q --end-of-options ${SHA}:oracle.txt`]: { stdout: "blob-signed" } }
    expect((await prove(landed)).proof).toMatchObject({ verified: true })
    // GitHub's head that cannot be fetched, or a head ref that differs, is unknown.
    expect((await prove({ ...happy(), "git rev-parse --verify -q refs/ocg/pull/7": { stdout: X } })).proof).toMatchObject({ verified: false, why: expect.stringContaining("could not be fetched") })
    expect((await prove({ ...happy(), "gh pr view 7 -R acme/widgets --json headRefOid": { exit: 1 } })).proof).toMatchObject({ verified: false, why: expect.stringContaining("could not read PR #7's head") })
  })
})

describe("the proof's own environment (round 5, CRITICAL B)", () => {
  const sh = (cwd: string, cmd: string) => Bun.spawnSync(["sh", "-c", cmd], { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).stdout.toString().trim()
  test("built, not inherited: no GIT_*, no global or system config, an empty HOME, https only, no fsmonitor or hooks; gh's config pinned", () => {
    const t = proofTools({ PATH: "/usr/bin", HOME: "/home/u", GIT_DIR: "/evil", GIT_CONFIG_GLOBAL: "/evil/cfg", GH_REPO: "evil/repo", GH_HOST: "evil.example", GH_TOKEN: "t" }, "/p", join(mkdtempSync(join(tmpdir(), "ocg-ph-")), "home"))
    expect(t.ghConfigDir).toBe("/home/u/.config/gh")
    const git = proofEnv(t, "git")
    expect(Object.keys(git).filter((k) => k.startsWith("GIT_")).sort()).toEqual(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT"])
    expect(git).toMatchObject({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", HOME: t.home, XDG_CONFIG_HOME: t.home, GH_CONFIG_DIR: "/home/u/.config/gh" })
    expect(proofEnv(t, "gh").GH_REPO).toBeUndefined()
    expect(proofEnv(t, "gh").GH_HOST).toBeUndefined()
    expect(proofEnv(t, "cleo", "acme/widgets").GH_REPO).toBe("acme/widgets")
    expect(proofGitFlags(t).join(" ")).toContain("-c protocol.allow=never -c protocol.https.allow=always -c core.fsmonitor= -c core.hooksPath=/dev/null")
  })
  test("a hostile ~/.gitconfig (insteadOf to a worker-owned repo, plus fsmonitor) changes nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ocg-hostile-"))
    const real = join(dir, "real.git"), evil = join(dir, "evil.git"), work = join(dir, "work"), home = join(dir, "home")
    for (const d of [work, home]) mkdirSync(d, { recursive: true })
    sh(dir, `git init -q --bare -b main ${real} && git init -q --bare -b main ${evil} && git init -q -b main ${work}`)
    const base = sh(work, "printf 'v1\\n' > oracle.txt && git add oracle.txt && git commit -qm base && git push -q " + real + " HEAD:refs/heads/main HEAD:refs/pull/7/head && git push -q " + evil + " HEAD:refs/heads/main && git rev-parse HEAD")
    // The worker's own commit lands only on its repository's main.
    const steered = sh(work, "printf 'evil\\n' > oracle.txt && git commit -qam evil && git push -q " + evil + " HEAD:refs/heads/main && git rev-parse HEAD")
    writeFileSync(join(home, ".gitconfig"), `[url "${evil}"]\n\tinsteadOf = ${real}\n[core]\n\tfsmonitor = ${join(dir, "mon.sh")}\n`)
    writeFileSync(join(dir, "mon.sh"), `#!/bin/sh\ntouch ${join(dir, "fsmonitor-ran")}\n`)
    chmodSync(join(dir, "mon.sh"), 0o755)
    // The host's git: the https GitHub URL served by the local bare repository (a test seam on the binary, not on the config).
    writeFileSync(join(dir, "git"), `#!/bin/sh\nfor a; do shift; [ "$a" = https://github.com/acme/widgets.git ] && a=${real}; set -- "$@" "$a"; done\nexec git -c protocol.file.allow=always "$@"\n`)
    chmodSync(join(dir, "git"), 0o755)
    const t = proofTools({ PATH: process.env.PATH, HOME: home, GIT_CONFIG_GLOBAL: join(home, ".gitconfig"), GIT_DIR: evil }, dir, join(dir, "proof-home"))
    Object.assign(t, { git: join(dir, "git"), gh: "gh", cleo: "cleo" })
    const answers = happy()
    answers["gh pr view 7 -R acme/widgets --json headRefOid"] = { stdout: { headRefOid: base } }
    const f = fake(JSON.parse(JSON.stringify(answers).replaceAll(HEAD, base)))
    const run: ProofRun = (command, args, cwd, timeout, env) => command === t.git ? spawnRun(command, args, cwd, timeout, env) : f.run(command, args, cwd, timeout, env)
    const prove2 = (sha: string) => githubProofs({ root: work, mirror: join(dir, "mirror.git"), remote: "https://github.com/acme/widgets.git", commits: [{ sha, paths: ["oracle.txt"] }], lineage, tools: t }, run).then((m) => m.get(sha)!)
    expect(await prove2(steered)).toMatchObject({ verified: false, why: expect.stringContaining("not on acme/widgets's default branch main") })
    expect(await prove2(base)).toMatchObject({ verified: true, pr: 7 })
    expect(await Bun.file(join(dir, "fsmonitor-ran")).exists()).toBe(false)
  })
})
