import { expect, test } from "bun:test"
import { spawn , spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import type { GoalExternalWait, GoalWaitOutcome } from "../../src/contract/goal-wait"
import { initialRun, type RunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"
import { decide } from "../../src/engine/loop"
import { scheduleWait, type WorkerToolHost } from "../../src/engine/worker-tools"
import { applyWait, awaitWait, processStart, cancelWaitMirror, claimMarker, TAKEOVER_LOCK_STALE_MS, cleoCliMirror, markerStaleMs, type WaitPorts, continueAfterResume, evaluateWait, mirrorFromEnv, nextDelay, noopMirror, resumeWait, reviveWaits, spawnAwait, storePorts, validateDescriptor, waitLine, waitStallOf, type CleoWaitMirror, type WaitExec } from "../../src/engine/goal-wait"
import { goalState } from "../../src/cli/goal-state"
import { runTick } from "../../src/cli/tick"

const CONTRACT = "schema: goal/v1\nid: demo\ntitle: Demo\nintent:\n  verbatim: \"x\"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: f}\nbudget: {turns: 100}\n"
const CLAUDE = { name: "claude", version: null, capabilities: null } as unknown as RunState["harness"]

function project(extra: Partial<RunState> = {}) {
  const root = mkdtempSync(join(tmpdir(), "goal-wait-"))
  const store = new Store(root)
  mkdirSync(store.dir("demo"), { recursive: true })
  writeFileSync(store.contractPath("demo"), CONTRACT)
  const parsed = parseContract(CONTRACT, { slug: "demo" })
  const run = initialRun(parsed.contract!, { sessionID: "s1", runId: "r1", lock: parsed.lock, harness: CLAUDE })
  Object.assign(run, extra)
  store.writeRun(run)
  store.ledger("demo", { type: "start", runId: "r1" })
  return { root, store, run: store.readRun("demo")! }
}

const descriptor = (run: RunState, extra: Record<string, unknown>) => ({
  version: 1, waitId: "w1", generation: (run.waitGeneration ?? 0) + 1, holder: { goalSlug: run.slug, runId: run.runId },
  cadence: { minIntervalMs: 1000, maxIntervalMs: 4000, factor: 2 }, evaluation: "host", wake: "poll", onIdentityChange: "supersede", reason: "waiting on it", ...extra,
})
const KINDS: Record<string, Record<string, unknown>> = {
  timer: { kind: "timer", until: 5_000 },
  ci: { kind: "ci", ref: "main", repository: "o/r", workflow: "CI", headSha: "abc", awaits: "success" },
  pr: { kind: "pr", ref: "12", repository: "o/r", awaits: "merged" },
  review: { kind: "review", ref: "12", repository: "o/r", acceptanceCriterion: "T408#AC1", awaits: "approved" },
  issue: { kind: "issue", ref: "7", repository: "o/r", awaits: "closed" },
  release: { kind: "release", repository: "o/r", tag: "v1.0.0" },
  check: { kind: "check", repository: "o/r", checkName: "lint", headSha: "abc", awaits: "success" },
  task: { kind: "task", ref: "T1", awaits: ["done"] },
  mbx: { kind: "mbx", ref: "m1", refKind: "thread", awaits: "reply" },
  decision: { kind: "decision", decisionId: "D1" },
}

/** A stub gh/cleo: the first rule whose argv fragment matches answers; every call is recorded. */
function stub(rules: Array<[string, { exit?: number; stdout?: unknown; stderr?: string }]>) {
  const calls: string[][] = []
  const exec: WaitExec = async (argv) => {
    calls.push(argv)
    const line = argv.join(" ")
    const rule = rules.find(([fragment]) => line.includes(fragment))
    if (!rule) return { exit: 1, stdout: "", stderr: `unexpected ${line}` }
    const { exit = 0, stdout = "", stderr = "" } = rule[1]
    return { exit, stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout), stderr }
  }
  return { exec, calls }
}
const GREEN = stub([
  ["run list", { stdout: [{ databaseId: 9, status: "completed", conclusion: "success", headSha: "abc", url: "u" }] }],
  ["pr view", { stdout: { state: "MERGED", url: "u" } }],
  ["review check", { exit: 0, stdout: "{}" }],
  ["issue view", { stdout: { state: "CLOSED", url: "u" } }],
  ["release view", { stdout: { isDraft: false, url: "u" } }],
  ["check-runs", { stdout: { check_runs: [{ name: "lint", status: "completed", conclusion: "success" }] } }],
  ["show T1", { stdout: "done" }],
])

/** Register a descriptor wait on the project's run, as cleo-goal wait does. */
function register(p: ReturnType<typeof project>, extra: Record<string, unknown>, now = 1_000) {
  const checked = validateDescriptor(descriptor(p.run, extra), p.run, now)
  if (!checked.ok) throw new Error(checked.reason)
  applyWait(p.run, checked.wait, now)
  expect(storePorts(p.store, "demo").write(p.run, [waitLine(checked.wait)])).toBe(true)
  return checked.wait
}
const clock = (start = 1_000) => {
  let t = start
  const advance = (ms: number) => {
    t += ms
  }
  return { now: () => t, sleep: async (ms: number) => advance(ms), advance }
}

for (const [kind, fields] of Object.entries(KINDS)) {
  if (kind === "mbx" || kind === "decision") continue
  test(`T408: a ${kind} wait resolves through the stubbed exec seam and resumes the run once`, async () => {
    const p = project()
    const wait = register(p, fields)
    const c = clock()
    const result = await awaitWait({ ports: storePorts(p.store, "demo"), waitId: wait.waitId, generation: wait.generation, exec: GREEN.exec, now: c.now, sleep: c.sleep, resume: (o) => resumeWait(storePorts(p.store, "demo"), { waitId: o.waitId, generation: o.generation, outcome: o }) })
    expect(result).toMatchObject({ result: "resolved", outcome: { outcome: "resolved", waitId: "w1", generation: 1 }, resumed: { ok: true } })
    const run = p.store.readRun("demo")!
    expect(run).toMatchObject({ status: "running", waitGeneration: 2 })
    expect(run.wait).toBeUndefined()
    const types = p.store.all("demo").map((e) => e.type)
    expect(types).toContain("wait-resolved")
    expect(types.filter((t) => t === "wait-resumed")).toHaveLength(1)
  })
}

test("T408: mbx and decision waits resolve to an unsupported error outcome; every gh/cleo call is an argv through the seam", async () => {
  for (const kind of ["mbx", "decision"]) {
    const p = project()
    // T454: it is not registered any more; one an older version registered still ends.
    const given = descriptor(p.run, KINDS[kind]!)
    expect(validateDescriptor(given, p.run, 1_000)).toMatchObject({ ok: false, code: "E_WAIT_UNSUPPORTED", reason: expect.stringContaining("kinds that work: timer, ci, pr, review, issue, release, check, task") })
    expect(() => scheduleWait({} as WorkerToolHost, p.run, { descriptor: given })).toThrow("E_WAIT_UNSUPPORTED")
    const wait = { ...given, createdAt: 1_000, checks: 0, nextCheckAt: 1_000 } as unknown as GoalExternalWait
    applyWait(p.run, wait, 1_000)
    expect(storePorts(p.store, "demo").write(p.run, [waitLine(wait)])).toBe(true)
    const c = clock()
    expect(await awaitWait({ ports: storePorts(p.store, "demo"), waitId: wait.waitId, generation: wait.generation, exec: GREEN.exec, now: c.now, sleep: c.sleep })).toMatchObject({ result: "resolved", outcome: { outcome: "error" } })
    const evaluation = await evaluateWait(wait, GREEN.exec)
    expect(evaluation).toMatchObject({ state: "terminal", outcome: "error" })
    expect(String((evaluation as { error?: string }).error)).toContain("unsupported")
  }
  expect(GREEN.calls.every((argv) => argv[0] === "gh" || argv[0] === "cleo")).toBe(true)
})

test("T408: red CI awaiting success fails with evidence; awaiting completed resolves", async () => {
  const red = stub([["run list", { stdout: [{ databaseId: 9, status: "completed", conclusion: "failure", headSha: "abc", url: "u" }] }]])
  const p = project()
  const wait = register(p, KINDS.ci!)
  expect(await evaluateWait(wait, red.exec)).toMatchObject({ state: "terminal", outcome: "failed" })
  expect(await evaluateWait({ ...wait, awaits: "completed" } as GoalExternalWait, red.exec)).toMatchObject({ state: "terminal", outcome: "resolved" })
  const c = clock()
  const result = await awaitWait({ ports: storePorts(p.store, "demo"), waitId: "w1", generation: 1, exec: red.exec, now: c.now, sleep: c.sleep })
  expect(result).toMatchObject({ result: "resolved", outcome: { outcome: "failed" } })
  expect((result as unknown as { outcome: GoalWaitOutcome & { evidence: string[] } }).outcome.evidence).toContain("u")
})

const PENDING = stub([["run list", { stdout: [{ databaseId: 9, status: "in_progress", conclusion: null, headSha: "abc" }] }]])

test("T408: a wait past expiresAt expires; pending checks back off by the cadence and journal wait-checked", async () => {
  const p = project()
  register(p, { ...KINDS.ci, expiresAt: 10_000 })
  const c = clock()
  const result = await awaitWait({ ports: storePorts(p.store, "demo"), waitId: "w1", generation: 1, exec: PENDING.exec, now: c.now, sleep: c.sleep })
  expect(result).toMatchObject({ result: "resolved", outcome: { outcome: "expired" } })
  const checked = p.store.all("demo").filter((e) => e.type === "wait-checked")
  expect(checked.length).toBeGreaterThan(1)
  expect(checked.map((e) => Number(e.nextCheckAt) - Number(e.lastCheckedAt))).toEqual(checked.map((_, i) => nextDelay({ minIntervalMs: 1000, maxIntervalMs: 4000, factor: 2 }, i + 1)))
  expect(p.store.readRun("demo")!.status).toBe("waiting")
})

test("T408: maxChecks bounds the evaluations, then the wait expires", async () => {
  const p = project()
  register(p, { ...KINDS.ci, maxChecks: 3 })
  const c = clock()
  const result = await awaitWait({ ports: storePorts(p.store, "demo"), waitId: "w1", generation: 1, exec: PENDING.exec, now: c.now, sleep: c.sleep })
  expect(result).toMatchObject({ result: "resolved", outcome: { outcome: "expired" } })
  expect(PENDING.calls.length).toBeGreaterThanOrEqual(3)
  expect(p.store.all("demo").filter((e) => e.type === "wait-checked")).toHaveLength(2)
})

test("T408: a moved headSha supersedes the wait (successor at generation + 1, same fence); onIdentityChange fail errors", async () => {
  const moved = stub([
    ["--commit abc", { stdout: [] }],
    ["--branch main", { stdout: [{ databaseId: 10, status: "in_progress", headSha: "def" }] }],
    ["--commit def", { stdout: [{ databaseId: 10, status: "completed", conclusion: "success", headSha: "def", url: "u2" }] }],
  ])
  const p = project()
  register(p, KINDS.ci!)
  const c = clock()
  const result = await awaitWait({ ports: storePorts(p.store, "demo"), waitId: "w1", generation: 1, exec: moved.exec, now: c.now, sleep: c.sleep })
  expect(result).toMatchObject({ result: "resolved", generation: 2, outcome: { outcome: "resolved", generation: 2 } })
  const resolved = p.store.all("demo").filter((e) => e.type === "wait-resolved")
  expect(resolved[0]!.outcome).toMatchObject({ outcome: "superseded", waitId: "w1", generation: 1, successorWaitId: result.waitId })
  const successor = p.store.readRun("demo")!.wait as GoalExternalWait & { headSha: string }
  expect(successor).toMatchObject({ headSha: "def", supersedesWaitId: "w1", generation: 2 })
  const q = project()
  register(q, { ...KINDS.ci, onIdentityChange: "fail" })
  const failed = await awaitWait({ ports: storePorts(q.store, "demo"), waitId: "w1", generation: 1, exec: moved.exec, now: c.now, sleep: c.sleep })
  expect(failed).toMatchObject({ result: "resolved", outcome: { outcome: "error" } })
})

test("T408: a stale generation is refused with a code, and the evaluator stops on a changed wait", async () => {
  const p = project()
  register(p, KINDS.ci!)
  const ports = storePorts(p.store, "demo")
  const outcome = { version: 1, waitId: "w1", generation: 2, observedAt: 1, outcome: "resolved" }
  expect(await resumeWait(ports, { waitId: "w1", generation: 2, outcome })).toMatchObject({ ok: false, code: "E_WAIT_STALE_GENERATION", currentGeneration: 1 })
  expect(await resumeWait(ports, { waitId: "w1", generation: 1 })).toMatchObject({ ok: false, code: "E_WAIT_NOT_TERMINAL" })
  expect(await awaitWait({ ports, waitId: "w1", generation: 2, exec: GREEN.exec })).toMatchObject({ result: "stopped" })
  expect(p.store.readRun("demo")!.status).toBe("waiting")
})

test("T408: a double resume (two stores, as two processes) has exactly one winner; a replay is already-resumed", async () => {
  const p = project()
  register(p, KINDS.pr!)
  const outcome = { version: 1, waitId: "w1", generation: 1, observedAt: 1, outcome: "resolved" }
  const a = storePorts(new Store(p.root), "demo")
  const b = storePorts(new Store(p.root), "demo")
  const results = await Promise.all([resumeWait(a, { waitId: "w1", generation: 1, outcome }), resumeWait(b, { waitId: "w1", generation: 1, outcome })])
  expect(results.filter((r) => r.ok)).toHaveLength(1)
  expect(results.find((r) => !r.ok)).toMatchObject({ code: "E_WAIT_ALREADY_RESUMED" })
  expect(await resumeWait(a, { waitId: "w1", generation: 1, outcome })).toMatchObject({ ok: false, code: "E_WAIT_ALREADY_RESUMED" })
  expect(p.store.all("demo").filter((e) => e.type === "wait-resumed")).toHaveLength(1)
  expect(p.store.readRun("demo")!.waitGeneration).toBe(2)
})

test("T408: a resume across a host restart: the outcome the dead evaluator journalled resumes the run from a fresh store", async () => {
  const p = project()
  register(p, KINDS.task!)
  // The first evaluator journals its outcome and dies before resuming (no resume hook), leaving its claim marker.
  const c = clock()
  expect(await awaitWait({ ports: storePorts(p.store, "demo"), waitId: "w1", generation: 1, exec: GREEN.exec, now: c.now, sleep: c.sleep, pid: 999_999 })).toMatchObject({ result: "resolved" })
  const restarted = new Store(p.root)
  const resumed = await resumeWait(storePorts(restarted, "demo"), { waitId: "w1", generation: 1 })
  expect(resumed).toMatchObject({ ok: true, outcome: { outcome: "resolved" } })
  expect(restarted.readRun("demo")!.status).toBe("running")
})

test("T408: the evaluator is single-flight per (waitId, generation); a dead holder's marker is taken over", async () => {
  const p = project()
  register(p, KINDS.ci!)
  const dir = join(p.store.locate("demo"), "evidence", "r1")
  expect(claimMarker(dir, "await-claim-w1-1", process.pid)).toBe(true)
  expect(await awaitWait({ ports: storePorts(p.store, "demo"), waitId: "w1", generation: 1, exec: GREEN.exec })).toMatchObject({ result: "busy" })
  const q = project()
  register(q, KINDS.ci!)
  const dead = join(q.store.locate("demo"), "evidence", "r1")
  expect(claimMarker(dead, "await-claim-w1-1", 999_999)).toBe(true)
  const c = clock()
  expect(await awaitWait({ ports: storePorts(q.store, "demo"), waitId: "w1", generation: 1, exec: GREEN.exec, now: c.now, sleep: c.sleep })).toMatchObject({ result: "resolved" })
})

test("T408: a legacy goal_wait still works: a timer descriptor with until, generation previous + 1, read by the loop; a pre-T408 {until, reason} still reads", () => {
  const p = project({ waitGeneration: 4 })
  const persisted: unknown[] = []
  const host = { contractOf: () => undefined, persist: (_s: RunState, o?: { announce?: unknown[] }) => {
      persisted.push(...(o?.announce ?? []))
      return { written: true as const, revision: 1 }
    }, notice: () => {}, blockerRepeats: 3 }
  expect(scheduleWait(host, p.run, { seconds: 60, reason: "ci" })).toContain("60s")
  const wait = p.run.wait as GoalExternalWait & { until: number }
  expect(wait).toMatchObject({ kind: "timer", generation: 5, holder: { goalSlug: "demo", runId: "r1" }, cadence: { minIntervalMs: 10_000, maxIntervalMs: 3_000_000, factor: 2 }, evaluation: "host" })
  expect(persisted[0]).toMatchObject({ type: "wait", seconds: 60, waitId: wait.waitId, generation: 5 })
  const signals = { turn: "succeeded" as const, changed: true, progressRecorded: true, stepsChanged: false, activeStalled: false, stallReason: "", onStall: "pause" as const, budgetRatio: 0, backstop: false, cooldownMs: 1000, now: wait.until - 5000 }
  const limits = { blockerRepeats: 3, stallTurns: 5, recoveryAt: 3, backstopTurns: 100 }
  p.run.turn = 2
  expect(decide(p.run, signals, limits)).toMatchObject({ kind: "schedule", delayMs: 5000, waiting: { reason: "ci" } })
  p.run.wait = { until: signals.now + 7000, reason: "old" }
  expect(decide(p.run, signals, limits)).toMatchObject({ kind: "schedule", delayMs: 7000 })
  // A host-evaluated wait schedules no model turn before its next check.
  p.run.wait = { ...wait, kind: "task", ref: "T1", awaits: ["done"], nextCheckAt: signals.now + 3000 } as unknown as GoalExternalWait
  expect(decide(p.run, signals, limits)).toMatchObject({ kind: "schedule", delayMs: 3000, waiting: {} })
})

test("T408: waitStall flags a host wait nobody checks, with the await remedy; status shows the wait summary", () => {
  const p = project()
  const wait = register(p, KINDS.pr!, Date.now() - 60_000)
  const stall = waitStallOf(p.store.readRun("demo")!)
  expect(stall).toMatchObject({ waitId: "w1", generation: 1, remedy: "cleo-goal await demo --wait w1 --generation 1" })
  expect(waitStallOf({ ...p.run, wait: { ...wait, lastCheckedAt: Date.now() - 1000 } })).toBeUndefined()
  expect(waitStallOf({ ...p.run, wait: { ...wait, lastCheckedAt: Date.now() - 9000 } })).toBeDefined()
  const state = goalState(p.store, "demo")
  expect(state.wait).toMatchObject({ kind: "pr", awaits: "merged", checks: 0, lastError: null })
  expect(state.waitStall?.remedy).toContain("cleo-goal await demo")
  expect(state.holds.find((h) => h.kind === "wait")).toMatchObject({ reason: "waiting on it" })
  const dir = join(p.store.locate("demo"), "evidence", "r1")
  expect(state.waitEvaluator).toEqual({ pid: null, live: false })
  expect(claimMarker(dir, "await-claim-w1-1", 999_999)).toBe(true)
  expect(goalState(p.store, "demo").waitEvaluator).toEqual({ pid: 999_999, live: false })
  expect(claimMarker(dir, "await-claim-w1-1", process.pid)).toBe(true)
  expect(goalState(p.store, "demo").waitEvaluator).toEqual({ pid: process.pid, live: true })
  const old = new Date(Date.now() - markerStaleMs(wait) - 1000)
  utimesSync(join(dir, "await-claim-w1-1"), old, old)
  expect(goalState(p.store, "demo").waitEvaluator).toEqual({ pid: process.pid, live: false })
})

test("T425: revive leaves no-await alone, preserves a live evaluator and replaces a stale marker", () => {
  const p = project()
  const wait = register(p, KINDS.ci!)
  p.store.ledger("demo", waitLine(wait, { source: "ocg-wait", evaluator: "none" }))
  expect(reviveWaits(p.store, {}, { spawn: () => { throw new Error("must not start") } })).toEqual([
    { slug: "demo", waitId: "w1", generation: 1, result: "skipped", reason: "no-await" },
  ])

  const legacy = project()
  const oldWait = register(legacy, KINDS.ci!)
  legacy.store.ledger("demo", waitLine(oldWait, { source: "ocg-wait" }))
  expect(reviveWaits(legacy.store, {})).toMatchObject([{ result: "skipped", reason: "legacy-no-await" }])
  expect(claimMarker(join(legacy.store.locate("demo"), "evidence", "r1"), "await-claim-w1-1", 999_999)).toBe(true)
  expect(reviveWaits(legacy.store, {}, { spawn: () => ({ ok: true as const, pid: 42, command: ["test"] }) })).toMatchObject([{ result: "started", pid: 42 }])

  const q = project()
  const live = register(q, KINDS.ci!)
  q.store.ledger("demo", waitLine(live, { source: "ocg-wait", evaluator: "detached" }))
  const dir = join(q.store.locate("demo"), "evidence", "r1")
  expect(claimMarker(dir, "await-claim-w1-1", process.pid)).toBe(true)
  expect(reviveWaits(q.store, {})).toEqual([
    { slug: "demo", waitId: "w1", generation: 1, result: "live", reason: "evaluator-is-live", pid: process.pid },
  ])
  const old = new Date(Date.now() - markerStaleMs(live) - 1000)
  utimesSync(join(dir, "await-claim-w1-1"), old, old)
  expect(reviveWaits(q.store, {}, { spawn: () => ({ ok: true as const, pid: 42, command: ["test"] }) })).toEqual([
    { slug: "demo", waitId: "w1", generation: 1, result: "started", reason: "evaluator-was-not-live", pid: 42 },
  ])
})

test("T425: a paused evaluator replaced by a live successor makes no later check, write or resume", async () => {
  const p = project()
  const wait = register(p, KINDS.ci!)
  let now = Date.now()
  const initial = p.store.readRun("demo", { fresh: true })!
  ;(initial.wait as GoalExternalWait).nextCheckAt = now + 1000
  expect(storePorts(p.store, "demo").write(initial)).toBe(true)
  const checks: string[] = []
  const writes: string[] = []
  const resumed: string[] = []
  const exec = (label: string): WaitExec => async () => {
    checks.push(label)
    return { exit: 0, stdout: JSON.stringify([{ databaseId: 9, status: "completed", conclusion: "success", headSha: "abc", url: "u" }]), stderr: "" }
  }
  const tracked = (label: string, ports: WaitPorts): WaitPorts => ({ ...ports, write: (run, announce) => {
    writes.push(label)
    return ports.write(run, announce)
  } })
  let signalA!: () => void, releaseA!: () => void, signalB!: () => void, releaseB!: () => void
  const aSleeping = new Promise<void>((resolve) => { signalA = resolve })
  const aGate = new Promise<void>((resolve) => { releaseA = resolve })
  const bSleeping = new Promise<void>((resolve) => { signalB = resolve })
  const bGate = new Promise<void>((resolve) => { releaseB = resolve })
  const aPorts = tracked("A", storePorts(p.store, "demo"))
  const bPorts = tracked("B", storePorts(new Store(p.root), "demo"))
  // Pids no process has: A is a holder that is gone (T416: a live process with its own start would keep its claim).
  const resultA = awaitWait({ ports: aPorts, waitId: "w1", generation: 1, pid: 999_001, now: () => now,
    sleep: async () => { signalA(); await aGate }, exec: exec("A"), resume: (outcome) => {
      resumed.push("A")
      return resumeWait(aPorts, { waitId: outcome.waitId, generation: outcome.generation, outcome })
    } })
  await aSleeping
  const dir = join(p.store.locate("demo"), "evidence", "r1")
  const old = new Date(now - markerStaleMs(wait) - 1000)
  utimesSync(join(dir, "await-claim-w1-1"), old, old)
  const resultB = awaitWait({ ports: bPorts, waitId: "w1", generation: 1, pid: 999_002, now: () => now,
    sleep: async () => { signalB(); await bGate }, exec: exec("B"), resume: (outcome) => {
      resumed.push("B")
      return resumeWait(bPorts, { waitId: outcome.waitId, generation: outcome.generation, outcome })
    } })
  await bSleeping
  now += 2000
  releaseA()
  expect(await resultA).toMatchObject({ result: "stopped", reason: "evaluator claim was replaced", waitId: "w1", generation: 1 })
  expect(checks).toEqual([])
  expect(writes).toEqual([])
  expect(resumed).toEqual([])
  releaseB()
  expect(await resultB).toMatchObject({ result: "resolved", outcome: { outcome: "resolved" } })
  expect(checks).toEqual(["B"])
  expect(writes.length).toBeGreaterThan(0)
  expect(writes.every((writer) => writer === "B")).toBe(true)
  expect(resumed).toEqual(["B"])
})

test("T416: a check with many external calls keeps its claim fresh, and a replaced one makes no further call", async () => {
  // Newest first; every completed run contains the commit, so the check compares all 30.
  const runs = Array.from({ length: 30 }, (_, n) => ({ databaseId: n, status: "completed", conclusion: "success", headSha: `h${n}`, url: `u${n}` }))
  const check = async (onCall: (marker: string, calls: number) => void) => {
    const p = project()
    const wait = register(p, { ...KINDS.ci, containsCommit: "abc" })
    const marker = join(p.store.locate("demo"), "evidence", "r1", "await-claim-w1-1")
    let calls = 0
    const exec: WaitExec = async (argv) => {
      onCall(marker, ++calls)
      return { exit: 0, stdout: JSON.stringify(argv.includes("list") ? runs : { status: "ahead" }), stderr: "" }
    }
    const result = await awaitWait({ ports: storePorts(p.store, "demo"), waitId: "w1", generation: 1, exec, ...clock() })
    return { result, calls, staleMs: markerStaleMs(wait) }
  }
  // Each call takes the 60 s it is allowed: the marker ages that much.
  let oldest = 0
  const slow = await check((marker) => {
    const at = new Date(statSync(marker).mtimeMs - 60_000)
    utimesSync(marker, at, at)
    oldest = Math.max(oldest, Date.now() - at.getTime())
  })
  expect(slow).toMatchObject({ result: { result: "resolved" }, calls: 31 })
  expect(oldest).toBeLessThan(slow.staleMs)

  const replaced = await check((marker, calls) => {
    if (calls === 2) writeFileSync(marker, JSON.stringify({ pid: process.pid, startedAt: Date.now(), nonce: "0".repeat(24) }))
  })
  expect(replaced).toMatchObject({ result: { result: "stopped", reason: "evaluator claim was replaced" }, calls: 2 })
})

test("T425: a claimed evaluator is SIGKILLed; racing revivers replace it and resume once", async () => {
  const p = project()
  const wait = register(p, KINDS.ci!)
  p.store.ledger("demo", waitLine(wait, { source: "ocg-wait", evaluator: "detached" }))
  const script = join(p.root, "revivable-await.ts")
  writeFileSync(script, `import { appendFileSync, existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Store } from ${JSON.stringify(join(import.meta.dir, "../../src/engine/store"))}
import { awaitWait, resumeWait, storePorts } from ${JSON.stringify(join(import.meta.dir, "../../src/engine/goal-wait"))}
const root = process.env.OCGOAL_TEST_ROOT!
const ports = storePorts(new Store(root), "demo")
const exec = async () => {
  appendFileSync(join(root, "evaluator-checks.jsonl"), String(process.pid) + "\\n")
  if (!existsSync(join(root, "first-killed"))) {
    writeFileSync(join(root, "first-killed"), String(process.pid))
    await new Promise(() => {})
  }
  return { exit: 0, stdout: JSON.stringify([{ databaseId: 9, status: "completed", conclusion: "success", headSha: "abc", url: "u" }]), stderr: "" }
}
const result = await awaitWait({ ports, waitId: "w1", generation: 1, exec, resume: (o) => resumeWait(ports, { waitId: o.waitId, generation: o.generation, outcome: o }) })
console.log(JSON.stringify(result))`)
  const children: { exited: Promise<number>; pid: number; signalCode: string | null }[] = []
  const spawn = () => {
    const child = Bun.spawn([process.execPath, script], { stdout: "ignore", stderr: "inherit", env: { ...process.env, OCGOAL_TEST_ROOT: p.root } })
    children.push(child)
    return { ok: true as const, pid: child.pid, command: ["test"] }
  }
  expect(reviveWaits(p.store, {}, { spawn })).toMatchObject([{ result: "started" }])
  for (let n = 0; n < 500 && !existsSync(join(p.root, "first-killed")); n++) await Bun.sleep(10)
  const killed = Number(readFileSync(join(p.root, "first-killed"), "utf8"))
  process.kill(killed, "SIGKILL")
  await children[0]!.exited
  expect(children[0]!.signalCode).toBe("SIGKILL")
  expect(reviveWaits(p.store, {}, { spawn })).toMatchObject([{ result: "started" }])
  expect(reviveWaits(p.store, {}, { spawn })).toMatchObject([{ result: "started" }])
  await Promise.all(children.map((child) => child.exited))
  expect(p.store.readRun("demo", { fresh: true })).toMatchObject({ status: "running", waitGeneration: 2 })
  // the other process appends its ledger line just after it wrote the run
  for (let n = 0; n < 500 && !p.store.all("demo").some((event) => event.type === "wait-resumed"); n++) await Bun.sleep(10)
  expect(p.store.all("demo").filter((event) => event.type === "wait-resumed")).toHaveLength(1)
  const evaluatorChecks = readFileSync(join(p.root, "evaluator-checks.jsonl"), "utf8").trim().split("\n")
  expect(evaluatorChecks).toHaveLength(2)
  expect(evaluatorChecks[0]).toBe(String(killed))
  expect([String(children[1]!.pid), String(children[2]!.pid)]).toContain(evaluatorChecks[1])
  expect(reviveWaits(p.store, {}, { spawn })).toEqual([])
})

test("T425: a successor inherits detached and mirror state; revival restores both and strips tick state", async () => {
  const moved = stub([
    ["--commit abc", { stdout: [] }],
    ["--branch main", { stdout: [{ databaseId: 10, status: "in_progress", headSha: "def" }] }],
    ["--commit def", { stdout: [{ databaseId: 10, status: "completed", conclusion: "success", headSha: "def", url: "u2" }] }],
  ])
  const p = project()
  const initial = register(p, KINDS.ci!)
  p.store.ledger("demo", waitLine(initial, { source: "ocg-wait", evaluator: "detached", mirror: true }))
  const c = clock()
  expect(await awaitWait({ ports: storePorts(p.store, "demo"), waitId: "w1", generation: 1, exec: moved.exec, now: c.now, sleep: c.sleep })).toMatchObject({ result: "resolved", generation: 2 })
  const successor = p.store.readRun("demo")!.wait as GoalExternalWait
  const registration = p.store.all("demo").findLast((event) => event.type === "wait" && event.waitId === successor.waitId)
  expect(registration).toMatchObject({ source: "ocg-wait", evaluator: "detached", mirror: true })
  const dir = join(p.store.locate("demo"), "evidence", "r1")
  const old = new Date(Date.now() - markerStaleMs(successor) - 1000)
  utimesSync(join(dir, `await-claim-${successor.waitId}-${successor.generation}`), old, old)
  const environments: Record<string, string | undefined>[] = []
  const result = reviveWaits(p.store, { CLEO_GOAL_TICK_DEADLINE_MS: "100", CLEO_HOOK_PROVIDER: "codex", OCGOAL_CLEO_WAIT_MIRROR: "0" }, {
    spawn: (_root, _slug, _wait, env) => {
      environments.push(env)
      return { ok: true as const, pid: 42, command: ["test"] }
    },
  })
  expect(result).toMatchObject([{ result: "started", waitId: successor.waitId, generation: 2 }])
  expect(environments).toHaveLength(1)
  expect(environments[0]).toMatchObject({ OCGOAL_CLEO_WAIT_MIRROR: "1" })
  expect(environments[0]?.CLEO_GOAL_TICK_DEADLINE_MS).toBeUndefined()
  expect(environments[0]?.CLEO_HOOK_PROVIDER).toBeUndefined()

  const q = project()
  const off = register(q, KINDS.ci!)
  q.store.ledger("demo", waitLine(off, { source: "ocg-wait", evaluator: "detached", mirror: false }))
  expect(claimMarker(join(q.store.locate("demo"), "evidence", "r1"), "await-claim-w1-1", 999_999)).toBe(true)
  const offEnvironments: Record<string, string | undefined>[] = []
  reviveWaits(q.store, { OCGOAL_CLEO_WAIT_MIRROR: "1" }, {
    spawn: (_root, _slug, _wait, env) => {
      offEnvironments.push(env)
      return { ok: true as const, pid: 43, command: ["test"] }
    },
  })
  expect(offEnvironments[0]?.OCGOAL_CLEO_WAIT_MIRROR).toBeUndefined()
})

test("T425: the real Stop tick revives a claimed evaluator killed by SIGKILL", async () => {
  const p = project()
  const wait = register(p, KINDS.ci!)
  p.store.ledger("demo", waitLine(wait, { source: "ocg-wait", evaluator: "detached", mirror: false }))
  const gh = join(p.root, "fake-gh.mjs")
  writeFileSync(gh, `#!${process.execPath}
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
const root = process.env.OCGOAL_TEST_ROOT
if (!existsSync(join(root, "tick-killed"))) {
  writeFileSync(join(root, "tick-killed"), String(process.pid))
  setInterval(() => {}, 1000)
} else {
  console.log(JSON.stringify([{ databaseId: 9, status: "completed", conclusion: "success", headSha: "abc", url: "u" }]))
}`)
  chmodSync(gh, 0o755)
  const env = { ...process.env, OCGOAL_GH_BIN: gh, OCGOAL_TEST_ROOT: p.root, CLEO_HOOK_PROVIDER: "claude-code" }
  const first = spawnAwait(p.root, "demo", wait, env)
  if (!first.ok) throw new Error(first.error)
  for (let n = 0; n < 500 && !existsSync(join(p.root, "tick-killed")); n++) await Bun.sleep(10)
  const killed = Number(readFileSync(join(p.root, "tick-killed"), "utf8"))
  process.kill(first.pid, "SIGKILL")
  process.kill(killed, "SIGKILL")
  await runTick(JSON.stringify({ session_id: "s1" }), { projectRoot: p.root, env })
  for (let n = 0; n < 500 && p.store.readRun("demo", { fresh: true })?.status !== "running"; n++) await Bun.sleep(10)
  expect(p.store.readRun("demo", { fresh: true })).toMatchObject({ status: "running", waitGeneration: 2 })
  // the other process appends its ledger line just after it wrote the run
  for (let n = 0; n < 500 && !p.store.all("demo").some((event) => event.type === "wait-resumed"); n++) await Bun.sleep(10)
  expect(p.store.all("demo").filter((event) => event.type === "wait-resumed")).toHaveLength(1)
})

test("T408: registration validation refusals", () => {
  const p = project()
  const refuse = (extra: Record<string, unknown>, text: string) => {
    const result = validateDescriptor({ ...descriptor(p.run, KINDS.ci!), ...extra }, p.run, 1_000)
    expect(result.ok).toBe(false)
    expect((result as { reason: string }).reason).toContain(text)
  }
  refuse({ version: 2 }, "version")
  refuse({ kind: "fax" }, "kind")
  refuse({ generation: 3 }, "generation must be 1")
  refuse({ holder: { goalSlug: "demo", runId: "other" } }, "holder")
  refuse({ cadence: { minIntervalMs: 10, maxIntervalMs: 5, factor: 2 } }, "cadence")
  refuse({ headSha: undefined }, "a ci wait needs")
  refuse({ repository: "-x/y" }, "a ci wait needs")
  refuse({ expiresAt: 10 }, "expiresAt")
  refuse({ maxChecks: 0 }, "maxChecks")
  expect(validateDescriptor({ ...descriptor(p.run, KINDS.task!), awaits: [] }, p.run).ok).toBe(false)
  expect(validateDescriptor({ ...descriptor(p.run, KINDS.task!), awaits: ["finished"] }, p.run).ok).toBe(false)
  expect(validateDescriptor("{}", p.run).ok).toBe(false)
  expect(validateDescriptor({ ...descriptor(p.run, KINDS.ci!), evaluation: "model" }, p.run)).toMatchObject({ ok: false, code: "E_WAIT_UNSUPPORTED" })
  expect(validateDescriptor({ ...descriptor(p.run, KINDS.ci!), wake: "event" }, p.run)).toMatchObject({ ok: false, code: "E_WAIT_UNSUPPORTED" })
  expect(validateDescriptor({ ...descriptor(p.run, KINDS.ci!), evaluation: "oracle" }, p.run)).toMatchObject({ ok: false, code: "E_WAIT_INVALID" })
  expect(validateDescriptor(descriptor(p.run, KINDS.ci!), p.run).ok).toBe(true)
})

test("T408: a CLEO mirror's refusal wins over the local resume; its acceptance lets the local CAS run; inert by default", async () => {
  const outcome = { version: 1, waitId: "w1", generation: 1, observedAt: 1, outcome: "resolved" }
  const mirror = (answer: Awaited<ReturnType<CleoWaitMirror["resume"]>>) => {
    const seen: unknown[] = []
    return { seen, mirror: { record: () => ({ ok: true as const, authoritative: true }), outcome: () => ({ ok: true as const, authoritative: true }), cancel: () => ({ ok: true as const, authoritative: true }), resume: (r: unknown) => {
      seen.push(r)
      return answer
    } } satisfies CleoWaitMirror }
  }
  const p = project()
  register(p, { ...KINDS.pr, holder: { goalSlug: "demo", runId: "r1", taskId: "T408" } })
  const refusing = mirror({ ok: false, code: "E_WAIT_STALE_GENERATION", reason: "cleo holds generation 3", currentGeneration: 3 })
  expect(await resumeWait(storePorts(p.store, "demo"), { waitId: "w1", generation: 1, outcome, mirror: refusing.mirror })).toMatchObject({ ok: false, code: "E_WAIT_STALE_GENERATION", currentGeneration: 3 })
  expect(refusing.seen).toEqual([{ version: 1, waitId: "w1", generation: 1 }])
  expect(p.store.readRun("demo")!.status).toBe("waiting")
  expect(p.store.all("demo").some((e) => e.type === "wait-resumed")).toBe(false)
  const accepting = mirror({ ok: true, authoritative: true })
  expect(await resumeWait(storePorts(p.store, "demo"), { waitId: "w1", generation: 1, outcome, mirror: accepting.mirror })).toMatchObject({ ok: true })
  expect(p.store.readRun("demo")!.status).toBe("running")
  expect(mirrorFromEnv({})).toBe(noopMirror)
  expect(mirrorFromEnv({ OCGOAL_CLEO_WAIT_MIRROR: "1" }, () => 1)).toBe(noopMirror)
  expect(mirrorFromEnv({ OCGOAL_CLEO_WAIT_MIRROR: "1" }, () => 0)).not.toBe(noopMirror)
  expect(await noopMirror.resume({ version: 1, waitId: "w1", generation: 1 })).toEqual({ ok: true, authoritative: false })
})

test("T408: a resumed run with an Orca driver continues once through the drive reporter, naming the outcome", async () => {
  const p = project({ driver: { kind: "orca", terminal: "term_abc", at: 1 } })
  register(p, KINDS.issue!)
  const outcome = { version: 1, waitId: "w1", generation: 1, observedAt: 1, outcome: "resolved" }
  const resumed = await resumeWait(storePorts(p.store, "demo"), { waitId: "w1", generation: 1, outcome })
  if (!resumed.ok) throw new Error(resumed.reason)
  const requests: unknown[] = []
  const via = continueAfterResume({ store: p.store, root: p.root, run: resumed.run, wait: resumed.wait, outcome: resumed.outcome, drive: (r) => {
    requests.push(r)
    return { ok: true, pid: 7, command: [] }
  } })
  expect(via).toEqual({ via: "drive", pid: 7 })
  expect(requests[0]).toMatchObject({ slug: "demo", runId: "r1", terminal: "term_abc" })
  const file = (requests[0] as { promptFile: string }).promptFile
  expect(existsSync(file)).toBe(true)
  expect(await Bun.file(file).text()).toContain("issue wait on o/r#7 ended: resolved")
  expect(p.store.all("demo").find((e) => e.type === "driving")).toMatchObject({ source: "wait-resume", waitId: "w1" })
})

const OUTCOME = { version: 1, waitId: "w1", generation: 1, observedAt: 1, outcome: "resolved" }
const resumeMarkers = (p: ReturnType<typeof project>) => readdirSync(join(p.store.locate("demo"), "evidence", "r1")).filter((f) => f.startsWith("wait-resume-"))

test("T408: a resume that loses the revision fence to a concurrent wait-checked write retries once and succeeds; a resume that keeps losing releases its claim", async () => {
  const p = project()
  register(p, KINDS.pr!)
  const ports = storePorts(p.store, "demo")
  let writes = 0
  // The first write loses: the evaluator's wait-checked line lands first and moves the revision.
  const racing: WaitPorts = { ...ports, write: (run, announce) => {
      if (writes++ === 0) {
        const other = p.store.readRun("demo")!
        ;(other.wait as GoalExternalWait).checks += 1
        expect(ports.write(other, [{ type: "wait-checked", waitId: "w1", generation: 1, checks: 1 }])).toBe(true)
      }
      return ports.write(run, announce)
    } }
  expect(await resumeWait(racing, { waitId: "w1", generation: 1, outcome: OUTCOME })).toMatchObject({ ok: true })
  expect(writes).toBe(2)
  expect(p.store.readRun("demo")).toMatchObject({ status: "running", waitGeneration: 2 })
  expect(p.store.all("demo").filter((e) => e.type === "wait-resumed")).toHaveLength(1)

  const q = project()
  register(q, KINDS.pr!)
  const qports = storePorts(q.store, "demo")
  const losing: WaitPorts = { ...qports, write: () => false }
  expect(await resumeWait(losing, { waitId: "w1", generation: 1, outcome: OUTCOME })).toMatchObject({ ok: false, code: "E_WAIT_STALE_GENERATION", currentGeneration: 1 })
  expect(resumeMarkers(q)).toEqual([])
  expect(q.store.readRun("demo")!.status).toBe("waiting")
  // Nothing stranded: the next resume wins.
  expect(await resumeWait(qports, { waitId: "w1", generation: 1, outcome: OUTCOME })).toMatchObject({ ok: true })
  expect(q.store.readRun("demo")!.status).toBe("running")
})

test("T408: a real race: resume with an outcome while the await loop writes wait-checked; the resume wins once and the loop stops", async () => {
  const p = project()
  register(p, { ...KINDS.pr, holder: { goalSlug: "demo", runId: "r1", taskId: "T408" } })
  const pending = stub([["pr view", { stdout: { state: "OPEN", url: "u" } }]])
  let checked!: () => void
  const firstCheck = new Promise<void>((resolve) => {
    checked = resolve
  })
  let release!: () => void
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  // The mirror's answer yields until the loop has journalled a check, so the resume writes over a moved revision.
  const mirror: CleoWaitMirror = { record: () => ({ ok: true, authoritative: false }), outcome: () => ({ ok: true, authoritative: false }), cancel: () => ({ ok: true, authoritative: false }), resume: async () => {
      await firstCheck
      return { ok: true, authoritative: true }
    } }
  const resume = resumeWait(storePorts(new Store(p.root), "demo"), { waitId: "w1", generation: 1, outcome: OUTCOME, mirror })
  const c = clock()
  const loop = awaitWait({ ports: storePorts(new Store(p.root), "demo"), waitId: "w1", generation: 1, exec: pending.exec, now: c.now, sleep: async () => {
      checked()
      await released
    } })
  expect(await resume).toMatchObject({ ok: true })
  release()
  expect(await loop).toMatchObject({ result: "stopped" })
  const lines = p.store.all("demo")
  expect(lines.filter((e) => e.type === "wait-checked")).toHaveLength(1)
  expect(lines.filter((e) => e.type === "wait-resumed")).toHaveLength(1)
  expect(lines.some((e) => e.type === "wait-resume-refused")).toBe(false)
  expect(p.store.readRun("demo")).toMatchObject({ status: "running", waitGeneration: 2 })
})

test("T408: a claim marker unrefreshed past its stale window is taken over even when its pid is alive (pid reuse, T416: a process with another start); the loop refreshes it", async () => {
  const p = project()
  const wait = register(p, KINDS.ci!)
  const dir = join(p.store.locate("demo"), "evidence", "r1")
  const name = "await-claim-w1-1"
  const staleMs = markerStaleMs(wait)
  expect(staleMs).toBe(3 * 180_000)
  // A live pid (this process) holds it, freshly: refused.
  expect(claimMarker(dir, name, process.pid)).toBe(true)
  expect(claimMarker(dir, name, 4242, staleMs)).toBe(false)
  // The same marker with no heartbeat for longer than the window, its pid now another process's (another start): dead.
  const marker = JSON.parse(readFileSync(join(dir, name), "utf8"))
  expect(typeof marker.processStart).toBe("string")
  writeFileSync(join(dir, name), JSON.stringify({ ...marker, processStart: "Thu Jan  1 00:00:00 1970" }))
  const old = new Date(Date.now() - staleMs - 60_000)
  utimesSync(join(dir, name), old, old)
  const c = clock()
  expect(await awaitWait({ ports: storePorts(p.store, "demo"), waitId: "w1", generation: 1, exec: GREEN.exec, now: c.now, sleep: c.sleep })).toMatchObject({ result: "resolved" })
  expect(Date.now() - statSync(join(dir, name)).mtimeMs).toBeLessThan(staleMs)
  expect(readdirSync(dir).filter((f) => f.includes(".dead-"))).toEqual([])
})

test("T416: a wall clock set forward does not replace a live holder: the same process, with the same start, keeps its claim", () => {
  const dir = mkdtempSync(join(tmpdir(), "goal-wait-clock-"))
  const holder = spawn("sleep", ["30"])
  try {
    expect(claimMarker(dir, "m", holder.pid!)).toBe(true)
    // every marker ages at once when the clock jumps an hour ahead
    const old = new Date(Date.now() - 3_600_000)
    utimesSync(join(dir, "m"), old, old)
    expect(claimMarker(dir, "m", 4242, 60_000)).toBe(false)
    // once the holder is gone, the marker is taken over
    holder.kill("SIGKILL")
    Bun.sleepSync(200)
    expect(claimMarker(dir, "m", 4242, 60_000)).toBe(true)
  } finally {
    holder.kill("SIGKILL")
  }
})

test("T416: a process's start reads the same whatever the caller's time zone, and on Linux comes from /proc", () => {
  const read = (tz: string) => spawnSync(process.execPath, ["-e", `const { processStart } = await import(${JSON.stringify(join(import.meta.dir, "../../src/engine/goal-wait"))}); process.stdout.write(String(processStart(${process.pid})))`], { encoding: "utf8", env: { ...process.env, TZ: tz, LANG: tz === "UTC" ? "C" : "de_DE.UTF-8" } }).stdout
  const here = read("UTC")
  expect(here).not.toBe("undefined")
  expect(read("Pacific/Kiritimati")).toBe(here)
  if (process.platform === "linux") expect(here).toMatch(/^linux:[0-9a-f-]+:\d+$/)
  expect(processStart(999_999)).toBeUndefined()
})

test("T408: a resume that loses the race to another process's resume answers already resumed only when the winner's line proves it", async () => {
  // Between the loser's read and its write, another process moves the run past this generation and clears the wait. What it
  // journals decides the answer: this wait's wait-resumed line (even late), a successor's, or nothing (a take-over).
  for (const kind of ["line", "late line", "successor", "nothing"] as const) {
    const p = project()
    const wait = register(p, KINDS.ci!)
    const outcome = { version: 1 as const, waitId: wait.waitId, generation: wait.generation, observedAt: 2_000, outcome: "resolved" as const }
    const mine = storePorts(p.store, "demo")
    const other = storePorts(new Store(p.root), "demo")
    let raced = false
    const loser: WaitPorts = { ...mine, write: (run, announce) => {
      if (!raced) {
        raced = true
        const won = other.read()!
        won.waitGeneration = wait.generation + (kind === "successor" ? 2 : 1)
        won.wait = undefined
        won.status = "running"
        const line = { type: "wait-resumed", waitId: wait.waitId, generation: wait.generation, outcome }
        const succ = { type: "wait-resumed", waitId: "w-next", generation: wait.generation + 1, outcome: { ...outcome, waitId: "w-next", generation: wait.generation + 1 } }
        expect(other.write(won, kind === "line" ? [line] : kind === "successor" ? [succ] : [])).toBe(true)
        if (kind === "late line") setTimeout(() => other.ledger(line), 30)
      }
      return mine.write(run, announce)
    } }
    const result = await resumeWait(loser, { waitId: wait.waitId, generation: wait.generation, outcome })
    expect(result, kind).toMatchObject({ ok: false, code: kind === "line" || kind === "late line" ? "E_WAIT_ALREADY_RESUMED" : "E_WAIT_STALE_GENERATION" })
  }
})

test("T408: concurrent takeovers of one dead marker (separate processes) have exactly one winner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "goal-wait-claim-"))
  expect(claimMarker(dir, "m", 999_999)).toBe(true)
  const script = join(dir, "..", `claim-${Date.now()}.ts`)
  writeFileSync(script, `import { claimMarker } from ${JSON.stringify(join(import.meta.dir, "../../src/engine/goal-wait"))}
const at = Number(process.argv[3]); while (Date.now() < at) {}
console.log(claimMarker(process.argv[2]!, "m", process.pid, 600_000) ? "won" : "lost")
// Stay alive (a live holder) until every taker has tried.
await Bun.sleep(at + 2000 - Date.now())`)
  const at = Date.now() + 1500
  const outs = await Promise.all(Array.from({ length: 8 }, () => new Response(Bun.spawn([process.execPath, script, dir, String(at)], { stdout: "pipe" }).stdout).text()))
  expect(outs.map((o) => o.trim()).filter((o) => o === "won")).toHaveLength(1)
  expect(outs.map((o) => o.trim()).filter((o) => o === "lost")).toHaveLength(7)
  expect(readdirSync(dir).sort()).toEqual(["m"])
})

