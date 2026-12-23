import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pkg from "../../package.json"
import { parseContract } from "../../src/contract/parse"
import { initialRun } from "../../src/engine/state"
import { Store } from "../../src/engine/store"
import type { CleoReader, CleoTaskRecord } from "../../dist/status"

// T290: @cleocode/goal/status (dist/status.js) is the reader CLEO calls in-process
// instead of spawning `ocg status --json`. The bin calls the same function, so
// the two must print the same object, with and without a slug.

const ROOT = join(import.meta.dir, "..", "..")
const { readStatus } = (await import(join(ROOT, "dist", "status.js"))) as typeof import("../../src/cli/status")
const scratch = mkdtempSync(join(tmpdir(), "ocgoal-status-reader-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const CONTRACT = (slug: string) => `schema: goal/v1\nid: ${slug}\ntitle: Demo goal\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: f}\nbudget: {turns: 10}\n`

/** A fixture store: one live run with a start and a tick in its ledger, and one draft. */
function fixture(): string {
  const root = join(scratch, "project")
  const store = new Store(root)
  for (const slug of ["demo", "draft"]) {
    mkdirSync(store.dir(slug), { recursive: true })
    writeFileSync(store.contractPath(slug), CONTRACT(slug))
  }
  const parsed = parseContract(CONTRACT("demo"), { slug: "demo" })
  const run = initialRun(parsed.contract!, { sessionID: "ses_x", runId: "r1", lock: parsed.lock, now: 1000 })
  run.turn = 2
  run.criteria.C1 = { status: "pass", by: "host", detail: "exists", rejections: 0 }
  run.blocker = { key: "k", count: 1, reason: "stuck", lastTurn: 2 }
  store.writeRun(run)
  store.ledger("demo", { type: "start", runId: "r1" })
  store.ledger("demo", { type: "turn", kind: "tick", turn: 1 })
  return root
}
const root = fixture()
const { OCGOAL_CLEO_BIN: _, ...env } = process.env
const cli = (...args: string[]) => {
  const r = spawnSync("node", [join(ROOT, "dist", "cli.js"), "status", "--json", ...args], { cwd: root, env, encoding: "utf8" })
  return { exit: r.status, json: JSON.parse(r.stdout) }
}

describe("readStatus matches ocg status --json", () => {
  test("no slug: the live goal, schemaVersion 1", async () => {
    const printed = cli()
    expect(printed.exit).toBe(0)
    expect(printed.json).toMatchObject({ schemaVersion: 1, goal: "demo", runId: "r1", proven: 1 })
    expect(JSON.parse(JSON.stringify(await readStatus(root, { env })))).toEqual(printed.json)
  })

  test("a slug: open-goal.status/v1 for a live, a draft and a missing goal", async () => {
    for (const slug of ["demo", "draft", "nowhere"]) {
      const printed = cli(slug)
      expect(printed.exit).toBe(0)
      expect(JSON.parse(JSON.stringify(await readStatus(root, { slug, env })))).toEqual(printed.json)
    }
    expect(cli("demo").json).toMatchObject({ schema: "open-goal.status/v1", state: "live", lastTick: { turn: 1 }, holds: [{ kind: "blocker" }] })
  })

  test("a slug that is not a goal id: the function throws the code the bin prints", async () => {
    const printed = cli("-bad")
    expect(printed.exit).toBe(1)
    const thrown = await readStatus(root, { slug: "-bad", env }).catch((e: unknown) => e)
    expect(printed.json).toEqual({ ok: false, code: (thrown as { code: string }).code, reason: (thrown as Error).message })
  })

  test("package.json exports ./status at the built file, beside every existing entry", () => {
    expect(pkg.exports).toMatchObject({ ".": "./server.ts", "./server": "./server.ts", "./tui": "./dist/tui.js", "./rpc": "./rpc.ts", "./status": { types: "./dist/status.d.ts", default: "./dist/status.js" } })
    for (const path of ["dist/status.js", "dist/status.d.ts"]) expect(existsSync(join(ROOT, path))).toBe(true)
  })
})

// T290 review: the rollup's cleo runs in projectRoot, never in the caller's directory.
test("with a cleo: block, the rollup's cleo runs in projectRoot whatever the process cwd, as the bin's does", async () => {
  const rolled = join(scratch, "rolled")
  const store = new Store(rolled)
  const text = `${CONTRACT("demo")}cleo:\n  tasks: [T171]\n`
  mkdirSync(store.dir("demo"), { recursive: true })
  writeFileSync(store.contractPath("demo"), text)
  const parsed = parseContract(text, { slug: "demo" })
  store.writeRun(initialRun(parsed.contract!, { sessionID: "ses_x", runId: "r1", lock: parsed.lock, now: 1000 }))
  const bin = join(scratch, "fake-bin")
  mkdirSync(bin, { recursive: true })
  const log = join(scratch, "cleo-cwd.log")
  writeFileSync(join(bin, "cleo"), `#!/bin/sh\npwd -P >> "${log}"\necho '{"success":true,"data":{"task":{"id":"T171","title":"t","status":"pending"}}}'\n`)
  chmodSync(join(bin, "cleo"), 0o755)
  const elsewhere = join(scratch, "elsewhere")
  mkdirSync(elsewhere, { recursive: true })
  const saved = { cwd: process.cwd(), path: process.env.PATH }
  process.env.PATH = `${bin}:${saved.path}`
  process.chdir(elsewhere)
  let status: Awaited<ReturnType<typeof readStatus>>
  try {
    status = await readStatus(rolled, { env: {} })
  } finally {
    process.chdir(saved.cwd)
    process.env.PATH = saved.path
  }
  const calls = readFileSync(log, "utf8").trim().split("\n")
  expect(calls.length).toBeGreaterThan(0)
  expect(new Set(calls)).toEqual(new Set([realpathSync(rolled)]))
  expect(status.cleo).toMatchObject({ schemaVersion: 1, source: "cleo-cli" })
  const printed = spawnSync("node", [join(ROOT, "dist", "cli.js"), "status", "--json"], { cwd: rolled, env: { ...env, PATH: `${bin}:${saved.path}` }, encoding: "utf8" })
  expect(JSON.parse(printed.stdout).cleo).toEqual(JSON.parse(JSON.stringify(status.cleo)))
})

// T324 review: readStatus reads the runs once when there is no rollup, but the reply
// after a rollup's await is read again, as main did: a run.json that changed while
// CLEO answered is reported as it is now. The stub cleo waits, then moves the run on.
test("a run.json that changes while the rollup's cleo answers is reported as it is after the rollup", async () => {
  const moved = join(scratch, "moved")
  const store = new Store(moved)
  const text = `${CONTRACT("demo")}cleo:\n  tasks: [T171]\n`
  mkdirSync(store.dir("demo"), { recursive: true })
  writeFileSync(store.contractPath("demo"), text)
  const parsed = parseContract(text, { slug: "demo" })
  store.writeRun(initialRun(parsed.contract!, { sessionID: "ses_x", runId: "r1", lock: parsed.lock, now: 1000 }))
  const before = store.readRun("demo")!
  const after = join(scratch, "moved-run.json")
  writeFileSync(after, JSON.stringify({ ...before, turn: 5, updatedAt: 2000, criteria: { ...before.criteria, C1: { status: "pass", by: "host", detail: "exists", rejections: 0 } } }))
  const bin = join(scratch, "moving-cleo")
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require("node:fs")
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
fs.copyFileSync(${JSON.stringify(after)}, ${JSON.stringify(join(store.dir("demo"), "run.json"))})
process.stdout.write('{"success":true,"data":{"task":{"id":"T171","title":"t","status":"pending"}}}')
`,
  )
  chmodSync(bin, 0o755)
  const status = await readStatus(moved, { env: { OCGOAL_CLEO_BIN: bin } })
  expect(status.cleo).toMatchObject({ schemaVersion: 1, source: "cleo-cli" })
  expect(status).toMatchObject({ goal: "demo", runId: "r1", turn: 5, proven: 1, updatedAt: 2000 })
  expect(status.criteria[0]).toMatchObject({ id: "C1", status: "pass", by: "host" })
})

// T292: a caller that holds CLEO's data (CLEO, in-process) passes a typed reader
// as opts.cleo, and readStatus then spawns nothing; without it the default reader
// spawns the cleo CLI exactly as before. The fake bin below logs every spawn.
describe("readStatus with a typed CleoReader (T292)", () => {
  const SAGA = { id: "T900", title: "Evidence saga", status: "pending" }
  const EPIC = { id: "T910", title: "Rollup epic", status: "pending" }
  const CHILD = { id: "T911", title: "Write it", status: "done", acceptance: ["one"], verification: { gates: { implemented: true, testsPassed: true, qaPassed: true }, evidence: { implemented: { atoms: [{ kind: "satisfies", targetAcAlias: "AC1" }] } } } }
  const LOOSE = { id: "T920", title: "Loose", status: "pending", acceptance: ["one"], verification: { gates: {} } }
  const LOOSE2 = { id: "T921", title: "Loose too", status: "done", acceptance: [], verification: { gates: { implemented: true, testsPassed: true, qaPassed: true } } }
  // The argv main's readRollup (before T292) spawned for this contract, in order: the
  // default reader must spawn exactly these, so the CLI and plugin cost no more.
  const MAIN_ARGV = ["saga members T900", "saga rollup T900", "show T900", "show T910", "list --parent T910 --full --limit 0", "show T920 T921 --full"]
  const MEMBERS = [{ epicId: "T910" }]
  const COUNTS = { total: 1, done: 0, active: 1, blocked: 0, pending: 0, completionPct: 0 }
  const ok = (data: unknown) => JSON.stringify({ success: true, data })
  const ENVELOPES: Record<string, string> = {
    "saga members T900": ok({ sagaId: "T900", members: MEMBERS, total: 1 }),
    "saga rollup T900": ok({ sagaId: "T900", ...COUNTS }),
    "show T900": ok({ task: SAGA }),
    "show T910": ok({ task: EPIC }),
    "list --parent T910 --full --limit 0": ok({ tasks: [CHILD], total: 1 }),
    "show T920 T921 --full": ok({ tasks: [LOOSE, LOOSE2], count: 2 }),
  }

  const base = join(scratch, "port")
  mkdirSync(base, { recursive: true })
  const map = join(base, "envelopes.json")
  const spawns = join(base, "spawns.log")
  const bin = join(base, "cleo")
  writeFileSync(map, JSON.stringify(ENVELOPES))
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require("node:fs")
const key = process.argv.slice(2).join(" ")
fs.appendFileSync(${JSON.stringify(spawns)}, key + "\\n")
const out = JSON.parse(fs.readFileSync(${JSON.stringify(map)}, "utf8"))[key]
if (out === undefined) process.exit(1)
process.stdout.write(out)
`,
  )
  chmodSync(bin, 0o755)
  const portEnv = { ...env, OCGOAL_CLEO_BIN: bin }
  const spawned = () => (existsSync(spawns) ? readFileSync(spawns, "utf8").split("\n").filter(Boolean) : [])

  const rollupRoot = join(base, "project")
  const store = new Store(rollupRoot)
  const text = `${CONTRACT("demo")}cleo:\n  saga: T900\n  epics: [T910]\n  tasks: [T911, T920, T921]\n`
  mkdirSync(store.dir("demo"), { recursive: true })
  writeFileSync(store.contractPath("demo"), text)
  const parsed = parseContract(text, { slug: "demo" })
  store.writeRun(initialRun(parsed.contract!, { sessionID: "ses_x", runId: "r1", lock: parsed.lock, now: 1000 }))

  test("the typed reader answers every read with zero spawns, and equals the default path", async () => {
    const calls: string[] = []
    const records: Record<string, CleoTaskRecord> = { T900: SAGA, T910: EPIC, T920: LOOSE, T921: LOOSE2 }
    const cleo: CleoReader = {
      task: (id) => {
        calls.push(`task ${id}`)
        return records[id]
      },
      tasks: async (ids) => {
        calls.push(`tasks ${ids.join(" ")}`)
        return ids.map((id) => records[id]!)
      },
      children: async (epicId) => {
        calls.push(`children ${epicId}`)
        return [CHILD]
      },
      sagaMembers: async (sagaId) => {
        calls.push(`sagaMembers ${sagaId}`)
        return MEMBERS
      },
      rollup: (sagaId) => {
        calls.push(`rollup ${sagaId}`)
        return COUNTS
      },
    }
    const viaReader = await readStatus(rollupRoot, { env: portEnv, cleo })
    expect(calls).toEqual(["sagaMembers T900", "rollup T900", "task T900", "task T910", "children T910", "tasks T920 T921"])
    expect(spawned()).toEqual([])
    expect(viaReader.cleo?.unread).toEqual([])
    expect(viaReader.cleo?.totals).toMatchObject({ tasks: 3, proven: 2 })

    // the default path (no reader) still spawns the cleo CLI, once per read, and
    // the same data in envelopes gives the same object
    const viaSpawn = await readStatus(rollupRoot, { env: portEnv })
    expect(spawned()).toEqual(MAIN_ARGV)
    expect(viaReader).toEqual(viaSpawn)
  })
})
