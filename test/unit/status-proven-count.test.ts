import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun, setStatus, type RunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"
import { readStatus } from "../../src/cli/status"

// T426: a caller listing a project's goals reads title, proven and total for each one by slug.

const scratch = mkdtempSync(join(tmpdir(), "ocg-t426-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const criterion = (id: string) => `  - {id: ${id}, statement: "${id} holds", check: {kind: file, path: ${id}}}`

/** A run of goal `slug` whose first `passed` of `criteria` passed. */
function goal(store: Store, slug: string, criteria: string[], passed: number, now: number, edit?: (run: RunState) => void): RunState {
  mkdirSync(store.dir(slug), { recursive: true })
  const text = `schema: goal/v1
id: ${slug}
title: Goal ${slug}
intent: {verbatim: "x"}
outcome: y
non_goals: [z]
criteria:
${criteria.map(criterion).join("\n")}
plan: []
budget: {turns: 10}
`
  writeFileSync(store.contractPath(slug), text)
  const parsed = parseContract(text, { slug })
  const run = initialRun(parsed.contract!, { sessionID: `ses_${slug}`, runId: `run-${slug}`, lock: parsed.lock, now })
  for (const id of criteria.slice(0, passed)) run.criteria[id]!.status = "pass"
  edit?.(run)
  expect(store.writeRun(run).written).toBe(true)
  return run
}

function project(name: string) {
  const root = join(scratch, name)
  return { root, store: new Store(root) }
}

test("two live goals and a finished one each answer by slug with their own title, proven and total", async () => {
  const { root, store } = project("several")
  goal(store, "older", ["C1", "C2", "C3"], 1, 1000)
  goal(store, "newer", ["C1", "C2"], 0, 2000)
  goal(store, "done", ["C1", "C2"], 2, 3000, (run) => setStatus(run, "complete", "proven", 3000))
  expect(await readStatus(root, { slug: "older" })).toMatchObject({ schema: "open-goal.status/v1", state: "live", title: "Goal older", proven: 1, total: 3 })
  expect(await readStatus(root, { slug: "newer" })).toMatchObject({ state: "live", title: "Goal newer", proven: 0, total: 2 })
  expect(await readStatus(root, { slug: "done" })).toMatchObject({ state: "finished", title: "Goal done", proven: 2, total: 2 })

  const selected = await readStatus(root)
  const bySlug = await readStatus(root, { slug: selected.goal! })
  expect({ title: bySlug.title, proven: bySlug.proven, total: bySlug.total }).toEqual({ title: selected.title, proven: selected.proven, total: selected.total })
  expect(bySlug.provenReason).toBeUndefined()
})

test("an unknown count is null with a reason, never 0 of 0", async () => {
  const { root, store } = project("unknown")
  goal(store, "edited", ["C1", "C2"], 0, 1000)
  writeFileSync(store.contractPath("edited"), "schema: goal/v1\nid: edited\n")
  const edited = await readStatus(root, { slug: "edited" })
  expect(edited).toMatchObject({ state: "live", title: null, proven: null, total: null })
  expect(edited.provenReason).toMatch(/goal\.yaml/)

  goal(store, "empty", ["C1"], 0, 1000, (run) => void (run.criteria = {}))
  expect(await readStatus(root, { slug: "empty" })).toMatchObject({ title: null, proven: null, total: null, provenReason: "run.json records no criteria" })

  const missing = await readStatus(root, { slug: "nothing-here" })
  expect(missing).toMatchObject({ state: "missing", title: null, proven: null, total: null })
  expect(missing.provenReason).toBeUndefined()
})
