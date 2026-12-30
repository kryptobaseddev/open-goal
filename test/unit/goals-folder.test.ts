import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { applyOwnerAction, type OwnerActionHost } from "../../src/engine/owner-actions"
import { initialRun } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

// T451: every text names the folder the goal really stands in: the project's store, or the legacy one for a goal that is still there.

const ROOT = join(import.meta.dir, "../..")
const CLI = join(ROOT, "dist/cli.js")
const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})
const GOAL = `schema: goal/v1
id: g
title: the lamp burns
intent: {verbatim: the lamp burns}
outcome: the lamp burns
non_goals: [none]
criteria:
  - {id: C1, statement: lamp.txt exists, check: {kind: file, path: lamp.txt}}
budget: {turns: 5}
`

describe("through the built bin", () => {
  for (const [name, folder, config] of [
    ["a default project", ".cleo/goals", undefined],
    ["a project with a configured folder", ".state/goals", { goalsDir: ".state/goals" }],
    ["a goal that still stands in the legacy folder of a default project", ".opencode/goals", undefined],
  ] as const)
    test(name, () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "ocg-t451-")))
      dirs.push(root)
      const work = join(root, "work"), dir = join(work, folder, "g")
      mkdirSync(join(work, ".cleo"), { recursive: true })
      if (config) writeFileSync(join(work, ".cleo", "goal-store.json"), JSON.stringify(config))
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "goal.yaml"), GOAL)
      const bin = (args: string[], session: string, input = "") => {
        const r = spawnSync("node", [CLI, ...args], { cwd: work, env: { PATH: process.env.PATH ?? "", HOME: root, CLEO_HOOK_PROVIDER: "claude-code", CLAUDE_CODE_SESSION_ID: session }, input, encoding: "utf8", timeout: 60_000 })
        if (r.status !== 0) throw new Error(r.stderr)
        return r.stdout.trim() ? JSON.parse(r.stdout) : undefined
      }
      const edit = (change: object) => writeFileSync(join(dir, "run.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, "run.json"), "utf8")), ...change }))
      const stop = () => bin(["tick"], "s", JSON.stringify({ hook_event_name: "Stop", session_id: "s" }))
      const others = [".cleo/goals", ".state/goals", ".opencode/goals"].filter((other) => other !== folder)
      const names = (text: string, expected: string) => {
        expect(text).toContain(expected)
        for (const other of others) expect(text).not.toContain(other)
      }

      bin(["start", "g", "--session", "s"], "s")
      edit({ compacted: true })
      names(stop().reason, `re-read ${folder}/g/goal.yaml`)
      names(bin(["takeover", "g"], "s").brief, `Contract file: ${folder}/g/goal.yaml`)
      // the summary of a goal that stops at its budget
      edit({ turn: 5, wrapup: true })
      stop()
      const evidence = join(dir, "evidence", readdirSync(join(dir, "evidence"))[0]!)
      names(readFileSync(join(evidence, readdirSync(evidence).find((file) => file.startsWith("summary"))!), "utf8"), `${folder}/g/ (ledger`)
      expect([new Store(work).relOf("g"), new Store(work).relOf("new")]).toEqual([folder, config ? folder : ".cleo/goals"])
    }, 60_000)
})

test("/goal archive names the folder the goal went to", async () => {
  for (const [folder, archive, config] of [[".cleo/goals", ".cleo/goals-archive", undefined], [".state/goals", ".state/goals-archive", { goalsDir: ".state/goals" }], [".opencode/goals", ".opencode/goals-archive", undefined]] as const) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ocg-t451-")))
    dirs.push(root)
    mkdirSync(join(root, ".cleo"))
    if (config) writeFileSync(join(root, ".cleo", "goal-store.json"), JSON.stringify(config))
    mkdirSync(join(root, folder, "g"), { recursive: true })
    writeFileSync(join(root, folder, "g", "goal.yaml"), GOAL)
    const read = parseContract(GOAL, { slug: "g" }), said: string[] = []
    const state = { ...initialRun(read.contract!, { sessionID: "s", runId: "r1", lock: read.lock }), status: "complete" as const }
    const host = { timers: new Map(), runs: new Map(), loaded: new Map(), store: new Store(root), registry: { update: () => {} }, rootReal: root, notice: (_: string, message: { text: string }) => said.push(JSON.stringify(message)) } as unknown as OwnerActionHost
    expect(await applyOwnerAction(host, { sessionID: "s", action: "archive", state, contract: read.contract! })).toMatchObject({ ok: true })
    expect(said.join()).toContain(`history intact under ${archive}/g/;`)
    expect(readdirSync(join(root, archive))).toEqual(["g"])
  }
})

test("a project without goals is told which folders were looked in", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ocg-t451-")))
  dirs.push(root)
  mkdirSync(join(root, ".cleo"))
  writeFileSync(join(root, ".cleo", "goal-store.json"), JSON.stringify({ goalsDir: ".state/goals" }))
  const bin = (args: string[], input = "") => spawnSync("node", [CLI, ...args], { cwd: root, env: { PATH: process.env.PATH ?? "", HOME: root }, input, encoding: "utf8", timeout: 60_000 })
  expect(bin(["tick"], "{}").stderr).toContain("no .opencode/goals or .state/goals directory")
  expect(bin(["active", "--json", "--session", "s"]).stdout).toContain("no .state/goals or .opencode/goals directory")
}, 60_000)

test("nothing we ship sends a new goal to .opencode/goals", () => {
  const files = (dir: string): string[] => readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => (e.name === "evals" ? [] : e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]))
  // Lines that name the legacy folder as what it is.
  const known = [/\.opencode\/goals when pinned/, /Goals an older version wrote to/, /pins this store there through/, /goalsRel = "\.opencode\/goals", harness/, /^export const LEGACY_/, /LEGACY_GOAL_STATE = /, /const sentinel = /]
  const wrong = ["README.md", ...files("skills"), ...files("src")].flatMap((file) =>
    readFileSync(join(ROOT, file), "utf8").split("\n").flatMap((line, i) =>
      line.includes(".opencode/goals") && !/^\s*(\/\/|\*|\/\*)/.test(line) && !known.some((form) => form.test(line)) ? [`${relative(ROOT, join(ROOT, file))}:${i + 1}: ${line.trim().slice(0, 120)}`] : []))
  expect(wrong).toEqual([])
  expect(readFileSync(join(ROOT, "skills/write-goal/SKILL.md"), "utf8")).toContain("the project's goals folder: `.cleo/goals/<slug>/`, unless `.cleo/goal-store.json` names another one")
})
