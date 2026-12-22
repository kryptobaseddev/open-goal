import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { goalHost, ledger, newSession, run, script, waitStatus } from "./goal.helpers"

// T213 — two ways the start's two callers used to collide, each checking only
// its own view of the store. The in-process engine overwrote a live run the
// runtime's bin had started. And a goal started where it could run was
// continued by a Stop on a harness that cannot finish it honestly. Both go
// through the real bin here, in the host's own project.

const BIN = join(import.meta.dir, "..", "..", "cli", "ocg.ts")
const HOST_ONLY = `schema: goal/v1
id: demo
title: A host-only goal
intent: {verbatim: prove two callers cannot start the same goal}
outcome: whichever caller comes second is refused and the first run is unchanged
non_goals: [production changes]
criteria:
  - id: C1
    statement: proof.txt exists
    check: {kind: file, path: proof.txt}
verification: {mode: host}
`
const WITH_HUMAN = `schema: goal/v1
id: demo
title: A goal only the owner can finish
intent: {verbatim: prove a Stop on a harness without an honest approval does not continue this goal}
outcome: a Claude Stop leaves the goal exactly as it is
non_goals: [production changes, fake consent]
criteria:
  - id: C1
    statement: the owner reviewed the marker
    check: {kind: human, ask: "Did the owner review the marker?"}
verification: {mode: host}
`

/** The runtime's bin, run in the host's project as the dispatcher or an agent would. */
function ocg(cwd: string, args: string[], stdin = "", env: Record<string, string> = {}) {
  const proc = Bun.spawnSync(["bun", BIN, ...args], { cwd, stdin: Buffer.from(stdin), stdout: "pipe", stderr: "pipe", env: { ...(process.env as Record<string, string>), CLEO_HOOK_PROVIDER: "claude-code", ...env } })
  return { code: proc.exitCode ?? -1, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() }
}

describe("the start's two callers see one store (T213)", () => {
  test("the in-process engine refuses to start a goal the runtime's bin has already started in another session, and that run is unchanged", async () => {
    const host = await goalHost(script(() => ({ text: "Nothing else to do." })), { ".opencode/goals/demo/goal.yaml": HOST_ONLY })
    try {
      // the other caller first: the bin, on a Claude session
      const started = ocg(host.project, ["start", "demo", "--session", "ses_claude"])
      expect(started.code).toBe(0)
      expect(JSON.parse(started.stdout)).toMatchObject({ ok: true, slug: "demo", sessionID: "ses_claude" })
      const before = await run(host)

      // the in-process engine, from an OpenCode session
      const sessionID = await newSession(host)
      await host.client.session.command({ sessionID, name: "goal", text: "start demo" } as any)
      await waitStatus(host, ["running"], 5000)

      const after = await run(host)
      expect(after.runId).toBe(before.runId)
      expect(after.sessionID).toBe("ses_claude")
      expect(after.harness).toMatchObject({ name: "claude" })
      // one start, the bin's; and nothing of the goal was re-written by the engine
      expect((await ledger(host)).filter((e) => e.type === "start")).toHaveLength(1)
      expect((await ledger(host)).some((e) => e.type === "start" && e.sessionID === sessionID)).toBe(false)
    } finally {
      await host.stop()
    }
  }, 90000)
})

describe("a Stop on a harness that cannot finish the goal does not continue it (T213)", () => {
  // T214: a run OpenCode produced is never driven by a tick at all, so this Stop
  // is neither held nor driven: for it there is no goal here. What a Claude
  // Stop does with a human-criterion goal it would otherwise drive, a run with
  // no producer recorded, is test/host/tick-forged-approval.test.ts.
  test("a goal with a human criterion, started on OpenCode, is left exactly as it is by a Claude Stop: the tick does not drive it, and says whose it is", async () => {
    const worker = script((_req, turn) => {
      if (turn.trigger.includes("goal started") && turn.results === 0)
        return { toolCalls: [{ name: "goal_claim", args: { summary: "demo asks the owner to review the marker", evidence: { C1: "owner reviews the marker" } } }] }
      return { text: "Nothing else to do." }
    })
    const host = await goalHost(worker, { ".opencode/goals/demo/goal.yaml": WITH_HUMAN })
    try {
      const sessionID = await newSession(host)
      await host.client.session.command({ sessionID, name: "goal", text: "start demo" } as any)
      const review = await waitStatus(host, ["needs_review"], 30000)
      expect(review.harness).toMatchObject({ name: "opencode" })
      const runFile = join(host.project, ".opencode", "goals", "demo", "run.json")
      const before = readFileSync(runFile, "utf8")

      // a Claude Stop in the same project, through the real bin
      const ticked = ocg(host.project, ["tick"], JSON.stringify({ hook_event_name: "Stop", session_id: "ses_claude", cwd: host.project }))
      expect(ticked.code).toBe(0)
      expect(ticked.stdout).toBe("") // for this Stop there is no goal
      expect(ticked.stderr).toContain("demo is driven by OpenCode")

      // exactly as it was: the record byte for byte, and nothing journaled against it
      expect(readFileSync(runFile, "utf8")).toBe(before)
      const after = await run(host)
      expect(after).toMatchObject({ status: "needs_review", turn: review.turn, sessionID })
      expect(after.criteria.C1.status).not.toBe("pass")
      expect((await ledger(host)).some((e) => e.type === "capability-unsupported")).toBe(false)
    } finally {
      await host.stop()
    }
  }, 90000)
})
