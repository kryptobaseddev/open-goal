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
// workspace symlinked to an external worktree. The tick reads the run's workspace first and whatever its budget, then the others least
// recently read first; a tree read that moved is progress, a worktree the budget leaves unread is answered from its last read, and a turn
// with no move is a stall turn only once every tree was read since the last progress or stall turn.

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

/** `count` worktrees under `.worktrees/` and the workspace `.worktrees/x`, with no stat probe (a GIT_* variable it cannot account for, as
 *  in a repository over its path bound: a probe hit stats every worktree, which is a full reading). */
function inProject(count: number) {
  const project = repository()
  const others = Array.from({ length: count }, (_, i) => join(project, ".worktrees", `w${i}`))
  for (const [i, tree] of others.entries()) {
    git(project, "worktree", "add", "-q", "-b", `w${i}`, tree)
    // T379: an untracked file keeps each tree on the per-tree git path, so the tight deadline still splits the rotation.
    writeFileSync(join(tree, "dirty.txt"), "x\n")
  }
  const workspace = join(project, ".worktrees", "x")
  git(project, "worktree", "add", "-q", "-b", "x", workspace)
  const store = goal(project, ".worktrees/x")
  const noProbe = { GIT_CONFIG_NOSYSTEM: "1" }
  return { project, others, workspace, store, noProbe, tight: () => tick(project, store, true, noProbe) }
}

/** The tree the last tick read last: the one the next rotation reads last. */
const lastRead = (store: Store) => {
  const { trees } = store.readTreeCache("demo", "r1")
  // T383: match the worktree directory name, not a substring of the temp path (macOS tmpdir contains "/T/").
  return Object.entries(trees).sort((a, b) => b[1].at - a[1].at).map(([path]) => path).find((path) => /^(?:w|T)\d+$/.test(path.split("/").pop() ?? ""))!
}

test("an edit in the bound workspace is progress while other worktrees are still never read", async () => {
  const { workspace, store, tight } = inProject(20)
  expect((await tight()).logs.join("\n")).toMatch(/[1-9]\d* never read/)
  const run = store.readRun("demo")!
  run.counters.noProgress = 2
  store.writeRun(run)
  writeFileSync(join(workspace, "a.txt"), "edited\n")
  const edited = await tight()
  // 8 of the 20 others are read per tick: 4 are still never read, and the fingerprint is unknown, yet the workspace moved.
  expect(edited.logs.join("\n")).toMatch(/[1-9]\d* never read\).*\(progress\)/)
  expect(edited.noProgress).toBe(0)
  expect(edited.status).toBe("running")
})

test("more in-project worktrees than one budget and no full tick: an edit anywhere is progress, and no edit stalls a rotation per turn", async () => {
  const { project, others, store, noProbe, tight } = inProject(20)
  const run = store.readRun("demo")!
  run.fingerprint = await measuredFingerprint(project, { ...env, ...noProbe })
  store.writeRun(run)
  // 8 of the 20 others are read per tick, in-project or not: two ticks leave some never read, the third confirms no change.
  expect([(await tight()).noProgress, (await tight()).noProgress, (await tight()).noProgress]).toEqual([0, 0, 1])
  // An edit in the tree read last is seen when the rotation reaches it: progress, never a stall before.
  const tree = lastRead(store)
  expect(others).toContain(tree)
  writeFileSync(join(tree, "a.txt"), "edited\n")
  const before: number[] = []
  for (let i = 0; i < 4 && before.at(-1) !== 0; i++) before.push((await tight()).noProgress)
  expect(before.at(-1)).toBe(0)
  expect(before.slice(0, -1).every((count) => count === 1)).toBe(true)
  // No edit: a stall turn per fresh rotation (3 ticks), so paused at the third.
  const after: string[] = []
  for (let i = 0; i < 12 && !after.some((state) => state.startsWith("paused")); i++) {
    const turn = await tight()
    after.push(`${turn.status}:${turn.noProgress}`)
  }
  expect(after).toEqual(["running:0", "running:0", "running:1", "running:1", "running:1", "running:2", "running:2", "running:2", "paused:3"])
}, 120000)

