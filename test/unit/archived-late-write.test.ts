// T402: a held engine's late ledger line or evidence for a goal that was archived (the compaction hook's "compacted" line,
// say) goes beside the archived run, in whichever tier holds it, and never recreates a live goal folder: in the default
// .cleo/goals store, and when the archive sits in the legacy .opencode tier beside a .cleo/goals store.
import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

const CONTRACT = `schema: goal/v1\nid: demo\ntitle: Goal demo\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: f}\nbudget: {turns: 100}\n`

function seeded(dir: string) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "goal.yaml"), CONTRACT)
  const parsed = parseContract(CONTRACT, { slug: "demo" })
  const run = initialRun(parsed.contract!, { sessionID: "s-demo", runId: "r-demo", lock: parsed.lock, now: 1000 })
  writeFileSync(join(dir, "run.json"), JSON.stringify({ ...run, status: "aborted" }))
}

test("T402: a late compacted line after archive goes to the archive, never a new live folder (default store)", () => {
  const root = mkdtempSync(join(tmpdir(), "ocg-late-"))
  const store = new Store(root)
  seeded(store.dir("demo"))
  store.archive("demo")
  store.ledger("demo", { type: "compacted", turn: 1 })
  store.evidence("demo", "r-demo", "late", { x: 1 })
  expect(existsSync(store.dir("demo"))).toBe(false)
  expect(readFileSync(join(store.archivedPath("demo"), "ledger.jsonl"), "utf8")).toContain('"type":"compacted"')
  expect(existsSync(join(store.archivedPath("demo"), "evidence", "r-demo", "late.json"))).toBe(true)
})

test("T402: an archive in the legacy .opencode tier catches a late line from a .cleo/goals store", () => {
  const root = mkdtempSync(join(tmpdir(), "ocg-late-legacy-"))
  const store = new Store(root)
  expect(store.goalsDir).not.toBe(store.roots.legacy.goals)
  seeded(join(store.roots.legacy.archive, "demo"))
  store.ledger("demo", { type: "compacted", turn: 1 })
  expect(existsSync(store.dir("demo"))).toBe(false)
  expect(existsSync(join(store.roots.legacy.goals, "demo"))).toBe(false)
  expect(readFileSync(join(store.roots.legacy.archive, "demo", "ledger.jsonl"), "utf8")).toContain('"type":"compacted"')
})
