import { afterAll, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun, type RunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"
import { measuredFingerprint, parseProbe } from "../../src/util/git"

// T342: the tick keeps its stat probe in probe.json beside run.json (which never carries it), so a fresh tick process (`ocg tick`, `cleo hook stop`) on an unchanged worktree, or
// one where only tracked files' contents changed, spawns no git; a new file or a branch switch runs git, and a probe that missed is
// rebuilt by the next tick, not the one that missed. Each tick here is a new bun process with a logging git stub first on its PATH.

const scratch = mkdtempSync(join(tmpdir(), "ocgoal-tick-fresh-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))
const real = Bun.which("git")!
const bin = join(scratch, "bin")
const log = join(scratch, "git.log")
mkdirSync(bin)
writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${real}' "$@"\n`)
chmodSync(join(bin, "git"), 0o755)
const { OCGOAL_CLEO_BIN: _a, CLEO_GOAL_TICK_DEADLINE_MS: _b, CLEO_GOAL_TICK_TIMEOUT_MS: _c, GIT_DIR: _d, ...host } = process.env
const base = { ...host, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", CLEO_HOOK_PROVIDER: "claude-code" }
const env = { ...base, PATH: `${bin}:${process.env.PATH}` }
const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync([real, ...args], { cwd, env: base, stdout: "pipe", stderr: "pipe" })
  if (r.exitCode) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`)
}
const settle = () => Bun.sleep(120)

const SLUG = "demo"
const CONTRACT = `schema: goal/v1\nid: ${SLUG}\ntitle: Goal ${SLUG}\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: f}\nbudget: {turns: 100}\n`
const root = join(scratch, "repo")
mkdirSync(join(root, "src"), { recursive: true })
writeFileSync(join(root, "src", "a.ts"), "export const a = 1\n")
writeFileSync(join(root, "README.md"), "# r\n")
git(root, "init", "-q", "-b", "main")
git(root, "add", ".")
git(root, "commit", "-qm", "seed")
git(root, "branch", "other")
const store = new Store(root)
mkdirSync(store.dir(SLUG), { recursive: true })
writeFileSync(store.contractPath(SLUG), CONTRACT)
const parsed = parseContract(CONTRACT, { slug: SLUG })
const run: RunState = initialRun(parsed.contract!, { sessionID: "ses_fresh", runId: "r1", lock: parsed.lock, now: Date.now() })
run.turn = 1
store.writeRun(run)
store.ledger(SLUG, { type: "start", runId: run.runId })
const runJson = () => {
  const text = readFileSync(join(store.dir(SLUG), "run.json"), "utf8")
  expect(text).not.toContain('"probe"')
  return JSON.parse(text) as RunState
}
const probeFile = (name = "probe.json") => {
  const path = join(store.dir(SLUG), name)
  return existsSync(path) ? parseProbe(readFileSync(path, "utf8")) : undefined
}

const script = join(scratch, "tick.ts")
writeFileSync(script, `import { runTick } from ${JSON.stringify(join(import.meta.dir, "..", "..", "src", "cli", "tick"))}\nconst out = await runTick(process.argv[2]!, { projectRoot: process.argv[3]! })\nprocess.stdout.write(out.stdout)\n`)
const stop = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_fresh" })

/** One tick in a new process: its stdout and every git it spawned. */
function freshTick(): { stdout: string; git: string[] } {
  writeFileSync(log, "")
  const r = Bun.spawnSync([process.execPath, script, stop, root], { cwd: root, env, stdout: "pipe", stderr: "pipe" })
  if (r.exitCode) throw new Error(`tick exited ${r.exitCode}: ${r.stderr.toString()}`)
  return { stdout: r.stdout.toString(), git: readFileSync(log, "utf8").split("\n").filter(Boolean) }
}

test("a fresh tick process answers from the probe in probe.json: no git when unchanged or only contents changed", async () => {
  await settle()
  const first = freshTick()
  expect(first.stdout).toContain('"decision":"block"')
  expect(first.git.length).toBeGreaterThan(0)
  const kept = runJson()
  expect(probeFile()?.fp).toBe(kept.fingerprint!)
  expect(kept.fingerprint).toBe((await measuredFingerprint(root, base))!)

  await settle()
  const unchanged = freshTick()
  expect(unchanged.git).toEqual([])
  expect(runJson().fingerprint).toBe(kept.fingerprint!)
  expect(runJson().counters.noProgress).toBe(kept.counters.noProgress + 1)

  writeFileSync(join(root, "src", "a.ts"), "export const a = 2\n")
  await settle()
  const edited = freshTick()
  expect(edited.git).toEqual([])
  const afterEdit = runJson()
  expect(afterEdit.fingerprint).toBe((await measuredFingerprint(root, base))!)
  expect(afterEdit.fingerprint).not.toBe(kept.fingerprint!)
  expect(afterEdit.counters.noProgress).toBe(0)

  writeFileSync(join(root, "src", "b.ts"), "export const b = 1\n")
  await settle()
  const added = freshTick()
  // The miss measures with git alone: no tracked listing, no probe; the probe that missed is kept aside for the rebuild's hints.
  expect(added.git.length).toBeGreaterThan(0)
  expect(added.git.some((args) => args.includes("--stage"))).toBe(false)
  expect(runJson().fingerprint).toBe((await measuredFingerprint(root, base))!)
  expect(probeFile()).toBeUndefined()
  expect(probeFile("probe.stale.json")?.fp).toBe(afterEdit.fingerprint!)

  // The edits ride along: only HEAD moves.
  git(root, "checkout", "-q", "other")
  git(root, "commit", "-q", "--allow-empty", "-m", "other")
  await settle()
  const switched = freshTick()
  expect(switched.git.length).toBeGreaterThan(0)
  expect(runJson().fingerprint).toBe((await measuredFingerprint(root, base))!)
  // The tick after a miss rebuilds the probe.
  expect(probeFile()?.fp).toBe(runJson().fingerprint!)
  expect(probeFile("probe.stale.json")).toBeUndefined()
  await settle()
  expect(freshTick().git).toEqual([])

  // The probe is a cache of this checkout's run: it does not travel into the archive.
  store.archive(SLUG)
  expect(existsSync(join(store.archivedPath(SLUG), "run.json"))).toBe(true)
  expect(existsSync(join(store.archivedPath(SLUG), "probe.json"))).toBe(false)
}, 60000)

test("a repository the probe cannot stand in for is recorded for the run in probe.state.json: later ticks run the plain 4 git calls", async () => {
  // A symbolic branch ref (HEAD -> alias -> main) is one; this runs after the archive above, in a new run.
  git(root, "checkout", "-q", "main")
  git(root, "symbolic-ref", "refs/heads/alias", "refs/heads/main")
  git(root, "symbolic-ref", "HEAD", "refs/heads/alias")
  mkdirSync(store.dir(SLUG), { recursive: true })
  writeFileSync(store.contractPath(SLUG), CONTRACT)
  const next: RunState = initialRun(parsed.contract!, { sessionID: "ses_fresh", runId: "r2", lock: parsed.lock, now: Date.now() })
  next.turn = 1
  store.writeRun(next)
  store.ledger(SLUG, { type: "start", runId: next.runId })
  await settle()
  freshTick()
  expect(JSON.parse(readFileSync(join(store.dir(SLUG), "probe.state.json"), "utf8"))).toEqual({ unsupported: "a symbolic branch ref", run: "r2" })
  expect(probeFile()).toBeUndefined()
  for (let i = 0; i < 2; i++) {
    await settle()
    const tick = freshTick()
    expect(tick.git.length).toBe(4)
    expect(tick.git.some((args) => /--stage|--ignored/.test(args))).toBe(false)
    expect(runJson().fingerprint).toBe((await measuredFingerprint(root, base))!)
  }
  // The record is the run's: another run measures afresh.
  expect(store.readProbe(SLUG, "r2")).toEqual({ unsupported: "a symbolic branch ref" })
  expect(store.readProbe(SLUG, "r3").unsupported).toBeUndefined()
}, 60000)