test("40 external worktrees, slow git and a 1.2 s deadline: a worker who edits after a confirmed rotation is never paused", async () => {
  const project = repository()
  const trees = Array.from({ length: 40 }, (_, i) => join(scratch, "Worktrees.noindex", `r${n}`, `T${i}`))
  // T379: an untracked file keeps each tree on the per-tree git path, so slow git still spends the read budget.
  for (const [i, tree] of trees.entries()) {
    git(project, "worktree", "add", "-q", "-b", `t${i}`, tree)
    writeFileSync(join(tree, "dirty.txt"), "x\n")
  }
  const store = goal(project)
  const run = store.readRun("demo")!
  run.fingerprint = await measuredFingerprint(project, env)
  store.writeRun(run)
  const bin = join(scratch, `slow${n}`)
  mkdirSync(bin)
  writeFileSync(join(bin, "git"), `#!/bin/sh\nsleep 0.3\nexec '${Bun.which("git")}' "$@"\n`, { mode: 0o755 })
  const slow = { PATH: `${bin}:${process.env.PATH}` }
  const stop = async () => {
    const turn = await tickOnce(project, store, false, { ...slow, CLEO_GOAL_TICK_DEADLINE_MS: String(Date.now() + 1200) })
    return `${turn.status}:${turn.noProgress}`
  }
  // 8 worktrees a tick: four ticks leave some never read, the fifth confirms no change.
  const states: string[] = []
  for (let i = 0; i < 7 && !states.includes("running:1"); i++) states.push(await stop())
  expect(states.at(-1)).toBe("running:1")
  // The worker edits the tree read last; the next rotation reads it last. No stall turn rests on the rotation before the edit.
  writeFileSync(join(lastRead(store), "a.txt"), "edited\n")
  const after: string[] = []
  for (let i = 0; i < 7 && after.at(-1) !== "running:0"; i++) after.push(await stop())
  expect(after.at(-1)).toBe("running:0")
  expect(after.every((state) => state === "running:1" || state === "running:0")).toBe(true)
}, 240000)

test("a kept read or rotation dated after now counts as never read", () => {
  const store = goal(repository())
  const now = Date.now()
  const day = 86_400_000
  writeFileSync(join(store.dir("demo"), "probe.trees.json"), JSON.stringify({ run: "r1", since: now + day, trees: { "/future": { hash: "h", at: now + day }, "/past": { hash: "h", at: now - day } } }))
  const kept = store.readTreeCache("demo", "r1")
  expect(kept.trees).toEqual({ "/past": { hash: "h", at: now - day } })
  expect(kept.since).toBeLessThanOrEqual(Date.now())
  expect(kept.since).toBeGreaterThanOrEqual(now)
})

test("with many worktrees and slow git, no edit reaches a stall pause within a bounded number of Stops", async () => {
  const project = repository()
  const trees = Array.from({ length: 24 }, (_, i) => join(scratch, "Worktrees.noindex", `r${n}`, `T${i}`))
  // T379: an untracked file keeps each tree on the per-tree git path, so slow git still spends the read budget.
  for (const [i, tree] of trees.entries()) {
    git(project, "worktree", "add", "-q", "-b", `t${i}`, tree)
    writeFileSync(join(tree, "dirty.txt"), "x\n")
  }
  const store = goal(project)
  const run = store.readRun("demo")!
  run.fingerprint = await measuredFingerprint(project, env)
  store.writeRun(run)
  // Each git call sleeps 0.3 s and a tick's budget (a quarter of a 2 s deadline) is spent before the listing returns: the 8 worktrees
  // read whatever the budget each tick make a rotation of 3 ticks. Two ticks leave some never read; then a stall turn per fresh rotation.
  const bin = join(scratch, `slow${n}`)
  mkdirSync(bin)
  writeFileSync(join(bin, "git"), `#!/bin/sh\nsleep 0.3\nexec '${Bun.which("git")}' "$@"\n`, { mode: 0o755 })
  const slow = { ...env, PATH: `${bin}:${process.env.PATH}` }
  const states: string[] = []
  let partials = 0
  for (let stop = 0; stop < 12 && !states.some((state) => state.startsWith("paused")); stop++) {
    const logs: string[] = []
    await runTick("{}", { projectRoot: project, env: { ...slow, CLEO_GOAL_TICK_DEADLINE_MS: String(Date.now() + 2000) }, log: (line) => logs.push(line) })
    if (logs.some((line) => line.includes("not read before the fingerprint budget ran out"))) partials++
    const now = store.readRun("demo")!
    states.push(`${now.status}:${now.counters.noProgress}`)
  }
  expect(partials).toBeGreaterThan(0)
  // Two ticks leave worktrees never read (unknown), then a stall turn every third Stop: paused at the ninth.
  expect(states.join(" ")).toEndWith("paused:3")
  expect(states.length).toBeLessThanOrEqual(10)
}, 180000)

