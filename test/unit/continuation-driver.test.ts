import { afterAll, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { parseContract } from "../../src/contract/parse"
import { initialRun, type RunState } from "../../src/engine/state"
import { declaredDriver, tickAdapter } from "../../src/engine/harness"
import { delivered, driveArgs, driveReport, orcaCommand, sendReceipt, sendStage, spawnDrive, waitReceipt, type DriveRequest } from "../../src/engine/drive"
import { missingCapabilities, unsupportedCapability } from "../../src/engine/capabilities"
import { CONTINUATION_REMEDY, tick, type TickStore } from "../../src/engine/tick"
import { DRIVE_STALL_MS, driveStallOf } from "../../src/cli/goal-state"
import { Store, type LedgerEvent } from "../../src/engine/store"
import { goalStatus } from "../../src/cli/status"

// T401: a harness whose Stop hook cannot keep its agent working (Kimi) runs a goal when its launcher declares an external
// driver. The tick records a driving intent, starts the detached reporter (cleo-goal drive) and holds the session; the
// reporter waits for the worker's terminal to be idle, re-checks the run, types the prompt and records the outcome.
// Every orca here is a stub script; no real terminal is touched.

const SLUG = "demo"
const GOAL = `schema: goal/v1\nid: ${SLUG}\ntitle: demo goal\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: s\n    check: {kind: file, path: proof.txt}\nplan:\n  - {id: S1, title: first, proves: [C1]}\n`
const contract = parseContract(GOAL, { slug: SLUG }).contract!
const HOLD = JSON.stringify({ final: false })
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})
function temp(prefix = "ocg-drive-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
function project(): string {
  const root = temp()
  mkdirSync(join(root, ".opencode", "goals", SLUG), { recursive: true })
  return root
}
function storeOf(state: RunState, evidenceDir = temp()) {
  const runs = new Map<string, RunState>([[state.slug, state]])
  const events: Array<Record<string, unknown> & { type: string }> = []
  const files = new Map<string, unknown>()
  const claims = new Set<string>()
  const store: TickStore = {
    claimOnce: (slug, runId, name) => {
      const key = `${slug}/${runId}/${name}`
      if (claims.has(key)) return false
      claims.add(key)
      return true
    },
    slugs: () => [...runs.keys()],
    readRun: (slug) => runs.get(slug),
    writeRun: (s) => void runs.set(s.slug, { ...s }),
    readContract: (slug) => (runs.has(slug) ? { contract, text: GOAL } : undefined),
    ledger: (_slug, event) => void events.push(event),
    evidence: (_slug, _runId, name, data) => {
      const file = join(evidenceDir, `${name}.json`)
      writeFileSync(file, JSON.stringify(data))
      files.set(file, data)
      return file
    },
  }
  return { store, runs, events, files }
}
const running = (extra: Partial<RunState> = {}): RunState => ({ ...initialRun(contract, { sessionID: "ses_x", runId: "r1", lock: "a".repeat(64), now: 1 }), turn: 3, status: "running", ...extra })
const KIMI_ORCA = { CLEO_HOOK_PROVIDER: "kimi", OCGOAL_CONTINUATION_DRIVER: "orca", ORCA_TERMINAL_HANDLE: "term_abc123" }
const STOP = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_k" })
const KIMI_IDENTITY = { name: "kimi" as const, version: null, capabilities: [], continuationLimit: 1, continuationDriver: "orca" as const }

// The real answers of Orca's CLI with --json, as Orca.app builds them (app.asar.unpacked/out/cli): printResult
// (output/command-result-output.js) prints the whole RPC response with JSON.stringify(response, null, 2); terminal send
// (terminals/terminal-send.js) answers result.send {accepted, handle, prompt {requestId, stages, provider, observation, ...}}
// and exits 1 only when accepted is false, adding result.warnings when a turn start was not observed; terminal wait
// (terminals/terminal.js) answers result.wait {handle, condition, satisfied, status, exitCode} and exits 1 when not
// satisfied; an error is {id: "local", ok: false, error {code, message, data}} (output/cli-error.js).
const sendOut = (stages: string[], warnings?: string[]) =>
  JSON.stringify(
    {
      id: "req_1",
      ok: true,
      result: {
        send: { accepted: true, handle: "term_abc123", bytesWritten: 12, prompt: { requestId: "tpr_1", stages, provider: "kimi", observation: stages.includes("turn_started") ? "observed" : "timeout", processIncarnation: "inc_1", generation: 1, baselineWorkingSequence: 0 } },
        ...(warnings ? { warnings } : {}),
      },
      _meta: { runtimeId: "rt_1" },
    },
    null,
    2,
  )
const refusedOut = JSON.stringify({ id: "req_1", ok: true, result: { send: { accepted: false, handle: "term_abc123", refusedReason: "terminal_not_writable" } }, _meta: { runtimeId: "rt_1" } }, null, 2)
const errorOut = JSON.stringify({ id: "local", ok: false, error: { code: "terminal_not_found", message: "Terminal term_abc123 was not found.", data: null }, _meta: { runtimeId: null } }, null, 2)
const waitOut = (satisfied: boolean) => JSON.stringify({ id: "req_0", ok: true, result: { wait: { handle: "term_abc123", condition: "tui-idle", satisfied, status: satisfied ? "idle" : "timeout", exitCode: null } }, _meta: { runtimeId: "rt_1" } }, null, 2)

/** A stub orca: logs each call's argv (NUL-separated, calls separated by 0x1e) and answers per subcommand. */
function stubOrca(send: { stdout: string; exit?: number; stderr?: string }, wait: { stdout: string; exit?: number } = { stdout: waitOut(true) }) {
  const dir = temp("ocg-orca-")
  const log = join(dir, "argv.log")
  const script = join(dir, "orca")
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`
  writeFileSync(
    script,
    `#!/bin/sh
for a in "$@"; do printf '%s\\0' "$a" >> ${q(log)}; done
printf '\\036' >> ${q(log)}
case "$2" in
  wait) printf '%s\\n' ${q(wait.stdout)}; exit ${wait.exit ?? 0} ;;
  send) printf '%s\\n' ${q(send.stdout)}; printf '%s' ${q(send.stderr ?? "")} >&2; exit ${send.exit ?? 0} ;;
