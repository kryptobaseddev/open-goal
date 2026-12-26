import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { callMcpTool, handleMcpMessage, mcpToolDefs, runMcpStdio, type McpContext } from "../../src/cli/mcp"
import { parseContract } from "../../src/contract/parse"
import { initialRun } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

// T405: a harness-neutral stdio MCP server exposing the CLEO Goal worker/read tools to any MCP-capable harness
// (Kimi, Claude Code, Codex, Antigravity, OpenCode) against the project's .cleo/goals store.

const CONTRACT = `schema: goal/v1
id: demo
title: MCP worker tools
intent:
  verbatim: "do the demo"
outcome: proof.txt exists
non_goals: [x]
criteria:
  - id: C1
    statement: proof.txt SHALL exist
    check: {kind: file, path: proof.txt}
  - id: C2
    statement: proof.txt SHALL say ok
    check: {kind: command, run: "grep -q ok proof.txt"}
plan:
  - {id: S1, title: Write proof.txt, proves: [C1, C2]}
`

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ocg-mcp-"))
  roots.push(root)
  const store = new Store(root, undefined, { log: () => {} })
  mkdirSync(store.dir("demo"), { recursive: true })
  writeFileSync(store.contractPath("demo"), CONTRACT)
  const parsed = parseContract(CONTRACT, { slug: "demo" })
  const run = initialRun(parsed.contract!, { sessionID: "ses_kimi", runId: "r1", lock: parsed.lock, now: 1000 })
  run.turn = 1
  run.status = "running"
  expect(store.writeRun(run).written).toBe(true)
  store.ledger("demo", { type: "start", runId: "r1", sessionID: "ses_kimi", lock: parsed.lock })
  const ctx: McpContext = { root, store, version: "test" }
  return { root, store, ctx }
}

const call = async (name: string, args: Record<string, unknown>, ctx: McpContext) => {
  const res: any = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, ctx)
  return { isError: !!res.result.isError, text: res.result.content[0].text as string }
}

