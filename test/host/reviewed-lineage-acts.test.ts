import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { goalHost, ledger, newSession, run, script, turnOf, waitStatus } from "./goal.helpers"
import { until } from "./harness"

// T216 — a parent or ancestor may bless or rebase over a protected path when
// the commit is on the default branch and its PR carries a cleo review
// verdict from a session outside the goal's lineage (AC1); without such a
// verdict the lineage act is refused with a message naming the missing review
// (AC2). The same GitHub proof is the only proof a delegated bless takes
// (owner decision, T197). GitHub is a local bare repository served for the
// https URL by a .bin/git wrapper; gh and cleo are fixture scripts answering
// from files the test writes. The host takes all three from
// OPEN_GOAL_PROOF_PATH=.bin (its own environment; round 6), so no PATH entry
// is trusted. A gh failure is
// unknown, and refused. Round 4 (owner decision): a delegated rebase takes the
// same GitHub proof, and nothing else.

const CHILD = (oracle = "oracle.txt", delegate = "") => `schema: goal/v1
id: child
title: Child goal whose lead accepts reviewed oracle changes
intent: {verbatim: the lead accepts an oracle change that was reviewed on GitHub}
outcome: the child idles in review while its lead acts on it
non_goals: [production changes]
criteria:
  - id: C1
    statement: the lead reviewed the child's plan
    check: {kind: human, ask: "Did the lead review the plan?"}
  - id: C2
    statement: one.txt exists
    check: {kind: file, path: one.txt}
protect: ["${oracle}"]
${delegate ? `autonomy: {delegate: ${delegate}}\n` : ""}verification: {mode: host, max_rejections: 1}
`

const GH = `#!/bin/sh
d=$(cd "$(dirname "$0")" && pwd)
[ -f "$d/gh-down" ] && exit 1
[ "$2" = --hostname ] && [ "$3" = github.com ] && { a=$1; shift 3; set -- "$a" "$@"; }
case "$1 $2" in
  "api repos/acme/widgets") echo '{"default_branch":"main"}' ;;
  "api repos/acme/widgets/commits/"*)
    sha=$(printf '%s' "$2" | sed 's#repos/acme/widgets/commits/##; s#/pulls##')
    if [ -f "$d/pulls-$sha.json" ]; then cat "$d/pulls-$sha.json"; else echo '[]'; fi ;;
  "pr view") [ "$4 $5" = "-R acme/widgets" ] && [ -f "$d/head-$3.json" ] && cat "$d/head-$3.json" || exit 1 ;;
  *) echo "fixture gh: unexpected $*" >&2; exit 2 ;;
esac
`
const CLEO = `#!/bin/sh
d=$(cd "$(dirname "$0")" && pwd)
case "$1 $2" in
  "review check") cat "$d/check.json" ;;
  "log --operation") cat "$d/log.json" ;;
  *) echo "fixture cleo: unexpected $*" >&2; exit 2 ;;
esac
`

// The host's git, resolved once at start from PATH: the GitHub https URL is
// served by the local bare repository (a seam on the binary; the proof's own
// git config stays empty).
const GIT = (bare: string) => `#!/bin/sh
real=$(PATH=$(printf %s "$PATH" | sed 's#[^:]*\\.bin:##g') command -v git)
for a; do shift; [ "$a" = https://github.com/acme/widgets.git ] && a='${bare}'; set -- "$@" "$a"; done
exec "$real" -c protocol.file.allow=always "$@"
`

const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }
const git = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", ...args], { cwd, env }).stdout.toString().trim()
const G = "git -c user.name=agent -c user.email=a@a"
type Host = Awaited<ReturnType<typeof goalHost>>
const find = (host: Host, pick: (e: any) => boolean) => until(async () => (await ledger(host, "child")).find(pick), 60000)
  .catch(async (error) => { throw new Error(`${error}; ledger tail: ${JSON.stringify((await ledger(host, "child")).slice(-6)).slice(-2500)}`) })

