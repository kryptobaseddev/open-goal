import { expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun } from "../../src/engine/state"
import { DEMO_GOAL, distinctDemoGoal, goalHost, ledger, newSession, run, script, waitLedger, waitStatus } from "./goal.helpers"

// T453: in OpenCode, a goal whose every step waits for a step of another goal gets no model turn; it rests and goes on when that is done.
test("a goal in which nothing may start rests without a turn, and starts once the step of the other goal is done", async () => {
  const other = distinctDemoGoal("other", "The step that comes first")
  const host = await goalHost(script((_req, turn) => (turn.results === 0 ? { toolCalls: [{ name: "goal_wait", args: { seconds: 300, reason: "the test looks" } }] } : { text: "Waiting." })), {
    ".opencode/goals/demo/goal.yaml": DEMO_GOAL.replace("proves: [C1, C2, C3]}", "proves: [C1, C2, C3], waits_for: [{goal: other, step: S1}]}"),
    ".opencode/goals/other/goal.yaml": other,
  })
  try {
    const sid = await newSession(host)
    await host.client.session.command({ sessionID: sid, name: "goal", text: "start demo" } as any)
    const rests = await waitStatus(host, ["waiting"], 20000)
    expect(rests).toMatchObject({ turn: 0, steps: { S1: "pending" }, orderRest: { count: 1 }, counters: { noProgress: 0 } })
    expect(rests.wait.reason).toContain('S1 waits for S1 of goal "other"')
    expect((await ledger(host)).filter((e) => e.type === "admit")).toEqual([])
    // the step before is done now; the owner does not wait for the timer
    const { contract, lock } = parseContract(other, { slug: "other" })
    const done = initialRun(contract!, { sessionID: "ses_other", runId: "other1", lock, harness: { name: "claude", version: null, capabilities: null } })
    done.steps.S1 = "done"
    const path = join(host.project, ".opencode/goals/other/run.json")
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(done))
    await host.client.session.command({ sessionID: sid, name: "goal", text: "pause" } as any)
    await waitStatus(host, ["paused"], 10000)
    await host.client.session.command({ sessionID: sid, name: "goal", text: "resume" } as any)
    const events = await waitLedger(host, "demo", (all) => all.some((e) => e.type === "admit"))
    expect(events.find((e) => e.type === "admit")).toMatchObject({ kind: "kickoff", turn: 1 })
    const works = await run(host)
    expect(works).toMatchObject({ turn: 1, steps: { S1: "active" } })
    expect(works.orderRest).toBeUndefined()
  } finally { await host.stop() }
}, 60000)

test("an amendment that lifts the wait of a resting goal starts it at once (T459)", async () => {
  const path = ".opencode/goals/demo/goal.yaml"
  const host = await goalHost(script((_req, turn) => (turn.results === 0 ? { toolCalls: [{ name: "goal_wait", args: { seconds: 300, reason: "the test looks" } }] } : { text: "Waiting." })), {
    [path]: DEMO_GOAL.replace("proves: [C1, C2, C3]}", "proves: [C1, C2, C3], waits_for: [{goal: gone, step: S1}]}"),
  })
  try {
    const sid = await newSession(host)
    await host.client.session.command({ sessionID: sid, name: "goal", text: "start demo" } as any)
    expect(await waitStatus(host, ["waiting"], 20000)).toMatchObject({ turn: 0, activeSince: null, orderRest: { count: 1 } })
    writeFileSync(join(host.project, path), DEMO_GOAL)
    await host.client.session.command({ sessionID: sid, name: "goal", text: "amend confirm" } as any)
    const events = await waitLedger(host, "demo", (all) => all.some((e) => e.type === "admit"))
    expect(events.find((e) => e.type === "admit")).toMatchObject({ kind: "kickoff", turn: 1 })
    expect(await run(host)).toMatchObject({ turn: 1, steps: { S1: "active" } })
  } finally { await host.stop() }
}, 60000)
