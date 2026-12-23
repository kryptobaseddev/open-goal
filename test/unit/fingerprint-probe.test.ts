import { afterAll, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun, setStatus } from "../../src/engine/state"
import { onTurnEnd, type LoopHost, type SessionFacts } from "../../src/engine/turn-application"
import { DEFAULTS } from "../../src/server/app"
import { measuredFingerprint, type ProbeSlot } from "../../src/util/git"

// T339: measuredFingerprint with `probe` (the tick's advance check, which passes the run) returns the last fingerprint without spawning
// git when a stat probe of the paths that decide it reads the same; T342: when only tracked files of its own tree moved, it derives the
// fingerprint from their bytes, also without git. Any other change, or a probe it cannot read, runs git. Without it (onTurnEnd and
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
/** The tick's call: the run (a slot per directory here) keeps the probe and the fingerprint it recorded. */
const slots = new Map<string, ProbeSlot>()
const probed = async (cwd: string, slot = slots.get(cwd) ?? {}) => {
  slots.set(cwd, slot)
  const fp = await measuredFingerprint(cwd, env, { probe: slot })
  slot.fingerprint = fp
  return fp
}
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

/** Measures until a call is a probe hit (no spawn, the same answer), changes the repository, then expects the next call to run git (or,
 *  with `derived`, not to) and to agree with an uncached measurement. */
async function expectSeen(root: string, change: () => void | Promise<void>, moved = true, derived = false) {
  // A measurement may refresh the index (a file whose stat moved but not its content), which leaves that probe racy: settle once.
  await probed(root)
  await settle()
  const before = await probed(root)
  expect(before).toMatch(/^[0-9a-f]{20}$/)
  expect(before).toBe((await truth(root))!)
  writeFileSync(log, "")
  expect(await probed(root)).toBe(before!)
  expect(spawns()).toBe(0)
  await change()
  const after = await probed(root)
  if (derived) expect(spawns()).toBe(0)
  else expect(spawns()).toBeGreaterThan(0)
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

test("an unstaged same-size edit is derived without git, with its mtime moved and with its mtime put back", async () => {
  const root = await repo()
  await expectSeen(root, () => writeFileSync(join(root, "sub", "b.txt"), "BBBB\n"), true, true)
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
  }, true, true)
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
  await measuredFingerprint(root, moved, { probe: {} })
  const spawned = spawns()
  await measuredFingerprint(root, moved, { probe: {} })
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
  const turnSlot: ProbeSlot = {}
  try {
    const fp = await measuredFingerprint(root, undefined, { probe: turnSlot })
    turnSlot.fingerprint = fp
    await settle()
    // A probe the first call could not keep (racy) is rebuilt here.
    await measuredFingerprint(root, undefined, { probe: turnSlot })
    await settle()
    writeFileSync(log, "")
    expect(await measuredFingerprint(root, undefined, { probe: turnSlot })).toBe(fp!)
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

test("random edit sequences: the probed fingerprint equals git's at every step, and most content edits spawn no git", async () => {
  // T342: the lean definition lives in src/util/git.ts alone; T341's in-process diff module is gone.
  expect(existsSync(join(import.meta.dir, "..", "..", "src", "util", "git-inprocess.ts"))).toBe(false)
  const root = await repo()
  const files = ["a.txt", "sub/b.txt", "sub/c.txt", "d.txt"]
  for (const f of files.slice(2)) writeFileSync(join(root, f), `${f}\n`)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "more")
  const committed = new Map(files.map((f) => [f, readFileSync(join(root, f), "utf8")]))
  let seed = 342
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31
    return seed % n
  }
  await probed(root)
  await settle()
  await probed(root)
  let edits = 0
  let derived = 0
  for (let step = 0; step < 80; step++) {
    const rel = files[rand(files.length)]!
    const path = join(root, rel)
    const op = rand(10)
    // 0-4: a content edit of a tracked file (new bytes, its committed bytes back, an atomic replace, one byte more, the same bytes again).
    if (op === 0) writeFileSync(path, `edit ${step}\n`)
    else if (op === 1) writeFileSync(path, committed.get(rel)!)
    else if (op === 2) {
      writeFileSync(`${path}.tmp`, `atomic ${step}\n`)
      renameSync(`${path}.tmp`, path)
    } else if (op === 3) writeFileSync(path, `${existsSync(path) ? readFileSync(path, "utf8") : ""}x`)
    else if (op === 4) writeFileSync(path, existsSync(path) ? readFileSync(path) : "")
    // 5-9: everything else, which git judges: staging, an untracked file added or removed, a mode change, a deletion.
    else if (op === 5) git(root, "add", "-A")
    else if (op === 6) writeFileSync(join(root, `u${rand(3)}.txt`), `${step}\n`)
    else if (op === 7) rmSync(join(root, `u${rand(3)}.txt`), { force: true })
    else if (op === 8) existsSync(path) && chmodSync(path, rand(2) ? 0o755 : 0o644)
    else rmSync(path, { force: true })
    if (op > 4 || rand(2)) await settle()
    writeFileSync(log, "")
    const fp = await probed(root)
    const spawned = spawns()
    expect(fp).toBe((await truth(root))!)
    if (op <= 4) {
      edits++
      if (!spawned) derived++
    }
  }
  expect(edits).toBeGreaterThan(20)
  expect(derived).toBeGreaterThan(edits / 3)
}, 60000)

