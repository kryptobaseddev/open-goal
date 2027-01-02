import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { RunState } from "../../src/engine/state"

// T409: a running goal's contract is changed from any harness: at once inside the owner's policy, else only with the owner's answer to exactly
// this change, proven through CLEO. Driven through the built bin with a cleo that answers `ask show` from a file.

const CLI = join(import.meta.dir, "../../dist/cli.js")
const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})
const SESSION = { "claude-code": "CLAUDE_CODE_SESSION_ID", codex: "CODEX_THREAD_ID", kimi: "KIMI_CODE_SESSION_ID" } as const
type Harness = keyof typeof SESSION

const goal = (over: { turns?: number; amend?: string; c2?: string; more?: string } = {}) =>
  `schema: goal/v1\nid: g\ntitle: the goal\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: one exists\n    check: {kind: file, path: one.txt}\n  - id: C2\n    statement: ${over.c2 ?? "two exists"}\n    check: {kind: file, path: two.txt}\nbudget: {turns: ${over.turns ?? 20}}\n${over.amend ? `autonomy: {amend: [${over.amend}]}\n` : ""}${over.more ?? ""}`

function project(text = goal(), harness: Harness = "claude-code") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ocg-t409-")))
  dirs.push(root)
  const work = join(root, "work"), dir = join(work, ".cleo", "goals", "g"), answers = join(root, "answers"), cleo = join(root, "cleo")
  mkdirSync(dir, { recursive: true })
  mkdirSync(answers)
  writeFileSync(join(dir, "goal.yaml"), text)
  writeFileSync(cleo, `#!/bin/sh\n[ "$1 $2" = "ask show" ] && [ -f '${answers}'/"$3" ] && exec cat '${answers}'/"$3"\necho '{"success":false,"error":{"codeName":"E_NOT_FOUND"}}'; exit 4\n`)
  chmodSync(cleo, 0o755)
  const env = { PATH: process.env.PATH ?? "", HOME: root, CLAUDE_CONFIG_DIR: join(root, "claude"), OCGOAL_CLEO_BIN: cleo, CLEO_HOOK_PROVIDER: harness, [SESSION[harness]]: "s" }
  const bin = (args: string[], input = "") => {
    const r = spawnSync("node", [CLI, ...args], { cwd: work, env, input, encoding: "utf8", timeout: 60_000 })
    return { code: r.status, err: r.stderr, json: r.stdout.trim() ? JSON.parse(r.stdout) : undefined }
  }
  const run = () => JSON.parse(readFileSync(join(dir, "run.json"), "utf8")) as RunState
  const edit = (change: Partial<RunState>) => writeFileSync(join(dir, "run.json"), JSON.stringify({ ...run(), ...change }))
  const file = () => readFileSync(join(dir, "goal.yaml"), "utf8")
  const ledger = () => readFileSync(join(dir, "ledger.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line))
  const amend = (next: string | undefined, ...more: string[]) => bin(["amend", "g", "--reason", "the owner asked for it", ...(next === undefined ? [] : ["--file", "-"]), ...more], next)
  const answer = (id: string, question: string, over: object = {}) => writeFileSync(join(answers, id), JSON.stringify({ success: true, data: { id, question, answer: { option: "Accept the change" }, answeredBy: "owner", via: "ask-tool", ...over } }))
  const started = harness === "kimi" ? spawnSync("node", [CLI, "start", "g", "--session", "s0"], { cwd: work, env: { ...env, CLEO_HOOK_PROVIDER: "codex" }, encoding: "utf8" }) : spawnSync("node", [CLI, "start", "g", "--session", "s"], { cwd: work, env, encoding: "utf8" })
  if (started.status !== 0) throw new Error(started.stderr)
  if (harness === "kimi") expect(bin(["takeover", "g", "--from", "s0"]).code).toBe(0)
  return { work, dir, bin, run, edit, file, ledger, amend, answer }
}

describe("cleo-goal amend (T409)", () => {
  for (const harness of ["claude-code", "codex", "kimi"] as const)
    test(`in ${harness}: a change outside the policy asks the owner one exact question, and only the owner's yes to it changes the goal`, () => {
      const f = project(goal(), harness)
      f.edit({ criteria: { C1: { status: "pass", by: "host", rejections: 0 }, C2: { status: "pass", by: "host", rejections: 0 } } as RunState["criteria"] })
      const before = [f.run(), f.file()]
      const next = goal({ c2: "two exists and is not empty" })
      const asked = f.amend(next)
      expect([asked.code, asked.json.code]).toEqual([1, "E_AMEND_OWNER"])
      const { question, options, recommended } = asked.json.request
      for (const part of ["Change the goal \"the goal\"", "Why: the owner asked for it", "C2 changed: two exists [", "-> two exists and is not empty [", f.run().lock]) expect(question).toContain(part)
      expect([options.map((o: { label: string }) => o.label), recommended]).toEqual([["Accept the change", "Keep the contract"], "Accept the change"])
      expect(asked.json.outsidePolicy).toEqual([expect.stringContaining("C2 statement")])

      // none of these is the owner's yes to this change
      f.answer("D1", question, { answeredBy: "agent" })
      f.answer("D2", question, { answer: { option: "Keep the contract" } })
      f.answer("D3", question.replace("not empty", "empty"))
      f.answer("D4", question, { answer: null })
      for (const id of ["D1", "D2", "D3", "D4", "D404"]) expect(f.amend(next, "--decision", id).json.code, id).toBe("E_AMEND_UNPROVEN")
      f.answer("D5", question)
      // the yes was to this change, not to another one, and not for another reason
      expect(f.amend(goal({ c2: "anything" }), "--decision", "D5").json.code).toBe("E_AMEND_UNPROVEN")
      expect(f.bin(["amend", "g", "--reason", "other", "--file", "-", "--decision", "D5"], next).json.code).toBe("E_AMEND_UNPROVEN")
      expect([f.run(), f.file()]).toEqual(before as [RunState, string])

      const done = f.amend(next, "--decision", "D5")
      expect(done.json, done.err).toMatchObject({ ok: true, by: "owner", status: "running", reset: ["C2"], lock: before[0] && (before[0] as RunState).lock })
      const run = f.run()
      expect([run.lock, run.criteria.C1?.status, run.criteria.C2?.status, run.turn]).toEqual([done.json.nextLock, "pass", "unknown", (before[0] as RunState).turn])
      expect(f.file()).toBe(next)
      // T445: the session that asked is recorded with the change
      expect(f.ledger().findLast((line) => line.type === "amended")).toMatchObject({ by: "owner", decision: "D5", oldLock: done.json.lock, newLock: done.json.nextLock, source: "ocg-amend", actorSessionID: "s" })
      // the old contract stays readable, and the goal goes on with the new one
      const evidence = join(f.dir, "evidence", run.runId)
      expect(readFileSync(join(evidence, "contract.yaml"), "utf8")).toContain(String(before[1]))
      expect(readdirSync(evidence).some((name) => name.startsWith("amendment-1-"))).toBe(true)
      const stop = f.bin(["tick"], JSON.stringify({ hook_event_name: "Stop", session_id: "s" }))
      expect(f.run().turn).toBe(run.turn + 1)
      expect(stop.err).not.toContain("INTEGRITY")
      // the same answer cannot be used again
      expect(f.amend(next, "--decision", "D5").json.code).toBe("E_AMEND_SAME")
    }, 60_000)

  test("a change the owner's policy allows is applied at once, in place or from a file, and lifts a spent budget", () => {
    const f = project(goal({ amend: "budget, recover", turns: 3 }))
    expect(f.amend(goal({ amend: "budget, recover", turns: 30 })).json).toMatchObject({ ok: true, by: "policy", changes: ['budget: {"turns":3} -> {"turns":30}'] })
    f.edit({ status: "budget_limited", reason: "budget used", turn: 30, activeSince: null })
    writeFileSync(join(f.dir, "goal.yaml"), goal({ amend: "budget, recover", turns: 31 }))
    expect(f.amend(undefined).json).toMatchObject({ ok: true, by: "policy", resumed: true, status: "running" })
    // still spent: changed, but not running, and it says so
    f.edit({ status: "budget_limited", reason: "budget used", turn: 40, activeSince: null })
    const spent = f.amend(goal({ amend: "budget, recover", turns: 35 }))
    expect(spent.json).toMatchObject({ ok: true, resumed: false, status: "budget_limited", notes: [expect.stringContaining("used its budget")] })
    // the policy never widens itself, and an edit in place needs "recover"
    expect(f.amend(goal({ amend: "budget, recover, plan", turns: 35 })).json).toMatchObject({ code: "E_AMEND_OWNER", outsidePolicy: ["the autonomy policy itself changed (owner only)"] })
    const g = project(goal({ amend: "budget" }))
    writeFileSync(join(g.dir, "goal.yaml"), goal({ amend: "budget", turns: 99 }))
    expect(g.amend(undefined).json.code).toBe("E_AMEND_OWNER")
  }, 60_000)

  test("the owner's change lets a goal go on that waited for review; a pause the owner made stays", () => {
    for (const [status, reason, after] of [["needs_review", "C2 rejected 3 times", "running"], ["paused", "stalled: no change", "running"], ["paused", "paused by you", "paused"]] as const) {
      const f = project()
      f.edit({ status, reason, activeSince: null })
      const next = goal({ c2: "changed" })
      f.answer("D1", f.amend(next).json.request.question)
      expect(f.amend(next, "--decision", "D1").json, reason).toMatchObject({ ok: true, status: after, resumed: after === "running" })
      expect(f.run().status).toBe(after)
    }
  }, 60_000)

  test("refusals change nothing and say what is wrong", () => {
    const f = project()
    const before = [f.run(), f.file()]
    expect(f.amend(goal()).json.code).toBe("E_AMEND_SAME")
    expect(f.amend("a: [").json.code).toBe("E_AMEND_CONTRACT")
    expect(f.amend(goal().replace("id: g", "id: other")).json.code).toBe("E_AMEND_CONTRACT")
    expect(f.bin(["amend", "nope", "--reason", "r"]).json.code).toBe("E_AMEND_NO_GOAL")
    for (const args of [["amend", "g"], ["amend", "--reason", "r"], ["amend", "g", "--reason"], ["amend", "g", "--reason", "r", "--force", "x"]]) expect(f.bin(args)).toMatchObject({ code: 2, json: { code: "E_USAGE" } })
    expect([f.run(), f.file()]).toEqual(before as [RunState, string])
    writeFileSync(join(f.dir, "goal.yaml"), goal({ c2: "edited by somebody" }))
    expect(f.amend(goal({ c2: "mine" })).json.code).toBe("E_AMEND_DISK")
    writeFileSync(join(f.dir, "goal.yaml"), goal())
    f.edit({ status: "verifying" })
    expect(f.amend(goal({ c2: "mine" })).json.code).toBe("E_AMEND_STATE")
    f.edit({ status: "complete" })
    expect(f.amend(goal({ c2: "mine" })).json.code).toBe("E_AMEND_STATE")
  }, 60_000)

  test("a long list of changes stays short in the question and is whole in the answer", () => {
    const many = (word: string) => goal({ more: `invariants:\n${Array.from({ length: 60 }, (_, i) => `  - {id: I${i + 1}, statement: "${word} ${i + 1} ${"long ".repeat(20)}", check: {kind: file, path: a}}\n`).join("")}` })
    const f = project(many("old"))
    const asked = f.amend(many("new")).json
    expect(asked.changes).toHaveLength(60)
    expect(asked.request.question.length).toBeLessThan(1800)
    expect(asked.request.question).toMatch(/… and \d+ more changes/)
  }, 60_000)

  test("killed at any write, the goal runs on the old or the new contract, and the same command ends it", () => {
    const next = goal({ c2: "changed" })
    let kills = 0
    for (let at = 1; at < 12; at++) {
      const f = project()
      f.answer("D1", f.amend(next).json.request.question)
      const preload = join(f.work, "..", "kill.cjs")
      writeFileSync(preload, `const fs = require("node:fs"); let n = 0
for (const name of ["renameSync", "appendFileSync"]) { const real = fs[name]; fs[name] = (...args) => { if (++n === ${at}) process.kill(process.pid, "SIGKILL"); return real(...args) } }
require("node:module").syncBuiltinESMExports()`)
      const old = f.run().lock
      const killed = spawnSync("node", ["--require", preload, CLI, "amend", "g", "--reason", "the owner asked for it", "--file", "-", "--decision", "D1"], { cwd: f.work, env: { PATH: process.env.PATH ?? "", HOME: join(f.work, ".."), OCGOAL_CLEO_BIN: join(f.work, "..", "cleo"), CLEO_HOOK_PROVIDER: "claude-code", CLAUDE_CODE_SESSION_ID: "s" }, input: next, encoding: "utf8" })
      if (killed.signal !== "SIGKILL") break
      kills++
      const between = f.run()
      // the tick reads the contract the run is on, whatever goal.yaml still says
      const again = f.amend(next, "--decision", "D1")
      expect(again.json.ok || again.json.code === "E_AMEND_SAME", `kill ${at}: ${again.err}`).toBe(true)
      expect([f.run().lock === old, f.file()], `kill ${at}`).toEqual([false, next])
      expect(f.run().amendments.filter((a) => a.status === "accepted")).toHaveLength(1)
      if (between.lock !== old && again.json.ok) expect(again.json.by).toBe("recorded")
    }
    expect(kills).toBeGreaterThanOrEqual(4)
  }, 120_000)
})