// T264 (CLEO D001: leads start goals through `cleo goal start`, which runs
// `ocg start`): a goal started by the runtime's bin, with a delegated bless.
const BIN_CHILD = `schema: goal/v1
id: child
title: A goal started through the bin, with a delegated bless
intent: {verbatim: a lead outside the lineage accepts a reviewed oracle change on a run the bin started}
outcome: the delegated bless is judged by the GitHub proof, whoever started the run
non_goals: [production changes]
criteria:
  - id: C1
    statement: one.txt exists
    check: {kind: file, path: one.txt}
protect: ["oracle.txt"]
autonomy: {delegate: [bless]}
verification: {mode: host}
`
const BIN = join(import.meta.dir, "..", "..", "cli", "ocg.ts")
/** The runtime's bin, with the host's own data dir (so it writes the host's record) and its own HOME. */
async function ocg(host: Host, args: string[]) {
  const home = join(host.root, "home")
  const env: Record<string, string | undefined> = { ...(process.env as Record<string, string>), HOME: home, XDG_DATA_HOME: join(host.root, "data"), CLEO_HOOK_PROVIDER: "claude-code" }
  delete env.OCGOAL_LINEAGE // the host's lineage store is the default under its HOME, as for a real call
  const proc = Bun.spawn(["bun", BIN, ...args], { cwd: host.project, stdin: "ignore", stdout: "pipe", stderr: "pipe", env })
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { stdout, stderr, code: Number(code) }
}
/** The host's record for a run, outside the worktree. */
const hostRecord = (host: Host, runId: string): any => {
  const base = join(host.root, "data", "opencode", "open-goal", "delegation")
  const file = existsSync(base) ? readdirSync(base).map((d) => join(base, d, "runs", `${runId}.json`)).find((f) => existsSync(f)) : undefined
  return file ? JSON.parse(readFileSync(file, "utf8")) : undefined
}

