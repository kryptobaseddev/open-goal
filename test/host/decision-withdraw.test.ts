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

type IO = { target?: Record<string, unknown>; decision?: string; ask?: boolean }
/** The fixture worker: idles on start (or claims the human goal), raises an abort, withdraws io.decision, reads its status. */
function withdrawWorker() {
  const io: IO = {}
  const asked = new Set<string>()
  const worker = script((req, turn) => {
    if (turn.trigger.includes("goal started") && turn.results === 0 && /<goal_contract id=\\?"human/.test(JSON.stringify(req.messages)))
      return { toolCalls: [{ name: "goal_claim", args: { summary: "asks for review", evidence: { C1: "owner reviews" } } }] }
    if (turn.trigger.includes("goal started") && turn.results === 0) return { toolCalls: [{ name: "goal_wait", args: { seconds: 900, reason: "idle" } }] }
    const lines = turn.trigger.split("\n")
    const payload = lines.find((s) => s.startsWith("GOAL_DECISION_JSON:"))
    const presentation = lines.find((s) => s.startsWith("GOAL_DECISION_ASK:"))
    if (payload && presentation && io.ask && !asked.has(presentation) && turn.results === 0) {
      asked.add(presentation)
      return { toolCalls: [{ name: "question", args: JSON.parse(payload.slice("GOAL_DECISION_JSON:".length)) }] }
    }
    if (turn.trigger.includes("resumed") && turn.results === 0) return { delayMs: 4000, text: "slow work after resume" }
    if (turn.trigger.startsWith("ABORT_NOW") && turn.results === 0) return { toolCalls: [{ name: "goal_manage", args: { action: "abort", target: io.target } }] }
    if (turn.trigger.startsWith("WITHDRAW_NOW") && turn.results === 0) return { toolCalls: [{ name: "goal_review", args: { decisionId: io.decision, withdraw: true } }] }
    if (turn.trigger.startsWith("STATUS_NOW") && turn.results === 0) return { toolCalls: [{ name: "goal_status", args: {} }] }
    return { text: "Nothing else to do." }
  })
  return { io, worker }
}

test("the raiser, or a lead above it, withdraws a pending confirmation: journaled, never re-presented, old nonce and form refused", async () => {
  const { io, worker } = withdrawWorker()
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
    const paused = await waitStatus(host, ["paused"], 15000, "child")
    // (2) the pause names the withdrawal and the lead, never the owner's Esc.
    expect(paused.reason).toBe(`interrupted: decision ${led} was withdrawn by session ${lead}`)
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

    // (a) The withdrawal is spent on the interrupt it caused: after a resume, an owner Esc is the owner's.
    const target = io.target as any
    const live = await run(host, "child")
    expect((await rpc.manage({ sessionID: lead, action: "resume", target: { ...target, lock: live.lock } })).ok).toBe(true)
    await until(() => (host.fixture.requests as any[]).some((r) => JSON.stringify(r.messages ?? []).includes("slow work after resume") || r.tools?.length && JSON.stringify(r.messages ?? []).includes("resumed")), 20000)
    await Bun.sleep(500)
    await host.client.session.interrupt({ sessionID: raiser } as any)
    const esc = await until(async () => { const r = await run(host, "child"); return r.status === "paused" && r.reason !== paused.reason ? r : undefined }, 20000)
    expect(esc.reason).toMatch(/interrupted by you/)
  } finally { await host.stop() }
}, 180000)


const HUMAN = `schema: goal/v1
id: human
title: Goal that stops for the owner's review
intent: {verbatim: the engine raises a needs_review decision}
outcome: the owner reviewed the plan
non_goals: [production changes]
criteria:
  - id: C1
    statement: the owner reviewed the plan
    check: {kind: human, ask: "Did you review the plan?"}
verification: {mode: host, max_rejections: 1}
`

test("an engine-raised needs_review decision and a confirmation the owner started in the TUI cannot be withdrawn by any session", async () => {
  const { io, worker } = withdrawWorker()
  const host = await goalHost(worker, { ".opencode/goals/child/goal.yaml": CHILD, ".opencode/goals/human/goal.yaml": HUMAN })
  try {
    const rpc: any = (host.client as any).rpc(GoalRpc)
    // Engine-raised: the run's own session cannot withdraw its needs_review decision.
    const reviewer = await newSession(host)
    await host.client.session.command({ sessionID: reviewer, name: "goal", text: "start human" } as any)
    await waitStatus(host, ["needs_review"], 60000, "human")
    const review = await until(async () => (await ledger(host, "human")).find((e) => e.type === "decision" && e.kind === "needs_review"), 20000)
    io.decision = String(review.decisionId)
    await prompt(host, reviewer, "WITHDRAW_NOW")
    await until(() => toolResults(host).find((t) => t.includes(`${io.decision} is a needs_review decision the engine raised`)), 20000)
    expect((await ledger(host, "human")).some((e) => e.type === "decision-withdrawn")).toBe(false)

    // (b) The owner's click on an abort the worker already raised adopts that record: the worker can no longer withdraw it.
    const human = await run(host, "human")
    io.target = { key: `live:human:${human.runId}`, lock: human.lock, runId: human.runId, sessionID: reviewer }
    io.ask = false
    await prompt(host, reviewer, "ABORT_NOW")
    const raised = await until(async () => (await ledger(host, "human")).find((e) => e.type === "decision" && e.kind === "owner-operation"), 20000)
    const clicked = await rpc.manage({ sessionID: reviewer, action: "abort", target: io.target })
    expect(clicked).toMatchObject({ ok: true, pending: true, decisionId: raised.decisionId })
    io.decision = String(raised.decisionId)
    await prompt(host, reviewer, "WITHDRAW_NOW")
    await until(() => toolResults(host).find((t) => t.includes(`${io.decision} is a confirmation the owner started`)), 20000)
    expect((await ledger(host, "human")).some((e) => e.type === "decision-withdrawn")).toBe(false)

    // Owner-started: the TUI manager's abort is stored under the viewed (worker) session, but it is the owner's.
    const lead = await newSession(host)
    await host.client.session.command({ sessionID: lead, name: "goal", text: "start child fresh" } as any)
    const started = await waitStatus(host, ["waiting"], 60000, "child")
    const workerSession = started.sessionID as string
    const prepared = await rpc.manage({ sessionID: workerSession, action: "abort", target: { key: `live:child:${started.runId}`, lock: started.lock, runId: started.runId, sessionID: workerSession } })
    expect(prepared).toMatchObject({ ok: true, pending: true })
    io.decision = String(prepared.decisionId)
    for (const actor of [workerSession, lead]) {
      const before = toolResults(host).filter((t) => t.includes("a confirmation the owner started")).length
      await prompt(host, actor, "WITHDRAW_NOW")
      await until(() => toolResults(host).filter((t) => t.includes("a confirmation the owner started")).length > before, 20000)
    }
    expect((await ledger(host, "child")).some((e) => e.type === "decision-withdrawn")).toBe(false)
    expect((await run(host, "child")).status).toBe("waiting")
  } finally { await host.stop() }
}, 180000)
