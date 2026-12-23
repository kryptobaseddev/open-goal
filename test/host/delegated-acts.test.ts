import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { goalHost, ledger, newSession, reloadRecovered, run, script, turnOf, waitStatus } from "./goal.helpers"
import { until } from "./harness"

// T197 AC2 — a contract autonomy.delegate entry lets a non-worker lead run a
// delegated bless or rebase through goal_manage, with no human, and the ledger
// records the delegation it used. The worker, a session spawned below it, and
// an outside session the contract does not delegate to are refused. A
// delegated act over a protected path takes the GitHub proof alone (owner
// decision, review round 4; test/host/reviewed-lineage-acts.test.ts): this
// repository has no GitHub remote, so every protected change here is refused,
// whoever made it. The host still journals which turn made which commits
// (audit only). Also refused: a range git cannot read, a missing host record. The rule itself is pinned in test/unit/delegation.test.ts.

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
    // T310: one turn of two tool calls; the second commits while another session's turn is open.
    if (turn.trigger.includes("LONG_NOW") && turn.results < 2)
      return { toolCalls: [{ name: "shell", args: { command: turn.results === 0 ? "touch a0; sleep 8; touch a0end" : `touch a1; sleep 5; ${G} commit -q --allow-empty -m by-A; touch a1c; sleep 8` } }] }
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
  test("the parent rebases over a plain change as on main; the worker is refused; a protected change needs GitHub, rebase and bless alike", async () => {
    const c = await child()
    try {
      await c.shell(c.lead, `printf 'x\\n' > x.txt && git add x.txt && ${G} commit -qm "lead plain change"`)
      const plain = c.head()
      await c.act(c.workerSession, "rebase", { commit: plain })
      expect(await c.refusedFor(c.workerSession, "rebase")).toMatchObject({ standing: "worker", source: "tool" })
      await c.act(c.lead, "rebase", { commit: plain })
      expect(await find(c.host, (e) => e.type === "baseline-rebase")).toMatchObject({ actorSessionID: c.lead, from: c.started.base.commit, to: plain })

      // The lead's own protected commit: journaled as the lead's (audit only), never accepted on that.
      const made = await c.shell(c.lead, `printf 'v2 from the lead\\n' > oracle.txt && ${G} commit -qam "lead oracle change"`)
      const leadCommit = c.head()
      expect(made).toMatchObject({ sessionID: c.lead, as: "lead", commits: [leadCommit] })
      expect(c.record().attribution[leadCommit]).toEqual({ by: c.lead, as: "lead" })
      await c.act(c.lead, "rebase", { commit: leadCommit })
      const refused = await c.refusedFor(c.lead, "rebase")
      expect(refused.delegation.commits).toEqual([expect.objectContaining({ sha: leadCommit, verdict: "unattested" })])
      expect((await find(c.host, (e) => e.type === "manager-action" && e.action === "rebase" && e.ok === false)).message).toContain(`the review is missing for ${leadCommit.slice(0, 12)}`)
      await c.act(c.lead, "bless", { arg: `oracle.txt ${leadCommit}` })
      expect((await c.refusedFor(c.lead, "bless")).delegation.commits).toEqual([expect.objectContaining({ sha: leadCommit, verdict: "unattested" })])
      expect(await blessCount(c.host)).toBe(0)
      expect((await run(c.host, "child")).base.commit).toBe(plain)
    } finally {
      await c.host.stop()
    }
  }, 300000)






  test("T310: a turn open across a plugin reload still taints the turn that overlaps it", async () => {
    const c = await child()
    const has = (f: string) => until(() => existsSync(join(c.host.project, f)) || undefined, 60000)
    try {
      await c.host.client.session.prompt({ sessionID: c.lead, text: "LONG_NOW" } as any)
      await has("a0")
      expect(c.record().openTurns).toContain(c.lead)
      await reloadRecovered(c.host)
      // The reload landed inside the lead's turn: the new engine never sees its start.
      expect(existsSync(join(c.host.project, "a0end"))).toBe(false)
      await has("a1")
      const outside = await newSession(c.host)
      await c.shell(outside, "sleep 9", { overlap: true, wait: false })
      await has("a1c")
      const leadCommit = c.head()
      const entry = await find(c.host, (e) => e.type === "commits-attributed" && e.sessionID === outside)
      expect(entry).toMatchObject({ as: "none", why: "another turn overlapped", commits: [], count: 0 })
      expect(entry.unattributed).toContain(leadCommit)
      expect(c.record().attribution[leadCommit]).toBeUndefined()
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

  test("HIGH 2: the record is host-owned: the guard covers it, and a missing record (no pinned remote) refuses", async () => {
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
      // No record: no remote was pinned, so nothing can be proven and the act is refused.
      rmSync(file)
      await c.act(c.lead, "rebase", { commit: oracle })
      expect((await c.refusedFor(c.lead, "rebase")).delegation).toMatchObject({ class: "rebase", entry: "autonomy.delegate", refused: true, commits: [expect.objectContaining({ sha: oracle, verdict: "unattested" })] })
      expect((await find(c.host, (e) => e.type === "manager-action" && e.action === "rebase" && /recorded no remote/.test(e.message))).ok).toBe(false)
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

  test("HIGH 1 (round 3): every spelling of the host store is refused; ordinary computed writes still run", async () => {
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
        ["mkdir -p backup && for f in *.txt; do cp $f backup/; done", false],
      ]
      for (const [cmd, refused] of spellings) {
        await c.shell(c.workerSession, cmd)
        if (refused) expect({ cmd, told: c.told() }).toEqual({ cmd, told: expect.stringContaining("belongs to the goal host") })
        else expect(c.told()).not.toContain("belongs to the goal host")
        expect(readFileSync(file, "utf8")).toBe(kept)
      }
      expect(existsSync(join(c.host.project, "backup", "one.txt"))).toBe(true)
    } finally {
      await c.host.stop()
    }
  }, 600000)
})
