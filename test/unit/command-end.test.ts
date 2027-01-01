import { afterAll, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// T460: a command ends by running out of work, not through process.exit(), which can hang for ever (nodejs/node#64274).

const CLI = join(import.meta.dir, "../../dist/cli.js")
const root = mkdtempSync(join(tmpdir(), "ocg-t460-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

let made = 0
function project() {
  const work = join(root, `p${made++}`), dir = join(work, ".cleo", "goals", "g")
  mkdirSync(dir, { recursive: true })
  spawnSync("git", ["init", "-q"], { cwd: work })
  writeFileSync(join(dir, "goal.yaml"), "schema: goal/v1\nid: g\ntitle: g\nintent: {verbatim: g}\noutcome: g\nnon_goals: [z]\ncriteria:\n  - {id: C1, statement: s, check: {kind: file, path: f}}\n")
  const env = { PATH: process.env.PATH ?? "", HOME: root, OCGOAL_CLEO_BIN: "/usr/bin/false", CLEO_HOOK_PROVIDER: "codex", CODEX_THREAD_ID: "s", OCGOAL_LINEAGE: join(root, "lineage.json"), OCGOAL_REGISTRY: join(root, "registry.json") }
  return { work, env }
}
const preload = (name: string, text: string) => {
  const file = join(root, name)
  writeFileSync(file, text)
  return file
}

// The pressure of Node's own regression test, laid on the real command as it answers: a thread-pool job is under way and the old
// generation is full, so a background allocation waits for a garbage collection. The command of 0.16.4 hung in every such run.
// Node 22 itself still waits for that thread when a process runs out of work (src/cli/ending.ts), so there is nothing to prove there.
const unrepaired = Number(spawnSync("node", ["-p", "process.versions.node"], { encoding: "utf8" }).stdout.split(".")[0]) < 24
const pressure = () => preload("press.mjs", `import { pbkdf2, pbkdf2Sync } from "node:crypto"
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
const keep = []
for (let i = 0; i < 1e5; i++) keep.push({ i })
const start = performance.now()
pbkdf2Sync("p", "s", 1e5, 64, "sha512")
const rounds = Math.ceil((500 / (performance.now() - start)) * 1e5)
const real = fs.writeSync
fs.writeSync = (fd, ...rest) => {
  const wrote = real(fd, ...rest)
  if (fd === 1) {
    pbkdf2("p", "s", rounds, 64, "sha512", () => {})
    for (let i = 0; i < 200; i++) new Array(1e5).fill(i)
    globalThis.keep = keep
  }
  return wrote
}
syncBuiltinESMExports()
await new Promise((resolve) => setTimeout(resolve, 300))
`)
const PRESSED = ["--stress-concurrent-allocation", "--max-old-space-size=100", "--import"]

test.skipIf(unrepaired)("a command ends after its answer while a worker thread waits for a garbage collection", () => {
  const press = pressure()
  const { work, env } = project()
  for (let i = 0; i < 3; i++) {
    const r = spawnSync("node", [...PRESSED, press, CLI, "export", "--json"], { cwd: work, env, encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL" })
    expect({ signal: r.signal, code: r.status }).toEqual({ signal: null, code: 0 })
    expect(JSON.parse(r.stdout).goals).toHaveLength(1)
  }
}, 90_000)

test.skipIf(unrepaired)("SIGTERM after the answer does not bring that hang back", async () => {
  const press = pressure()
  const { work, env } = project()
  const go = (args: string[]) =>
    new Promise<{ code: number | null; signal: NodeJS.Signals | null; out: string }>((resolve) => {
      const child = spawn("node", [...PRESSED, press, CLI, ...args], { cwd: work, env, stdio: ["ignore", "pipe", "ignore"] })
      const late = setTimeout(() => child.kill("SIGKILL"), 20_000)
      let out = ""
      child.stdout.on("data", (chunk) => {
        out += chunk
        child.kill("SIGTERM")
      })
      child.on("close", (code, signal) => {
        clearTimeout(late)
        resolve({ code, signal, out })
      })
    })
  // Node takes its signal handlers away as it ends, so a late signal may still end the command itself.
  const ended: Array<{ code: number | null; signal: NodeJS.Signals | null }> = [{ code: 0, signal: null }, { code: null, signal: "SIGTERM" }]
  const { out, ...started } = await go(["start", "g", "--session", "s", "--json"])
  expect(ended).toContainEqual(started)
  expect(JSON.parse(out).ok).toBe(true)
  for (let i = 0; i < 2; i++) {
    const { out, ...read } = await go(["status", "--json", "g"])
    expect(ended).toContainEqual(read)
    expect(JSON.parse(out).slug).toBe("g")
  }
}, 90_000)

test("no command needs process.exit() to end, whatever it answers", () => {
  const log = join(root, "exits.txt")
  const watch = preload("watch.mjs", `import { appendFileSync } from "node:fs"
const real = process.exit
process.exit = (code) => { appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ") + "\\n"); return real.call(process, code) }
`)
  writeFileSync(log, "")
  const { work, env } = project()
  const run = (args: string[], input = "", session = "s", cwd = work) => {
    const r = spawnSync("node", ["--import", watch, CLI, ...args], { cwd, env: { ...env, CODEX_THREAD_ID: session }, input, encoding: "utf8", timeout: 30_000 })
    return { code: r.status, out: r.stdout.trim(), err: r.stderr }
  }
  const stop = JSON.stringify({ hook_event_name: "Stop", session_id: "s", cwd: work })
  expect(run(["--version"])).toMatchObject({ code: 0, out: expect.stringContaining("cleo-goal ") })
  expect(run(["nonsense"]).code).toBe(2)
  expect(run(["start", "g", "--json"]).code).toBe(2)
  expect(JSON.parse(run(["start", "g", "--session", "s", "--json"]).out)).toMatchObject({ ok: true, slug: "g" })
  // refused after the answer path was entered: one answer, its own code, and no error text of a catch around it
  const again = run(["start", "g", "--session", "s", "--json"])
  expect([again.code, again.out.split("\n").length, again.err.includes("the command has ended")]).toEqual([1, 1, false])
  expect(run(["status", "--json"]).code).toBe(0)
  expect(run(["status", "--json", "nope"])).toMatchObject({ code: 0, out: expect.stringContaining('"missing"') })
  expect(run(["active", "--session", "s", "--json"]).code).toBe(0)
  expect(run(["export", "--json"]).code).toBe(0)
  expect(run(["export", "--verify", "nope.json"]).code).toBe(1)
  expect(run(["progress", "--summary", "n"])).toMatchObject({ code: 0, out: expect.stringContaining('"ok":true') })
  expect(run(["takeover", "g"])).toMatchObject({ code: 0, err: expect.not.stringContaining("the command has ended") })
  expect(run(["split", "g", "--plan", "-", "--reason", "r"], "{}").code).toBe(1)
  expect(run(["children", "g"]).code).toBe(1)
  expect(run(["tick"], stop)).toMatchObject({ code: 0, out: expect.stringContaining('"decision":"block"') })
  expect(run(["mcp"], '{"jsonrpc":"2.0","id":1,"method":"ping"}\n').code).toBe(0)
  expect(run(["wait", "g", "--descriptor", "{"])).toMatchObject({ code: 1, out: expect.stringContaining("E_WAIT_INVALID") })
  expect(run(["await", "g", "--revive"])).toMatchObject({ code: 0, out: expect.stringContaining('"ok":true') })
  expect(run(["amend", "g"])).toMatchObject({ code: 2, out: expect.stringContaining("E_USAGE") })
  expect(run(["amend", "g", "--reason", "r", "--file", "nope.yaml"]).code).toBe(1)
  expect(run(["approve", "g"]).code).toBe(2)
  expect(run(["approve", "g", "--criterion", "C1", "--run", "r", "--lock", "l", "--decision", "D1"])).toMatchObject({ code: 1, out: expect.stringContaining('"ok":false') })
  expect(run(["drive", "g"]).code).toBe(2)
  expect(run(["drive", "g", "--run", "r", "--turn", "1", "--terminal", "term_1", "--prompt-file", "nope.json"]).code).toBe(1)
  expect(run(["archive", "g"])).toMatchObject({ code: 1, out: expect.stringContaining('"ok":false') })
  expect(run(["claim", "--summary", "s", "--evidence", "C1=x"]).code).toBe(0)
  // a goal is never archived by its own worker
  const second = project().work
  expect(run(["start", "g", "--session", "s2", "--json"], "", "s2", second).code).toBe(0)
  const held = join(second, ".cleo", "goals", "g", "run.json")
  writeFileSync(held, JSON.stringify({ ...JSON.parse(readFileSync(held, "utf8")), status: "paused", reason: "paused by you", activeSince: null }))
  expect(run(["archive", "g", "--abort"], "", "other", second)).toMatchObject({ code: 0, out: expect.stringContaining('"ok":true') })
  expect(readFileSync(log, "utf8")).toBe("")
}, 120_000)

test("something that holds the process open cannot keep it, and SIGTERM leaves the exit code of its answer", async () => {
  const hold = preload("hold.mjs", "setInterval(() => {}, 1000)\n")
  const { work, env } = project()
  const go = (args: string[], signal?: NodeJS.Signals) =>
    new Promise<{ code: number | null; ms: number; out: string }>((resolve) => {
      const child = spawn("node", ["--import", hold, CLI, ...args], { cwd: work, env, stdio: ["ignore", "pipe", "ignore"] })
      let out = "", at = 0
      child.stdout.on("data", (chunk) => {
        out += chunk
        at = Date.now()
        if (signal) child.kill(signal)
      })
      child.on("close", (code) => resolve({ code, ms: Date.now() - at, out }))
    })
  const started = await go(["start", "g", "--session", "s", "--json"], "SIGTERM")
  expect([started.code, started.out.trim().split("\n").length, JSON.parse(started.out).ok]).toEqual([0, 1, true])
  expect(started.ms).toBeLessThan(10_000)
  const refused = await go(["start", "g", "--session", "s", "--json"])
  expect(refused.code).toBe(1)
  expect(refused.ms).toBeLessThan(10_000)
}, 60_000)

test("every catch for errors in the command lets its end through", () => {
  const lines = readFileSync(join(import.meta.dir, "../../cli/ocg.ts"), "utf8").split("\n")
  const from = lines.findIndex((line) => line.startsWith("const usage ="))
  const missing = lines.flatMap((line, i) => (i > from && /\} catch \(error\) \{$/.test(line) && !lines[i + 1]!.includes("passEnd(error)") ? [i + 1] : []))
  expect(missing).toEqual([])
})
