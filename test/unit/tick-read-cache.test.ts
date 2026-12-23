import { afterAll, expect, test } from "bun:test"
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun, type RunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"
import { tick } from "../../src/cli/tick"

// T339: the tick's reads reuse work only for identical bytes. A goal.yaml or run.json whose text changed is parsed again, a ledger
// line appended is read, and a run.json write is skipped only when the state is the one this store last wrote and the disk still holds
// exactly those bytes.

const scratch = mkdtempSync(join(tmpdir(), "ocgoal-tick-reads-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))
const SLUG = "demo"
const contractText = (outcome: string) =>
  `schema: goal/v1\nid: ${SLUG}\ntitle: Goal ${SLUG}\nintent:\n  verbatim: "x"\noutcome: ${outcome}\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: f}\nbudget: {turns: 100}\n`
let n = 0
function project() {
  const root = join(scratch, `p${++n}`)
  mkdirSync(root, { recursive: true })
  const store = new Store(root)
  mkdirSync(store.dir(SLUG), { recursive: true })
  writeFileSync(store.contractPath(SLUG), contractText("yyyy"))
  const parsed = parseContract(contractText("yyyy"), { slug: SLUG })
  const run: RunState = initialRun(parsed.contract!, { sessionID: "ses_t", runId: "r1", lock: parsed.lock, now: 1000 })
  run.turn = 2
  run.harness = { name: "claude-code", version: null, capabilities: null } as unknown as RunState["harness"]
  store.writeRun(run)
  return { root, store, run }
}

test("a goal.yaml whose text changed is parsed again; the same text gives an equal, independent contract", () => {
  const { store } = project()
  const first = store.readContract(SLUG)!
  const again = store.readContract(SLUG)!
  expect(again.contract).toEqual(first.contract!)
  again.contract!.outcome = "mutated by a caller"
  expect(store.readContract(SLUG)!.contract!.outcome).toBe("yyyy")
  // Same size, new text.
  writeFileSync(store.contractPath(SLUG), contractText("zzzz"))
  const changed = store.readContract(SLUG)!
  expect(changed.contract!.outcome).toBe("zzzz")
  expect(changed.lock).not.toBe(first.lock)
  writeFileSync(store.contractPath(SLUG), "schema: [")
  expect(store.readContract(SLUG)!.contract).toBeUndefined()
})

test("on Node, a goal.yaml warning is logged by every tick, not only the one that parsed it", () => {
  const { root, store } = project()
  writeFileSync(store.contractPath(SLUG), contractText("yyyy").replace("outcome: yyyy", "outcome: !nosuchtag yyyy"))
  const script = join(scratch, "twice.mjs")
  writeFileSync(script, `import { tick } from ${JSON.stringify(join(import.meta.dir, "..", "..", "dist", "tick.js"))}
const lines = []
const opts = { projectRoot: ${JSON.stringify(root)}, env: { ...process.env, CLEO_HOOK_PROVIDER: "claude-code" }, log: (line) => lines.push(line) }
const stop = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_t" })
await tick(stop, opts)
const first = lines.filter((l) => l.includes("goal.yaml warning")).length
await tick(stop, opts)
console.log(JSON.stringify({ first, total: lines.filter((l) => l.includes("goal.yaml warning")).length }))
`)
  const r = Bun.spawnSync(["node", script], { stdout: "pipe", stderr: "pipe" })
  expect(r.exitCode).toBe(0)
  const { first, total } = JSON.parse(r.stdout.toString())
  expect(first).toBeGreaterThan(0)
  expect(total).toBe(first * 2)
})

test("a run.json whose text changed is read again, duplicate keys included", () => {
  const { store } = project()
  const path = join(store.dir(SLUG), "run.json")
  expect(store.readRun(SLUG)!.turn).toBe(2)
  writeFileSync(path, readFileSync(path, "utf8").replace('"turn": 2', '"turn": 7'))
  expect(store.readRun(SLUG)!.turn).toBe(7)
  writeFileSync(path, readFileSync(path, "utf8").replace('"turn": 7', '"turn": 7, "turn": 8'))
  expect(store.readRun(SLUG)).toBeUndefined()
  expect(store.readRunRaw(SLUG)!.duplicates).toEqual(["turn"])
})

test("an appended ledger line is read", () => {
  const { store } = project()
  store.ledger(SLUG, { type: "one" })
  expect(store.recent(SLUG, 10).map((e) => e.type)).toContain("one")
  appendFileSync(join(store.dir(SLUG), "ledger.jsonl"), `${JSON.stringify({ type: "two", at: 1 })}\n`)
  expect(store.recent(SLUG, 10).map((e) => e.type)).toContain("two")
})

test("skipUnchanged skips only the store's own bytes: another writer's change is written over or refused as before", () => {
  const { store, run } = project()
  const path = join(store.dir(SLUG), "run.json")
  const state = store.readRun(SLUG)!
  expect(store.writeRun(state)).toMatchObject({ written: true })
  const bytes = readFileSync(path, "utf8")
  const revision = state.revision
  expect(store.writeRun(state, { skipUnchanged: true })).toEqual({ written: true, revision: revision! })
  expect(readFileSync(path, "utf8")).toBe(bytes)
  // A changed state is written.
  state.turn = 9
  expect(store.writeRun(state, { skipUnchanged: true })).toMatchObject({ written: true, revision: revision! + 1 })
  // Another writer's newer generation is refused, not skipped.
  const disk = JSON.parse(readFileSync(path, "utf8"))
  writeFileSync(path, `${JSON.stringify({ ...disk, revision: disk.revision + 5 }, null, 2)}\n`)
  expect(store.writeRun(state, { skipUnchanged: true })).toMatchObject({ written: false, reason: "stale" })
  // A hand edit that leaves an older generation is written over.
  writeFileSync(path, `${JSON.stringify({ ...disk, note: "hand edit" }, null, 2)}\n`)
  expect(store.writeRun(state, { skipUnchanged: true })).toMatchObject({ written: true })
  expect(JSON.parse(readFileSync(path, "utf8")).note).toBeUndefined()
  expect(run.runId).toBe("r1")
})

test("the tick sees a run.json and a goal.yaml changed between two ticks", async () => {
  const { root, store } = project()
  const STOP = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_t" })
  const env = { ...process.env, CLEO_HOOK_PROVIDER: "claude-code" }
  expect(await tick(STOP, { projectRoot: root, env })).toContain('"decision":"block"')
  // The goal ended outside this process: nothing to tick.
  const path = join(store.dir(SLUG), "run.json")
  const live = readFileSync(path, "utf8")
  writeFileSync(path, live.replace('"status": "running"', '"status": "complete"'))
  expect(await tick(STOP, { projectRoot: root, env })).toBe("")
  writeFileSync(path, live)
  expect(await tick(STOP, { projectRoot: root, env })).toContain('"decision":"block"')
  // A contract that no longer parses holds the session.
  writeFileSync(store.contractPath(SLUG), "schema: [")
  expect(await tick(STOP, { projectRoot: root, env })).toBe('{"final":false}\n')
})
