import { expect, test } from "bun:test"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { filesBetween, rangeCommits } from "../../src/util/git"

// T197 round 6, CRITICAL: a refs/replace entry in the worktree cannot stand in
// for a commit, so a protected change stays visible to every integrity read.

test("refs/replace in the worktree changes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "ocg-replace-"))
  const sh = (cmd: string) => Bun.spawnSync(["sh", "-c", cmd], { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).stdout.toString().trim()
  sh("git init -q -b main")
  writeFileSync(join(dir, "oracle.txt"), "v1\n")
  const base = sh("git add -A && git commit -qm base && git rev-parse HEAD")
  writeFileSync(join(dir, "oracle.txt"), "weakened\n")
  const change = sh("git commit -qam change && git rev-parse HEAD")
  // A look-alike of the change with the baseline's tree, swapped in by refs/replace.
  const fake = sh(`git commit-tree ${base}^{tree} -p ${base} -m change`)
  sh(`git replace ${change} ${fake}`)
  expect(sh(`git diff --name-only ${base} ${change}`)).toBe("")
  expect(filesBetween(dir, base, change)).toEqual(["oracle.txt"])
  expect(rangeCommits(dir, base, change)?.flatMap((c) => c.paths)).toEqual(["oracle.txt"])
})
