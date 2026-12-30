import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
// @ts-expect-error - a plain ES module Pi loads as is; it carries no type declarations
import cleoGoal, { continuationReason, runTick } from "../../cli/pi-extension.js"
import { recordTurn } from "../../src/engine/tick-record"
import { initialRun } from "../../src/engine/state"
import { parseContract } from "../../src/contract/parse"

// T399: the cleo-goal Pi extension. Pi's turn-end surface is the agent_before_settle extension event; the extension runs
// the tick there and continues the agent with a block decision's reason. These tests hold the extension's
// own contract without Pi; scripts/prove-pi-offline.ts runs the real Pi against a local fake model.

const dirs: string[] = []
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "ocg-pi-ext-"))
  dirs.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

type Handler = (event: { entries?: unknown[] }, ctx: unknown) => Promise<unknown>

/** A Pi stand-in that records the handlers the extension registers. */
function fakePi() {
  const handlers = new Map<string, Handler>()
  return { handlers, on: (event: string, handler: Handler) => void handlers.set(event, handler) }
}

const ctx = (over: Record<string, unknown> = {}) => ({
  cwd: "/proj",
  signal: new AbortController().signal,
  sessionManager: { getSessionId: () => "pi-ses-1", getSessionFile: () => "/sessions/pi-ses-1.jsonl" },
  ...over,
})

describe("the cleo-goal Pi extension (T399)", () => {
  test("the package's pi manifest loads the extension that ships in it", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf8"))
    expect(pkg.pi).toEqual({ extensions: ["./cli/pi-extension.js"] })
    expect(pkg.files).toContain("cli")
    expect(existsSync(join(import.meta.dir, "..", "..", "cli", "pi-extension.js"))).toBe(true)
  })

  test("only a block decision with a reason continues the agent", () => {
    expect(continuationReason(JSON.stringify({ decision: "block", reason: "keep going" }))).toBe("keep going")
    for (const out of ["", "  ", "not json", JSON.stringify({ decision: "approve", reason: "x" }), JSON.stringify({ decision: "block" }), JSON.stringify({ decision: "block", reason: "  " }), JSON.stringify({ decision: "continue", reason: "x" })])
      expect(continuationReason(out), out).toBeUndefined()
  })

  test("at agent_before_settle it ticks with a Stop-shaped payload and continues with the reason as a visible message", async () => {
    const pi = fakePi()
    const seen: Array<{ payload: string; cwd: string }> = []
    cleoGoal(pi, { runTick: async (payload: string, cwd: string) => (seen.push({ payload, cwd }), JSON.stringify({ decision: "block", reason: "work on C1" })) })
    const handler = pi.handlers.get("agent_before_settle")!
    expect(handler).toBeDefined()
    const prior = { type: "custom_message", customType: "other", content: "x", display: false }
    const answer = await handler({ entries: [prior] }, ctx())
    expect(answer).toEqual({ entries: [prior, { type: "custom_message", customType: "cleo-goal", content: "work on C1", display: true }], continue: true })
    expect(seen).toEqual([{ payload: JSON.stringify({ hook_event_name: "Stop", session_id: "pi-ses-1", transcript_path: "/sessions/pi-ses-1.jsonl", cwd: "/proj" }), cwd: "/proj" }])
  })

  test("no decision, an ephemeral session or an aborted run lets Pi settle", async () => {
    const pi = fakePi()
    let calls = 0
    const payloads: string[] = []
    cleoGoal(pi, { runTick: async (payload: string) => (calls++, payloads.push(payload), "") })
    const handler = pi.handlers.get("agent_before_settle")!
    // an ephemeral session has no file: the payload names no transcript
    expect(await handler({ entries: [] }, ctx({ sessionManager: { getSessionId: () => "s2", getSessionFile: () => undefined } }))).toBeUndefined()
    expect(JSON.parse(payloads[0]!)).toEqual({ hook_event_name: "Stop", session_id: "s2", cwd: "/proj" })
    const aborted = new AbortController()
    aborted.abort()
    expect(await handler({ entries: [] }, ctx({ signal: aborted.signal }))).toBeUndefined()
    expect(calls).toBe(1)
  })

  test("runTick pipes the payload to the tick on the node running Pi, inherits its environment, and reads only a clean exit", async () => {
    const dir = scratch()
    const tick = join(dir, "tick.mjs")
    writeFileSync(tick, `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const p=JSON.parse(s);if(p.fail)process.exit(3);process.stdout.write(JSON.stringify({decision:"block",reason:[process.argv[2],p.session_id,process.env.PI_CODING_AGENT,process.cwd(),[process.env.CLAUDE_CODE_SESSION_ID,process.env.CLEO_HOOK_PROVIDER].join("")].join("|")}))})`)
    const inherited = { CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID, CLEO_HOOK_PROVIDER: process.env.CLEO_HOOK_PROVIDER }
    Object.assign(process.env, { PI_CODING_AGENT: "true", CLAUDE_CODE_SESSION_ID: "ses_outer", CLEO_HOOK_PROVIDER: "claude-code" })
    try {
      const out = await runTick(JSON.stringify({ session_id: "s9" }), dir, undefined, tick)
      const reason = continuationReason(out)!
      const [sub, session, marker, cwd, foreign] = reason.split("|")
      expect(foreign).toBe("") // a Claude Code shell Pi was started from does not name this tick
      expect([sub, session, marker]).toEqual(["tick", "s9", "true"])
      expect(cwd).toContain("ocg-pi-ext-")
      expect(await runTick(JSON.stringify({ fail: true }), dir, undefined, tick)).toBe("")
      expect(await runTick("{}", dir, undefined, join(dir, "missing.mjs"))).toBe("")
    } finally {
      delete process.env.PI_CODING_AGENT
      for (const [key, value] of Object.entries(inherited)) value === undefined ? delete process.env[key] : (process.env[key] = value)
    }
  })
})

