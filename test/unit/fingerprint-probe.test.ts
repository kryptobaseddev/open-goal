import { afterAll, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun, setStatus } from "../../src/engine/state"
import { onTurnEnd, type LoopHost, type SessionFacts } from "../../src/engine/turn-application"
import { DEFAULTS } from "../../src/server/app"
import { measuredFingerprint } from "../../src/util/git"

// T339: measuredFingerprint with `probe: true` (the tick's advance check) returns the last fingerprint without spawning git when a
// stat probe of the paths that decide it reads the same; any change, or a probe it cannot read, runs git. Without it (onTurnEnd and
// every other caller) it always measures with git. A git stub on PATH logs every spawn.

const scratch = mkdtempSync(join(tmpdir(), "ocgoal-fp-probe-"))
afterAll(() => {
  chmodSync(scratch, 0o755)
  rmSync(scratch, { recursive: true, force: true })
})
const real = Bun.which("git")!
const bin = join(scratch, "bin")
const log = join(scratch, "git.log")
mkdirSync(bin)
writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${real}' "$@"\n`)
chmodSync(join(bin, "git"), 0o755)
const base = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }
const env = { ...base, PATH: `${bin}:${process.env.PATH}` }
/** The tick's call: a stat probe may stand in for git. */
const probed = (cwd: string) => measuredFingerprint(cwd, env, { probe: true })
/** Every other caller's: always git. */
const truth = (cwd: string) => measuredFingerprint(cwd, base)
const spawns = () => (readFileSync(log, "utf8").match(/\n/g) ?? []).length
const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync([real, ...args], { cwd, env: base, stdout: "pipe", stderr: "pipe" })
  if (r.exitCode) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}
/** Past the probe's racy window, so a fresh measurement keeps its probe. */
const settle = () => Bun.sleep(120)