test("T408: the CLI mirror speaks CLEO's cleo goal wait record|outcome|resume argument shapes (T15869 ea654a5)", async () => {
  const seen = stub([["goal wait", { stdout: { success: true, data: {} } }]])
  const mirror = cleoCliMirror(seen.exec, "cleo")
  const wait = { version: 1, waitId: "w1", generation: 1 } as unknown as GoalExternalWait
  expect(await mirror.record(wait)).toEqual({ ok: true, authoritative: true })
  await mirror.outcome(OUTCOME as GoalWaitOutcome)
  await mirror.resume({ version: 1, waitId: "w1", generation: 1 })
  await mirror.cancel({ version: 1, waitId: "w1", generation: 1, reason: "goal demo archived" })
  expect(seen.calls).toEqual([
    ["cleo", "goal", "wait", "record", "--descriptor", JSON.stringify(wait)],
    ["cleo", "goal", "wait", "outcome", "--outcome", JSON.stringify(OUTCOME)],
    ["cleo", "goal", "wait", "resume", "--wait", "w1", "--generation", "1"],
    ["cleo", "goal", "wait", "cancel", "--wait", "w1", "--generation", "1", "--reason", "goal demo archived"],
  ])
  const refusing = stub([["goal wait", { exit: 1, stdout: { success: false, error: { code: "E_WAIT_ALREADY_RESUMED", message: "Goal wait resume refused", details: { currentGeneration: 2 } } } }]])
  expect(await cleoCliMirror(refusing.exec).resume({ version: 1, waitId: "w1", generation: 1 })).toMatchObject({ ok: false, code: "E_WAIT_ALREADY_RESUMED", currentGeneration: 2 })
})

