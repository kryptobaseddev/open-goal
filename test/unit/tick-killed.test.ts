import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  TICK_KILL_GRACE_MS,
  TICK_STALE_VERIFY_MS,
  TICK_WRITE_MARGIN_MS,
  VERIFY_INTERRUPTED,
  interruptVerifyingTick,
  payloadSession,
  tick,
  verifyingTickGone,
  type TickStore,
} from "../../src/engine/tick"
import { initialRun, type RunState } from "../../src/engine/state"
import { parseContract } from "../../src/contract/parse"
import type { Contract } from "../../src/contract/types"
import { resetContractProvider } from "../../src/contract/provider"
import { Store } from "../../src/engine/store"

// T212 — a host check that outlives the tick's deadline, and a tick the dispatcher kills.
//   AC1: the tick returns before the deadline and the verdict lands (boundedShell, earlier); when it is stopped
//        anyway, a stop signal writes the interrupted verification before the tick dies (SIGTERM), and a tick
//        killed outright (SIGKILL) is recovered by the next Stop of the run's session, from the pid and deadline
//        it recorded at verify-start. The run is never left in `verifying`.
//   AC2: the run is bound to the harness session its Stop payload named (the model does not write it), so a
//        killed tick's run is resumed by that session's next Stop, and another session's Stop is no goal for it.

const SLUG = "demo"
const RUN = "run-1"
const GOAL = `schema: goal/v1\nid: ${SLUG}\ntitle: demo goal\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: s\n    check: {kind: command, run: "sleep 20", timeout: 300}\nplan:\n  - {id: S1, title: do it, proves: [C1]}\n`
const parsedGoal = parseContract(GOAL, { slug: SLUG })
const contract = parsedGoal.contract!
const GOAL_LOCK = parsedGoal.lock
const DEMO = { contract, text: GOAL }
const CLAUDE = { name: "claude" as const, version: null, capabilities: null }
const STOP_A = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_A" })
const STOP_B = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_B" })

const dirs: string[] = []
afterAll(() => resetContractProvider())
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

function project(): string {
  const root = mkdtempSync(join(tmpdir(), "ocg-tick-killed-"))
  dirs.push(root)
  mkdirSync(join(root, ".opencode", "goals", SLUG), { recursive: true })
  return root
}

function run(over: Partial<RunState> = {}): RunState {
  const base = initialRun(contract, { sessionID: "ses_x", runId: RUN, lock: GOAL_LOCK, now: 1 })
  return { ...base, turn: 4, status: "running", harness: CLAUDE, bound: { harness: "claude", sessionID: "ses_A", at: 1 }, updatedAt: 10, ...over }
}

type Event = Record<string, unknown> & { type: string }

function storeOf(state?: RunState, seed: Event[] = []) {
  const runs = new Map<string, RunState>()
  const events: Event[] = [...seed]
  if (state) runs.set(state.slug, state)
  const store: TickStore = {
    slugs: () => [...runs.keys()],
    readRun: (slug) => runs.get(slug),
    writeRun: (s) => {
      runs.set(s.slug, { ...s })
    },
    readContract: (slug) => (runs.has(slug) ? DEMO : undefined),
    ledger: (_slug, event) => void events.push(event),
    evidence: () => "evidence.json",
  }
  return { store, runs, events, recentEvents: (_slug: string, n: number) => events.slice(-n) }
}

const claudeEnv = { CLEO_HOOK_PROVIDER: "claude-code" }

/** A pid that belonged to a process which has exited. */
async function deadPid(): Promise<number> {
  const child = spawn("/bin/sh", ["-c", "exit 0"], { stdio: "ignore" })
  const pid = child.pid!
  await new Promise<void>((resolve) => child.on("exit", () => resolve()))
  return pid
}

describe("the Stop payload names the harness session (T212)", () => {
  test("session_id (Claude Code, Codex, Kimi) or conversationId / conversation_id (Antigravity); absent, blank or not JSON names none", () => {
    expect(payloadSession(JSON.stringify({ session_id: " ses_1 " }))).toBe("ses_1")
    expect(payloadSession(JSON.stringify({ hook_event_name: "Stop", session_id: "s" }))).toBe("s")
    expect(payloadSession(JSON.stringify({ conversationId: "conv_1" }))).toBe("conv_1")
    expect(payloadSession(JSON.stringify({ conversation_id: "conv_2" }))).toBe("conv_2")
    expect(payloadSession(JSON.stringify({ hook_event_name: "Stop" }))).toBeUndefined()
    expect(payloadSession(JSON.stringify({ session_id: "   " }))).toBeUndefined()
    expect(payloadSession(JSON.stringify({ session_id: 7 }))).toBeUndefined()
    expect(payloadSession("not json")).toBeUndefined()
    expect(payloadSession(undefined)).toBeUndefined()
  })
})