async function reviewed(oracle = "oracle.txt", delegate = "") {
  const remote = mkdtempSync(join(tmpdir(), "ocg-remote-"))
  const bare = join(remote, "widgets.git")
  Bun.spawnSync(["git", "init", "--bare", "-q", "-b", "main", bare])
  const io: { target?: Record<string, unknown>; arg?: string; action?: string; commit?: string; cmd?: string; head?: string } = {}
  const worker = script((req, turn) => {
    const all = JSON.stringify(req.messages)
    if (turn.trigger.includes("goal started") && turn.results === 0) {
      if (/<goal_contract id=\\?"child/.test(all)) return { toolCalls: [{ name: "goal_claim", args: { summary: "child asks for review", evidence: { C1: "lead reviews", C2: "one.txt" } } }] }
      return { toolCalls: [{ name: "goal_wait", args: { seconds: 900, reason: "idle" } }] }
    }
    if (turn.trigger.includes("ACT_NOW") && turn.results === 0)
      return { toolCalls: [{ name: "goal_manage", args: { action: io.action, target: io.target, ...(io.arg ? { arg: io.arg } : {}), ...(io.commit ? { commit: io.commit } : {}) } }] }
    if (turn.trigger.includes("SHELL_NOW") && turn.results === 0) return { toolCalls: [{ name: "shell", args: { command: io.cmd } }] }
    return { text: "Nothing else to do." }
  })
  const host = await goalHost(worker, { ".opencode/goals/child/goal.yaml": CHILD(oracle, delegate), "one.txt": "one\n", [oracle]: "v1\n", ".bin/gh": GH, ".bin/cleo": CLEO, ".bin/git": GIT(bare) },
    { env: { PATH: `.bin:${process.env.PATH}`, OPEN_GOAL_PROOF_PATH: ".bin" }, executable: [".bin/gh", ".bin/cleo", ".bin/git"] })
  // The run records its origin when it starts; only that repository can prove a commit.
  git(host.project, "remote", "add", "origin", "https://github.com/acme/widgets.git")
  const lead = await newSession(host)
  await host.client.session.command({ sessionID: lead, name: "goal", text: "start child fresh" } as any)
  const started = await waitStatus(host, ["needs_review"], 60000, "child")
  await find(host, (e) => e.type === "decision-form-asked")
  await until(() => host.fixture.requests.some((r) => JSON.stringify(r.messages).includes("goal-decision")) || undefined, 30000)
  const target = { key: `live:child:${started.runId}`, lock: started.lock, runId: started.runId, sessionID: started.sessionID }
  let n = 0
  const bin = (name: string, body: unknown) => writeFileSync(join(host.project, ".bin", name), typeof body === "string" ? body : JSON.stringify(body))
  return {
    host, lead, started, remote, bin,
    head: () => git(host.project, "rev-parse", "HEAD"),
    /** The lead commits a protected change; GitHub's main holds only the baseline. */
    commitOracle: async (trailer = "") => {
      io.cmd = `printf 'v2 reviewed\\n' > '${oracle}' && ${G} commit -qam "oracle fix"${trailer ? ` -m '${trailer}'` : ""}`
      const trigger = `SHELL_NOW ${++n}`
      await host.client.session.prompt({ sessionID: lead, text: trigger } as any)
      await until(() => host.fixture.requests.some((r) => JSON.stringify(r.messages).includes(trigger) && turnOf(r).results > 0) || undefined, 60000)
      Bun.spawnSync(["git", "push", "-q", bare, `${started.base.commit}:refs/heads/main`], { cwd: host.project, env })
      return git(host.project, "rev-parse", "HEAD")
    },
    /** That commit lands on GitHub's main through PR #7. */
    publish: (sha: string) => {
      Bun.spawnSync(["git", "push", "-q", bare, `${sha}:refs/heads/main`, `${sha}:refs/pull/7/head`], { cwd: host.project, env })
      io.head = sha
      bin("head-7.json", { headRefOid: sha })
      bin(`pulls-${sha}.json`, [{ number: 7, merged_at: "2026-12-21T00:00:00Z", base: { ref: "main" }, merge_commit_sha: sha, body: "Fix the oracle\n\nCloses: T900 AC1" }])
      bin("check.json", { success: true, data: { prNumber: 7, ready: true, checks: [{ taskId: "T900", headSha: sha, met: ["AC1"], gaps: [] }] } })
    },
    verdicts: (reviewers: Array<{ sessionId: string; agentId?: string }>) =>
      bin("log.json", { success: true, data: { entries: reviewers.map((reviewer) => ({ operation: "review.verdict", taskId: "T900", details: { prNumber: 7, verdict: "met", headSha: io.head, ac: "AC1", reviewer } })) } }),
    act: async (action: string, extra: { arg?: string; commit?: string }) => {
      Object.assign(io, { target, action, arg: extra.arg, commit: extra.commit })
      const trigger = `ACT_NOW ${action} ${++n}`
      await host.client.session.prompt({ sessionID: lead, text: trigger } as any)
      const req = await until(() => host.fixture.requests.find((r) => JSON.stringify(r.messages).includes(trigger) && turnOf(r).results > 0), 60000)
      // The goal_manage result the lead's model saw.
      return String((req.messages as any[]).filter((m) => m.role === "tool").at(-1)?.content ?? "")
    },
    stop: async () => { await host.stop(); rmSync(remote, { recursive: true, force: true }) },
  }
}

describe("lineage acts over a reviewed protected change (T216)", () => {
  test("AC1: the parent blesses and rebases when the commit is on main through a PR with an outside cleo verdict", async () => {
    const c = await reviewed()
    try {
      const sha = await c.commitOracle()
      c.publish(sha)
      c.verdicts([{ sessionId: "ses_20261221_reviewer", agentId: "independent-reviewer" }])
      await c.act("bless", { arg: `oracle.txt ${sha}` })
      const blessed = await find(c.host, (e) => e.type === "protected-bless")
      expect(blessed).toMatchObject({ path: "oracle.txt", commit: sha, actorSessionID: c.lead })
      const act = await find(c.host, (e) => e.type === "parent-act" && e.action === "bless" && e.ok === true)
      expect(act).toMatchObject({ standing: "parent", delegation: { class: "bless", entry: "github-review", to: sha } })
      expect(act.delegation.commits).toEqual([expect.objectContaining({ sha, verdict: "outside", pr: 7 })])
      expect(act.delegation.commits[0].why).toContain("independent-reviewer")

      await c.act("rebase", { commit: sha })
      expect(await find(c.host, (e) => e.type === "baseline-rebase")).toMatchObject({ from: c.started.base.commit, to: sha })
      expect((await run(c.host, "child")).base.commit).toBe(sha)
    } finally {
      await c.stop()
    }
  }, 300000)

  test("AC2: without an outside verdict the lineage act is refused, naming the missing review; gh down is refused", async () => {
    const c = await reviewed()
    try {
      const sha = await c.commitOracle("Cleo-Agent: lead-agent")
      c.publish(sha)
      const refusals = () => ledger(c.host, "child").then((l) => l.filter((e) => e.type === "lineage-refused" && e.actorSessionID === c.lead))
      // A verdict from the lineage's own CLEO identity (the commit's trailer) does not count.
      c.verdicts([{ sessionId: "ses_20261221_lead", agentId: "lead-agent" }])
      const told = await c.act("bless", { arg: `oracle.txt ${sha}` })
      expect(told).toContain(`the review is missing for ${sha.slice(0, 12)}`)
      expect(told).toContain("come only from the goal's lineage (lead-agent)")
      const first = await until(async () => (await refusals())[0], 30000)
      expect(first).toMatchObject({ action: "bless", standing: "parent", delegation: { class: "bless", entry: "github-review", refused: true } })

      // No verdict at all.
      c.verdicts([])
      expect(await c.act("rebase", { commit: sha })).toContain("PR #7 has no met cleo review verdict on T900 AC1 at its head")

      // gh cannot answer: unknown, refused.
      c.verdicts([{ sessionId: "ses_20261221_reviewer", agentId: "independent-reviewer" }])
      c.bin("gh-down", "")
      expect(await c.act("bless", { arg: `oracle.txt ${sha}` })).toContain("unknown: gh could not read")

      expect(await until(async () => (await refusals()).length >= 3 || undefined, 30000)).toBe(true)
      expect((await ledger(c.host, "child")).filter((e) => e.type === "protected-bless" || e.type === "baseline-rebase")).toEqual([])
      expect((await run(c.host, "child")).base.commit).toBe(c.started.base.commit)
    } finally {
      await c.stop()
    }
  }, 300000)

  test("MEDIUM: a non-ASCII protected path is seen in the range: no verdict refuses the bless, an outside one allows it", async () => {
    const oracle = "orácle-ü.txt"
    const c = await reviewed(oracle)
    try {
      const sha = await c.commitOracle()
      c.publish(sha)
      c.verdicts([])
      const told = await c.act("bless", { arg: `${oracle} ${sha}` })
      expect(told).toContain(`the review is missing for ${sha.slice(0, 12)}`)
      expect((await ledger(c.host, "child")).filter((e) => e.type === "protected-bless")).toEqual([])
      c.verdicts([{ sessionId: "ses_20261221_reviewer", agentId: "independent-reviewer" }])
      await c.act("bless", { arg: `${oracle} ${sha}` })
      expect(await find(c.host, (e) => e.type === "protected-bless")).toMatchObject({ path: oracle, commit: sha })
    } finally {
      await c.stop()
    }
  }, 300000)

  test("round 4: a delegated rebase over an unmerged protected commit is refused, naming the missing review; a gh failure is refused", async () => {
    const c = await reviewed("oracle.txt", "[rebase]")
    try {
      const sha = await c.commitOracle()
      c.verdicts([{ sessionId: "ses_20261221_reviewer", agentId: "independent-reviewer" }])
      const told = await c.act("rebase", { commit: sha })
      expect(told).toContain(`the review is missing for ${sha.slice(0, 12)} (${sha.slice(0, 12)} is not on acme/widgets's default branch main, and no merged PR into main carries it)`)
      const refused = await find(c.host, (e) => e.type === "lineage-refused" && e.action === "rebase" && e.actorSessionID === c.lead)
      expect(refused).toMatchObject({ standing: "parent", delegation: { class: "rebase", entry: "autonomy.delegate", refused: true } })

      // Merged and reviewed, but gh cannot answer: unknown, refused.
      c.publish(sha)
      c.bin("gh-down", "")
      expect(await c.act("rebase", { commit: sha })).toContain("unknown: gh could not read")
      expect((await ledger(c.host, "child")).filter((e) => e.type === "baseline-rebase")).toEqual([])
      expect((await run(c.host, "child")).base.commit).toBe(c.started.base.commit)
    } finally {
      await c.stop()
    }
  }, 300000)

  test("round 4: a delegated rebase over a merged, outside-reviewed protected change runs, journaled; a rewind is refused", async () => {
    const c = await reviewed("oracle.txt", "[rebase]")
    try {
      const sha = await c.commitOracle()
      c.publish(sha)
      c.verdicts([{ sessionId: "ses_20261221_reviewer", agentId: "independent-reviewer" }])
      await c.act("rebase", { commit: sha })
      expect(await find(c.host, (e) => e.type === "baseline-rebase")).toMatchObject({ by: "delegate", from: c.started.base.commit, to: sha })
      const act = await find(c.host, (e) => e.type === "parent-act" && e.action === "rebase" && e.ok === true)
      expect(act).toMatchObject({ standing: "parent", delegation: { class: "rebase", entry: "autonomy.delegate", to: sha } })
      expect(act.delegation.commits).toEqual([expect.objectContaining({ sha, verdict: "outside", pr: 7 })])
      expect((await run(c.host, "child")).base.commit).toBe(sha)
      // Back to an ancestor of the new baseline: not a descendant, so the range is unknown, and refused.
      expect(await c.act("rebase", { commit: c.started.base.commit })).toContain("does not descend from the baseline")
      expect((await run(c.host, "child")).base.commit).toBe(sha)
    } finally {
      await c.stop()
    }
  }, 300000)

  test("T264: a delegated bless on a run started through ocg start passes the delegation rule when the GitHub proof exists", async () => {
    const remote = mkdtempSync(join(tmpdir(), "ocg-remote-"))
    const bare = join(remote, "widgets.git")
    Bun.spawnSync(["git", "init", "--bare", "-q", "-b", "main", bare])
    const io: { target?: Record<string, unknown>; action?: string; arg?: string; cmd?: string } = {}
    const worker = script((_req, turn) => {
      if (turn.trigger.includes("ACT_NOW") && turn.results === 0) return { toolCalls: [{ name: "goal_manage", args: { action: io.action, target: io.target, ...(io.arg ? { arg: io.arg } : {}) } }] }
      if (turn.trigger.includes("SHELL_NOW") && turn.results === 0) return { toolCalls: [{ name: "shell", args: { command: io.cmd } }] }
      return { text: "Nothing else to do." }
    })
    const host = await goalHost(worker, { ".opencode/goals/child/goal.yaml": BIN_CHILD, "one.txt": "one\n", "oracle.txt": "v1\n", ".bin/gh": GH, ".bin/cleo": CLEO, ".bin/git": GIT(bare) },
      { env: { PATH: `.bin:${process.env.PATH}`, OPEN_GOAL_PROOF_PATH: ".bin" }, executable: [".bin/gh", ".bin/cleo", ".bin/git"] })
    const bin = (name: string, body: unknown) => writeFileSync(join(host.project, ".bin", name), JSON.stringify(body))
    try {
      git(host.project, "remote", "add", "origin", "https://github.com/acme/widgets.git")
      const started = await ocg(host, ["start", "child", "--session", "ses_claude"])
      expect(started.code, started.stderr).toBe(0)
      const child = await run(host, "child")
      // The bin wrote the same host record the in-process start writes: start commit, pinned origin, prefix.
      expect(hostRecord(host, child.runId)).toMatchObject({ startCommit: child.base.commit, remote: "https://github.com/acme/widgets.git", prefix: "" })

      // A session outside the lineage commits a protected change, which lands on GitHub's main through PR #7 with an outside verdict.
      const outside = await newSession(host)
      io.cmd = `printf 'v2 reviewed\\n' > oracle.txt && ${G} commit -qam "oracle fix"`
      await host.client.session.prompt({ sessionID: outside, text: "SHELL_NOW commit" } as any)
      await until(() => host.fixture.requests.some((r) => JSON.stringify(r.messages).includes("SHELL_NOW commit") && turnOf(r).results > 0) || undefined, 60000)
      const sha = git(host.project, "rev-parse", "HEAD")
      expect(sha).not.toBe(child.base.commit)
      Bun.spawnSync(["git", "push", "-q", bare, `${sha}:refs/heads/main`, `${sha}:refs/pull/7/head`], { cwd: host.project, env })
      bin("head-7.json", { headRefOid: sha })
      bin(`pulls-${sha}.json`, [{ number: 7, merged_at: "2026-12-21T00:00:00Z", base: { ref: "main" }, merge_commit_sha: sha, body: "Fix the oracle\n\nCloses: T900 AC1" }])
      bin("check.json", { success: true, data: { prNumber: 7, ready: true, checks: [{ taskId: "T900", headSha: sha, met: ["AC1"], gaps: [] }] } })
      bin("log.json", { success: true, data: { entries: [{ operation: "review.verdict", taskId: "T900", details: { prNumber: 7, verdict: "met", headSha: sha, ac: "AC1", reviewer: { sessionId: "ses_20261221_reviewer", agentId: "independent-reviewer" } } }] } })

      Object.assign(io, { target: { key: `live:child:${child.runId}`, lock: child.lock, runId: child.runId, sessionID: "ses_claude" }, action: "bless", arg: `oracle.txt ${sha}` })
      await host.client.session.prompt({ sessionID: outside, text: "ACT_NOW bless" } as any)
      const blessed = await find(host, (e) => e.type === "protected-bless")
      expect(blessed).toMatchObject({ by: "delegate", path: "oracle.txt", commit: sha, actorSessionID: outside, delegation: { class: "bless", entry: "autonomy.delegate", to: sha } })
      expect(blessed.delegation.commits).toEqual([expect.objectContaining({ sha, verdict: "outside", pr: 7 })])
      expect((await ledger(host, "child")).some((e) => e.type === "lineage-refused")).toBe(false)
      expect((await run(host, "child")).blessed).toEqual([expect.objectContaining({ path: "oracle.txt", commit: sha })])
    } finally {
      await host.stop()
      rmSync(remote, { recursive: true, force: true })
    }
  }, 300000)
})
