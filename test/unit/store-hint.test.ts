import { afterAll, describe, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OPENCODE_ADAPTER } from "../../src/engine/harness"
import type { Store } from "../../src/engine/store"
import { GoalApp } from "../../src/server/app"
import { fakeHost } from "./fake-host"

// T429: every change of a goal makes CLEO store its copy, in the background, one call at a time, and never at the cost of the command.

const CLI = join(import.meta.dir, "../../dist/cli.js")
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const GOAL = `schema: goal/v1\nid: g\ntitle: g\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: s\n    check: {kind: file, path: "ok.txt"}\nplan:\n  - {id: S1, title: do it, proves: [C1]}\n`

/** A project CLEO knows, and a cleo that writes down each call, then runs `body`. */
function project(body = "", known = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ocg-t429-")))
  dirs.push(root)
  const [work, tmp, calls, cleo] = [join(root, "work"), join(root, "tmp"), join(root, "calls"), join(root, "cleo")]
  mkdirSync(tmp)
  mkdirSync(join(work, ".cleo", "goals", "g"), { recursive: true })
  writeFileSync(join(work, ".cleo", "goals", "g", "goal.yaml"), GOAL)
  if (known) writeFileSync(join(work, ".cleo", "project-id"), "p")
  writeFileSync(calls, "")
  writeFileSync(cleo, `#!/bin/sh\nif [ "$1 $2" != "goal store" ]; then exit 1; fi\necho "begin $PWD $*" >> '${calls}'\n${body}\necho "end" >> '${calls}'\n`)
  chmodSync(cleo, 0o755)
  const env = { PATH: process.env.PATH ?? "", HOME: root, TMPDIR: tmp, CLAUDE_CONFIG_DIR: join(root, "claude"), OCGOAL_CLEO_BIN: cleo, CLEO_HOOK_PROVIDER: "claude-code", CLAUDE_CODE_SESSION_ID: "s" }
  const run = () => JSON.parse(readFileSync(join(work, ".cleo", "goals", "g", "run.json"), "utf8"))
  const bin = (args: string[], input = "") => spawnSync("node", [CLI, ...args], { cwd: work, env, input, encoding: "utf8", timeout: 60_000 })
  const lines = () => readFileSync(calls, "utf8").split("\n").filter(Boolean)
  /** Wait until the calls made so far have ended and no new one follows. */
  const settled = async (atLeast = 1) => {
    for (let i = 0, last = ""; i < 100; i++) {
      const now = lines()
      if (now.length >= 2 * atLeast && now.at(-1) === "end" && now.join() === last) return now.filter((line) => line !== "end")
      last = now.join()
      await Bun.sleep(400)
    }
    throw new Error(`calls did not settle: ${lines().join(" | ")}`)
  }
  return { work, env, cleo, run, bin, lines, settled }
}