test("a worktree never read leaves the fingerprint unknown; the cache answers one read before", async () => {
  const project = repository()
  // One more than the 8 a spent deadline still reads.
  for (let i = 0; i < 9; i++) git(project, "worktree", "add", "-q", "-b", `o${i}`, join(scratch, `never${n}-${i}`))
  const partial: Array<{ cached: string[]; unread: string[]; moved: string[] }> = []
  const cache: TreeCache = {}
  expect(await measuredFingerprint(project, env, { deadlineAt: 0, cache, onReading: (p) => void partial.push(p) })).toBeUndefined()
  expect(partial[0]!.unread).toHaveLength(1)
  const full = await measuredFingerprint(project, env, { cache })
  // The 9 worktrees and the work tree measured itself.
  expect(Object.keys(cache)).toHaveLength(10)
  expect(await measuredFingerprint(project, env, { deadlineAt: 0, cache, onReading: (p) => void partial.push(p) })).toBe(full!)
  expect(partial[1]).toEqual({ cached: [expect.any(String)], unread: [], moved: [] })
})

/** Stops on a plain repository with its stat probe, 2.2 s apart (the probe's mtime granularity), each after its act: the noProgress after each. */
async function stops(project: string, store: Store, acts: Array<() => void>) {
  const out: number[] = []
  for (const act of acts) {
    act()
    await Bun.sleep(2200)
    out.push((await tick(project, store)).noProgress)
  }
  return out
}

/** A plain repository with a live goal that starts with the fingerprint it has now, as `ocg start` records it. */
async function started(setup?: (project: string) => void) {
  const project = repository()
  setup?.(project)
  const store = goal(project)
  const run = store.readRun("demo")!
  run.fingerprint = await measuredFingerprint(project, env)
  store.writeRun(run)
  return { project, store }
}

const nothing = () => {}

test("an edit counted from the stat probe is not progress again when only git status runs next", async () => {
  const { project, store } = await started()
  const edit = () => writeFileSync(join(project, "a.txt"), "b\n")
  const status = () => git(project, "status", "--short")
  // As on main: the edit is progress once; git status (which rewrites the index) and quiet Stops are stall turns.
  expect(await stops(project, store, [nothing, edit, status, nothing])).toEqual([1, 0, 1, 2])
}, 60000)

test("an edit counted from the stat probe is not progress again when an empty directory is created next", async () => {
  const { project, store } = await started()
  const edit = () => writeFileSync(join(project, "a.txt"), "b\n")
  const empty = () => mkdirSync(join(project, "empty"))
  expect(await stops(project, store, [nothing, edit, empty, nothing])).toEqual([1, 0, 1, 2])
}, 60000)

test("with core.autocrlf, rewriting a file to the same normalized content is never progress", async () => {
  const { project, store } = await started((root) => {
    git(root, "config", "core.autocrlf", "true")
    writeFileSync(join(root, "a.txt"), "a\r\n")
  })
  const touch = () => writeFileSync(join(project, "a.txt"), "a\r\n")
  expect(await stops(project, store, [nothing, touch])).toEqual([1, 2])
}, 60000)

test("the Stop that could pause a run as stalled reads to three quarters of its deadline, so the pause rests on a full reading", async () => {
  const project = repository()
  const trees = Array.from({ length: 32 }, (_, i) => join(scratch, "Worktrees.noindex", `r${n}`, `T${i}`))
  // T379: an untracked file keeps each tree on the per-tree git path, so slow git still spends the read budget.
  for (const [i, tree] of trees.entries()) {
    git(project, "worktree", "add", "-q", "-b", `t${i}`, tree)
    writeFileSync(join(tree, "dirty.txt"), "x\n")
  }
  const bin = join(scratch, `slow${n}`)
  mkdirSync(bin)
  writeFileSync(join(bin, "git"), `#!/bin/sh\nsleep 0.3\nexec '${Bun.which("git")}' "$@"\n`, { mode: 0o755 })
  const slow = { PATH: `${bin}:${process.env.PATH}` }
  const stop = async (noProgress: number) => {
    const store = goal(project)
    const run = store.readRun("demo")!
    run.fingerprint = await measuredFingerprint(project, env)
    run.counters.noProgress = noProgress
    store.writeRun(run)
    rmSync(join(store.dir("demo"), "probe.trees.json"), { force: true })
    return tickOnce(project, store, false, { ...slow, CLEO_GOAL_TICK_DEADLINE_MS: String(Date.now() + 4800) })
  }
  // A quarter of 4.8 s leaves worktrees never read (32 at 8 in parallel, each read taking 0.6 s or more): neither progress nor a stall.
  const early = await stop(0)
  expect(early.logs.join("\n")).toContain("not read before the fingerprint budget ran out")
  expect(early.noProgress).toBe(0)
  // One turn short of the stall pause, three quarters read every worktree: the pause rests on a full reading, as on main.
  const last = await stop(2)
  expect(last.logs.join("\n")).not.toContain("not read before the fingerprint budget ran out")
  expect(`${last.status}:${last.noProgress}`).toBe("paused:3")
}, 120000)