describe("whether the tick that wrote a verify-start can still be verifying (T212)", () => {
  test("a recorded pid that is gone, or a deadline past the dispatcher's grace and the write margin, or (an older event) age beyond the stale window", async () => {
    const now = 1_000_000
    const dead = await deadPid()
    expect(verifyingTickGone({ pid: dead, deadlineAt: now + 30_000 }, now, now, process.pid)).toBe(true)
    expect(verifyingTickGone({ pid: process.pid, deadlineAt: now - TICK_KILL_GRACE_MS - TICK_WRITE_MARGIN_MS - 1 }, now, now, process.pid)).toBe(true)
    expect(verifyingTickGone({ pid: process.pid }, now, now - TICK_STALE_VERIFY_MS - 1, process.pid)).toBe(true)
    // alive and inside its deadline: left alone
    expect(verifyingTickGone({ pid: process.pid, deadlineAt: now + 30_000 }, now, now, process.pid)).toBe(false)
    // alive, inside the stale window, no deadline recorded: left alone
    expect(verifyingTickGone({ pid: process.pid }, now, now - 1_000, process.pid)).toBe(false)
    // no pid and no deadline recorded: left alone until the stale window passes, whatever the reader's pid
    expect(verifyingTickGone({}, now, now - 1_000, process.pid)).toBe(false)
    expect(verifyingTickGone(undefined, now, 0, process.pid)).toBe(false)
  })
})

