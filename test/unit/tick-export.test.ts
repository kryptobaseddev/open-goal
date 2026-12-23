import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pkg from "../../package.json"
import { parseContract } from "../../src/contract/parse"
import { initialRun, type RunState } from "../../src/engine/state"
import type * as Api from "../../src/cli/tick-api"
import type * as Src from "../../src/cli/tick"

// T307: @cleocode/goal/tick (dist/tick.js) is the Stop tick CLEO's dispatcher
// calls in-process instead of spawning `ocg tick`. The bin runs the same
// function, so for the same Stop JSON, environment and repository the export
// resolves exactly the bytes the spawned bin prints, and logs its stderr lines.

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
export const pins: [Equal<Api.TickOptions, Src.TickOptions>, Equal<typeof Api.tick, typeof Src.tick>, Equal<Api.CleoReader, Src.CleoReader>] = [true, true, true]

const ROOT = join(import.meta.dir, "..", "..")
const { tick } = (await import(join(ROOT, "dist", "tick.js"))) as typeof import("../../src/cli/tick")
const scratch = mkdtempSync(join(tmpdir(), "ocgoal-tick-export-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const SLUG = "demo"
const GOAL = `schema: goal/v1\nid: ${SLUG}\ntitle: demo goal\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: f}\nbudget: {turns: 50}\n`
const contract = parseContract(GOAL, { slug: SLUG })

type Fixture = "no goal" | "live goal continues" | "claim verifies: final stop" | "awaiting the owner: hold" | "tick fails: hold"
/** The same project at the same path every time it is made, so the bin and the export start from identical bytes. */
function make(name: Fixture): string {
  const root = join(scratch, name.replace(/\W+/g, "-"))
  rmSync(root, { recursive: true, force: true })
  mkdirSync(root, { recursive: true })
  if (name === "no goal") return root
  const dir = join(root, ".opencode", "goals", SLUG)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "goal.yaml"), GOAL)
  const run: Partial<RunState> =
    name === "awaiting the owner: hold"
      ? { status: "needs_review", turn: 5 }
      : name === "claim verifies: final stop"
        ? { status: "running", turn: 3, claim: { at: 1, turn: 3, summary: "done", evidence: { C1: "f exists" } } }
        : { status: "running", turn: 4 }
  const base = initialRun(contract.contract!, { sessionID: "ses_x", runId: "r1", lock: contract.lock, now: 1 })
  writeFileSync(join(dir, "run.json"), JSON.stringify({ ...base, ...run }))
  if (name === "claim verifies: final stop") writeFileSync(join(root, "f"), "here\n")
  // A ledger that cannot be appended to makes the engine throw: the bin's "holding the session" path.
  if (name === "tick fails: hold") mkdirSync(join(dir, "ledger.jsonl"))
  return root
}

const { CLEO_GOAL_TICK_DEADLINE_MS: _a, CLEO_GOAL_TICK_TIMEOUT_MS: _b, ...host } = process.env
const env = { ...host, CLEO_HOOK_PROVIDER: "claude-code" }
const STOP = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_other" })

function bin(root: string, stdin: string) {
  const r = spawnSync("node", [join(ROOT, "dist", "cli.js"), "tick"], { cwd: root, env, input: stdin, encoding: "utf8" })
  return { stdout: r.stdout, stderr: r.stderr, exit: r.status }
}

const FIXTURES: Fixture[] = ["no goal", "live goal continues", "claim verifies: final stop", "awaiting the owner: hold", "tick fails: hold"]

describe("tick() resolves exactly what the spawned ocg tick bin prints", () => {
  for (const name of FIXTURES)
    test(name, async () => {
      const printed = bin(make(name), STOP)
      expect(printed.exit).toBe(0)
      const root = make(name)
      const lines: string[] = []
      const out = await tick(STOP, { projectRoot: root, env, log: (line) => lines.push(line) })
      expect(out).toBe(printed.stdout)
      expect(lines.map((line) => `${line}\n`).join("")).toBe(printed.stderr)
      if (name === "no goal" || name === "claim verifies: final stop") expect(out).toBe("")
      if (name === "live goal continues") expect(JSON.parse(out).decision).toBe("block")
      if (name === "awaiting the owner: hold" || name === "tick fails: hold") expect(out).toBe('{"final":false}\n')
      if (name === "tick fails: hold") expect(printed.stderr).toMatch(/^ocg tick: failed \(.+\); holding the session$/m)
      if (name === "claim verifies: final stop") expect(JSON.parse(readFileSync(join(root, ".opencode", "goals", SLUG, "run.json"), "utf8")).status).toBe("complete")
    })

  test("an empty stdin is the same no-payload tick", async () => {
    const printed = bin(make("live goal continues"), "")
    expect(await tick("", { projectRoot: make("live goal continues"), env })).toBe(printed.stdout)
  })
})

test("the export never exits, writes no stream, reads no stdin, and leaves cwd and env unchanged", async () => {
  const cwd = process.cwd()
  const before = JSON.stringify(process.env)
  const calls: string[] = []
  const saved = { exit: process.exit, out: process.stdout.write, err: process.stderr.write, chdir: process.chdir, console: { ...console } }
  const stdin = Object.getOwnPropertyDescriptor(process, "stdin")!
  process.exit = ((code?: number) => {
    calls.push(`exit ${code}`)
    throw new Error("process.exit called")
  }) as typeof process.exit
  process.stdout.write = ((chunk: unknown) => calls.push(`stdout ${String(chunk)}`) > 0) as typeof process.stdout.write
  process.stderr.write = ((chunk: unknown) => calls.push(`stderr ${String(chunk)}`) > 0) as typeof process.stderr.write
  process.chdir = ((dir: string) => void calls.push(`chdir ${dir}`)) as typeof process.chdir
  for (const level of ["log", "info", "warn", "error", "debug"] as const) console[level] = (...args: unknown[]) => void calls.push(`console.${level} ${args.join(" ")}`)
  Object.defineProperty(process, "stdin", { configurable: true, get: () => (calls.push("stdin"), stdin.get ? stdin.get.call(process) : stdin.value) })
  try {
    for (const name of FIXTURES) await tick(STOP, { projectRoot: make(name), env: { ...env, SHELL: "/bin/sh" } })
  } finally {
    Object.defineProperty(process, "stdin", stdin)
    Object.assign(console, saved.console)
    process.exit = saved.exit
    process.stdout.write = saved.out
    process.stderr.write = saved.err
    process.chdir = saved.chdir
  }
  expect(calls).toEqual([])
  expect(process.cwd()).toBe(cwd)
  expect(JSON.stringify(process.env)).toBe(before)
})

test("package.json exports ./tick at the built file, beside every existing entry; dist/tick.d.ts is the hand-kept declaration", () => {
  expect(pkg.exports).toMatchObject({ "./status": { types: "./dist/status.d.ts", default: "./dist/status.js" }, "./tick": { types: "./dist/tick.d.ts", default: "./dist/tick.js" } })
  const dts = readFileSync(join(ROOT, "dist", "tick.d.ts"), "utf8")
  expect(dts).toBe(readFileSync(join(ROOT, "src", "cli", "tick-api.d.ts"), "utf8"))
  // Its one import is the sibling status declaration, which ships beside it.
  expect([...dts.matchAll(/\bfrom\s*["']([^"']+)["']/g)].map((m) => m[1])).toEqual(["./status.js", "./status.js"])
})
