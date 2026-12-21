import { expect, test } from "bun:test"
import { chmodSync } from "node:fs"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { DEMO_GOAL, goalHost, ledger, newSession, run, script, waitStatus } from "./goal.helpers"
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
    expect(receipt.commit.resumes).toBe(true) // the owner acceptance resumes the run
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

// T232 negatives: an interrupted commit that does NOT itself resume the run (a
// divergence adopt, an agent-policy edit, an owner /goal revert) is redone at
// restart, and the paused run stays paused. An owner pause never auto-resumes.

const sha = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex")
const BASE = DEMO_GOAL.replace(`check: {kind: command, run: "grep -q 'status: ok' done.txt"}`, `check: {kind: command, run: "grep -q 'status: ok' done.txt", timeout: 30}`)
const POLICY = `${BASE}autonomy: {amend: [timeout, recover]}\n`
const TIMEOUT = POLICY.replace("timeout: 30}", "timeout: 90}")
const DISK = BASE.replace("Demo file says ok", "Disk edit title")

function policyWorker(state: { lock: string; yaml: string }) {
  return script((_request, turn) => {
    const form = turn.trigger.split("\n").find((line) => line.startsWith("GOAL_FORM_JSON:") || line.startsWith("GOAL_DECISION_JSON:"))
    if (form && !turn.results) return { toolCalls: [{ name: "question", args: JSON.parse(form.slice(form.indexOf(":") + 1)) }] }
    if (turn.trigger === "PROPOSE" && !turn.results)
      return { toolCalls: [{ name: "goal_propose_amendment", args: { slug: "demo", expectedLock: state.lock, yaml: state.yaml, rationale: "agent change" } }] }
    if (turn.trigger === "RECOVER" && !turn.results)
      return { toolCalls: [{ name: "goal_recover_divergence", args: { slug: "demo", expectedLock: state.lock } }] }
    if (["PROPOSE", "RECOVER"].includes(turn.trigger)) return { text: "Recorded." }
    if (!turn.results) return { toolCalls: [{ name: "goal_wait", args: { seconds: 300, reason: "hold for restart scenario" } }] }
    return { text: "Holding." }
  })
}

async function launchDemo(goalYaml: string) {
  const state = { lock: "", yaml: "" }
  const host = await goalHost(policyWorker(state), { ".opencode/goals/demo/goal.yaml": goalYaml })
  const owner = await newSession(host), agent = await newSession(host)
  await host.client.session.command({ sessionID: owner, name: "goal", text: "start demo" } as never)
  const initial = await waitStatus(host, ["waiting"], 20000)
  state.lock = initial.lock
  const reviews = async () => Object.values(JSON.parse(await host.readProject(".opencode/goals/.owner-amendments.json")).requests) as any[]
  return { host, owner, agent, initial, state, reviews, dir: join(host.project, ".opencode/goals/demo") }
}

const ownerPause = async (host: Awaited<ReturnType<typeof goalHost>>, owner: string) => {
  await host.client.session.command({ sessionID: owner, name: "goal", text: "pause demo" } as never)
  return waitStatus(host, ["paused"], 15000)
}

/** Restart after an interrupted, non-resuming commit: the receipt is redone and
 *  the run stays paused, with no restart resume. */
async function expectStaysPausedAfterRestart(ctx: Awaited<ReturnType<typeof launchDemo>>, receiptId: string, nextLock: string) {
  const { host, reviews } = ctx
  const receipt = (await reviews()).find((r) => r.id === receiptId)
  expect(receipt.status).toBe("executing")
  expect(receipt.commit.state.lock).toBe(nextLock)
  expect(receipt.commit.resumes).toBeUndefined()
  const mark = Date.now()
  await reload(host)
  await until(async () => (await reviews()).find((r) => r.id === receiptId && r.status === "succeeded"), 20000)
  const after = await until(async () => { const r = await run(host); return r.lock === nextLock ? r : undefined }, 20000)
  await Bun.sleep(1500) // let the deferred restart resume run, if it (wrongly) would
  expect((await run(host)).status).toBe("paused")
  expect(after.runId).toBe(ctx.initial.runId)
  const since = (await ledger(host)).filter((e) => (e.t as number) >= mark)
  expect(since.filter((e) => e.type === "recovered" && e.status === "resumed")).toHaveLength(0)
  expect(since.filter((e) => e.type === "restart-resume" || e.type === "admit")).toHaveLength(0)
  expect((await reviews()).find((r) => r.id === receiptId).result).toBe("Recovered the accepted amendment; the goal keeps its recorded status.")
}

