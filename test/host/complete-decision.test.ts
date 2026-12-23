// T067: the complete decision offers more than Archive.
//   - "Start the next goal" carries a start-next rpc act that dispatches the
//     write-goal interview prompt into the session
//   - non-act choices (the CLEO guidance) stay in the payload as visible
//     guidance rows — the TUI renders them instead of dropping them
//   - the approve copy states that approving triggers verification (the
//     owner's live question at the last run's needs_review)
import { test, expect } from "bun:test"
import { goalHost, ledger, newSession, run, script, waitStatus } from "./goal.helpers"
import { until } from "./harness"
import { GoalRpc } from "../../src/rpc"

const DONE = "status: ok - complete\n"

const REVIEW_GOAL = `schema: goal/v1
id: review
title: Needs owner sign-off
intent:
  verbatim: v
outcome: done.txt exists and the owner signs off
non_goals: [x]
criteria:
  - id: C1
    statement: done.txt SHALL exist
    check: {kind: file, path: done.txt}
  - id: C4
    statement: the owner signs off
    check: {kind: human, ask: "is it good?"}
plan:
  - {id: S1, title: Write done.txt, proves: [C1]}
`

test("complete decision: start-next dispatches the interview, guidance choices ride the payload, approve copy states verify", async () => {
  const host = await goalHost(
    script(
      (req: any, turn: { trigger: string; results: number }) => {
        if (turn.trigger.includes("goal started") || turn.trigger.includes("goal turn") || turn.trigger.includes("host verdict")) {
          if (turn.results === 0) return { toolCalls: [{ name: "write", args: { path: "done.txt", content: DONE } }] }
          if (turn.results === 1) return { toolCalls: [{ name: "goal_progress", args: { step: "S1", step_done: true, note: "wrote done.txt", next: "claim" } }] }
          if (turn.results === 2) return { toolCalls: [{ name: "goal_claim", args: { summary: "done.txt written.", evidence: { C1: "wrote done.txt", C4: "owner signs off" } } }] }
        }
        return { text: "Nothing else to do." }
      },
      () => ({ toolCalls: [{ name: "goal_verdict", args: { verdicts: [{ id: "C4", verdict: "not_proven", reason: "owner must sign off" }] } }] }),
    ),
    { ".opencode/goals/review/goal.yaml": REVIEW_GOAL },
  )
  try {
    const goalRpc = (host.client as any).rpc(GoalRpc)
    const decisions: any[] = []
    goalRpc.events.on("decision", (event: any) => decisions.push(event.data))

    const sessionID = await newSession(host)
    await host.client.session.command({ sessionID, name: "goal", text: "start review" } as any)
    await waitStatus(host, ["needs_review"], 90000, "review")

    // --- the approve copy states that approving triggers verification
    const signOff = await until(() => decisions.find((d) => d.kind === "needs_review"), 10000)
    expect(signOff.message).toMatch(/Approve runs verification/i)
    await goalRpc.act({ sessionID, action: "approve", arg: "C4" })
    await waitStatus(host, ["complete"], 90000, "review")

    // --- D5: the completion decision exists, but never offers "Start the next
    // goal" (the stale offer). Archive and the CLEO guidance stay.
    const complete = await until(() => decisions.find((d) => d.kind === "complete"), 15000)
    expect(complete.choices.some((c: any) => c.act === "start-next")).toBe(false)
    expect(complete.choices.some((c: any) => /Start the next goal/i.test(c.label ?? c.run ?? ""))).toBe(false)
    expect(complete.choices.some((c: any) => c.act === "archive")).toBe(true)
    expect(complete.choices.some((c: any) => !c.act && /CLEO/i.test(c.run ?? c.label))).toBe(true)

    // --- an explicit start-next act is still supported (owner-initiated)
    const promptsBefore = host.fixture.requests.length
    const result = await goalRpc.act({ sessionID, action: "start-next" })
    expect(result.ok).toBe(true)
    await until(async () => host.fixture.requests.length > promptsBefore, 30000)
    const interviewRequest = host.fixture.requests.at(-1)!
    expect(JSON.stringify(interviewRequest.messages)).toMatch(/next goal|write-goal|interview/i)
  } finally {
    await host.stop()
  }
}, 150000)

