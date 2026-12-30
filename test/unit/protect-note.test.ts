import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { lockOf, parseContract } from "../../src/contract/parse"
import { OPENCODE_ADAPTER } from "../../src/engine/harness"
import { initialRun } from "../../src/engine/state"
import { GoalApp } from "../../src/server/app"
import { isProtected } from "../../src/util/git"
import { verifyClaim } from "../../src/verify/pipeline"
import { fakeHost } from "./fake-host"

// T432: "- oracle.txt: do not touch" stood in the brief as protected, but every guard took the whole text as a path pattern, which matches
// no file. The path before the colon is guarded. The GitHub proof's side is in github-proof.test.ts.

const root = realpathSync(mkdtempSync(join(tmpdir(), "ocg-t432-")))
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
  - oracle.txt: the owner's answer, do not touch
  - ./docs/**: "written by the owner: all of it"
  - plain.txt
criteria:
  - {id: C1, statement: s, check: {kind: file, path: status.txt}}
`
const contract = parseContract(TEXT, { slug: "g", decisions: [] }).contract!
const FILES = ["oracle.txt", "docs/a/b.md", "plain.txt", "status.txt", "oracle.txt.bak"]

test("the path before the colon is protected; an entry without a note matches what it did", () => {
  expect(FILES.filter((file) => isProtected(file, contract.protect))).toEqual(["oracle.txt", "docs/a/b.md", "plain.txt"])
  expect(isProtected("a:b", ["a:b"])).toBe(true)
  expect(isProtected("a", ["a:b"])).toBe(false)
  expect(isProtected("a: b", ["a: b"])).toBe(true)
  expect(isProtected("a", [])).toBe(false)
})

test("the edit guard refuses it", async () => {
  const hooks = new Map<string, (event: unknown) => Promise<void>>()
  const host = fakeHost({ location: { directory: root }, options: {} })
  host.hooks.tool.hook = (async (name: string, run: (event: unknown) => Promise<void>) => void hooks.set(name, run)) as never
  const app = new GoalApp(OPENCODE_ADAPTER, host) as unknown as { registerHooks: () => Promise<void>; beginTurn: () => Promise<void>; heldRuns: () => unknown[]; contractOf: () => unknown }
  const state = initialRun(contract, { sessionID: "s", runId: "r1", lock: lockOf(TEXT), now: 1 })
  app.beginTurn = async () => {}
  app.heldRuns = () => [state]
  app.contractOf = () => contract
  await app.registerHooks()
  const refused = async (path: string) => {
    try {
      await hooks.get("execute.before")!({ sessionID: "s", tool: "write", input: { path: join(root, path) } })
      return false
    } catch (error) {
      expect(String(error)).toContain("protected by the goal contract")
      return true
    }
  }
  const result: string[] = []
  for (const file of FILES) if (await refused(file)) result.push(file)
  expect(result).toEqual(["oracle.txt", "docs/a/b.md", "plain.txt"])
})

test("verification finds a change to it", async () => {
  git("init", "-q", "-b", "main")
  mkdirSync(join(root, "docs", "a"), { recursive: true })
  for (const file of FILES) writeFileSync(join(root, file), "v1\n")
  git("add", "-A")
  git("commit", "-q", "-m", "base")
  const state = initialRun(contract, { sessionID: "s", runId: "r1", lock: lockOf(TEXT), now: 1, commit: git("rev-parse", "HEAD") })
  const integrity = async () => (await verifyClaim(contract, state, { root, contractText: TEXT, shell: async () => ({ exit: 0, stdout: "", stderr: "", ms: 1, timedOut: false }) })).integrity
  writeFileSync(join(root, "status.txt"), "v2\n")
  expect(await integrity()).toEqual([])
  writeFileSync(join(root, "oracle.txt"), "v2\n")
  expect(await integrity()).toEqual([expect.stringContaining("protected paths were modified: oracle.txt.")])
})
