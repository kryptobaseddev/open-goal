import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun, type RunState } from "../../src/engine/state"
import { compileCacheDir, enableBinCompileCache } from "../../src/cli/compile-cache"

// T385: the bin (dist/cli.js) turns on Node's V8 compile cache in a per-user dir before it loads the CLI. A Stop must answer
// the same bytes on stdout and stderr, with the same exit, whether the cache is cold, warm, disabled or unwritable.
const ROOT = join(import.meta.dir, "..", "..")
const scratch = mkdtempSync(join(tmpdir(), "ocgoal-bin-cache-"))
afterAll(() => {
  chmodSync(join(scratch, "ro"), 0o755)
  rmSync(scratch, { recursive: true, force: true })
})
mkdirSync(join(scratch, "ro"))
chmodSync(join(scratch, "ro"), 0o555)

const SLUG = "demo"
const GOAL = `schema: goal/v1\nid: ${SLUG}\ntitle: demo goal\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: f}\nbudget: {turns: 50}\n`
type Fixture = "no goal" | "another session's goal" | "live goal continues" | "awaiting the owner: hold"
/** The same project at the same path every time, so every run starts from identical bytes. */
function make(name: Fixture): string {
  const root = join(scratch, "projects", name.replace(/\W+/g, "-"))
  rmSync(root, { recursive: true, force: true })
  mkdirSync(root, { recursive: true })
  if (name === "no goal") return root
  const contract = parseContract(GOAL, { slug: SLUG })
  const dir = join(root, ".opencode", "goals", SLUG)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "goal.yaml"), GOAL)
  const session = name === "another session's goal" ? "ses_elsewhere" : "ses_x"
  const run: Partial<RunState> = name === "awaiting the owner: hold" ? { status: "needs_review", turn: 5 } : { status: "running", turn: 4 }
  const base = initialRun(contract.contract!, { sessionID: session, runId: "r1", lock: contract.lock, now: 1 })
  writeFileSync(join(dir, "run.json"), JSON.stringify({ ...base, ...run, ...(name === "another session's goal" ? { bound: { harness: "claude", sessionID: session, at: 1 } } : {}) }))
  return root
}

const { CLEO_GOAL_TICK_DEADLINE_MS: _a, CLEO_GOAL_TICK_TIMEOUT_MS: _b, NODE_COMPILE_CACHE: _c, NODE_DISABLE_COMPILE_CACHE: _d, XDG_CACHE_HOME: _e, GIT_DIR: _f, ...host } = process.env
const STOP = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_x" })
const files = (dir: string): string[] => readdirSync(dir, { recursive: true }).map(String).sort()
function tick(name: Fixture, extra: Record<string, string>) {
  const root = make(name)
  const r = spawnSync("node", [join(ROOT, "dist", "cli.js"), "tick"], { cwd: root, env: { ...host, CLEO_HOOK_PROVIDER: "claude-code", HOME: join(scratch, "home"), ...extra }, input: STOP, encoding: "utf8" })
  return { stdout: r.stdout, stderr: r.stderr, exit: r.status, files: files(root) }
}

const FIXTURES: Fixture[] = ["no goal", "another session's goal", "live goal continues", "awaiting the owner: hold"]
describe.skipIf(!Bun.which("node"))("the bin answers the same with the compile cache on, off and unwritable (T385)", () => {
  for (const name of FIXTURES)
    test(name, () => {
      const cache = join(scratch, `cache-${name.replace(/\W+/g, "-")}`)
      const off = tick(name, { NODE_DISABLE_COMPILE_CACHE: "1", XDG_CACHE_HOME: cache })
      expect(existsSync(cache)).toBe(false)
      const cold = tick(name, { XDG_CACHE_HOME: cache })
      // The cache was written in the per-user dir (Node adds a per-version, per-uid folder), never in the project.
      expect(files(cache).length).toBeGreaterThan(0)
      const entries = files(cache).length
      const warm = tick(name, { XDG_CACHE_HOME: cache })
      expect(files(cache).length).toBe(entries)
      const readOnly = tick(name, { XDG_CACHE_HOME: join(scratch, "ro") })
      const missingUnderReadOnly = tick(name, { XDG_CACHE_HOME: join(scratch, "ro", "missing") })
      const relative = tick(name, { XDG_CACHE_HOME: "cache" }) // not absolute: ignored per XDG, falls back to HOME
      for (const run of [cold, warm, readOnly, missingUnderReadOnly, relative]) expect(run).toEqual(off)
      expect(off.exit).toBe(0)
      if (name === "no goal" || name === "another session's goal") expect(off.stdout).toBe("")
      if (name === "live goal continues") expect(JSON.parse(off.stdout).decision).toBe("block")
      if (name === "awaiting the owner: hold") expect(off.stdout).toBe('{"final":false}\n')
      expect(readdirSync(join(scratch, "ro"))).toEqual([])
    })

  test("a HOME inside the project writes no cache there", () => {
    const root = make("no goal")
    const r = spawnSync("node", [join(ROOT, "dist", "cli.js"), "tick"], { cwd: root, env: { ...host, HOME: root }, input: STOP, encoding: "utf8" })
    expect(r.status).toBe(0)
    expect(files(root)).toEqual([])
  })
})

describe("compileCacheDir and enableBinCompileCache (T385)", () => {
  const home = () => "/home/u"
  const tmp = () => "/tmp"
  test("XDG_CACHE_HOME when absolute, else the platform's per-user cache, else the temp dir", () => {
    expect(compileCacheDir({ XDG_CACHE_HOME: "/x/cache" }, "darwin", home, tmp)).toBe("/x/cache/cleo-goal")
    expect(compileCacheDir({ XDG_CACHE_HOME: "rel" }, "linux", home, tmp)).toBe("/home/u/.cache/cleo-goal")
    expect(compileCacheDir({}, "darwin", home, tmp)).toBe("/home/u/Library/Caches/cleo-goal")
    expect(compileCacheDir({}, "linux", home, tmp)).toBe("/home/u/.cache/cleo-goal")
    expect(compileCacheDir({}, "linux", () => "", tmp)).toBe("/tmp/cleo-goal")
    expect(compileCacheDir({}, "linux", () => { throw new Error("no home") }, tmp)).toBe("/tmp/cleo-goal")
  })
  test("skipped without the API, inside the working directory, or when enabling throws", () => {
    const seen: string[] = []
    expect(enableBinCompileCache({ XDG_CACHE_HOME: join(scratch, "c") }, null)).toBe(false)
    expect(enableBinCompileCache({ XDG_CACHE_HOME: join(process.cwd(), "c") }, (d) => seen.push(d))).toBe(false)
    expect(enableBinCompileCache({ XDG_CACHE_HOME: join(scratch, "c") }, () => { throw new Error("EACCES") })).toBe(false)
    expect(seen).toEqual([])
    expect(enableBinCompileCache({ XDG_CACHE_HOME: join(scratch, "c") }, (d) => seen.push(d))).toBe(true)
    expect(seen).toEqual([join(scratch, "c", "cleo-goal")])
  })
})
