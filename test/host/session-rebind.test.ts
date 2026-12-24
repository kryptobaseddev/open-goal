import { describe, expect, test } from "bun:test"
import { parseContract } from "../../src/contract/parse"
import { initialRun } from "../../src/engine/state"
import { DEMO_GOAL, distinctDemoGoal, goalHost, ledger, newSession, run, script } from "./goal.helpers"
import { until } from "./harness"

// T345 AC3: a run bound to a harness session that never stops can be rebound by its owner through the typed /goal
// command on a real host. Only the binding moves; the ledger records the rebound from/to/by owner.

const noop = script(() => ({ text: "Nothing to do." }))

describe("owner /goal rebind on a real host (T345)", () => {
  test("a live run bound to ses_A is rebound to ses_B by the owner's typed command, and the ledger records it", async () => {
    const contract = parseContract(DEMO_GOAL, { slug: "demo" }).contract!
    const lock = parseContract(DEMO_GOAL, { slug: "demo" }).lock
    const state = initialRun(contract, { sessionID: "ses_A", runId: "run1", lock, now: 1000, harness: { name: "claude", version: null, capabilities: null } })
    expect(state.bound).toMatchObject({ harness: "claude", sessionID: "ses_A" })
    const host = await goalHost(noop, { ".opencode/goals/demo/run.json": JSON.stringify(state, null, 2) })
    try {
      const owner = await newSession(host)
      await host.client.session.command({ sessionID: owner, name: "goal", text: "rebind demo ses_B" } as any)
      const rebound = await until(async () => {
        const r = (await run(host, "demo")) as { bound?: { sessionID?: string } }
        return r.bound?.sessionID === "ses_B" ? r : undefined
      }, 15000)
      expect(rebound.bound).toMatchObject({ harness: "claude", sessionID: "ses_B" })
      const events = await ledger(host, "demo")
      expect(events.findLast((e: any) => e.type === "rebound")).toMatchObject({ type: "rebound", fromSessionID: "ses_A", toSessionID: "ses_B", by: "owner", source: "owner-command" })
      // the owner naming only one token is not a rebind command; the goal is left as it is
      await host.client.session.command({ sessionID: owner, name: "goal", text: "rebind demo" } as any)
      await new Promise((r) => setTimeout(r, 400))
      expect(((await run(host, "demo")) as { bound?: { sessionID?: string } }).bound?.sessionID).toBe("ses_B")
    } finally {
      await host.stop()
    }
  }, 60000)

  test("a typed /goal rebind <slug> <session> resolves the named slug first even when the typing session owns another live goal", async () => {
    const parsed = parseContract(DEMO_GOAL, { slug: "demo" })
    const state = initialRun(parsed.contract!, { sessionID: "ses_A", runId: "run1", lock: parsed.lock, now: 1000, harness: { name: "claude", version: null, capabilities: null } })
    const host = await goalHost(noop, {
      ".opencode/goals/demo/run.json": JSON.stringify(state, null, 2),
      ".opencode/goals/other/goal.yaml": distinctDemoGoal("other", "Other goal"),
    })
    try {
      const owner = await newSession(host)
      await host.client.session.command({ sessionID: owner, name: "goal", text: "start other" } as any)
      await until(async () => {
        try {
          return (await run(host, "other")).slug === "other" ? true : undefined
        } catch {
          return undefined
        }
      }, 15000)
      const otherBefore = (await run(host, "other")) as { bound?: { sessionID?: string } }
      expect(otherBefore.bound).toBeUndefined()
      await host.client.session.command({ sessionID: owner, name: "goal", text: "rebind demo ses_B" } as any)
      const rebound = await until(async () => {
        const r = (await run(host, "demo")) as { bound?: { sessionID?: string } }
        return r.bound?.sessionID === "ses_B" ? r : undefined
      }, 15000)
      expect(rebound.bound).toMatchObject({ sessionID: "ses_B" })
      const otherAfter = (await run(host, "other")) as { bound?: { sessionID?: string } }
      expect(otherAfter.bound).toBeUndefined()
      expect((await ledger(host, "demo")).findLast((e: any) => e.type === "rebound")).toMatchObject({ fromSessionID: "ses_A", toSessionID: "ses_B" })
    } finally {
      await host.stop()
    }
  }, 60000)
})
