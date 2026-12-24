import { afterAll, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { measuredFingerprint } from "../../src/util/git"

// T346: the fingerprint reads the dirty state of the main worktree and the linked worktrees inside it (the ones a contract can bind),
// and signs every other linked worktree by its listing alone (HEAD, branch). A deadline leaves the rest unread, named, never an error.
// A git stub on PATH logs the directory of every spawn.

const scratch = mkdtempSync(join(tmpdir(), "ocgoal-wt-scope-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))
const real = Bun.which("git")!
const bin = join(scratch, "bin")
const log = join(scratch, "git.log")
mkdirSync(bin)
writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "$PWD" >> '${log}'\nexec '${real}' "$@"\n`)
chmodSync(join(bin, "git"), 0o755)
const base = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }
const env = { ...base, PATH: `${bin}:${process.env.PATH}` }
const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync([real, ...args], { cwd, env: base, stdout: "pipe", stderr: "pipe" })
  if (r.exitCode) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}
const spawnedIn = () => readFileSync(log, "utf8").split("\n").filter(Boolean)

const root = join(scratch, "repo")
git(scratch, "init", "-q", "-b", "main", root)
writeFileSync(join(root, "a.txt"), "a\n")
git(root, "add", "-A")
git(root, "commit", "-q", "-m", "init")
const inside = join(root, ".worktrees", "in")
git(root, "worktree", "add", "-q", "-b", "in", inside)
const outside = join(scratch, "out")
git(root, "worktree", "add", "-q", "-b", "out", outside)
const real_ = (path: string) => git(path, "rev-parse", "--show-toplevel")

test("a worktree outside the project spawns no git; its commit moves the fingerprint, its uncommitted edit does not", async () => {
  writeFileSync(log, "")
  const clean = await measuredFingerprint(root, env)
  expect(clean).toMatch(/^[0-9a-f]{20}$/)
  const dirs = spawnedIn()
  expect(dirs).toContain(real_(inside))
  expect(dirs).not.toContain(real_(outside))
  // Documented limit: uncommitted work outside the project is not progress until it is committed.
  writeFileSync(join(outside, "a.txt"), "edited\n")
  expect(await measuredFingerprint(root, env)).toBe(clean!)
  git(outside, "commit", "-q", "-am", "outside work")
  expect(await measuredFingerprint(root, env)).not.toBe(clean!)
})

test("uncommitted work in a worktree inside the project moves the fingerprint", async () => {
  const before = await measuredFingerprint(root, env)
  writeFileSync(join(inside, "work.txt"), "work\n")
  expect(await measuredFingerprint(root, env)).not.toBe(before!)
})

test("a worktree the deadline leaves unread is named and signed unread, never an error", async () => {
  const unread: string[][] = []
  writeFileSync(log, "")
  const fp = await measuredFingerprint(root, env, { deadlineAt: 0, onUnread: (paths) => void unread.push(paths) })
  expect(fp).toMatch(/^[0-9a-f]{20}$/)
  expect(unread).toEqual([[real_(inside)]])
  expect(spawnedIn()).not.toContain(real_(inside))
  expect(await measuredFingerprint(root, env)).not.toBe(fp!)
})