test("T408: archiving a goal that waits cancels the wait in CLEO's record, only for a wait held for a CLEO task; a refusal is journalled", async () => {
  const cancels: unknown[] = []
  const answer = { current: { ok: true, authoritative: true } as Awaited<ReturnType<CleoWaitMirror["cancel"]>> }
  const mirror: CleoWaitMirror = { ...noopMirror, cancel: (r) => {
      cancels.push(r)
      return answer.current
    } }
  const p = project()
  register(p, { ...KINDS.pr, holder: { goalSlug: "demo", runId: "r1", taskId: "T408" } })
  const ports = storePorts(p.store, "demo")
  await cancelWaitMirror(ports, mirror, p.store.readRun("demo")!, "archived")
  expect(cancels).toEqual([{ version: 1, waitId: "w1", generation: 1, reason: "archived" }])
  answer.current = { ok: false, code: "E_WAIT_NOT_FOUND", reason: "no such wait" }
  await cancelWaitMirror(ports, mirror, p.store.readRun("demo")!, "archived")
  expect(p.store.all("demo").find((e) => e.type === "wait-mirror-refused")).toMatchObject({ waitId: "w1", code: "E_WAIT_NOT_FOUND" })
  // No task holder, a legacy wait, no wait, or no mirror: nothing is sent.
  const q = project()
  register(q, KINDS.pr!)
  await cancelWaitMirror(storePorts(q.store, "demo"), mirror, q.store.readRun("demo")!, "archived")
  await cancelWaitMirror(ports, mirror, { wait: { until: 1, reason: "old" } }, "archived")
  await cancelWaitMirror(ports, mirror, {}, "archived")
  await cancelWaitMirror(ports, undefined, p.store.readRun("demo")!, "archived")
  expect(cancels).toHaveLength(2)
})

