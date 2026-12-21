import { describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { GoalRpc } from "../../src/rpc"
import { goalHost, ledger, newSession, run, script, waitStatus } from "./goal.helpers"
import { until } from "./harness"

// T207 — goals run without a human. A lead acts on the goal it launched
// (its host-recorded parent) through goal_manage, every act journaled with the
// acting session; the goal's own worker, and anything spawned below it, is
// refused bless/approve/reject/rebase whether typed or by tool; no lineage
// session accepts a protected change; and no agent act decides a host or
// verifier criterion. The rules are pinned in
// test/unit/authority.test.ts; this file proves the wiring on a real host.

const CHILD = `schema: goal/v1
id: child
title: Child goal under a lead
intent: {verbatim: the lead signs off the child's human review without a person}
outcome: the child marker exists and the lead's sign-off is recorded
non_goals: [production changes, fake consent]
criteria:
  - id: C1
    statement: the lead reviewed the child's plan
    check: {kind: human, ask: "Did the lead review the plan?"}
  - id: C2
    statement: one.txt exists
    check: {kind: file, path: one.txt}
protect: ["oracle.txt"]
verification: {mode: host, max_rejections: 1}
`

const GRAND = `schema: goal/v1
id: grand
title: Grandchild spawned by the child's worker
intent: {verbatim: a goal the child worker launches for itself to delegate}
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
const command = (host: Host, sessionID: string, text: string) => host.client.session.command({ sessionID, name: "goal", text } as any)
const prompt = (host: Host, sessionID: string, text: string) => host.client.session.prompt({ sessionID, text } as any)
const find = (host: Host, slug: string, pick: (e: any) => boolean) => until(async () => (await ledger(host, slug)).find(pick), 30000)

describe("parent acts (T207)", () => {
  test("the lead acts on its child with no human; the worker and its own spawn cannot judge the child", async () => {
    const io: { target?: Record<string, unknown>; arg?: string; action?: string } = {}
    const worker = script((req, turn) => {
      const all = JSON.stringify(req.messages)
      if (turn.trigger.includes("goal started") && turn.results === 0) {
        if (/<goal_contract id=\\?"child/.test(all)) return { toolCalls: [{ name: "goal_claim", args: { summary: "child asks for review", evidence: { C1: "lead reviews", C2: "one.txt" } } }] }
        return { toolCalls: [{ name: "goal_wait", args: { seconds: 900, reason: "idle" } }] }
      }
      if (turn.trigger.includes("STATUS_NOW") && turn.results === 0) return { toolCalls: [{ name: "goal_status", args: {} }] }
      if (turn.trigger.includes("ACT_NOW") && turn.results === 0)
        return { toolCalls: [{ name: "goal_manage", args: { action: io.action, target: io.target, ...(io.arg ? { arg: io.arg } : {}) } }] }
      return { text: "Nothing else to do." }
    })
    const host = await goalHost(worker, { ".opencode/goals/child/goal.yaml": CHILD, ".opencode/goals/grand/goal.yaml": GRAND })
    try {
      // The lead launches the child fresh: the host records the lead as parent.
      const lead = await newSession(host)
      await command(host, lead, "start child fresh")
      const started = await waitStatus(host, ["needs_review"], 60000, "child")
      const workerSession = started.sessionID as string
      expect(workerSession).not.toBe(lead)
      expect(started.parentSessionID).toBe(lead)
      expect(await find(host, "child", (e) => e.type === "start")).toMatchObject({ parentSessionID: lead, sessionID: workerSession })
      const target = () => ({ key: `live:child:${started.runId}`, lock: started.lock, runId: started.runId, sessionID: workerSession })
      const act = async (sessionID: string, action: string, arg?: string, to: Record<string, unknown> = target()) => {
        Object.assign(io, { target: to, action, arg })
        await prompt(host, sessionID, `ACT_NOW ${action} ${arg ?? ""}`)
      }

      // AC2 — the worker's tool call is refused, and nothing changes.
      await act(workerSession, "approve", "C1")
      expect(await find(host, "child", (e) => e.type === "lineage-refused" && e.source === "tool" && e.actorSessionID === workerSession && e.action === "approve")).toMatchObject({ standing: "worker" })
      expect((await run(host, "child")).criteria.C1.status).not.toBe("pass")
      // The RPC is the TUI and owner surface (the worker model has only tools):
      // the dashboard's approve in the goal's own session stays allowed, audited.
      const rpc = (host.client as any).rpc(GoalRpc)
      expect((await rpc.act({ sessionID: workerSession, action: "approve", arg: "C1" })).ok).toBe(true)
      expect(await find(host, "child", (e) => e.type === "authority-act" && e.action === "approve")).toMatchObject({ standing: "worker-session-rpc", source: "rpc", authority: "guardrail", actorSessionID: workerSession, ok: true })
      expect((await run(host, "child")).criteria.C1).toMatchObject({ status: "pass", by: "human" })
      await until(async () => ((await run(host, "child")).status !== "verifying" ? true : undefined), 30000)
      // The owner's typed /goal in the goal's own session (the composer; the
      // worker model has only tools) stays allowed, audited.
      await command(host, workerSession, "reject C1 the owner wants a better plan")
      expect(await find(host, "child", (e) => e.type === "authority-act" && e.action === "reject")).toMatchObject({ standing: "worker-session-typed", source: "command", authority: "guardrail", actorSessionID: workerSession, ok: true })
      expect((await run(host, "child")).criteria.C1).toMatchObject({ status: "fail", by: "human" })

      // AC3 — the lead cannot decide a host-checked criterion.
      await act(lead, "approve", "C2")
      await find(host, "child", (e) => e.type === "lineage-refused" && e.actorSessionID === lead && e.action === "approve")
      expect((await run(host, "child")).criteria.C2.status).not.toBe("pass")

      // AC1 — the lead signs off the kind:human criterion directly, journaled.
      await act(lead, "approve", "C1")
      const signed = await find(host, "child", (e) => e.type === "parent-act" && e.action === "approve" && e.ok === true)
      expect(signed.agent).toBe("build")
      expect(signed).toMatchObject({ actorSessionID: lead, standing: "parent", parentOf: workerSession, source: "tool", authority: "guardrail", runId: started.runId, arg: "C1" })
      expect(await find(host, "child", (e) => e.type === "approve" && e.actorSessionID === lead)).toMatchObject({ criterion: "C1" })
      expect((await run(host, "child")).criteria.C1).toMatchObject({ status: "pass", by: "human" })
      expect((await run(host, "child")).criteria.C2.status).not.toBe("pass")

      // Rule 2 — a protected change is refused to every lineage session, the
      // parent included; the owner's session outside the lineage blesses it.
      await until(async () => ((await run(host, "child")).status !== "verifying" ? true : undefined), 30000)
      writeFileSync(join(host.project, "oracle.txt"), "owner-directed oracle change\n")
      git(host.project, "commit", "-qam", "test: oracle change")
      const changed = git(host.project, "rev-parse", "HEAD")
      await act(lead, "bless", `oracle.txt ${changed}`)
      const refused = await find(host, "child", (e) => e.type === "lineage-refused" && e.action === "bless" && e.standing === "parent")
      expect(refused).toMatchObject({ source: "tool", authority: "guardrail", actorSessionID: lead })
      expect((await ledger(host, "child")).filter((e) => e.type === "protected-bless")).toHaveLength(0)
      const owner = await newSession(host)
      await command(host, owner, `bless child oracle.txt ${changed}`)
      expect(await find(host, "child", (e) => e.type === "protected-bless")).toMatchObject({ commit: changed, actorSessionID: owner })

      // goal_status surfaces the most recent authority acts to the worker.
      await prompt(host, workerSession, "STATUS_NOW")
      await until(() => host.fixture.requests.some((r) => JSON.stringify(r.messages).includes("authorityActs")), 30000)

      // Rule 5 — the child's worker launches its own goal; that goal's worker
      // stands below the child and is refused.
      await command(host, workerSession, "start grand fresh")
      const grand = await waitStatus(host, ["waiting"], 60000, "grand")
      expect(grand.parentSessionID).toBe(workerSession)
      const spawned = grand.sessionID as string
      await act(spawned, "approve", "C1")
      expect(await find(host, "child", (e) => e.type === "lineage-refused" && e.actorSessionID === spawned)).toMatchObject({ standing: "descendant", action: "approve", source: "tool", authority: "guardrail" })
      expect((await ledger(host, "child")).filter((e) => e.type === "protected-bless")).toHaveLength(1)

      // Q2 — a lead above the parent executes directly too, abort included,
      // audited as a parent-act with standing "ancestor".
      const grandTarget = { key: `live:grand:${grand.runId}`, lock: grand.lock, runId: grand.runId, sessionID: spawned }
      await act(lead, "pause", undefined, grandTarget)
      expect(await find(host, "grand", (e) => e.type === "parent-act" && e.action === "pause")).toMatchObject({ standing: "ancestor", actorSessionID: lead, parentOf: spawned, ok: true })
      await act(lead, "abort", undefined, grandTarget)
      expect(await find(host, "grand", (e) => e.type === "parent-act" && e.action === "abort")).toMatchObject({ standing: "ancestor", ok: true })
      expect((await run(host, "grand")).status).toBe("aborted")
    } finally {
      await host.stop()
    }
  }, 300000)
})
