import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fingerprint, gitDigest, worktreeSignature } from "../../src/util/git"

// T268: worktreeSignature reads the linked worktrees in parallel (8 at a time)
// instead of one after another. The joined signature, and so the fingerprint,
// must be byte-identical to the sequential order (concurrency 1).

const scratch = mkdtempSync(join(tmpdir(), "ocgoal-worktree-parallel-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
    stdout: "pipe",
    stderr: "pipe",
  })
  if (result.exitCode) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

test("the parallel worktree signature equals the sequential one on 7 linked worktrees", async () => {
  const root = join(scratch, "repo")
  git(scratch, "init", "-q", "-b", "main", root)
  writeFileSync(join(root, "README.md"), "# root\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "init")
  for (let i = 0; i < 7; i++) {
    const tree = join(root, ".worktrees", `wt-${i}`)
    git(root, "worktree", "add", "-q", "-b", `wt-${i}`, tree)
    // Mixed states: committed work, an unstaged edit, an untracked file, clean.
    if (i % 4 === 0) {
      writeFileSync(join(tree, "done.txt"), `committed ${i}\n`)
      git(tree, "add", "-A")
      git(tree, "commit", "-q", "-m", `work ${i}`)
    }
    if (i % 4 === 1) writeFileSync(join(tree, "README.md"), `# edited ${i}\n`)
    if (i % 4 === 2) writeFileSync(join(tree, `new-${i}.txt`), `untracked ${i}\n`)
  }

  const sequential = await worktreeSignature(root, 1)
  const parallel = await worktreeSignature(root)
  expect(sequential.split("\n\n")).toHaveLength(8) // the root block plus 7 linked worktrees
  expect(parallel).toBe(sequential)
  // Every linked block carries its tree-state hash; the root block does not.
  expect(sequential.split("\n\n").filter((b) => /\n[0-9a-f]{20}$/.test(b))).toHaveLength(7)
  // Stable across repeated parallel runs, and the fingerprint with it.
  expect(await worktreeSignature(root, 3)).toBe(sequential)
  expect(await fingerprint(root)).toBe(await fingerprint(root))
})

// T289: a diff over the 64 MiB cap used to be hashed as its first 64 MiB, which
// is not what the sync reader hashed (it cut elsewhere) and moves with the cut:
// false progress on upgrade. Overflow is now unknown, which never counts.
test("a git output over 64 MiB makes the fingerprint unknown, never a hash of a prefix", async () => {
  const root = join(scratch, "big")
  git(scratch, "init", "-q", "-b", "main", root)
  writeFileSync(join(root, "big.txt"), "small\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "init")
  const tree = join(root, ".worktrees", "huge")
  git(root, "worktree", "add", "-q", "-b", "huge", tree)
  const clean = await fingerprint(root)
  expect(clean).toMatch(/^[0-9a-f]{20}$/)
  // about 70 MB of diff in the linked worktree only
  writeFileSync(join(tree, "big.txt"), `${"x".repeat(99)}\n`.repeat(700_000))
  expect(await fingerprint(tree)).toBeUndefined() // its own diff (treeState)
  expect(await fingerprint(root)).toBeUndefined() // through the linked-worktree signature
  expect(await gitDigest(root)).toContain("unknown: git diff printed more than 64 MiB")
  writeFileSync(join(tree, "big.txt"), "small\n")
  expect(await fingerprint(root)).toBe(clean)
}, 60000)