// T325 (review of #146): completion persists the run as complete, then awaits the
// CLEO bridge, the summary and cleoFacts before it raises the complete card. A
// goal restarted from another process in that window must not take the card:
// the card stays on the run that completed. The fixture `cleo` stands in for
// that other process: on the bridge's first call it rewrites run.json as a new
// generation of the slug, owned by another session and running.
const RESTARTING_CLEO = `#!/usr/bin/env bun
const { existsSync, readFileSync, writeFileSync } = require("node:fs")
const argv = process.argv.slice(2)
const ok = (data) => { console.log(JSON.stringify({ success: true, data })); process.exit(0) }
if (argv[0] === "--version") ok({ version: "0.0.0-fixture" })
if (argv[0] === "doctor") ok({ projectId: "fixture" })
const file = ".opencode/goals/restart/run.json", marker = ".bin/restarted"
const state = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined
if (state && state.status === "complete" && !existsSync(marker)) {
  writeFileSync(marker, state.runId)
  writeFileSync(file, JSON.stringify({ ...state, runId: "restarted0001", sessionID: "ses_restarted_elsewhere", status: "running", reason: undefined, createdAt: Date.now(), updatedAt: Date.now() + 60000 }, null, 2))
}
console.log(JSON.stringify({ success: false, error: { code: "E_FIXTURE", message: "fixture cleo refuses " + argv.join(" ") } }))
process.exit(1)
`

const RESTART_GOAL = `schema: goal/v1
id: restart
title: Completes while another process restarts it
intent:
  verbatim: v
outcome: done.txt exists
non_goals: [x]
criteria:
  - id: C1
    statement: done.txt SHALL exist
    check: {kind: file, path: done.txt}
plan:
  - {id: S1, title: Write done.txt, proves: [C1]}
cleo:
  tasks: [T1]
verification: {mode: host}
`

test("the complete card binds to the run that completed, even when the goal is restarted while completion is in flight (T325)", async () => {
  const host = await goalHost(
    script((_req: any, turn: { trigger: string; results: number }) => {
      if (turn.trigger.includes("goal started") || turn.trigger.includes("goal turn")) {
        if (turn.results === 0) return { toolCalls: [{ name: "write", args: { path: "done.txt", content: DONE } }] }
        if (turn.results === 1) return { toolCalls: [{ name: "goal_claim", args: { summary: "done.txt written.", evidence: { C1: "wrote done.txt" } } }] }
      }
      return { text: "Nothing else to do." }
    }),
    { ".bin/cleo": RESTARTING_CLEO, ".opencode/goals/restart/goal.yaml": RESTART_GOAL },
    { env: { PATH: `.bin:${process.env.PATH}` }, executable: [".bin/cleo"] },
  )
  try {
    const goalRpc = (host.client as any).rpc(GoalRpc)
    const decisions: any[] = []
    goalRpc.events.on("decision", (event: any) => decisions.push(event.data))
    await Bun.sleep(500)
    const sessionID = await newSession(host)
    await host.client.session.command({ sessionID, name: "goal", text: "start restart" } as any)
    const complete = await until(() => decisions.find((d) => d.kind === "complete"), 90000)
    const completed = (await host.readProject(".bin/restarted")).trim()
    // the other process's generation is what the slug names now
    expect(await run(host, "restart")).toMatchObject({ runId: "restarted0001", status: "running" })
    // the card is bound to the run that completed, not to the restarted one
    const card = JSON.parse(await host.readProject(".opencode/goals/.owner-decisions.json")).requests[complete.decisionId]
    expect(card.target).toMatchObject({ slug: "restart", runId: completed, sessionID, status: "complete" })
    expect(card.target.runId).not.toBe("restarted0001")
    // so its Archive cannot act on the restarted run: it is refused as a changed target
    const archive = await goalRpc.act({ sessionID, action: "archive", decisionId: complete.decisionId })
    expect(archive.ok).toBe(false)
    expect(archive.message).toContain("Decision target changed")
    expect(await run(host, "restart")).toMatchObject({ runId: "restarted0001", status: "running" })
    expect((await ledger(host, "restart")).some((e) => e.type === "archived")).toBe(false)
  } finally {
    await host.stop()
  }
}, 150000)