describe("a run is bound to the Stop session it was sealed for, and only that session's Stop drives it (T212)", () => {
  test("the first Stop of the recorded session binds an unbound run; another session's Stop is no goal for it and leaves it untouched; its own session continues it", async () => {
    const h = storeOf(run({ sessionID: "ses_A", bound: undefined, harness: undefined }))
    const first = await tick({ root: project(), store: h.store, recentEvents: h.recentEvents, payload: STOP_A, env: claudeEnv, fingerprint: () => "fp", now: 100 })
    const bound = h.runs.get(SLUG)!
    expect(bound.bound).toEqual({ harness: "claude", sessionID: "ses_A", at: 100 })
    expect(h.events.find((e) => e.type === "bound")).toMatchObject({ sessionID: "ses_A", harness: "claude" })
    expect(JSON.parse(first.stdout).decision).toBe("block")

    const turnBefore = bound.turn
    const eventsBefore = h.events.length
    const other = await tick({ root: project(), store: h.store, recentEvents: h.recentEvents, payload: STOP_B, env: claudeEnv, fingerprint: () => "fp", now: 200 })
    expect(other.stdout).toBe("") // no live goal for this session: the dispatcher lets that session end
    expect(other.log.join(" ")).toContain(`bound to another session`)
    expect(h.runs.get(SLUG)!.turn).toBe(turnBefore)
    expect(h.events.slice(eventsBefore).some((e) => e.type === "turn")).toBe(false)

    const mine = await tick({ root: project(), store: h.store, recentEvents: h.recentEvents, payload: STOP_A, env: claudeEnv, fingerprint: () => "fp", now: 300 })
    expect(JSON.parse(mine.stdout).decision).toBe("block")
    expect(h.runs.get(SLUG)!.turn).toBe(turnBefore + 1)
  })

  test("each of two bound runs is driven only by its own session; unbound runs of other sessions neither hold nor move (T456); a payload with no session keeps the newest-run rule", async () => {
    const a = run({ runId: "ra", bound: { harness: "claude", sessionID: "ses_A", at: 1 }, updatedAt: 10 })
    const b = { ...run({ runId: "rb", bound: { harness: "claude", sessionID: "ses_B", at: 1 }, updatedAt: 20 }) }
    const aTurn = a.turn
    const bTurn = b.turn
    const h = storeOf(a)
    h.runs.set(SLUG + "-b", { ...b, slug: SLUG + "-b" })
    h.store.readContract = () => DEMO
    // the second run has its own goal folder on disk; the fake store answers the same contract for any slug with a run.
    const stopB = await tick({ root: project(), store: h.store, recentEvents: h.recentEvents, payload: STOP_B, env: claudeEnv, fingerprint: () => "fp", now: 100 })
    expect(JSON.parse(stopB.stdout).decision).toBe("block")
    expect(h.runs.get(SLUG + "-b")!.turn).toBe(bTurn + 1)
    expect(h.runs.get(SLUG)!.turn).toBe(aTurn)
    const stopA = await tick({ root: project(), store: h.store, recentEvents: h.recentEvents, payload: STOP_A, env: claudeEnv, fingerprint: () => "fp", now: 100 })
    expect(JSON.parse(stopA.stdout).decision).toBe("block")
    expect(h.runs.get(SLUG)!.turn).toBe(aTurn + 1)

    // two unbound runs recorded for another session: this Stop is for neither
    const u = storeOf(run({ runId: "u1", bound: undefined, harness: undefined }))
    u.runs.set(SLUG + "-u2", { ...run({ runId: "u2", bound: undefined, harness: undefined }), slug: SLUG + "-u2" })
    const neither = await tick({ root: project(), store: u.store, recentEvents: u.recentEvents, payload: STOP_A, env: claudeEnv, fingerprint: () => "fp", now: 100 })
    expect(neither.stdout).toBe("")
    expect(neither.log.join(" ")).toContain("cleo-goal takeover")
    expect(u.runs.get(SLUG)!.bound).toBeUndefined()
    expect(u.events).toEqual([])
  })

  test("a run started for a recorded session is sealed at start, and two such runs are driven only by their own sessions in both orders (T212 round 1)", async () => {
    for (const order of [["A", "B"], ["B", "A"]] as const) {
      const a = { ...initialRun(contract, { sessionID: "ses_A", runId: "ra", lock: GOAL_LOCK, now: 1, harness: CLAUDE }), turn: 4, updatedAt: 10 }
      const b = { ...initialRun(contract, { sessionID: "ses_B", runId: "rb", lock: GOAL_LOCK, now: 1, harness: CLAUDE }), slug: SLUG + "-b", turn: 4, updatedAt: 20 }
      expect(a.bound).toEqual({ harness: "claude", sessionID: "ses_A", at: 1 })
      expect(b.bound).toEqual({ harness: "claude", sessionID: "ses_B", at: 1 })
      const h = storeOf(a)
      h.runs.set(SLUG + "-b", b)
      for (const which of order) {
        const mine = which === "A" ? SLUG : SLUG + "-b"
        const other = which === "A" ? SLUG + "-b" : SLUG
        const mineBefore = h.runs.get(mine)!.turn
        const otherBefore = h.runs.get(other)!.turn
        const r = await tick({ root: project(), store: h.store, recentEvents: h.recentEvents, payload: which === "A" ? STOP_A : STOP_B, env: claudeEnv, fingerprint: () => "fp", now: 100 })
        expect(JSON.parse(r.stdout).decision, `${order.join("")} ${which}`).toBe("block")
        expect(h.runs.get(mine)!.turn, `${order.join("")} ${which}`).toBe(mineBefore + 1)
        expect(h.runs.get(other)!.turn, `${order.join("")} ${which}`).toBe(otherBefore)
      }
    }
  })

  test("an unbound legacy run is matched on its recorded session id, in both orders (T212 round 1)", async () => {
    for (const order of [["A", "B"], ["B", "A"]] as const) {
      const base = (sessionID: string, runId: string, updatedAt: number) => ({
        ...initialRun(contract, { sessionID, runId, lock: GOAL_LOCK, now: 1 }),
        harness: CLAUDE,
        bound: undefined,
        turn: 4,
        updatedAt,
      })
      const h = storeOf(base("ses_A", "ra", 10))
      h.runs.set(SLUG + "-b", { ...base("ses_B", "rb", 20), slug: SLUG + "-b" })
      for (const which of order) {
        const mine = which === "A" ? SLUG : SLUG + "-b"
        const other = which === "A" ? SLUG + "-b" : SLUG
        const mineBefore = h.runs.get(mine)!.turn
        const otherBefore = h.runs.get(other)!.turn
        const r = await tick({ root: project(), store: h.store, recentEvents: h.recentEvents, payload: which === "A" ? STOP_A : STOP_B, env: claudeEnv, fingerprint: () => "fp", now: 100 })
        expect(JSON.parse(r.stdout).decision, `${order.join("")} ${which}`).toBe("block")
        expect(h.runs.get(mine)!.turn, `${order.join("")} ${which}`).toBe(mineBefore + 1)
        expect(h.runs.get(mine)!.bound).toMatchObject({ sessionID: which === "A" ? "ses_A" : "ses_B" })
        expect(h.runs.get(other)!.turn, `${order.join("")} ${which}`).toBe(otherBefore)
      }
    }
  })
})

