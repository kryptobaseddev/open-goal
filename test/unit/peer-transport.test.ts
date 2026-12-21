import { afterEach, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { createPeerChannel, parseMessageId, type PeerSpawn } from "../../src/engine/peer-transport"

// T238 — pins the PeerSpawn port contract (T235) with a fake spawn, no host:
// argv only (no cwd/env), stdout parsed, exit/error mapping, timeout kill.

const root = join(import.meta.dir, "..", "..")

type Script = { stdout?: string; exit?: number; hang?: boolean; streamError?: boolean }

function fakeSpawn(script: Script = {}) {
  const calls: unknown[][] = []
  let kills = 0
  const spawn: PeerSpawn = (...args: unknown[]) => {
    calls.push(args)
    let close!: () => void
    let finish!: (code: number) => void
    const exited = new Promise<number>((resolve) => { finish = resolve })
    const stdout = new ReadableStream<Uint8Array>({
      start(controller) {
        if (script.streamError) { controller.error(new Error("pipe broke")); return }
        if (script.stdout) controller.enqueue(new TextEncoder().encode(script.stdout))
        close = () => { try { controller.close() } catch { /* already closed */ } }
        if (!script.hang) close()
      },
    })
    if (!script.hang) finish(script.exit ?? 0)
    return {
      stdout,
      exited,
      kill() {
        kills++
        close?.()
        finish(143) // Bun resolves a SIGTERM'd child's exited with 143
      },
    }
  }
  return { spawn, calls, kills: () => kills }
}

const channel = (fake: ReturnType<typeof fakeSpawn>, timeoutMs?: number) =>
  createPeerChannel({ bin: "/opt/agentmbx", spawn: fake.spawn, identity: "lead@mac", cli: "opencode", timeoutMs })

test("announce spawns exactly [bin, send ...] as its only argument and parses the id", async () => {
  const fake = fakeSpawn({ stdout: JSON.stringify({ id: "msg_abc123" }) })
  expect(await channel(fake).announce({ text: "hello" })).toEqual({ id: "msg_abc123" })
  expect(await channel(fake).announce({ text: "hi", sessionID: "ses_1" })).toEqual({ id: "msg_abc123" })
  // argv is the whole port: no cwd, no env, no options object.
  expect(fake.calls.map((c) => c.length)).toEqual([1, 1])
  expect(fake.calls[0][0]).toEqual([
    "/opt/agentmbx", "send", "--as", "lead@mac", "--to", "*",
    "--subject", "Available for work", "--kind", "message", "-m", "hello",
  ])
  expect(fake.calls[1][0]).toEqual([
    "/opt/agentmbx", "send", "--as", "lead@mac", "--to", "*",
    "--subject", "Available for work", "--kind", "message", "-m", "hi",
    "--cli", "opencode", "--session", "ses_1",
  ])
})

test("send caps the subject at 200, defaults kind to request and honours a given kind", async () => {
  const fake = fakeSpawn({ stdout: "id: msg_def456\n" })
  const ch = channel(fake)
  expect(await ch.send({ to: "worker@pc", subject: "s".repeat(250), text: "brief" })).toEqual({ id: "msg_def456" })
  await ch.send({ to: "worker@pc", subject: "x", text: "b", kind: "message", sessionID: "ses_2" })
  expect(fake.calls[0][0]).toEqual([
    "/opt/agentmbx", "send", "--as", "lead@mac", "--to", "worker@pc",
    "--subject", "s".repeat(200), "--kind", "request", "-m", "brief",
  ])
  expect(fake.calls[1][0]).toEqual([
    "/opt/agentmbx", "send", "--as", "lead@mac", "--to", "worker@pc",
    "--subject", "x", "--kind", "message", "-m", "b", "--cli", "opencode", "--session", "ses_2",
  ])
})

test("replies spawns inbox --json and keeps only newer, well-formed messages from others", async () => {
  const rows = [
    { id: "m1", from: "worker@pc", ts: "2026-12-21T10:00:00Z", body: "done; commit:abc", subject: "s1" },
    { id: "m2", from: "lead@mac", ts: "2026-12-21T10:00:00Z", subject: "own message" },
    { id: "m3", from: "worker@pc", ts: "2026-12-21T08:00:00Z", subject: "too old" },
    { id: "m4", from: "worker@pc", ts: "not a date", subject: "bad ts" },
    { from: "worker@pc", ts: "2026-12-21T10:00:00Z", subject: "no id" },
    { id: "m5", from: "other@pc", ts: "2026-12-21T11:00:00Z", text: "preview" },
    { id: "m6", from: "other@pc", ts: "2026-12-21T11:00:00Z" },
    { id: "m7", from: "other@pc", ts: "2026-12-21T11:00:00Z", subject: "subject only" },
  ]
  const since = Date.parse("2026-12-21T09:00:00Z")
  const fake = fakeSpawn({ stdout: JSON.stringify({ messages: rows }) })
  const replies = await channel(fake).replies({ since, sessionID: "ses_3" })
  expect(fake.calls[0]).toEqual([[
    "/opt/agentmbx", "inbox", "--as", "lead@mac", "--all", "--json", "--cli", "opencode", "--session", "ses_3",
  ]])
  expect(replies).toEqual([
    { id: "m1", from: "worker@pc", at: Date.parse("2026-12-21T10:00:00Z"), text: "done; commit:abc" },
    { id: "m5", from: "other@pc", at: Date.parse("2026-12-21T11:00:00Z"), text: "preview" },
    { id: "m6", from: "other@pc", at: Date.parse("2026-12-21T11:00:00Z"), text: "(no subject)" },
    { id: "m7", from: "other@pc", at: Date.parse("2026-12-21T11:00:00Z"), text: "subject only" },
  ])
  // A bare array is accepted too; unparseable stdout is "no replies".
  expect(await channel(fakeSpawn({ stdout: JSON.stringify(rows.slice(0, 1)) })).replies({ since })).toHaveLength(1)
  expect(await channel(fakeSpawn({ stdout: "not json" })).replies({ since })).toEqual([])
})

test("a non-zero exit is no id / no replies, even when stdout carries one", async () => {
  const fake = fakeSpawn({ stdout: JSON.stringify({ id: "msg_abc123" }), exit: 2 })
  expect(await channel(fake).announce({ text: "x" })).toBeUndefined()
  expect(await channel(fake).send({ to: "w", subject: "s", text: "t" })).toBeUndefined()
  // A valid, non-empty inbox on stdout is still discarded when the exit is non-zero.
  const inbox = JSON.stringify([{ id: "m1", from: "worker@pc", ts: "2026-12-21T10:00:00Z", subject: "done" }])
  expect(await channel(fakeSpawn({ stdout: inbox })).replies({ since: 0 })).toHaveLength(1)
  expect(await channel(fakeSpawn({ stdout: inbox, exit: 1 })).replies({ since: 0 })).toEqual([])
  // Exit 0 without a recognisable id is still no id.
  expect(await channel(fakeSpawn({ stdout: "queued" })).announce({ text: "x" })).toBeUndefined()
})

test("a stdout stream error maps to exit 1: no id, no replies", async () => {
  expect(await channel(fakeSpawn({ streamError: true })).announce({ text: "x" })).toBeUndefined()
  expect(await channel(fakeSpawn({ streamError: true })).replies({ since: 0 })).toEqual([])
})

// A fake clock: the transport's timer is the global setTimeout/clearTimeout, so
// the test swaps them for recorders and fires the timeout by hand. No wall clock.
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
// T244: a test that times out never reaches withFakeTimers' finally; restore here too.
afterEach(() => {
  globalThis.setTimeout = realSetTimeout
  globalThis.clearTimeout = realClearTimeout
})

async function withFakeTimers(body: (clock: { timers: { fn: () => void; ms: number; id: number }[]; cleared: number[] }) => Promise<void>) {
  const realSet = globalThis.setTimeout
  const realClear = globalThis.clearTimeout
  const clock = { timers: [] as { fn: () => void; ms: number; id: number }[], cleared: [] as number[] }
  globalThis.setTimeout = ((fn: () => void, ms: number) => {
    const id = clock.timers.length + 1
    clock.timers.push({ fn, ms, id })
    return id
  }) as unknown as typeof setTimeout
  globalThis.clearTimeout = ((id: number) => { clock.cleared.push(id) }) as unknown as typeof clearTimeout
  try { await body(clock) } finally {
    globalThis.setTimeout = realSet
    globalThis.clearTimeout = realClear
  }
}

test("a child that outlives timeoutMs is killed once, when the timer fires, and reads as no id", async () => {
  await withFakeTimers(async (clock) => {
    const fake = fakeSpawn({ stdout: JSON.stringify({ id: "msg_late00" }), hang: true })
    const pending = channel(fake, 30).announce({ text: "x" })
    expect(clock.timers.map((t) => t.ms)).toEqual([30])
    expect(fake.kills()).toBe(0)
    clock.timers[0].fn()
    // T244: assert the kill before awaiting, so a no-op kill fails fast instead of hanging.
    expect(fake.kills()).toBe(1)
    expect(await pending).toBeUndefined()
  })
}, 2_000)

test("a child that exits in time is never killed: its timer is cleared", async () => {
  await withFakeTimers(async (clock) => {
    const fake = fakeSpawn({ stdout: JSON.stringify({ id: "msg_fast00" }) })
    expect(await channel(fake, 30).announce({ text: "x" })).toEqual({ id: "msg_fast00" })
    expect(clock.timers.map((t) => t.ms)).toEqual([30])
    expect(clock.cleared).toEqual([clock.timers[0].id])
    expect(fake.kills()).toBe(0)
  })
})

test("timeoutMs defaults to 10 seconds", async () => {
  await withFakeTimers(async (clock) => {
    await channel(fakeSpawn({ stdout: "{}" })).announce({ text: "x" })
    expect(clock.timers.map((t) => t.ms)).toEqual([10_000])
  })
})

test("a spawn that throws (e.g. ENOENT) is no id / no replies, like a non-zero exit; callers still catch", async () => {
  const throwing: PeerSpawn = () => { throw new Error("ENOENT: posix_spawn") }
  const ch = createPeerChannel({ bin: "/missing", spawn: throwing, identity: "lead@mac", cli: "opencode" })
  expect(await ch.announce({ text: "x" })).toBeUndefined()
  expect(await ch.send({ to: "w", subject: "s", text: "t" })).toBeUndefined()
  expect(await ch.replies({ since: 0 })).toEqual([])
  const flow = readFileSync(join(root, "src/engine/workstreams-flow.ts"), "utf8")
  const calls = [...flow.matchAll(/channel\s*\.(?:announce|send|replies)\(/g)]
  expect(calls.length).toBeGreaterThan(0)
  // Anchor on each call: walk to its own closing paren, then require .catch( right after it.
  const uncaught = calls.flatMap((m) => {
    let depth = 0
    let i = (m.index ?? 0) + m[0].length - 1
    for (; i < flow.length; i++) {
      if (flow[i] === "(") depth++
      else if (flow[i] === ")" && --depth === 0) break
    }
    return /^\s*\.catch\(/.test(flow.slice(i + 1)) ? [] : [flow.slice(0, m.index).split("\n").length]
  })
  expect(uncaught).toEqual([])
})

test("parseMessageId reads JSON, data.id, id:/messageId= lines and bare long ids", () => {
  expect(parseMessageId('{"id":"abc"}')).toBe("abc")
  expect(parseMessageId('{"data":{"id":"nested1"}}')).toBe("nested1")
  expect(parseMessageId("sent. messageId=msg_123456")).toBe("msg_123456")
  expect(parseMessageId("A".repeat(24))).toBe("A".repeat(24))
  expect(parseMessageId("short")).toBeUndefined()
  expect(parseMessageId("   ")).toBeUndefined()
})

test("the server supplies Bun.spawn with stdout piped and stderr ignored, argv only", () => {
  const app = readFileSync(join(root, "src/server/app.ts"), "utf8")
  expect(app).toContain('spawnPeer: (argv) => Bun.spawn(argv, { stdout: "pipe", stderr: "ignore" })')
})

test("src/engine never touches Bun (git grep \"Bun\\.\" -- src/engine is empty)", () => {
  const dir = join(root, "src/engine")
  const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => /\.(ts|tsx|js|mjs)$/.test(f))
  expect(files.length).toBeGreaterThan(0)
  const hits = files.flatMap((f) =>
    readFileSync(join(dir, f), "utf8").split("\n").flatMap((line, i) => (/Bun\./.test(line) ? [`${f}:${i + 1}`] : [])))
  expect(hits).toEqual([])
})
