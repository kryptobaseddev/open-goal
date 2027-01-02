import { afterAll, expect, test } from "bun:test"
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { measuredFingerprint, type ProbeSlot } from "../../src/util/git"

// T381: the process memo lets a warm process measure an untouched linked worktree from a few stats: git's worktree listing and
// rev-parse kept by the stat lines of what they read, ls-tree per commit, each worktree's .git text, index match and directory names.
// Every test warms the memo on settled files (older than the racy window), checks that the warm call spawned none of those git
// processes, makes one change, and checks that the warm process answers what a fresh process (no memo) answers, and that it moved.

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "ocgoal-process-memo-")))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const env: Record<string, string | undefined> = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|CLEO_|OCGOAL_)/.test(k))),
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
}
const git = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" })
  if (result.exitCode) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

// Every git process the warm measurement starts is logged by a wrapper first on its PATH.
const bin = join(scratch, "bin")
mkdirSync(bin)
const log = join(scratch, "git.log")
const realGit = Bun.which("git")!
writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${realGit}' "$@"\n`)
chmodSync(join(bin, "git"), 0o755)
const warmEnv = { ...env, PATH: `${bin}:${env.PATH}` }

/** A probe-miss measurement in this process (a fresh slot each time, as a tick whose probe missed), with the git commands it ran. */
async function warm(root: string, e: Record<string, string | undefined> = warmEnv): Promise<{ fp: string | undefined; ran: string[] }> {
  writeFileSync(log, "")
  const fp = await measuredFingerprint(root, e, { probe: {} as ProbeSlot })
  const ran = readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => line.replace(/^--no-replace-objects -c core.quotePath=false /, ""))
  return { fp, ran }
}
/** The same measurement in a fresh process: nothing kept. */
function cold(root: string, e: Record<string, string | undefined> = env): string {
  const src = join(import.meta.dir, "..", "..", "src", "util", "git.ts")
  const code = `const { measuredFingerprint } = await import(${JSON.stringify(src)}); process.stdout.write(String(await measuredFingerprint(${JSON.stringify(root)}, process.env, { probe: {} })))`
  const r = Bun.spawnSync([process.execPath, "-e", code], { cwd: root, env: e, stdout: "pipe", stderr: "pipe" })
  if (r.exitCode) throw new Error(r.stderr.toString())
  return r.stdout.toString()
}
const settle = () => Bun.sleep(150)
const kept = (ran: string[]) => ran.filter((line) => /^(worktree list|ls-tree|rev-parse --is-inside-work-tree)/.test(line))

let n = 0
/** A repository with two linked worktrees (one with a nested directory), settled, and the memo warmed: the second warm call
 *  runs no worktree list, ls-tree or rev-parse. */
