import { expect, test } from "bun:test"
import { GoalRpc } from "../../src/rpc"
import { goalHost, ledger, newSession, run, script, text, waitStatus } from "./goal.helpers"
import { until } from "./harness"

// T313: a pending owner decision a session raised itself (a goal_manage
// confirmation) can be withdrawn by that session, or by a lead above it,
// before the owner answers. The withdrawal is journaled with the withdrawing
// session, the decision is never re-presented, its old form and nonce are
// refused as withdrawn and nothing executes, and the transcript and
// goal_status say who withdrew it.

const CHILD = `schema: goal/v1
id: child
title: Child goal that asks to retire itself
intent: {verbatim: a worker raises an abort confirmation and takes it back}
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

/** Every tool result the fixture model has been sent so far. */
const toolResults = (host: Host) => (host.fixture.requests as Array<{ messages?: any[] }>).flatMap((r) =>
  (r.messages ?? []).filter((m) => m.role === "tool").map((m) => text(m).replace(/\\"/g, '"')))
const transcript = async (host: Host, sessionID: string) =>
  (((await (host.client as any).session.context({ sessionID }).catch(() => [])) ?? []) as any[]).map((m) => `${m.text ?? ""}`).join("\n")

test("the raiser, or a lead above it, withdraws a pending confirmation: journaled, never re-presented, old nonce and form refused", async () => {
  const io: { target?: Record<string, unknown>; decision?: string; ask?: boolean } = {}
  const asked = new Set<string>()
  const worker = script((req, turn) => {
    if (turn.trigger.includes("goal started") && turn.results === 0) return { toolCalls: [{ name: "goal_wait", args: { seconds: 900, reason: "idle" } }] }
    const lines = turn.trigger.split("\n")
    const payload = lines.find((s) => s.startsWith("GOAL_DECISION_JSON:"))
    const presentation = lines.find((s) => s.startsWith("GOAL_DECISION_ASK:"))
    if (payload && presentation && io.ask && !asked.has(presentation) && turn.results === 0) {
      asked.add(presentation)
      return { toolCalls: [{ name: "question", args: JSON.parse(payload.slice("GOAL_DECISION_JSON:".length)) }] }
    }
    if (turn.trigger.startsWith("ABORT_NOW") && turn.results === 0) return { toolCalls: [{ name: "goal_manage", args: { action: "abort", target: io.target } }] }
    if (turn.trigger.startsWith("WITHDRAW_NOW") && turn.results === 0) return { toolCalls: [{ name: "goal_review", args: { decisionId: io.decision, withdraw: true } }] }
    if (turn.trigger.startsWith("STATUS_NOW") && turn.results === 0) return { toolCalls: [{ name: "goal_status", args: {} }] }
    return { text: "Nothing else to do." }
  })
  const host = await goalHost(worker, { ".opencode/goals/child/goal.yaml": CHILD })
  try {
    const rpc: any = (host.client as any).rpc(GoalRpc)
    const lead = await newSession(host)
    await host.client.session.command({ sessionID: lead, name: "goal", text: "start child fresh" } as any)
    const started = await waitStatus(host, ["waiting"], 60000, "child")
    const raiser = started.sessionID as string
    expect(started.parentSessionID).toBe(lead)
    io.target = { key: `live:child:${started.runId}`, lock: started.lock, runId: started.runId, sessionID: raiser }
    const events = () => ledger(host, "child")
    const raise = async () => {
      const before = new Set((await events()).filter((e) => e.type === "decision").map((e) => e.decision ?? e.decisionId))
      await prompt(host, raiser, "ABORT_NOW")
      const raised = await until(async () => (await events()).find((e) => e.type === "decision" && e.kind === "owner-operation" && !before.has(e.decisionId)), 20000)
      return String(raised.decisionId)
    }
    const withdrawnEvent = (id: string) => until(async () => (await events()).find((e) => e.type === "decision-withdrawn" && e.decision === id), 20000)

    // AC1: the raising session withdraws its own confirmation.
    io.ask = false
    const own = await raise()
    io.decision = own
    // A session outside the goal's lineage is refused; the decision stays open.
    const stranger = await newSession(host)
    await prompt(host, stranger, "WITHDRAW_NOW")
    await until(() => toolResults(host).find((t) => t.includes("this session is neither")), 20000)
    expect((await events()).some((e) => e.type === "decision-withdrawn")).toBe(false)
    await prompt(host, raiser, "WITHDRAW_NOW")
    expect(await withdrawnEvent(own)).toMatchObject({ kind: "owner-operation", raisedBy: raiser, withdrawnBy: raiser, as: "raiser", actionExecuted: false })
    // Never re-presented: ordinary turn ends ask no form for it.
    const asks = async (id: string) => (await events()).filter((e) => e.type === "decision-form-asked" && e.decision === id).length
    const asksBefore = await asks(own)
    await prompt(host, raiser, "just checking in")
    await Bun.sleep(800)
    expect(await asks(own)).toBe(asksBefore)
    // AC2: its nonce is refused as withdrawn and nothing executes.
    const act = await rpc.act({ sessionID: raiser, action: "abort", decisionId: own })
    expect(act.ok).toBe(false)
    expect(act.message).toContain(`withdrawn by session ${raiser}`)
    const review = await rpc.review({ sessionID: raiser, decisionId: own })
    expect(review.ok).toBe(false)
    expect(review.message).toContain("withdrawn")

    // A lead above the raiser withdraws an open form: the form closes.
    io.ask = true
    const led = await raise()
    io.decision = led
    const formOf = async () => ((await (host.client.session.form as any).list({ sessionID: raiser })) as any[]).find((f) => JSON.stringify(f).includes(led))
    const form = await until(formOf, 20000)
    await prompt(host, lead, "WITHDRAW_NOW")
    expect(await withdrawnEvent(led)).toMatchObject({ raisedBy: raiser, withdrawnBy: lead, as: "lead", actionExecuted: false })
    await until(async () => !(await formOf()), 20000)
    // AC2: an answer to the old form is refused (the host may reject it outright), and nothing executes.
    const field = form.fields[0]
    await (host.client.session.form as any).reply({ sessionID: raiser, formID: form.id, answer: { [field.key]: field.options.find((o: any) => o.label === "Abort selected goal").value } }).catch(() => {})
    const replay = await rpc.act({ sessionID: raiser, action: "abort", decisionId: led })
    expect(replay).toMatchObject({ ok: false })
    expect(replay.message).toContain(`withdrawn by session ${lead}`)
    await Bun.sleep(800)
    // Closing the open question form ends the worker's blocked question turn,
    // which the host reports as an interruption (S8: the run pauses); the goal is never aborted.
    expect(["waiting", "paused"]).toContain((await run(host, "child")).status)
    expect((await events()).some((e) => e.type === "aborted" || e.type === "decision-resolved")).toBe(false)

    // AC3: goal_status and the transcript (as the raiser's next turn renders it) say who withdrew each decision.
    await Bun.sleep(500)
    await prompt(host, raiser, "STATUS_NOW")
    const status = await until(() => toolResults(host).find((t) => t.includes("authorityActs") && t.includes(led)), 20000)
    expect(status).toContain("decision-withdrawn")
    expect(status).toContain(lead)
    const rows = await until(async () => {
      const rows = await transcript(host, raiser)
      return rows.includes(`withdrawn by session ${lead}, a lead above raising session ${raiser}`) ? rows : undefined
    }, 20000)
    expect(rows).toContain(`Owner decision ${own}`)
    expect(rows).toContain(`withdrawn by session ${raiser} before it was answered`)
  } finally { await host.stop() }
}, 180000)
