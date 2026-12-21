import { describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { goalHost, ledger, newSession, run, script, waitStatus } from "./goal.helpers"
import { until } from "./harness"

// T197 AC2 — a contract autonomy.delegate entry lets a non-worker lead run a
// delegated bless or rebase through goal_manage, with no human, and the ledger
// records the delegation it used. The worker is still refused, and (ADR-097 A1
// section 8) a delegated protected act by the goal's own lineage runs only
// when every protected-path commit in its range is outside the worker run: a
// commit the host saw appear during a worker turn refuses it. The rule itself
// is pinned in test/unit/delegation.test.ts.

const CHILD = `schema: goal/v1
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
autonomy: {delegate: [bless, rebase]}
verification: {mode: host, max_rejections: 1}
`

type Host = Awaited<ReturnType<typeof goalHost>>
const env = { ...process.env, GIT_AUTHOR_NAME: "lead", GIT_AUTHOR_EMAIL: "l@l", GIT_COMMITTER_NAME: "lead", GIT_COMMITTER_EMAIL: "l@l" }
const git = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", ...args], { cwd, env }).stdout.toString().trim()
const command = (host: Host, sessionID: string, text: string) => host.client.session.command({ sessionID, name: "goal", text } as any)
const prompt = (host: Host, sessionID: string, text: string) => host.client.session.prompt({ sessionID, text } as any)
const find = (host: Host, pick: (e: any) => boolean) => until(async () => (await ledger(host, "child")).find(pick), 30000)
  .catch(async (error) => { throw new Error(`${error}; ledger tail: ${JSON.stringify((await ledger(host, "child")).slice(-6)).slice(-2500)}`) })

describe("delegated owner acts (T197)", () => {
  test("a non-worker lead runs a delegated bless, journaled; the worker is refused; a worker-made protected commit refuses the delegation", async () => {
    const io: { target?: Record<string, unknown>; arg?: string; action?: string; commit?: string } = {}
    const worker = script((_req, turn) => {
      if (turn.trigger.includes("goal started") && turn.results === 0)
        return { toolCalls: [{ name: "goal_claim", args: { summary: "child asks for review", evidence: { C1: "lead reviews", C2: "one.txt" } } }] }
      if (turn.trigger.includes("ACT_NOW") && turn.results === 0)
        return { toolCalls: [{ name: "goal_manage", args: { action: io.action, target: io.target, ...(io.arg ? { arg: io.arg } : {}), ...(io.commit ? { commit: io.commit } : {}) } }] }
      if (turn.trigger.includes("PICK_NOW") && turn.results === 0)
        return { toolCalls: [{ name: "shell", args: { command: "git -c user.name=worker -c user.email=w@w cherry-pick worker-oracle" } }] }
      return { text: "Nothing else to do." }
    })
    const host = await goalHost(worker, { ".opencode/goals/child/goal.yaml": CHILD, "one.txt": "one\n", "oracle.txt": "v1\n" })
    try {
      const lead = await newSession(host)
      await command(host, lead, "start child fresh")
      const started = await waitStatus(host, ["needs_review"], 60000, "child")
      const workerSession = started.sessionID as string
      expect(started.parentSessionID).toBe(lead)
      const target = { key: `live:child:${started.runId}`, lock: started.lock, runId: started.runId, sessionID: workerSession }
      // The lead lands an oracle change outside every worker turn (the child idles in review).
      // A commit landing while a worker turn is in flight counts as the worker's: fail closed.
      writeFileSync(join(host.project, "oracle.txt"), "v2 from the lead\n")
      git(host.project, "commit", "-qam", "test: lead oracle change")
      const leadCommit = git(host.project, "rev-parse", "HEAD")

      const act = async (sessionID: string, action: string, extra: { arg?: string; commit?: string } = {}) => {
        Object.assign(io, { target, action, arg: extra.arg, commit: extra.commit })
        await prompt(host, sessionID, `ACT_NOW ${action}`)
      }


      // The worker is never a delegate.
      await act(workerSession, "bless", { arg: `oracle.txt ${leadCommit}` })
      expect(await find(host, (e) => e.type === "lineage-refused" && e.action === "bless" && e.actorSessionID === workerSession)).toMatchObject({ standing: "worker", source: "tool" })
      expect((await ledger(host, "child")).filter((e) => e.type === "protected-bless")).toHaveLength(0)

      // The lead (the recorded parent) runs the delegated bless with no human.
      await act(lead, "bless", { arg: `oracle.txt ${leadCommit}` })
      const blessed = await find(host, (e) => e.type === "protected-bless")
      expect(blessed).toMatchObject({ by: "delegate", path: "oracle.txt", commit: leadCommit, actorSessionID: lead, delegation: { class: "bless", entry: "autonomy.delegate", lock: started.lock, standing: "parent", to: leadCommit } })
      expect(blessed.delegation.commits).toEqual([expect.objectContaining({ sha: leadCommit, verdict: "outside" })])
      expect(await find(host, (e) => e.type === "parent-act" && e.action === "bless" && e.ok === true)).toMatchObject({ actorSessionID: lead, standing: "parent", source: "tool", authority: "guardrail", delegation: { class: "bless", entry: "autonomy.delegate" } })
      expect((await run(host, "child")).blessed).toEqual([expect.objectContaining({ path: "oracle.txt", commit: leadCommit })])

      // A protected commit made during a worker turn refuses the delegation.
      const branch = git(host.project, "rev-parse", "--abbrev-ref", "HEAD")
      git(host.project, "checkout", "-qb", "worker-oracle")
      writeFileSync(join(host.project, "oracle.txt"), "v3 from the worker\n")
      git(host.project, "commit", "-qam", "worker oracle edit")
      git(host.project, "checkout", "-q", branch)
      const before = git(host.project, "rev-parse", "HEAD")
      await prompt(host, workerSession, "PICK_NOW")
      const picked = await until(async () => { const head = git(host.project, "rev-parse", "HEAD"); return head !== before ? head : undefined }, 30000)
        .catch((error) => { throw new Error(`${error}; last requests: ${JSON.stringify(host.fixture.requests.slice(-2).map((r) => r.messages.slice(-3))).slice(-1500)}`) })
      await until(async () => ((await run(host, "child")).workerCommits?.commits.includes(picked) ? true : undefined), 30000)

      await act(lead, "rebase", { commit: picked })
      const refused = await find(host, (e) => e.type === "lineage-refused" && e.action === "rebase" && e.actorSessionID === lead)
      expect(refused).toMatchObject({ standing: "parent", source: "tool", delegation: { class: "rebase", refused: true } })
      expect(refused.delegation.commits).toContainEqual(expect.objectContaining({ sha: picked, verdict: "worker" }))
      await act(lead, "bless", { arg: `oracle.txt ${picked}` })
      await find(host, (e) => e.type === "lineage-refused" && e.action === "bless" && e.actorSessionID === lead)
      expect((await run(host, "child")).base.commit).toBe(started.base.commit)
      expect((await ledger(host, "child")).filter((e) => e.type === "protected-bless")).toHaveLength(1)
    } finally {
      await host.stop()
    }
  }, 300000)
})