describe("a run left verifying by a killed tick is recovered by its own session's next Stop, at once (T212)", () => {
  const verifying = (over: Partial<RunState> = {}) => run({ status: "verifying", updatedAt: 10, ...over })

  test("its tick is gone (a recorded pid that exited) or past its deadline: returned to running with the interrupted verdict and continued, not only after the stale window", async () => {
    const dead = await deadPid()
    // killed 1 s ago, far inside TICK_STALE_VERIFY_MS: recovered because the pid that wrote verify-start has exited
    for (const start of [
      { type: "verify-start", source: "claim", turn: 3, by: "tick", revision: 0, pid: dead, deadlineAt: 1_000_000 },
      { type: "verify-start", source: "claim", turn: 3, by: "tick", revision: 0, pid: process.pid, deadlineAt: 1_000 },
    ]) {
      const state = verifying()
      const turn = state.turn
      const h = storeOf(state, [start])
      const now = 1_000 + TICK_KILL_GRACE_MS + TICK_WRITE_MARGIN_MS + 1
      const result = await tick({ root: project(), store: h.store, recentEvents: h.recentEvents, payload: STOP_A, env: claudeEnv, fingerprint: () => "fp", now })
      const saved = h.runs.get(SLUG)!
      expect(saved.status, JSON.stringify(start)).toBe("running")
      expect(saved.reason).toBe("verification interrupted")
      expect(saved.verdict?.lines[0]).toBe(VERIFY_INTERRUPTED)
      expect(h.events.find((e) => e.type === "verify-interrupted")).toMatchObject({ turn, since: 10, killed: true })
      expect(JSON.parse(result.stdout).decision).toBe("block")
      expect(result.stdout).toContain("Claim again to verify")
    }
  })

  test("a tick still alive within its deadline is left alone; another session's Stop leaves the run verifying and untouched; the bound session recovers it", async () => {
    const dead = await deadPid()
    // alive, deadline 30 s ahead: the verifying tick may still finish
    const live = verifying()
    const h = storeOf(live, [{ type: "verify-start", source: "claim", turn: 3, by: "tick", revision: 0, pid: process.pid, deadlineAt: 31_000 }])
    const held = await tick({ root: project(), store: h.store, recentEvents: h.recentEvents, payload: STOP_A, env: claudeEnv, fingerprint: () => "fp", now: 10_000 })
    expect(h.runs.get(SLUG)!.status).toBe("verifying")
    expect(h.events.some((e) => e.type === "verify-interrupted")).toBe(false)
    expect(JSON.parse(held.stdout)).toEqual({ final: false })

    // its tick is gone, but this Stop is another session's: no goal for it, and the run is not touched
    const killed = verifying()
    const k = storeOf(killed, [{ type: "verify-start", source: "claim", turn: 3, by: "tick", revision: 0, pid: dead, deadlineAt: 1_000_000 }])
    const before = JSON.stringify(k.runs.get(SLUG))
    const other = await tick({ root: project(), store: k.store, recentEvents: k.recentEvents, payload: STOP_B, env: claudeEnv, fingerprint: () => "fp", now: 20 })
    expect(other.stdout).toBe("")
    expect(JSON.stringify(k.runs.get(SLUG))).toBe(before)
    expect(k.events.some((e) => e.type === "verify-interrupted")).toBe(false)
    // ...and its own session's Stop recovers it
    const mine = await tick({ root: project(), store: k.store, recentEvents: k.recentEvents, payload: STOP_A, env: claudeEnv, fingerprint: () => "fp", now: 30 })
    expect(k.runs.get(SLUG)!.status).toBe("running")
    expect(JSON.parse(mine.stdout).decision).toBe("block")
  })
})

