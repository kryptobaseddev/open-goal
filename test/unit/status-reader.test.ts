import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pkg from "../../package.json"
import { parseContract } from "../../src/contract/parse"
import { initialRun } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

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
