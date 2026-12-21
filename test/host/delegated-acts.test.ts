import { describe, expect, test } from "bun:test"
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { goalHost, ledger, newSession, reloadRecovered, run, script, turnOf, waitStatus } from "./goal.helpers"
import { until } from "./harness"

// T197 AC2 — a contract autonomy.delegate entry lets a non-worker lead run a
// delegated bless or rebase through goal_manage, with no human, and the ledger
// records the delegation it used. The worker, a session spawned below it, and
// an outside session the contract does not delegate to are refused. A
// delegated protected act runs only when every protected-path commit in its
// range is proven outside the worker run (ADR-097 A1 section 8): an ancestor of
// the run's start commit, or a commit the host saw appear during a turn of a
// session outside the worker lineage. Everything else is refused: a worker
// merge, a commit evicted by volume, a turn lost to a reload, a commit made on
// another ref, a backdated commit, a range git cannot read, a rewind. The rule
// itself is pinned in test/unit/delegation.test.ts.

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
const find = (host: Host, pick: (e: any) => boolean, slug = "child") => until(async () => (await ledger(host, slug)).find(pick), 30000)
  .catch(async (error) => { throw new Error(`${error}; ledger tail: ${JSON.stringify((await ledger(host, slug)).slice(-6)).slice(-2500)}`) })

async function child(delegate?: string) {
  const io: { target?: Record<string, unknown>; arg?: string; action?: string; commit?: string; cmd?: string } = {}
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
  expect(started.startCommit).toBe(started.base.commit)
  await find(host, (e) => e.type === "decision-form-asked")
  // The worker's review-prompt turn must be over before a lead turn starts: an
  // overlapping turn attributes nothing (fail closed), which would mask the test.
  await until(() => host.fixture.requests.some((r) => JSON.stringify(r.messages).includes("goal-decision")) || undefined, 30000)
  const target = { key: `live:child:${started.runId}`, lock: started.lock, runId: started.runId, sessionID: workerSession }
  const quiet = () => until(async () => !(await run(host, "child")).openTurns?.length, 30000)
  await quiet()
  let n = 0
  const head = () => git(host.project, "rev-parse", "HEAD")
  return {
    host, lead, workerSession, started, target, head, quiet,
    /** One goal_manage call from `sessionID`'s turn. */
    act: async (sessionID: string, action: string, extra: { arg?: string; commit?: string } = {}) => {
      Object.assign(io, { target, action, arg: extra.arg, commit: extra.commit })
      await quiet()
      await host.client.session.prompt({ sessionID, text: `ACT_NOW ${action} ${++n}` } as any)
    },
    /** One shell command in `sessionID`'s own turn; resolves once the host recorded the turn's end. */
    shell: async (sessionID: string, cmd: string, opts: { wait?: boolean } = {}) => {
      io.cmd = cmd
      await quiet()
      const trigger = `SHELL_NOW ${++n}`
      await host.client.session.prompt({ sessionID, text: trigger } as any)
      if (opts.wait === false) return undefined
      // The model saw the command's result, and the host closed the turn (its
      // attribution is written in the same record that closes it).
      await until(() => host.fixture.requests.some((r) => JSON.stringify(r.messages).includes(trigger) && turnOf(r).results > 0) || undefined, 60000)
      await quiet()
      return (await ledger(host, "child")).filter((e) => e.type === "commits-attributed" && e.sessionID === sessionID).at(-1)
    },
    refusedFor: (sessionID: string, action: string) => find(host, (e) => e.type === "lineage-refused" && e.action === action && e.actorSessionID === sessionID),
  }
}

const blessCount = async (host: Host) => (await ledger(host, "child")).filter((e) => e.type === "protected-bless").length

describe("delegated owner acts (T197)", () => {
  test("a non-worker lead runs a delegated bless, journaled; the worker is refused", async () => {
    const c = await child()
    try {
      const made = await c.shell(c.lead, `printf 'v2 from the lead\\n' > oracle.txt && ${G} commit -qam "lead oracle change"`)
      const leadCommit = c.head()
      expect(made).toMatchObject({ sessionID: c.lead, as: "lead", commits: [leadCommit] })

      await c.act(c.workerSession, "bless", { arg: `oracle.txt ${leadCommit}` })
      expect(await c.refusedFor(c.workerSession, "bless")).toMatchObject({ standing: "worker", source: "tool" })
      expect(await blessCount(c.host)).toBe(0)

      await c.act(c.lead, "bless", { arg: `oracle.txt ${leadCommit}` })
      const blessed = await find(c.host, (e) => e.type === "protected-bless")
      expect(blessed).toMatchObject({ by: "delegate", path: "oracle.txt", commit: leadCommit, actorSessionID: c.lead, delegation: { class: "bless", entry: "autonomy.delegate", lock: c.started.lock, standing: "parent", to: leadCommit } })
      expect(blessed.delegation.commits).toEqual([expect.objectContaining({ sha: leadCommit, verdict: "outside" })])
      expect(await find(c.host, (e) => e.type === "parent-act" && e.action === "bless" && e.ok === true)).toMatchObject({ actorSessionID: c.lead, standing: "parent", delegation: { class: "bless", entry: "autonomy.delegate" } })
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
      await c.act(c.lead, "bless", { arg: `oracle.txt ${merge}` })
      const refused = await c.refusedFor(c.lead, "bless")
      expect(refused.delegation.commits).toContainEqual(expect.objectContaining({ sha: merge, verdict: "worker" }))
      expect(await blessCount(c.host)).toBe(0)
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
      await c.act(c.lead, "bless", { arg: `oracle.txt ${c.head()}` })
      const refused = await c.refusedFor(c.lead, "bless")
      expect(refused.delegation.commits).toEqual([expect.objectContaining({ sha: oracle, verdict: "worker" })])
      expect(await blessCount(c.host)).toBe(0)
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
      await until(async () => !(await run(c.host, "child")).openTurns?.length, 60000)
      await c.act(c.lead, "bless", { arg: `oracle.txt ${oracle}` })
      const refused = await c.refusedFor(c.lead, "bless")
      expect(refused.delegation.commits).toEqual([expect.objectContaining({ sha: oracle, verdict: "unattested" })])
      expect(await blessCount(c.host)).toBe(0)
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
      await c.act(c.lead, "bless", { arg: `oracle.txt ${c.head()}` })
      const refused = await c.refusedFor(c.lead, "bless")
      expect(refused.delegation.commits).toContainEqual(expect.objectContaining({ sha: onRef, verdict: "worker" }))
      expect(await blessCount(c.host)).toBe(0)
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
      await c.act(c.lead, "bless", { arg: `oracle.txt ${old}` })
      const refused = await c.refusedFor(c.lead, "bless")
      expect(refused.delegation.commits).toEqual([expect.objectContaining({ sha: old, verdict: "unattested" })])
      expect(await blessCount(c.host)).toBe(0)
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
      await c.act(c.lead, "bless", { arg: `oracle.txt ${tip}` })
      expect((await c.refusedFor(c.lead, "bless")).delegation).toMatchObject({ refused: true })
      expect(await blessCount(c.host)).toBe(0)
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
})
