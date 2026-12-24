import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { goalHost, ledger, newSession, run, script, waitStatus, commandNotice } from "./goal.helpers"
import { until } from "./harness"
import { initialRun, setStatus } from "../../src/engine/state"
import { parseContract } from "../../src/contract/parse"

// T367 round 2: ocg resume refuses OpenCode-driven runs, owner pauses, other stopped runs and unresolved staged
// amendments (naming /goal resume), lifts only a budget/backstop hold whose confirmed amendment raised the limit;
// amend confirm uses /goal resume's busy check so a busy turn admits one continuation, not two.

const SLUG = "held-budget"
const goal = (budget: string, title = "held budget") => `schema: goal/v1
id: ${SLUG}
title: ${title}
intent: {verbatim: prove the marker}
outcome: marker.txt exists
non_goals: [other files]
criteria:
  - id: C1
    statement: marker.txt SHALL exist
    check: {kind: file, path: marker.txt}
plan:
  - {id: S1, title: write marker.txt, proves: [C1]}
${budget ? "budget: " + budget : ""}
`
const BIN = join(import.meta.dir, "../../dist/cli.js")
const envFor = () => {
  const e: Record<string, string> = { ...(process.env as Record<string, string>), CLEO_HOOK_PROVIDER: "claude-code" }
  for (const k of ["CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "CODEX_THREAD_ID", "CLEO_SESSION_ID", "CLEO_AGENT_ID"]) delete e[k]
  return e
}
const cli = (cwd: string, args: string[], input = "") => {
  const r = spawnSync("node", [BIN, ...args], { cwd, input, env: envFor(), encoding: "utf8", timeout: 30_000 })
  return { code: r.status, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() }
}
const tickRun = (root: string, session: string) => cli(root, ["tick"], JSON.stringify({ hook_event_name: "Stop", session_id: session }))

test("ocg resume refuses an OpenCode-driven run and names /goal resume; /goal resume resumes it (T367 round 2 a)", async () => {
  const host = await goalHost(script(() => ({ text: "thinking", delayMs: 300 })), { [`.opencode/goals/${SLUG}/goal.yaml`]: goal("{turns: 50}") })
  try {
    const s = await newSession(host)
    await host.client.session.command({ sessionID: s, name: "goal", text: "start " + SLUG } as any)
    await until(async () => ((await run(host, SLUG))?.turn ?? 0) >= 1 ? true : undefined, 30000)
    await commandNotice(host, s, "pause " + SLUG, /paused/i, 30000)
    const paused = await waitStatus(host, ["paused"], 15000, SLUG)
    expect(paused.status).toBe("paused")

    const refused = cli(host.project, ["resume", SLUG])
    expect(refused.code).toBe(1)
    expect(refused.out + refused.err).toContain("/goal resume")
    expect(refused.out + refused.err).toContain("OpenCode")
    const still = await run(host, SLUG)
    expect(still.status).toBe("paused")
    expect(still.turn).toBe(paused.turn)
    expect((await ledger(host, SLUG)).some((e: any) => e.type === "resumed" && e.source === "ocg-resume")).toBe(false)

    const notice = await commandNotice(host, s, "resume " + SLUG, /resum|running/i, 30000)
    expect(notice).toMatch(/resum|running/i)
    const after = await until(async () => {
      const state = await run(host, SLUG)
      return ["running", "waiting"].includes(state.status) ? state : undefined
    }, 15000)
    expect(after.status).not.toBe("paused")
    expect((await ledger(host, SLUG)).some((e: any) => e.type === "resumed" && e.by === "owner")).toBe(true)
  } finally {
    await host.stop()
  }
}, 120000)

test("amend confirm during a busy turn admits one continuation, never twice (T367 round 2 c)", async () => {
  const host = await goalHost(
    script((_req, turn) => (turn.trigger.includes("SLOW") ? { text: "slow owner turn", delayMs: 2000 } : { text: "thinking" })),
    { [`.opencode/goals/${SLUG}/goal.yaml`]: goal("{turns: 2}") },
  )
  try {
    const s = await newSession(host)
    await host.client.session.command({ sessionID: s, name: "goal", text: "start " + SLUG } as any)
    const stopped = await waitStatus(host, ["budget_limited"], 90000, SLUG)
    await Bun.write(join(host.project, `.opencode/goals/${SLUG}/goal.yaml`), goal("{turns: 6}", "raised"))

    const before = (await ledger(host, SLUG)).length
    const slow = host.client.session.prompt({ sessionID: s, text: "SLOW question from the owner" } as any).catch(() => undefined)
    await until(() => (host.fixture.requests.some((r) => JSON.stringify(r.messages).includes("SLOW question")) ? true : undefined), 15000)
    await host.client.session.command({ sessionID: s, name: "goal", text: "amend confirm" } as any)
    await until(async () => {
      const ev = (await ledger(host, SLUG)).slice(before)
      return ev.some((e: any) => e.type === "amended") && ev.some((e: any) => e.type === "resumed" && e.by === "owner amendment") ? true : undefined
    }, 20000)
    // While the slow owner turn is still busy, the amendment does not admit a competing continuation.
    let events = (await ledger(host, SLUG)).slice(before)
    expect(events.some((e: any) => e.type === "admit" && e.kind === "resume")).toBe(false)
    await slow
    await until(async () => ((await ledger(host, SLUG)).slice(before).some((e: any) => e.type === "admit") ? true : undefined), 20000)
    events = (await ledger(host, SLUG)).slice(before)
    // Only the busy turn's end admits (continue/recovery, never a second resume admission).
    expect(events.some((e: any) => e.type === "admit" && e.kind === "resume")).toBe(false)
    expect(events.filter((e: any) => e.type === "admit")).toHaveLength(1)
    // The double admission used to record the same turn number twice; every recorded turn is now distinct.
    const turns = events.filter((e: any) => e.type === "turn").map((e: any) => Number(e.turn))
    expect(new Set(turns).size).toBe(turns.length)
    const after = await run(host, SLUG)
    expect(after.lock).not.toBe(stopped.lock)
    expect(after.status).not.toBe("budget_limited")
  } finally {
    await host.stop()
  }
}, 150000)

test("tick-harness budget hold: ocg resume refuses opencode/paused/unresolved staged; lifts a confirmed budget hold and the next Stop drives it (T367 round 2 a,b)", async () => {
  const old = goal("{turns: 5}")
  const parsed = parseContract(old, { slug: SLUG })
  const st = initialRun(parsed.contract!, { sessionID: "ses_A", runId: "run1", lock: parsed.lock, harness: { name: "claude", version: null, capabilities: null } as any })
  st.turn = 5
  st.wrapup = true
  setStatus(st, "budget_limited", "budget used")
  const dir = `.opencode/goals/${SLUG}`
  const host = await goalHost(script(() => ({ text: "thinking" })), {
    [`${dir}/goal.yaml`]: old,
    [`${dir}/run.json`]: JSON.stringify(st),
    [`${dir}/evidence/run1/contract.yaml`]: old,
    [`${dir}/ledger.jsonl`]: JSON.stringify({ t: 1000, type: "start", runId: "run1", lock: parsed.lock }) + "\n",
  })
  try {
    const s = await newSession(host)
    expect(JSON.parse(tickRun(host.project, "ses_A").out)).toEqual({ final: false })
    expect((await run(host, SLUG)).status).toBe("budget_limited")

    await Bun.write(join(host.project, dir, "goal.yaml"), goal("{turns: 20}", "raised"))
    const unconfirmedCli = cli(host.project, ["resume", SLUG])
    expect(unconfirmedCli.code).toBe(1)
    expect(unconfirmedCli.err).toContain("Raise budget in goal.yaml and amend it")
    const unconfirmedGoal = await commandNotice(host, s, "resume " + SLUG, /budget|resum/i, 20000)
    expect(unconfirmedGoal).toContain("Raise budget in goal.yaml and amend it")
    expect((await run(host, SLUG)).status).toBe("budget_limited")

    // A staged amendment that is unresolved refuses ocg resume, as it refuses /goal resume.
    const amendmentsPath = join(host.project, ".opencode/goals/.owner-amendments.json")
    writeFileSync(
      amendmentsPath,
      JSON.stringify({
        version: 1,
        requests: {
          staged1: { id: "staged1", sessionID: s, slug: SLUG, lock: parsed.lock, title: "held budget", question: "Accept?", createdAt: Date.now(), expiresAt: 0, expiryPolicy: "target", issuerPID: 999999, status: "pending" },
        },
      }),
    )
    const staged = cli(host.project, ["resume", SLUG])
    expect(staged.code).toBe(1)
    expect(staged.err).toContain("unresolved staged amendment")
    expect(staged.err).toContain("goal_resolve_amendment")
    expect((await run(host, SLUG)).status).toBe("budget_limited")
    writeFileSync(amendmentsPath, JSON.stringify({ version: 1, requests: {} }))

    // A confirmed amendment locks the raised budget (as /goal amend confirm writes it) while the run is still held.
    const raised = goal("{turns: 20}", "raised")
    const nextParsed = parseContract(raised, { slug: SLUG })
    const cur: any = {
      ...(await run(host, SLUG)),
      lock: nextParsed.lock,
      revision: ((await run(host, SLUG)).revision ?? 0) + 1,
      updatedAt: Date.now(),
    }
    await Bun.write(join(host.project, dir, "run.json"), JSON.stringify(cur))
    await Bun.write(join(host.project, dir, `evidence/run1/contract-${nextParsed.lock}.yaml`), raised)
    const lifted = cli(host.project, ["resume", SLUG])
    expect(lifted.code, lifted.err).toBe(0)
    expect(JSON.parse(lifted.out)).toMatchObject({ ok: true, slug: SLUG, runId: "run1", status: "running" })
    const resumed = await run(host, SLUG)
    expect(resumed).toMatchObject({ status: "running", turn: 5, wrapup: false, lock: nextParsed.lock })
    const nextStop = tickRun(host.project, "ses_A")
    expect(nextStop.code).toBe(0)
    expect(JSON.parse(nextStop.out)).toMatchObject({ decision: "block" })
    expect(await run(host, SLUG)).toMatchObject({ status: "running", turn: 6 })
  } finally {
    await host.stop()
  }
}, 150000)

test("ocg resume refuses an owner-paused tick-harness run and names /goal resume (T367 round 2 b)", async () => {
  const text = goal("{turns: 20}")
  const parsed = parseContract(text, { slug: SLUG })
  const st = initialRun(parsed.contract!, { sessionID: "ses_A", runId: "run1", lock: parsed.lock, harness: { name: "claude", version: null, capabilities: null } as any })
  st.turn = 2
  setStatus(st, "paused", "paused by you")
  const dir = `.opencode/goals/${SLUG}`
  const host = await goalHost(script(() => ({ text: "thinking" })), {
    [`${dir}/goal.yaml`]: text,
    [`${dir}/run.json`]: JSON.stringify(st),
    [`${dir}/evidence/run1/contract.yaml`]: text,
    [`${dir}/ledger.jsonl`]: JSON.stringify({ t: 1000, type: "start", runId: "run1", lock: parsed.lock }) + "\n",
  })
  try {
    const runBefore = readFileSync(join(host.project, dir, "run.json"), "utf8")
    const refused = cli(host.project, ["resume", SLUG])
    expect(refused.code).toBe(1)
    expect(refused.err).toContain("paused by the owner")
    expect(refused.err).toContain("/goal resume " + SLUG)
    expect(JSON.parse(refused.out)).toMatchObject({ ok: false, slug: SLUG, runId: "run1" })
    const after = await run(host, SLUG)
    expect(after.status).toBe("paused")
    expect(after.turn).toBe(2)
    expect(readFileSync(join(host.project, dir, "run.json"), "utf8")).toBe(runBefore)
    expect((await ledger(host, SLUG)).some((e: any) => e.type === "resumed")).toBe(false)
  } finally {
    await host.stop()
  }
}, 90000)