esac
exit 3
`,
  )
  chmodSync(script, 0o755)
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").split("\x1e").filter(Boolean).map((line) => line.split("\0").slice(0, -1)) : [])
  return { script, calls, env: { ORCA_CLI_COMMAND: script } }
}

describe("T401: the declared driver", () => {
  test("orca takes the terminal from ORCA_TERMINAL_HANDLE, or names one; a malformed handle and an unset one are told apart", () => {
    expect(declaredDriver({})).toBeUndefined()
    expect(declaredDriver({ OCGOAL_CONTINUATION_DRIVER: "orca", ORCA_TERMINAL_HANDLE: "term_abc123" })).toEqual({ driver: { kind: "orca", terminal: "term_abc123" } })
    expect(declaredDriver({ OCGOAL_CONTINUATION_DRIVER: "orca:term_zz9" })).toEqual({ driver: { kind: "orca", terminal: "term_zz9" } })
    expect(declaredDriver({ OCGOAL_CONTINUATION_DRIVER: "orca" })!.error).toContain("ORCA_TERMINAL_HANDLE, which is unset")
    expect(declaredDriver({ OCGOAL_CONTINUATION_DRIVER: "orca", ORCA_TERMINAL_HANDLE: "--to x" })!.error).toContain("ORCA_TERMINAL_HANDLE, which is malformed")
    const explicit = declaredDriver({ OCGOAL_CONTINUATION_DRIVER: "orca:bad handle", ORCA_TERMINAL_HANDLE: "term_abc123" })!.error!
    expect(explicit).toContain("malformed Orca terminal handle")
    expect(explicit).not.toContain("unset")
    expect(declaredDriver({ OCGOAL_CONTINUATION_DRIVER: "orca:" })!.error).toContain("malformed Orca terminal handle")
    expect(declaredDriver({ OCGOAL_CONTINUATION_DRIVER: "tmux" })!.error).toContain("no driver")
  })

  test("Kimi with a driver can continue and so can start a goal; without one it cannot", () => {
    expect(missingCapabilities(tickAdapter({ CLEO_HOOK_PROVIDER: "kimi" }), contract).map((n) => n.capability)).toContain("continuation")
    const driven = tickAdapter(KIMI_ORCA)
    expect(missingCapabilities(driven, contract)).toEqual([])
    expect(driven.identity()).toMatchObject({ name: "kimi", continuationDriver: "orca", continuationLimit: 1 })
  })

  test("AC1: an unusable driver is named in the start's capability refusal and its remedy", () => {
    for (const env of [{ CLEO_HOOK_PROVIDER: "kimi", OCGOAL_CONTINUATION_DRIVER: "tmux" }, { CLEO_HOOK_PROVIDER: "kimi", OCGOAL_CONTINUATION_DRIVER: "orca" }]) {
      const adapter = tickAdapter(env)
      const error = declaredDriver(env)!.error!
      const need = missingCapabilities(adapter, contract).find((n) => n.capability === "continuation")!
      expect(need.remedy.startsWith(error)).toBe(true)
      expect(unsupportedCapability(adapter, need)).toContain(error)
      expect(unsupportedCapability(adapter, need)).toContain("OCGOAL_CONTINUATION_DRIVER")
    }
    expect(CONTINUATION_REMEDY).toContain("OCGOAL_CONTINUATION_DRIVER=orca")
  })

  test("a harness that continues itself keeps its own surface even when a driver is declared", () => {
    expect(tickAdapter({ CLEO_HOOK_PROVIDER: "claude-code", OCGOAL_CONTINUATION_DRIVER: "orca:term_abc" }).continuation("continue", "r").kind).toBe("stop-block")
  })
})

describe("T401: the tick's driver path", () => {
  const tickWith = (h: ReturnType<typeof storeOf>, env: Record<string, string>, drive?: Parameters<typeof tick>[0]["drive"]) =>
    tick({ root: project(), store: h.store, fingerprint: () => undefined, now: 10, env, payload: JSON.stringify({ session_id: "ses_x" }), ...(drive ? { drive } : {}) })

  test("records a driving intent, writes the prompt, binds the terminal, starts the reporter and holds", async () => {
    const h = storeOf(running())
    const started: DriveRequest[] = []
    const result = await tickWith(h, KIMI_ORCA, (request) => {
      started.push(request)
      return { ok: true, pid: 4242, command: ["node", "cli.js", ...driveArgs(request)] }
    })
    expect(result.stdout).toBe(HOLD)
    expect(result.refusal).toBeUndefined()
    const run = h.runs.get(SLUG)!
    expect(run.driver).toMatchObject({ kind: "orca", terminal: "term_abc123" })
    expect(started).toHaveLength(1)
    expect(started[0]).toMatchObject({ slug: SLUG, runId: "r1", turn: run.turn, terminal: "term_abc123" })
    const prompt = JSON.parse(readFileSync(started[0]!.promptFile, "utf8")) as { turn: number; prompt: string }
    expect(prompt.turn).toBe(run.turn)
    expect(prompt.prompt.length).toBeGreaterThan(0)
    const driving = h.events.find((e) => e.type === "driving")
    expect(driving).toMatchObject({ driver: "orca", terminal: "term_abc123", turn: run.turn, chars: prompt.prompt.length, source: "tick" })
    // One turn number everywhere: the turn line, the intent and the reporter's argv.
    expect(h.events.find((e) => e.type === "turn")!.turn).toBe(run.turn)
    expect(driveArgs(started[0]!)).toEqual(["drive", SLUG, "--run", "r1", "--turn", String(run.turn), "--terminal", "term_abc123", "--prompt-file", started[0]!.promptFile])
    expect(h.events.some((e) => e.type === "driven" || e.type === "drive-failed" || e.type === "continuation-unsupported")).toBe(false)
  })

  test("a reporter that does not start is recorded as drive-failed after the intent, and the tick still holds", async () => {
    const h = storeOf(running())
    const result = await tickWith(h, KIMI_ORCA, spawnDrive(KIMI_ORCA, { execPath: join(temp(), "no-such-runtime") }))
    expect(result.stdout).toBe(HOLD)
    const types = h.events.map((e) => e.type)
    expect(types.indexOf("driving")).toBeGreaterThan(-1)
    expect(types.indexOf("drive-failed")).toBeGreaterThan(types.indexOf("driving"))
    expect(h.events.find((e) => e.type === "drive-failed")).toMatchObject({ turn: h.runs.get(SLUG)!.turn, source: "tick" })
    expect(String(h.events.find((e) => e.type === "drive-failed")!.error)).toContain("did not start")
  })

  test("a Stop naming another terminal than the run's is refused and not driven", async () => {
    const h = storeOf(running({ driver: { kind: "orca", terminal: "term_lead", at: 1 } }))
    let started = 0
    const result = await tickWith(h, KIMI_ORCA, () => {
      started++
      return { ok: true, pid: 1, command: [] }
    })
    expect(result.stdout).toBe(HOLD)
    expect(started).toBe(0)
    expect(h.events.find((e) => e.type === "drive-refused")).toMatchObject({ expected: "term_lead", got: "term_abc123", turn: h.runs.get(SLUG)!.turn, fix: `cleo-goal rebind-driver ${SLUG} --terminal term_abc123` })
    expect(result.log.join("\n")).toContain("cleo-goal rebind-driver")
    expect(h.events.some((e) => e.type === "driving")).toBe(false)
    expect(h.runs.get(SLUG)!.driver!.terminal).toBe("term_lead")
  })

  test("a run started with a driver is not continued by a Stop that declares none, and the mismatch is named", async () => {
    const h = storeOf(running({ harness: KIMI_IDENTITY }))
    let started = 0
    const result = await tickWith(h, { CLEO_HOOK_PROVIDER: "kimi" }, () => {
      started++
      return { ok: true, pid: 1, command: [] }
    })
    expect(result.stdout).toBe(HOLD)
    expect(started).toBe(0)
    const line = h.events.find((e) => e.type === "driver-mismatch")!
    expect(line).toMatchObject({ recorded: "orca", declared: null, turn: h.runs.get(SLUG)!.turn })
    expect(String(line.text)).toContain("OCGOAL_CONTINUATION_DRIVER is unset")
    expect(h.events.some((e) => e.type === "driving")).toBe(false)
  })

  test("AC1: a Stop whose driver declaration is unusable names the error in the continuation-unsupported line and remedy", async () => {
    const h = storeOf(running())
    const env = { CLEO_HOOK_PROVIDER: "kimi", OCGOAL_CONTINUATION_DRIVER: "orca:not-a-handle" }
    const error = declaredDriver(env)!.error!
    const result = await tickWith(h, env)
    expect(result.stdout).toBe(HOLD)
    expect(result.refusal).toMatchObject({ harness: "kimi", driverError: error, remedy: `${error}. ${CONTINUATION_REMEDY}` })
    expect(h.events.find((e) => e.type === "continuation-unsupported")).toMatchObject({ driverError: error, remedy: `${error}. ${CONTINUATION_REMEDY}` })
    expect(String(h.events.find((e) => e.type === "capability-unsupported")!.remedy)).toContain(error)
    expect(result.log.join("\n")).toContain("OCGOAL_CONTINUATION_DRIVER")
  })
})

describe("T401: the reporter (cleo-goal drive) against a stub orca", () => {
  const PROMPT = "keep going; it's turn 4 — \"quoted\" $(not a shell) \n second line"
  const reporterStore = (run: RunState | undefined) => {
    const events: Array<Record<string, unknown> & { type: string }> = []
    return { events, store: { readRun: () => run, ledger: (_slug: string, event: Record<string, unknown> & { type: string }) => void events.push(event) } }
  }
  const bound = (extra: Partial<RunState> = {}) => running({ turn: 4, driver: { kind: "orca", terminal: "term_abc123", at: 1 }, ...extra })

  test("waits for idle, types the prompt as one argv element and records the stage", async () => {
    const orca = stubOrca({ stdout: sendOut(["input_accepted", "turn_started"]) })
    const r = reporterStore(bound())
    const line = await driveReport({ store: r.store, slug: SLUG, runId: "r1", turn: 4, terminal: "term_abc123", prompt: PROMPT, env: orca.env })
    expect(line).toMatchObject({ type: "drive-result", ok: true, stage: "turn_started", stages: ["input_accepted", "turn_started"], accepted: true, requestId: "tpr_1", exit: 0, turn: 4, terminal: "term_abc123", source: "drive" })
    expect(orca.calls()).toEqual([
      ["terminal", "wait", "--terminal", "term_abc123", "--for", "tui-idle", "--timeout-ms", "600000", "--json"],
      ["terminal", "send", "--terminal", "term_abc123", "--text", PROMPT, "--enter", "--wait-submit", "60", "--json"],
    ])
    expect(r.events).toEqual([line])
  })

  test("a turn that moved on is skipped after the wait, and nothing is typed", async () => {
    const orca = stubOrca({ stdout: sendOut(["input_accepted", "turn_started"]) })
    const r = reporterStore(bound({ turn: 5 }))
    const line = await driveReport({ store: r.store, slug: SLUG, runId: "r1", turn: 4, terminal: "term_abc123", prompt: PROMPT, env: orca.env })
    expect(line).toMatchObject({ type: "drive-skipped", turn: 4, reason: "the run moved on to turn 5" })
    expect(orca.calls().map((c) => c[1])).toEqual(["wait"])
  })

  test("a run bound to another terminal, a stopped run and a replaced run are skipped", async () => {
    const cases: Array<[RunState, string]> = [
      [bound({ driver: { kind: "orca", terminal: "term_other", at: 1 } }), "driver terminal is term_other"],
      [bound({ status: "paused" }), "the run is paused"],
      [bound({ runId: "r2" }), "now runs r2"],
    ]
    for (const [run, reason] of cases) {
      const orca = stubOrca({ stdout: sendOut(["input_accepted", "turn_started"]) })
      const r = reporterStore(run)
      const line = await driveReport({ store: r.store, slug: SLUG, runId: "r1", turn: 4, terminal: "term_abc123", prompt: PROMPT, env: orca.env })
      expect(line.type).toBe("drive-skipped")
      expect(String(line.reason)).toContain(reason)
      expect(orca.calls().map((c) => c[1])).toEqual(["wait"])
    }
  })

  test("orca exiting 1 is recorded ok:false with its stderr tail; a missing orca too", async () => {
    const orca = stubOrca({ stdout: errorOut, exit: 1, stderr: `${"x".repeat(600)}terminal not found` })
    const r = reporterStore(bound())
    const line = await driveReport({ store: r.store, slug: SLUG, runId: "r1", turn: 4, terminal: "term_abc123", prompt: PROMPT, env: orca.env })
    expect(line).toMatchObject({ type: "drive-result", ok: false, stage: "error", step: "send", exit: 1 })
    expect(String(line.stderrTail).length).toBeLessThanOrEqual(500)
    expect(String(line.stderrTail).endsWith("terminal not found")).toBe(true)
    const missing = reporterStore(bound())
    const gone = await driveReport({ store: missing.store, slug: SLUG, runId: "r1", turn: 4, terminal: "term_abc123", prompt: PROMPT, env: { ORCA_CLI_COMMAND: join(temp(), "orca") } })
    expect(gone).toMatchObject({ type: "drive-result", ok: false, stage: "error", step: "wait", exit: null })
    expect(String(gone.stderrTail)).toContain("ENOENT")
  })

  test("the send stage is read from the JSON; the orca binary falls back to ORCA_CLI_BIN_DIR, then PATH", () => {
    expect(sendStage(sendOut(["input_accepted", "turn_started"]))).toBe("turn_started")
    expect(sendReceipt(sendOut(["input_accepted"]))).toMatchObject({ accepted: true, stages: ["input_accepted"], stage: "input_accepted", observation: "timeout" })
    expect(delivered(sendReceipt(sendOut(["input_accepted"])))).toBe(true)
    expect(sendReceipt(refusedOut)).toMatchObject({ accepted: false, stage: "refused", refusedReason: "terminal_not_writable" })
    expect(delivered(sendReceipt(refusedOut))).toBe(false)
    expect(sendReceipt(errorOut)).toMatchObject({ accepted: false, stage: "error", error: "terminal_not_found" })
    // Legacy tolerance: an answer that carries a bare stage string is still read.
    expect(sendStage('{"result":{"stage":"input_accepted"}}')).toBe("input_accepted")
    expect(sendStage("not json")).toBeUndefined()
    expect(waitReceipt(waitOut(false))).toEqual({ satisfied: false, status: "timeout" })
    expect(waitReceipt(waitOut(true))).toEqual({ satisfied: true, status: "idle" })
    const dir = temp()
    writeFileSync(join(dir, "orca"), "")
    expect(orcaCommand({ ORCA_CLI_COMMAND: "/x/orca", ORCA_CLI_BIN_DIR: dir })).toBe("/x/orca")
    expect(orcaCommand({ ORCA_CLI_BIN_DIR: dir })).toBe(join(dir, "orca"))
    expect(orcaCommand({ ORCA_CLI_BIN_DIR: temp() })).toBe("orca")
  })

  test("the bin's drive subcommand reads the prompt file, re-checks the run on disk and appends the result to the ledger", () => {
    const root = project()
    const store = new Store(root)
    store.writeRun(bound())
    const promptFile = store.evidence(SLUG, "r1", "drive-turn-4", { turn: 4, tail: "continue", prompt: PROMPT })
    const orca = stubOrca({ stdout: sendOut(["input_accepted"]) })
    const cli = join(import.meta.dir, "..", "..", "cli", "ocg.ts")
    const out = spawnSync(process.execPath, [cli, "drive", SLUG, "--run", "r1", "--turn", "4", "--terminal", "term_abc123", "--prompt-file", promptFile], { cwd: root, env: { ...process.env, ...orca.env }, encoding: "utf8" })
    expect(out.status).toBe(0)
    expect(out.stdout).toBe("")
    expect(store.recent(SLUG, 10).find((e) => e.type === "drive-result")).toMatchObject({ ok: true, stage: "input_accepted", turn: 4, source: "drive" })
    expect(orca.calls()[1]).toContain(PROMPT)
  })
})

describe("T401: status flags a stalled drive", () => {
  const now = 100 * 60_000
  const old = now - DRIVE_STALL_MS - 1
  const ev = (type: string, t: number, extra: Record<string, unknown> = {}): LedgerEvent => ({ t, type, ...extra })
  const run = { status: "running" as const, runId: "r1" }
  const start = ev("start", 0, { runId: "r1" })

  test("an intent, a failed start or a failed send with no newer turn for over 10 minutes is flagged with its reason", () => {
    expect(driveStallOf(run, [start, ev("turn", old, { turn: 4 }), ev("driving", old, { turn: 4 })], now)).toMatchObject({ reason: "driving", turn: 4, since: old })
    expect(driveStallOf(run, [start, ev("driving", old, { turn: 4 }), ev("drive-failed", old, { turn: 4, error: "boom" })], now)!.note).toContain("boom")
    expect(driveStallOf(run, [start, ev("driving", old, { turn: 4 }), ev("drive-result", old, { turn: 4, ok: false, stage: "error", exit: 1 })], now)).toMatchObject({ reason: "drive-result" })
  })

  test("a skip on a run the reporter could not read is flagged; the note names the turn, not a driven turn", () => {
    const stall = driveStallOf(run, [start, ev("driving", old, { turn: 4 }), ev("drive-skipped", old, { turn: 4, unreadable: true, reason: "the run could not be read" })], now)!
    expect(stall).toMatchObject({ reason: "drive-skipped", turn: 4 })
    expect(stall.note).toContain("after turn 4")
    expect(driveStallOf(run, [start, ev("driving", now - 12 * 60_000, { turn: 4 })], now)).toBeUndefined()
    expect(DRIVE_STALL_MS).toBe(15 * 60_000)
  })

  test("ocg status flags a first-Stop driver-mismatch on a run that never bound a terminal", () => {
    const root = project()
    writeFileSync(join(root, ".opencode", "goals", SLUG, "goal.yaml"), GOAL)
    const store = new Store(root)
    store.writeRun(running({ harness: KIMI_IDENTITY }))
    store.ledger(SLUG, { type: "start", runId: "r1" })
    store.ledger(SLUG, { type: "turn", turn: 4, kind: "tick" })
    store.ledger(SLUG, { type: "driver-mismatch", turn: 4, recorded: "orca", declared: null, text: "declares none" })
    expect(goalStatus(store, Date.now() + DRIVE_STALL_MS + 1000).driveStall).toMatchObject({ reason: "driver-mismatch", turn: 4 })
    expect(goalStatus(store, Date.now()).driveStall).toBeUndefined()
  })

  test("a delivered prompt, a newer turn, a recent drive, a skip or a stopped run is not flagged", () => {
    expect(driveStallOf(run, [start, ev("driving", old, { turn: 4 }), ev("drive-result", old, { turn: 4, ok: true })], now)).toBeUndefined()
    expect(driveStallOf(run, [start, ev("driving", old, { turn: 4 }), ev("turn", now - 1, { turn: 5 })], now)).toBeUndefined()
    expect(driveStallOf(run, [start, ev("driving", now - 60_000, { turn: 4 })], now)).toBeUndefined()
    expect(driveStallOf(run, [start, ev("driving", old, { turn: 4 }), ev("drive-skipped", old, { turn: 4 })], now)).toBeUndefined()
    expect(driveStallOf({ ...run, status: "paused" as never }, [start, ev("driving", old, { turn: 4 })], now)).toBeUndefined()
  })
})

describe("T401 round 3: one reporter per turn, rebinding, start binding", () => {
  const SRC = join(import.meta.dir, "..", "..", "src")
  const CLI = join(import.meta.dir, "..", "..", "cli", "ocg.ts")
  /** The environment with every harness, Orca and CLEO variable of this machine removed, plus `extra`. */
  const cleanEnv = (extra: Record<string, string> = {}) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(ORCA_|CLAUDE|CODEX_|KIMI_|CLEO_|OPENCODE_|OCGOAL_)/.test(key))) as Record<string, string>
    return { ...env, ...extra }
  }
  /** A goal project on disk with a running run bound to term_abc123 for the Kimi session ses_k. */
  const diskProject = (extra: Partial<RunState> = {}) => {
    const root = project()
    writeFileSync(join(root, ".opencode", "goals", SLUG, "goal.yaml"), GOAL)
    const store = new Store(root)
    const lock = store.readContract(SLUG)?.lock ?? "a".repeat(64)
    const run: RunState = {
      ...initialRun(contract, { sessionID: "ses_k", runId: "r1", lock, now: 1 }),
      turn: 3,
      status: "running",
      harness: KIMI_IDENTITY,
      bound: { harness: "kimi", sessionID: "ses_k", at: 1 },
      driver: { kind: "orca", terminal: "term_abc123", at: 1 },
      ...extra,
    }
    store.writeRun(run)
    return { root, store }
  }

  test("the store claims a (runId, turn) marker exactly once", () => {
    const { store } = diskProject()
    expect(store.claimOnce(SLUG, "r1", "drive-claim-4")).toBe(true)
    expect(store.claimOnce(SLUG, "r1", "drive-claim-4")).toBe(false)
  })

  test("a second tick that recorded the same turn from a stale read loses the claim, writes nothing more and holds", async () => {
    const { root, store } = diskProject()
    const snapshot = store.readRun(SLUG)!
    const started: number[] = []
    const drive = (request: DriveRequest) => {
      started.push(request.turn)
      return { ok: true as const, pid: 1, command: [] }
    }
    const first = await tick({ root, store, payload: STOP, fingerprint: () => undefined, now: 10, env: KIMI_ORCA, drive })
    // The racing tick read run.json before the first one wrote it, and its unlocked revision check passed too.
    const stale: TickStore = { slugs: () => store.slugs(), readRun: () => structuredClone(snapshot), writeRun: () => ({ written: true, revision: 1 }), readContract: (s) => store.readContract(s), ledger: (s, e) => store.ledger(s, e), evidence: (s, r, n, d) => store.evidence(s, r, n, d), claimOnce: (s, r, n) => store.claimOnce(s, r, n) }
    const second = await tick({ root, store: stale, payload: STOP, fingerprint: () => undefined, now: 11, env: KIMI_ORCA, drive })
    expect(first.stdout).toBe(HOLD)
    expect(second.stdout).toBe(HOLD)
    expect(started).toEqual([4])
    expect(store.recent(SLUG, 100).filter((e) => e.type === "driving")).toHaveLength(1)
    expect(second.log.join("\n")).toContain("already being driven")
  })

  test("two processes ticking the same run at the same moment start one reporter per turn", async () => {
    const child = join(temp("ocg-race-"), "tick-child.ts")
    writeFileSync(
      child,
      `import { appendFileSync } from "node:fs"
