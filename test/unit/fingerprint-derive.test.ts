import { afterAll, expect, test } from "bun:test"
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { measuredFingerprint } from "../../src/util/git"

// T341: when the probe shows only tracked files' contents changed, measuredFingerprint({ probe: true }) derives the fingerprint
// in-process (no git spawn) and must give exactly the bytes git would. Random edit sequences compare it with an uncached git
// measurement at every step, across renames, mode changes, symlinks, commits, staging, gc'd packs, CRLF files with core.autocrlf on
// and a .gitattributes filter; files git must convert (filters, text/eol attributes, autocrlf) and submodules always run git.
// A git stub on PATH logs every spawn of the probed calls; the uncached measurement runs the real git.

const scratch = mkdtempSync(join(tmpdir(), "ocgoal-fp-derive-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))
const real = Bun.which("git")!
const bin = join(scratch, "bin")
const log = join(scratch, "git.log")
mkdirSync(bin)
writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${real}' "$@"\n`)
chmodSync(join(bin, "git"), 0o755)
writeFileSync(log, "")
const base = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }
const env = { ...base, PATH: `${bin}:${process.env.PATH}` }
const probed = (cwd: string) => measuredFingerprint(cwd, env, { probe: true })
/** git's own answer (it may refresh the index, which sends the next probed call to git: the comparison still holds). */
const truth = (cwd: string) => measuredFingerprint(cwd, base)
const spawns = () => (readFileSync(log, "utf8").match(/\n/g) ?? []).length
const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync([real, ...args], { cwd, env: base, stdout: "pipe", stderr: "pipe" })
  if (r.exitCode) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}
/** Past the probe's racy window, so a measurement keeps its probe. */
const settle = () => Bun.sleep(120)

let seed = 0x7341
const rnd = () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff
  return seed / 0x7fffffff
}
const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)]!
// Lines that exercise xdiff: repeats, blanks, indentation, function-line candidates (letters, _, $), long lines, CR, form feed, UTF-8.
const POOL = ["", "  ", "\t", "a", "b", "c", "foo() {", "  x = 1;", "    y", "}", "\tif (z) {", "$v", "_w", "x\r", "\r", `${"L".repeat(30)} ${"q".repeat(70)}`, "é ü", "\f", "  }", "\t\tdeep", "end"]
const text = (lines: string[], eol = "\n") => lines.join(eol) + (lines.length && rnd() < 0.85 ? eol : "")
const mutate = (old: string) => {
  const crlf = old.includes("\r\n") && rnd() < 0.7
  const lines = old.split(crlf ? "\r\n" : "\n")
  if (lines[lines.length - 1] === "") lines.pop()
  for (let k = 1 + Math.floor(rnd() * 4); k > 0; k--) {
    const at = Math.floor(rnd() * (lines.length + 1))
    const r = rnd()
    if (r < 0.4) lines.splice(at, 0, ...Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => pick(POOL)))
    else if (r < 0.7) lines.splice(at, 1 + Math.floor(rnd() * 2))
    else lines.splice(at, 1, pick(POOL))
  }
  return text(lines, crlf ? "\r\n" : "\n")
}

let n = 0
function repo(setup?: (root: string) => void) {
  const root = join(scratch, `repo${++n}`)
  git(scratch, "init", "-q", "-b", "main", root)
  mkdirSync(join(root, "sub"))
  for (const rel of ["a.txt", "b.txt", "sub/c.txt", "sub/d.txt"]) writeFileSync(join(root, rel), text(Array.from({ length: 5 + Math.floor(rnd() * 30) }, () => pick(POOL))))
  writeFileSync(join(root, "crlf.txt"), text(["one", "two", "three", "\tfour"], "\r\n"))
  setup?.(root)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "init")
  return root
}

/** Every regular tracked file, root-relative. */
const tracked = (root: string) => git(root, "ls-files", "-z").split("\0").filter((rel) => rel && lstatSync(join(root, rel), { throwIfNoEntry: false })?.isFile())

