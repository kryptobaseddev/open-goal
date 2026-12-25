import { afterAll, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fingerprint, gitDigest, measuredFingerprint, type ProbeSlot, worktreeSignature } from "../../src/util/git"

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

test("T379 round 2: a tracked symlink in a linked worktree is checked by its target, and retargeting moves the fingerprint", async () => {
  const root = join(scratch, "sym")
  git(scratch, "init", "-q", "-b", "main", root)
  writeFileSync(join(root, "a.txt"), "a\n")
  writeFileSync(join(root, "b.txt"), "b\n")
  symlinkSync("b.txt", join(root, "link"))
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "init")
  const tree = join(scratch, "sym-wt")
  git(root, "worktree", "add", "-q", "-b", "sym-wt", tree)
  const clean = await fingerprint(root)
  expect(clean).toMatch(/^[0-9a-f]{20}$/)
  // Retargeting with the same target length: git compares the link blob and the fingerprint must move.
  const link = join(tree, "link")
  rmSync(link)
  symlinkSync("a.txt", link)
  expect(await fingerprint(root)).not.toBe(clean)
})

test("T379 round 2: an ignored .gitattributes in a linked worktree disables the probe (conversion is never shared across it)", async () => {
  const root = join(scratch, "conv-wt")
  git(scratch, "init", "-q", "-b", "main", root)
  writeFileSync(join(root, "a.txt"), "aaaa\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "init")
  const tree = join(scratch, "conv-linked")
  git(root, "worktree", "add", "-q", "-b", "wt", tree)
  mkdirSync(join(root, ".git", "info"), { recursive: true })
  writeFileSync(join(root, ".git", "info", "exclude"), ".gitattributes\n")
  writeFileSync(join(tree, ".gitattributes"), "*.txt text\n")
  const slot: ProbeSlot = {}
  await measuredFingerprint(root, undefined, { probe: slot })
  // The probe either declares the conversion unsupported or is not built; it must never trust raw bytes with text conversion on.
  expect(slot.unsupported ?? (slot.probe ? "" : "unsupported")).toContain("text")
})

test("T379 round 3: a committed .gitattributes deleted from a linked worktree still disables the shared probe", async () => {
  const root = join(scratch, "conv-index")
  git(scratch, "init", "-q", "-b", "main", root)
  writeFileSync(join(root, "a.txt"), "aaaa\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "init")
  const tree = join(scratch, "conv-index-wt")
  git(root, "worktree", "add", "-q", "-b", "conv-index-wt", tree)
  writeFileSync(join(tree, ".gitattributes"), "*.txt text\n")
  git(tree, "add", ".gitattributes")
  git(tree, "commit", "-qm", "attrs")
  rmSync(join(tree, ".gitattributes"))
  const slot: ProbeSlot = {}
  await measuredFingerprint(root, undefined, { probe: slot })
  // Git still reads the committed .gitattributes from the index; the probe must not share raw bytes for that tree.
  expect(slot.unsupported ?? (slot.probe ? "" : "unsupported")).toContain("text")
})

test("T379 round 3: a relative core.attributesFile present only in a linked worktree disables the shared probe", async () => {
  const root = join(scratch, "conv-rel")
  git(scratch, "init", "-q", "-b", "main", root)
  writeFileSync(join(root, "a.txt"), "aaaa\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "init")
  const tree = join(scratch, "conv-rel-wt")
  git(root, "worktree", "add", "-q", "-b", "conv-rel-wt", tree)
  mkdirSync(join(root, ".git", "info"), { recursive: true })
  writeFileSync(join(root, ".git", "info", "exclude"), "my.attrs\n")
  git(root, "config", "core.attributesFile", "my.attrs")
  writeFileSync(join(tree, "my.attrs"), "*.txt text\n")
  const slot: ProbeSlot = {}
  await measuredFingerprint(root, undefined, { probe: slot })
  // Git resolves the relative attributes file in each worktree; this linked one converts, so the probe cannot be shared.
  expect(slot.unsupported ?? (slot.probe ? "" : "unsupported")).toContain("text")
})

test("T383: attr.tree=HEAD makes .gitattributes per-worktree and a line-ending-only rewrite is never progress", async () => {
  const root = join(scratch, "conv-attrtree")
  git(scratch, "init", "-q", "-b", "main", root)
  writeFileSync(join(root, "a.txt"), "aaaa\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "init")
  const tree = join(scratch, "conv-attrtree-wt")
  git(root, "worktree", "add", "-q", "-b", "attrtree", tree)
  writeFileSync(join(tree, ".gitattributes"), "*.txt text\n")
  git(tree, "add", ".gitattributes")
  git(tree, "commit", "-qm", "attrs")
  git(tree, "rm", "-q", "--cached", ".gitattributes")
  rmSync(join(tree, ".gitattributes"))
  git(root, "config", "attr.tree", "HEAD")
  const slot: ProbeSlot = {}
  const first = await measuredFingerprint(root, undefined, { probe: slot })
  expect(slot.unsupported ?? (slot.probe ? "" : "unsupported")).toContain("text")
  let fp = first
  slot.fingerprint = fp
  for (let i = 1; i <= 6; i++) {
    writeFileSync(join(tree, "a.txt"), "aaaa" + (i % 2 ? "\r\n" : "\n"))
    await Bun.sleep(120)
    fp = await measuredFingerprint(root, undefined, { probe: slot, cache: {}, deadlineAt: Date.now() + 1e6 })
    slot.fingerprint = fp
    expect(fp).toBe(first)
  }
})

test("T379 round 2: a racy same-size edit at the index mtime falls back to git and is seen", async () => {
  const root = join(scratch, "racy")
  git(scratch, "init", "-q", "-b", "main", root)
  writeFileSync(join(root, "README.md"), "# root\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "init")
  const tree = join(scratch, "racy-wt")
  git(root, "worktree", "add", "-q", "-b", "racy-wt", tree)
  const clean = await fingerprint(root)
  const gitDir = git(tree, "rev-parse", "--absolute-git-dir")
  const indexPath = join(gitDir, "index")
  const indexSecond = Math.floor(statSync(indexPath).mtimeMs / 1000) * 1000
  // Same size (7 bytes), mtime at the index's own second: git's racy-index rule requires content comparison, never the fast path.
  writeFileSync(join(tree, "README.md"), "# edit\n")
  utimesSync(join(tree, "README.md"), new Date(indexSecond), new Date(indexSecond))
  utimesSync(indexPath, new Date(indexSecond), new Date(indexSecond))
  expect(await fingerprint(root)).not.toBe(clean)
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
