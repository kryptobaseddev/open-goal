// T389: a filesystem whose stat line does not move on a write that restores mtime (FAT and exFAT keep ctime == mtime).
// The store's stat seam (runStat) is swapped for one that reports times as FAT does, and restored after each test, so
// nothing leaks into other test files.
import { afterEach, beforeEach, expect, test } from "bun:test"
import * as realFs from "node:fs"
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun } from "../../src/engine/state"
import { runStat, Store } from "../../src/engine/store"

/** As FAT and exFAT report a file: times at 10 ms, ctime the same as mtime. */
const fatStat = (path: string): realFs.BigIntStats => {
  const st = realFs.statSync(path, { bigint: true })
  const ns = (st.mtimeNs / 10_000_000n) * 10_000_000n
  const ms = ns / 1_000_000n
  return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
    mtime: new Date(Number(ms)),
    ctime: new Date(Number(ms)),
    mtimeMs: ms,
    ctimeMs: ms,
    mtimeNs: ns,
    ctimeNs: ns,
    isFile: () => st.isFile(),
  })
}
const realStat = runStat.stat
beforeEach(() => {
  runStat.stat = fatStat
})
afterEach(() => {
  runStat.stat = realStat
})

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