describe("mining a Pi session file (T399)", () => {
  const contract = parseContract(`schema: goal/v1\nid: demo\ntitle: demo\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: s\n    check: {kind: file, path: f}\n`).contract!

  test("toolCall blocks and user messages in Pi's message entries count; its header and custom entries do not", async () => {
    const lines = [
      { type: "session", version: 3, id: "pi-ses-1", cwd: "/proj" },
      { type: "message", id: "a", parentId: null, timestamp: "2026-12-30T10:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "start" }] } },
      { type: "message", id: "b", parentId: "a", timestamp: "2026-12-30T10:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "ok" }, { type: "toolCall", id: "t1", name: "bash", arguments: {} }, { type: "toolCall", id: "t2", name: "goal_progress", arguments: {} }] } },
      { type: "message", id: "c", parentId: "b", message: { role: "toolResult", content: [{ type: "text", text: "done" }] } },
      { type: "custom_message", id: "d", parentId: "c", customType: "cleo-goal", content: "work on C1", display: true },
    ]
    const state = { ...initialRun(contract, { sessionID: "pi-ses-1", runId: "r1", lock: "a".repeat(64), now: 1 }), turn: 1, status: "running" as const }
    const record = await recordTurn(state, contract, {
      fingerprint: () => "fp",
      payload: JSON.stringify({ session_id: "pi-ses-1", transcript_path: "/sessions/pi.jsonl" }),
      readTranscriptFrom: () => {
        const bytes = new TextEncoder().encode(lines.map((l) => JSON.stringify(l)).join("\n"))
        return { bytes, from: 0, ino: 1, before: new Uint8Array(), head: bytes.subarray(0, 4096) }
      },
      now: 2,
    })
    expect(record.mined).toEqual({ transcriptPath: "/sessions/pi.jsonl", toolCalls: 2, ownerMessages: 1, progressCall: true })
  })
})