describe("cleo-goal mcp (T405)", () => {
  test("initialize and tools/list describe the worker/read surface only (no owner acts)", async () => {
    const { ctx } = fixture()
    const init: any = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }, ctx)
    expect(init.result.protocolVersion).toBe("2025-03-26")
    expect(init.result.serverInfo).toEqual({ name: "cleo-goal", version: "test" })
    expect(init.result.capabilities.tools).toEqual({ listChanged: false })
    const listed: any = await handleMcpMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }, ctx)
    const names = listed.result.tools.map((t: any) => t.name)
    expect(names).toEqual(["goal_status", "goal_inventory", "goal_progress", "goal_claim", "goal_block", "goal_unblock", "goal_wait"])
    for (const owner of ["goal_manage", "goal_propose_amendment", "goal_approve", "goal_abort", "goal_start", "goal_verdict"]) expect(names).not.toContain(owner)
    expect(mcpToolDefs().every((t) => t.inputSchema.additionalProperties === false)).toBe(true)
    // notifications get no reply
    expect(await handleMcpMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, ctx)).toBeUndefined()
    const unknown: any = await handleMcpMessage({ jsonrpc: "2.0", id: 3, method: "nope" }, ctx)
    expect(unknown.error.code).toBe(-32601)
  })

  test("goal_status and goal_inventory are read-only and owner tools are refused by name", async () => {
    const { ctx, store } = fixture()
    const status = await call("goal_status", { slug: "demo" }, ctx)
    expect(status.isError).toBe(false)
    const parsed = JSON.parse(status.text)
    expect(parsed).toMatchObject({ slug: "demo", status: "running", turn: 1 })
    expect(parsed.criteria.map((c: any) => c.id)).toEqual(["C1", "C2"])
    expect(parsed.steps).toEqual([{ id: "S1", title: "Write proof.txt", status: "active" }])
    const inv = await call("goal_inventory", { terminal: true }, ctx)
    expect(JSON.parse(inv.text).goals.map((g: any) => g.slug)).toEqual(["demo"])
    const before = JSON.stringify(store.readRun("demo"))
    const refused = await call("goal_manage", { action: "approve", target: {} }, ctx)
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain('unknown tool "goal_manage"')
    expect(refused.text).toContain("owner acts stay on the owner surfaces")
    expect(JSON.stringify(store.readRun("demo"))).toBe(before)
  })

  test("goal_progress, goal_block and goal_unblock write the run and journal through the same worker tools", async () => {
    const { ctx, store } = fixture()
    const progress = await call("goal_progress", { slug: "demo", summary: "wrote a draft", next: "verify it", step: "S1", step_done: true }, ctx)
    expect(progress.isError).toBe(false)
    expect(JSON.parse(progress.text)).toMatchObject({ ok: true, recorded: true })
    let run = store.readRun("demo")!
    expect(run.progress).toMatchObject({ note: "wrote a draft", next: "verify it" })
    expect(run.steps.S1).toBe("done")
    expect(store.recent("demo", 50).some((e) => e.type === "progress")).toBe(true)

    const block = await call("goal_block", { slug: "demo", key: "missing-token", reason: "no API token", needs: "credential" }, ctx)
    expect(block.isError).toBe(false)
    expect(block.text).toContain("Blocker noted (1/3)")
    run = store.readRun("demo")!
    expect(run.blocker).toMatchObject({ key: "missing-token", count: 1 })
    expect(run.status).toBe("running")
    expect(store.recent("demo", 50).some((e) => e.type === "block" && e.key === "missing-token")).toBe(true)

    const unblock = await call("goal_unblock", { slug: "demo" }, ctx)
    expect(unblock.isError).toBe(false)
    expect(store.readRun("demo")!.blocker).toBeUndefined()
    expect(store.recent("demo", 50).some((e) => e.type === "unblocked")).toBe(true)

    const wait = await call("goal_wait", { slug: "demo", seconds: 5, reason: "CI running" }, ctx)
    expect(wait.isError).toBe(false)
    expect(store.readRun("demo")!.wait?.reason).toBe("CI running")

    const missing = await call("goal_progress", { slug: "nope", summary: "x" }, ctx)
    expect(missing.isError).toBe(true)
    expect(missing.text).toContain('no live goal "nope"')
  })

  test("goal_claim needs evidence for every essential criterion and records the claim", async () => {
    const { ctx, store } = fixture()
    const missing = await call("goal_claim", { slug: "demo", summary: "done", evidence: { C1: "file exists" } }, ctx)
    expect(missing.isError).toBe(true)
    expect(missing.text).toContain("missing: C2")
    const ok = await call("goal_claim", { slug: "demo", summary: "done", evidence: { C1: "file exists", C2: "grep ok" } }, ctx)
    expect(ok.isError).toBe(false)
    expect(ok.text).toContain("Claim recorded")
    const run = store.readRun("demo")!
    expect(run.claim).toMatchObject({ summary: "done", evidence: { C1: "file exists", C2: "grep ok" } })
    expect(store.recent("demo", 50).some((e) => e.type === "claim")).toBe(true)
  })

  test("runMcpStdio answers JSON-RPC lines and keeps stdout pure", async () => {
    const { ctx } = fixture()
    const input = {
      async *[Symbol.asyncIterator]() {
        yield `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`
        yield `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`
        yield `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "goal_status", arguments: { slug: "demo" } } })}\n`
      },
    } as unknown as NodeJS.ReadableStream
    const chunks: string[] = []
    const output = { write: (chunk: string) => { chunks.push(chunk); return true } } as unknown as NodeJS.WritableStream
    await runMcpStdio(ctx, input, output)
    const lines = chunks.join("").trim().split("\n").map((line) => JSON.parse(line))
    expect(lines).toHaveLength(3)
    expect(lines[0].result.serverInfo.name).toBe("cleo-goal")
    expect(lines[1].result.tools).toHaveLength(7)
    expect(JSON.parse(lines[2].result.content[0].text).slug).toBe("demo")
  })
})