type Step = { op: string; spawned: number; same: boolean }
/** One random step; content edits do not settle, so the racy-tracked path is exercised too. */
async function step(root: string, ops: string[]): Promise<Step> {
  const files = tracked(root)
  const op = files.length ? pick(ops) : "new"
  const target = pick(files.length ? files : ["a.txt"])
  const path = join(root, target)
  // A step git refuses (a revert of a path only in the index, say) changes nothing; the comparison below still runs.
  try {
    await act(op, root, target, path)
  } catch {}
  if (op !== "edit") await settle()
  writeFileSync(log, "")
  const got = await probed(root)
  const spawned = spawns()
  const want = await truth(root)
  return { op, spawned, same: got === want }
}

async function act(op: string, root: string, target: string, path: string) {
  switch (op) {
    case "edit":
      writeFileSync(path, mutate(existsSync(path) ? readFileSync(path, "utf8") : ""))
      break
    case "revert":
      git(root, "checkout", "--", target)
      break
    case "new":
      writeFileSync(join(root, `${pick(["", "sub/"])}n${Math.floor(rnd() * 1000)}.txt`), "new\n")
      break
    case "delete":
      unlinkSync(path)
      break
    case "git-mv":
      git(root, "mv", target, `${dirname(target) === "." ? "" : `${dirname(target)}/`}m${Math.floor(rnd() * 1000)}.txt`)
      break
    case "mv":
      renameSync(path, join(dirname(path), `r${Math.floor(rnd() * 1000)}.txt`))
      break
    case "chmod":
      chmodSync(path, lstatSync(path).mode & 0o100 ? 0o644 : 0o755)
      break
    case "symlink":
      unlinkSync(path)
      symlinkSync(pick(["a.txt", "nowhere", "sub/c.txt"]), path)
      break
    case "add":
      git(root, "add", "-A")
      break
    case "commit":
      git(root, "add", "-A")
      git(root, "commit", "-q", "--allow-empty", "-m", "step")
      break
    case "gc":
      git(root, "gc", "-q")
      break
    case "ignore":
      writeFileSync(join(root, ".gitignore"), pick(["", "*.log\n", "n*.txt\n"]))
      break
  }
}

const CONTENT = Array(30).fill("edit")
// Commits are weighted up so a staged rename or a type change (whose diff sections are left to git) does not linger.
const STRUCTURE = ["revert", "new", "delete", "git-mv", "mv", "chmod", "symlink", "add", "commit", "commit", "commit", "gc", "ignore"]

test("random edit sequences: the probed fingerprint equals git's at every step, and most content edits spawn no git", async () => {
  const root = repo()
  await settle()
  expect(await probed(root)).toBe((await truth(root))!)
  const steps: Step[] = []
  for (let i = 0; i < 200; i++) {
    const s = await step(root, [...CONTENT, ...STRUCTURE])
    if (!s.same) throw new Error(`step ${i} (${s.op}): the probed fingerprint differs from git's`)
    steps.push(s)
  }
  const edits = steps.filter((s) => s.op === "edit")
  const derived = edits.filter((s) => s.spawned === 0).length
  // Edits run git while the measured diff holds a rename or a type change (staged moves linger until a commit), after a structural
  // step whose probe was not kept, or past a probe's 20 calls; the rest are derived (about a third with this seed).
  expect(derived).toBeGreaterThan(edits.length / 5)
  // Every structural step that moves the repository beyond file contents runs git.
  for (const s of steps) if (["new", "git-mv", "mv", "add", "commit"].includes(s.op)) expect(s.spawned).toBeGreaterThan(0)
}, 120_000)

test("histogram (diff.algorithm in the repository config) is derived too", async () => {
  const root = repo((r) => git(r, "config", "diff.algorithm", "histogram"))
  await settle()
  await probed(root)
  let derived = 0
  for (let i = 0; i < 60; i++) {
    const s = await step(root, ["edit"])
    if (!s.same) throw new Error(`step ${i}: the probed fingerprint differs from git's`)
    if (s.spawned === 0) derived++
  }
  expect(derived).toBeGreaterThan(30)
}, 120_000)