test("T408: a takeover is serialized by an O_EXCL lock named for the dead marker's nonce (not its inode); a dead taker's lock gives way after the stale bound", () => {
  const dir = mkdtempSync(join(tmpdir(), "goal-wait-lock-"))
  expect(claimMarker(dir, "m", 999_999)).toBe(true)
  const dead = JSON.parse(readFileSync(join(dir, "m"), "utf8")) as { pid: number; nonce: string; startedAt: number }
  expect(dead.pid).toBe(999_999)
  expect(dead.nonce).toMatch(/^[0-9a-f]{24}$/)
  // Another taker holds the takeover of this very marker: we lose and the marker is untouched.
  writeFileSync(join(dir, `m.takeover-${dead.nonce}`), "")
  expect(claimMarker(dir, "m", process.pid)).toBe(false)
  expect(JSON.parse(readFileSync(join(dir, "m"), "utf8")).nonce).toBe(dead.nonce)
  // That taker died inside its lock: past the stale bound the next lock in sequence is taken, and the lock files go.
  const old = new Date(Date.now() - TAKEOVER_LOCK_STALE_MS - 5_000)
  utimesSync(join(dir, `m.takeover-${dead.nonce}`), old, old)
  expect(claimMarker(dir, "m", process.pid)).toBe(true)
  const fresh = JSON.parse(readFileSync(join(dir, "m"), "utf8")) as { pid: number; nonce: string }
  expect(fresh.pid).toBe(process.pid)
  expect(fresh.nonce).not.toBe(dead.nonce)
  expect(readdirSync(dir)).toEqual(["m"])
  // A lock named for a marker that is gone protects nothing: the live marker is not taken.
  writeFileSync(join(dir, `m.takeover-${dead.nonce}`), "")
  expect(claimMarker(dir, "m", 4242)).toBe(false)
})