let n = 0
async function repo() {
  const root = join(scratch, `repo${++n}`)
  git(scratch, "init", "-q", "-b", "main", root)
  mkdirSync(join(root, "sub"))
  writeFileSync(join(root, "a.txt"), "aaaa\n")
  writeFileSync(join(root, "sub", "b.txt"), "bbbb\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "init")
  await settle()
  return root
}

/** Measures until a call is a probe hit (no spawn, the same answer), changes the repository, then expects the next call to run git
 *  (or, for a content-only edit of a tracked file, T341, to derive it in-process with no spawn) and agree with an uncached measurement. */
async function expectSeen(root: string, change: () => void | Promise<void>, moved = true, viaGit = true) {
  // A measurement may refresh the index (a file whose stat moved but not its content), which leaves that probe racy: settle once.
  // So may the uncached one (T341: a derived edit leaves such an entry for it), so the probed one measures again after it.
  await probed(root)
  await settle()
  expect(await probed(root)).toBe((await truth(root))!)
  await settle()
  const before = await probed(root)
  expect(before).toMatch(/^[0-9a-f]{20}$/)
  writeFileSync(log, "")
  expect(await probed(root)).toBe(before!)
  expect(spawns()).toBe(0)
  await change()
  const after = await probed(root)
  if (viaGit) expect(spawns()).toBeGreaterThan(0)
  else expect(spawns()).toBe(0)
  expect(after).toBe((await truth(root))!)
  if (moved) expect(after).not.toBe(before!)
  return after
}

test("an unchanged worktree is a probe hit: no git spawn, the same fingerprint", async () => {
  const root = await repo()
  writeFileSync(log, "")
  const first = await probed(root)
  const spawned = spawns()
  for (let i = 0; i < 5; i++) expect(await probed(root)).toBe(first!)
  expect(spawns()).toBe(spawned)
  // A subdirectory scope keeps its own probe.
  expect(await probed(join(root, "sub"))).toBe((await truth(join(root, "sub")))!)
})

test("an unstaged same-size edit is seen, with its mtime moved and with its mtime put back", async () => {
  const root = await repo()
  // T341: a content-only edit of a tracked file is derived in-process, with no git spawn.
  await expectSeen(root, () => writeFileSync(join(root, "sub", "b.txt"), "BBBB\n"), true, false)
  // Same size and the very same mtime: only the ctime (and the content) moves. Git compares whole-second ctimes on a build
  // without USE_NSEC, so the edit waits for the next second for git's own answer to move too.
  const stamp = 1_700_000_000.25
  utimesSync(join(root, "a.txt"), stamp, stamp)
  const mtimeNs = statSync(join(root, "a.txt"), { bigint: true }).mtimeNs
  await settle()
  await expectSeen(root, async () => {
    await Bun.sleep(1100)
    writeFileSync(join(root, "a.txt"), "AAAA\n")
    utimesSync(join(root, "a.txt"), stamp, stamp)
    expect(statSync(join(root, "a.txt"), { bigint: true }).mtimeNs).toBe(mtimeNs)
  }, true, false)
})

test("a new untracked file is seen in an existing directory, in a new directory and in a directory made empty earlier", async () => {
  const root = await repo()
  await expectSeen(root, () => writeFileSync(join(root, "sub", "new.txt"), "n\n"))
  await settle()
  await expectSeen(root, () => {
    mkdirSync(join(root, "fresh"))
    writeFileSync(join(root, "fresh", "x.txt"), "x\n")
  })
  await settle()
  await expectSeen(root, () => mkdirSync(join(root, "empty")), false)
  await settle()
  await expectSeen(root, () => writeFileSync(join(root, "empty", "y.txt"), "y\n"))
})

test("a branch switch, a commit and a stash are seen", async () => {
  const root = await repo()
  // Another branch on a commit with the same tree: only HEAD moves.
  git(root, "branch", "other", git(root, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "other"))
  await expectSeen(root, () => void git(root, "checkout", "-q", "other"))
  await settle()
  writeFileSync(join(root, "a.txt"), "edited\n")
  await settle()
  await expectSeen(root, () => void git(root, "commit", "-q", "-am", "edit"))
  await settle()
  writeFileSync(join(root, "sub", "b.txt"), "stashed\n")
  await settle()
  await expectSeen(root, () => void git(root, "stash", "-q"))
})

test("an edit in another linked worktree is seen", async () => {
  const root = await repo()
  const linked = join(scratch, `linked${n}`)
  git(root, "worktree", "add", "-q", "-b", "wt", linked)
  await settle()
  await expectSeen(root, () => writeFileSync(join(linked, "a.txt"), "LINK\n"))
})

test("a probe it cannot read falls back to git", async () => {
  const root = await repo()
  writeFileSync(log, "")
  const first = await probed(root)
  const spawned = spawns()
  expect(await probed(root)).toBe(first!)
  expect(spawns()).toBe(spawned)
  chmodSync(join(root, "sub"), 0o000)
  try {
    await probed(root)
    expect(spawns()).toBeGreaterThan(spawned)
  } finally {
    chmodSync(join(root, "sub"), 0o755)
  }
})

test("an environment that moves the repository never uses a probe", async () => {
  const root = await repo()
  const moved = { ...env, GIT_DIR: join(root, ".git") }
  writeFileSync(log, "")
  await measuredFingerprint(root, moved, { probe: true })
  const spawned = spawns()
  await measuredFingerprint(root, moved, { probe: true })
  expect(spawns()).toBe(spawned * 2)
})

test("a new untracked file two levels into an empty directory tree, and beside only ignored files, is seen", async () => {
  const root = await repo()
  mkdirSync(join(root, "x", "y"), { recursive: true })
  await settle()
  await expectSeen(root, () => writeFileSync(join(root, "x", "y", "f.txt"), "f\n"))
  writeFileSync(join(root, ".gitignore"), "*.log\nnode_modules/\n")
  git(root, "add", ".gitignore")
  git(root, "commit", "-q", "-m", "ignore")
  mkdirSync(join(root, "logs", "sub"), { recursive: true })
  writeFileSync(join(root, "logs", "sub", "a.log"), "l\n")
  await settle()
  await expectSeen(root, () => writeFileSync(join(root, "logs", "sub", "n.txt"), "n\n"))
  // A directory ignored by its own pattern is not walked: a file added inside it is no change, to git or to the probe.
  mkdirSync(join(root, "node_modules", "p"), { recursive: true })
  writeFileSync(join(root, "node_modules", "p", "i.js"), "i\n")
  await settle()
  const before = await probed(root)
  await settle()
  expect(await probed(root)).toBe(before!)
  writeFileSync(log, "")
  writeFileSync(join(root, "node_modules", "p", "j.js"), "j\n")
  expect(await probed(root)).toBe(before!)
  expect(spawns()).toBe(0)
  expect(await truth(root)).toBe(before!)
})

test("a call without probe always measures with git, even with a probe cached for the same key", async () => {
  const root = await repo()
  await probed(root)
  await settle()
  const fp = await probed(root)
  writeFileSync(log, "")
  expect(await probed(root)).toBe(fp!)
  expect(spawns()).toBe(0)
  expect(await measuredFingerprint(root, env)).toBe(fp!)
  expect(spawns()).toBeGreaterThan(0)
})

test("onTurnEnd never answers from a cached probe: it counts no-progress from git", async () => {
  const root = await repo()
  const contract = parseContract(readFileSync(join(import.meta.dir, "..", "fixtures", "valid.goal.yaml"), "utf8")).contract!
  // onTurnEnd measures in this process's environment, so the logging stub goes on its PATH.
  const path = process.env.PATH
  process.env.PATH = env.PATH
  try {
    await measuredFingerprint(root, undefined, { probe: true })
    await settle()
    const fp = await measuredFingerprint(root, undefined, { probe: true })
    writeFileSync(log, "")
    expect(await measuredFingerprint(root, undefined, { probe: true })).toBe(fp!)
    expect(spawns()).toBe(0)
    const state = initialRun(contract, { sessionID: "ses", runId: "r1", lock: "x".repeat(64) })
    setStatus(state, "running")
    state.turn = 4
    state.fingerprint = fp
    state.turnFacts = { tools: 0, goalCalls: 0, stepsChanged: false, progressRecorded: false }
    const host = {
      options: { ...DEFAULTS, liveChecks: false },
      store: { recent: () => [] },
      notes: new Map(),
      timers: new Map(),
      factsOf: () => ({ busy: false, forms: new Set(), deferred: [] }) as SessionFacts,
      contractOf: () => contract,
      executionRoot: () => root,
      persist: () => ({ written: true, revision: 1 }) as any,
      notice: () => {},
      transcript: async () => {},
      decide: () => {},
      summarize: async () => undefined,
      admit: async () => {},
      schedule: () => {},
      verify: async () => {},
    } as LoopHost
    await onTurnEnd(host, state)
    expect(readFileSync(log, "utf8")).toContain("rev-parse --is-inside-work-tree --show-toplevel HEAD")
    expect(state.fingerprint).toBe(fp!)
    expect(state.counters.noProgress).toBe(1)
  } finally {
    process.env.PATH = path
  }
})
