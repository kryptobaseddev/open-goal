import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { lockOf, parseContract } from "../../src/contract/parse"
import { renderSystemBlock, renderTailNote } from "../../src/contract/render"
import { initialRun } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

// T467: the system block and tail note name .cleo/goals by default, as @cleocode/core 2027.1.2 does; a goal kept in the legacy
// .opencode/goals folder still names its own folder.

const root = mkdtempSync(join(tmpdir(), "ocg-t467-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const TEXT = "schema: goal/v1\nid: old\ntitle: old\nintent: x\noutcome: y\nnon_goals: [z]\ncriteria:\n  - {id: C1, statement: s, check: {kind: file, path: f}}\n"

test("the default folder is .cleo/goals", () => {
  const contract = parseContract(TEXT, { slug: "old" }).contract!
  expect(renderSystemBlock(contract, lockOf(TEXT))).toContain(".cleo/goals/")
  expect(renderSystemBlock(contract, lockOf(TEXT))).not.toContain(".opencode/goals")
})

test("a goal kept in .opencode/goals names that folder in its system block and tail note", () => {
  mkdirSync(join(root, ".opencode", "goals", "old"), { recursive: true })
  writeFileSync(join(root, ".opencode", "goals", "old", "goal.yaml"), TEXT)
  const store = new Store(root)
  const rel = store.relOf("old")
  expect(rel).toBe(".opencode/goals")
  const contract = parseContract(TEXT, { slug: "old" }).contract!
  const block = renderSystemBlock(contract, lockOf(TEXT), rel)
  expect(block).toContain(".opencode/goals/")
  expect(block).not.toContain(".cleo/goals")
  const state = initialRun(contract, { sessionID: "s", runId: "r", lock: lockOf(TEXT) })
  state.turn = 2
  // the tail note names the folder when the context was compacted
  state.compacted = true
  const note = renderTailNote(state, contract, "continue", Date.now(), rel)
  expect(note).toContain(".opencode/goals")
  expect(note).not.toContain(".cleo/goals")
})
