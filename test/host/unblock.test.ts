import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { goalHost, ledger, newSession, run, script, text, waitStatus } from "./goal.helpers"
import { until } from "./harness"

// T407: a blocked goal never stops for the owner. The loop schedules an unblock turn with backoff, the host asks the
// project lead for help once over AgentMBX (a fake agentmbx on PATH, so no mailbox is touched), and goal_unblock clears
// the blocker so the run continues normally.

const AGENTMBX = `#!/bin/sh
case "$1" in
  send)
    echo "$@" >> .unblock-log
    echo '{"id":"01TESTUNBLOCK000000000001"}'
    ;;
  *) exit 1 ;;
esac
`

let blockCalls = 0
let clearedBlock = false
const worker = script((_req, turn) => {
  if (turn.results === 0) {
    if (turn.trigger.includes("unblock")) return { toolCalls: [{ name: "goal_unblock", args: {} }] }
    if (blockCalls < 3) {
      blockCalls += 1
      return { toolCalls: [{ name: "goal_block", args: { key: "missing-deploy-token", reason: "DEPLOY_TOKEN is absent", needs: "credential" } }] }
    }
  }
  if (turn.results === 1 && turn.trigger.includes("unblock")) {
    clearedBlock = true
    return { toolCalls: [{ name: "write", args: { path: "independent.txt", content: "still working\n" } }] }
  }
  if (turn.results === 1 && clearedBlock) return { toolCalls: [{ name: "write", args: { path: `progress-${turn.trigger.length}.txt`, content: "moved\n" } }] }
  return { text: "Kept independent work moving while asking for help." }
})

test("T407: a repeated blocker stays live, schedules an unblock turn, asks the lead once, and goal_unblock clears it", async () => {
  // Absolute peer bin outside the project: the test can never fall through to the real agentmbx on PATH.
  const binDir = mkdtempSync(join(tmpdir(), "ocg-unblock-bin-"))
  const agentmbx = join(binDir, "agentmbx")
  writeFileSync(agentmbx, AGENTMBX, { mode: 0o755 })
  const host = await goalHost(worker, {}, {
    env: {
      PATH: process.env.PATH ?? "",
      OCGOAL_PEER_BIN: agentmbx,
      OCGOAL_PEER_IDENTITY: "builder@macbook",
      OCGOAL_PEER_COOLDOWN_MS: "0",
    },
  })
  try {
    const sessionID = await newSession(host)
    await host.client.session.command({ sessionID, name: "goal", text: "start demo" } as any)

    // The loop keeps the goal running and records the first unblock turn instead of a blocked stop.
    const unblock = await until(async () => (await ledger(host)).find((e) => e.type === "unblock"), 60000, 200)
    expect(unblock).toMatchObject({ key: "missing-deploy-token", count: 3, attempt: 1, delayMs: 1500 })
    const running = await run(host)
    expect(running.status).toBe("running")
    expect(running.blocker).toMatchObject({ key: "missing-deploy-token", count: 3, unblocks: 1 })
    expect((await ledger(host)).some((e) => e.type === "blocked")).toBe(false)

    // The lead was asked exactly once, with a bounded brief naming the blocker and the outcome.
    const requested = await until(async () => (await ledger(host)).find((e) => e.type === "unblock-peer-requested"), 15000)
    expect(requested).toMatchObject({ key: "missing-deploy-token", to: "lead", messageId: "01TESTUNBLOCK000000000001" })
    const sent = await host.readProject(".unblock-log")
    expect(sent).toContain("--to lead")
    expect(sent).toContain("BLOCKED goal")
    expect(sent).toContain("missing-deploy-token")
    expect((await ledger(host)).filter((e) => e.type === "unblock-peer-requested")).toHaveLength(1)

    // The agent received the unblock prompt, called goal_unblock, and the blocker is cleared.
    const prompt = await until(() => host.fixture.requests.find((r) => JSON.stringify(r.messages).includes("The goal is NOT stopped")), 30000)
    expect(prompt).toBeDefined()
    const cleared = await until(async () => {
      const current = await run(host)
      return current.blocker === undefined ? current : undefined
    }, 30000)
    expect(cleared.blocker).toBeUndefined()
    const unblocked = await until(async () => (await ledger(host)).find((e) => e.type === "unblocked"), 15000)
    expect(unblocked).toMatchObject({ key: "missing-deploy-token" })
    expect(cleared.status).toBe("running")
    await waitStatus(host, ["running", "paused", "complete"], 15000)
  } finally {
    await host.stop()
    rmSync(binDir, { recursive: true, force: true })
  }
}, 180000)