/** CLEO's wait record in a file, so that it outlives a killed client. */
const CLEO_RECORD = `
import { existsSync, readFileSync, writeFileSync } from "node:fs"
export const cleo = (path, wait, outcome) => {
  const read = () => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { wait, outcome, status: "outcome" }
  return {
    record: () => ({ ok: true, authoritative: true }), outcome: () => ({ ok: true, authoritative: true }), cancel: () => ({ ok: true, authoritative: true }),
    show: () => read(),
    resume: ({ generation }) => {
      const held = read()
      if (held.wait.generation !== generation) return { ok: false, code: "E_WAIT_STALE_GENERATION", reason: "stale", currentGeneration: held.wait.generation }
      writeFileSync(path, JSON.stringify({ wait: { ...held.wait, generation: generation + 1 }, outcome: held.outcome, status: "resumed" }))
      return { ok: true, authoritative: true }
    },
  }
}`

/** A run waiting for a CLEO task, with its outcome journalled and CLEO's record beside it. */
async function mirrored() {
  const p = project()
  const wait = register(p, { ...KINDS.pr, holder: { goalSlug: "demo", runId: "r1", taskId: "T408" } })
  const ports = storePorts(p.store, "demo")
  ports.ledger({ type: "wait-resolved", waitId: "w1", generation: 1, outcome: OUTCOME })
  const module = join(p.root, "cleo-record.mjs")
  writeFileSync(module, CLEO_RECORD)
  const path = join(p.root, "cleo-record.json")
  const mirror = (await import(module)).cleo(path, wait, OUTCOME) as CleoWaitMirror
  const resumed = () => p.store.all("demo").filter((e) => e.type === "wait-resumed").length
  return { ...p, ports, module, path, mirror, wait, resumed }
}

