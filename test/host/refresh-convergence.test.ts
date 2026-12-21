import { describe, expect, test } from "bun:test"
import { until } from "./harness"
import { goalHost, ledger, newSession, run, script, waitStatus, reloadHost } from "./goal.helpers"
import { GoalRpc } from "../../src/rpc"

// T072 — snapshot convergence across a server reload (the v0.3.1 completion's
// live defect: the sidebar card froze at paused/20-of-22/turn-7 while the run
// on disk had completed 22/22). Root causes fixed and proven here:
//   1. the complete transition reached disk only if summarize()'s try-block
//      survived to its last line — persist() now happens at the transition
//      itself, before the reporting layer, and pushes the final `updated`
//      event (so a live card converges even if it sees nothing else);
//   2. recover() dropped terminal goals from memory — a post-reload snapshot
//      returned null. Every goal on disk (terminal included) is now mirrored,
//      so a re-attaching TUI always reads the DISK truth.
// Scenario: start → progress mid-run → reload (recovery pauses) → snapshot
// shows the recovered paused state (disk truth) → resume → complete →
// snapshot shows complete with every criterion proven → a SECOND reload →
// the snapshot STILL shows complete — a stale paused card is unreproducible.

const DONE = "status: ok - converging\n"
const evidence = { C1: "wrote done.txt", C2: "grep finds status: ok", C3: "the file states it" }

// T198: the claim is held until the test opens the gate (see below).
const worker = (gate: { open: boolean }) => (req: any, turn: { trigger: string; results: number }) => {
  const claiming = gate.open && (turn.trigger.includes("resumed") || turn.trigger.includes("goal turn"))
  if (turn.trigger.includes("goal started") || turn.trigger.includes("goal turn") || turn.trigger.includes("resumed")) {
    if (turn.results === 0) return { toolCalls: [{ name: "write", args: { path: "done.txt", content: DONE } }] }
    if (turn.results === 1) return { toolCalls: [{ name: "goal_progress", args: { step: "S1", step_done: true, note: "wrote done.txt", next: "claim" } }] }
    if (claiming && turn.results === 2) return { toolCalls: [{ name: "goal_claim", args: { summary: "done.txt written.", evidence } }] }
  }
  return { text: "Nothing else to do." }
}

const proven = () => ({ toolCalls: [{ name: "goal_verdict", args: { verdicts: [{ id: "C3", verdict: "proven", reason: "the file states it", evidence: [{ path: "done.txt", quote: "status: ok - converging" }] }] } }] })

describe("snapshot convergence across reloads (T072)", () => {
  test("reload mid-run → resume → complete: the snapshot shows disk truth, terminal pushes, and survives a second reload", async () => {
    const gate = { open: false }
    const host = await goalHost(script(worker(gate), proven))
    try {
      const sessionID = await newSession(host)
      const goalRpc = () => (host.client as any).rpc(GoalRpc)
      const updates: any[] = []
      goalRpc().events.on("updated", (event: any) => updates.push({ ...event.data, _at: Date.now() }))
      const snapshot = async () => (await goalRpc().snapshot({ sessionID })).view
      const waitForView = async (pred: (view: any) => boolean, timeoutMs = 60000) =>
        until(async () => {
          const view = await snapshot()
          return pred(view) ? view : undefined
        }, timeoutMs, 500)

      // start and let the first step land: the run is live mid-run
      await host.client.session.command({ sessionID, name: "goal", text: "start demo" } as any)
      await waitForView((v) => v?.status === "running" && v?.steps?.some((s: any) => s.id === "S1" && s.status === "done"))

      // ── reload mid-run (like an install/reload bounce) ──
      await reloadHost(host)
      // T198: on OpenCode 2.6 a location reload closes the client's event
      // stream (ECONNRESET) and an `events.on` subscription ends with it; a
      // panel re-attaching after the reload subscribes anew. The new engine
      // re-announces its surface after registering RPC, so subscribe only once
      // its startup has finished (restart-resume is ledgered after that), and
      // hold the worker's claim until this subscription has received a push,
      // so the terminal push asserted below cannot beat it.
      await until(async () => (await ledger(host)).some((e) => e.type === "restart-resume"), 20000)
      const reattached: any[] = []
      goalRpc().events.on("updated", (event: any) => reattached.push({ ...event.data, _at: Date.now() }))
      await until(async () => reattached.length > 0, 30000)
      gate.open = true

      // v0.8.0 C1: a clean reload resumes by itself — no resume command and no
      // pause. The recovered state on disk is the live run, not a frozen card.
      await until(async () => (await ledger(host)).some((e) => e.type === "restart-resume"), 20000)
      const recovered = await waitForView((v) => v && v.status !== "paused" && v.status !== "complete")
      expect(recovered.status === "running" || recovered.status === "waiting").toBe(true)

      // ── it continues and completes without an owner click ──
      const seenAfterReload = updates.length
      const done = await waitStatus(host, ["complete", "needs_review", "blocked", "paused"], 120000)
      expect(done.status).toBe("complete")

      // the snapshot converges to complete with EVERY criterion proven
      const completed = await waitForView((v) => v?.status === "complete")
      expect(completed.criteria.filter((c: any) => c.status === "pass").length).toBe(completed.criteria.length)

      // the engine PUSHED a final update on the terminal transition (after
      // the reload — not only the initial attachment saw it)
      const afterReload = [...updates.slice(seenAfterReload), ...reattached]
      if (!afterReload.some((u) => u.view?.status === "complete")) { // T198-DIAG (temporary)
        const failAt = Date.now()
        await Bun.sleep(8000)
        const fmt = (a: any[]) => JSON.stringify(a.map((u: any) => [u.view?.status ?? "x", u._at]))
        console.log("T198-DIAG failAt", failAt, "updates", fmt(updates), "seen", seenAfterReload, "reattached", fmt(reattached))
        console.log("T198-DIAG ledger", JSON.stringify((await ledger(host)).map((e: any) => [e.t ?? e.at, e.type, e.engine ?? "", e.status ?? e.kind ?? e.reason ?? "", e.ms ?? e.error ?? ""])))
        const disk = JSON.parse(await host.readProject(".opencode/goals/demo/run.json"))
        console.log("T198-DIAG run", JSON.stringify({ status: disk.status, revision: disk.revision, writtenBy: disk.writtenBy, writtenAt: disk.writtenAt }))
      }
      expect(afterReload.some((u) => u.view?.status === "complete")).toBe(true)

      // run.json on disk agrees with the snapshot (disk truth, not memory)
      const disk = await run(host)
      expect(disk.status).toBe("complete")

      // ── a SECOND reload after completion: terminal goals stay mirrored,
      // so a re-attaching TUI still sees complete — the stale-card defect
      // has no window left ──
      await reloadHost(host)
      const stillComplete = await waitForView((v) => v?.status === "complete")
      expect(stillComplete.criteria.filter((c: any) => c.status === "pass").length).toBe(stillComplete.criteria.length)
    } finally {
      await host.stop()
    }
  }, 300000)
})
