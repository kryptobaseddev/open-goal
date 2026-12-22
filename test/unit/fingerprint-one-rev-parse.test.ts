import { afterAll, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { fingerprint, treeState, worktreeSignature } from "../../src/util/git"

// T267: fingerprint reads inside-work-tree, the work-tree root and HEAD with one
// git rev-parse instead of three. The result must equal the three-call form.

const scratch = mkdtempSync(join(tmpdir(), "ocgoal-one-rev-parse-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }
const run = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" })
const git = (cwd: string, ...args: string[]) => {
  const result = run(cwd, ...args)
  if (result.exitCode) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

/** The pre-T267 fingerprint: three separate rev-parse calls. */
async function threeCalls(cwd: string): Promise<string | undefined> {
  if (run(cwd, "rev-parse", "--is-inside-work-tree").stdout.toString().trim() !== "true") return undefined
  const head = run(cwd, "rev-parse", "HEAD").stdout.toString()
  return createHash("sha256").update(head).update(await treeState(cwd)).update(await worktreeSignature(cwd)).digest("hex").slice(0, 20)
}

const root = join(scratch, "repo")
git(scratch, "init", "-q", "-b", "main", root)
writeFileSync(join(root, "README.md"), "# root\n")
mkdirSync(join(root, "sub"))
writeFileSync(join(root, "sub", "a.txt"), "a\n")
git(root, "add", "-A")
git(root, "commit", "-q", "-m", "init")
const linked = join(root, ".worktrees", "wt")
git(root, "worktree", "add", "-q", "-b", "wt", linked)
writeFileSync(join(linked, "README.md"), "# edited\n")
writeFileSync(join(root, "untracked.txt"), "u\n")
const unborn = join(scratch, "unborn")
git(scratch, "init", "-q", unborn)
writeFileSync(join(unborn, "f.txt"), "f\n")
const plain = join(scratch, "plain")
mkdirSync(plain)

test("one rev-parse gives the three-call fingerprint in every layout", async () => {
  for (const cwd of [root, join(root, "sub"), linked, unborn]) {
    const expected = await threeCalls(cwd)
    expect(expected).toMatch(/^[0-9a-f]{20}$/)
    expect(await fingerprint(cwd)).toBe(expected!)
  }
  for (const cwd of [plain, join(root, ".git")]) {
    expect(await threeCalls(cwd)).toBeUndefined()
    expect(await fingerprint(cwd)).toBeUndefined()
  }
})

test("fingerprint spawns git rev-parse once", async () => {
  const bin = join(scratch, "bin")
  const log = join(scratch, "git.log")
  mkdirSync(bin)
  const real = Bun.which("git")!
  writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${real}' "$@"\n`)
  chmodSync(join(bin, "git"), 0o755)
  const path = process.env.PATH
  process.env.PATH = `${bin}:${path}`
  try {
    await fingerprint(root)
  } finally {
    process.env.PATH = path
  }
  const calls = readFileSync(log, "utf8").split("\n").filter((line) => / rev-parse /.test(` ${line} `))
  expect(calls).toEqual(["--no-replace-objects -c core.quotePath=false rev-parse --is-inside-work-tree --show-toplevel HEAD"])
})
