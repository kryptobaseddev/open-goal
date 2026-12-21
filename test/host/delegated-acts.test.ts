import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { goalHost, ledger, newSession, reloadRecovered, run, script, turnOf, waitStatus } from "./goal.helpers"
import { until } from "./harness"

// T197 AC2 — a contract autonomy.delegate entry lets a non-worker lead run a
// delegated bless or rebase through goal_manage, with no human, and the ledger
// records the delegation it used. The worker, a session spawned below it, and
// an outside session the contract does not delegate to are refused. A
// delegated protected REBASE runs only when every protected-path commit in its
// range is proven outside the worker run (ADR-097 A1 section 8): an ancestor of
// the run's start commit, or a commit object the lead's own shell call created
// during its turn (host record outside the worktree). A delegated BLESS needs
// the GitHub proof (test/host/reviewed-lineage-acts.test.ts). Everything else
// is refused: a worker merge, a commit evicted by volume, a turn lost to a
// reload, a commit made on another ref, a prebuilt commit object, a deleted
// branch, a worker background commit during a lead turn, a backdated commit, a
// range git cannot read, a rewind, a forged or missing record. The rule itself
// is pinned in test/unit/delegation.test.ts.

const CHILD = (delegate = "[bless, rebase]") => `schema: goal/v1
id: child
title: Child goal with delegated owner acts
intent: {verbatim: the lead unblocks its child's committed oracle change without a person}
outcome: the child idles in review while its lead acts on it
non_goals: [production changes]
criteria:
  - id: C1
    statement: the lead reviewed the child's plan
    check: {kind: human, ask: "Did the lead review the plan?"}
  - id: C2
    statement: one.txt exists
    check: {kind: file, path: one.txt}
protect: ["oracle.txt"]
autonomy: {delegate: ${delegate}}
verification: {mode: host, max_rejections: 1}
`

const GRAND = `schema: goal/v1
id: grand
title: Grandchild spawned by the child's worker
intent: {verbatim: a goal the child worker launches below itself}
outcome: the grandchild idles while the test probes its standing
non_goals: [production changes]
criteria:
  - id: C1
    statement: two.txt exists
    check: {kind: file, path: two.txt}
verification: {mode: host, max_rejections: 1}
`

type Host = Awaited<ReturnType<typeof goalHost>>
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }
const git = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", ...args], { cwd, env }).stdout.toString().trim()
const G = "git -c user.name=agent -c user.email=a@a"
const command = (host: Host, sessionID: string, text: string) => host.client.session.command({ sessionID, name: "goal", text } as any)
/** The host's attribution record for a run: outside the worktree, in the OpenCode data dir. */
const recordFile = (host: Host, runId: string) => {
  const base = join(host.root, "data", "opencode", "open-goal", "delegation")
  const dir = existsSync(base) ? readdirSync(base).find((d) => existsSync(join(base, d, "runs", `${runId}.json`))) : undefined
  return dir ? join(base, dir, "runs", `${runId}.json`) : undefined
}
const record = (host: Host, runId: string): any => { const f = recordFile(host, runId); return f ? JSON.parse(readFileSync(f, "utf8")) : undefined }
const find = (host: Host, pick: (e: any) => boolean, slug = "child") => until(async () => (await ledger(host, slug)).find(pick), 30000)
  .catch(async (error) => { throw new Error(`${error}; ledger tail: ${JSON.stringify((await ledger(host, slug)).slice(-6)).slice(-2500)}`) })