/** Run a resume in its own process and SIGKILL it: after CLEO's answer, or between the marker and the run.json write. */
async function killedResume(p: Awaited<ReturnType<typeof mirrored>>, at: "after-cleo" | "before-write") {
  const script = join(p.root, "killed.ts")
  writeFileSync(script, `import { Store } from ${JSON.stringify(join(import.meta.dir, "../../src/engine/store"))}
import { resumeWait, storePorts } from ${JSON.stringify(join(import.meta.dir, "../../src/engine/goal-wait"))}
import { cleo } from ${JSON.stringify(p.module)}
const die = () => { process.kill(process.pid, "SIGKILL"); for (;;) {} }
const ports = storePorts(new Store(${JSON.stringify(p.root)}), "demo")
const mirror = cleo(${JSON.stringify(p.path)}, ${JSON.stringify(p.wait)}, ${JSON.stringify(OUTCOME)})
const after = ${at === "after-cleo"}
await resumeWait(after ? ports : { ...ports, write: die }, { waitId: "w1", generation: 1, mirror: after ? { ...mirror, resume: (r) => { mirror.resume(r); die() } } : mirror })`)
  const child = Bun.spawn([process.execPath, script], { stdout: "ignore", stderr: "inherit" })
  await child.exited
  expect(child.signalCode).toBe("SIGKILL")
  expect(p.store.readRun("demo", { fresh: true })).toMatchObject({ status: "waiting", waitGeneration: 1 })
  expect(p.resumed()).toBe(0)
}