/** After a kept probe, edits `rel` and returns how many git calls the probed measurement spawned; the answer must be git's. */
async function editSpawns(root: string, rel: string, content: string, cwd = root) {
  await probed(cwd)
  await settle()
  await probed(cwd)
  writeFileSync(log, "")
  writeFileSync(join(root, rel), content)
  const got = await probed(cwd)
  const spawned = spawns()
  expect(got).toBe((await truth(cwd))!)
  return spawned
}

test("a clean or smudge filter, text=auto and an eol attribute always run git; a plain file beside them is derived", async () => {
  const root = repo((r) => {
    writeFileSync(join(r, ".gitattributes"), "*.up filter=upper\n*.auto text=auto\n*.crlf eol=crlf\n")
    git(r, "config", "filter.upper.clean", "tr a-z A-Z")
    git(r, "config", "filter.upper.smudge", "cat")
    writeFileSync(join(r, "x.up"), "lower\n")
    writeFileSync(join(r, "y.auto"), "one\r\ntwo\r\n")
    writeFileSync(join(r, "z.crlf"), "one\ntwo\n")
  })
  await settle()
  expect(await editSpawns(root, "x.up", "lower case\n")).toBeGreaterThan(0)
  expect(await editSpawns(root, "y.auto", "one\r\ntwo\r\nthree\r\n")).toBeGreaterThan(0)
  expect(await editSpawns(root, "z.crlf", "one\ntwo\nthree\n")).toBeGreaterThan(0)
  expect(await editSpawns(root, "a.txt", "plain\n")).toBe(0)
  expect(await editSpawns(root, "sub/c.txt", "plain in sub\n", join(root, "sub"))).toBe(0)
  // An edit of .gitattributes itself changes how git reads every file: git.
  expect(await editSpawns(root, ".gitattributes", "*.up filter=upper\n")).toBeGreaterThan(0)
}, 120_000)

test("core.autocrlf on: CRLF files are left to git, at every step", async () => {
  const root = repo((r) => git(r, "config", "core.autocrlf", "true"))
  await settle()
  for (let i = 0; i < 12; i++) expect(await editSpawns(root, pick(["crlf.txt", "a.txt"]), text([pick(POOL), pick(POOL), "x"], "\r\n"))).toBeGreaterThan(0)
}, 120_000)

test("a mode change, a symlink and a submodule run git", async () => {
  const root = repo()
  symlinkSync("a.txt", join(root, "link"))
  git(root, "add", "link")
  git(root, "commit", "-q", "-m", "link")
  await settle()
  await probed(root)
  await settle()
  await probed(root)
  writeFileSync(log, "")
  chmodSync(join(root, "b.txt"), 0o755)
  expect(await probed(root)).toBe((await truth(root))!)
  expect(spawns()).toBeGreaterThan(0)
  await settle()
  await probed(root)
  await settle()
  await probed(root)
  writeFileSync(log, "")
  unlinkSync(join(root, "link"))
  symlinkSync("b.txt", join(root, "link"))
  expect(await probed(root)).toBe((await truth(root))!)
  expect(spawns()).toBeGreaterThan(0)
  // A superproject: its gitlink means no probe at all, so every call runs git.
  const sub = repo()
  const sup = repo()
  git(sup, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "mod")
  git(sup, "commit", "-q", "-m", "mod")
  await settle()
  expect(await editSpawns(sup, "a.txt", "super\n")).toBeGreaterThan(0)
  expect(await editSpawns(sup, "mod/a.txt", "inside\n")).toBeGreaterThan(0)
}, 120_000)

test("a file in a pack (deltas resolved) is derived with git's abbreviation", async () => {
  const root = repo()
  for (let i = 0; i < 6; i++) {
    writeFileSync(join(root, "a.txt"), mutate(readFileSync(join(root, "a.txt"), "utf8")))
    git(root, "commit", "-q", "-am", `c${i}`)
  }
  git(root, "gc", "-q", "--aggressive")
  expect(readdirSync(join(root, ".git", "objects", "pack")).some((f) => f.endsWith(".pack"))).toBe(true)
  await settle()
  expect(await editSpawns(root, "a.txt", mutate(readFileSync(join(root, "a.txt"), "utf8")))).toBe(0)
  expect(await editSpawns(root, "a.txt", `${readFileSync(join(root, "a.txt"), "utf8")}more\n`)).toBe(0)
}, 120_000)
