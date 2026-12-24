import { describe, expect, test } from "bun:test"
import { parseContract } from "../../src/contract/parse"
import { initialRun, setStatus } from "../../src/engine/state"
import { Store } from "../../src/engine/store"
import { join } from "node:path"
import { DEMO_GOAL, commandNotice, distinctDemoGoal, goalHost, ledger, liveNotices, newSession, run, script } from "./goal.helpers"
import { until } from "./harness"

// T348: a simple host-only goal for the Claude-driven run scenarios (no human/verifier criterion).
const STOP_GOAL = `schema: goal/v1
id: demo
title: Tick-driven demo
intent:
  verbatim: "make done.txt say ok"
outcome: done.txt exists and states ok
non_goals: [other edits]
criteria:
  - id: C1
    statement: done.txt SHALL exist
    check: {kind: file, path: done.txt}
plan:
  - {id: S1, title: Write done.txt, proves: [C1]}
`

// T348 round 3: a host-only goal whose single criterion needs the owner's approval.
const HUMAN_GOAL = `schema: goal/v1
id: demo
title: Human decision demo
intent:
  verbatim: "the owner decides the human criterion"
outcome: the owner approved the human criterion
non_goals: [other edits]
criteria:
  - id: C1
    statement: the owner approves this
    check: {kind: human, ask: "Do you approve?"}
plan:
  - {id: S1, title: Record approval, proves: [C1]}
`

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

  test("after a successful rebind the server adopts the rebound run from disk, so a following owner action writes it with no stale-write refusal notice (T348)", async () => {
    const parsed = parseContract(DEMO_GOAL, { slug: "demo" })
    const host = await goalHost(noop, {})
    try {
      const owner = await newSession(host)
      const store = new Store(host.project)
      const state = initialRun(parsed.contract!, { sessionID: owner, runId: "run_demo", lock: parsed.lock, now: Date.now() })
      expect(store.writeRun(state).written).toBe(true)
      store.ledger("demo", { type: "start", runId: "run_demo", sessionID: owner })
      // let the server mirror a copy of the run, then advance disk externally so that in-memory copy is stale
      await host.client.session.command({ sessionID: owner, name: "goal", text: "reload" } as any)
      await new Promise((r) => setTimeout(r, 300))
      const disk = store.readRun("demo")!
      expect(store.writeRun({ ...disk }).written).toBe(true)
      const revisionBeforeRebind = store.readRun("demo")!.revision
      const live = await liveNotices(host, owner)
      try {
        await host.client.session.command({ sessionID: owner, name: "goal", text: "rebind demo ses_B" } as any)
        const rebound = await until(async () => {
          const r = store.readRun("demo")!
          return r.bound?.sessionID === "ses_B" ? r : undefined
        }, 15000)
        expect(rebound.revision).toBeGreaterThan(revisionBeforeRebind!)
        // a turn in the run's own session makes the server write its in-memory copy: with the rebound run adopted from disk
        // the write is the fresh generation; without adoption it writes the stale copy and a REFUSED notice follows
        await host.client.session.prompt({ sessionID: owner, text: "check in" } as any)
        const settled = await until(async () => {
          const r = store.readRun("demo")!
          return live.notices.some((n) => /REFUSED/.test(JSON.stringify(n))) || (r.revision ?? 0) > rebound.revision! ? { r, notices: live.notices } : undefined
        }, 15000)
        expect(settled.notices.filter((n) => /REFUSED/.test(JSON.stringify(n)))).toEqual([])
        // the next owner action uses the adopted rebound run
        await host.client.session.command({ sessionID: owner, name: "goal", text: "pause demo" } as any)
        const paused = await until(async () => {
          const r = store.readRun("demo")!
          return r.status === "paused" ? r : undefined
        }, 15000)
        expect(paused.bound).toMatchObject({ sessionID: "ses_B" })
        expect(live.notices.filter((n) => /REFUSED/.test(JSON.stringify(n)))).toEqual([])
      } finally {
        live.off()
      }
    } finally {
      await host.stop()
    }
  }, 60000)

  test("an OpenCode server with a loaded Claude-driven run never admits, continues or pauses it (T348 round 2)", async () => {
    const parsed = parseContract(STOP_GOAL, { slug: "demo" })
    const state = initialRun(parsed.contract!, { sessionID: "ses_A", runId: "run_claude", lock: parsed.lock, now: 1000, harness: { name: "claude", version: null, capabilities: null } })
    const host = await goalHost(noop, {
      ".opencode/goals/demo/goal.yaml": STOP_GOAL,
      ".opencode/goals/demo/run.json": JSON.stringify(state, null, 2),
    })
    try {
      // past the prompt-retry window that used to pause the run
      await new Promise((r) => setTimeout(r, 9000))
      const after = (await run(host, "demo")) as { status?: string; bound?: { sessionID?: string }; revision?: number }
      expect(after.status).toBe("running")
      expect(after.bound).toMatchObject({ harness: "claude", sessionID: "ses_A" })
      expect(after.revision).toBe(0)
      const events = await ledger(host, "demo").catch(() => [])
      expect(events.filter((e: any) => ["restart-resume", "recovered", "admit", "admit-failed", "paused"].includes(e.type))).toEqual([])
    } finally {
      await host.stop()
    }
  }, 60000)

  test("a rebind while the OpenCode server holds a loaded Claude-driven run keeps it running and driven by ses_B after the retry window (T348 round 2)", async () => {
    const parsed = parseContract(STOP_GOAL, { slug: "demo" })
    const state = initialRun(parsed.contract!, { sessionID: "ses_A", runId: "run_claude", lock: parsed.lock, now: 1000, harness: { name: "claude", version: null, capabilities: null } })
    const host = await goalHost(noop, {
      ".opencode/goals/demo/goal.yaml": STOP_GOAL,
      ".opencode/goals/demo/run.json": JSON.stringify(state, null, 2),
    })
    try {
      const owner = await newSession(host)
      await new Promise((r) => setTimeout(r, 400))
      await host.client.session.command({ sessionID: owner, name: "goal", text: "rebind demo ses_B" } as any)
      const rebound = (await until(async () => {
        const r = (await run(host, "demo")) as { bound?: { sessionID?: string }; status?: string }
        return r.bound?.sessionID === "ses_B" ? r : undefined
      }, 15000)) as { status?: string }
      expect(rebound.status).toBe("running")
      // past the prompt-retry window: the run must still be running and bound to ses_B
      await new Promise((r) => setTimeout(r, 9000))
      const after = (await run(host, "demo")) as { status?: string; bound?: { harness?: string; sessionID?: string } }
      expect(after.status).toBe("running")
      expect(after.bound).toMatchObject({ harness: "claude", sessionID: "ses_B" })
      const events = await ledger(host, "demo")
      expect(events.some((e: any) => e.type === "paused" || e.type === "restart-resume")).toBe(false)
      // ses_B's Stop drives the run now (not paused: the tick continues it)
      const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "..", "cli", "ocg.ts"), "tick"], {
        cwd: host.project,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, CLEO_HOOK_PROVIDER: "claude-code" },
      })
      proc.stdin.write(JSON.stringify({ hook_event_name: "Stop", session_id: "ses_B", cwd: host.project }))
      await proc.stdin.end()
      const [stdout, _stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
      expect(Number(code)).toBe(0)
      expect(JSON.parse(stdout)).toMatchObject({ decision: "block" })
    } finally {
      await host.stop()
    }
  }, 60000)

  test("an explicit owner /goal verify runs in the OpenCode engine on a Claude-driven run and completes it (T348 round 3)", async () => {
    const parsed = parseContract(STOP_GOAL, { slug: "demo" })
    const state = initialRun(parsed.contract!, { sessionID: "ses_A", runId: "run_claude", lock: parsed.lock, now: 1000, harness: { name: "claude", version: null, capabilities: null } })
    const host = await goalHost(noop, {
      ".opencode/goals/demo/goal.yaml": STOP_GOAL,
      ".opencode/goals/demo/run.json": JSON.stringify(state, null, 2),
      ".opencode/goals/demo/ledger.jsonl": `${JSON.stringify({ t: 1, type: "start", runId: "run_claude", sessionID: "ses_A", lock: parsed.lock })}\n`,
      "done.txt": "ok\n",
    })
    try {
      const owner = await newSession(host)
      const notice = await commandNotice(host, owner, "verify demo", /Verification/i, 25000)
      expect(notice).toContain("passed")
      const done = (await until(async () => {
        const r = (await run(host, "demo")) as { status?: string }
        return r.status === "complete" ? r : undefined
      }, 15000)) as { status?: string }
      expect(done.status).toBe("complete")
    } finally {
      await host.stop()
    }
  }, 60000)

  test("approving a human criterion runs verification in the OpenCode engine on a Claude-driven run and completes it (T348 round 3)", async () => {
    const parsed = parseContract(HUMAN_GOAL, { slug: "demo" })
    const state = initialRun(parsed.contract!, { sessionID: "ses_A", runId: "run_claude", lock: parsed.lock, now: 1000, harness: { name: "claude", version: null, capabilities: null } })
    setStatus(state, "needs_review", "owner sign-off needed: C1", 1500)
    const host = await goalHost(noop, {
      ".opencode/goals/demo/goal.yaml": HUMAN_GOAL,
      ".opencode/goals/demo/run.json": JSON.stringify(state, null, 2),
      ".opencode/goals/demo/ledger.jsonl": `${JSON.stringify({ t: 1, type: "start", runId: "run_claude", sessionID: "ses_A", lock: parsed.lock })}\n`,
    })
    try {
      const owner = await newSession(host)
      const notice = await commandNotice(host, owner, "approve C1 demo", /approved/i, 25000)
      expect(notice).toContain("approved")
      const done = (await until(async () => {
        const r = (await run(host, "demo")) as { status?: string }
        return r.status === "complete" ? r : undefined
      }, 15000)) as { status?: string }
      expect(done.status).toBe("complete")
    } finally {
      await host.stop()
    }
  }, 60000)

  test("attach hands a paused Claude-driven goal to OpenCode (harness opencode, bound cleared, ledger line) and resume continues it (T348 round 3)", async () => {
    const parsed = parseContract(STOP_GOAL, { slug: "demo" })
    const state = initialRun(parsed.contract!, { sessionID: "ses_A", runId: "run_claude", lock: parsed.lock, now: 1000, harness: { name: "claude", version: null, capabilities: null } })
    setStatus(state, "paused", "paused by you", 1500)
    const host = await goalHost(noop, {
      ".opencode/goals/demo/goal.yaml": STOP_GOAL,
      ".opencode/goals/demo/run.json": JSON.stringify(state, null, 2),
      ".opencode/goals/demo/ledger.jsonl": `${JSON.stringify({ t: 1, type: "start", runId: "run_claude", sessionID: "ses_A", lock: parsed.lock })}\n`,
    })
    try {
      const owner = await newSession(host)
      await host.client.session.command({ sessionID: owner, name: "goal", text: "attach demo" } as any)
      const attached = (await until(async () => {
        const r = (await run(host, "demo")) as { sessionID?: string; harness?: { name?: string }; bound?: unknown }
        return r.sessionID === owner ? r : undefined
      }, 15000)) as { harness?: { name?: string }; bound?: unknown }
      expect(attached.harness?.name).toBe("opencode")
      expect(attached.bound).toBeUndefined()
      const events = await ledger(host, "demo")
      expect(events.some((e: any) => e.type === "harness" && e.source === "attach" && e.name === "opencode")).toBe(true)
      const mark = Date.now()
      await host.client.session.command({ sessionID: owner, name: "goal", text: "resume demo" } as any)
      const admitted = await until(async () => (await ledger(host, "demo")).some((e: any) => e.type === "admit" && (e.t as number) >= mark), 15000)
      expect(admitted).toBeTruthy()
    } finally {
      await host.stop()
    }
  }, 60000)

  test("a typed /goal rebind <slug> <session> <harness> applies a valid Stop harness change on any goal and records it in the ledger (T350 round 2)", async () => {
    const parsed = parseContract(STOP_GOAL, { slug: "demo" })
    const state = initialRun(parsed.contract!, { sessionID: "ses_A", runId: "run_claude", lock: parsed.lock, now: 1000, harness: { name: "claude", version: null, capabilities: null } })
    const host = await goalHost(noop, {
      ".opencode/goals/demo/goal.yaml": STOP_GOAL,
      ".opencode/goals/demo/run.json": JSON.stringify(state, null, 2),
    })
    try {
      const owner = await newSession(host)
      await host.client.session.command({ sessionID: owner, name: "goal", text: "rebind demo ses_B codex" } as any)
      const rebound = (await until(async () => {
        const r = (await run(host, "demo")) as { bound?: { sessionID?: string } }
        return r.bound?.sessionID === "ses_B" ? r : undefined
      }, 15000)) as { harness?: { name?: string; version?: string | null; capabilities?: string[] | null }; bound?: { harness?: string; sessionID?: string } }
      expect(rebound.harness).toEqual({ name: "codex", version: null, capabilities: null })
      expect(rebound.bound).toMatchObject({ harness: "codex", sessionID: "ses_B" })
      const events = await ledger(host, "demo")
      expect(events.findLast((e: any) => e.type === "rebound")).toMatchObject({ toSessionID: "ses_B", harness: "codex", fromHarness: "claude" })
      expect(events.some((e: any) => e.type === "harness" && e.source === "rebind" && e.name === "codex" && e.from === "claude" && e.sessionID === "ses_B")).toBe(true)
    } finally {
      await host.stop()
    }
  }, 60000)

  test("a typed /goal rebind <slug> <session> <invalid third word> changes nothing on the goal (T350 round 2)", async () => {
    const parsed = parseContract(STOP_GOAL, { slug: "demo" })
    const state = initialRun(parsed.contract!, { sessionID: "ses_A", runId: "run_claude", lock: parsed.lock, now: 1000, harness: { name: "claude", version: null, capabilities: null } })
    const host = await goalHost(noop, {
      ".opencode/goals/demo/goal.yaml": STOP_GOAL,
      ".opencode/goals/demo/run.json": JSON.stringify(state, null, 2),
    })
    try {
      const owner = await newSession(host)
      const before = await run(host, "demo")
      await host.client.session.command({ sessionID: owner, name: "goal", text: "rebind demo ses_D please" } as any)
      await new Promise((r) => setTimeout(r, 600))
      const after = await ledger(host, "demo").catch(() => [])
      expect(after.some((e: any) => e.type === "rebound")).toBe(false)
      expect((await run(host, "demo")) as unknown).toEqual(before)
    } finally {
      await host.stop()
    }
  }, 60000)

  test("/goal rebind refuses an OpenCode-driven goal and says the tick does not drive it (T348)", async () => {
    const parsed = parseContract(DEMO_GOAL, { slug: "demo" })
    const state = initialRun(parsed.contract!, { sessionID: "ses_open", runId: "run_open", lock: parsed.lock, now: 1000, harness: { name: "opencode", version: "2.0.22", capabilities: null } })
    const host = await goalHost(noop, { ".opencode/goals/demo/run.json": JSON.stringify(state, null, 2) })
    try {
      const owner = await newSession(host)
      const notice = await commandNotice(host, owner, "rebind demo ses_B", /OpenCode/i, 15000)
      expect(notice).toContain("tick")
      expect(notice).toContain("Nothing changed")
      const after = await run(host, "demo")
      expect(after.bound).toBeUndefined()
      expect((await ledger(host, "demo")).some((e: any) => e.type === "rebound")).toBe(false)
    } finally {
      await host.stop()
    }
  }, 60000)

  test("rebinding to kimi says its Stop cannot continue a goal instead of claiming its Stops drive the run (T357)", async () => {
    const parsed = parseContract(STOP_GOAL, { slug: "demo" })
    const state = initialRun(parsed.contract!, { sessionID: "ses_A", runId: "run_claude", lock: parsed.lock, now: 1000, harness: { name: "claude", version: null, capabilities: null } })
    const host = await goalHost(noop, {
      ".opencode/goals/demo/goal.yaml": STOP_GOAL,
      ".opencode/goals/demo/run.json": JSON.stringify(state, null, 2),
    })
    try {
      const owner = await newSession(host)
      const notice = await commandNotice(host, owner, "rebind demo ses_B kimi", /kimi/i, 15000)
      expect(notice).toContain("rebound to harness session ses_B on kimi")
      expect(notice).toContain("kimi cannot continue a goal")
      expect(notice).toContain("Kimi Code's Stop hook can only re-trigger once")
      expect(notice).toContain("its Stops will not drive the run")
      expect(notice).not.toContain("its Stops now drive the run")
      const rebound = (await until(async () => {
        const r = (await run(host, "demo")) as { bound?: { sessionID?: string } }
        return r.bound?.sessionID === "ses_B" ? r : undefined
      }, 15000)) as { harness?: { name?: string; capabilities?: string[] | null }; bound?: { harness?: string; sessionID?: string } }
      expect(rebound.bound).toMatchObject({ harness: "kimi", sessionID: "ses_B" })
      expect(rebound.harness?.name).toBe("kimi")
      expect(rebound.harness?.capabilities ?? []).not.toContain("continuation")
      expect((await ledger(host, "demo")).findLast((e: any) => e.type === "rebound")).toMatchObject({ toSessionID: "ses_B", harness: "kimi", fromHarness: "claude" })
    } finally {
      await host.stop()
    }
  }, 60000)
})
