// T389: a filesystem whose stat line does not move on a write that restores mtime (FAT and exFAT keep ctime == mtime).
// node:fs is mocked so statSync reports ctime as mtime, as such a filesystem does, so these tests fail on a memo that
// keeps such a file or that serves the stale-write guard from memory.
import { expect, mock, test } from "bun:test"
import * as fsNamespace from "node:fs"

// A snapshot taken before the mock: the mock rebinds the live namespace, and statSync must call the real one.
const realFs = { ...fsNamespace }

const fatStat = ((path: fsNamespace.PathLike, options?: fsNamespace.StatSyncOptions) => {
  const st = realFs.statSync(path, options as never) as fsNamespace.Stats | fsNamespace.BigIntStats | undefined
  if (!st) return st
  // FAT and exFAT keep times at 10 ms or coarser, and report ctime as mtime.
  const big = typeof (st as fsNamespace.BigIntStats).mtimeNs === "bigint"
  const ns = big ? ((st as fsNamespace.BigIntStats).mtimeNs / 10_000_000n) * 10_000_000n : undefined
  const ms = Math.floor(Number(st.mtimeMs) / 10) * 10
  return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
    mtime: new Date(ms),
    ctime: new Date(ms),
    mtimeMs: big ? BigInt(ms) : ms,
    ctimeMs: big ? BigInt(ms) : ms,
    ...(big ? { mtimeNs: ns, ctimeNs: ns } : {}),
    isFile: () => st.isFile(),
    isDirectory: () => st.isDirectory(),
    isSymbolicLink: () => st.isSymbolicLink(),
  })
}) as typeof fsNamespace.statSync
mock.module("node:fs", () => ({ ...realFs, statSync: fatStat, default: { ...realFs, statSync: fatStat } }))

const { mkdirSync, mkdtempSync, utimesSync, writeFileSync } = realFs
const { tmpdir } = await import("node:os")
const { join } = await import("node:path")
const { parseContract } = await import("../../src/contract/parse")
const { initialRun } = await import("../../src/engine/state")
const { Store } = await import("../../src/engine/store")

const CONTRACT = (slug: string) =>
  `schema: goal/v1\nid: ${slug}\ntitle: Goal ${slug}\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: f}\nbudget: {turns: 100}\n`

function seeded() {
  const root = mkdtempSync(join(tmpdir(), "run-memo-fat-"))
  const store = new Store(root)
  const parsed = parseContract(CONTRACT("demo"), { slug: "demo" })
  mkdirSync(store.dir("demo"), { recursive: true })
  writeFileSync(store.contractPath("demo"), CONTRACT("demo"))
  store.writeRun(initialRun(parsed.contract!, { sessionID: "s1", runId: "r1", lock: parsed.lock, now: 1000 }))
  return { store, path: join(store.locate("demo"), "run.json") }
}

/** Rewrites run.json in place and puts its mtime back: on this mocked filesystem the stat line is unchanged. */
function rewriteKeepingMtime(path: string, text: string) {
  const before = realFs.statSync(path)
  writeFileSync(path, text)
  utimesSync(path, before.atime, before.mtime)
}

test("T389: on a filesystem whose ctime is its mtime, a rewrite that restores mtime is still read", async () => {
  const { store, path } = seeded()
  await Bun.sleep(2100)
  const first = store.readRunRaw("demo")!.text
  expect(store.readRunRaw("demo")!.text).toBe(first)
  const swapped = first.replace(/("turn":\s*)0\b/, "$17")
  expect(swapped).not.toBe(first)
  rewriteKeepingMtime(path, swapped)
  expect(store.readRun("demo")!.turn).toBe(7)
})

test("T389: writeRun's stale-write guard refuses another writer's in-place bump even when the stat line did not move", async () => {
  const { store, path } = seeded()
  await Bun.sleep(2100)
  const mine = store.readRun("demo")!
  const text = store.readRunRaw("demo")!.text
  rewriteKeepingMtime(path, text.replace(/("revision":\s*)(\d+)/, (_m, k, n) => `${k}${Number(n) + 5}`))
  expect(store.writeRun({ ...mine, turn: mine.turn + 1 }).written).toBe(false)
})
