import { describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun, setStatus } from "../../src/engine/state"
import type { RunState } from "../../src/engine/state"
import { GoalRpc } from "../../src/rpc"
import { commandNotice, goalHost, ledger, newSession, run, script } from "./goal.helpers"
import { until } from "./harness"

// T350: attach follow-ups after the #174 review.
//   AC1: attach resolves the named run with currentRunOf (newer disk wins) before the isActive check, and a refused
//        persist undoes the in-memory move and reports failure; the pause/Stop/resume/attach/resume sequence never leaves
//        OpenCode and ses_A driving the same goal.
//   AC2: pause then Stop then attach, and Stop then pause then attach, report the true outcome on disk.
//   AC3: an OpenCode-attached goal can be handed back to a Stop-tick harness session by /goal rebind <slug> <session> <harness>.

const GOAL = `schema: goal/v1
id: demo
title: Attach handover demo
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

const noop = script(() => ({ text: "Nothing else to do." }))
const CLAUDE = { name: "claude" as const, version: null, capabilities: null }

function fresh(now = 1000): { parsed: ReturnType<typeof parseContract>; state: RunState } {
  const parsed = parseContract(GOAL, { slug: "demo" })
  const state = initialRun(parsed.contract!, { sessionID: "ses_A", runId: "run_claude", lock: parsed.lock, now, harness: CLAUDE })
  return { parsed, state }
}

function seed(parsed: ReturnType<typeof parseContract>, state: RunState): Record<string, string> {
  return {
    ".opencode/goals/demo/goal.yaml": GOAL,
    ".opencode/goals/demo/run.json": JSON.stringify(state, null, 2),
    ".opencode/goals/demo/ledger.jsonl": `${JSON.stringify({ t: 1, type: "start", runId: state.runId, sessionID: state.sessionID, lock: parsed.lock })}\n`,
  }
}

/** A Claude Stop from the named harness session, through the shipped tick entry. */
async function stop(project: string, session: string): Promise<{ stdout: string; stderr: string; code: number }> {
  const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "..", "cli", "ocg.ts"), "tick"], {
    cwd: project,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, CLEO_HOOK_PROVIDER: "claude-code" },
  })
  proc.stdin.write(JSON.stringify({ hook_event_name: "Stop", session_id: session, cwd: project }))
  await proc.stdin.end()
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { stdout, stderr, code: Number(code) }
}

describe("attach follow-ups (T350)", () => {
  test("pause, Stop from ses_A, resume, ses_A driving, attach from another session, resume never leaves OpenCode and ses_A driving the same goal (AC1)", async () => {
    const { parsed, state } = fresh()
    const host = await goalHost(noop, seed(parsed, state))
    try {
      const owner = await newSession(host)
      const other = await newSession(host)
      // 1. pause through the OpenCode server
      await host.client.session.command({ sessionID: owner, name: "goal", text: "pause demo" } as any)
      await until(async () => (((await run(host, "demo")).status === "paused" ? true : undefined)), 15000)
      // 2. Stop from ses_A writes a newer disk generation while paused
      await stop(host.project, "ses_A")
      // 3. resume through the OpenCode server
      await host.client.session.command({ sessionID: owner, name: "goal", text: "resume demo" } as any)
      await until(async () => (((await run(host, "demo")).status === "running" ? true : undefined)), 15000)
      // 4. ses_A drives the run
      const driven = await stop(host.project, "ses_A")
      expect(JSON.parse(driven.stdout)).toMatchObject({ decision: "block" })
      const beforeAttach = (await run(host, "demo")) as { harness?: { name?: string }; bound?: { sessionID?: string }; status?: string }
      expect(beforeAttach.harness?.name).toBe("claude")
      expect(beforeAttach.bound).toMatchObject({ sessionID: "ses_A" })
      // 5. attach from another session: the fresh disk run is active, so attach is refused (not resolved from stale memory)
      const attachNotice = await commandNotice(host, other, "attach demo", /mid-turn|Could not attach|attached/i, 25000)
      expect(attachNotice).toMatch(/mid-turn/i)
      // 6. resume from that session must not start an OpenCode driver alongside ses_A
      await host.client.session.command({ sessionID: other, name: "goal", text: "resume demo" } as any)
      await new Promise((r) => setTimeout(r, 600))
      const after = (await run(host, "demo")) as { harness?: { name?: string }; bound?: { sessionID?: string }; status?: string }
      expect(after.status).toBe("running")
      expect(after.harness?.name).toBe("claude")
      expect(after.bound).toMatchObject({ sessionID: "ses_A" })
      const events = await ledger(host, "demo")
      expect(events.some((e: any) => e.type === "admit")).toBe(false)
      expect(events.some((e: any) => e.type === "attached")).toBe(false)
      // ses_A is still the sole driver
      const again = await stop(host.project, "ses_A")
      expect(JSON.parse(again.stdout)).toMatchObject({ decision: "block" })
      expect((await run(host, "demo")).bound).toMatchObject({ sessionID: "ses_A" })
    } finally {
      await host.stop()
    }
  }, 60000)

  test("a refused attach persist undoes the in-memory move and reports failure (AC1)", async () => {
    const { parsed, state } = fresh(10_000_000)
    setStatus(state, "paused", "paused by you", 10_000_000)
    state.revision = 0
    const host = await goalHost(noop, seed(parsed, state))
    try {
      // the server mirrored the paused copy; disk now holds a higher revision with older updatedAt (newer generation
      // by revision, which a persist refuses), so attach resolves the mirrored copy and its write is refused
      const disk = { ...state, status: "running", updatedAt: 1000, revision: 5 }
      writeFileSync(join(host.project, ".opencode/goals/demo/run.json"), JSON.stringify(disk, null, 2))
      const other = await newSession(host)
      const notice = await commandNotice(host, other, "attach demo", /Could not attach|attached/i, 25000)
      expect(notice).toContain("Could not attach")
      expect(notice).toContain("Nothing was changed")
      const after = (await run(host, "demo")) as { status?: string; revision?: number; sessionID?: string; harness?: { name?: string }; bound?: { sessionID?: string } }
      expect(after).toMatchObject({ status: "running", revision: 5, sessionID: "ses_A" })
      expect(after.harness?.name).toBe("claude")
      expect(after.bound).toMatchObject({ sessionID: "ses_A" })
      const goalRpc = (host.client as any).rpc(GoalRpc)
      const snap: any = await goalRpc.snapshot({ sessionID: other })
      expect(snap?.view ?? null).toBeNull()
      const events = await ledger(host, "demo")
      expect(events.some((e: any) => e.type === "attached")).toBe(false)
    } finally {
      await host.stop()
    }
  }, 60000)

  test("pause then Stop then attach reports the true outcome on disk without /goal reload (AC2)", async () => {
    const { parsed, state } = fresh()
    const host = await goalHost(noop, seed(parsed, state))
    try {
      const owner = await newSession(host)
      const other = await newSession(host)
      await host.client.session.command({ sessionID: owner, name: "goal", text: "pause demo" } as any)
      await until(async () => (((await run(host, "demo")).status === "paused" ? true : undefined)), 15000)
      // Stop from ses_A writes a newer (still paused) generation than the server's mirrored copy
      await stop(host.project, "ses_A")
      await commandNotice(host, other, "attach demo", /attached/i, 25000)
      const attached = (await until(async () => {
        const r = await run(host, "demo")
        return r.sessionID === other ? r : undefined
      }, 15000)) as RunState
      expect(attached.sessionID).toBe(other)
      expect(attached.status).toBe("paused")
      expect(attached.harness?.name).toBe("opencode")
      expect(attached.bound).toBeUndefined()
      const events = await ledger(host, "demo")
      expect(events.some((e: any) => e.type === "attached" && e.to === other)).toBe(true)
      expect(events.some((e: any) => e.type === "harness" && e.source === "attach" && e.name === "opencode")).toBe(true)
    } finally {
      await host.stop()
    }
  }, 60000)

  test("Stop then pause then attach reports the true outcome on disk without /goal reload (AC2)", async () => {
    const { parsed, state } = fresh()
    const host = await goalHost(noop, seed(parsed, state))
    try {
      const owner = await newSession(host)
      const other = await newSession(host)
      // Stop from ses_A writes a newer running generation than the server's mirrored copy
      const driven = await stop(host.project, "ses_A")
      expect(JSON.parse(driven.stdout)).toMatchObject({ decision: "block" })
      // pause through the OpenCode server resolves the newer disk copy and writes paused
      await host.client.session.command({ sessionID: owner, name: "goal", text: "pause demo" } as any)
      await until(async () => (((await run(host, "demo")).status === "paused" ? true : undefined)), 15000)
      // attach resolves the newer disk paused copy (not the stale mirrored running copy) and succeeds
      await commandNotice(host, other, "attach demo", /attached/i, 25000)
      const attached = (await until(async () => {
        const r = await run(host, "demo")
        return r.sessionID === other ? r : undefined
      }, 15000)) as RunState
      expect(attached.sessionID).toBe(other)
      expect(attached.status).toBe("paused")
      expect(attached.harness?.name).toBe("opencode")
      expect(attached.bound).toBeUndefined()
    } finally {
      await host.stop()
    }
  }, 60000)

  test("an OpenCode-attached goal is handed back to a Stop-tick harness session by typed /goal rebind, recording the harness change (AC3)", async () => {
    const { parsed, state } = fresh()
    setStatus(state, "paused", "paused by you", 1500)
    const host = await goalHost(noop, seed(parsed, state))
    try {
      const owner = await newSession(host)
      await commandNotice(host, owner, "attach demo", /attached/i, 25000)
      const attached = (await until(async () => {
        const r = await run(host, "demo")
        return r.sessionID === owner ? r : undefined
      }, 15000)) as RunState
      expect(attached.harness?.name).toBe("opencode")
      expect(attached.bound).toBeUndefined()
      // owner-typed hand-back naming the Stop harness
      await commandNotice(host, owner, "rebind demo ses_B claude", /handed back/i, 25000)
      const handed = (await until(async () => {
        const r = await run(host, "demo")
        return r.harness?.name === "claude" ? r : undefined
      }, 15000)) as RunState
      expect(handed.harness).toEqual({ name: "claude", version: null, capabilities: null })
      expect(handed.bound).toMatchObject({ harness: "claude", sessionID: "ses_B" })
      const events = await ledger(host, "demo")
      expect(events.findLast((e: any) => e.type === "rebound")).toMatchObject({ type: "rebound", toSessionID: "ses_B", harness: "claude", fromHarness: "opencode", by: "owner", source: "owner-command" })
      expect(events.some((e: any) => e.type === "harness" && e.source === "rebind" && e.name === "claude" && e.from === "opencode" && e.sessionID === "ses_B")).toBe(true)
      // resume: the OpenCode engine does not admit a turn for the handed-back run; ses_B's Stop drives it
      await host.client.session.command({ sessionID: owner, name: "goal", text: "resume demo" } as any)
      await until(async () => (((await run(host, "demo")).status === "running" ? true : undefined)), 15000)
      const driven = await stop(host.project, "ses_B")
      expect(JSON.parse(driven.stdout)).toMatchObject({ decision: "block" })
      const admits = (await ledger(host, "demo")).filter((e: any) => e.type === "admit")
      expect(admits).toEqual([])
    } finally {
      await host.stop()
    }
  }, 60000)
})
