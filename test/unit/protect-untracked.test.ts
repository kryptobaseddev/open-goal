import { afterAll, expect, test } from "bun:test"
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { lockOf, parseContract } from "../../src/contract/parse"
import { initialRun } from "../../src/engine/state"
import { verifyClaim } from "../../src/verify/pipeline"

// T448: untracked files that were there before a run started (cleo init's under .cleo, say) are no change of that run, so a protect
// of .cleo/** no longer fails every claim. One created or changed after the start still fails, also with its mtime set back.

const root = realpathSync(mkdtempSync(join(tmpdir(), "ocg-t448-")))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const git = (...args: string[]) => {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@invalid", ...args], { cwd: root })
  if (r.exitCode !== 0) throw new Error(r.stderr.toString())
  return r.stdout.toString().trim()
}
const TEXT = `schema: goal/v1
id: g
title: g
intent: x
outcome: status.txt exists
non_goals: [z]
protect:
  - .cleo/**
  - oracle.txt
criteria:
  - {id: C1, statement: s, check: {kind: file, path: status.txt}}
`
const contract = parseContract(TEXT, { slug: "g", decisions: [] }).contract!
git("init", "-q", "-b", "main")
writeFileSync(join(root, "oracle.txt"), "v1\n")
git("add", "-A")
git("commit", "-q", "-m", "base")
// What cleo init leaves: untracked files under .cleo, written before the run starts.
mkdirSync(join(root, ".cleo", "logs"), { recursive: true })
writeFileSync(join(root, ".cleo", "config.json"), "{}\n")
writeFileSync(join(root, ".cleo", "logs", "init.txt"), "init\n")
await Bun.sleep(20)
const state = initialRun(contract, { sessionID: "s", runId: "r1", lock: lockOf(TEXT), now: Date.now(), commit: git("rev-parse", "HEAD") })
await Bun.sleep(20)
const integrity = async () => (await verifyClaim(contract, state, { root, contractText: TEXT, shell: async () => ({ exit: 0, stdout: "", stderr: "", ms: 1, timedOut: false }) })).integrity
writeFileSync(join(root, "status.txt"), "done\n")

test("an untracked protected file last changed before the run started does not fail verification", async () => {
  expect(await integrity()).toEqual([])
})

test("one created after the start fails, also with its mtime set back before the start", async () => {
  const late = join(root, ".cleo", "late.json")
  writeFileSync(late, "{}\n")
  expect(await integrity()).toEqual([expect.stringContaining("protected paths were modified: .cleo/late.json.")])
  const before = (state.createdAt - 60_000) / 1000
  utimesSync(late, before, before)
  expect(await integrity()).toEqual([expect.stringContaining("protected paths were modified: .cleo/late.json.")])
  rmSync(late)
  expect(await integrity()).toEqual([])
})

test("one that was there before but changed after the start fails, also with its mtime set back", async () => {
  const log = join(root, ".cleo", "logs", "init.txt")
  appendFileSync(log, "more\n")
  expect(await integrity()).toEqual([expect.stringContaining("protected paths were modified: .cleo/logs/init.txt.")])
  const before = (state.createdAt - 60_000) / 1000
  utimesSync(log, before, before)
  expect(await integrity()).toEqual([expect.stringContaining("protected paths were modified: .cleo/logs/init.txt.")])
})

test("a tracked protected file changed after the start still fails, whatever its times", async () => {
  rmSync(join(root, ".cleo", "logs", "init.txt"))
  writeFileSync(join(root, "oracle.txt"), "v2\n")
  const before = (state.createdAt - 60_000) / 1000
  utimesSync(join(root, "oracle.txt"), before, before)
  expect(await integrity()).toEqual([expect.stringContaining("protected paths were modified: oracle.txt.")])
})

test("a split or combine measures from its oldest source's start: a file made before the move is no file that was there before", async () => {
  const made = join(root, ".cleo", "before-split.json")
  writeFileSync(made, "{}\n")
  await Bun.sleep(20)
  const moved = { ...state, createdAt: Date.now(), base: { ...state.base, startedAt: state.createdAt } }
  const integrityOf = async (s: typeof state) => (await verifyClaim(contract, s, { root, contractText: TEXT, shell: async () => ({ exit: 0, stdout: "", stderr: "", ms: 1, timedOut: false }) })).integrity
  expect(await integrityOf(moved)).toEqual([expect.stringContaining("protected paths were modified: .cleo/before-split.json")])
  // without the carried start the move's own time would excuse it
  expect(await integrityOf({ ...moved, base: { commit: state.base.commit } })).toEqual([expect.stringContaining("protected paths were modified: oracle.txt.")])
  rmSync(made)
})

test("a tracked file taken out of git with rm --cached is judged as a tracked file, with its old times", async () => {
  git("checkout", "-q", "--", "oracle.txt")
  const before = (state.createdAt - 60_000) / 1000
  utimesSync(join(root, "oracle.txt"), before, before)
  expect(await integrity()).toEqual([])
  git("rm", "-q", "--cached", "oracle.txt")
  expect(await integrity()).toEqual([expect.stringContaining("protected paths were modified: oracle.txt.")])
})