describe("a stop signal while the tick verifies writes the interruption before it dies (T212)", () => {
  test("interruptVerifyingTick returns the run to running with the interrupted verdict, and the tick does not fold a later outcome over it", async () => {
    const state = run({ status: "running", harness: CLAUDE, claim: { at: 2, turn: 3, summary: "did it", evidence: { C1: "ran" } } })
    const h = storeOf(state)
    let release!: () => void
    let outcome: { stdout: string } | undefined
    const pending = tick({
      root: project(),
      store: h.store,
      recentEvents: h.recentEvents,
      payload: STOP_A,
      env: claudeEnv,
      fingerprint: () => "fp",
      now: 100,
      verify: () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              passed: true,
              results: [{ id: "C1", pass: true, by: "host", detail: "ok" }],
              lines: ["C1 PASS"],
              required: new Set(["C1"]),
              demotions: [],
              integrity: [],
              lockSkew: undefined,
            } as any)
        }),
    })
    void pending.then((r) => (outcome = r))
    // wait until the tick is verifying
    for (let i = 0; i < 200 && !h.events.some((e) => e.type === "verify-start"); i++) await new Promise((r) => setTimeout(r, 5))
    expect(h.events.some((e) => e.type === "verify-start")).toBe(true)
    expect(h.events.find((e) => e.type === "verify-start")).toMatchObject({ by: "tick", pid: process.pid, deadlineAt: expect.any(Number) })
    expect(h.runs.get(SLUG)!.status).toBe("verifying")

    expect(interruptVerifyingTick()).toBe(true)
    expect(interruptVerifyingTick()).toBe(false) // nothing left to interrupt
    const saved = h.runs.get(SLUG)!
    expect(saved.status).toBe("running")
    expect(saved.verdict?.lines[0]).toBe(VERIFY_INTERRUPTED)
    expect(h.events.find((e) => e.type === "verify-interrupted")).toMatchObject({ killed: true })

    release()
    // let the verify promise settle; the tick must not complete or overwrite the run
    for (let i = 0; i < 100 && !outcome; i++) await new Promise((r) => setTimeout(r, 10))
    expect(outcome).toBeDefined()
    expect(JSON.parse(outcome!.stdout)).toEqual({ final: false })
    expect(h.runs.get(SLUG)!.status).toBe("running")
  })
})

describe("a Stop that finds a verification in flight does not bump the run (T212 round 1)", () => {
  test("the second Stop holds without writing, and the verifying tick's verdict lands complete", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocg-tick-inflight-"))
    dirs.push(root)
    const dir = join(root, ".opencode", "goals", SLUG)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "goal.yaml"), GOAL)
    const store = new Store(root)
    const state = {
      ...initialRun(contract, { sessionID: "ses_A", runId: RUN, lock: GOAL_LOCK, now: 1, harness: CLAUDE }),
      status: "running" as const,
      turn: 3,
      claim: { at: 2, turn: 3, summary: "did it", evidence: { C1: "ran" } },
    }
    expect(store.writeRun(state).written).toBe(true)
    store.ledger(SLUG, { type: "start", runId: RUN, lock: GOAL_LOCK, sessionID: "ses_A" })
    let release!: () => void
    let first: { stdout: string; log: string[] } | undefined
    const firstNow = Date.now()
    const running = tick({
      root,
      store,
      recentEvents: (slug, n) => store.recent(slug, n),
      env: claudeEnv,
      payload: STOP_A,
      fingerprint: () => "fp",
      now: firstNow,
      verify: () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              passed: true,
              results: [{ id: "C1", pass: true, by: "host", detail: "ok" }],
              lines: ["C1 PASS"],
              required: new Set(["C1"]),
              demotions: [],
              integrity: [],
              lockSkew: undefined,
            } as any)
        }),
    })
    void running.then((r) => (first = r as typeof first))
    for (let i = 0; i < 400 && store.readRun(SLUG)?.status !== "verifying"; i++) await new Promise((r) => setTimeout(r, 5))
    expect(store.readRun(SLUG)!.status).toBe("verifying")
    expect(store.recent(SLUG, 100).some((e) => e.type === "verify-start")).toBe(true)

    const before = store.readRun(SLUG)!
    const beforeEvents = store.all(SLUG).length
    const second = await tick({
      root,
      store,
      recentEvents: (slug, n) => store.recent(slug, n),
      env: claudeEnv,
      payload: STOP_A,
      fingerprint: () => "fp",
      now: firstNow + 10,
    })
    expect(JSON.parse(second.stdout)).toEqual({ final: false })
    expect(second.log.join(" ")).toContain("verifying in another tick")
    const during = store.readRun(SLUG)!
    expect(during.status).toBe("verifying")
    expect(during.revision).toBe(before.revision)
    expect(during.turn).toBe(before.turn)
    expect(store.all(SLUG).length).toBe(beforeEvents)
    expect(during.updatedAt).toBe(before.updatedAt)

    release()
    for (let i = 0; i < 400 && !first; i++) await new Promise((r) => setTimeout(r, 5))
    expect(first).toBeDefined()
    expect(first!.stdout).toBe("")
    const after = store.readRun(SLUG)!
    expect(after.status).toBe("complete")
    expect(after.verdict?.passed).toBe(true)
  })
})

