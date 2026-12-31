import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { RunState } from "../../src/engine/state"
import { restDelay } from "../../src/engine/unblock"

// T441: a goal nobody can unblock lets its session end and rests, through the built bin. Before, its Stop hook drove the session without end.

const CLI = join(import.meta.dir, "../../dist/cli.js")
const root = mkdtempSync(join(tmpdir(), "ocg-t441-"))
const evaluators: number[] = []
const quit = (pid: number) => { try { process.kill(pid, "SIGKILL") } catch { /* gone */ } }
afterAll(() => {
  evaluators.forEach(quit)
  rmSync(root, { recursive: true, force: true })
})

function project(name: string) {
  const work = join(root, name), dir = join(work, ".cleo", "goals", "g")
  mkdirSync(dir, { recursive: true })
  const env = { PATH: process.env.PATH ?? "", HOME: root, CODEX_HOME: join(root, "codex"), OCGOAL_CLEO_BIN: "/usr/bin/false", CLEO_HOOK_PROVIDER: "codex", OCGOAL_LINEAGE: join(root, "lineage.json"), OCGOAL_REGISTRY: join(root, "registry.json") }
  for (const args of [["init", "-q"], ["-c", "user.name=t", "-c", "user.email=t@t.invalid", "commit", "-q", "--allow-empty", "-m", "seed"]]) spawnSync("git", args, { cwd: work, env })
  writeFileSync(join(dir, "goal.yaml"), "schema: goal/v1\nid: g\ntitle: g\nintent: {verbatim: g}\noutcome: g\nnon_goals: [z]\ncriteria:\n  - {id: C1, statement: s, check: {kind: file, path: f}}\n")
  const bin = (args: string[], session = "s", input = "") => {
    const r = spawnSync("node", [CLI, ...args], { cwd: work, env: { ...env, CODEX_THREAD_ID: session }, input, encoding: "utf8", timeout: 60_000 })
    return { code: r.status, err: r.stderr, json: r.stdout.trim() ? JSON.parse(r.stdout) : undefined }
  }
  const run = () => JSON.parse(readFileSync(join(dir, "run.json"), "utf8")) as RunState & { wait?: { until: number; waitId: string; generation: number; nextCheckAt: number } }
  const edit = (change: (state: ReturnType<typeof run>) => void) => {
    const state = run()
    change(state)
    writeFileSync(join(dir, "run.json"), JSON.stringify(state))
  }
  const stop = (session = "s") => bin(["tick"], session, JSON.stringify({ hook_event_name: "Stop", session_id: session, cwd: work }))
  const block = () => bin(["block", "--key", "no-token", "--reason", "the token is missing", "--needs", "credential"])
  const ledger = () => readFileSync(join(dir, "ledger.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line))
  /** The process that ends the rest, from the marker it holds; waits for it to appear. */
  const evaluator = async () => {
    const evidence = join(dir, "evidence", run().runId)
    for (let i = 0; i < 200; i++) {
      const name = readdirSync(evidence).find((file) => file === `await-claim-${run().wait?.waitId}-${run().wait?.generation}`)
      const text = name ? readFileSync(join(evidence, name), "utf8") : ""
      if (text) {
        const { pid } = JSON.parse(text) as { pid: number }
        evaluators.push(pid)
        return pid
      }
      await Bun.sleep(50)
    }
    throw new Error("nothing ends the rest")
  }
  expect(bin(["start", "g", "--session", "s", "--json"]).json).toMatchObject({ ok: true })
  /** Report the blocker and stop, as the session in the field did, until the hook lets it end. */
  const untilRest = () => {
    let turns = 0
    for (; turns < 30; turns++) {
      block()
      if (stop().json?.decision !== "block") break
    }
    return turns
  }
  return { work, bin, run, edit, stop, block, ledger, evaluator, untilRest }
}

test("after three blocked turns and three tries the session may end, and the goal says until when it rests and why", async () => {
  const p = project("rest")
  const turns = p.untilRest()
  expect(turns).toBeLessThanOrEqual(6)
  const run = p.run(), left = run.wait!.until - Date.now()
  expect(run).toMatchObject({ status: "waiting", blocker: { key: "no-token", rest: run.wait!.waitId }, wait: { kind: "timer", reason: 'blocked on "no-token": the token is missing' } })
  // the wall clock stands still meanwhile (T459)
  expect(run.activeSince).toBeNull()
  expect(left).toBeGreaterThan(4 * 60_000)
  expect(left).toBeLessThanOrEqual(5 * 60_000)
  expect(p.ledger().filter((e) => e.type === "unblock")).toHaveLength(3)
  await p.evaluator()
  // the same blocker reported again changes nothing about the rest
  p.block()
  expect(p.run()).toMatchObject({ activeSince: null, blocker: { rest: run.wait!.waitId } })
  // more Stops meanwhile drive nothing
  for (let i = 0; i < 3; i++) expect(p.stop().json).toEqual({ final: false })
  expect(p.run().wait!.waitId).toBe(run.wait!.waitId)
  expect(p.bin(["status", "--json"]).json).toMatchObject({ status: "waiting", wait: { kind: "timer" }, waitEvaluator: { live: true } })

  // the blocker goes away: the goal runs at once
  expect(p.bin(["unblock"]).code).toBe(0)
  expect(p.run()).toMatchObject({ status: "running" })
  expect([p.run().wait, p.run().blocker]).toEqual([undefined, undefined])
  expect(p.stop().json).toMatchObject({ decision: "block" })
}, 120_000)

test("when the time has come the goal runs again, also after its background process was killed, gets one try and rests longer", async () => {
  const p = project("again")
  p.untilRest()
  quit(await p.evaluator())
  const before = p.run().wait!
  p.edit((run) => { run.wait!.until = run.wait!.nextCheckAt = Date.now() - 1000 })
  // any Stop in the project starts the process again
  p.stop("another")
  // The run is written before its ledger line, so the line is what says that the resume is complete.
  const resumed = () => p.ledger().filter((e) => e.type === "wait-resumed" && e.waitId === before.waitId)
  for (let i = 0; i < 400 && !resumed().length; i++) await Bun.sleep(50)
  expect(resumed()).toHaveLength(1)
  expect(p.run()).toMatchObject({ status: "running", blocker: { key: "no-token" } })
  // the session comes back four hours later: nobody worked, so that time is not charged (T459)
  const spent = p.run().activeMs, late = 4 * 3_600_000
  p.edit((run) => { run.updatedAt -= late; if (run.activeSince) run.activeSince -= late })
  expect(p.stop().json).toEqual({ final: false })
  expect(p.run().activeMs - spent).toBeLessThan(60_000)
  expect(p.run().unattended).toBeUndefined()
  const left = p.run().wait!.until - Date.now()
  expect(left).toBeGreaterThan(9 * 60_000)
  expect([3, 4, 5, 6, 7, 30].map((tries) => restDelay(tries) / 60_000)).toEqual([5, 10, 20, 40, 60, 60])
  await p.evaluator()
}, 120_000)

test("a turn that changed something is no reason to rest, and a session that takes a resting goal over learns what blocks it", async () => {
  const p = project("other")
  p.block()
  for (let i = 0; i < 9; i++) {
    writeFileSync(join(p.work, `part-${i}`), String(i))
    p.block()
    expect(p.stop().json, `turn ${i}`).toMatchObject({ decision: "block" })
  }
  p.untilRest()
  await p.evaluator()
  const taken = p.bin(["takeover", "g", "--from", "s"], "n").json
  expect(taken).toMatchObject({ ok: true, status: "waiting" })
  expect(JSON.stringify(taken)).toContain('rests because of the blocker \\"no-token\\" (the token is missing)')
  expect(p.bin(["unblock"], "n").code).toBe(0)
  expect(p.stop("n").json).toMatchObject({ decision: "block" })
}, 120_000)