test("T422: a bad or missing outcome is refused before CLEO is asked, and the wait still resumes", async () => {
  const p = await mirrored()
  let asked = 0
  const mirror: CleoWaitMirror = { ...p.mirror, resume: (r) => {
      asked++
      return p.mirror.resume(r)
    } }
  expect(await resumeWait(p.ports, { waitId: "w1", generation: 1, outcome: { ...OUTCOME, generation: 7 }, mirror })).toMatchObject({ ok: false, code: "E_WAIT_NOT_TERMINAL" })
  for (const bad of [{ observedAt: undefined }, { observedAt: "1" }, { observedAt: null }, { outcome: ["resolved"] }, { outcome: "failed" }, { outcome: "failed", evidence: [1] }, { outcome: "error" }])
    expect(await resumeWait(p.ports, { waitId: "w1", generation: 1, outcome: { ...OUTCOME, ...bad }, mirror })).toMatchObject({ ok: false, code: "E_WAIT_NOT_TERMINAL" })
  expect(await resumeWait({ ...p.ports, lines: () => [] }, { waitId: "w1", generation: 1, mirror })).toMatchObject({ ok: false, code: "E_WAIT_NOT_TERMINAL" })
  expect(asked).toBe(0)
  expect(await resumeWait(p.ports, { waitId: "w1", generation: 1, mirror })).toMatchObject({ ok: true })
  expect(p.resumed()).toBe(1)
})

