import { afterAll, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun, setStatus } from "../../src/engine/state"
import { onTurnEnd, type LoopHost, type SessionFacts } from "../../src/engine/turn-application"
import { DEFAULTS } from "../../src/server/app"
import { measuredFingerprint, type ProbeSlot, type TreeCache } from "../../src/util/git"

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
/** An uncached measurement: a fresh slot runs every git call and, like the tick's, never writes the index where a probe could stand. */
const truth = (cwd: string) => measuredFingerprint(cwd, base, { probe: {} })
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
    // T381: git measures the tree (its rev-parse and worktree listing may come from the process memo, which no probe slot reads).
    expect(readFileSync(log, "utf8")).toContain("diff HEAD --raw")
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

test("a measurement that builds a probe never refreshes the index, whatever diff.autoRefreshIndex says", async () => {
  const root = await repo()
  git(root, "config", "diff.autoRefreshIndex", "true")
  const clean = await truth(root)
  // Only the stat moves: git must not write the index for it, or the probe would move with every measurement.
  utimesSync(join(root, "a.txt"), new Date(), new Date(Date.now() + 5000))
  const before = statSync(join(root, ".git", "index"), { bigint: true })
  expect(await probed(root)).toBe(clean!)
  const after = statSync(join(root, ".git", "index"), { bigint: true })
  expect([after.ino, after.mtimeNs, after.size]).toEqual([before.ino, before.mtimeNs, before.size])
})

