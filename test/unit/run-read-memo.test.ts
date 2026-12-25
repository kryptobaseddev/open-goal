import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

const CONTRACT = (slug: string) =>
  `schema: goal/v1\nid: ${slug}\ntitle: Goal ${slug}\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: f}\nbudget: {turns: 100}\n`

function seeded(): { store: Store; path: string } {
  const root = mkdtempSync(join(tmpdir(), "run-memo-"))
  const store = new Store(root)
  const parsed = parseContract(CONTRACT("demo"), { slug: "demo" })
  mkdirSync(store.dir("demo"), { recursive: true })
  writeFileSync(store.contractPath("demo"), CONTRACT("demo"))
  const run = initialRun(parsed.contract!, { sessionID: "s1", runId: "r1", lock: parsed.lock, now: 1000 })
  store.writeRun(run)
  return { store, path: join(store.locate("demo"), "run.json") }
}

/** Ages the file's mtime; its ctime (which only a write or chmod moves) is what the memo settles on. */
const settle = () => Bun.sleep(2100)

test("T389: a settled run.json is answered from its stat line, and any rewrite (same size, mtime put back) is read again", async () => {
  const { store, path } = seeded()
  await settle()
  const first = store.readRunRaw("demo")!.text
  expect(store.readRunRaw("demo")!.text).toBe(first)
  // Same length, different bytes, mtime restored: only ctime moves.
  const before = statSync(path)
  const swapped = first.replace(/("turn":\s*)0\b/, "$17")
  expect(swapped.length).toBe(first.length)
  writeFileSync(path, swapped)
  utimesSync(path, before.atime, before.mtime)
  expect(store.readRunRaw("demo")!.text).toBe(swapped)
  expect(swapped).not.toBe(first)
  expect(store.readRun("demo")!.turn).toBe(7)
})

test("T389: a fresh run.json (ctime inside the settle window) is read every time, so a rewrite within the same tick is seen", () => {
  const { store, path } = seeded()
  const first = store.readRunRaw("demo")!.text
  const swapped = first.replace(/("turn":\s*)0\b/, "$17")
  writeFileSync(path, swapped)
  expect(store.readRunRaw("demo")!.text).toBe(swapped)
})

test("T389: a removed run.json reads as absent", async () => {
  const { store, path } = seeded()
  await settle()
  expect(store.readRunRaw("demo")).toBeDefined()
  const { rmSync } = await import("node:fs")
  rmSync(path)
  expect(store.readRunRaw("demo")).toBeUndefined()
})

test("T389: a file whose ctime equals its mtime (as FAT reports) is never answered from the memo", async () => {
  const { store, path } = seeded()
  // An in-place write leaves ctime == mtime on APFS too, which is how FAT reports every file.
  writeFileSync(path, store.readRunRaw("demo")!.text)
  await settle()
  const st = statSync(path, { bigint: true })
  expect(st.ctimeNs).toBe(st.mtimeNs)
  const first = store.readRunRaw("demo")!.text
  const swapped = first.replace(/("turn":\s*)0\b/, "$17")
  writeFileSync(path, swapped)
  utimesSync(path, st.atime, st.mtime)
  expect(store.readRun("demo")!.turn).toBe(7)
})

test("T389: writeRun's stale-write guard reads disk, not the memo", async () => {
  const { store, path } = seeded()
  await settle()
  const mine = store.readRun("demo")!
  // Another writer bumps the revision in place and restores mtime.
  const before = statSync(path)
  const text = store.readRunRaw("demo")!.text
  const bumped = text.replace(/("revision":\s*)(\d+)/, (_m, k, n) => `${k}${Number(n) + 5}`)
  writeFileSync(path, bumped)
  utimesSync(path, before.atime, before.mtime)
  const outcome = store.writeRun({ ...mine, turn: mine.turn + 1 })
  expect(outcome.written).toBe(false)
})
