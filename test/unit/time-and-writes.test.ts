import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { account, budgetUse, initialRun, type RunState } from "../../src/engine/state"

// T447: time a goal rests or waits spends none of its turns, a start ahead of the clock does not stop the count, and a refused write says so.

const CLI = join(import.meta.dir, "../../dist/cli.js")
const root = mkdtempSync(join(tmpdir(), "ocg-t447-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const GOAL = (id: string) => `schema: goal/v1\nid: ${id}\ntitle: ${id}\nintent: {verbatim: ${id}}\noutcome: ${id}\nnon_goals: [z]\ncriteria:\n  - {id: C1, statement: s, check: {kind: file, path: f}}\nbudget: {turns: 12}\n`

function project(name: string, slugs = ["g"]) {
  const work = join(root, name)
  for (const slug of slugs) {
    mkdirSync(join(work, ".cleo", "goals", slug), { recursive: true })
    writeFileSync(join(work, ".cleo", "goals", slug, "goal.yaml"), GOAL(slug))
  }
  const env = { PATH: process.env.PATH ?? "", HOME: root, CODEX_HOME: join(root, "codex"), OCGOAL_CLEO_BIN: "/usr/bin/false", CLEO_HOOK_PROVIDER: "codex", OCGOAL_LINEAGE: join(root, "lineage.json"), OCGOAL_REGISTRY: join(root, "registry.json") }
  for (const args of [["init", "-q"], ["-c", "user.name=t", "-c", "user.email=t@t.invalid", "commit", "-q", "--allow-empty", "-m", "seed"]]) spawnSync("git", args, { cwd: work, env })
  const bin = (args: string[], session = "s", input = "", preload?: string) => {
    const r = spawnSync("node", [...(preload ? ["--require", preload] : []), CLI, ...args], { cwd: work, env: { ...env, CODEX_THREAD_ID: session }, input, encoding: "utf8", timeout: 60_000 })
    return { code: r.status, err: r.stderr, json: r.stdout.trim() ? JSON.parse(r.stdout) : undefined }
  }
  const run = (slug = slugs[0]!) => JSON.parse(readFileSync(join(work, ".cleo", "goals", slug, "run.json"), "utf8")) as RunState
  const stop = (session = "s") => bin(["tick"], session, JSON.stringify({ hook_event_name: "Stop", session_id: session, cwd: work }))
  return { work, bin, run, stop }
}

/** A preload that, once the CLI has read run.json, writes a newer generation of it, so the CLI's own write is refused as stale. */
function racer(): string {
  const file = join(root, "racer.cjs")
  writeFileSync(file, `const fs = require("node:fs")
const read = fs.readFileSync
let done = false
fs.readFileSync = function (path, ...rest) {
  const out = read.call(this, path, ...rest)
  if (!done && String(path).endsWith("/run.json")) {
    done = true
    const run = JSON.parse(String(out))
    run.revision = (run.revision ?? 0) + 5
    fs.writeFileSync(String(path), JSON.stringify(run))
  }
  return out
}
`)
  return file
}

test("a start ahead of the clock is now: the count goes on at once", () => {
  const contract = parseContract(GOAL("g")).contract!
  const state = initialRun(contract, { sessionID: "s", runId: "r", lock: "l", now: 1000 })
  state.status = "running"
  state.activeMs = 0
  state.activeSince = 10_000
  account(state, 5000)
  expect([state.activeSince, state.activeMs]).toEqual([5000, 0])
  account(state, 6000)
  expect([state.activeSince, state.activeMs]).toEqual([6000, 1000])
})

test("Stops that find the goal resting spend none of its turns, the Stop that starts the rest does, and status says so", () => {
  const p = project("rest")
  expect(p.bin(["start", "g", "--session", "s", "--json"]).json).toMatchObject({ ok: true })
  // a blocker nobody removes: the goal rests after a few tries
  let turns = 0
  for (; turns < 20; turns++) {
    p.bin(["block", "--key", "no-token", "--reason", "the token is missing"])
    if (p.stop().json?.decision !== "block") break
  }
  const rested = p.run()
  expect([rested.status, rested.reason]).toEqual(["waiting", expect.any(String)])
  expect(rested.restTurns ?? 0).toBe(0)
  for (let i = 0; i < 15; i++) expect(p.stop().json).toEqual({ final: false })
  const later = p.run()
  expect([later.status, later.restTurns, later.turn - rested.turn]).toEqual(["waiting", 15, 15])
  // past its 12 turns by count, but not by work: no budget stop
  expect(later.turn).toBeGreaterThan(12)
  expect(budgetUse(later, parseContract(GOAL("g")).contract!).parts.find((part) => part.name === "turns")?.used).toBe(later.turn - 15)
  expect(p.bin(["status", "--json", "g"]).json).toMatchObject({ turn: later.turn, restTurns: 15 })
  // a Stop after progress was recorded for this goal did work on it: no rest turn
  expect(p.bin(["progress", "--summary", "worked around it in the docs"]).code).toBe(0)
  expect(p.stop().json).toEqual({ final: false })
  expect([p.run().restTurns, p.run().turn]).toEqual([15, later.turn + 1])
  expect(p.stop().json).toEqual({ final: false })
  expect(p.run().restTurns).toBe(16)
}, 120_000)

test("a Stop of a session that holds another goal leaves a waiting goal alone", () => {
  const p = project("two", ["g", "h"])
  expect(p.bin(["start", "g", "--session", "s", "--json"]).json).toMatchObject({ ok: true })
  expect(p.bin(["start", "h", "--session", "t", "--json"], "t").json).toMatchObject({ ok: true })
  const before = p.run("g")
  for (let i = 0; i < 3; i++) p.stop("t")
  expect(p.run("g")).toEqual(before)
  expect(p.run("h").turn).toBeGreaterThan(0)
}, 120_000)

test("claim, block, unblock and progress answer ok false with the reason when their write was refused", () => {
  const p = project("refused")
  expect(p.bin(["start", "g", "--session", "s", "--json"]).json).toMatchObject({ ok: true })
  const cases: Array<[string, string[]]> = [
    ["progress", ["progress", "--summary", "did a part"]],
    ["block", ["block", "--key", "k", "--reason", "r"]],
    ["unblock", ["unblock"]],
    ["claim", ["claim", "--summary", "done", "--evidence", "C1=f"]],
  ]
  for (const [name, args] of cases) {
    if (name === "unblock") expect(p.bin(["block", "--key", "k", "--reason", "r"]).code).toBe(0)
    const before = p.run()
    const r = p.bin(args, "s", "", racer())
    expect([r.code, r.json?.ok], `${name}: ${r.err}`).toEqual([1, false])
    expect(JSON.stringify(r.json), name).toMatch(/refused|not recorded/)
    expect(p.run().revision, name).toBe((before.revision ?? 0) + 5)
  }
}, 120_000)