async function fixture(prepare?: (trees: { a: string; b: string }) => void): Promise<{ root: string; a: string; b: string; clean: string }> {
  const root = join(scratch, `repo-${++n}`)
  git(scratch, "init", "-q", "-b", "main", root)
  writeFileSync(join(root, "README.md"), "# root\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "init")
  const a = join(scratch, `wt-${n}-a`)
  const b = join(scratch, `wt-${n}-b`)
  git(root, "worktree", "add", "-q", "-b", `a-${n}`, a)
  git(root, "worktree", "add", "-q", "--detach", b)
  mkdirSync(join(a, "sub"))
  writeFileSync(join(a, "sub", "deep.txt"), "deep\n")
  git(a, "add", "-A")
  git(a, "commit", "-q", "-m", "deep")
  prepare?.({ a, b })
  await settle()
  const first = await warm(root)
  const second = await warm(root)
  expect(second.fp).toBe(first.fp)
  expect(kept(second.ran)).toEqual([])
  return { root, a, b, clean: second.fp! }
}
/** After a change: the warm answer is the fresh process's, and it moved from `clean`. */
async function seen(root: string, clean: string) {
  const now = await warm(root)
  expect(now.fp).toBe(cold(root))
  expect(now.fp).not.toBe(clean)
  return now
}

test("T381: a content edit with an unchanged directory mtime is seen (each tracked file is still lstat'd)", async () => {
  const { root, a, clean } = await fixture()
  const dir = statSync(join(a, "sub"), { bigint: true })
  writeFileSync(join(a, "sub", "deep.txt"), "DEEP\n") // same size, in place
  expect(statSync(join(a, "sub"), { bigint: true }).mtimeNs).toBe(dir.mtimeNs)
  await seen(root, clean)
})

test("T381: a same-size write that keeps the old mtime (a same-second write) is seen by its ctime", async () => {
  // The file's mtime is a whole second the index records, so the edit below can put back exactly the same mtime.
  const second = Math.floor(Date.now() / 1000) - 10
  const { root, b, clean } = await fixture(({ b }) => {
    utimesSync(join(b, "README.md"), second, second)
    git(b, "update-index", "--refresh")
  })
  const before = statSync(join(b, "README.md"), { bigint: true })
  // A new ctime second: git without nanosecond times compares ctime by the second, and the fresh process is git's answer.
  await Bun.sleep(1100)
  writeFileSync(join(b, "README.md"), "# ROOT\n")
  utimesSync(join(b, "README.md"), second, second)
  const after = statSync(join(b, "README.md"), { bigint: true })
  expect(after.mtimeNs).toBe(before.mtimeNs)
  expect(after.size).toBe(before.size)
  await seen(root, clean)
})

test("T381: a new untracked file, at the top or in a nested directory, moves its directory and is seen", async () => {
  const { root, a, b, clean } = await fixture()
  writeFileSync(join(a, "sub", "new.txt"), "n\n")
  const nested = await seen(root, clean)
  unlinkSync(join(a, "sub", "new.txt"))
  await settle()
  expect((await warm(root)).fp).toBe(clean)
  writeFileSync(join(b, "top.txt"), "t\n")
  expect((await seen(root, clean)).fp).not.toBe(nested.fp)
})

test("T381: a deleted tracked file is seen", async () => {
  const { root, a, clean } = await fixture()
  unlinkSync(join(a, "sub", "deep.txt"))
  await seen(root, clean)
})

test("T381: a HEAD move is seen: a commit, and a soft reset that leaves the index", async () => {
  const { root, a, b, clean } = await fixture()
  git(b, "commit", "-q", "--allow-empty", "-m", "moved")
  const committed = await seen(root, clean)
  await settle()
  // The branch ref moves while the index stays: the listing is read again and the index no longer matches HEAD.
  git(a, "reset", "-q", "--soft", "HEAD~1")
  expect((await seen(root, clean)).fp).not.toBe(committed.fp)
})

test("T381: an index rewrite is seen: an entry removed from the index with the file left in place", async () => {
  const { root, a, clean } = await fixture()
  git(a, "rm", "-q", "--cached", "sub/deep.txt")
  // The warm clean call diffs only the main work tree; now the linked worktree falls back to git too.
  const { ran } = await seen(root, clean)
  expect(ran.filter((line) => / diff HEAD /.test(` ${line} `)).length).toBeGreaterThan(1)
})

test("T381: a worktree added or removed is seen (the worktrees directory's names move)", async () => {
  const { root, clean } = await fixture()
  const c = join(scratch, `wt-${n}-c`)
  git(root, "worktree", "add", "-q", "--detach", c)
  const added = await seen(root, clean)
  expect(kept(added.ran).some((line) => line.startsWith("worktree list"))).toBe(true)
  await settle()
  git(root, "worktree", "remove", c)
  expect((await warm(root)).fp).toBe(cold(root))
})

test("T381: a lock on a worktree is seen (its locked file is one of the listing's inputs)", async () => {
  const { root, b, clean } = await fixture()
  git(root, "worktree", "lock", "--reason", "busy", b)
  await seen(root, clean)
  appendFileSync(join(root, ".git", "worktrees", b.split("/").pop()!, "locked"), " still")
  expect((await warm(root)).fp).toBe(cold(root))
})

test("T381: a config with an [include] keeps no listing or rev-parse (the included file, which may set core.bare, is not statted)", async () => {
  const root = join(scratch, `repo-${++n}`)
  git(scratch, "init", "-q", "-b", "main", root)
  writeFileSync(join(root, "README.md"), "# root\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "init")
  git(root, "worktree", "add", "-q", "--detach", join(scratch, `wt-${n}-inc`))
  writeFileSync(join(scratch, `inc-${n}.config`), "[core]\n\tbare = false\n")
  git(root, "config", "include.path", join(scratch, `inc-${n}.config`))
  await settle()
  const first = await warm(root)
  const second = await warm(root)
  expect(second.fp).toBe(first.fp)
  expect(second.fp).toBe(cold(root))
  expect(second.ran.some((line) => line.startsWith("worktree list"))).toBe(true)
  expect(second.ran.some((line) => line.startsWith("rev-parse --is-inside-work-tree"))).toBe(true)
})

/** A main repository at `<d>/<parent>/main` with one linked worktree at `<d>/wt`, warmed: the second warm call from the linked
 *  worktree answers from the kept listing and rev-parse. */
async function moved(parent: string, pointer: (d: string) => string): Promise<{ d: string; wt: string; clean: string }> {
  const d = join(scratch, `move-${++n}`)
  mkdirSync(join(d, parent), { recursive: true })
  const root = join(d, parent, "main")
  git(d, "init", "-q", "-b", "main", root)
  writeFileSync(join(root, "a.txt"), "a\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "init")
  const wt = join(d, "wt")
  git(root, "worktree", "add", "-q", "-b", `m-${n}`, wt)
  writeFileSync(join(wt, ".git"), `gitdir: ${join(pointer(d), "main", ".git", "worktrees", "wt")}\n`)
  await settle()
  await warm(wt)
  const second = await warm(wt)
  expect(kept(second.ran)).toEqual([])
  expect(second.fp).toBe(cold(wt))
  return { d, wt, clean: second.fp! }
}

test("T381: from a linked worktree whose .git points through a symlink, retargeting it to a renamed main is seen, and so is an edit in main", async () => {
  const { d, wt } = await moved("real1", (d) => {
    symlinkSync("real1", join(d, "link"))
    return join(d, "link")
  })
  renameSync(join(d, "real1"), join(d, "real2"))
  unlinkSync(join(d, "link"))
  symlinkSync("real2", join(d, "link"))
  await settle()
  const after = await warm(wt)
  expect(after.fp).toBe(cold(wt))
  writeFileSync(join(d, "real2", "main", "a.txt"), "EDITED\n")
  await settle()
  const edited = await warm(wt)
  expect(edited.fp).toBe(cold(wt))
  expect(edited.fp).not.toBe(after.fp)
})

test("T381: from a linked worktree, moving main's parent behind a compat symlink at the old path is seen, and so is an edit in main", async () => {
  const { d, wt } = await moved("par", (d) => join(d, "par"))
  renameSync(join(d, "par"), join(d, "par2"))
  symlinkSync("par2", join(d, "par"))
  await settle()
  const after = await warm(wt)
  expect(after.fp).toBe(cold(wt))
  writeFileSync(join(d, "par2", "main", "a.txt"), "EDITED\n")
  await settle()
  const edited = await warm(wt)
  expect(edited.fp).toBe(cold(wt))
  expect(edited.fp).not.toBe(after.fp)
})

/** A git wrapper first on PATH that logs like the default one, may give git a compiled-in system config of its own (`system`, used
 *  when GIT_CONFIG_SYSTEM is unset), and may run `before` just before git runs and `after` once git printed, for a command matching `match`, before it exits. */
function wrapped(name: string, opts: { system?: string; match?: string; before?: string; after?: string }): Record<string, string | undefined> {
  const dir = join(scratch, `bin-${name}`)
  mkdirSync(dir)
  const system = opts.system ? `if [ -z "\${GIT_CONFIG_SYSTEM+x}" ]; then GIT_CONFIG_SYSTEM='${opts.system}'; export GIT_CONFIG_SYSTEM; fi\n` : ""
  const after = opts.after ? `case "$*" in *'${opts.match}'*) ${opts.before ?? ":"}; out=$('${realGit}' "$@"); rc=$?; ${opts.after}; printf '%s\\n' "$out"; exit $rc;; esac\n` : ""
  writeFileSync(join(dir, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n${system}${after}exec '${realGit}' "$@"\n`)
  chmodSync(join(dir, "git"), 0o755)
  return { ...env, PATH: `${dir}:${env.PATH}` }
}

test("T381: main's parent moved behind a compat symlink while git lists the worktrees keeps nothing: the real paths are taken before git runs", async () => {
  const d = join(scratch, `race-${++n}`)
  mkdirSync(join(d, "par"), { recursive: true })
  const root = join(d, "par", "main")
  git(d, "init", "-q", "-b", "main", root)
  writeFileSync(join(root, "a.txt"), "a\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "init")
  const wt = join(d, "wt")
  git(root, "worktree", "add", "-q", "-b", `r-${n}`, wt)
  const trigger = join(d, "trigger")
  const par = join(d, "par")
  const e = wrapped(`race-${n}`, { match: "worktree list", after: `if [ -f '${trigger}' ]; then rm -f '${trigger}'; mv '${par}' '${join(d, "par2")}'; ln -s par2 '${par}'; fi` })
  await settle()
  writeFileSync(trigger, "")
  await warm(wt, e)
  expect(existsSync(trigger)).toBe(false)
  await settle()
  expect((await warm(wt, e)).fp).toBe(cold(wt, e))
  writeFileSync(join(d, "par2", "main", "a.txt"), "EDITED\n")
  await settle()
  expect((await warm(wt, e)).fp).toBe(cold(wt, e))
})

test("T386: main's parent renamed away and back while git lists the worktrees keeps nothing: each real path's ancestors are lstat'd before and after", async () => {
  const d = join(scratch, `aba-${++n}`)
  mkdirSync(join(d, "par"), { recursive: true })
  const root = join(d, "par", "main")
  git(d, "init", "-q", "-b", "main", root)
  writeFileSync(join(root, "a.txt"), "a\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "init")
  const wt = join(d, "wt")
  git(root, "worktree", "add", "-q", "-b", `aba-${n}`, wt)
  const trigger = join(d, "trigger")
  const par = join(d, "par")
  const par2 = join(d, "par2")
  // While this one listing runs, main's parent is at par2 behind a compat symlink, so git prints main as par2/main; once git
  // printed, the move is undone. Every real path reads the same before and after git ran; only the ancestor's stat line moved.
  const e = wrapped(`aba-${n}`, {
    match: "worktree list",
    before: `if [ -f '${trigger}' ]; then mv '${par}' '${par2}'; ln -s par2 '${par}'; fi`,
    after: `if [ -f '${trigger}' ]; then rm -f '${trigger}'; rm '${par}'; mv '${par2}' '${par}'; fi`,
  })
  await settle()
  writeFileSync(trigger, "")
  await warm(wt, e)
  expect(existsSync(trigger)).toBe(false)
  expect(existsSync(par2)).toBe(false)
  await settle()
  expect((await warm(wt, e)).fp).toBe(cold(wt, e))
  writeFileSync(join(par, "main", "a.txt"), "EDITED\n")
  await settle()
  expect((await warm(wt, e)).fp).toBe(cold(wt, e))
})

test("T386: main's parent renamed away and back with a name added in it while git lists the worktrees keeps nothing (its mtime moves too)", async () => {
  const d = join(scratch, `aba-${++n}`)
  mkdirSync(join(d, "par"), { recursive: true })
  const root = join(d, "par", "main")
  git(d, "init", "-q", "-b", "main", root)
  writeFileSync(join(root, "a.txt"), "a\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "init")
  const wt = join(d, "wt")
  git(root, "worktree", "add", "-q", "-b", `aba-${n}`, wt)
  const trigger = join(d, "trigger")
  const par = join(d, "par")
  const par2 = join(d, "par2")
  // While this one listing runs, main's parent is at par2 behind a compat symlink, so git prints main as par2/main; once git
  // printed, the move is undone. Every real path reads the same before and after git ran; only the ancestor's stat line moved.
  const e = wrapped(`aba-${n}`, {
    match: "worktree list",
    before: `if [ -f '${trigger}' ]; then mv '${par}' '${par2}'; ln -s par2 '${par}'; fi`,
    after: `if [ -f '${trigger}' ]; then rm -f '${trigger}'; rm '${par}'; : > '${par2}/noise'; mv '${par2}' '${par}'; fi`,
  })
  await settle()
  writeFileSync(trigger, "")
  await warm(wt, e)
  expect(existsSync(trigger)).toBe(false)
  expect(existsSync(par2)).toBe(false)
  await settle()
  expect((await warm(wt, e)).fp).toBe(cold(wt, e))
  writeFileSync(join(par, "main", "a.txt"), "EDITED\n")
  await settle()
  expect((await warm(wt, e)).fp).toBe(cold(wt, e))
})

test("T386: a linked worktree's .git symlink swapped to another main and restored while git lists the worktrees keeps nothing", async () => {
  const d = join(scratch, `aba-${++n}`)
  mkdirSync(d, { recursive: true })
  const mk = (name: string) => {
    const root = join(d, name, "main")
    git(d, "init", "-q", "-b", "main", root)
    writeFileSync(join(root, "a.txt"), `${name}\n`)
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "init")
    return root
  }
  const root = mk("real1")
  mk("real2")
  const wt = join(d, "wt")
  git(root, "worktree", "add", "-q", "-b", `aba-${n}`, wt)
  // The second main gets a worktree entry of the same name, so git run through the swapped link still answers.
  cpSync(join(root, ".git", "worktrees", "wt"), join(d, "real2", "main", ".git", "worktrees", "wt"), { recursive: true })
  symlinkSync("real1", join(d, "link"))
  writeFileSync(join(wt, ".git"), `gitdir: ${join(d, "link", "main", ".git", "worktrees", "wt")}\n`)
  const trigger = join(d, "trigger")
  const link = join(d, "link")
  const e = wrapped(`aba-${n}`, {
    match: "worktree list",
    before: `if [ -f '${trigger}' ]; then rm '${link}'; ln -s real2 '${link}'; fi`,
    after: `if [ -f '${trigger}' ]; then rm -f '${trigger}'; rm '${link}'; ln -s real1 '${link}'; fi`,
  })
  await settle()
  writeFileSync(trigger, "")
  await warm(wt, e)
  expect(existsSync(trigger)).toBe(false)
  await settle()
  expect((await warm(wt, e)).fp).toBe(cold(wt, e))
  writeFileSync(join(root, "a.txt"), "EDITED\n")
  await settle()
  expect((await warm(wt, e)).fp).toBe(cold(wt, e))
})

test("T386: a name added to and removed from a busy ancestor while git runs still keeps the listing", async () => {
  const d = join(scratch, `aba-${++n}`)
  mkdirSync(d, { recursive: true })
  const root = join(d, "main")
  git(d, "init", "-q", "-b", "main", root)
  writeFileSync(join(root, "a.txt"), "a\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "init")
  const wt = join(d, "wt")
  git(root, "worktree", "add", "-q", "-b", `aba-${n}`, wt)
  // The everyday churn of a home or temp folder: its mtime and ctime both move, which is not a move of the path.
  const noise = join(d, "noise")
  const e = wrapped(`aba-${n}`, { match: "worktree list", before: `: > '${noise}'`, after: `rm -f '${noise}'` })
  await settle()
  await warm(wt, e)
  const second = await warm(wt, e)
  expect(kept(second.ran)).toEqual([])
  expect(second.fp).toBe(cold(wt, e))
})

test("T381: the system config git reads is told per GIT_CONFIG_SYSTEM: a Stop that named another one leaves later Stops on git's own", async () => {
  const root = join(scratch, `repo-${++n}`)
  git(scratch, "init", "-q", "-b", "main", root)
  writeFileSync(join(root, "a.txt"), "a\r\nb\r\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "init")
  writeFileSync(join(root, "a.txt"), "a\nb\n")
  const other = join(scratch, `sys-other-${n}`)
  const own = join(scratch, `sys-own-${n}`)
  writeFileSync(other, "[user]\n\tname = a\n")
  writeFileSync(own, "[user]\n\tname = b\n")
  const e = wrapped(`sys-${n}`, { system: own })
  await settle()
  await warm(root, { ...e, GIT_CONFIG_SYSTEM: other })
  await warm(root, e)
  const clean = (await warm(root, e)).fp
  expect(clean).toBe(cold(root, e))
  appendFileSync(own, "[core]\n\tautocrlf = true\n")
  await settle()
  const now = (await warm(root, e)).fp
  expect(now).toBe(cold(root, e))
})