describe("real processes: the dispatcher stops a tick mid-check (T212)", () => {
  const BIN = join(import.meta.dir, "..", "..", "cli", "ocg.ts")
  const DIST = join(import.meta.dir, "..", "..", "dist", "cli.js")
  const BUN = Bun.which("bun")
  const NODE = (() => {
    const which = Bun.which("node")
    if (!which) return undefined
    const real = Bun.spawnSync(["node", "-p", "process.execPath"], { env: process.env as Record<string, string>, stdout: "pipe", stderr: "pipe" })
    return real.exitCode === 0 ? real.stdout.toString().trim() || which : which
  })()
  const RUNNERS: Array<[string, string[]]> = [["bun source", [BUN!, BIN]], ...(NODE ? ([["node dist/cli.js", [NODE, DIST]]] as Array<[string, string[]]>) : [])]
  const ticks: ChildProcess[] = []
  afterEach(() => {
    for (const t of ticks) {
      try {
        process.kill(t.pid!, "SIGKILL")
      } catch {
        // already gone
      }
    }
    ticks.length = 0
  })

  function setUp() {
    const root = mkdtempSync(join(tmpdir(), "ocg-tick-killed-proc-"))
    dirs.push(root)
    const dir = join(root, ".opencode", "goals", SLUG)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "goal.yaml"), GOAL)
    const store = new Store(root)
    const state = { ...initialRun(contract, { sessionID: "ses_A", runId: RUN, lock: GOAL_LOCK, now: 1, harness: CLAUDE }), status: "running" as const, turn: 3, claim: { at: 2, turn: 3, summary: "did it", evidence: { C1: "ran" } } }
    expect(store.writeRun(state).written).toBe(true)
    store.ledger(SLUG, { type: "start", runId: RUN, lock: GOAL_LOCK, sessionID: "ses_A" })
    const env = { ...(process.env as Record<string, string>), PATH: "/usr/bin:/bin:/usr/sbin:/sbin", CLEO_HOOK_PROVIDER: "claude-code", CLEO_GOAL_TICK_TIMEOUT_MS: "30000", CLEO_GOAL_TICK_DEADLINE_MS: String(Date.now() + 30_000) }
    const read = () => JSON.parse(readFileSync(join(dir, "run.json"), "utf8"))
    const ledger = () => readFileSync(join(dir, "ledger.jsonl"), "utf8")
    /** Start a tick on this project and wait until it is verifying the claim, with its `verify-start` line on disk
     *  (T358: run.json is written verifying just before that line, so a test that killed on status alone could kill
     *  the tick in the gap under load). */
    const startVerifying = async (cmd: string[]) => {
      const t = spawn(cmd[0]!, [...cmd.slice(1), "tick"], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] })
      ticks.push(t)
      t.stdout!.resume()
      t.stderr!.resume()
      t.stdin!.end(STOP_A)
      const verifyingWithStart = () => {
        if (read().status !== "verifying") return false
        try {
          return ledger()
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l))
            .some((e) => e.type === "verify-start" && e.pid === t.pid)
        } catch {
          return false
        }
      }
      for (let i = 0; i < 600 && !verifyingWithStart(); i++) {
        if (t.exitCode !== null || t.signalCode !== null) throw new Error(`the tick ended before verifying (${t.exitCode ?? t.signalCode})`)
        await new Promise((r) => setTimeout(r, 20))
      }
      expect(read().status).toBe("verifying")
      expect(
        ledger()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
          .findLast((e) => e.type === "verify-start" && e.pid === t.pid),
      ).toMatchObject({ type: "verify-start", by: "tick", pid: t.pid })
      return t
    }
    const ended = (t: ChildProcess, withinMs = 10_000) =>
      new Promise<{ signal: NodeJS.Signals | null; code: number | null }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("the tick did not end")), withinMs)
        t.on("exit", (code, signal) => {
          clearTimeout(timer)
          resolve({ code, signal })
        })
      })
    /** One more Stop, answered in full (a tick that starts and ends on its own). */
    const stop = (cmd: string[], payload: string) => {
      const r = spawnSync(cmd[0]!, [...cmd.slice(1), "tick"], { cwd: root, env, input: payload, encoding: "utf8", timeout: 20_000 })
      return { stdout: r.stdout ?? "", stderr: r.stderr ?? "" }
    }
    return { root, dir, read, ledger, startVerifying, ended, stop, env }
  }

  for (const [name, cmd] of RUNNERS) {
    test.skipIf(!BUN || (name.startsWith("node") && !NODE))(`${name}: SIGTERM mid-check writes the interrupted verdict and binds the run; the next Stop tells the agent to claim again`, async () => {
      const f = setUp()
      const t = await f.startVerifying(cmd)
      expect(f.read().bound).toMatchObject({ sessionID: "ses_A" })
      expect(f.ledger()).toContain('"type":"verify-start"')
      expect(f.ledger()).not.toContain('"type":"verify-interrupted"')

      process.kill(t.pid!, "SIGTERM")
      const end = await f.ended(t)
      expect(end.signal).toBe("SIGTERM")
      const after = f.read()
      expect(after.status).toBe("running") // never left verifying: the handler wrote the interruption before dying
      expect(after.verdict.lines[0]).toBe(VERIFY_INTERRUPTED)
      expect(f.ledger()).toContain('"type":"verify-interrupted"')

      // the same session's next Stop: the run is running with no claim, so the tick continues the agent to claim again
      const next = f.stop(cmd, STOP_A)
      expect(JSON.parse(next.stdout.trim()).decision).toBe("block")
      expect(next.stdout).toContain("Claim again to verify")
    }, 60_000)

    test.skipIf(!BUN || (name.startsWith("node") && !NODE))(`${name}: SIGKILL mid-check leaves the run verifying; its own session's next Stop recovers it at once, another session's Stop is no goal for it`, async () => {
      const f = setUp()
      const t = await f.startVerifying(cmd)
      const startedWith = f.read()
      process.kill(t.pid!, "SIGKILL")
      const end = await f.ended(t)
      expect(end.signal).toBe("SIGKILL")
      expect(f.read().status).toBe("verifying") // no handler could run
      const start = f
        .ledger()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .findLast((e) => e.type === "verify-start")
      expect(start).toMatchObject({ by: "tick", pid: t.pid, deadlineAt: expect.any(Number) })
      expect(startedWith.bound).toMatchObject({ sessionID: "ses_A" })

      // another session's Stop: no goal for it, and the dead tick's run is left exactly as it is
      const other = f.stop(cmd, STOP_B)
      expect(other.stdout).toBe("")
      expect(f.read().status).toBe("verifying")

      // the bound session's Stop, a moment later (far inside the 120 s stale window): recovered from the dead pid it recorded
      const mine = f.stop(cmd, STOP_A)
      expect(JSON.parse(mine.stdout.trim()).decision).toBe("block")
      expect(mine.stdout).toContain("Claim again to verify")
      const after = f.read()
      expect(after.status).toBe("running")
      expect(after.verdict.lines[0]).toBe(VERIFY_INTERRUPTED)
      expect(f.ledger()).toContain('"type":"verify-interrupted"')
    }, 60_000)
  }
})

