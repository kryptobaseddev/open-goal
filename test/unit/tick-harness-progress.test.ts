import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runTick } from "../../src/cli/tick"
import { renderTailNote } from "../../src/contract/render"
import { parseContract } from "../../src/contract/parse"
import { adapterFor } from "../../src/engine/harness"
import { initialRun } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

// T356 AC2: a tick-harness agent following the wrap-up text can record where things stand in a way the tick reads as
// progress (a commit or file edit), with no goal_progress tool.

const scratch = mkdtempSync(join(tmpdir(), "ocgoal-t356-progress-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))
const { CLEO_GOAL_TICK_DEADLINE_MS: _a, CLEO_GOAL_TICK_TIMEOUT_MS: _b, GIT_DIR: _c, GIT_WORK_TREE: _d, ...host } = process.env
const env = { ...host, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", CLEO_HOOK_PROVIDER: "claude-code" }
const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" })
  if (r.exitCode) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`)
}

test("a tick harness agent records where things stand by editing/committing, and the tick counts it as progress with no goal_progress tool (T356 AC2)", async () => {
  const root = join(scratch, "repo")
  mkdirSync(root)
  writeFileSync(join(root, "a.txt"), "a\n")
  git(root, "init", "-q", "-b", "main")
  git(root, "add", ".")
  git(root, "commit", "-qm", "seed")
  const text = `schema: goal/v1\nid: demo\ntitle: Demo\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: "proof.txt"}\nplan:\n  - {id: S1, title: do it, proves: [C1]}\n`
  const store = new Store(root)
  mkdirSync(store.dir("demo"), { recursive: true })
  writeFileSync(store.contractPath("demo"), text)
  const parsed = parseContract(text, { slug: "demo" })
  const run = initialRun(parsed.contract!, { sessionID: "ses_x", runId: "r1", lock: parsed.lock, now: Date.now(), harness: { name: "claude", version: null, capabilities: null } })
  run.turn = 1
  expect(store.writeRun(run).written).toBe(true)
  // baseline fingerprint after the first Stop
  await runTick(JSON.stringify({ session_id: "ses_x" }), { projectRoot: root, env, log: () => {} })
  const before = store.readRun("demo")!
  before.counters.noProgress = 2
  before.wrapup = true
  expect(store.writeRun(before).written).toBe(true)

  const wrapup = renderTailNote(store.readRun("demo")!, parsed.contract!, "wrapup", Date.now(), ".opencode/goals", adapterFor("claude").capabilities)
  expect(wrapup).not.toMatch(/\bgoal_(?:progress|claim|block|flag|wait)\b/)
  expect(wrapup).toContain("commit or file edit")
  expect(wrapup).toContain("the tick counts commits and edits as progress")

  // The agent follows the wrap-up text: it records where things stand by committing (no goal_progress tool exists).
  writeFileSync(join(root, "handoff.txt"), "done: part 1\nremaining: part 2\nnext: write proof.txt\n")
  git(root, "add", "handoff.txt")
  git(root, "commit", "-qm", "chore: record where things stand")

  await runTick(JSON.stringify({ session_id: "ses_x" }), { projectRoot: root, env, log: () => {} })
  const after = store.readRun("demo")!
  expect(after.counters.noProgress).toBe(0)
  expect(after.status).toBe("running")
  expect(after.progress?.note ?? "").not.toContain("goal_progress")
  const turn = store.recent("demo", 10).filter((e) => e.type === "turn").at(-1)!
  expect(turn).toMatchObject({ progress: true, changed: true, noProgress: 0 })
}, 120000)
