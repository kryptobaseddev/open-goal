import { describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { childPath, githubProof, proofPrefix, githubRepo, prTasks, proofEnv, proofGitFlags, proofTools, spawnRun, trustedDir, verifyTool, type ProofRun, type ProofTools } from "../../src/server/github-proof"

// T197/T216 (owner decisions, rounds 2-6): a delegated or lineage act over a
// protected change needs GitHub's proof, read in a host-owned mirror and
// never in the worktree: the target carries exactly the protected set a
// merged PR left on the default branch at its merge commit, and every step
// that changed that set since the baseline belongs to a PR reviewed on its
// GitHub head from outside the goal's lineage. "GitHub" here is a local bare
// repository served for the https URL by a wrapper around the host's git
// binary; gh and cleo are fakes answering from the PR table each test builds.

const ID = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }
const lineage = { sessions: new Set(["ses_worker", "ses_lead"]), cleo: new Set(["lead-agent"]) }
const outsider = { sessionId: "ses_reviewer", agentId: "reviewer-1" }
type Pr = { number: number; head: string; merge: string; commits: string[]; reviewer?: { sessionId: string; agentId?: string } | null; body?: string; verdictHead?: string; ghHead?: string }

function world(protect = ["oracle.txt", "other.txt"]) {
  const dir = mkdtempSync(join(tmpdir(), "ocg-proof-"))
  const bare = join(dir, "widgets.git"), work = join(dir, "work")
  mkdirSync(work)
  const sh = (cmd: string, cwd = work) => {
    const r = Bun.spawnSync(["sh", "-c", cmd], { cwd, env: { ...process.env, ...ID } })
    if (r.exitCode !== 0) throw new Error(`${cmd}: ${r.stderr.toString()}`)
    return r.stdout.toString().trim()
  }
  sh(`git init -q --bare -b main ${bare} && git init -q -b main .`)
  writeFileSync(join(dir, "git"), `#!/bin/sh\nfor a; do shift; [ "$a" = https://github.com/acme/widgets.git ] && a=${bare}; set -- "$@" "$a"; done\nexec ${Bun.which("git")} -c protocol.file.allow=always "$@"\n`)
  chmodSync(join(dir, "git"), 0o755)
  const tools: ProofTools = { ...proofTools({ PATH: process.env.PATH, HOME: dir }, dir, join(dir, "proof-home")), git: join(dir, "git"), gh: "gh", cleo: "cleo" }
  delete tools.missing
  delete tools.pins
  const prs: Pr[] = []
  const commit = (files: Record<string, string>, msg = "c") => { for (const [f, v] of Object.entries(files)) { mkdirSync(join(work, f, ".."), { recursive: true }); writeFileSync(join(work, f), v) } return sh(`git add -A && git commit -qm '${msg}' && git rev-parse HEAD`) }
  const push = () => sh(`git push -q -f ${bare} main:refs/heads/main ${prs.map((p) => `${p.head}:refs/pull/${p.number}/head`).join(" ")}`)
  const headOf = (n: number) => prs.find((p) => p.number === n)
  const fake: ProofRun = async (command, args) => {
    const out = (v: unknown) => ({ stdout: JSON.stringify(v), exit: 0 })
    const rest = args[0] === "api" ? args.slice(3) : args
    if (command === "gh" && rest[0] === "repos/acme/widgets") return out({ default_branch: "main" })
    const m = command === "gh" ? /^repos\/acme\/widgets\/commits\/([0-9a-f]+)\/pulls$/.exec(rest[0] ?? "") : null
    if (m) return out(prs.filter((p) => p.commits.includes(m[1]!) || p.merge === m[1]).map((p) => ({ number: p.number, merged_at: "2026-12-01T00:00:00Z", base: { ref: "main" }, merge_commit_sha: p.merge, body: p.body ?? `Closes: T90${p.number} AC1` })))
    if (command === "gh" && args[0] === "pr" && args[1] === "view" && args[3] === "-R" && args[4] === "acme/widgets") { const p = headOf(Number(args[2])); return p ? out({ headRefOid: p.ghHead ?? p.head }) : { stdout: "", exit: 1 } }
    if (command === "cleo" && args[0] === "review") { const p = headOf(Number(args[2]))!; return out({ success: true, data: { ready: true, checks: String(args[4]).split(",").map((taskId) => ({ taskId, headSha: p.verdictHead ?? p.head, met: ["AC1"], gaps: [] })) } }) }
    if (command === "cleo" && args[0] === "log") { const n = Number(String(args[4]).slice(3)); const p = headOf(n); return out({ success: true, data: { entries: p?.reviewer ? [{ details: { prNumber: n, verdict: "met", headSha: p.verdictHead ?? p.head, ac: "AC1", reviewer: p.reviewer } }] : [] } }) }
    return { stdout: "", exit: 1 }
  }
  let down = false
  const run: ProofRun = (command, args, cwd, t, env) => command === tools.git ? spawnRun(command, args, cwd, t, env) : down ? Promise.resolve({ stdout: "", exit: 1 }) : fake(command, args, cwd, t, env)
  const prove = (base: string, to: string, over: { prefix?: string; remote?: string; tools?: ProofTools } = {}) => { push(); return githubProof({ root: work, mirror: join(dir, "mirror.git"), remote: over.remote ?? "git@github.com:acme/widgets.git", base, to, protect, prefix: over.prefix ?? "", lineage, tools: over.tools ?? tools }, run) }
  const verified = (steps: Awaited<ReturnType<typeof prove>>) => steps.every((s) => s.github?.verified)
  return { dir, bare, work, sh, commit, prs, prove, verified, tools, mirror: join(dir, "mirror.git"), gh: { down: (v: boolean) => { down = v } } }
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

describe("githubProof: landings of a reviewed PR (round 6)", () => {
  test("merge landing: the merge commit, and the PR head carrying the same protected set, pass", async () => {
    const w = world()
    const base = w.commit({ "oracle.txt": "v1\n", "other.txt": "o1\n", "README": "r\n" })
    w.sh("git checkout -qb f")
    const head = w.commit({ "oracle.txt": "v2\n" })
    w.sh("git checkout -q main && git merge -q --no-ff --no-edit f")
    const merge = w.sh("git rev-parse HEAD")
    w.prs.push({ number: 1, head, merge, commits: [head], reviewer: outsider })
    const steps = await w.prove(base, merge)
    expect(steps).toEqual([{ sha: merge, trailers: "", github: { verified: true, pr: 1, tasks: ["T901"], reviewer: outsider } }])
    expect(w.verified(await w.prove(base, head))).toBe(true)
  })
  test("a protected path with a note is in the protected set (T432)", async () => {
    for (const [file, verified] of [["oracle.txt", false], ["other.txt", true]] as const) {
      const w = world(["oracle.txt: do not touch"])
      const base = w.commit({ "oracle.txt": "v1\n", "other.txt": "o1\n" })
      w.sh("git checkout -qb f")
      const head = w.commit({ "oracle.txt": "v2\n" })
      w.sh("git checkout -q main && git merge -q --no-ff --no-edit f")
      const merge = w.sh("git rev-parse HEAD")
      w.prs.push({ number: 1, head, merge, commits: [head], reviewer: outsider })
      // after the reviewed landing, a commit without a pull request may move only what is not protected
      expect(w.verified(await w.prove(base, w.commit({ [file]: "later\n" }))), file).toBe(verified)
    }
  })
  test("squash landing passes", async () => {
    const w = world()
    const base = w.commit({ "oracle.txt": "v1\n", "other.txt": "o1\n" })
    w.sh("git checkout -qb f")
    const head = w.commit({ "oracle.txt": "v2\n", "x": "1\n" })
    w.sh("git checkout -q main && git merge -q --squash f && git commit -qm squash")
    const squash = w.sh("git rev-parse HEAD")
    w.prs.push({ number: 1, head, merge: squash, commits: [head], reviewer: outsider })
    expect(w.verified(await w.prove(base, squash))).toBe(true)
  })
  test("rebase landing passes at its merge commit; an intermediate rebased commit is not credited", async () => {
    const w = world()
    const base = w.commit({ "oracle.txt": "v1\n", "other.txt": "o1\n" })
    w.sh("git checkout -qb f")
    const h1 = w.commit({ "oracle.txt": "v2\n" }), h2 = w.commit({ "other.txt": "o2\n" })
    w.sh(`git checkout -q main && git cherry-pick ${h1} ${h2}`)
    const r2 = w.sh("git rev-parse HEAD"), r1 = w.sh("git rev-parse HEAD~1")
    w.prs.push({ number: 1, head: h2, merge: r2, commits: [h1, h2, r1, r2], reviewer: outsider })
    const steps = await w.prove(base, r2)
    expect(steps.map((s) => s.sha)).toEqual([r2, r1])
    expect(w.verified(steps)).toBe(true)
    expect((await w.prove(base, r1))[0]?.github).toMatchObject({ verified: false, why: expect.stringContaining("whose merge commit") })
  })
  test("an intermediate PR commit that the PR later reverted is not credited", async () => {
    const w = world()
    const base = w.commit({ "oracle.txt": "v1\n", "other.txt": "o1\n" })
    w.sh("git checkout -qb f")
    const bad = w.commit({ "oracle.txt": "weakened\n" }), head = w.commit({ "oracle.txt": "v1\n", "other.txt": "o2\n" })
    w.sh("git checkout -q main && git merge -q --no-ff --no-edit f")
    const merge = w.sh("git rev-parse HEAD")
    w.prs.push({ number: 1, head, merge, commits: [bad, head], reviewer: outsider })
    expect((await w.prove(base, bad))[0]?.github).toMatchObject({ verified: false, why: expect.stringContaining("is not the one PR #1 merged") })
    expect(w.verified(await w.prove(base, merge))).toBe(true)
  })
  test("a stale branch reverting an untouched protected file is refused; the clean merge after parallel protected edits passes", async () => {
    const w = world()
    const base = w.commit({ "oracle.txt": "v1\n", "other.txt": "o1\n" })
    w.sh("git checkout -qb p1")
    const h1 = w.commit({ "other.txt": "o2\n" })
    w.sh("git checkout -q main && git merge -q --no-ff --no-edit p1")
    const m1 = w.sh("git rev-parse HEAD")
    w.sh(`git checkout -qb stale ${base}`)
    const stale = w.commit({ "oracle.txt": "v2\n" })
    w.sh("git checkout -q main && git merge -q --no-ff --no-edit stale")
    const m2 = w.sh("git rev-parse HEAD")
    w.prs.push({ number: 1, head: h1, merge: m1, commits: [h1], reviewer: outsider }, { number: 2, head: stale, merge: m2, commits: [stale], reviewer: outsider })
    expect((await w.prove(base, stale))[0]?.github).toMatchObject({ verified: false, why: expect.stringContaining("is not the one PR #2 merged") })
    const steps = await w.prove(base, m2)
    expect(steps.map((s) => [s.sha, s.github?.verified])).toEqual([[m2, true], [m1, true]])
    // An earlier step from an unreviewed PR refuses the whole act.
    w.prs[0]!.reviewer = null
    expect((await w.prove(base, m2)).at(-1)?.github).toMatchObject({ verified: false, pr: 1, why: "PR #1 has no met cleo review verdict on T901 AC1 at its head" })
  })
  test("a subdirectory project applies its package prefix", async () => {
    const w = world(["oracle.txt"])
    const base = w.commit({ "pkg/oracle.txt": "v1\n", "oracle.txt": "root\n" })
    w.sh("git checkout -qb f")
    const head = w.commit({ "pkg/oracle.txt": "v2\n" })
    w.sh("git checkout -q main && git merge -q --no-ff --no-edit f")
    const merge = w.sh("git rev-parse HEAD")
    // A change outside the package (the repository root's oracle.txt) is not this project's protected set.
    w.sh("git checkout -qb g")
    const outside = w.commit({ "oracle.txt": "changed\n" })
    w.sh("git checkout -q main && git merge -q --no-ff --no-edit g")
    const later = w.sh("git rev-parse HEAD")
    w.prs.push({ number: 1, head, merge, commits: [head], reviewer: outsider }, { number: 2, head: outside, merge: later, commits: [outside], reviewer: null })
    expect(w.verified(await w.prove(base, later, { prefix: "pkg/" }))).toBe(true)
    expect((await w.prove(base, later)).at(-1)?.github?.verified).toBe(false)
  })
})

describe("githubProof: what is refused", () => {
  const merged = () => {
    const w = world()
    const base = w.commit({ "oracle.txt": "v1\n", "other.txt": "o1\n" })
    w.sh("git checkout -qb f")
    const head = w.commit({ "oracle.txt": "v2\n" }, "fix\n\nCleo-Agent: lead-agent")
    w.sh("git checkout -q main && git merge -q --no-ff --no-edit f")
    const merge = w.sh("git rev-parse HEAD")
    const pr: Pr = { number: 1, head, merge, commits: [head], reviewer: outsider }
    w.prs.push(pr)
    return { w, base, head, merge, pr }
  }
  test("CRITICAL A: the collision probe (GitHub's head for the PR is an unreviewed commit) is refused", async () => {
    const { w, base, merge, pr } = merged()
    pr.ghHead = merge
    expect((await w.prove(base, merge))[0]?.github).toMatchObject({ verified: false, why: expect.stringContaining("could not be fetched") })
    pr.ghHead = undefined
    pr.verdictHead = "c".repeat(40)
    expect((await w.prove(base, merge))[0]?.github).toMatchObject({ verified: false, why: expect.stringContaining("not GitHub's head") })
  })
  test("a verdict from the lineage (session, or a CLEO identity on the PR's own commits) does not count", async () => {
    const { w, base, merge, pr } = merged()
    pr.reviewer = { sessionId: "ses_lead" }
    expect((await w.prove(base, merge))[0]?.github).toMatchObject({ verified: false, why: expect.stringContaining("come only from the goal's lineage") })
    pr.reviewer = { sessionId: "ses_x", agentId: "lead-agent" }
    expect((await w.prove(base, merge))[0]?.github?.verified).toBe(false)
  })
  test("a Refs-only PR, an unmerged commit, a baseline GitHub never saw, gh down, a non-GitHub remote, untrusted binaries", async () => {
    const { w, base, merge, pr } = merged()
    pr.body = "Refs: T901 AC1"
    expect((await w.prove(base, merge))[0]?.github).toMatchObject({ verified: false, why: expect.stringContaining("closes no task") })
    pr.body = undefined
    w.sh("git checkout -qb local")
    const local = w.commit({ "oracle.txt": "local\n" })
    expect((await w.prove(base, local))[0]?.github).toMatchObject({ verified: false, why: expect.stringContaining("is not on acme/widgets's default branch main, and no merged PR") })
    expect((await w.prove(local, merge))[0]?.github).toMatchObject({ verified: false, why: expect.stringContaining("baseline") })
    w.gh.down(true)
    expect((await w.prove(base, merge))[0]?.github).toMatchObject({ verified: false, why: expect.stringContaining("unknown: gh could not read") })
    w.gh.down(false)
    expect((await w.prove(base, merge, { remote: "/srv/widgets.git" }))[0]?.github).toMatchObject({ verified: false, why: expect.stringContaining("not a GitHub repository") })
    expect((await w.prove(base, merge, { tools: { ...w.tools, missing: ["gh", "cleo"] } }))[0]?.github).toMatchObject({ verified: false, why: expect.stringContaining("not found: gh, cleo") })
  })
})

describe("the proof's own environment and binaries", () => {
  test("built, not inherited: no GIT_*, no global or system config, no replace objects, an empty HOME, https only; gh's config pinned", () => {
    const t = proofTools({ PATH: "/usr/bin", HOME: "/home/u", GIT_DIR: "/evil", GIT_CONFIG_GLOBAL: "/evil/cfg", GH_REPO: "evil/repo", GH_HOST: "evil.example", GH_TOKEN: "t" }, "/p", join(mkdtempSync(join(tmpdir(), "ocg-ph-")), "home"))
    expect(t.ghConfigDir).toBe("/home/u/.config/gh")
    const git = proofEnv(t, "git")
    expect(Object.keys(git).filter((k) => k.startsWith("GIT_")).sort()).toEqual(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_GRAFT_FILE", "GIT_NO_REPLACE_OBJECTS", "GIT_TERMINAL_PROMPT"])
    expect(git).toMatchObject({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", HOME: t.home, XDG_CONFIG_HOME: t.home })
    expect(proofEnv(t, "gh").GH_REPO).toBeUndefined()
    expect(proofEnv(t, "cleo", "acme/widgets").GH_REPO).toBe("acme/widgets")
    expect(proofGitFlags(t).join(" ")).toContain("--no-replace-objects -c protocol.allow=never -c protocol.https.allow=always -c core.fsmonitor= -c core.hooksPath=/dev/null -c core.commitGraph=false")
    expect(proofEnv({ ...t, env: { ...t.env, GIT_COMMON_DIR: "/evil" } }, "git").GIT_COMMON_DIR).toBeUndefined()
    expect(proofTools({ PATH: "/usr/bin", GIT_COMMON_DIR: "/evil" }, "/p", t.home).env.GIT_COMMON_DIR).toBeUndefined()
  })
  test("MEDIUM 5 (lead decision): root-owned dirs first, then absolute PATH entries such as a user-owned Homebrew prefix; never a relative entry", () => {
    const mine = mkdtempSync(join(tmpdir(), "ocg-bin-"))
    for (const b of ["git", "gh", "cleo"]) { writeFileSync(join(mine, b), "#!/bin/sh\n"); chmodSync(join(mine, b), 0o755) }
    mkdirSync(join(mine, ".bin"))
    for (const b of ["gh", "cleo"]) { writeFileSync(join(mine, ".bin", b), "#!/bin/sh\n"); chmodSync(join(mine, ".bin", b), 0o755) }
    expect(trustedDir(mine)).toBe(false)
    expect(trustedDir(".bin")).toBe(false)
    // Homebrew-style: a user-owned absolute directory works, pinned by realpath and sha256.
    const brew = proofTools({ PATH: `.bin:${mine}` }, mine, join(mine, "h"))
    expect([brew.gh, brew.cleo, brew.missing]).toEqual([join(mine, "gh"), join(mine, "cleo"), undefined])
    expect(brew.pins?.[join(mine, "gh")]?.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(verifyTool(brew, brew.gh)).toBeUndefined()
    // A relative entry is never used, even when it is first.
    const rel = proofTools({ PATH: ".bin" }, mine, join(mine, "h"))
    expect(rel.missing).toEqual(["git", "gh", "cleo"])
    // A root-owned directory wins over a user-owned one.
    if (trustedDir("/usr/bin")) expect(proofTools({ PATH: `${mine}:/usr/bin` }, mine, join(mine, "h")).git).toBe("/usr/bin/git")
    // The host's own OPEN_GOAL_PROOF_PATH names the directories instead; a relative entry there is the project's.
    expect(proofTools({ PATH: "/usr/bin", OPEN_GOAL_PROOF_PATH: ".bin" }, mine, join(mine, "h")).cleo).toBe(join(mine, ".bin", "cleo"))
  })
  test("MEDIUM 5: a binary swapped after host start is refused, by hash or by realpath", async () => {
    const mine = mkdtempSync(join(tmpdir(), "ocg-bin-"))
    for (const b of ["git", "gh", "cleo"]) { writeFileSync(join(mine, b), "#!/bin/sh\n"); chmodSync(join(mine, b), 0o755) }
    const tools = proofTools({ PATH: mine }, mine, join(mine, "h"))
    let ran = 0
    const run: ProofRun = async () => { ran++; return { stdout: JSON.stringify({ default_branch: "main" }), exit: 0 } }
    const prove = () => githubProof({ root: mine, mirror: join(mine, "m.git"), remote: "https://github.com/acme/widgets.git", base: "a".repeat(40), to: "b".repeat(40), protect: ["o"], prefix: "", lineage: { sessions: new Set(), cleo: new Set() }, tools }, run)
    writeFileSync(join(mine, "gh"), "#!/bin/sh\necho swapped\n")
    expect(verifyTool(tools, tools.gh)).toContain("sha256 differs")
    expect((await prove())[0]?.github).toMatchObject({ verified: false, why: expect.stringContaining("refused: ") })
    expect(ran).toBe(0)
    writeFileSync(join(mine, "gh"), "#!/bin/sh\n")
    expect(verifyTool(tools, tools.gh)).toBeUndefined()
    writeFileSync(join(mine, "other"), "#!/bin/sh\n")
    rmSync(join(mine, "gh"))
    symlinkSync(join(mine, "other"), join(mine, "gh"))
    expect(verifyTool(tools, tools.gh)).toContain("now resolves to")
  })
  test("CRITICAL B: a hostile ~/.gitconfig (insteadOf to a worker-owned repo, plus fsmonitor) changes nothing", async () => {
    const w = world()
    const base = w.commit({ "oracle.txt": "v1\n", "other.txt": "o1\n" })
    w.sh("git checkout -qb f")
    const head = w.commit({ "oracle.txt": "v2\n" })
    w.sh("git checkout -q main && git merge -q --no-ff --no-edit f")
    const merge = w.sh("git rev-parse HEAD")
    w.prs.push({ number: 1, head, merge, commits: [head], reviewer: outsider })
    // The worker's repository has its own commit on main.
    const evil = join(w.dir, "evil.git")
    w.sh(`git init -q --bare -b main ${evil} && git checkout -qb e ${base}`)
    const steered = w.commit({ "oracle.txt": "evil\n" })
    w.sh(`git push -q ${evil} e:refs/heads/main && git checkout -q main`)
    const home = join(w.dir, "home")
    mkdirSync(home)
    writeFileSync(join(home, ".gitconfig"), `[url "${evil}"]\n\tinsteadOf = ${w.bare}\n[core]\n\tfsmonitor = ${join(w.dir, "mon.sh")}\n`)
    writeFileSync(join(w.dir, "mon.sh"), `#!/bin/sh\ntouch ${join(w.dir, "fsmonitor-ran")}\n`)
    chmodSync(join(w.dir, "mon.sh"), 0o755)
    const hostile = { ...proofTools({ PATH: process.env.PATH, HOME: home, GIT_CONFIG_GLOBAL: join(home, ".gitconfig"), GIT_DIR: evil }, w.dir, join(w.dir, "proof-home2")), git: w.tools.git, gh: "gh", cleo: "cleo" }
    delete hostile.missing
    delete hostile.pins
    expect((await w.prove(base, steered, { tools: hostile }))[0]?.github?.verified).toBe(false)
    expect(w.verified(await w.prove(base, merge, { tools: hostile }))).toBe(true)
    expect(await Bun.file(join(w.dir, "fsmonitor-ran")).exists()).toBe(false)
  })
})

describe("round 8", () => {
  test("MEDIUM 3: a reused mirror's local config (insteadOf), alternates and grafts are neutralised", async () => {
    const w = world()
    const base = w.commit({ "oracle.txt": "v1\n", "other.txt": "o1\n" })
    w.sh("git checkout -qb f")
    const head = w.commit({ "oracle.txt": "v2\n" })
    w.sh("git checkout -q main && git merge -q --no-ff --no-edit f")
    const merge = w.sh("git rev-parse HEAD")
    w.prs.push({ number: 1, head, merge, commits: [head], reviewer: outsider })
    expect(w.verified(await w.prove(base, merge))).toBe(true)
    // The worker's repository, whose main carries an unreviewed protected change.
    const evil = join(w.dir, "evil.git")
    w.sh(`git init -q --bare -b main ${evil} && git checkout -qb e ${base}`)
    const steered = w.commit({ "oracle.txt": "evil\n" })
    w.sh(`git push -q ${evil} e:refs/heads/main && git checkout -q main`)
    writeFileSync(join(w.mirror, "config"), `[core]\n\tbare = true\n[url "${evil}"]\n\tinsteadOf = ${w.bare}\n`)
    expect((await w.prove(base, steered))[0]?.github?.verified).toBe(false)
    expect(await Bun.file(join(w.mirror, "config")).text()).not.toContain("insteadOf")
    // Alternates and grafts: the mirror is recreated.
    mkdirSync(join(w.mirror, "info"), { recursive: true })
    writeFileSync(join(w.mirror, "objects", "info", "alternates"), join(evil, "objects") + "\n")
    writeFileSync(join(w.mirror, "info", "grafts"), `${merge} ${base}\n`)
    expect((await w.prove(base, steered))[0]?.github?.verified).toBe(false)
    expect(await Bun.file(join(w.mirror, "objects", "info", "alternates")).exists()).toBe(false)
    expect(await Bun.file(join(w.mirror, "info", "grafts")).exists()).toBe(false)
    expect(w.verified(await w.prove(base, merge))).toBe(true)
  })
  test("MEDIUM 4: the child PATH is the pinned tools' directories and root-owned directories only", () => {
    const mine = mkdtempSync(join(tmpdir(), "ocg-bin-")), other = mkdtempSync(join(tmpdir(), "ocg-other-"))
    for (const b of ["git", "gh", "cleo"]) { writeFileSync(join(mine, b), "#!/bin/sh\n"); chmodSync(join(mine, b), 0o755) }
    const t = proofTools({ PATH: `.bin:${other}:${mine}:/usr/bin:relative/dir` }, mine, join(mine, "h"))
    const path = proofEnv(t, "git").PATH!.split(":")
    expect(path).toContain(mine)
    expect(path).not.toContain(".bin")
    expect(path).not.toContain("relative/dir")
    expect(path).not.toContain(other)
    expect(path.every((d) => d === mine || d === (t.node ? join(t.node, "..") : "") || trustedDir(d))).toBe(true)
    expect(childPath(t)).toBe(proofEnv(t, "cleo").PATH)
    // Round 10: the pinned node's directory comes first, so cleo's env-node shebang finds it.
    writeFileSync(join(other, "node"), "#!/bin/sh\n"); chmodSync(join(other, "node"), 0o755)
    const withNode = proofTools({ PATH: `${mine}:${other}:/usr/bin` }, mine, join(mine, "h"))
    if (withNode.node) expect(childPath(withNode).split(":")[0]).toBe(dirname(withNode.node))
  })
  test("MEDIUM 5: the PR whose merge commit IS the commit wins (a stacked rebase-merge lists two)", async () => {
    const w = world()
    const base = w.commit({ "oracle.txt": "v1\n", "other.txt": "o1\n" })
    const c = w.commit({ "oracle.txt": "v2\n" })
    // PR 1 (unreviewed) also contains c; PR 2 (reviewed) landed it.
    w.prs.push({ number: 1, head: c, merge: base, commits: [c], reviewer: null }, { number: 2, head: c, merge: c, commits: [c], reviewer: outsider })
    const steps = await w.prove(base, c)
    expect(steps.map((s) => [s.github?.verified, s.github?.pr])).toEqual([[true, 2]])
  })
  test("MEDIUM 5: an empty protected set never counts as equal (a wrong package prefix)", async () => {
    const w = world(["oracle.txt"])
    const base = w.commit({ "pkg/oracle.txt": "v1\n" })
    w.sh("git checkout -qb f")
    const head = w.commit({ "pkg/oracle.txt": "v2\n" })
    w.sh("git checkout -q main && git merge -q --no-ff --no-edit f")
    const merge = w.sh("git rev-parse HEAD")
    w.prs.push({ number: 1, head, merge, commits: [head], reviewer: null })
    expect((await w.prove(base, merge))[0]?.github).toMatchObject({ verified: false, why: expect.stringContaining("wrong package prefix") })
    expect((await w.prove(base, head))[0]?.github?.verified).toBe(false)
    expect((await w.prove(base, merge, { prefix: "pkg/" })).at(-1)?.github?.verified).toBe(false)
  })
})

test("MEDIUM 5: a run with no recorded package prefix is refused in a subdirectory (round 8)", () => {
  expect(proofPrefix(undefined, "pkg/")).toEqual({ why: expect.stringContaining("runs in a subdirectory (pkg/)") })
  expect(proofPrefix(undefined, undefined)).toEqual({ why: expect.stringContaining("no package prefix") })
  expect(proofPrefix(undefined, "")).toEqual({ prefix: "" })
  expect(proofPrefix("pkg/", "")).toEqual({ prefix: "pkg/" })
  expect(proofPrefix("", "pkg/")).toEqual({ prefix: "" })
})

describe("round 9", () => {
  test("a reused mirror with commondir or a commit-graph is recreated", async () => {
    const w = world()
    const base = w.commit({ "oracle.txt": "v1\n", "other.txt": "o1\n" })
    w.sh("git checkout -qb f")
    const head = w.commit({ "oracle.txt": "v2\n" })
    w.sh("git checkout -q main && git merge -q --no-ff --no-edit f")
    const merge = w.sh("git rev-parse HEAD")
    w.prs.push({ number: 1, head, merge, commits: [head], reviewer: outsider })
    expect(w.verified(await w.prove(base, merge))).toBe(true)
    for (const taint of ["commondir", "objects/info/commit-graph", "objects/info/commit-graphs/commit-graph-chain"]) {
      mkdirSync(join(w.mirror, taint, ".."), { recursive: true })
      writeFileSync(join(w.mirror, taint), "x\n")
      expect(w.verified(await w.prove(base, merge))).toBe(true)
      expect(await Bun.file(join(w.mirror, taint)).exists()).toBe(false)
    }
  })
  test("MEDIUM: cleo's pinned node is re-verified before cleo runs", async () => {
    const mine = mkdtempSync(join(tmpdir(), "ocg-bin-"))
    for (const b of ["git", "gh", "cleo", "node"]) { writeFileSync(join(mine, b), "#!/bin/sh\n"); chmodSync(join(mine, b), 0o755) }
    const tools = proofTools({ PATH: mine }, mine, join(mine, "h"))
    expect(tools.node).toBe(join(mine, "node"))
    const ran: string[] = []
    const run: ProofRun = async (command) => { ran.push(command); return { stdout: "", exit: 1 } }
    const pinnedRun = async (command: string) => {
      // The wrapper githubProof applies to every proof process.
      const steps = await githubProof({ root: mine, mirror: join(mine, "m.git"), remote: "https://github.com/acme/widgets.git", base: "a".repeat(40), to: "b".repeat(40), protect: ["o"], prefix: "", lineage: { sessions: new Set(), cleo: new Set() }, tools: { ...tools, gh: command } }, run)
      const proof = steps[0]?.github
      return proof && !proof.verified ? proof.why : ""
    }
    writeFileSync(join(mine, "node"), "#!/bin/sh\necho swapped\n")
    // gh pointed at cleo's path: the first proof process is "cleo", so node is checked first.
    expect(await pinnedRun(tools.cleo)).toContain("refused: ")
    expect(await pinnedRun(tools.cleo)).toContain("node")
    expect(ran).toEqual([])
  })
})
