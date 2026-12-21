import { expect, test } from "bun:test"
import { until, type ChatRequest } from "./harness"
import { goalHost, ledger, newSession, run, script, waitStatus } from "./goal.helpers"

// T198: a paused run must not accrue turn accounting (usage, tool counts) from
// turns it did not drive. Observed on the CI runner: an owner read in a paused
// session added its tokens and tool calls to the paused run's run.json.

const DONE = "status: ok - paused accounting\n"
const OWNER_CHAT = "owner chat while paused"

const worker = script((_req: ChatRequest, turn) => {
  if (turn.trigger.includes(OWNER_CHAT)) {
    if (turn.results === 0) return { toolCalls: [{ name: "goal_status", args: {} }], usage: { prompt: 50000, completion: 5000 } }
    return { text: "Read it.", usage: { prompt: 50000, completion: 5000 } }
  }
  if (turn.trigger.includes("goal started") || turn.trigger.includes("goal turn") || turn.trigger.includes("resumed")) {
    if (turn.results === 0) return { toolCalls: [{ name: "write", args: { path: "done.txt", content: DONE } }], usage: { prompt: 1000, completion: 100 } }
    if (turn.results === 1) return { toolCalls: [{ name: "goal_progress", args: { step: "S1", step_done: true, note: "wrote done.txt", next: "wait" } }], usage: { prompt: 1000, completion: 100 } }
    return { text: "Working until the owner pauses.", usage: { prompt: 1000, completion: 100 } }
  }
  return { text: "Idle." }
})

const settled = async (host: Awaited<ReturnType<typeof goalHost>>, sessionID: string) => {
  await host.client.session.wait({ sessionID } as any)
  let last = ""
  await until(async () => {
    const bytes = await host.readProject(".opencode/goals/demo/run.json")
    const same = bytes === last
    last = bytes
    return same
  }, 10000, 500)
  return JSON.parse(last)
}

test("an owner turn in a paused session adds nothing to the run's usage or turn facts; a resumed turn does", async () => {
  const host = await goalHost(worker)
  try {
    const sessionID = await newSession(host)
    await host.client.session.command({ sessionID, name: "goal", text: "start demo" } as any)
    await until(async () => (await ledger(host)).some((e) => e.type === "progress"), 60000)
    await host.client.session.command({ sessionID, name: "goal", text: "pause" } as any)
    await waitStatus(host, ["paused"], 30000)
    const before = await settled(host, sessionID)

    const mark = host.fixture.requests.length
    await host.client.session.prompt({ sessionID, text: OWNER_CHAT } as any)
    await until(async () => host.fixture.requests.length >= mark + 2, 30000)
    const after = await settled(host, sessionID)
    expect(after.status).toBe("paused")
    expect(after.usage).toEqual(before.usage)
    expect(after.turnFacts).toEqual(before.turnFacts)

    // Control: the run's own turns still count once it is resumed.
    await host.client.session.command({ sessionID, name: "goal", text: "resume" } as any)
    const resumed = await until(async () => {
      const r = await run(host)
      return r.usage.tokens > before.usage.tokens ? r : undefined
    }, 30000)
    // the owner's 110k tokens were never folded in
    expect(resumed.usage.tokens - before.usage.tokens).toBeLessThan(50000)
  } finally { await host.stop() }
}, 120000)