test("an interrupted owner divergence adopt stays paused after the restart", async () => {
  const ctx = await launchDemo(BASE)
  try {
    await Bun.write(join(ctx.dir, "goal.yaml"), DISK)
    await ctx.host.client.session.prompt({ sessionID: ctx.agent, text: "RECOVER" } as never)
    const form = await until(async () => (await ctx.host.client.session.form.list({ sessionID: ctx.agent })).find((f) => JSON.stringify(f).includes("Adopt disk version")), 15000)
    const request = await until(async () => (await ctx.reviews()).find((r) => r.recovery && r.status === "pending"), 10000)
    chmodSync(ctx.dir, 0o555) // the adopt's run.json write cannot land
    const field: any = form.fields[0]
    await ctx.host.client.session.form.reply({ sessionID: ctx.agent, formID: form.id, answer: { [field.key]: field.options.find((o: any) => o.label === "Adopt disk version").value } })
    await until(async () => (await ledger(ctx.host)).find((e) => e.type === "amendment-commit-interrupted" && e.decisionId === request.id), 15000)
    chmodSync(ctx.dir, 0o755)
    await expectStaysPausedAfterRestart(ctx, request.id, sha(DISK))
  } finally {
    chmodSync(ctx.dir, 0o755)
    await ctx.host.stop()
  }
}, 120000)

test("an interrupted agent-policy edit of an owner-paused run stays paused after the restart", async () => {
  const ctx = await launchDemo(POLICY)
  try {
    await ownerPause(ctx.host, ctx.owner)
    ctx.state.yaml = TIMEOUT
    chmodSync(ctx.dir, 0o555)
    await ctx.host.client.session.prompt({ sessionID: ctx.agent, text: "PROPOSE" } as never)
    const interrupted = await until(async () => (await ledger(ctx.host)).find((e) => e.type === "amendment-commit-interrupted"), 15000)
    chmodSync(ctx.dir, 0o755)
    const request = (await ctx.reviews()).find((r) => r.id === interrupted.decisionId)
    expect(request.appliedBy).toBe("agent-policy")
    expect(request.commit.state.status).toBe("paused")
    await expectStaysPausedAfterRestart(ctx, request.id, sha(TIMEOUT))
  } finally {
    chmodSync(ctx.dir, 0o755)
    await ctx.host.stop()
  }
}, 120000)

test("an interrupted owner /goal revert of a paused run stays paused after the restart", async () => {
  const ctx = await launchDemo(POLICY)
  try {
    ctx.state.yaml = TIMEOUT
    await ctx.host.client.session.prompt({ sessionID: ctx.agent, text: "PROPOSE" } as never)
    await until(async () => (await run(ctx.host)).lock === sha(TIMEOUT), 15000)
    await ownerPause(ctx.host, ctx.owner)
    chmodSync(ctx.dir, 0o555)
    await ctx.host.client.session.command({ sessionID: ctx.owner, name: "goal", text: "revert demo" } as never).catch(() => {})
    const request = await until(async () => (await ctx.reviews()).find((r) => r.appliedBy === "owner-revert" && r.status === "executing" && r.commit), 15000)
    chmodSync(ctx.dir, 0o755)
    expect(request.commit.state.status).toBe("paused")
    await expectStaysPausedAfterRestart(ctx, request.id, ctx.initial.lock)
  } finally {
    chmodSync(ctx.dir, 0o755)
    await ctx.host.stop()
  }
}, 120000)
