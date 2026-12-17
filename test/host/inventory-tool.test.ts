import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun } from "../../src/engine/state"
import { goalHost, newSession, script } from "./goal.helpers"
import { until, type ChatRequest } from "./harness"

// T191: goal_inventory is live-first. This drives the REAL tool through the
// server, so reverting its terminal/key/offset wiring fails here even though
// the pure digest is unit-tested separately.

const PROBE = "inventory probe"
const FINISHED_KEY = "live:finished:fin0001"
const CALLS = [
  { name: "goal_inventory", args: {} },
  { name: "goal_inventory", args: { terminal: true } },
  { name: "goal_inventory", args: { key: FINISHED_KEY } },
  { name: "goal_inventory", args: { key: "live:nope:none" } },
]

const worker = script((_req: ChatRequest, turn) => {
  if (turn.trigger.includes(PROBE)) return turn.results === 0 ? { toolCalls: CALLS } : { text: "Inventory read." }
  return { text: "Idle." }
})

const resultText = (m: ChatRequest["messages"][number]) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""))

test("goal_inventory lists live goals by default, terminal ones on request, and one full record by key", async () => {
  const host = await goalHost(worker)
  try {
    const sessionID = await newSession(host)
    await host.client.session.prompt({ sessionID, text: "warm up the location" } as never)
    await until(() => host.fixture.requests.some((r) => r.tools?.length && r.messages.some((m) => m.role === "user" && resultText(m).includes("warm up the location"))), 30000)
    await host.client.session.wait({ sessionID } as never)

    // A finished goal on disk beside the never-started demo draft.
    const yaml = (await host.readProject(".opencode/goals/demo/goal.yaml"))
      .replace("id: demo", "id: finished")
      .replace("title: Demo file says ok", "title: Finished goal")
      .replace('verbatim: "make done.txt say ok"', 'verbatim: "a goal that already finished"')
    const parsed = parseContract(yaml, { slug: "finished" })
    expect(parsed.contract).toBeTruthy()
    const state = initialRun(parsed.contract!, { sessionID, runId: "fin0001", lock: parsed.lock })
    state.status = "complete"
    state.activeSince = null
    await mkdir(join(host.project, ".opencode/goals/finished"), { recursive: true })
    await Bun.write(join(host.project, ".opencode/goals/finished/goal.yaml"), yaml)
    await Bun.write(join(host.project, ".opencode/goals/finished/run.json"), `${JSON.stringify(state, null, 2)}\n`)

    await host.client.session.prompt({ sessionID, text: PROBE } as never)
    // The follow-up request carries the probe turn's four results, in call order.
    const results = await until(() => {
      for (const request of host.fixture.requests) {
        const at = request.messages.findIndex((m) => m.role === "user" && resultText(m).includes(PROBE))
        if (at < 0) continue
        const tools = request.messages.slice(at + 1).filter((m) => m.role === "tool").map(resultText)
        if (tools.length >= CALLS.length) return tools
      }
      return undefined
    }, 30000)
    const [byDefault, withTerminal, byKey, unknown] = results!

    expect(byDefault).toContain('"terminalCount": 1')
    expect(byDefault).toContain("live:demo:")
    expect(byDefault).toContain('"summary"')
    expect(byDefault).not.toContain(FINISHED_KEY)
    expect(byDefault).not.toContain('"terminal": [')

    expect(withTerminal).toContain('"terminal": [')
    expect(withTerminal).toContain(FINISHED_KEY)
    expect(withTerminal).toContain('"status": "complete"')

    expect(byKey).toContain(`"key": "${FINISHED_KEY}"`)
    expect(byKey).toContain("a goal that already finished")
    expect(byKey).toContain('"details"')
    expect(byKey).toContain('"criteria"')

    expect(unknown).toContain('"goal": null')
    expect(unknown).toContain("No goal has key live:nope:none")
  } finally { await host.stop() }
}, 90000)
