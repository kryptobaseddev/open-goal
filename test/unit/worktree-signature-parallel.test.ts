import { afterAll, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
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

test("T379: a clean linked worktree is fast-pathed, and unstaged, staged and untracked changes still move the fingerprint", async () => {
  const root = join(scratch, "fast")
  git(scratch, "init", "-q", "-b", "main", root)
  writeFileSync(join(root, "README.md"), "# root\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "init")
  const tree = join(scratch, "fast-wt")
  git(root, "worktree", "add", "-q", "-b", "fast-wt", tree)
  const clean = await fingerprint(root)
  expect(clean).toMatch(/^[0-9a-f]{20}$/)
  // Unstaged edit.
  writeFileSync(join(tree, "README.md"), "# edited\n")
  const edited = await fingerprint(root)
  expect(edited).not.toBe(clean)
  // Staged new file: the index differs from HEAD, so the clean fast path must not stand in.
  writeFileSync(join(tree, "staged.txt"), "s\n")
  expect(await fingerprint(root)).not.toBe(clean)
  git(tree, "add", "staged.txt")
  expect(await fingerprint(root)).not.toBe(clean)
  // Back to clean: the fingerprint returns to the same value; an untracked file moves it again.
  git(tree, "reset", "-q", "--hard", "HEAD")
  expect(await fingerprint(root)).toBe(clean)
  writeFileSync(join(tree, "new.txt"), "new\n")
  expect(await fingerprint(root)).not.toBe(clean)
  // A commit in the linked worktree moves its HEAD and the fingerprint.
  const withNew = await fingerprint(root)
  git(tree, "add", "new.txt")
  git(tree, "commit", "-qm", "linked work")
  expect(await fingerprint(root)).not.toBe(withNew)
})

// T289: a git output over the 64 MiB cap used to be hashed as its first 64 MiB, which is not what the sync reader hashed (it cut
// elsewhere) and moves with the cut: false progress on upgrade. Overflow is now unknown, which never counts. T342: no listing the
// fingerprint reads prints file contents any more, so a git stub on PATH makes the linked worktree's diff print about 70 MB.
test("a git output over 64 MiB makes the fingerprint unknown, never a hash of a prefix", async () => {
  const root = join(scratch, "big")
  git(scratch, "init", "-q", "-b", "main", root)
  writeFileSync(join(root, "big.txt"), "small\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "init")
  const tree = join(root, ".worktrees", "huge")
  git(root, "worktree", "add", "-q", "-b", "huge", tree)
  const bin = join(scratch, "bin")
  mkdirSync(bin)
  writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" diff "*) if [ -e '${join(scratch, "huge-on")}' ] && [ "$(basename "$(pwd)")" = huge ]; then head -c 70000000 /dev/zero; exit 0; fi ;; esac\nexec '${Bun.which("git")}' "$@"\n`)
  chmodSync(join(bin, "git"), 0o755)
  const path = process.env.PATH
  process.env.PATH = `${bin}:${path}`
  try {
    const clean = await fingerprint(root)
    expect(clean).toMatch(/^[0-9a-f]{20}$/)
    // T379: a clean linked tree is proven from its index and files without git diff, so make the tree dirty to exercise diff overflow.
    writeFileSync(join(tree, "big.txt"), "dirty\n")
    writeFileSync(join(scratch, "huge-on"), "")
    expect(await fingerprint(tree)).toBeUndefined() // its own diff (treeState)
    expect(await fingerprint(root)).toBeUndefined() // through the linked-worktree signature
    expect(await gitDigest(root)).toContain("unknown: git diff printed more than 64 MiB")
    rmSync(join(scratch, "huge-on"))
    writeFileSync(join(tree, "big.txt"), "small\n")
    expect(await fingerprint(root)).toBe(clean)
  } finally {
    process.env.PATH = path
  }
}, 60000)
