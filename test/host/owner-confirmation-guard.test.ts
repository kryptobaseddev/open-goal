import { expect, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { GoalRpc } from "../../src/rpc"
import { goalHost, ledger, newSession, run, script, text, waitStatus } from "./goal.helpers"
import { until } from "./harness"

// T316: a pending confirmation the owner started stays the owner's. A record
// written without raisedBy is judged from its ledger origin (TUI or migrate is
// the owner's, an unknown origin is the owner's too), and a worker's new
// goal_manage request is refused rather than superseding it (T197).

const CHILD = `schema: goal/v1
id: child
title: Child goal under an owner confirmation
intent: {verbatim: the owner starts an abort and the worker cannot take it away}
outcome: one.txt exists
non_goals: [production changes]
criteria:
  - id: C1
    statement: one.txt exists
    check: {kind: file, path: one.txt}
verification: {mode: host, max_rejections: 1}
`

type Host = Awaited<ReturnType<typeof goalHost>>
const prompt = (host: Host, sessionID: string, text: string) => host.client.session.prompt({ sessionID, text } as any)
const toolResults = (host: Host) => (host.fixture.requests as Array<{ messages?: any[] }>).flatMap((r) =>
  (r.messages ?? []).filter((m) => m.role === "tool").map((m) => text(m).replace(/\\"/g, '"')))
/** The first project file of these that exists. */
const locate = (host: Host, rels: string[]) => {
  const path = rels.map((rel) => join(host.project, rel)).find((p) => existsSync(p))
  if (!path) throw new Error(`none of ${rels.join(", ")} exists`)
  return path
}
/** Rewrite a decision record as one written before raisedBy existed. */
const dropRaisedBy = (host: Host, id: string) => {
  const file = locate(host, [".cleo/goals/.owner-decisions.json", ".opencode/goals/.owner-decisions.json"])
  const data = JSON.parse(readFileSync(file, "utf8"))
  delete data.requests[id].extra.raisedBy
  writeFileSync(file, JSON.stringify(data, null, 2))
}
/** Rewrite a decision's ledger line as one written before origin existed. */
const dropOrigin = (host: Host, id: string) => {
  const file = locate(host, [".cleo/goals/child/ledger.jsonl", ".opencode/goals/child/ledger.jsonl"])
  const lines = readFileSync(file, "utf8").trimEnd().split("\n").map((line) => {
    const e = JSON.parse(line)
    if (e.type === "decision" && e.decisionId === id) delete e.origin
    return JSON.stringify(e)
  })
  writeFileSync(file, `${lines.join("\n")}\n`)
}

test("an owner-started confirmation without raisedBy stays the owner's, and a worker request cannot supersede it", async () => {
  const io: { target?: Record<string, unknown>; decision?: string } = {}
  const worker = script((_req, turn) => {
    if (turn.trigger.includes("goal started") && turn.results === 0) return { toolCalls: [{ name: "goal_wait", args: { seconds: 900, reason: "idle" } }] }
    if (turn.results > 0) return { text: "Nothing else to do." }
    if (turn.trigger.startsWith("ABORT_NOW")) return { toolCalls: [{ name: "goal_manage", args: { action: "abort", target: io.target } }] }
    if (turn.trigger.startsWith("PAUSE_NOW")) return { toolCalls: [{ name: "goal_manage", args: { action: "pause", target: io.target } }] }
    if (turn.trigger.startsWith("WITHDRAW_NOW")) return { toolCalls: [{ name: "goal_review", args: { decisionId: io.decision, withdraw: true } }] }
    return { text: "Nothing else to do." }
  })
  const host = await goalHost(worker, { ".opencode/goals/child/goal.yaml": CHILD })
  try {
    const rpc: any = (host.client as any).rpc(GoalRpc)
    const lead = await newSession(host)
    await host.client.session.command({ sessionID: lead, name: "goal", text: "start child fresh" } as any)
    const started = await waitStatus(host, ["waiting"], 60000, "child")
    const raiser = started.sessionID as string
    io.target = { key: `live:child:${started.runId}`, lock: started.lock, runId: started.runId, sessionID: raiser }
    const events = () => ledger(host, "child")
    const decisionLine = (id: string) => until(async () => (await events()).find((e) => e.type === "decision" && e.decisionId === id), 20000)
    const refusals = (needle: string) => toolResults(host).filter((t) => t.includes(needle)).length
    const withdraw = async (id: string, needle: string) => {
      io.decision = id
      const before = refusals(needle)
      await prompt(host, raiser, "WITHDRAW_NOW")
      await until(() => refusals(needle) > before, 20000)
    }

    // AC1 (tool origin): the worker's own abort, rewritten without raisedBy, is judged from its ledger origin and stays withdrawable.
    await prompt(host, raiser, "ABORT_NOW")
    const own = await until(async () => (await events()).find((e) => e.type === "decision" && e.kind === "owner-operation"), 20000)
    expect(own.origin).toBe("tool")
    dropRaisedBy(host, String(own.decisionId))
    io.decision = String(own.decisionId)
    await prompt(host, raiser, "WITHDRAW_NOW")
    expect(await until(async () => (await events()).find((e) => e.type === "decision-withdrawn" && e.decision === own.decisionId), 20000)).toMatchObject({ as: "raiser" })

    // AC1 (TUI origin): the owner's abort from the manager, rewritten without raisedBy, is the owner's.
    const prepared = await rpc.manage({ sessionID: raiser, action: "abort", target: io.target })
    expect(prepared).toMatchObject({ ok: true, pending: true })
    const owner = String(prepared.decisionId)
    expect((await decisionLine(owner)).origin).toBe("tui")
    dropRaisedBy(host, owner)
    await withdraw(owner, `${owner} is a confirmation the owner started`)

    // AC2: the worker's new goal_manage request would cancel it; it is refused and the owner's stands.
    const decisionsBefore = (await events()).filter((e) => e.type === "decision").length
    await prompt(host, raiser, "PAUSE_NOW")
    const refused = await until(() => toolResults(host).find((t) => t.includes(`Decision ${owner}`) && t.includes("this pause request was refused")), 20000)
    expect(refused).toContain("It stands until the owner answers it.")
    expect((await events()).filter((e) => e.type === "decision").length).toBe(decisionsBefore)
    expect((await run(host, "child")).status).toBe("waiting")

    // AC1 (unknown origin): with neither raisedBy nor a ledger origin, it is the owner's (fail closed).
    dropOrigin(host, owner)
    expect((await decisionLine(owner)).origin).toBeUndefined()
    await withdraw(owner, `${owner} is a confirmation the owner started`)
    expect((await events()).filter((e) => e.type === "decision-withdrawn")).toHaveLength(1)

    // The owner's confirmation was never cancelled: the owner's answer executes it.
    const act = await rpc.act({ sessionID: raiser, action: "abort", decisionId: owner })
    expect(act.ok).toBe(true)
    await waitStatus(host, ["aborted"], 20000, "child")
  } finally { await host.stop() }
}, 180000)