import { Store } from ${JSON.stringify(join(SRC, "engine", "store"))}
import { tick } from ${JSON.stringify(join(SRC, "engine", "tick"))}
const [root, at, out] = process.argv.slice(2)
const store = new Store(root)
while (Date.now() < Number(at)) {}
const result = await tick({ root, store, payload: ${JSON.stringify(STOP)}, fingerprint: () => undefined, env: ${JSON.stringify(KIMI_ORCA)}, drive: (request) => {
  appendFileSync(out, request.turn + "\\n")
  return { ok: true, pid: process.pid, command: [] }
} })
process.stdout.write(result.stdout)
`,
    )
    let collisions = 0
    for (let trial = 0; trial < 4; trial++) {
      const { root, store } = diskProject()
      const out = join(root, "reporters.txt")
      const at = String(Date.now() + 2500)
      const run = () =>
        new Promise<string>((resolve) => {
          const proc = spawn(process.execPath, [child, root, at, out], { cwd: root, env: cleanEnv(), stdio: ["ignore", "pipe", "ignore"] })
          let stdout = ""
          proc.stdout.on("data", (chunk) => {
            stdout += chunk
          })
          proc.on("close", () => resolve(stdout))
        })
      const outs = await Promise.all([run(), run()])
      expect(outs).toEqual([HOLD, HOLD])
      const reporters = existsSync(out) ? readFileSync(out, "utf8").split("\n").filter(Boolean) : []
      const turns = store.recent(SLUG, 200).filter((e) => e.type === "turn").map((e) => Number(e.turn))
      if (new Set(turns).size < turns.length) collisions++
      // Never two reporters for one turn, and one driving line per reporter.
      expect(new Set(reporters).size).toBe(reporters.length)
      expect(reporters.length).toBeGreaterThanOrEqual(1)
      expect(store.recent(SLUG, 200).filter((e) => e.type === "driving")).toHaveLength(reporters.length)
    }
    console.error(`two-process race: both ticks recorded the same turn in ${collisions} of 4 trials`)
  }, 60_000)

  test("rebind-driver moves the terminal from the run's own session only, with a driver-rebound line", () => {
    const { root, store } = diskProject()
    const rebind = (env: Record<string, string>, args: string[] = []) => spawnSync(process.execPath, [CLI, "rebind-driver", SLUG, ...args], { cwd: root, env: cleanEnv(env), encoding: "utf8" })
    const foreign = rebind({ CLEO_HOOK_PROVIDER: "kimi", KIMI_CODE_SESSION_ID: "ses_other", ORCA_TERMINAL_HANDLE: "term_new1" })
    expect(foreign.status).toBe(1)
    expect(JSON.parse(foreign.stdout)).toMatchObject({ ok: false })
    expect(store.readRun(SLUG)!.driver!.terminal).toBe("term_abc123")
    const malformed = rebind({ CLEO_HOOK_PROVIDER: "kimi", KIMI_CODE_SESSION_ID: "ses_k" }, ["--terminal", "--to"])
    expect(malformed.status).not.toBe(0)
    const own = rebind({ CLEO_HOOK_PROVIDER: "kimi", KIMI_CODE_SESSION_ID: "ses_k", ORCA_TERMINAL_HANDLE: "term_new1" })
    expect(own.status).toBe(0)
    expect(JSON.parse(own.stdout)).toMatchObject({ ok: true, from: "term_abc123", to: "term_new1" })
    expect(store.readRun(SLUG)!.driver!.terminal).toBe("term_new1")
    expect(store.recent(SLUG, 20).find((e) => e.type === "driver-rebound")).toMatchObject({ from: "term_abc123", to: "term_new1", sessionID: "ses_k" })
    const explicit = rebind({ CLEO_HOOK_PROVIDER: "kimi", KIMI_CODE_SESSION_ID: "ses_k" }, ["--terminal", "term_new2"])
    expect(explicit.status).toBe(0)
    expect(store.readRun(SLUG)!.driver!.terminal).toBe("term_new2")
  })

  test("a start under a declared driver records the terminal on the run", () => {
    const root = project()
    writeFileSync(join(root, ".opencode", "goals", SLUG, "goal.yaml"), GOAL)
    const gitEnv = { ...cleanEnv(), GIT_AUTHOR_NAME: "h", GIT_AUTHOR_EMAIL: "h@test.invalid", GIT_COMMITTER_NAME: "h", GIT_COMMITTER_EMAIL: "h@test.invalid" }
    for (const args of [["init", "-q", "-b", "main"], ["add", "."], ["commit", "-q", "-m", "seed"]]) spawnSync("git", args, { cwd: root, env: gitEnv })
    const out = spawnSync(process.execPath, [CLI, "start", SLUG, "--session", "ses_k", "--json"], { cwd: root, env: cleanEnv(KIMI_ORCA), encoding: "utf8" })
    expect(JSON.parse(out.stdout)).toMatchObject({ ok: true, harness: "kimi" })
    const run = new Store(root).readRun(SLUG)!
    expect(run.driver).toMatchObject({ kind: "orca", terminal: "term_abc123" })
    expect(run.harness).toMatchObject({ name: "kimi", continuationDriver: "orca" })
    expect(tickAdapter(KIMI_ORCA).driver).toEqual({ kind: "orca", terminal: "term_abc123" })
  }, 30_000)

  test("T397 merge: a Kimi Stop from the run's own session upgrades an unknown producer to kimi and gets the driver surface", async () => {
    const h = storeOf(running({ harness: { name: "unknown", version: null, capabilities: null }, bound: { harness: "unknown", sessionID: "ses_k", at: 1 } }))
    let started = 0
    const result = await tick({ root: project(), store: h.store, fingerprint: () => undefined, now: 10, env: KIMI_ORCA, payload: JSON.stringify({ session_id: "ses_k" }), drive: () => {
      started++
      return { ok: true, pid: 1, command: [] }
    } })
    const run = h.runs.get(SLUG)!
    expect(result.stdout).toBe(HOLD)
    expect(run.harness).toMatchObject({ name: "kimi", continuationDriver: "orca" })
    expect(run.bound!.harness).toBe("kimi")
    expect(run.driver).toMatchObject({ terminal: "term_abc123" })
    expect(started).toBe(1)
    expect(h.events.find((e) => e.type === "harness")).toMatchObject({ name: "kimi", previous: "unknown" })
    expect(h.events.some((e) => e.type === "driver-mismatch" || e.type === "continuation-unsupported")).toBe(false)
  })

  test("an unknown recorded producer never raises driver-mismatch", async () => {
    const h = storeOf(running({ harness: { name: "unknown", version: null, capabilities: null, continuationDriver: "orca" } }))
    await tick({ root: project(), store: h.store, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "claude-code" } })
    expect(h.events.some((e) => e.type === "driver-mismatch")).toBe(false)
  })

  test("input_accepted counts as delivered even when --wait-submit timed out; an unreadable run is a flagged skip", async () => {
    // A --wait-submit timeout: Orca exits 0 with stages ["input_accepted"] and a warning (terminal-format.js promptObservationWarning).
    const orca = stubOrca({ stdout: sendOut(["input_accepted"], ["input was accepted, but no turn start was observed yet"]) })
    const events: Array<Record<string, unknown> & { type: string }> = []
    const store = { readRun: () => running({ turn: 4, driver: { kind: "orca", terminal: "term_abc123", at: 1 } }), ledger: (_s: string, e: Record<string, unknown> & { type: string }) => void events.push(e) }
    expect(await driveReport({ store, slug: SLUG, runId: "r1", turn: 4, terminal: "term_abc123", prompt: "p", env: orca.env })).toMatchObject({ ok: true, stage: "input_accepted", stages: ["input_accepted"], exit: 0 })
    const gone = { readRun: () => undefined, ledger: store.ledger }
    expect(await driveReport({ store: gone, slug: SLUG, runId: "r1", turn: 4, terminal: "term_abc123", prompt: "p", env: orca.env })).toMatchObject({ type: "drive-skipped", unreadable: true })
  })
})

describe("T401 round 4: the real Orca answers, session-gated binding, unprompted stalls", () => {
  const reporter = (run: RunState | undefined) => {
    const events: Array<Record<string, unknown> & { type: string }> = []
    return { events, store: { readRun: () => run, ledger: (_s: string, e: Record<string, unknown> & { type: string }) => void events.push(e) } }
  }
  const boundRun = (extra: Partial<RunState> = {}) => running({ turn: 4, driver: { kind: "orca", terminal: "term_abc123", at: 1 }, ...extra })

  test("a refused send (accepted:false, exit 1) is not a delivery; an unsatisfied idle wait (exit 1) types nothing", async () => {
    const refused = stubOrca({ stdout: refusedOut, exit: 1 })
    const r = reporter(boundRun())
    expect(await driveReport({ store: r.store, slug: SLUG, runId: "r1", turn: 4, terminal: "term_abc123", prompt: "p", env: refused.env })).toMatchObject({ ok: false, accepted: false, stage: "refused", refusedReason: "terminal_not_writable", exit: 1 })
    const busy = stubOrca({ stdout: sendOut(["input_accepted"]) }, { stdout: waitOut(false), exit: 1 })
    const w = reporter(boundRun())
    expect(await driveReport({ store: w.store, slug: SLUG, runId: "r1", turn: 4, terminal: "term_abc123", prompt: "p", env: busy.env })).toMatchObject({ type: "drive-result", ok: false, step: "wait", waitStatus: "timeout", exit: 1 })
    expect(busy.calls().map((c) => c[1])).toEqual(["wait"])
  })

  test("a rebind while the drive waited is a flagged skip", async () => {
    const orca = stubOrca({ stdout: sendOut(["input_accepted", "turn_started"]) })
    const r = reporter(boundRun({ driver: { kind: "orca", terminal: "term_new1", at: 2 } }))
    const line = await driveReport({ store: r.store, slug: SLUG, runId: "r1", turn: 4, terminal: "term_abc123", prompt: "p", env: orca.env })
    expect(line).toMatchObject({ type: "drive-skipped", rebound: true })
    const now = 100 * 60_000
    const stall = driveStallOf({ status: "running", runId: "r1", slug: SLUG }, [{ t: 0, type: "start", runId: "r1" }, { t: 1, type: "turn", turn: 4 }, { t: 1, ...line } as LedgerEvent], now)!
    expect(stall).toMatchObject({ reason: "drive-skipped", turn: 4 })
    expect(stall.note).toContain("rebound")
  })

  test("a Stop naming no session of the run cannot bind the driver terminal", async () => {
    const h = storeOf(running({ harness: { name: "unknown", version: null, capabilities: null }, bound: { harness: "unknown", sessionID: "ses_k", at: 1 } }))
    let started = 0
    const result = await tick({ root: project(), store: h.store, fingerprint: () => undefined, now: 10, env: { ...KIMI_ORCA, ORCA_TERMINAL_HANDLE: "term_evil" }, drive: () => {
      started++
      return { ok: true, pid: 1, command: [] }
    } })
    expect(result.stdout).toBe(HOLD)
    expect(started).toBe(0)
    expect(h.runs.get(SLUG)!.driver).toBeUndefined()
    expect(h.events.find((e) => e.type === "drive-refused")).toMatchObject({ expected: null, got: "term_evil", reason: "no-session" })
    // The run's own session then binds its real terminal.
    const own = await tick({ root: project(), store: h.store, fingerprint: () => undefined, now: 20, env: KIMI_ORCA, payload: JSON.stringify({ session_id: "ses_k" }), drive: () => {
      started++
      return { ok: true, pid: 1, command: [] }
    } })
    expect(own.stdout).toBe(HOLD)
    expect(started).toBe(1)
    expect(h.runs.get(SLUG)!.driver!.terminal).toBe("term_abc123")
  })

  test("a drive claim with no drive line after it is flagged after the window, naming the retry and the rebind", () => {
    const now = 100 * 60_000
    const run = { status: "running" as const, runId: "r1", slug: SLUG }
    const ledger: LedgerEvent[] = [{ t: 0, type: "start", runId: "r1" }, { t: 1, type: "driving", turn: 3 }, { t: 2, type: "drive-result", turn: 3, ok: true }, { t: 3, type: "turn", turn: 4 }]
    const claimed = (at: number) => (turn: number) => (turn === 4 ? at : undefined)
    const stall = driveStallOf(run, ledger, now, claimed(now - DRIVE_STALL_MS - 1))!
    expect(stall).toMatchObject({ reason: "drive-claim", turn: 4 })
    expect(stall.note).toContain("rebind-driver")
    expect(driveStallOf(run, ledger, now, claimed(now - 60_000))).toBeUndefined()
    expect(driveStallOf(run, [...ledger, { t: 4, type: "driving", turn: 4 }, { t: 5, type: "drive-result", turn: 4, ok: true }], now, claimed(now - DRIVE_STALL_MS - 1))).toBeUndefined()
    expect(driveStallOf(run, ledger, now, () => undefined)).toBeUndefined()
  })

  test("ocg status reads the claim marker from the run's evidence folder", () => {
    const root = project()
    writeFileSync(join(root, ".opencode", "goals", SLUG, "goal.yaml"), GOAL)
    const store = new Store(root)
    store.writeRun(running({ turn: 4, harness: KIMI_IDENTITY, driver: { kind: "orca", terminal: "term_abc123", at: 1 } }))
    store.ledger(SLUG, { type: "start", runId: "r1" })
    store.ledger(SLUG, { type: "turn", turn: 4, kind: "tick" })
    expect(store.claimOnce(SLUG, "r1", "drive-claim-4")).toBe(true)
    expect(goalStatus(store, Date.now() + DRIVE_STALL_MS + 1000).driveStall).toMatchObject({ reason: "drive-claim", turn: 4 })
    expect(goalStatus(store, Date.now()).driveStall).toBeUndefined()
  })
})
