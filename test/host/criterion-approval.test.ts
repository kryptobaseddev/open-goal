import { expect, test } from "bun:test"
import { goalHost, ledger, newSession, run, script, text, waitLedger, waitStatus } from "./goal.helpers"
import { until } from "./harness"

function reviewHost(two = false) {
  const asked = new Set<string>()
  const yaml = `schema: goal/v1
id: demo
title: Criterion-specific owner review
intent: {verbatim: inspect rejected criterion review}
outcome: marker files exist or owner makes an explicit final decision
non_goals: [production changes, fake consent]
criteria:
  - id: C1
    statement: one.txt exists
    check: {kind: file, path: one.txt}
${two ? "  - id: C2\n    statement: two.txt exists\n    check: {kind: file, path: two.txt}\n" : ""}verification: {mode: host, max_rejections: 1}
`
  return goalHost(script((req, turn) => {
    const lines = req.messages.map(text).join("\n").split("\n")
    const payload = lines.findLast((l) => l.startsWith("GOAL_DECISION_JSON:"))
    const presentation = lines.findLast((l) => l.startsWith("GOAL_DECISION_ASK:"))
    if (payload && presentation && !asked.has(presentation)) {
      asked.add(presentation)
      return { toolCalls: [{ name: "question", args: JSON.parse(payload.slice("GOAL_DECISION_JSON:".length)) }] }
    }
    if (turn.results === 0 && !payload) return { toolCalls: [{ name: "goal_claim", args: { summary: "Request review of missing markers", evidence: { C1: "owner reviews the missing marker", ...(two ? { C2: "owner reviews the second missing marker" } : {}) } } }] }
    return { text: "End the turn; only actual owner selection may approve." }
  }), { ".opencode/goals/demo/goal.yaml": yaml }, { plugin: process.env.OCGOAL_GIT_SPEC })
}
const pending = async (host: Awaited<ReturnType<typeof reviewHost>>, sid: string) => until(async () => {
  const forms: any[] = await (host.client.session.form as any).list({ sessionID: sid })
  return forms.find((f) => f.fields?.some((field: any) => field.options?.some((o: any) => o.label.startsWith("Approve"))))
}, 15000)

test("rejected-criterion native selection approves its exact criterion and verifies the rest", async () => {
  const host = await reviewHost()
  try {
    const sid = await newSession(host)
    await host.client.session.command({ sessionID: sid, name: "goal", text: "start demo" } as any)
    const before = await waitStatus(host, ["needs_review"], 20000)
    const form = await pending(host, sid)
    const store = JSON.parse(await host.readProject(".opencode/goals/.owner-decisions.json"))
    const request: any = Object.values(store.requests).find((r: any) => r.formID === form.id)
    const choice = request.message.choices.find((c: any) => c.act === "approve")
    expect(choice.arg).toBe("C1")
    expect(choice.label).toContain("C1")
    const field = form.fields[0], option = field.options.find((o: any) => o.label === choice.label)
    await (host.client.session.form as any).reply({ sessionID: sid, formID: form.id, answer: { [field.key]: option.value } })
    const done = await waitStatus(host, ["complete"], 15000)
    expect(done.runId).toBe(before.runId)
    expect(done.lock).toBe(before.lock)
    expect(done.criteria.C1).toMatchObject({ status: "pass", by: "human" })
    expect(await host.readProject("one.txt").catch(() => undefined)).toBeUndefined() // explicit owner-final, not fabricated host pass
    expect((await ledger(host)).filter((e) => e.type === "approve").map((e) => e.criterion)).toEqual(["C1"])
    await (host.client.session.form as any).reply({ sessionID: sid, formID: form.id, answer: { [field.key]: option.value } }).catch(() => {})
    expect((await ledger(host)).filter((e) => e.type === "approve")).toHaveLength(1)
  } finally { await host.stop() }
}, 60000)

test("multiple rejected criteria are separate offered approvals, not an implicit group", async () => {
  const host = await reviewHost(true)
  try {
    const sid = await newSession(host)
    await host.client.session.command({ sessionID: sid, name: "goal", text: "start demo" } as any)
    await waitStatus(host, ["needs_review"], 20000)
    const form = await pending(host, sid)
    const store = JSON.parse(await host.readProject(".opencode/goals/.owner-decisions.json"))
    const request: any = Object.values(store.requests).find((r: any) => r.formID === form.id)
    expect(request.message.choices.filter((c: any) => c.act === "approve").map((c: any) => c.arg)).toEqual(["C1", "C2"])
    const option = form.fields[0].options.find((o: any) => o.label.startsWith("Approve C1"))
    await (host.client.session.form as any).reply({ sessionID: sid, formID: form.id, answer: { [form.fields[0].key]: option.value } })
    // T301: the approval re-verifies (needs_review -> verifying -> needs_review), so C1.by flips before the stop lands.
    // The stop's summary line is journalled after its run.json write (T233): wait for it, then read.
    await waitLedger(host, "demo", (events) => events.slice(events.findIndex((e) => e.type === "approve") + 1 || events.length).some((e) => e.type === "summary"), 15000)
    const after = await run(host)
    expect(after.criteria.C1.status).toBe("pass")
    expect(after.criteria.C2).toMatchObject({ status: "fail", by: "host" })
    expect(after.status).toBe("needs_review")
    expect((await ledger(host)).filter((e) => e.type === "approve").map((e) => e.criterion)).toEqual(["C1"])
  } finally { await host.stop() }
}, 60000)

test("Amend the check is an actionable Composer interview, never confirmation of a nonexistent edited contract", async () => {
  const host = await reviewHost()
  try {
    const sid = await newSession(host)
    await host.client.session.command({ sessionID: sid, name: "goal", text: "start demo" } as any)
    const before = await waitStatus(host, ["needs_review"], 20000)
    const yaml = await host.readProject(".opencode/goals/demo/goal.yaml")
    const form = await pending(host, sid)
    const field = form.fields[0], option = field.options.find((o: any) => o.label === "Amend the check")
    expect(option).toBeDefined()
    await (host.client.session.form as any).reply({ sessionID: sid, formID: form.id, answer: { [field.key]: option.value } })
    await until(() => host.fixture.requests.some((r) => JSON.stringify(r.messages).includes("amend the check for goal demo; interview me")), 15000)
    expect(await host.readProject(".opencode/goals/demo/goal.yaml")).toBe(yaml)
    expect((await run(host)).lock).toBe(before.lock)
    expect((await run(host)).criteria).toEqual(before.criteria)
    expect((await ledger(host)).filter((e) => e.type === "approve" || e.type === "amended")).toHaveLength(0)
  } finally { await host.stop() }
}, 60000)