describe("real ocg start with two sessions: Stops and claims land on their own run, in both orders (T212 round 1)", () => {
  const BIN = join(import.meta.dir, "..", "..", "cli", "ocg.ts")
  const BUN = Bun.which("bun")
  const goalText = (id: string) =>
    `schema: goal/v1\nid: ${id}\ntitle: ${id} goal\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: s\n    check: {kind: file, path: "ok.txt"}\nplan:\n  - {id: S1, title: do it, proves: [C1]}\n`
  const git = (cwd: string, args: string[], env: Record<string, string | undefined>) => {
    const r = spawnSync("git", args, { cwd, env, encoding: "utf8" })
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
  }
  function twoGoals() {
    const root = mkdtempSync(join(tmpdir(), "ocg-two-sessions-"))
    dirs.push(root)
    writeFileSync(join(root, "README.md"), "# two sessions\n")
    for (const id of ["alpha", "beta"]) {
      mkdirSync(join(root, ".opencode", "goals", id), { recursive: true })
      writeFileSync(join(root, ".opencode", "goals", id, "goal.yaml"), goalText(id))
    }
    const env = { ...(process.env as Record<string, string | undefined>) }
    for (const key of ["CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "CODEX_THREAD_ID", "CLEO_GOAL_TICK_DEADLINE_MS", "CLEO_GOAL_TICK_TIMEOUT_MS"]) delete env[key]
    env.CLEO_HOOK_PROVIDER = "claude-code"
    env.GIT_AUTHOR_NAME = env.GIT_AUTHOR_NAME ?? "test"
    env.GIT_AUTHOR_EMAIL = env.GIT_AUTHOR_EMAIL ?? "test@test.invalid"
    env.GIT_COMMITTER_NAME = env.GIT_COMMITTER_NAME ?? "test"
    env.GIT_COMMITTER_EMAIL = env.GIT_COMMITTER_EMAIL ?? "test@test.invalid"
    git(root, ["init", "-q", "-b", "main"], env)
    git(root, ["add", "."], env)
    git(root, ["commit", "-q", "-m", "chore: seed"], env)
    const start = (slug: string, session: string) => {
      const r = spawnSync(BUN!, [BIN, "start", slug, "--session", session], { cwd: root, env, encoding: "utf8", timeout: 60_000 })
      if (r.status !== 0) throw new Error(`ocg start ${slug}: ${r.stderr}${r.stdout}`)
      return JSON.parse(r.stdout) as { ok: boolean; slug: string; sessionID: string; harness: string }
    }
    const stop = (payload: string) => {
      const r = spawnSync(BUN!, [BIN, "tick"], { cwd: root, env, input: payload, encoding: "utf8", timeout: 30_000 })
      return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" }
    }
    const claim = (args: string[], over: Record<string, string> = {}) => {
      const r = spawnSync(BUN!, [BIN, "claim", ...args], { cwd: root, env: { ...env, ...over }, encoding: "utf8", timeout: 30_000 })
      return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" }
    }
    const run = (slug: string) => JSON.parse(readFileSync(join(root, ".opencode", "goals", slug, "run.json"), "utf8")) as RunState
    return { root, env, start, stop, claim, run }
  }

  test.skipIf(!BUN)("ocg start --session seals each run to its session, and a Stop drives only its own run whichever session stops first", () => {
    for (const order of ["ses_A", "ses_B"] as const) {
      const f = twoGoals()
      expect(f.start("alpha", "ses_A")).toMatchObject({ ok: true, slug: "alpha", sessionID: "ses_A", harness: "claude" })
      expect(f.start("beta", "ses_B")).toMatchObject({ ok: true, slug: "beta", sessionID: "ses_B", harness: "claude" })
      expect(f.run("alpha").bound).toMatchObject({ harness: "claude", sessionID: "ses_A" })
      expect(f.run("beta").bound).toMatchObject({ harness: "claude", sessionID: "ses_B" })
      const firstPayload = order === "ses_A" ? STOP_A : STOP_B
      const secondPayload = order === "ses_A" ? STOP_B : STOP_A
      const first = f.stop(firstPayload)
      expect(first.code).toBe(0)
      expect(JSON.parse(first.stdout.trim()).decision).toBe("block")
      const firstRun = order === "ses_A" ? "alpha" : "beta"
      const otherRun = order === "ses_A" ? "beta" : "alpha"
      expect(f.run(firstRun).turn).toBe(1)
      expect(f.run(otherRun).turn).toBe(0)
      const second = f.stop(secondPayload)
      expect(second.code).toBe(0)
      expect(JSON.parse(second.stdout.trim()).decision).toBe("block")
      expect(f.run(firstRun).turn).toBe(1)
      expect(f.run(otherRun).turn).toBe(1)
      expect(f.run(firstRun).bound).toMatchObject({ sessionID: order })
    }
  }, 90_000)

  test.skipIf(!BUN)("ocg claim resolves its run through the same session binding: --session or the harness env picks its own run, never the newest; no session with two runs is refused", () => {
    const f = twoGoals()
    f.start("alpha", "ses_A")
    f.start("beta", "ses_B")
    const a = f.claim(["--summary", "alpha work", "--evidence", "C1=ok", "--session", "ses_A"])
    expect(a.code).toBe(0)
    expect(JSON.parse(a.stdout)).toMatchObject({ ok: true, slug: "alpha" })
    expect(f.run("alpha").claim?.summary).toBe("alpha work")
    expect(f.run("beta").claim).toBeUndefined()
    // the harness session from the environment (Claude Code exports CLAUDE_CODE_SESSION_ID): beta's claim lands on beta, alpha's is kept
    const b = f.claim(["--summary", "beta work", "--evidence", "C1=ok"], { CLAUDE_CODE_SESSION_ID: "ses_B" })
    expect(b.code).toBe(0)
    expect(JSON.parse(b.stdout)).toMatchObject({ ok: true, slug: "beta" })
    expect(f.run("beta").claim?.summary).toBe("beta work")
    expect(f.run("alpha").claim?.summary).toBe("alpha work")
    // a claim naming another session's run is refused, and nothing is written
    const wrong = f.claim(["--summary", "wrong", "--session", "ses_other"])
    expect(wrong.code).toBe(1)
    expect(wrong.stderr).toContain("bound to another session")
    expect(f.run("alpha").claim?.summary).toBe("alpha work")
    expect(f.run("beta").claim?.summary).toBe("beta work")
    // no session at all with two live runs: refuse to guess
    const noSession = f.claim(["--summary", "guess"])
    expect(noSession.code).toBe(1)
    expect(noSession.stderr).toContain("several live goals here (alpha, beta)")
    expect(f.run("alpha").claim?.summary).toBe("alpha work")
    expect(f.run("beta").claim?.summary).toBe("beta work")
  }, 90_000)
})