test("staging an edit is not progress, and staging it then putting the file back is no change at all", async () => {
  const root = await repo()
  const clean = await truth(root)
  writeFileSync(join(root, "a.txt"), "staged\n")
  await settle()
  const edited = await probed(root)
  expect(edited).not.toBe(clean!)
  git(root, "add", "a.txt")
  await settle()
  expect(await probed(root)).toBe(edited!)
  expect(await truth(root)).toBe(edited!)
  writeFileSync(join(root, "a.txt"), "aaaa\n")
  await settle()
  expect(await probed(root)).toBe(clean!)
  expect(await truth(root)).toBe(clean!)
})

test("a measurement never refreshes the index, whatever diff.autoRefreshIndex says", async () => {
  const root = await repo()
  git(root, "config", "diff.autoRefreshIndex", "true")
  const clean = await truth(root)
  // Only the stat moves: git must not write the index for it, or the probe would move with every measurement.
  utimesSync(join(root, "a.txt"), new Date(), new Date(Date.now() + 5000))
  const before = statSync(join(root, ".git", "index"), { bigint: true })
  expect(await truth(root)).toBe(clean!)
  expect(await probed(root)).toBe(clean!)
  const after = statSync(join(root, ".git", "index"), { bigint: true })
  expect([after.ino, after.mtimeNs, after.size]).toEqual([before.ino, before.mtimeNs, before.size])
})

test("an unreadable tracked file is left to git, which still answers", async () => {
  const root = await repo()
  await probed(root)
  await settle()
  await probed(root)
  writeFileSync(join(root, "a.txt"), "secret\n")
  chmodSync(join(root, "a.txt"), 0o000)
  try {
    writeFileSync(log, "")
    const fp = await probed(root)
    expect(spawns()).toBeGreaterThan(0)
    expect(fp).toMatch(/^[0-9a-f]{20}$/)
    expect(fp).toBe((await truth(root))!)
  } finally {
    chmodSync(join(root, "a.txt"), 0o644)
  }
  expect(await probed(root)).toBe((await truth(root))!)
})

