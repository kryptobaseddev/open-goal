import { expect, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { GoalRpc } from "../../src/rpc"
import { OpenDecisions } from "../../src/tui/open-decisions"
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
  const io: { targets: Record<string, unknown>; decision?: string; askFor?: string } = { targets: {} }
  const fixture = script((req, turn) => {
    // Opens the question form of the decision named by io.askFor, and no other.
    const payload = turn.trigger.split("\n").find((l) => l.startsWith("GOAL_DECISION_JSON:"))
    if (payload && turn.results === 0)
      return io.askFor && payload.includes(io.askFor) ? { toolCalls: [{ name: "question", args: JSON.parse(payload.slice("GOAL_DECISION_JSON:".length)) }] } : { text: "Not asking." }
    if (turn.trigger.includes("goal started") && turn.results === 0)
      return claimOnStart && /<goal_contract id=\\?"human/.test(JSON.stringify(req.messages))
        ? { toolCalls: [{ name: "goal_claim", args: { summary: "asks for review", evidence: { C1: "owner reviews" } } }] }
        : { toolCalls: [{ name: "goal_wait", args: { seconds: 900, reason: "idle" } }] }
    if (turn.results > 0) return { text: "Nothing else to do." }
    if (turn.trigger.startsWith("CLAIM_NOW")) return { toolCalls: [{ name: "goal_claim", args: { summary: "asks for review", evidence: { C1: "owner reviews" } } }] }
    const abort = turn.trigger.match(/^ABORT_NOW (\S+)/)
    if (abort) return { toolCalls: [{ name: "goal_manage", args: { action: "abort", target: io.targets[abort[1]!] } }] }
    if (/^resume\b/.test(turn.trigger)) return { toolCalls: [{ name: "goal_manage", args: { action: "resume", target: io.targets.human } }] }
    const pause = turn.trigger.match(/^PAUSE_NOW (\S+)/)
    if (pause) return { toolCalls: [{ name: "goal_manage", args: { action: "pause", target: io.targets[pause[1]!] } }] }
    const resume = turn.trigger.match(/^RQ_RES (\S+)/)
    if (resume) return { toolCalls: [{ name: "goal_manage", args: { action: "resume", target: io.targets[resume[1]!] } }] }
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
    // Round 2 (1): the review's ask never opened a form, so it does not hold the worker request's form.
    expect((await events()).some((e) => e.type === "decision-form-asked" && e.decision === review)).toBe(true)
    await until(async () => (await events()).find((e) => e.type === "decision-form-asked" && e.decision === abort), 20000)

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

    // Round 3 (c): its question never opened, so it is asked again once the session is idle, without a reload.
    const asked = async () => (await events()).filter((e) => e.type === "decision-form-asked" && e.decision === review).length
    const askedAfterWithdraw = await until(async () => { const n = await asked(); return n >= 2 ? n : undefined }, 20000)
    expect(askedAfterWithdraw).toBeGreaterThanOrEqual(2)
    // After a reload the card is still open: it is re-presented, and the owner's answer executes it.
    const before = await asked()
    await reloadRecovered(host, async () => (await asked()) > before)
    expect(decisionsFile(host)[review]!.status).toBe("pending")
    // Round 4 (3): a reconnecting TUI takes the open decisions from the snapshot: the review is listed, the withdrawn abort is not.
    const snap = await (host.client as any).rpc(GoalRpc).snapshot({ sessionID: raiser })
    expect(snap.decisions).toContain(review)
    expect(snap.decisions).not.toContain(abort)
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

const published = (rpc: any, name: string) => {
  const seen: any[] = []
  const off = rpc.events.on(name, (event: any) => { if (event.data?.decisionId) seen.push(event.data) })
  return { seen, off: () => off() }
}

test("round 2 (0): the owner grants a worker's resume in needs_review; the review card it stood beside closes as superseded and is not asked again after a reload", async () => {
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
    await prompt(host, raiser, "RQ_RES human")
    const request = String((await until(async () => (await events()).find((e) => e.type === "decision" && e.kind === "owner-operation"), 20000)).decisionId)
    expect(decisionsFile(host)[review]!.status).toBe("pending")

    const resolved = published(rpc, "decision.resolved")
    try {
      await Bun.sleep(300)
      const act = await rpc.act({ sessionID: raiser, action: "resume", decisionId: request })
      expect(act.ok).toBe(true)
      expect(await until(() => resolved.seen.find((d) => d.decisionId === review), 20000)).toMatchObject({ via: "superseded" })
    } finally { resolved.off() }
    expect(decisionsFile(host)[review]!.status).toBe("cancelled")
    expect((await events()).find((e) => e.type === "decision-silenced" && e.decision === review)).toMatchObject({ code: "superseded", actionExecuted: false })

    const asked = async () => (await events()).filter((e) => e.type === "decision-form-asked" && e.decision === review).length
    const before = await asked()
    await reloadRecovered(host)
    await Bun.sleep(1000)
    expect(await asked()).toBe(before)
    expect(decisionsFile(host)[review]!.status).toBe("cancelled")
  } finally { await host.stop() }
}, 180000)

test("round 2 (2): a review the owner dismissed is published again when the owner declines the worker's abort", async () => {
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
    // The owner opens the review's form and dismisses it (Esc): the review is interrupted, still open.
    io.askFor = review
    await rpc.review({ sessionID: raiser, decisionId: review })
    const formOf = (id: string) => async () => ((await (host.client.session.form as any).list({ sessionID: raiser })) as any[]).find((f) => JSON.stringify(f).includes(id))
    const reviewForm = await until(formOf(review), 20000)
    await (host.client.session.form as any).cancel({ sessionID: raiser, formID: reviewForm.id })
    await until(() => decisionsFile(host)[review]!.status === "interrupted", 20000)

    io.targets.human = targetOf(reviewing)
    // The worker opens the abort's question form (whatever its id), never the review's again.
    io.askFor = "goal.manager.operation"
    await prompt(host, raiser, "ABORT_NOW human")
    const abort = String((await until(async () => (await events()).find((e) => e.type === "decision" && e.kind === "owner-operation"), 20000)).decisionId)
    const form = await until(formOf(abort), 30000)
    const decisions = published(rpc, "decision")
    try {
      await Bun.sleep(300)
      const field = form.fields[0]
      await (host.client.session.form as any).reply({ sessionID: raiser, formID: form.id, answer: { [field.key]: field.options.find((o: any) => o.label === "Cancel operation").value } })
      await until(() => decisionsFile(host)[abort]!.status === "rejected", 20000)
      await until(() => decisions.seen.find((d) => d.decisionId === review), 20000)
    } finally { decisions.off() }
    expect(decisionsFile(host)[review]!.status).toBe("interrupted")
    expect((await run(host, "human")).status).toBe("needs_review")
  } finally { await host.stop() }
}, 180000)

/** Replays the TUI's view of decisions: every `decision` with an act opens, every `decision.resolved`/`decision.failed` closes. */
const replay = (rpc: any) => {
  const open = new OpenDecisions()
  const log: string[] = []
  let flushes = 0
  const offs = [
    rpc.events.on("decision", (e: any) => { const d = e.data ?? {}; if (d.decisionId && (d.choices ?? []).some((c: any) => c.act)) { open.add(d.sessionID, d.decisionId); log.push(`open ${d.decisionId}`) } }),
    rpc.events.on("decision.resolved", (e: any) => { const d = e.data ?? {}; log.push(`close ${d.decisionId} ${d.via}`); if (open.close(d.sessionID, d.decisionId)) flushes++ }),
    rpc.events.on("decision.failed", (e: any) => { const d = e.data ?? {}; if (open.close(d.sessionID, d.decisionId)) flushes++ }),
  ]
  return { open, log, flushes: () => flushes, off: () => offs.forEach((off) => off()) }
}

test("round 3 (a): the owner types resume and the worker resumes; create's cancel of the review is announced, so the TUI no longer holds the session", async () => {
  const { io, fixture } = worker(true)
  const host = await goalHost(fixture, { ".opencode/goals/human/goal.yaml": HUMAN })
  try {
    const rpc: any = (host.client as any).rpc(GoalRpc)
    const tui = replay(rpc)
    try {
      await Bun.sleep(300)
      const lead = await newSession(host)
      await host.client.session.command({ sessionID: lead, name: "goal", text: "start human" } as any)
      const reviewing = await waitStatus(host, ["needs_review"], 60000, "human")
      const raiser = reviewing.sessionID as string
      const review = String((await until(async () => (await ledger(host, "human")).find((e) => e.type === "decision" && e.kind === "needs_review"), 20000)).decisionId)
      await until(() => tui.open.has(raiser), 20000)
      io.targets.human = targetOf(reviewing)
      await prompt(host, raiser, "resume")
      await until(async () => (await ledger(host, "human")).find((e) => e.type === "owner-message-consumed"), 20000)
      await until(() => tui.log.some((l) => l.startsWith(`close ${review}`)), 20000)
      expect(decisionsFile(host)[review]!.status).toBe("cancelled")
      expect(tui.open.has(raiser)).toBe(false)
    } finally { tui.off() }
  } finally { await host.stop() }
}, 180000)

test("round 3 (b): a decision that supersedes another is published before the superseded one is announced closed", async () => {
  const { io, fixture } = worker(false)
  const host = await goalHost(fixture, { ".opencode/goals/child/goal.yaml": CHILD })
  try {
    const rpc: any = (host.client as any).rpc(GoalRpc)
    const lead = await newSession(host)
    await host.client.session.command({ sessionID: lead, name: "goal", text: "start child fresh" } as any)
    const child = await waitStatus(host, ["waiting"], 60000, "child")
    const raiser = child.sessionID as string
    io.targets.child = targetOf(child)
    await prompt(host, raiser, "ABORT_NOW child")
    const abort = String((await until(async () => (await ledger(host, "child")).find((e) => e.type === "decision" && e.kind === "owner-operation"), 20000)).decisionId)
    const tui = replay(rpc)
    try {
      await Bun.sleep(300)
      tui.open.add(raiser, abort)
      await prompt(host, raiser, "PAUSE_NOW child")
      await until(() => tui.log.some((l) => l.startsWith(`close ${abort}`)), 20000)
      const opened = tui.log.findIndex((l) => l.startsWith("open "))
      expect(opened).toBeGreaterThanOrEqual(0)
      expect(opened).toBeLessThan(tui.log.findIndex((l) => l.startsWith(`close ${abort}`)))
      // The session was never empty in between: a queued summary never opened before the new card.
      expect(tui.flushes()).toBe(0)
      expect(tui.open.has(raiser)).toBe(true)
    } finally { tui.off() }
  } finally { await host.stop() }
}, 180000)

test("round 3 (d): an owner abort left open when the run completes is closed as moot, with the event", async () => {
  const { io, fixture } = worker(false)
  const host = await goalHost(fixture, { ".opencode/goals/child/goal.yaml": CHILD })
  try {
    const rpc: any = (host.client as any).rpc(GoalRpc)
    const lead = await newSession(host)
    await host.client.session.command({ sessionID: lead, name: "goal", text: "start child fresh" } as any)
    const child = await waitStatus(host, ["waiting"], 60000, "child")
    const raiser = child.sessionID as string
    io.targets.child = targetOf(child)
    const prepared = await rpc.manage({ sessionID: raiser, action: "abort", target: io.targets.child })
    expect(prepared).toMatchObject({ ok: true, pending: true })
    const owner = String(prepared.decisionId)
    const tui = replay(rpc)
    try {
      await Bun.sleep(300)
      tui.open.add(raiser, owner)
      writeFileSync(join(host.project, "one.txt"), "done\n")
      await prompt(host, raiser, "CLAIM_NOW")
      await waitStatus(host, ["complete"], 30000, "child")
      await until(() => tui.log.find((l) => l === `close ${owner} moot`), 20000)
      // Round 4 (2): the complete card is published before the abort it left moot is closed,
      // so the session is never empty in between and a queued summary waits behind the card.
      const card = String((await until(async () => (await ledger(host, "child")).find((e) => e.type === "decision" && e.kind === "complete"), 20000)).decisionId)
      expect(tui.log.indexOf(`open ${card}`)).toBeGreaterThanOrEqual(0)
      expect(tui.log.indexOf(`open ${card}`)).toBeLessThan(tui.log.indexOf(`close ${owner} moot`))
      expect(tui.flushes()).toBe(0)
      expect(tui.open.has(raiser)).toBe(true)
    } finally { tui.off() }
    expect(decisionsFile(host)[owner]!.status).toBe("cancelled")
    expect((await ledger(host, "child")).find((e) => e.type === "decision-silenced" && e.decision === owner)).toMatchObject({ code: "moot", actionExecuted: false })
  } finally { await host.stop() }
}, 180000)

test("round 3 (e): the direct RPC refusal for a changed target closes the decision with its event", async () => {
  const { io, fixture } = worker(true)
  const host = await goalHost(fixture, { ".opencode/goals/human/goal.yaml": HUMAN })
  try {
    const rpc: any = (host.client as any).rpc(GoalRpc)
    const lead = await newSession(host)
    await host.client.session.command({ sessionID: lead, name: "goal", text: "start human fresh" } as any)
    const reviewing = await waitStatus(host, ["needs_review"], 60000, "human")
    const raiser = reviewing.sessionID as string
    const review = String((await until(async () => (await ledger(host, "human")).find((e) => e.type === "decision" && e.kind === "needs_review"), 20000)).decisionId)
    io.targets.human = targetOf(reviewing)
    // The lead resumes the run directly: the review's target status moved.
    await prompt(host, lead, "RQ_RES human")
    await until(async () => (await run(host, "human")).status !== "needs_review", 20000)
    const tui = replay(rpc)
    try {
      await Bun.sleep(300)
      const act = await rpc.act({ sessionID: raiser, action: "approve", arg: "C1", decisionId: review })
      expect(act).toMatchObject({ ok: false })
      expect(act.message).toContain("Decision target changed")
      await until(() => tui.log.find((l) => l === `close ${review} failed`), 20000)
    } finally { tui.off() }
    expect(decisionsFile(host)[review]!.status).toBe("failed")
  } finally { await host.stop() }
}, 180000)
