import { afterAll, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

// T437: two take-overs at the same moment could both answer ok. writeRun read run.json again just before its rename, and two processes could both
// pass that read. Every accepted write raises the revision by one, so accepted writes and revisions must agree whatever the timing.

const root = mkdtempSync(join(tmpdir(), "ocg-t437-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const TEXT = `schema: goal/v1\nid: g\ntitle: g\nintent: x\noutcome: y\nnon_goals: [z]\ncriteria:\n  - {id: C1, statement: s, check: {kind: file, path: a}}\n`
const goals = join(root, ".cleo", "goals")
mkdirSync(join(goals, "g"), { recursive: true })
writeFileSync(join(goals, "g", "goal.yaml"), TEXT)
const contract = parseContract(TEXT, { slug: "g", decisions: [] })
const store = new Store(root)
store.writeRun(initialRun(contract.contract!, { sessionID: "s", runId: "r1", lock: contract.lock, now: 1 }))

test("of processes that write one run at once, exactly one succeeds per revision", async () => {
  const before = store.readRun("g")!.revision!
  // all wait for one moment, then read and write as fast as they can
  const script = `import { Store } from ${JSON.stringify(join(import.meta.dir, "../../src/engine/store.ts"))}
const store = new Store(process.argv[1], undefined, { log: () => {} })
while (Date.now() < Number(process.argv[2])) {}
let won = 0
for (let i = 0; i < 120; i++) { const run = store.readRun("g"); run.title = process.pid + "." + i; if (store.writeRun(run).written) won++ }
console.log(won)`
  const at = Date.now() + 1500
  const won = await Promise.all(Array.from({ length: 6 }, () => new Promise<number>((done) => {
    const child = spawn(process.execPath, ["-e", script, root, String(at)], { stdio: ["ignore", "pipe", "inherit"] })
    let out = ""
    child.stdout.on("data", (chunk) => (out += chunk))
    child.once("close", () => done(Number(out)))
  })))
  const accepted = won.reduce((a, b) => a + b, 0)
  expect(accepted).toBeGreaterThan(100)
  expect(store.readRun("g")!.revision! - before).toBe(accepted)
  expect(readdirSync(goals)).toEqual(["g"])
}, 60_000)

test("a write waits for a live lock holder and says busy, never writes past it", () => {
  const lock = join(goals, ".g.run.lock")
  const holder = spawn("sleep", ["30"])
  writeFileSync(lock, JSON.stringify({ pid: holder.pid, startedAt: Date.now(), token: "x" }))
  const run = store.readRun("g")!
  expect(store.writeRun(store.readRun("g")!)).toMatchObject({ written: false, reason: "busy" })
  expect(store.readRun("g")).toEqual(run)
  expect(readdirSync(join(goals, "g")).filter((name) => name.endsWith(".tmp"))).toEqual([])
  rmSync(lock)
  holder.kill()
}, 20_000)

test("a lock left by a killed process does not block the next write", async () => {
  const lock = join(goals, ".g.run.lock")
  const dead = spawn("true")
  await new Promise((done) => dead.once("exit", done))
  writeFileSync(lock, JSON.stringify({ pid: dead.pid, startedAt: Date.now(), token: "x" }))
  const from = Date.now()
  expect(store.writeRun(store.readRun("g")!).written).toBe(true)
  expect(Date.now() - from).toBeLessThan(1000)
  expect(existsSync(lock)).toBe(false)
}, 20_000)
