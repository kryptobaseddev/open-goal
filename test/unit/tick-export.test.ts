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
// Both run on plain Node (the export through test/fixtures/tick-inprocess.mjs),
// as they do under CLEO: Bun would parse YAML with its own parser.

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
export const pins: [Equal<Api.TickOptions, Src.TickOptions>, Equal<typeof Api.tick, typeof Src.tick>, Equal<Api.CleoReader, Src.CleoReader>] = [true, true, true]

const ROOT = join(import.meta.dir, "..", "..")
const scratch = mkdtempSync(join(tmpdir(), "ocgoal-tick-export-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const SLUG = "demo"
const goal = (outcome = "y") => `schema: goal/v1\nid: ${SLUG}\ntitle: demo goal\nintent:\n  verbatim: "x"\noutcome: ${outcome}\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: f}\nbudget: {turns: 50}\n`

type Fixture =
  | "no goal"
  | "live goal continues"
  | "claim verifies: final stop"
  | "awaiting the owner: hold"
  | "tick fails: hold"
  | "invalid goal-store config: hold"
  | "unresolved YAML tag"
  | "git repository"
  | "lock mismatch: core re-check"
/** The same project at the same path every time it is made, so the bin and the export start from identical bytes. */
function make(name: Fixture): string {
  const root = join(scratch, name.replace(/\W+/g, "-"))
  rmSync(root, { recursive: true, force: true })
  mkdirSync(root, { recursive: true })
  if (name === "no goal") return root
  if (name === "invalid goal-store config: hold") {
    mkdirSync(join(root, ".cleo"))
    writeFileSync(join(root, ".cleo", "goal-store.json"), "{ not json")
    return root
  }
  const text = goal(name === "unresolved YAML tag" ? "!nosuchtag y" : "y")
  const contract = parseContract(text, { slug: SLUG })
  const dir = join(root, ".opencode", "goals", SLUG)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "goal.yaml"), text)
  const run: Partial<RunState> =
    name === "awaiting the owner: hold"
      ? { status: "needs_review", turn: 5 }
      : name === "claim verifies: final stop" || name === "lock mismatch: core re-check"
        ? { status: "running", turn: 3, claim: { at: 1, turn: 3, summary: "done", evidence: { C1: "f exists" } } }
        : { status: "running", turn: 4 }
  // A run lock goal.yaml does not hash to: verification re-checks it with @cleocode/core/goal (the devDependency).
  const lock = name === "lock mismatch: core re-check" ? "a".repeat(64) : contract.lock
  const base = initialRun(contract.contract!, { sessionID: "ses_x", runId: "r1", lock, now: 1 })
  writeFileSync(join(dir, "run.json"), JSON.stringify({ ...base, ...run }))
  if (name === "claim verifies: final stop" || name === "lock mismatch: core re-check") writeFileSync(join(root, "f"), "here\n")
  // A ledger that cannot be appended to makes the engine throw: the bin's "holding the session" path.
  if (name === "tick fails: hold") mkdirSync(join(dir, "ledger.jsonl"))
  if (name === "git repository") {
    const git = (...args: string[]) => expect(spawnSync("git", args, { cwd: root, env: gitIdentity }).status).toBe(0)
    git("init", "-q")
    git("add", ".")
    git("commit", "-qm", "seed")
  }
  return root
}

const { CLEO_GOAL_TICK_DEADLINE_MS: _a, CLEO_GOAL_TICK_TIMEOUT_MS: _b, LOG_TOKENS: _c, LOG_STREAM: _d, GIT_DIR: _e, ...host } = process.env
const gitIdentity = { ...host, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }
const env = { ...host, CLEO_HOOK_PROVIDER: "claude-code" }
const STOP = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_other" })

function bin(root: string, stdin: string, tickEnv: Record<string, string | undefined> = env) {
  const r = spawnSync("node", [join(ROOT, "dist", "cli.js"), "tick"], { cwd: root, env: tickEnv, input: stdin, encoding: "utf8" })
  return { stdout: r.stdout, stderr: r.stderr, exit: r.status }
}

let calls = 0
/** The export on plain Node, from another directory, with tickEnv passed in and hostEnv as the process's own. */
function inProcess(root: string, stdin: string, tickEnv: Record<string, string | undefined> = env, hostEnv: Record<string, string | undefined> = host) {
  const args = join(scratch, `call-${calls++}.json`)
  writeFileSync(args, JSON.stringify({ stdin, projectRoot: root, env: tickEnv }))
  const r = spawnSync("node", [join(ROOT, "test", "fixtures", "tick-inprocess.mjs"), args], { cwd: scratch, env: hostEnv, encoding: "utf8" })
  expect(r.status).toBe(0)
  const lines = r.stdout.split("\n").filter(Boolean)
  // The helper prints exactly one line; anything else reached the host's stdout.
  expect(lines).toHaveLength(1)
  return { ...(JSON.parse(lines[0]!) as { stdout: string; log: string[]; calls: string[]; cwd: boolean; env: boolean }), stderr: r.stderr }
}

