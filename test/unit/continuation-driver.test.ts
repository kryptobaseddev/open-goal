import { afterAll, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { parseContract } from "../../src/contract/parse"
import { initialRun, type RunState } from "../../src/engine/state"
import { declaredDriver, tickAdapter } from "../../src/engine/harness"
import { driveArgs, driveReport, orcaCommand, sendStage, spawnDrive, type DriveRequest } from "../../src/engine/drive"
import { missingCapabilities, unsupportedCapability } from "../../src/engine/capabilities"
import { CONTINUATION_REMEDY, tick, type TickStore } from "../../src/engine/tick"
import { DRIVE_STALL_MS, driveStallOf } from "../../src/cli/goal-state"
import { Store, type LedgerEvent } from "../../src/engine/store"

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
  const store: TickStore = {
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
const KIMI_IDENTITY = { name: "kimi" as const, version: null, capabilities: [], continuationLimit: 1, continuationDriver: "orca" as const }

/** A stub orca: logs each call's argv (NUL-separated, calls separated by 0x1e) and answers per subcommand. */
function stubOrca(send: { stdout: string; exit?: number; stderr?: string }, wait: { stdout: string; exit?: number } = { stdout: '{"ok":true}' }) {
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
    tick({ root: project(), store: h.store, fingerprint: () => undefined, now: 10, env, ...(drive ? { drive } : {}) })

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
    expect(h.events.find((e) => e.type === "drive-refused")).toMatchObject({ expected: "term_lead", got: "term_abc123", turn: h.runs.get(SLUG)!.turn })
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
    const orca = stubOrca({ stdout: JSON.stringify({ result: { stage: "turn_started", warning: null } }) })
    const r = reporterStore(bound())
    const line = await driveReport({ store: r.store, slug: SLUG, runId: "r1", turn: 4, terminal: "term_abc123", prompt: PROMPT, env: orca.env })
    expect(line).toMatchObject({ type: "drive-result", ok: true, stage: "turn_started", exit: 0, turn: 4, terminal: "term_abc123", source: "drive" })
    expect(orca.calls()).toEqual([
      ["terminal", "wait", "--terminal", "term_abc123", "--for", "tui-idle", "--timeout-ms", "600000", "--json"],
      ["terminal", "send", "--terminal", "term_abc123", "--text", PROMPT, "--enter", "--wait-submit", "60", "--json"],
    ])
    expect(r.events).toEqual([line])
  })

  test("a turn that moved on is skipped after the wait, and nothing is typed", async () => {
    const orca = stubOrca({ stdout: '{"stage":"turn_started"}' })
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
      const orca = stubOrca({ stdout: '{"stage":"turn_started"}' })
      const r = reporterStore(run)
      const line = await driveReport({ store: r.store, slug: SLUG, runId: "r1", turn: 4, terminal: "term_abc123", prompt: PROMPT, env: orca.env })
      expect(line.type).toBe("drive-skipped")
      expect(String(line.reason)).toContain(reason)
      expect(orca.calls().map((c) => c[1])).toEqual(["wait"])
    }
  })

  test("orca exiting 1 is recorded ok:false with its stderr tail; a missing orca too", async () => {
    const orca = stubOrca({ stdout: JSON.stringify({ error: { code: "terminal_not_found" } }), exit: 1, stderr: `${"x".repeat(600)}terminal not found` })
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
    expect(sendStage('{"result":{"stage":"input_accepted"}}')).toBe("input_accepted")
    expect(sendStage('{"ok":false,"error":{"message":"x"}}')).toBe("error")
    expect(sendStage("not json")).toBeUndefined()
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
    const orca = stubOrca({ stdout: '{"stage":"input_accepted"}' })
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

  test("a delivered prompt, a newer turn, a recent drive, a skip or a stopped run is not flagged", () => {
    expect(driveStallOf(run, [start, ev("driving", old, { turn: 4 }), ev("drive-result", old, { turn: 4, ok: true })], now)).toBeUndefined()
    expect(driveStallOf(run, [start, ev("driving", old, { turn: 4 }), ev("turn", now - 1, { turn: 5 })], now)).toBeUndefined()
    expect(driveStallOf(run, [start, ev("driving", now - 60_000, { turn: 4 })], now)).toBeUndefined()
    expect(driveStallOf(run, [start, ev("driving", old, { turn: 4 }), ev("drive-skipped", old, { turn: 4 })], now)).toBeUndefined()
    expect(driveStallOf({ ...run, status: "paused" as never }, [start, ev("driving", old, { turn: 4 })], now)).toBeUndefined()
  })
})