test("a filter attribute, a carriage return and a mode change are left to git; a plain file beside them is derived", async () => {
  const root = await repo()
  writeFileSync(join(root, ".gitattributes"), "*.up filter=up\n")
  git(root, "config", "filter.up.clean", "tr a-z A-Z")
  git(root, "config", "filter.up.smudge", "cat")
  writeFileSync(join(root, "x.up"), "LOUD\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "attributes")
  await settle()
  await expectSeen(root, () => writeFileSync(join(root, "x.up"), "QUIET\n"))
  await settle()
  // Raw bytes that move while the clean form does not are no change to git, and so to the probe.
  await expectSeen(root, () => writeFileSync(join(root, "x.up"), "quiet\n"), false)
  await settle()
  await expectSeen(root, () => writeFileSync(join(root, "a.txt"), "plain\n"), true, true)
  await settle()
  await expectSeen(root, () => writeFileSync(join(root, "a.txt"), "crlf\r\n"))
  await settle()
  await expectSeen(root, () => chmodSync(join(root, "sub", "b.txt"), 0o755))
})

test("a submodule is measured by git, with diff.autoRefreshIndex pinned, and never probed", async () => {
  const root = await repo()
  const lib = join(scratch, `lib${n}`)
  git(scratch, "init", "-q", "-b", "main", lib)
  writeFileSync(join(lib, "l.txt"), "l\n")
  git(lib, "add", "-A")
  git(lib, "commit", "-q", "-m", "lib")
  git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "lib")
  git(root, "commit", "-q", "-m", "submodule")
  writeFileSync(join(root, "lib", "l.txt"), "dirty\n")
  await settle()
  writeFileSync(log, "")
  const fp = await probed(root)
  expect(fp).toBe((await truth(root))!)
  expect(readFileSync(log, "utf8")).toContain("-c diff.autoRefreshIndex=false diff HEAD --no-color -- :(top)lib")
  await settle()
  writeFileSync(log, "")
  expect(await probed(root)).toBe(fp!)
  expect(spawns()).toBeGreaterThan(0)
  writeFileSync(join(root, "lib", "l.txt"), "l\n")
  expect(await probed(root)).not.toBe(fp!)
})

test("a miss measures with git alone and names HEAD from the probe's git directory; a loose ref only, else rev-parse", async () => {
  const root = await repo()
  const slot: ProbeSlot = {}
  await probed(root, slot)
  await settle()
  await probed(root, slot)
  expect(slot.probe).toBeDefined()
  const steps: [string, () => void, boolean][] = [
    ["new file", () => writeFileSync(join(root, "sub", `n${n}.txt`), "n\n"), false],
    ["commit", () => git(root, "commit", "-q", "--allow-empty", "-m", "c"), false],
    ["branch switch", () => git(root, "checkout", "-q", "-b", `b${n}`), false],
    ["detached HEAD", () => git(root, "checkout", "-q", "--detach"), false],
    // A packed ref (no loose one): rev-parse answers.
    ["packed ref", () => { git(root, "checkout", "-q", "main"); git(root, "pack-refs", "--all") }, true],
  ]
  for (const [, change, revParse] of steps) {
    change()
    await settle()
    writeFileSync(log, "")
    const fp = await probed(root, slot)
    const spawned = readFileSync(log, "utf8")
    expect(fp).toBe((await truth(root))!)
    expect(spawned.includes("rev-parse")).toBe(revParse)
    // Each miss leaves the probe aside; the next call rebuilds it (no turns: no wait).
    await settle()
    await probed(root, slot)
    expect(slot.probe?.fp).toBe(slot.fingerprint!)
  }
})

test("a probe that misses before it is used delays the next rebuild 1, 2, 4, then 8 turns", async () => {
  const root = await repo()
  const slot: ProbeSlot = { turn: 1 }
  await probed(root, slot)
  await settle()
  const rebuilds: number[] = []
  for (let turn = 2; turn <= 30; turn++) {
    slot.turn = turn
    writeFileSync(join(root, `f${turn}.txt`), "x\n")
    await settle()
    writeFileSync(log, "")
    expect(await probed(root, slot)).toBe((await truth(root))!)
    // Every turn adds a file, so a probe left after the call was built by it.
    if (slot.probe) rebuilds.push(turn)
  }
  // Each probe misses on the turn after it was built, never used: the next rebuild waits 1, 2, 4, then 8 turns.
  expect(rebuilds).toEqual([4, 8, 14, 24])
})
