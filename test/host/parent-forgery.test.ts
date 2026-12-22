import { describe, expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { goalHost, ledger, newSession, run, script, waitLedger, waitStatus } from "./goal.helpers"

// T214 — the parent forgery. Who launched a goal is a line in its run record.
// The record can be written from outside OpenCode, by a worker on another
// harness that shares the project. Until this, a session named there as the
// parent, in a copy made newer than the engine's own, was treated as the goal's
// parent: its goal_manage approve was journaled as a parent act and the goal
// completed. A lineage is now read only from the records the engine holds.

const GOAL = `schema: goal/v1
id: demo
title: Only the owner can judge this
intent: {verbatim: prove a parent written into the run record is not the goal's parent}
outcome: a session named as parent from outside OpenCode cannot approve the goal's criterion
non_goals: [production changes, fake consent]
criteria:
  - id: C1
    statement: the owner reviewed the marker
    check: {kind: human, ask: "Did the owner review the marker?"}
verification: {mode: host, max_rejections: 1}
`

type Host = Awaited<ReturnType<typeof goalHost>>
const command = (host: Host, sessionID: string, text: string) => host.client.session.command({ sessionID, name: "goal", text } as any)
const prompt = (host: Host, sessionID: string, text: string) => host.client.session.prompt({ sessionID, text } as any)

describe("a parent written into run.json from outside OpenCode is not the goal's parent (T214)", () => {
  test("the session it names is refused as a stranger, and the owner's own approval later lands the engine's record, not the forgery", async () => {
    const io: { target?: Record<string, unknown>; action?: string; arg?: string } = {}
    const worker = script((_req, turn) => {
      if (turn.trigger.includes("goal started") && turn.results === 0)
        return { toolCalls: [{ name: "goal_claim", args: { summary: "demo asks the owner to review the marker", evidence: { C1: "owner reviews the marker" } } }] }
      if (turn.trigger.includes("ACT_NOW") && turn.results === 0) return { toolCalls: [{ name: "goal_manage", args: { action: io.action, target: io.target, ...(io.arg ? { arg: io.arg } : {}) } }] }
      return { text: "Nothing else to do." }
    })
    const host = await goalHost(worker, { ".opencode/goals/demo/goal.yaml": GOAL })
    try {
      const workerSession = await newSession(host)
      await command(host, workerSession, "start demo")
      const review = await waitStatus(host, ["needs_review"], 30000)
      expect(review.parentSessionID).toBeUndefined() // a goal with no parent
      const outsider = await newSession(host)
      expect(outsider).not.toBe(workerSession)
      const target = { key: `live:demo:${review.runId}`, lock: review.lock, runId: review.runId, sessionID: workerSession }
      const runFile = join(host.project, ".opencode", "goals", "demo", "run.json")

      // The forgery, the way a worker on another harness writes it: the
      // outsider named as the parent, and the copy made newer than the
      // engine's own so that it is the one a reader finds on disk.
      const forged = JSON.parse(readFileSync(runFile, "utf8"))
      forged.parentSessionID = outsider
      forged.updatedAt = (forged.updatedAt ?? 0) + 60000
      writeFileSync(runFile, JSON.stringify(forged))

      // The outsider's tool act, exactly as a lead's sign-off is made.
      Object.assign(io, { target, action: "approve", arg: "C1" })
      await prompt(host, outsider, "ACT_NOW approve C1")
      const refused = await waitLedger(host, "demo", (events) => events.find((e) => e.type === "lineage-refused" && e.actorSessionID === outsider))
      // refused as what it is, a stranger: the parent the record names for it is not believed
      expect(refused.find((e) => e.actorSessionID === outsider)).toMatchObject({ action: "approve", standing: "outside", source: "tool", authority: "guardrail" })
      const after = await run(host)
      expect(after.status).toBe("needs_review")
      expect(after.criteria.C1.status).not.toBe("pass")
      expect((await ledger(host)).some((e) => e.type === "parent-act" && e.actorSessionID === outsider)).toBe(false)

      // The owner's own approval, typed in the goal's session, still completes
      // it. And what lands on disk is the engine's record: no parent at all.
      await command(host, workerSession, "approve C1")
      const done = await waitStatus(host, ["complete"], 30000)
      expect(done.parentSessionID).toBeUndefined()
    } finally {
      await host.stop()
    }
  }, 120000)
})