test.each(["after-cleo", "before-write"] as const)("T422: a client killed %s is recovered by the next resume, exactly once", async (at) => {
  const p = await mirrored()
  await killedResume(p, at)
  expect(await resumeWait(p.ports, { waitId: "w1", generation: 1, mirror: p.mirror })).toMatchObject({ ok: true })
  expect(p.store.readRun("demo", { fresh: true })).toMatchObject({ status: "running", waitGeneration: 2 })
  expect(await resumeWait(p.ports, { waitId: "w1", generation: 1, mirror: p.mirror })).toMatchObject({ ok: false, code: "E_WAIT_ALREADY_RESUMED" })
  expect(p.resumed()).toBe(1)
})

test("T422: concurrent recoveries of one killed resume have one winner", async () => {
  const p = await mirrored()
  await killedResume(p, "after-cleo")
  const all = await Promise.all(Array.from({ length: 4 }, () => resumeWait(storePorts(new Store(p.root), "demo"), { waitId: "w1", generation: 1, mirror: p.mirror })))
  expect(all.filter((r) => r.ok)).toHaveLength(1)
  expect(p.resumed()).toBe(1)
})

test("T422: a resume CLEO gave to someone else stays refused, however often it is retried", async () => {
  // Nobody here asked before: a consumed generation alone is no proof, and a refused attempt does not become one.
  const p = await mirrored()
  await p.mirror.resume({ version: 1, waitId: "w1", generation: 1 })
  for (let i = 0; i < 2; i++) expect(await resumeWait(p.ports, { waitId: "w1", generation: 1, mirror: p.mirror })).toMatchObject({ ok: false, code: "E_WAIT_STALE_GENERATION", currentGeneration: 2 })
  expect(p.resumed()).toBe(0)

  // We asked and died, but CLEO's record is not that resume.
  const q = await mirrored()
  await killedResume(q, "after-cleo")
  const real = (await q.mirror.show!("w1"))!
  const others: Array<Awaited<ReturnType<NonNullable<CleoWaitMirror["show"]>>>> = [
    undefined,
    { ...real, status: "cancelled" },
    { ...real, wait: { ...real.wait, generation: 3 } },
    { ...real, wait: { ...real.wait, waitId: "w2" } },
    { ...real, wait: { ...real.wait, holder: { ...q.wait.holder, runId: "r2" } } },
    { ...real, wait: { ...real.wait, holder: { ...q.wait.holder, taskId: "T1" } } },
    { ...real, outcome: { ...real.outcome, observedAt: 2 } },
    { ...real, outcome: { ...real.outcome, waitId: "w2" } },
    { ...real, outcome: { ...real.outcome, generation: 2 } },
    { ...real, outcome: { ...real.outcome, outcome: "expired" } as Partial<GoalWaitOutcome> },
  ]
  for (const show of others) expect(await resumeWait(q.ports, { waitId: "w1", generation: 1, mirror: { ...q.mirror, show: () => show } })).toMatchObject({ ok: false, code: "E_WAIT_STALE_GENERATION" })
  expect(await resumeWait(q.ports, { waitId: "w1", generation: 1, mirror: { ...q.mirror, show: () => { throw new Error("no answer") } } })).toMatchObject({ ok: false })
  expect(q.resumed()).toBe(0)
  // CLEO before T15955 prints no status; the rest still proves it.
  expect(await resumeWait(q.ports, { waitId: "w1", generation: 1, mirror: { ...q.mirror, show: () => ({ wait: real.wait, outcome: real.outcome }) } })).toMatchObject({ ok: true })
})

test("T422: a live process's resume marker still refuses; an old one without a process is taken over", async () => {
  const p = await mirrored()
  const dir = p.ports.evidenceDir("r1")
  const marker = `wait-resume-${p.run.turn}-w1-1`
  const holder = Bun.spawn(["sleep", "30"])
  expect(claimMarker(dir, marker, holder.pid)).toBe(true)
  expect(await resumeWait(p.ports, { waitId: "w1", generation: 1 })).toMatchObject({ ok: false, code: "E_WAIT_ALREADY_RESUMED" })
  // Slow is not dead: age alone never takes a live process's marker.
  const old = new Date(Date.now() - 120_000)
  utimesSync(join(dir, marker), old, old)
  expect(await resumeWait(p.ports, { waitId: "w1", generation: 1 })).toMatchObject({ ok: false, code: "E_WAIT_ALREADY_RESUMED" })
  expect(existsSync(join(dir, marker))).toBe(true)
  holder.kill()
  await holder.exited
  // A marker as 0.14.8 wrote it: empty, so only its age can tell.
  writeFileSync(join(dir, marker), "")
  expect(await resumeWait(p.ports, { waitId: "w1", generation: 1 })).toMatchObject({ ok: false, code: "E_WAIT_ALREADY_RESUMED" })
  utimesSync(join(dir, marker), old, old)
  expect(await resumeWait(p.ports, { waitId: "w1", generation: 1 })).toMatchObject({ ok: true })
  expect(p.resumed()).toBe(1)
})

test("T417: a ci wait with containsCommit takes the earliest completed, non-cancelled run on the ref that contains the commit", async () => {
  const p = project()
  // Every run newest first, as gh lists them; "old" predates the commit. The recorded head's own run was cancelled.
  const run = (headSha: string, status: string, conclusion = "") => ({ databaseId: 1, status, conclusion, headSha, url: `run-${headSha}` })
  const gh = (runs: unknown[], extra: Parameters<typeof stub>[0] = []) =>
    stub([...extra, ["run list", { stdout: runs }], ["compare/abc...old", { stdout: { status: "behind" } }], ["compare/abc...abc", { stdout: { status: "identical" } }], ["compare/abc...", { stdout: { status: "ahead" } }]])
  const wait = register(p, { ...KINDS.ci, containsCommit: "abc" })
  const evaluate = (g: ReturnType<typeof stub>, w: GoalExternalWait = wait) => evaluateWait(w, g.exec)

  // Main keeps moving and nothing that contains the commit has finished: still pending, never superseded.
  const moving = gh([run("m3", "queued"), run("m2", "in_progress"), run("abc", "completed", "cancelled"), run("old", "completed", "success")])
  expect(await evaluate(moving)).toEqual({ state: "pending" })
  expect(moving.calls[0]).toEqual(["gh", "run", "list", "--repo", "o/r", "--workflow", "CI", "--branch", "main", "--limit", "100", "--json", "databaseId,status,conclusion,headSha,url"])
  // The earliest completed one wins over a newer one, and what ran before the commit does not count.
  const done = gh([run("m4", "in_progress"), run("m3", "completed", "failure"), run("m2", "completed", "success"), run("abc", "completed", "cancelled"), run("old", "completed", "failure"), run("older", "completed", "success")])
  expect(await evaluate(done)).toEqual({ state: "terminal", outcome: "resolved", evidence: ["run-m2"] })
  expect(done.calls.some((c) => c.join(" ").includes("...older"))).toBe(false)
  // A red run is a real answer, not a reason to look for a newer green one.
  const red = gh([run("m3", "completed", "success"), run("m2", "completed", "failure"), run("old", "completed", "success")])
  expect(await evaluate(red)).toEqual({ state: "terminal", outcome: "failed", evidence: ["run-m2", "conclusion failure"] })
  expect(await evaluate(red, { ...wait, awaits: "completed" } as GoalExternalWait)).toMatchObject({ outcome: "resolved" })
  // A read that fails is pending with its error, never a verdict.
  expect(await evaluate(gh([run("m2", "completed", "success")], [["compare/", { exit: 1, stderr: "HTTP 502" }]]))).toEqual({ state: "pending", error: "HTTP 502" })

  // Through the loop: a moving main ends in one resume at the same generation, with no supersession.
  let polls = 0
  const c = clock()
  const exec: WaitExec = (argv, ms) => (argv[1] === "run" && polls++ < 2 ? moving : done).exec(argv, ms)
  expect(await awaitWait({ ports: storePorts(p.store, "demo"), waitId: "w1", generation: 1, exec, now: c.now, sleep: c.sleep })).toMatchObject({ result: "resolved" })
  expect(polls).toBe(3)
  expect(p.store.all("demo").some((e) => e.type === "wait-superseded")).toBe(false)
  expect(await resumeWait(storePorts(p.store, "demo"), { waitId: "w1", generation: 1 })).toMatchObject({ ok: true, outcome: { outcome: "resolved", evidence: ["run-m2"] } })
  expect(p.store.readRun("demo")).toMatchObject({ status: "running", waitGeneration: 2 })
})
