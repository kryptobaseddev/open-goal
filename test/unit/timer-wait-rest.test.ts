import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { callMcpTool } from "../../src/cli/mcp"
import type { RunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

// T443: a goal_wait timer on a Stop harness lets the session end and waits, through the built bin. Before, the tick answered the pending
// timer with a continuation at once, so the session was driven turn after turn until the time had come (up to 50 minutes).

const CLI = join(import.meta.dir, "../../dist/cli.js")
const root = mkdtempSync(join(tmpdir(), "ocg-t443-"))
const evaluators: number[] = []
const quit = (pid: number) => { try { process.kill(pid, "SIGKILL") } catch { /* gone */ } }
afterAll(() => {
  evaluators.forEach(quit)
  rmSync(root, { recursive: true, force: true })
})

function project(name: string, extra: Record<string, string> = {}) {
  const work = join(root, name), dir = join(work, ".cleo", "goals", "g")
  mkdirSync(dir, { recursive: true })
  const env = { PATH: process.env.PATH ?? "", HOME: root, CODEX_HOME: join(root, "codex"), OCGOAL_CLEO_BIN: "/usr/bin/false", CLEO_HOOK_PROVIDER: "codex", OCGOAL_LINEAGE: join(root, "lineage.json"), OCGOAL_REGISTRY: join(root, "registry.json"), ...extra }
  for (const args of [["init", "-q"], ["-c", "user.name=t", "-c", "user.email=t@t.invalid", "commit", "-q", "--allow-empty", "-m", "seed"]]) spawnSync("git", args, { cwd: work, env })
  writeFileSync(join(dir, "goal.yaml"), "schema: goal/v1\nid: g\ntitle: g\nintent: {verbatim: g}\noutcome: g\nnon_goals: [z]\ncriteria:\n  - {id: C1, statement: s, check: {kind: file, path: f}}\n")
  const bin = (args: string[], session = "s", input = "") => {
    const r = spawnSync("node", [CLI, ...args], { cwd: work, env: { ...env, CODEX_THREAD_ID: session }, input, encoding: "utf8", timeout: 60_000 })
    return { code: r.status, err: r.stderr, json: r.stdout.trim() ? JSON.parse(r.stdout) : undefined }
  }
  const run = () => JSON.parse(readFileSync(join(dir, "run.json"), "utf8")) as RunState & { wait?: { kind: string; until: number; waitId: string; generation: number; nextCheckAt: number } }
  const edit = (change: (state: ReturnType<typeof run>) => void) => {
    const state = run()
    change(state)
    writeFileSync(join(dir, "run.json"), JSON.stringify(state))
  }
  const stop = (session = "s") => bin(["tick"], session, JSON.stringify({ hook_event_name: "Stop", session_id: session, cwd: work }))
  const ledger = () => readFileSync(join(dir, "ledger.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line))
  const wait = (seconds: number) => callMcpTool("goal_wait", { slug: "g", seconds, reason: "CI runs" }, { root: work, store: new Store(work), version: "t", env: { CLEO_HOOK_PROVIDER: "codex", CODEX_THREAD_ID: "s" } }) as Promise<string>
  const evaluator = async () => {
    for (let i = 0; i < 200; i++) {
      const evidence = join(dir, "evidence", run().runId)
      const name = existsSync(evidence) ? readdirSync(evidence).find((file) => file === `await-claim-${run().wait?.waitId}-${run().wait?.generation}`) : undefined
      const text = name ? readFileSync(join(evidence, name), "utf8") : ""
      if (text) {
        const { pid } = JSON.parse(text) as { pid: number }
        evaluators.push(pid)
        return pid
      }
      await Bun.sleep(50)
    }
    throw new Error("nothing ends the wait")
  }
  const resumed = (waitId: string) => ledger().filter((e) => e.type === "wait-resumed" && e.waitId === waitId)
  expect(bin(["start", "g", "--session", "s", "--json"]).json).toMatchObject({ ok: true })
  expect(stop().json).toMatchObject({ decision: "block" })
  return { work, dir, bin, run, edit, stop, ledger, wait, evaluator, resumed }
}

test("a Stop while a goal_wait timer runs lets the session end and starts the process that ends the wait", async () => {
  const p = project("rest")
  const said = await p.wait(600)
  expect(said).toContain("End your turn now. The session may end; when the time has come the goal runs again, but nothing prompts this session by itself: send it any prompt then, or take the goal over from another session (cleo-goal takeover g).")
  const stopped = p.stop()
  expect(stopped.json).toEqual({ final: false })
  expect(stopped.err).toContain("it waits as its worker asked until")
  const run = p.run()
  expect(run).toMatchObject({ status: "waiting", wait: { kind: "timer", reason: "CI runs" } })
  expect(run.wait!.until - Date.now()).toBeGreaterThan(9 * 60_000)
  await p.evaluator()
  // more Stops meanwhile drive nothing and leave the same wait
  for (let i = 0; i < 3; i++) expect(p.stop().json).toEqual({ final: false })
  expect(p.run().wait!.waitId).toBe(run.wait!.waitId)
  expect(p.bin(["status", "--json"]).json).toMatchObject({ status: "waiting", wait: { kind: "timer" }, waitEvaluator: { live: true } })
}, 120_000)

test("when the time has come the goal runs again exactly once, also after its background process was killed", async () => {
  const p = project("again")
  await p.wait(600)
  p.stop()
  quit(await p.evaluator())
  const before = p.run().wait!
  p.edit((run) => { run.wait!.until = run.wait!.nextCheckAt = Date.now() - 1000 })
  // any Stop in the project starts the process again
  p.stop("another")
  for (let i = 0; i < 400 && !p.resumed(before.waitId).length; i++) await Bun.sleep(50)
  expect(p.resumed(before.waitId)).toHaveLength(1)
  expect(p.run()).toMatchObject({ status: "running" })
  expect(p.run().wait).toBeUndefined()
  // the turn that asked for the wait counts as no quiet turn, so the goal goes on instead of pausing as stalled
  expect(p.stop().json).toMatchObject({ decision: "block" })
  expect(p.run()).toMatchObject({ status: "running" })
  await Bun.sleep(300)
  expect(p.resumed(before.waitId)).toHaveLength(1)
}, 120_000)

test("a session driven by Orca is prompted when the time has come, and goal_wait says so", async () => {
  const typed = join(root, "typed.log")
  const orca = join(root, "orca-stub")
  writeFileSync(orca, `#!/bin/sh
case "$2" in
  wait) echo '{"id":"1","ok":true,"result":{"wait":{"handle":"term_abc","condition":"tui-idle","satisfied":true,"status":"running","exitCode":null}}}';;
  send) echo "$4" >> '${typed}'; echo '{"id":"2","ok":true,"result":{"send":{"accepted":true,"handle":"term_abc","prompt":{"requestId":"r","stages":["input_accepted","turn_started"]}}}}';;
esac
`)
  chmodSync(orca, 0o755)
  const p = project("orca", { ORCA_CLI_COMMAND: orca })
  p.edit((run) => { run.driver = { kind: "orca", terminal: "term_abc", at: 1 } })
  const said = await p.wait(600)
  expect(said).toContain("The session may end; when the time has come the goal runs again, and Orca types its continuation into terminal term_abc.")
  expect(p.stop().json).toEqual({ final: false })
  const before = p.run().wait!
  quit(await p.evaluator())
  p.edit((run) => { run.wait!.until = run.wait!.nextCheckAt = Date.now() - 1000 })
  p.stop("another")
  for (let i = 0; i < 400 && !existsSync(typed); i++) await Bun.sleep(50)
  expect(p.resumed(before.waitId)).toHaveLength(1)
  expect(p.ledger().filter((e) => e.type === "driving" && e.source === "wait-resume" && e.waitId === before.waitId)).toHaveLength(1)
  // the stub logs the terminal the continuation was typed into
  expect(readFileSync(typed, "utf8").trim().split("\n")).toEqual(["term_abc"])
}, 120_000)
