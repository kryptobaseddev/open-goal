import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runTick } from "../../src/cli/tick"
import { parseContract } from "../../src/contract/parse"
import { initialRun } from "../../src/engine/state"
import { Store } from "../../src/engine/store"
import { measuredFingerprint, type TreeCache } from "../../src/util/git"

// T346: uncommitted work in any linked worktree is progress at the Stop tick, wherever the worktree is: outside the project (a CLEO
// lead's workers in ~/Worktrees.noindex/<repo>/T###), a project root that is itself such a worktree, a worktree of a bare repository, a
// workspace symlinked to an external worktree. The tick reads the run's workspace first and whatever its budget; a worktree its budget
// leaves unread is answered from its last read, and such a turn counts neither as progress nor as a stall.

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "ocgoal-tick-wt-")))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))
const { OCGOAL_CLEO_BIN: _a, CLEO_GOAL_TICK_DEADLINE_MS: _b, CLEO_GOAL_TICK_TIMEOUT_MS: _c, GIT_DIR: _d, GIT_WORK_TREE: _e, ...host } = process.env
const env = { ...host, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", CLEO_HOOK_PROVIDER: "claude-code" }
const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" })
  if (r.exitCode) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`)
}

let n = 0
/** A repository with one commit, and `bare`: a bare clone of it instead. */
function repository(bare = false): string {
  const root = join(scratch, `repo${++n}`)
  mkdirSync(root)
  writeFileSync(join(root, "a.txt"), "a\n")
  git(root, "init", "-q", "-b", "main")
  git(root, "add", ".")
  git(root, "commit", "-qm", "seed")
  if (!bare) return root
  git(scratch, "clone", "-q", "--bare", root, `${root}.git`)
  return `${root}.git`
}

/** A live goal in `project`, bound to `workspace` when given. */
function goal(project: string, workspace?: string): Store {
  const text = `schema: goal/v1\nid: demo\ntitle: Demo\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\n${workspace ? `workspace: ${workspace}\n` : ""}criteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: f}\nbudget: {turns: 100}\n`
  const store = new Store(project)
  mkdirSync(store.dir("demo"), { recursive: true })
  writeFileSync(store.contractPath("demo"), text)
  const parsed = parseContract(text, { slug: "demo" })
  if (!parsed.contract) throw new Error(JSON.stringify(parsed))
  const run = initialRun(parsed.contract, { sessionID: "ses_x", runId: "r1", lock: parsed.lock, now: Date.now() })
  store.writeRun(run)
  return store
}

/** One Stop tick; `tight`: a deadline that leaves no time for any worktree but the workspace. Answers the run after it. */
async function tick(project: string, store: Store, tight = false, extra: Record<string, string> = {}) {
  const deadline = { ...(tight ? { CLEO_GOAL_TICK_DEADLINE_MS: String(Date.now() + 1) } : {}), ...extra }
  const logs: string[] = []
  await runTick("{}", { projectRoot: project, env: { ...env, ...deadline }, log: (line) => logs.push(line) })
  const run = store.readRun("demo")!
  return { status: run.status, noProgress: run.counters.noProgress, fingerprint: run.fingerprint, logs }
}

const tickOnce = tick

/** Four Stops, each after an uncommitted edit in `tree`: every one is progress, and the run is never paused as stalled. */
async function editsAreProgress(project: string, store: Store, tree: string, tight = false, tick = tickOnce) {
  await tick(project, store)
  for (let i = 0; i < 4; i++) {
    writeFileSync(join(tree, "a.txt"), `edit ${i}\n`)
    const after = await tick(project, store, tight)
    expect(after.status).toBe("running")
    expect(after.noProgress).toBe(0)
  }
}

test("the lead layout: workers edit only in worktrees outside the project, and no workspace is bound", async () => {
  const project = repository()
  const workers = [1, 2, 3].map((i) => join(scratch, "Worktrees.noindex", `r${n}`, `T${i}`))
  for (const [i, tree] of workers.entries()) git(project, "worktree", "add", "-q", "-b", `t${i}`, tree)
  const store = goal(project)
  await editsAreProgress(project, store, workers[1]!)
  // Nothing edited: a stall turn, as on main.
  expect((await tick(project, store)).noProgress).toBe(1)
})

test("a project root that is itself an external worktree, with its workspace .worktrees/x inside it", async () => {
  const main = repository()
  const project = join(scratch, "Worktrees.noindex", `r${n}`, "T9")
  git(main, "worktree", "add", "-q", "-b", "t9", project)
  git(project, "worktree", "add", "-q", "-b", "x", join(project, ".worktrees", "x"))
  const store = goal(project, ".worktrees/x")
  await editsAreProgress(project, store, join(project, ".worktrees", "x"))
})

test("a project root that is a worktree of a bare repository", async () => {
  const bare = repository(true)
  const project = join(scratch, `bare${n}-main`)
  git(bare, "worktree", "add", "-q", project, "main")
  git(project, "worktree", "add", "-q", "-b", "x", join(project, ".worktrees", "x"))
  const store = goal(project, ".worktrees/x")
  await editsAreProgress(project, store, join(project, ".worktrees", "x"))
})

test("a workspace that is an in-project symlink to an external worktree", async () => {
  const project = repository()
  const external = join(scratch, "Worktrees.noindex", `r${n}`, "x")
  git(project, "worktree", "add", "-q", "-b", "x", external)
  mkdirSync(join(project, ".worktrees"))
  symlinkSync(external, join(project, ".worktrees", "x"))
  const store = goal(project, ".worktrees/x")
  await editsAreProgress(project, store, external)
})

test("a spent budget still reads the workspace; unread turns count as a stall only after a full rotation", async () => {
  const project = repository()
  // More in-project worktrees than the 8 a spent budget still reads each tick.
  const others = Array.from({ length: 20 }, (_, i) => join(project, ".worktrees", `w${i}`))
  for (const [i, tree] of others.entries()) git(project, "worktree", "add", "-q", "-b", `w${i}`, tree)
  git(project, "worktree", "add", "-q", "-b", "x", join(project, ".worktrees", "x"))
  const store = goal(project, ".worktrees/x")
  // No stat probe (a GIT_* variable it cannot account for), as in a repository over its path bound: a probe hit stats every worktree,
  // which is a full reading.
  const noProbe = { GIT_CONFIG_NOSYSTEM: "1" }
  const tick = (p: string, s: Store, tight = false) => tickOnce(p, s, tight, noProbe)
  // The workspace's edits are progress though most other worktrees are answered from their last read.
  await editsAreProgress(project, store, join(project, ".worktrees", "x"), true, tick)
  // No edit, most others last read before that progress: neither progress nor a stall, and the kept fingerprint does not move.
  const progressed = store.readRun("demo")!.fingerprint
  const unread = await tick(project, store, true)
  expect(unread.noProgress).toBe(0)
  expect(unread.fingerprint).toBe(progressed!)
  expect(unread.logs.join("\n")).toContain("not read before the fingerprint budget ran out")
  // An edit in a worktree read late is progress once it is read, never a stall before.
  writeFileSync(join(others[3]!, "a.txt"), "edited\n")
  expect((await tick(project, store, true)).noProgress).toBe(0)
  const read = await tick(project, store)
  expect(read.noProgress).toBe(0)
  expect(read.fingerprint).not.toBe(progressed!)
  // Unread turns after that progress are neither; a full read with no edit is a stall turn, not progress.
  expect((await tick(project, store, true)).noProgress).toBe(0)
  expect((await tick(project, store)).noProgress).toBe(1)
  // Every worktree was read since the last progress: a partial turn with no change is a stall turn too.
  const confirmed = await tick(project, store, true)
  expect(confirmed.logs.join("\n")).toContain("not read before the fingerprint budget ran out")
  expect(confirmed.noProgress).toBe(2)
})

test("with many worktrees and slow git, no edit reaches a stall pause within a bounded number of Stops", async () => {
  const project = repository()
  const trees = Array.from({ length: 24 }, (_, i) => join(scratch, "Worktrees.noindex", `r${n}`, `T${i}`))
  for (const [i, tree] of trees.entries()) git(project, "worktree", "add", "-q", "-b", `t${i}`, tree)
  const store = goal(project)
  const run = store.readRun("demo")!
  run.fingerprint = await measuredFingerprint(project, env)
  store.writeRun(run)
  // Each git call sleeps 0.3 s and a tick's budget (a quarter of a 2 s deadline) is spent before the listing returns: the 8 worktrees
  // read whatever the budget each tick make a rotation of 3 ticks. Two ticks leave some never read, then three stall turns pause it.
  const bin = join(scratch, `slow${n}`)
  mkdirSync(bin)
  writeFileSync(join(bin, "git"), `#!/bin/sh\nsleep 0.3\nexec '${Bun.which("git")}' "$@"\n`, { mode: 0o755 })
  const slow = { ...env, PATH: `${bin}:${process.env.PATH}` }
  const states: string[] = []
  let partials = 0
  for (let stop = 0; stop < 8 && !states.some((state) => state.startsWith("paused")); stop++) {
    const logs: string[] = []
    await runTick("{}", { projectRoot: project, env: { ...slow, CLEO_GOAL_TICK_DEADLINE_MS: String(Date.now() + 2000) }, log: (line) => logs.push(line) })
    if (logs.some((line) => line.includes("not read before the fingerprint budget ran out"))) partials++
    const now = store.readRun("demo")!
    states.push(`${now.status}:${now.counters.noProgress}`)
  }
  expect(partials).toBeGreaterThan(0)
  // Two ticks leave worktrees never read (unknown), then three stall turns: paused at the fifth Stop.
  expect(states.join(" ")).toEndWith("paused:3")
  expect(states.length).toBeLessThanOrEqual(6)
}, 120000)

test("a worktree never read leaves the fingerprint unknown; the cache answers one read before", async () => {
  const project = repository()
  // One more than the 8 a spent deadline still reads.
  for (let i = 0; i < 9; i++) git(project, "worktree", "add", "-q", "-b", `o${i}`, join(scratch, `never${n}-${i}`))
  const partial: Array<{ cached: string[]; unread: string[] }> = []
  const cache: TreeCache = {}
  expect(await measuredFingerprint(project, env, { deadlineAt: 0, cache, onPartial: (p) => void partial.push(p) })).toBeUndefined()
  expect(partial[0]!.unread).toHaveLength(1)
  const full = await measuredFingerprint(project, env, { cache })
  expect(Object.keys(cache)).toHaveLength(9)
  expect(await measuredFingerprint(project, env, { deadlineAt: 0, cache, onPartial: (p) => void partial.push(p) })).toBe(full!)
  expect(partial[1]).toEqual({ cached: [expect.any(String)], unread: [] })
})
