import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { goalHost, newSession, script, waitStatus } from "./goal.helpers"
import { until, type ChatRequest } from "./harness"

// T233: protected-bless (T193) waited for the progress LEDGER event and then
// read run.json, and once read it before the progress was there: the engine
// appended the ledger event first. Every reader that treats a ledger line as
// proof the state is persisted (resume, the board, goal_status, verifiers,
// peers) had the same race. The probe plugin reads run.json synchronously at
// the instant each ledger event is appended, so these assertions pin the
// order itself, with no wait that could hide it.

const hold = { toolCalls: [{ name: "goal_wait", args: { seconds: 900, reason: "waiting for the owner" } }] }

function worker() {
  return script((_req: ChatRequest, turn) => {
    if (turn.trigger.includes("goal started")) {
      if (turn.results === 0) return { toolCalls: [{ name: "goal_progress", args: { step: "S1", note: "first note while running" } }] }
      if (turn.results === 1) return hold
      return { text: "Holding." }
    }
    if (turn.trigger.includes("FLAG_NOW"))
      return turn.results === 0 ? { toolCalls: [{ name: "goal_flag", args: { criterion: "C2", kind: "contradictory", reason: "probe flag reason" } }] } : { text: "flagged" }
    if (turn.trigger.includes("PROGRESS_NOW"))
      return turn.results === 0 ? { toolCalls: [{ name: "goal_progress", args: { note: "second note while flagged" } }] } : { text: "noted" }
    return turn.results === 0 ? hold : { text: "Holding." }
  })
}

type Probe = { event: Record<string, any>; run: Record<string, any> | null }

describe("ledger events follow the run state they announce (T233)", () => {
  test("progress and flag are in run.json before their ledger lines are appended", async () => {
    const probe = join(await mkdtemp(join(tmpdir(), "ocgoal-ledger-probe-")), "probe.jsonl")
    const host = await goalHost(worker(), {}, { plugin: join(import.meta.dir, "../fixtures/ledger-order-probe"), env: { OCGOAL_LEDGER_PROBE: probe } })
    const probes = (): Probe[] => existsSync(probe) ? readFileSync(probe, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []
    const at = (match: (p: Probe) => boolean) => until(async () => probes().find(match), 30000)
    try {
      const sessionID = await newSession(host)
      await host.client.session.command({ sessionID, name: "goal", text: "start demo" } as any)

      const start = await at((p) => p.event.type === "start")
      expect(start.run).toMatchObject({ runId: start.event.runId })

      const first = await at((p) => p.event.type === "progress" && p.event.note === "first note while running")
      expect(first.run?.progress?.note).toBe("first note while running")

      await waitStatus(host, ["waiting"], 30000)
      await host.client.session.prompt({ sessionID, text: "FLAG_NOW" } as any)
      const flag = await at((p) => p.event.type === "flag")
      expect(flag.run?.status).toBe("needs_review")
      expect(flag.run?.flags.at(-1)).toMatchObject({ criterion: "C2", kind: "contradictory", reason: "probe flag reason" })

      await host.client.session.prompt({ sessionID, text: "PROGRESS_NOW" } as any)
      const second = await at((p) => p.event.type === "progress" && p.event.note === "second note while flagged")
      expect(second.run?.status).toBe("needs_review")
      expect(second.run?.progress?.note).toBe("second note while flagged")

      // No announced line carries the refused-write marker here.
      expect(probes().filter((p) => p.event.persisted === false)).toEqual([])
    } finally {
      await host.stop()
    }
  }, 180000)
})