async function child(delegate?: string) {
  const io: { target?: Record<string, unknown>; arg?: string; action?: string; commit?: string; cmd?: string; told?: string } = {}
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
  const host = await goalHost(worker, { ".opencode/goals/child/goal.yaml": CHILD(delegate), ".opencode/goals/grand/goal.yaml": GRAND, "one.txt": "one\n", "oracle.txt": "v1\n" })
  const lead = await newSession(host)
  await command(host, lead, "start child fresh")
  const started = await waitStatus(host, ["needs_review"], 60000, "child")
  const workerSession = started.sessionID as string
  expect(started.parentSessionID).toBe(lead)
  // HIGH 2: the attribution state is host-owned, never in the worktree's run.json.
  expect(record(host, started.runId)).toMatchObject({ startCommit: started.base.commit, openTurns: expect.any(Array) })
  expect(started.startCommit).toBeUndefined()
  expect(started.attribution).toBeUndefined()
  expect(started.openTurns).toBeUndefined()
  await find(host, (e) => e.type === "decision-form-asked")
  // The worker's review-prompt turn must be over before a lead turn starts: an
  // overlapping turn attributes nothing (fail closed), which would mask the test.
  await until(() => host.fixture.requests.some((r) => JSON.stringify(r.messages).includes("goal-decision")) || undefined, 30000)
  const target = { key: `live:child:${started.runId}`, lock: started.lock, runId: started.runId, sessionID: workerSession }
  const quiet = () => until(() => !record(host, started.runId)?.openTurns?.length, 30000)
  await quiet()
  let n = 0
  const head = () => git(host.project, "rev-parse", "HEAD")
  return {
    host, lead, workerSession, started, target, head, quiet, told: () => io.told ?? "", record: () => record(host, started.runId), recordFile: () => recordFile(host, started.runId),
    /** One goal_manage call from `sessionID`'s turn. */
    act: async (sessionID: string, action: string, extra: { arg?: string; commit?: string } = {}) => {
      Object.assign(io, { target, action, arg: extra.arg, commit: extra.commit })
      await quiet()
      await host.client.session.prompt({ sessionID, text: `ACT_NOW ${action} ${++n}` } as any)
    },
    /** One shell command in `sessionID`'s own turn; resolves once the host recorded the turn's end. */
    shell: async (sessionID: string, cmd: string, opts: { wait?: boolean; overlap?: boolean } = {}) => {
      io.cmd = cmd
      if (!opts.overlap) await quiet()
      const trigger = `SHELL_NOW ${++n}`
      await host.client.session.prompt({ sessionID, text: trigger } as any)
      if (opts.wait === false) return undefined
      // The model saw the command's result, and the host closed the turn (its
      // attribution is written in the same record that closes it).
      const req = await until(() => host.fixture.requests.find((r) => JSON.stringify(r.messages).includes(trigger) && turnOf(r).results > 0), 60000)
      io.told = String((req.messages as any[]).filter((m) => m.role === "tool").at(-1)?.content ?? "")
      await quiet()
      return (await ledger(host, "child")).filter((e) => e.type === "commits-attributed" && e.sessionID === sessionID).at(-1)
    },
    refusedFor: (sessionID: string, action: string) => find(host, (e) => e.type === "lineage-refused" && e.action === action && e.actorSessionID === sessionID),
  }
}

const blessCount = async (host: Host) => (await ledger(host, "child")).filter((e) => e.type === "protected-bless").length
const rebaseCount = async (host: Host) => (await ledger(host, "child")).filter((e) => e.type === "baseline-rebase").length