const FIXTURES: Fixture[] = ["no goal", "live goal continues", "claim verifies: final stop", "awaiting the owner: hold", "tick fails: hold", "invalid goal-store config: hold", "unresolved YAML tag", "git repository", "lock mismatch: core re-check"]
const HOLDING = /^ocg tick: failed \(.+\); holding the session$/m

describe("tick() resolves exactly what the spawned ocg tick bin prints", () => {
  for (const name of FIXTURES)
    test(name, () => {
      const printed = bin(make(name), STOP)
      expect(printed.exit).toBe(0)
      const root = make(name)
      const ran = inProcess(root, STOP)
      expect(ran.stdout).toBe(printed.stdout)
      expect(ran.log.map((line) => `${line}\n`).join("")).toBe(printed.stderr)
      expect(ran.calls).toEqual([])
      if (name === "no goal" || name === "claim verifies: final stop") expect(ran.stdout).toBe("")
      if (name === "live goal continues" || name === "git repository" || name === "unresolved YAML tag") expect(JSON.parse(ran.stdout).decision).toBe("block")
      if (name.endsWith(": hold")) expect(ran.stdout).toBe('{"final":false}\n')
      if (name === "tick fails: hold" || name === "invalid goal-store config: hold") expect(printed.stderr).toMatch(HOLDING)
      if (name === "invalid goal-store config: hold") expect(printed.stderr).toContain("goal-store.json")
      if (name === "unresolved YAML tag") expect(printed.stderr).toContain("ocg tick: goal.yaml warning: Unresolved tag: !nosuchtag")
      // Core answered the re-check: with no core the refusal names the only provider installed instead.
      if (name === "lock mismatch: core re-check") {
        expect(printed.stderr).toContain("goal.yaml changed since the run started")
        expect(printed.stderr).not.toContain("could not be reproduced by the installed contract provider")
      }
      if (name === "claim verifies: final stop") expect(JSON.parse(readFileSync(join(root, ".opencode", "goals", SLUG, "run.json"), "utf8")).status).toBe("complete")
    })

  test("an empty stdin is the same no-payload tick", () => {
    const printed = bin(make("live goal continues"), "")
    expect(inProcess(make("live goal continues"), "").stdout).toBe(printed.stdout)
  })

  test("git runs in the passed environment: a GIT_DIR in env changes the bin and the export alike", () => {
    const tickEnv = { ...env, GIT_DIR: join(scratch, "no-such-git-dir") }
    const plain = bin(make("git repository"), STOP)
    const printed = bin(make("git repository"), STOP, tickEnv)
    // The test can tell: the passed GIT_DIR hides the repository from the bin.
    expect(printed.stderr).not.toBe(plain.stderr)
    const ran = inProcess(make("git repository"), STOP, tickEnv)
    expect(ran.stdout).toBe(printed.stdout)
    expect(ran.log.map((line) => `${line}\n`).join("")).toBe(printed.stderr)
  })
})

test("the export never exits, writes no stream, warns nothing, reads no stdin, and leaves cwd and env unchanged, LOG_TOKENS and LOG_STREAM set included", () => {
  const noisy = { ...host, LOG_TOKENS: "1", LOG_STREAM: "1" }
  for (const name of FIXTURES) {
    const ran = inProcess(make(name), STOP, { ...env, LOG_TOKENS: "1", LOG_STREAM: "1" }, noisy)
    expect(ran.calls).toEqual([])
    expect(ran.cwd).toBe(true)
    expect(ran.env).toBe(true)
    expect(ran.stderr).toBe("")
  }
  // The bin's stdout stays JSON only under the same variables.
  expect(bin(make("unresolved YAML tag"), STOP, { ...env, LOG_TOKENS: "1", LOG_STREAM: "1" }).stdout).toBe(bin(make("unresolved YAML tag"), STOP).stdout)
})

test("package.json exports ./tick at the built file, beside every existing entry; dist/tick.d.ts is the hand-kept declaration", () => {
  expect(pkg.exports).toMatchObject({ "./status": { types: "./dist/status.d.ts", default: "./dist/status.js" }, "./tick": { types: "./dist/tick.d.ts", default: "./dist/tick.js" } })
  const dts = readFileSync(join(ROOT, "dist", "tick.d.ts"), "utf8")
  expect(dts).toBe(readFileSync(join(ROOT, "src", "cli", "tick-api.d.ts"), "utf8"))
  // Its one import is the sibling status declaration, which ships beside it.
  expect([...dts.matchAll(/\bfrom\s*["']([^"']+)["']/g)].map((m) => m[1])).toEqual(["./status.js", "./status.js"])
})
