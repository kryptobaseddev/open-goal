import { afterAll, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { measuredFingerprint } from "../../src/util/git"

// T339: measuredFingerprint returns the last fingerprint without spawning git when a stat probe of the paths that decide it reads
// the same; any change, or a probe it cannot read, runs git. A git stub on PATH logs every spawn; each "truth" call uses a PATH no
// earlier call used, so it never meets a cached probe and always measures with git.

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
let fresh = 0
const truth = (cwd: string) => measuredFingerprint(cwd, { ...base, PATH: `${process.env.PATH}:/nonexistent-${++fresh}` })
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

/** Measures until a call is a probe hit (no spawn, the same answer), changes the repository, then expects the next call to run git and agree with an uncached measurement. */
async function expectSeen(root: string, change: () => void | Promise<void>, moved = true) {
  // A measurement may refresh the index (a file whose stat moved but not its content), which leaves that probe racy: settle once.
  await measuredFingerprint(root, env)
  await settle()
  const before = await measuredFingerprint(root, env)
  expect(before).toMatch(/^[0-9a-f]{20}$/)
  expect(before).toBe((await truth(root))!)
  writeFileSync(log, "")
  expect(await measuredFingerprint(root, env)).toBe(before!)
  expect(spawns()).toBe(0)
  await change()
  const after = await measuredFingerprint(root, env)
  expect(spawns()).toBeGreaterThan(0)
  expect(after).toBe((await truth(root))!)
  if (moved) expect(after).not.toBe(before!)
  return after
}

test("an unchanged worktree is a probe hit: no git spawn, the same fingerprint", async () => {
  const root = await repo()
  writeFileSync(log, "")
  const first = await measuredFingerprint(root, env)
  const spawned = spawns()
  for (let i = 0; i < 5; i++) expect(await measuredFingerprint(root, env)).toBe(first!)
  expect(spawns()).toBe(spawned)
  // A subdirectory scope keeps its own probe.
  expect(await measuredFingerprint(join(root, "sub"), env)).toBe((await truth(join(root, "sub")))!)
})

test("an unstaged same-size edit is seen, with its mtime moved and with its mtime put back", async () => {
  const root = await repo()
  await expectSeen(root, () => writeFileSync(join(root, "sub", "b.txt"), "BBBB\n"))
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
  })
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
  const first = await measuredFingerprint(root, env)
  const spawned = spawns()
  expect(await measuredFingerprint(root, env)).toBe(first!)
  expect(spawns()).toBe(spawned)
  chmodSync(join(root, "sub"), 0o000)
  try {
    await measuredFingerprint(root, env)
    expect(spawns()).toBeGreaterThan(spawned)
  } finally {
    chmodSync(join(root, "sub"), 0o755)
  }
})

test("an environment that moves the repository never uses a probe", async () => {
  const root = await repo()
  const moved = { ...env, GIT_DIR: join(root, ".git") }
  writeFileSync(log, "")
  await measuredFingerprint(root, moved)
  const spawned = spawns()
  await measuredFingerprint(root, moved)
  expect(spawns()).toBe(spawned * 2)
})