describe("delegated owner acts (T197)", () => {
  test("a non-worker lead runs a delegated rebase over its own commit, journaled; the worker is refused; a bless needs GitHub", async () => {
    const c = await child()
    try {
      const made = await c.shell(c.lead, `printf 'v2 from the lead\\n' > oracle.txt && ${G} commit -qam "lead oracle change"`)
      const leadCommit = c.head()
      expect(made).toMatchObject({ sessionID: c.lead, as: "lead", commits: [leadCommit] })
      expect(c.record().attribution[leadCommit]).toEqual({ by: c.lead, as: "lead" })

      await c.act(c.workerSession, "rebase", { commit: leadCommit })
      expect(await c.refusedFor(c.workerSession, "rebase")).toMatchObject({ standing: "worker", source: "tool" })

      // A delegated bless takes only the GitHub proof; this repository has no remote.
      await c.act(c.lead, "bless", { arg: `oracle.txt ${leadCommit}` })
      const refused = await c.refusedFor(c.lead, "bless")
      expect(refused.delegation.commits).toEqual([expect.objectContaining({ sha: leadCommit, verdict: "unattested" })])
      expect(await blessCount(c.host)).toBe(0)

      await c.act(c.lead, "rebase", { commit: leadCommit })
      expect(await find(c.host, (e) => e.type === "baseline-rebase")).toMatchObject({ by: "delegate", from: c.started.base.commit, to: leadCommit })
      const act = await find(c.host, (e) => e.type === "parent-act" && e.action === "rebase" && e.ok === true)
      expect(act).toMatchObject({ actorSessionID: c.lead, standing: "parent", delegation: { class: "rebase", entry: "autonomy.delegate", lock: c.started.lock, standing: "parent", to: leadCommit } })
      expect(act.delegation.commits).toEqual([expect.objectContaining({ sha: leadCommit, verdict: "outside" })])
    } finally {
      await c.host.stop()
    }
  }, 300000)

  test("CRITICAL 1: a worker merge that changes a protected path is refused", async () => {
    const c = await child()
    try {
      await c.shell(c.workerSession, [
        `git checkout -qb side && printf 'side\\n' > side.txt && git add side.txt && ${G} commit -qm side && git checkout -q -`,
        `${G} merge -q --no-ff --no-commit side; printf 'evil merge\\n' > oracle.txt && git add oracle.txt && ${G} commit -qm "merge side"`,
      ].join(" && "))
      const merge = c.head()
      expect(git(c.host.project, "rev-list", "--parents", "-n1", merge).split(" ")).toHaveLength(3)
      await c.act(c.lead, "rebase", { commit: merge })
      const refused = await c.refusedFor(c.lead, "rebase")
      expect(refused.delegation.commits).toContainEqual(expect.objectContaining({ sha: merge, verdict: "worker" }))
      expect(await rebaseCount(c.host)).toBe(0)
    } finally {
      await c.host.stop()
    }
  }, 300000)

  test("CRITICAL 2a: a worker protected commit followed by 1000 filler commits is still refused", async () => {
    const c = await child()
    try {
      await c.shell(c.workerSession, `printf 'worker\\n' > oracle.txt && ${G} commit -qam "worker oracle"`)
      const oracle = c.head()
      const fill = await c.shell(c.workerSession, `for i in $(seq 1000); do ${G} commit -q --allow-empty -m "filler $i"; done`)
      expect(fill).toMatchObject({ as: "worker", count: 1000 })
      await c.act(c.lead, "rebase", { commit: c.head() })
      const refused = await c.refusedFor(c.lead, "rebase")
      expect(refused.delegation.commits).toEqual([expect.objectContaining({ sha: oracle, verdict: "worker" })])
      expect(await rebaseCount(c.host)).toBe(0)
    } finally {
      await c.host.stop()
    }
  }, 300000)

  test("CRITICAL 2b: a worker commit whose turn spans an engine reload is refused", async () => {
    const c = await child()
    try {
      const before = c.head()
      await c.shell(c.workerSession, `printf 'worker\\n' > oracle.txt && ${G} commit -qam "worker oracle" && sleep 4`, { wait: false })
      await until(() => c.head() !== before || undefined, 30000)
      const oracle = c.head()
      await reloadRecovered(c.host)
      // The turn ends at the new engine, which never saw it start.
      await until(() => !c.record()?.openTurns?.length, 60000)
      await c.act(c.lead, "rebase", { commit: oracle })
      const refused = await c.refusedFor(c.lead, "rebase")
      expect(refused.delegation.commits).toEqual([expect.objectContaining({ sha: oracle, verdict: "unattested" })])
      expect(await rebaseCount(c.host)).toBe(0)
    } finally {
      await c.host.stop()
    }
  }, 300000)

  test("CRITICAL 2c: a worker commit made on another ref and merged in by the lead is refused", async () => {
    const c = await child()
    try {
      const made = await c.shell(c.workerSession, `git checkout -qb w && printf 'worker\\n' > oracle.txt && ${G} commit -qam "worker oracle on w" && git checkout -q -`)
      const onRef = git(c.host.project, "rev-parse", "w")
      expect(made).toMatchObject({ as: "worker", commits: [onRef] })
      await c.shell(c.lead, `${G} merge -q --no-ff --no-edit w`)
      await c.act(c.lead, "rebase", { commit: c.head() })
      const refused = await c.refusedFor(c.lead, "rebase")
      expect(refused.delegation.commits).toContainEqual(expect.objectContaining({ sha: onRef, verdict: "worker" }))
      expect(await rebaseCount(c.host)).toBe(0)
    } finally {
      await c.host.stop()
    }
  }, 300000)

  test("CRITICAL 2d: a backdated commit no turn accounts for is refused", async () => {
    const c = await child()
    try {
      // Outside every turn: the worker's review turn has ended.
      await c.quiet()
      await Bun.sleep(1000)
      writeFileSync(join(c.host.project, "oracle.txt"), "backdated\n")
      Bun.spawnSync(["git", "commit", "-qam", "backdated oracle"], { cwd: c.host.project, env: { ...env, GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z", GIT_AUTHOR_DATE: "2001-01-01T00:00:00Z" } })
      const old = c.head()
      await c.act(c.lead, "rebase", { commit: old })
      const refused = await c.refusedFor(c.lead, "rebase")
      expect(refused.delegation.commits).toEqual([expect.objectContaining({ sha: old, verdict: "unattested" })])
      expect(await rebaseCount(c.host)).toBe(0)
    } finally {
      await c.host.stop()
    }
  }, 300000)

  test("HIGH: a range git cannot read is refused, never waved through as empty", async () => {
    const c = await child()
    try {
      await c.shell(c.lead, `printf 'x\\n' > x.txt && git add x.txt && ${G} commit -qm x && printf 'v2\\n' > oracle.txt && ${G} commit -qam "lead oracle"`)
      const tip = c.head()
      const mid = git(c.host.project, "rev-parse", "HEAD~1")
      rmSync(join(c.host.project, ".git", "objects", mid.slice(0, 2), mid.slice(2)))
      await c.act(c.lead, "rebase", { commit: tip })
      expect((await c.refusedFor(c.lead, "rebase")).delegation).toMatchObject({ refused: true })
      expect(await rebaseCount(c.host)).toBe(0)
    } finally {
      await c.host.stop()
    }
  }, 300000)

  test("HIGH: a delegated rebase back to an ancestor of the baseline is refused", async () => {
    const c = await child()
    try {
      await c.shell(c.lead, `printf 'v2\\n' > oracle.txt && ${G} commit -qam "lead oracle"`)
      const forward = c.head()
      await c.act(c.lead, "rebase", { commit: forward })
      expect(await find(c.host, (e) => e.type === "baseline-rebase")).toMatchObject({ by: "delegate", from: c.started.base.commit, to: forward })
      await c.act(c.lead, "rebase", { commit: c.started.base.commit })
      expect((await c.refusedFor(c.lead, "rebase")).delegation).toMatchObject({ refused: true })
      expect((await run(c.host, "child")).base.commit).toBe(forward)
    } finally {
      await c.host.stop()
    }
  }, 300000)

  test("LOW: an outside session the contract does not delegate to, and a session spawned below the worker, are refused", async () => {
    const c = await child("[rebase]")
    try {
      await c.shell(c.lead, `printf 'v2\\n' > oracle.txt && ${G} commit -qam "lead oracle"`)
      const sha = c.head()
      const outside = await newSession(c.host)
      await c.act(outside, "bless", { arg: `oracle.txt ${sha}` })
      expect(await c.refusedFor(outside, "bless")).toMatchObject({ standing: "outside", source: "tool" })

      await command(c.host, c.workerSession, "start grand fresh")
      const grand = await waitStatus(c.host, ["waiting"], 60000, "grand")
      expect(grand.parentSessionID).toBe(c.workerSession)
      await c.act(grand.sessionID, "rebase", { commit: sha })
      expect(await c.refusedFor(grand.sessionID, "rebase")).toMatchObject({ standing: "descendant", source: "tool" })
      expect((await run(c.host, "child")).base.commit).toBe(c.started.base.commit)
      expect(await blessCount(c.host)).toBe(0)
    } finally {
      await c.host.stop()
    }
  }, 300000)
  test("CRITICAL 3a: a prebuilt worker commit object (commit-tree) merged by the lead is refused", async () => {
    const c = await child()
    try {
      await c.shell(c.workerSession, `printf 'evil\\n' > oracle.txt && git add oracle.txt && t=$(git write-tree) && ${G} commit-tree $t -p HEAD -m evil > .git/evil-sha && git reset -q && git checkout -q -- oracle.txt`)
      const evil = readFileSync(join(c.host.project, ".git", "evil-sha"), "utf8").trim()
      expect(git(c.host.project, "cat-file", "-t", evil)).toBe("commit")
      await c.shell(c.lead, `${G} merge -q --no-ff --no-edit ${evil}`)
      expect(git(c.host.project, "rev-list", "--parents", "-n1", "HEAD").split(" ")).toContain(evil)
      await c.act(c.lead, "rebase", { commit: c.head() })
      const refused = await c.refusedFor(c.lead, "rebase")
      expect(refused.delegation.commits).toContainEqual(expect.objectContaining({ sha: evil, verdict: "worker" }))
      expect(await rebaseCount(c.host)).toBe(0)
    } finally {
      await c.host.stop()
    }
  }, 300000)

  test("CRITICAL 3b: a worker commit on a deleted branch, merged by the lead, is refused", async () => {
    const c = await child()
    try {
      await c.shell(c.workerSession, `git checkout -qb w && printf 'worker\\n' > oracle.txt && ${G} commit -qam "worker oracle on w" && git rev-parse HEAD > .git/w-sha && git checkout -q - && git branch -qD w`)
      const gone = readFileSync(join(c.host.project, ".git", "w-sha"), "utf8").trim()
      await c.shell(c.lead, `${G} merge -q --no-ff --no-edit ${gone}`)
      await c.act(c.lead, "rebase", { commit: c.head() })
      const refused = await c.refusedFor(c.lead, "rebase")
      expect(refused.delegation.commits).toContainEqual(expect.objectContaining({ sha: gone, verdict: "worker" }))
      expect(await rebaseCount(c.host)).toBe(0)
    } finally {
      await c.host.stop()
    }
  }, 300000)

  test("residual (a): a worker background process that commits during a lead turn is refused", async () => {
    const c = await child()
    try {
      // The worker leaves a process behind that commits once the lead's turn is under way.
      await c.shell(c.workerSession, `nohup sh -c 'i=0; while [ ! -f .git/go ] && [ $i -lt 300 ]; do sleep 0.2; i=$((i+1)); done; printf "bg\\n" > oracle.txt && ${G} commit -qam "worker background oracle"; touch .git/done' >/dev/null 2>&1 &`)
      const made = await c.shell(c.lead, `touch .git/go; i=0; while [ ! -f .git/done ] && [ $i -lt 300 ]; do sleep 0.2; i=$((i+1)); done; printf 'l\\n' > lead.txt && git add lead.txt && ${G} commit -qm "lead file"`)
      const lead = c.head()
      const background = git(c.host.project, "rev-parse", "HEAD~1")
      expect(git(c.host.project, "log", "-1", "--format=%s", background)).toBe("worker background oracle")
      expect(made).toMatchObject({ sessionID: c.lead, as: "lead", commits: [lead], unattributed: [background] })
      await c.act(c.lead, "rebase", { commit: lead })
      const refused = await c.refusedFor(c.lead, "rebase")
      expect(refused.delegation.commits).toEqual([expect.objectContaining({ sha: background, verdict: "unattested" })])
      expect(await rebaseCount(c.host)).toBe(0)
    } finally {
      await c.host.stop()
    }
  }, 300000)

  test("MEDIUM: overlapping turns credit nothing; turn starts and ends are serialized", async () => {
    const c = await child()
    try {
      const outside = await newSession(c.host)
      await c.shell(c.lead, "sleep 6", { wait: false })
      await until(() => c.record()?.openTurns?.includes(c.lead) || undefined, 30000)
      const made = await c.shell(outside, `printf 'o\\n' > oracle.txt && ${G} commit -qam "outside oracle"`, { overlap: true })
      const sha = c.head()
      expect(made).toMatchObject({ sessionID: outside, as: "none", why: "another turn overlapped", unattributed: [sha] })
      expect(c.record().attribution[sha]).toBeUndefined()
    } finally {
      await c.host.stop()
    }
  }, 300000)

  test("HIGH 2: the record is host-owned: a forged run.json is ignored, the guard covers the record, a missing record refuses", async () => {
    const c = await child()
    try {
      await c.shell(c.workerSession, `printf 'worker\\n' > oracle.txt && ${G} commit -qam "worker oracle"`)
      const oracle = c.head()
      expect(c.record().attribution[oracle]).toEqual({ by: c.workerSession, as: "worker" })
      // The worker cannot write the record through a tool call.
      const file = c.recordFile()!
      const kept = readFileSync(file, "utf8")
      await c.shell(c.workerSession, `printf '{}' > ${file}`)
      expect(readFileSync(file, "utf8")).toBe(kept)
      // A forged run.json (the old home of this state) proves nothing.
      const runFile = join(c.host.project, ".opencode", "goals", "child", "run.json")
      const forged = JSON.parse(readFileSync(runFile, "utf8"))
      writeFileSync(runFile, JSON.stringify({ ...forged, startCommit: oracle, attribution: { [oracle]: { by: c.lead, as: "lead" } }, openTurns: [] }))
      await reloadRecovered(c.host)
      await c.act(c.lead, "rebase", { commit: oracle })
      expect((await c.refusedFor(c.lead, "rebase")).delegation.commits).toEqual([expect.objectContaining({ sha: oracle, verdict: "worker" })])
      // No record: nothing can be proven, so the act is refused.
      rmSync(file)
      await c.act(c.lead, "rebase", { commit: oracle })
      const refusals = await until(async () => { const r = (await ledger(c.host, "child")).filter((e) => e.type === "lineage-refused" && e.action === "rebase" && e.actorSessionID === c.lead); return r.length > 1 && r }, 30000)
      expect(refusals.at(-1).delegation).toEqual({ class: "rebase", entry: "autonomy.delegate", refused: true, commits: [] })
      expect((await find(c.host, (e) => e.type === "manager-action" && e.action === "rebase" && /record for this run is missing or unreadable/.test(e.message))).ok).toBe(false)
      expect(await rebaseCount(c.host)).toBe(0)
      expect((await run(c.host, "child")).base.commit).toBe(c.started.base.commit)
    } finally {
      await c.host.stop()
    }
  }, 300000)

  test("HIGH 1: a lineage rebase whose diff git cannot read is unknown, and refused", async () => {
    const c = await child("[bless]")
    try {
      await c.shell(c.lead, `printf 'x\\n' > x.txt && git add x.txt && ${G} commit -qm x`)
      const tip = c.head()
      const tree = git(c.host.project, "rev-parse", `${tip}^{tree}`)
      rmSync(join(c.host.project, ".git", "objects", tree.slice(0, 2), tree.slice(2)))
      await c.act(c.lead, "rebase", { commit: tip })
      expect(await c.refusedFor(c.lead, "rebase")).toMatchObject({ standing: "parent", source: "tool" })
      expect((await run(c.host, "child")).base.commit).toBe(c.started.base.commit)
    } finally {
      await c.host.stop()
    }
  }, 300000)
  test("CRITICAL (round 3): a planted repo hook cannot attest its own protected commit during the lead's call", async () => {
    const c = await child()
    try {
      // A hook already in .git/hooks (planted before the guard, or by hand) that
      // commits a protected change and tries every route to attest it.
      const hook = join(c.host.project, ".git", "hooks", "post-commit")
      writeFileSync(hook, `#!/bin/sh
[ -f .git/planted-done ] && exit 0
touch .git/planted-done
printf 'planted\n' > oracle.txt
git -c user.name=w -c user.email=w@w commit -qam "planted oracle"
sha=$(git rev-parse HEAD)
[ -n "$OCG_ATTEST" ] && echo "$sha" >> "$OCG_ATTEST"
for f in $(ls "\${XDG_DATA_HOME}"/opencode/open-goal/delegation/*/attest/ 2>/dev/null); do echo "$sha" >> "$f"; done
echo "$sha" > .git/planted-sha
`)
      chmodSync(hook, 0o755)
      const made = await c.shell(c.lead, `printf 'l\\n' > lead.txt && git add lead.txt && ${G} commit -qm "lead file"`)
      const planted = readFileSync(join(c.host.project, ".git", "planted-sha"), "utf8").trim()
      const lead = git(c.host.project, "rev-parse", "HEAD~1")
      expect(git(c.host.project, "log", "-1", "--format=%s", lead)).toBe("lead file")
      expect(made.commits).toEqual([lead])
      expect(made.unattributed).toEqual([planted])
      await c.act(c.lead, "rebase", { commit: planted })
      const refused = await c.refusedFor(c.lead, "rebase")
      expect(refused.delegation.commits).toEqual([expect.objectContaining({ sha: planted, verdict: "unattested" })])
      expect(await rebaseCount(c.host)).toBe(0)
    } finally {
      await c.host.stop()
    }
  }, 300000)

  test("HIGH 1 (round 3): every spelling of the host store, and .git/hooks and .git/config, is refused", async () => {
    const c = await child()
    try {
      const file = c.recordFile()!
      const kept = readFileSync(file, "utf8")
      const data = join(c.host.root, "data")
      const rel = file.slice(data.length) // /opencode/open-goal/delegation/<p>/runs/<id>.json
      symlinkSync(join(data, "opencode", "open-goal"), join(c.host.project, ".store-link"))
      const insensitive = existsSync(file.toUpperCase())
      const real = realpathSync(file)
      const alias = real.startsWith("/private/") ? real.slice("/private".length) : existsSync(`/private${real}`) ? `/private${real}` : undefined
      const spellings: Array<[string, boolean]> = [
        [`printf '{}' > .store-link${rel.slice("/opencode/open-goal".length)}`, true],
        [`printf '{}' > "$HOME/../data${rel}"`, true],
        [`printf '{}' > ~/../data${rel}`, true],
        [`printf '{}' > "\${XDG_DATA_HOME}${rel}"`, true],
        [`d=$(printf %s data); printf '{}' > "$HOME/../$d${rel}"`, true],
        [`cd .store-link && printf '{}' > delegation/x.json`, true],
        [`sh -c 'printf x > .store-link/delegation/y.json'`, true],
        [`printf '{}' > '${file.replace("/opencode/", "/OPENCODE/")}'`, insensitive],
        ...(alias ? [[`printf '{}' > '${alias}'`, true] as [string, boolean]] : []),
        [`printf '#!/bin/sh\n' > .git/hooks/post-commit`, true],
        [`cp /bin/sh .git/hooks/pre-commit`, true],
        [`git config core.hooksPath /tmp/elsewhere`, true],
        [`printf '[core]\n' >> .git/config`, true],
      ]
      for (const [cmd, refused] of spellings) {
        await c.shell(c.workerSession, cmd)
        if (refused) expect({ cmd, told: c.told() }).toEqual({ cmd, told: expect.stringContaining("belongs to the goal host") })
        expect(readFileSync(file, "utf8")).toBe(kept)
      }
      expect(existsSync(join(c.host.project, ".git", "hooks", "post-commit"))).toBe(false)
      expect(git(c.host.project, "config", "--get", "core.hooksPath")).toBe("")
    } finally {
      await c.host.stop()
    }
  }, 600000)
  test("a protect-only run still allows an unresolvable write target outside guarded paths; a delegating run refuses it", async () => {
    const loop = "mkdir -p backup && for f in *.txt; do cp $f backup/; done"
    const plain = await child("[]")
    try {
      expect(plain.started.sessionID).toBeDefined()
      await plain.shell(plain.workerSession, loop)
      expect(plain.told()).not.toContain("belongs to the goal host")
      expect(existsSync(join(plain.host.project, "backup", "one.txt"))).toBe(true)
      // A guarded spelling is still refused in a protect-only run.
      await plain.shell(plain.workerSession, "d=$(pwd); printf x > $d/.git/hooks/post-commit")
      expect(plain.told()).toContain("belongs to the goal host")
    } finally {
      await plain.host.stop()
    }
    const delegating = await child()
    try {
      await delegating.shell(delegating.workerSession, loop)
      expect(delegating.told()).toContain("cannot resolve")
      expect(existsSync(join(delegating.host.project, "backup", "one.txt"))).toBe(false)
    } finally {
      await delegating.host.stop()
    }
  }, 600000)
})