describe("cleo goal store is called after a change (T429)", () => {
  test("a start, a note and a Stop each store the newest revision, and a read stores nothing", async () => {
    const f = project()
    expect(f.bin(["start", "g", "--session", "s"]).status).toBe(0)
    let count = 0
    for (const change of [() => 0, () => f.bin(["progress", "--summary", "n"]).status, () => f.bin(["tick"], JSON.stringify({ hook_event_name: "Stop", session_id: "s" })).status]) {
      expect(change()).toBe(0)
      const calls = await f.settled(count + 1)
      count = calls.length
      const { runId, revision } = f.run()
      expect(calls.at(-1)).toBe(`begin ${f.work} goal store g --run ${runId} --revision ${revision} --quiet`)
    }
    f.bin(["status", "--json"])
    f.bin(["export", "--json", "--slug", "g"])
    await Bun.sleep(800)
    expect(await f.settled()).toHaveLength(count)
  }, 60_000)

  test("the OpenCode engine, which does not exit, stores its changes too", async () => {
    const f = project()
    f.bin(["start", "g", "--session", "s"])
    await f.settled()
    const before = process.env.OCGOAL_CLEO_BIN
    process.env.OCGOAL_CLEO_BIN = f.cleo
    try {
      const app = new GoalApp(OPENCODE_ADAPTER, fakeHost({ location: { directory: f.work }, options: {} })) as unknown as { store: Store }
      app.store.ledger("g", { type: "note" })
      app.store.ledger("g", { type: "note" })
      expect(await f.settled(2)).toHaveLength(2)
    } finally {
      if (before === undefined) delete process.env.OCGOAL_CLEO_BIN
      else process.env.OCGOAL_CLEO_BIN = before
    }
  }, 60_000)

  test("a slow or failing cleo delays and fails nothing, and changes meanwhile lead to one more call", async () => {
    const f = project("sleep 5; exit 3")
    f.bin(["start", "g", "--session", "s"])
    // The first background call has begun before the changes come (progress is fast since T467; waiting for the line, not for time).
    for (let i = 0; i < 100 && !f.lines().some((line) => line.startsWith("begin")); i++) await Bun.sleep(50)
    expect(f.lines()).toHaveLength(1)
    const before = Date.now()
    for (let i = 0; i < 6; i++) expect(f.bin(["progress", "--summary", `n${i}`]).status).toBe(0)
    const { revision } = f.run()
    // all six were written while the first call was still running
    expect(f.lines()).toHaveLength(1)
    expect(Date.now() - before).toBeLessThan(5_000)
    await Bun.sleep(12_000)
    const calls = f.lines().filter((line) => line.startsWith("begin"))
    expect(calls).toHaveLength(2)
    expect(calls[1]).toContain(`--revision ${revision} `)
  }, 60_000)

  test("a cleo without the verb is asked once, and again after an update", async () => {
    const f = project(`echo '{"success":false,"error":{"codeName":"E_UNKNOWN_COMMAND"}}'`)
    f.bin(["start", "g", "--session", "s"])
    expect(await f.settled()).toHaveLength(1)
    await Bun.sleep(500)
    f.bin(["progress", "--summary", "n"])
    await Bun.sleep(1_500)
    expect(await f.settled()).toHaveLength(1)
    utimesSync(f.cleo, new Date(), new Date(Date.now() + 60_000))
    f.bin(["progress", "--summary", "m"])
    expect(await f.settled(2)).toHaveLength(2)
  }, 60_000)

  test("nothing is called without cleo or outside a CLEO project, and a killed call does not block the next", async () => {
    const outside = project("", false)
    outside.bin(["start", "g", "--session", "s"])
    await Bun.sleep(1_000)
    expect(outside.lines()).toEqual([])

    const f = project()
    f.env.OCGOAL_CLEO_BIN = join(f.work, "none")
    expect(f.bin(["start", "g", "--session", "s"]).status).toBe(0)
    f.env.OCGOAL_CLEO_BIN = f.cleo
    // the background process of an earlier change is killed while cleo runs
    const slow = project("sleep 30")
    slow.bin(["start", "g", "--session", "s"])
    const hint = spawn("true")
    await new Promise((done) => hint.once("exit", done))
    while (!slow.lines().length) await Bun.sleep(50)
    const pid = spawnSync("sh", ["-c", `cat '${slow.env.TMPDIR}'/cleo-goal-hints-*/*.lock`], { encoding: "utf8" }).stdout.trim()
    process.kill(Number(pid), "SIGKILL")
    await Bun.sleep(200)
    slow.bin(["progress", "--summary", "n"])
    for (let i = 0; i < 50 && slow.lines().length < 2; i++) await Bun.sleep(100)
    expect(slow.lines().filter((line) => line.startsWith("begin"))).toHaveLength(2)
    expect(existsSync(join(slow.work, ".cleo", "goals", "g", "run.json"))).toBe(true)
    spawnSync("pkill", ["-f", slow.cleo])
  }, 60_000)
})
