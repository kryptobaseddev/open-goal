import { expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { GoalRpc } from "../../src/rpc"
import { goalHost, ledger, newSession, reloadRecovered, run, script, text, waitStatus } from "./goal.helpers"
import { until } from "./harness"

// T317: a worker's goal_manage request stands beside an open engine-raised
// decision instead of cancelling it, so withdrawing the request leaves the
// owner's card open, even after a reload (AC1). An owner confirmation a lead
// made moot by acting directly is closed and blocks nothing (AC2). An engine
// decision (goal_claim -> needs_review) never cancels a pending owner abort (AC3).

const goal = (id: string, check: string) => `schema: goal/v1
id: ${id}
title: Goal ${id} for decisions that stand side by side
intent: {verbatim: ${id} shows a worker request never removes the owner's open decision}
outcome: the owner decides on ${id}
non_goals: [production changes]
criteria:
  - id: C1
    statement: the owner decides
    check: ${check}
verification: {mode: host, max_rejections: 1}
`
const HUMAN = goal("human", `{kind: human, ask: "Did you review the plan?"}`)
const CHILD = goal("child", "{kind: file, path: one.txt}")
const OTHER = `schema: goal/v1
id: other
title: Unrelated report generator for the quarterly numbers
intent: {verbatim: write the quarterly numbers report into report.md}
outcome: report.md lists the quarterly numbers
non_goals: [production changes]
criteria:
  - id: C1
    statement: report.md exists
    check: {kind: file, path: report.md}
verification: {mode: host, max_rejections: 1}
`

type Host = Awaited<ReturnType<typeof goalHost>>
const prompt = (host: Host, sessionID: string, text: string) => host.client.session.prompt({ sessionID, text } as any)
const toolResults = (host: Host) => (host.fixture.requests as Array<{ messages?: any[] }>).flatMap((r) =>
  (r.messages ?? []).filter((m) => m.role === "tool").map((m) => text(m).replace(/\\"/g, '"')))
const decisionsFile = (host: Host) => {
  const path = [".cleo/goals/.owner-decisions.json", ".opencode/goals/.owner-decisions.json"].map((rel) => join(host.project, rel)).find((p) => existsSync(p))
  if (!path) throw new Error("no owner decision store")
  return JSON.parse(readFileSync(path, "utf8")).requests as Record<string, { status: string; result?: string }>
}
const targetOf = (r: any) => ({ key: `live:${r.slug}:${r.runId}`, lock: r.lock, runId: r.runId, sessionID: r.sessionID })

/** The fixture worker idles on start, then acts on a trigger: CLAIM, ABORT <slug>, WITHDRAW. */
function worker(claimOnStart: boolean) {
  const io: { targets: Record<string, unknown>; decision?: string } = { targets: {} }
  const fixture = script((req, turn) => {
    if (turn.trigger.includes("goal started") && turn.results === 0)
      return claimOnStart && /<goal_contract id=\\?"human/.test(JSON.stringify(req.messages))
        ? { toolCalls: [{ name: "goal_claim", args: { summary: "asks for review", evidence: { C1: "owner reviews" } } }] }
        : { toolCalls: [{ name: "goal_wait", args: { seconds: 900, reason: "idle" } }] }
    if (turn.results > 0) return { text: "Nothing else to do." }
    if (turn.trigger.startsWith("CLAIM_NOW")) return { toolCalls: [{ name: "goal_claim", args: { summary: "asks for review", evidence: { C1: "owner reviews" } } }] }
    const abort = turn.trigger.match(/^ABORT_NOW (\S+)/)
    if (abort) return { toolCalls: [{ name: "goal_manage", args: { action: "abort", target: io.targets[abort[1]!] } }] }
    if (turn.trigger.startsWith("WITHDRAW_NOW")) return { toolCalls: [{ name: "goal_review", args: { decisionId: io.decision, withdraw: true } }] }
    return { text: "Nothing else to do." }
  })
  return { io, fixture }
}

test("AC1: a worker's abort stands beside the needs_review card; withdrawing it leaves the card open, even after a reload", async () => {
  const { io, fixture } = worker(true)
  const host = await goalHost(fixture, { ".opencode/goals/human/goal.yaml": HUMAN })
  try {
    const rpc: any = (host.client as any).rpc(GoalRpc)
    const lead = await newSession(host)
    await host.client.session.command({ sessionID: lead, name: "goal", text: "start human" } as any)
    const reviewing = await waitStatus(host, ["needs_review"], 60000, "human")
    const raiser = reviewing.sessionID as string
    const events = () => ledger(host, "human")
    const review = String((await until(async () => (await events()).find((e) => e.type === "decision" && e.kind === "needs_review"), 20000)).decisionId)
    io.targets.human = targetOf(reviewing)

    // The worker can still ask to retire a run in needs_review; the engine's card is not cancelled by it.
    await prompt(host, raiser, "ABORT_NOW human")
    const abort = String((await until(async () => (await events()).find((e) => e.type === "decision" && e.kind === "owner-operation"), 20000)).decisionId)
    expect(await until(() => toolResults(host).find((t) => t.includes("Native abort confirmation offered")), 20000)).toBeTruthy()
    expect(decisionsFile(host)[abort]!.status).toBe("pending")
    expect(decisionsFile(host)[review]!.status).toBe("pending")

    // The worker withdraws its own request: the needs_review card is published again, still open.
    const published: string[] = []
    const off = rpc.events.on("decision", (event: any) => { if (event.data?.decisionId) published.push(event.data.decisionId) })
    try {
      await Bun.sleep(300)
      io.decision = abort
      await prompt(host, raiser, "WITHDRAW_NOW")
      await until(async () => (await events()).find((e) => e.type === "decision-withdrawn" && e.decision === abort), 20000)
      await until(() => published.includes(review), 20000)
    } finally { off() }
    expect(decisionsFile(host)[abort]!.status).toBe("withdrawn")
    expect(decisionsFile(host)[review]!.status).toBe("pending")

    // After a reload the card is still open: it is re-presented, and the owner's answer executes it.
    const asked = async () => (await events()).filter((e) => e.type === "decision-form-asked" && e.decision === review).length
    const before = await asked()
    await reloadRecovered(host, async () => (await asked()) > before)
    expect(decisionsFile(host)[review]!.status).toBe("pending")
    const act = await (host.client as any).rpc(GoalRpc).act({ sessionID: raiser, action: "approve", arg: "C1", decisionId: review })
    expect(act.ok).toBe(true)
  } finally { await host.stop() }
}, 180000)

test("AC2: an owner confirmation a lead made moot by aborting the run directly is closed and no longer blocks a worker's request", async () => {
  const { io, fixture } = worker(false)
  const host = await goalHost(fixture, { ".opencode/goals/child/goal.yaml": CHILD, ".opencode/goals/other/goal.yaml": OTHER })
  try {
    const rpc: any = (host.client as any).rpc(GoalRpc)
    const lead = await newSession(host)
    await host.client.session.command({ sessionID: lead, name: "goal", text: "start child fresh" } as any)
    const child = await waitStatus(host, ["waiting"], 60000, "child")
    const otherLead = await newSession(host)
    await host.client.session.command({ sessionID: otherLead, name: "goal", text: "start other fresh" } as any)
    const other = await waitStatus(host, ["waiting"], 60000, "other")
    const otherWorker = other.sessionID as string
    io.targets.child = targetOf(child)
    io.targets.other = targetOf(other)

    // The owner starts an abort of child from the TUI while viewing the other goal's worker session.
    const prepared = await rpc.manage({ sessionID: otherWorker, action: "abort", target: io.targets.child })
    expect(prepared).toMatchObject({ ok: true, pending: true })
    const owner = String(prepared.decisionId)
    // While it stands, that worker's own request is refused (T316).
    await prompt(host, otherWorker, "ABORT_NOW other")
    await until(() => toolResults(host).find((t) => t.includes(`Decision ${owner}`) && t.includes("this abort request was refused")), 20000)

    // The lead aborts child directly: the owner's confirmation is now moot.
    await prompt(host, lead, "ABORT_NOW child")
    await waitStatus(host, ["aborted"], 20000, "child")
    await prompt(host, otherWorker, "ABORT_NOW other")
    expect(await until(() => toolResults(host).find((t) => t.includes("Native abort confirmation offered for other")), 20000)).toBeTruthy()
    expect((await ledger(host, "other")).some((e) => e.type === "decision" && e.kind === "owner-operation" && e.origin === "tool")).toBe(true)
    expect(decisionsFile(host)[owner]!.status).toBe("cancelled")
    expect((await ledger(host, "child")).find((e) => e.type === "decision-silenced" && e.decision === owner)).toMatchObject({ code: "moot", actionExecuted: false })
    expect((await run(host, "other")).status).toBe("waiting")
  } finally { await host.stop() }
}, 180000)

test("AC3: a worker goal_claim that leads to needs_review does not cancel a pending owner abort; the owner's answer executes it", async () => {
  const { fixture } = worker(false)
  const host = await goalHost(fixture, { ".opencode/goals/human/goal.yaml": HUMAN })
  try {
    const rpc: any = (host.client as any).rpc(GoalRpc)
    const lead = await newSession(host)
    await host.client.session.command({ sessionID: lead, name: "goal", text: "start human fresh" } as any)
    const started = await waitStatus(host, ["waiting"], 60000, "human")
    const raiser = started.sessionID as string
    const prepared = await rpc.manage({ sessionID: raiser, action: "abort", target: targetOf(started) })
    expect(prepared).toMatchObject({ ok: true, pending: true })
    const owner = String(prepared.decisionId)

    await prompt(host, raiser, "CLAIM_NOW")
    await waitStatus(host, ["needs_review"], 30000, "human")
    const review = await until(async () => (await ledger(host, "human")).find((e) => e.type === "decision" && e.kind === "needs_review"), 20000)
    expect(decisionsFile(host)[String(review.decisionId)]!.status).toBe("pending")
    expect(decisionsFile(host)[owner]!.status).toBe("pending")

    const act = await rpc.act({ sessionID: raiser, action: "abort", decisionId: owner })
    expect(act.ok).toBe(true)
    await waitStatus(host, ["aborted"], 20000, "human")
  } finally { await host.stop() }
}, 180000)
