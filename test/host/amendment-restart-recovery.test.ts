import { expect, test } from "bun:test"
import { chmodSync } from "node:fs"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { goalHost, ledger, newSession, run, script, waitStatus } from "./goal.helpers"
import { until } from "./harness"

// T232 — an owner-accepted amendment whose commit lands only after a host
// restart resumes the run, as the live acceptance would have (v0.8.0 C2).
//
// The acceptance is real: the owner answers the review form, the host records
// its write-ahead receipt, and the commit is then interrupted (the goal folder
// refuses the goal.yaml rename). The restart redoes the commit from the receipt
// (recoverAmendmentCommits) and restart recovery must resume that paused run.

const SLUG = "amend-restart"
const goal = `schema: goal/v1
id: ${SLUG}
title: Amendment restart recovery
intent: {verbatim: keep the marker and clarify the title}
outcome: marker.txt exists under the reviewed title
non_goals: [other files, self approval]
criteria:
  - id: C1
    statement: marker.txt exists
    check: {kind: file, path: marker.txt}
protect: [oracle.txt]
`
const amended = goal.replace("title: Amendment restart recovery", "title: Amendment restart recovery, reviewed")
const lock = parseContract(goal).lock
const REASON = "an owner-accepted amendment was committed before the restart"

const reload = async (host: Awaited<ReturnType<typeof goalHost>>) => {
  await host.client.location.reload()
  await until(async () => {
    try { await host.client.plugin.list({ location: host.location } as any); return true } catch { return false }
  }, 30000)
}

test("an owner-accepted amendment committed during restart recovery resumes the paused run", async () => {
  const host = await goalHost(script((_req, turn) => {
    const formLine = turn.trigger.split("\n").find((l) => l.startsWith("GOAL_FORM_JSON:"))
    if (formLine && turn.results === 0)
      return { toolCalls: [{ name: "question", args: JSON.parse(formLine.slice("GOAL_FORM_JSON:".length)) }] }
    if (turn.trigger.includes("PROPOSE")) {
      if (turn.results === 0) return { toolCalls: [{ name: "goal_propose_amendment", args: { slug: SLUG, expectedLock: lock, yaml: amended, rationale: "Owner asked for a clearer title" } }] }
      return { text: "Proposed; waiting for the owner." }
    }
    if (turn.results === 0) return { toolCalls: [{ name: "write", args: { path: "marker.txt", content: "marker\n" } }] }
    if (turn.results === 1) return { toolCalls: [{ name: "goal_wait", args: { seconds: 300, reason: "amendment restart window" } }] }
    return { text: "Holding." }
  }), { [`.opencode/goals/${SLUG}/goal.yaml`]: goal })
  const goalDir = join(host.project, ".opencode/goals", SLUG)
  try {
    const sid = await newSession(host)
    await host.client.session.command({ sessionID: sid, name: "goal", text: `start ${SLUG}` } as any)
    const before = await waitStatus(host, ["waiting"], 20000, SLUG)

    await host.client.session.prompt({ sessionID: sid, text: "PROPOSE a clearer title; no acceptance yet." } as any)
    const reviews = async () => Object.values(JSON.parse(await host.readProject(".opencode/goals/.owner-amendments.json")).requests) as any[]
    const request = await until(async () => (await reviews()).find((r) => r.slug === SLUG && r.status === "pending"), 15000)
    const form = await until(async () => {
      const forms: any[] = await (host.client.session.form as any).list({ sessionID: sid })
      return forms.find((f: any) => JSON.stringify(f).includes(request.id))
    }, 10000)

    // The host dies between the write-ahead receipt and the commit: the goal
    // folder refuses the goal.yaml rename, so the live commit is interrupted.
    chmodSync(goalDir, 0o555)
    const field = form.fields[0]
    const choice = field.options.find((o: any) => o.label === "Accept amendment")
    await (host.client.session.form as any).reply({ sessionID: sid, formID: form.id, answer: { [field.key]: choice.value } })
    await until(async () => (await ledger(host, SLUG)).find((e) => e.type === "amendment-commit-interrupted" && e.decisionId === request.id), 15000)
    chmodSync(goalDir, 0o755)
    const receipt = (await reviews()).find((r) => r.id === request.id)
    expect(receipt.status).toBe("executing")
    expect(receipt.commit.state.lock).toBe(request.nextLock)
    expect(receipt.commit.state.status).toBe("paused")
    expect((await run(host, SLUG)).lock).toBe(before.lock) // nothing committed yet

    // The restart lands after the receipt: recovery commits it, then resumes.
    await reload(host)
    const recovered = await until(async () => (await ledger(host, SLUG)).find((e) => e.type === "recovered" && e.status === "resumed"), 20000)
    expect(recovered.reason).toBe(REASON)
    const resumed = await until(async () => (await ledger(host, SLUG)).find((e) => e.type === "restart-resume"), 20000)
    expect(resumed.runId).toBe(before.runId)
    expect(resumed.lock).toBe(request.nextLock)
    await until(async () => (await ledger(host, SLUG)).some((e) => e.type === "admit" && (e.t as number) >= (recovered.t as number)), 20000)

    const after = await run(host, SLUG)
    expect(after.runId).toBe(before.runId)
    expect(after.lock).toBe(request.nextLock)
    expect(after.status).not.toBe("paused")
    expect(await host.readProject(`.opencode/goals/${SLUG}/goal.yaml`)).toBe(amended)
    expect((await ledger(host, SLUG)).filter((e) => e.type === "amended" && e.decisionId === request.id)).toHaveLength(1)
    expect((await reviews()).find((r) => r.id === request.id)).toMatchObject({ status: "succeeded", result: "Recovered owner-accepted amendment; the goal resumes." })
  } finally {
    chmodSync(goalDir, 0o755)
    await host.stop()
  }
}, 120000)