test("a user's diff.autoRefreshIndex=false with core.autocrlf=true: a touch of a CRLF file, then git add, is no progress", async () => {
  const root = await repo()
  git(root, "config", "diff.autoRefreshIndex", "false")
  git(root, "config", "core.autocrlf", "true")
  writeFileSync(join(root, "a.txt"), "aaaa\r\n")
  await settle()
  const slot: ProbeSlot = {}
  const first = await probed(root, slot)
  expect(await measuredFingerprint(root, env)).toBe(first!)
  const now = new Date()
  for (const step of [() => utimesSync(join(root, "a.txt"), now, new Date(Date.now() + 3000)), () => git(root, "add", "a.txt")]) {
    step()
    await settle()
    expect(await probed(root, slot)).toBe(first!)
    expect(await measuredFingerprint(root, env)).toBe(first!)
  }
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

test("a carriage return and a mode change in a plain repository are left to git; a plain file beside them is derived", async () => {
  const root = await repo()
  await expectSeen(root, () => writeFileSync(join(root, "a.txt"), "plain\n"), true, true)
  await settle()
  await expectSeen(root, () => writeFileSync(join(root, "a.txt"), "crlf\r\n"))
  await settle()
  await expectSeen(root, () => chmodSync(join(root, "sub", "b.txt"), 0o755))
})

// T342 review repros: where git's blob may differ from the raw bytes (or its mode from the stat's) the probe is unsupported, and the
// fingerprint moves with what git sees: writing the same content in another form, touch, git status and git add move nothing.
const conversions: [string, (root: string) => void, (root: string) => void][] = [
  ["core.autocrlf=input, saved as CRLF", (root) => git(root, "config", "core.autocrlf", "input"), (root) => writeFileSync(join(root, "a.txt"), "aaaa\r\n")],
  ["core.autocrlf=true", (root) => git(root, "config", "core.autocrlf", "true"), () => {}],
  ["eol=crlf", (root) => { writeFileSync(join(root, ".gitattributes"), "*.txt eol=crlf\n"); git(root, "add", ".gitattributes"); git(root, "commit", "-q", "-m", "eol") }, () => {}],
  ["a clean filter", (root) => {
    git(root, "config", "filter.up.clean", "tr a-z A-Z")
    git(root, "config", "filter.up.smudge", "cat")
    writeFileSync(join(root, ".gitattributes"), "*.txt filter=up\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "filter")
  }, () => {}],
  ["core.fileMode=false, +x", (root) => git(root, "config", "core.fileMode", "false"), (root) => chmodSync(join(root, "a.txt"), 0o755)],
]
for (const [name, setup, rewrite] of [...conversions, ["a sha256 repository", () => {}, () => {}] as (typeof conversions)[number]]) {
  test(`${name}: the probe is unsupported, and staging, touch and git status move nothing`, async () => {
    let root: string
    if (name.startsWith("a sha256")) {
      root = join(scratch, `sha${++n}`)
      git(scratch, "init", "-q", "-b", "main", "--object-format=sha256", root)
      writeFileSync(join(root, "a.txt"), "aaaa\n")
      git(root, "add", "-A")
      git(root, "commit", "-q", "-m", "init")
    } else root = await repo()
    setup(root)
    await settle()
    const slot: ProbeSlot = {}
    const fp = await probed(root, slot)
    expect(fp).toBe((await truth(root))!)
    expect(slot.unsupported).toBeDefined()
    expect(slot.probe).toBeUndefined()
    const now = new Date()
    const steps = [() => rewrite(root), () => utimesSync(join(root, "a.txt"), now, now), () => git(root, "status", "--porcelain"), () => git(root, "add", "-A")]
    for (const step of steps) {
      step()
      await settle()
      writeFileSync(log, "")
      expect(await probed(root, slot)).toBe(fp!)
      expect(await truth(root)).toBe(fp!)
      // Unsupported: git alone, no listings and no walk.
      expect(readFileSync(log, "utf8")).not.toMatch(/--stage|--ignored/)
    }
    writeFileSync(join(root, "a.txt"), "changed\n")
    expect(await probed(root, slot)).not.toBe(fp!)
  })
}

test("an attribute that converts nothing (-text, !eol, binary, a comment) keeps the probe", async () => {
  const root = await repo()
  writeFileSync(join(root, ".gitattributes"), "# no text conversion here, no eol either\nsub/** -text\n*.bin binary\n*.md !eol\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "attributes")
  await settle()
  const slot: ProbeSlot = {}
  await probed(root, slot)
  expect(slot.unsupported).toBeUndefined()
  await settle()
  await probed(root, slot)
  expect(slot.probe).toBeDefined()
  writeFileSync(log, "")
  expect(await probed(root, slot)).toBe((await truth(root))!)
  writeFileSync(log, "")
  expect(await probed(root, slot)).toBe(slot.fingerprint!)
  expect(spawns()).toBe(0)
})

test("a tracked path replaced by a fifo is never opened: git measures it, and the call returns", async () => {
  const root = await repo()
  const slot: ProbeSlot = {}
  await probed(root, slot)
  await settle()
  await probed(root, slot)
  rmSync(join(root, "a.txt"))
  expect(Bun.spawnSync(["mkfifo", join(root, "a.txt")]).exitCode).toBe(0)
  await settle()
  const fp = await probed(root, slot)
  expect(fp).toBe((await truth(root))!)
  await settle()
  expect(await probed(root, slot)).toBe(fp!)
}, 10000)

test("a file replaced in the root of a nested untracked repository moves its entry, and the probe sees it", async () => {
  const root = await repo()
  const nest = join(root, "nest")
  git(root, "init", "-q", nest)
  writeFileSync(join(nest, "f.txt"), "one\n")
  const slot: ProbeSlot = {}
  await probed(root, slot)
  await settle()
  const before = await probed(root, slot)
  await settle()
  writeFileSync(log, "")
  expect(await probed(root, slot)).toBe(before!)
  expect(spawns()).toBe(0)
  // An editor's atomic save: a temporary file renamed over the old one keeps the directory's names.
  writeFileSync(join(nest, "f.txt.tmp"), "two, longer\n")
  renameSync(join(nest, "f.txt.tmp"), join(nest, "f.txt"))
  const after = await probed(root, slot)
  expect(after).toBe((await truth(root))!)
  expect(after).not.toBe(before!)
})

test("over PROBE_MAX_PATHS, or on a symbolic branch ref, the probe is unsupported and later calls run git alone", async () => {
  const big = await repo()
  for (let i = 0; i < 4100; i++) writeFileSync(join(big, `f${i}.txt`), `${i}\n`)
  git(big, "add", "-A")
  git(big, "commit", "-q", "-m", "many")
  const alias = await repo()
  git(alias, "symbolic-ref", "refs/heads/alias", "refs/heads/main")
  git(alias, "symbolic-ref", "HEAD", "refs/heads/alias")
  for (const [root, reason] of [[big, /paths/], [alias, /symbolic/]] as const) {
    await settle()
    const slot: ProbeSlot = {}
    await probed(root, slot)
    expect(slot.unsupported).toMatch(reason)
    writeFileSync(log, "")
    expect(await probed(root, slot)).toBe((await truth(root))!)
    // The plain git path, as before T339: rev-parse, diff, ls-files, worktree list (T381: rev-parse and the listing may come from
    // the process memo).
    const calls = readFileSync(log, "utf8").split("\n").filter(Boolean)
    expect(calls.length).toBeLessThanOrEqual(4)
    expect(calls.filter((args) => /\bdiff HEAD\b|ls-files --others/.test(args))).toHaveLength(2)
    expect(readFileSync(log, "utf8")).not.toMatch(/--stage|--ignored/)
  }
}, 60000)

test("a submodule is its commit and whether it is dirty, as git's diff describes it, with no git call beyond the plain path", async () => {
  const root = await repo()
  const lib = join(scratch, `lib${n}`)
  git(scratch, "init", "-q", "-b", "main", lib)
  writeFileSync(join(lib, "l.txt"), "l\n")
  git(lib, "add", "-A")
  git(lib, "commit", "-q", "-m", "lib")
  git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "lib")
  git(root, "commit", "-q", "-m", "submodule")
  await settle()
  const clean = await probed(root)
  expect(slots.get(root)?.unsupported).toBe("a submodule")
  const tick = async () => {
    await settle()
    writeFileSync(log, "")
    const fp = await probed(root)
    expect(fp).toBe((await truth(root))!)
    const calls = readFileSync(log, "utf8").split("\n").filter(Boolean)
    expect(calls.length).toBeLessThanOrEqual(4)
    expect(calls.some((args) => /--submodule|--stage|--ignored/.test(args))).toBe(false)
    return fp
  }
  writeFileSync(join(root, "lib", "l.txt"), "dirty\n")
  const dirty = await tick()
  expect(dirty).not.toBe(clean!)
  // More edits inside a dirty submodule are no change to git's diff of it (before T339 too).
  writeFileSync(join(root, "lib", "l.txt"), "dirtier\n")
  expect(await tick()).toBe(dirty!)
  writeFileSync(join(root, "lib", "l.txt"), "l\n")
  expect(await tick()).toBe(clean!)
  git(join(root, "lib"), "commit", "-q", "--allow-empty", "-m", "one")
  const one = await tick()
  expect(one).not.toBe(clean!)
  git(join(root, "lib"), "commit", "-q", "--allow-empty", "-m", "two")
  const two = await tick()
  expect(two).not.toBe(one!)
  // After a new commit, the first edit in it is progress (git's diff of it says -dirty), as before T339.
  writeFileSync(join(root, "lib", "l.txt"), "edited\n")
  const edited = await tick()
  expect(edited).not.toBe(two!)
  // An untracked file inside a submodule is no change to git's diff of it.
  git(join(root, "lib"), "checkout", "-q", "--", ".")
  const back = await tick()
  writeFileSync(join(root, "lib", "untracked.txt"), "u\n")
  expect(await tick()).toBe(back!)
  // A submodule replaced by a file, then an edit of that file.
  rmSync(join(root, "lib"), { recursive: true, force: true })
  writeFileSync(join(root, "lib"), "a file\n")
  const file = await tick()
  expect(file).not.toBe(back!)
  writeFileSync(join(root, "lib"), "another file\n")
  expect(await tick()).not.toBe(file!)
})

// T342 review round 3: wherever git converts, however it is configured, a stat-only change (a touch, git status, git add of the same
// content) and a CRLF save that converts to HEAD's content move nothing, from the run's first tick on.
async function noFalseProgress(root: string, file: string, environment: Record<string, string | undefined> = env) {
  const slot: ProbeSlot = {}
  const measure = async () => {
    const fp = await measuredFingerprint(root, environment, { probe: slot })
    slot.fingerprint = fp
    return fp
  }
  // A new file, then the CRLF save, before the run's first tick.
  writeFileSync(join(root, `new${n}.txt`), "new\n")
  writeFileSync(file, "aaaa\r\n")
  await settle()
  const first = await measure()
  expect(first).toBe((await measuredFingerprint(root, environment))!)
  // Unsupported, or (with GIT_CONFIG_SYSTEM) no probe at all.
  expect(slot.probe).toBeUndefined()
  const now = new Date()
  const dir = dirname(file)
  // The user's own git, under the same settings.
  const run = (...args: string[]) => expect(Bun.spawnSync([real, ...args], { cwd: dir, env: { ...base, GIT_CONFIG_SYSTEM: environment.GIT_CONFIG_SYSTEM } }).exitCode).toBe(0)
  for (const step of [() => utimesSync(file, now, now), () => run("status", "--porcelain"), () => run("add", "--", basename(file)), () => utimesSync(file, now, new Date(Date.now() + 2000))]) {
    step()
    await settle()
    expect(await measure()).toBe(first!)
  }
  writeFileSync(file, "changed\r\n")
  expect(await measure()).not.toBe(first!)
}

test("(a) core.autocrlf on the section header line", async () => {
  const root = await repo()
  writeFileSync(join(root, ".git", "config"), `${readFileSync(join(root, ".git", "config"), "utf8")}[core] autocrlf = true\n`)
  await noFalseProgress(root, join(root, "a.txt"))
})

test("(b) eol=crlf attributes in a linked worktree", async () => {
  const root = await repo()
  const tree = join(scratch, `wt${n}`)
  git(root, "worktree", "add", "-q", "-b", `side${n}`, tree)
  writeFileSync(join(tree, ".gitattributes"), "*.txt eol=crlf\n")
  await noFalseProgress(tree, join(tree, "a.txt"))
  // Measured from the main worktree, the linked one's state is part of the fingerprint too.
  await noFalseProgress(root, join(tree, "sub", "b.txt"))
})

test("(c) a submodule or a symbolic branch ref, with core.autocrlf", async () => {
  const root = await repo()
  const lib = join(scratch, `lib${n}`)
  git(scratch, "init", "-q", "-b", "main", lib)
  writeFileSync(join(lib, "l.txt"), "l\n")
  git(lib, "add", "-A")
  git(lib, "commit", "-q", "-m", "lib")
  git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "lib")
  git(root, "commit", "-q", "-m", "submodule")
  git(root, "config", "core.autocrlf", "true")
  await noFalseProgress(root, join(root, "a.txt"))
  const alias = await repo()
  git(alias, "symbolic-ref", "refs/heads/alias", "refs/heads/main")
  git(alias, "symbolic-ref", "HEAD", "refs/heads/alias")
  git(alias, "config", "core.autocrlf", "input")
  await noFalseProgress(alias, join(alias, "a.txt"))
})

test("(d) core.autocrlf in the system gitconfig, and eol=crlf attributes deleted from the tree but still in the index", async () => {
  const root = await repo()
  const system = join(scratch, `system${n}`)
  writeFileSync(system, "[core]\n\tautocrlf = true\n")
  await noFalseProgress(root, join(root, "a.txt"), { ...env, GIT_CONFIG_SYSTEM: system })
  const other = await repo()
  writeFileSync(join(other, ".gitattributes"), "*.txt eol=crlf\n")
  git(other, "add", ".gitattributes")
  git(other, "commit", "-q", "-m", "attributes")
  rmSync(join(other, ".gitattributes"))
  await noFalseProgress(other, join(other, "a.txt"))
})

test("an in-place edit of an ignored .gitignore is seen", async () => {
  const root = await repo()
  writeFileSync(join(root, ".gitignore"), "sub/.gitignore\n")
  git(root, "add", ".gitignore")
  git(root, "commit", "-q", "-m", "ignore")
  writeFileSync(join(root, "sub", ".gitignore"), "x.dat\n")
  writeFileSync(join(root, "sub", "x.dat"), "dat\n")
  await expectSeen(root, () => writeFileSync(join(root, "sub", ".gitignore"), "y.dat\n"))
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

test("T349/T379 round 2: a moved worktree is read ahead of rotation while half the read budget stays reserved for oldest-first rotation", async () => {
  const root = await repo()
  const trees = Array.from({ length: 12 }, (_, i) => join(scratch, `moved-${n}-${i}`))
  for (const [i, tree] of trees.entries()) {
    git(root, "worktree", "add", "-q", "-b", `m${i}`, tree)
    // An untracked file keeps each tree on the per-tree git path so the tiny deadline splits the first 8 reads from the rest.
    writeFileSync(join(tree, "dirty.txt"), "x\n")
  }
  const linked = trees.map((tree) => realpathSync(tree))
  const cache: TreeCache = {}
  await measuredFingerprint(root, env, { cache })
  // All caches are dated "now + 5s" so every untouched tree's signals look old; only the touched tree's index moves past it.
  const future = Date.now() + 5000
  for (const tree of linked) cache[tree]!.at = future
  // The touched tree is last in listing order, outside the first 8 of strict rotation; moved priority must bring it into the first 8.
  const touched = linked[11]!
  const gitDir = git(touched, "rev-parse", "--absolute-git-dir")
  utimesSync(join(gitDir, "index"), new Date(future + 5000), new Date(future + 5000))
  await measuredFingerprint(root, env, { cache, deadlineAt: Date.now() + 1 })
  expect(cache[touched]!.at).not.toBe(future)
  expect(cache[touched]!.at).toBeLessThanOrEqual(Date.now())
})

test("T349/T379 round 2: constantly moving signals do not starve the least-recently-read rotation", async () => {
  const root = await repo()
  const trees = Array.from({ length: 16 }, (_, i) => join(scratch, `starve-${n}-${i}`))
  for (const [i, tree] of trees.entries()) git(root, "worktree", "add", "-q", "-b", `s${i}`, tree)
  const linked = trees.map((tree) => realpathSync(tree))
  const cache: TreeCache = {}
  await measuredFingerprint(root, env, { cache })
  const touched = linked[15]!
  writeFileSync(join(touched, "a.txt"), "edited in place\n")
  let seen = 0
  for (let turn = 1; turn <= 4 && !seen; turn++) {
    for (let i = 0; i < 8; i++) {
      const gitDir = git(linked[i]!, "rev-parse", "--absolute-git-dir")
      utimesSync(join(gitDir, "index"), new Date(), new Date(Date.now() + 3600e3))
    }
    await measuredFingerprint(root, env, { cache, deadlineAt: 0, onReading: (r) => { if (r.moved.includes(touched)) seen = turn } })
  }
  expect(seen).toBeGreaterThan(0)
  expect(seen).toBeLessThanOrEqual(2)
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
