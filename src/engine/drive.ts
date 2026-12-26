// T401: the external continuation driver. A harness whose Stop hook cannot keep its agent working (Kimi re-triggers once,
// Antigravity's hook cannot speak a block) still runs a goal when its launcher declares a driver. The tick writes the next
// prompt to the run's evidence folder, records a `driving` intent line, starts the detached reporter below
// (`cleo-goal drive`) and holds the session. The reporter waits until the worker's own terminal is idle, re-reads the run so
// a stale or duplicate prompt is never typed, types the prompt with `orca terminal send` (Orca's input for a pane's own
// terminal), and appends the outcome to the ledger. Every command is an argv array; no shell ever reads the prompt.
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { RunState } from "./state"
import { why } from "../util/why"

/** What the tick hands the reporter: where the run lives, which run and turn, the terminal, and the file holding the prompt. */
export type DriveRequest = { root: string; slug: string; runId: string; turn: number; terminal: string; promptFile: string }

/** Whether the reporter process started; checked synchronously, so a failed start is recorded by the tick itself. */
export type DriveStart = { ok: true; pid: number; command: string[] } | { ok: false; error: string; command: string[] }

/** Start the reporter without waiting for it: the Stop dispatcher's deadline must not wait on delivery. */
export type Drive = (request: DriveRequest) => DriveStart

/** The orca CLI: ORCA_CLI_COMMAND when set, else `orca` in ORCA_CLI_BIN_DIR (which Orca exports in the terminals it starts)
 *  when it is there, else `orca` on PATH. */
export function orcaCommand(env: Record<string, string | undefined>): string {
  const command = env.ORCA_CLI_COMMAND?.trim()
  if (command) return command
  const dir = env.ORCA_CLI_BIN_DIR?.trim()
  if (dir && existsSync(join(dir, "orca"))) return join(dir, "orca")
  return "orca"
}

/** The cleo-goal bin beside this module: dist/cli.js when bundled into dist/, the repository's dist/cli.js from source. */
export function ocgEntry(from: string = import.meta.url): string | undefined {
  const dir = dirname(fileURLToPath(from))
  return [join(dir, "cli.js"), join(dir, "..", "..", "dist", "cli.js")].find((path) => existsSync(path))
}

/** The reporter's argv after the bin. */
export function driveArgs(request: DriveRequest): string[] {
  return ["drive", request.slug, "--run", request.runId, "--turn", String(request.turn), "--terminal", request.terminal, "--prompt-file", request.promptFile]
}

/** The real driver: `<this runtime> <cleo-goal bin> drive ...`, detached, its output going nowhere; a start that yields no
 *  process is reported, never swallowed. `execPath` and `entry` are for tests. */
export function spawnDrive(env: Record<string, string | undefined>, options: { execPath?: string; entry?: string } = {}): Drive {
  return (request) => spawnOcg(driveArgs(request), request.root, env, options)
}

/** T408: start `<this runtime> <cleo-goal bin> ...args` detached in `cwd`, its output going nowhere (the drive reporter and the
 *  wait evaluator); a start that yields no process is reported, never swallowed. */
export function spawnOcg(args: string[], cwd: string, env: Record<string, string | undefined>, options: { execPath?: string; entry?: string } = {}): DriveStart {
  const entry = options.entry ?? ocgEntry()
  const command = [options.execPath ?? process.execPath, ...(entry ? [entry] : []), ...args]
  if (!entry) return { ok: false, error: "the cleo-goal bin (dist/cli.js) was not found beside this module", command }
  try {
    const child = spawn(command[0]!, command.slice(1), { cwd, detached: true, stdio: "ignore", env: { ...process.env, ...env } as NodeJS.ProcessEnv })
    child.on("error", () => {})
    if (!child.pid) return { ok: false, error: `${command[0]} did not start (missing or not executable)`, command }
    child.unref()
    return { ok: true, pid: child.pid, command }
  } catch (error) {
    return { ok: false, error: why(error), command }
  }
}

/** One orca call's outcome. `exit` is null when the process never ran or was killed at its timeout. */
export type OrcaResult = { exit: number | null; stdout: string; stderr: string }
export type OrcaRun = (argv: string[], timeoutMs: number) => Promise<OrcaResult>

/** Run one orca command (argv, no shell), killed at `timeoutMs`. */
export const runOrca: OrcaRun = (argv, timeoutMs) =>
  new Promise((resolve) => {
    let stdout = ""
    let stderr = ""
    let done = false
    const finish = (exit: number | null, extra = "") => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ exit, stdout, stderr: stderr + extra })
    }
    const child = spawn(argv[0]!, argv.slice(1), { stdio: ["ignore", "pipe", "pipe"] })
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      finish(null, `${argv[0]} ${argv[1] ?? ""} ${argv[2] ?? ""} timed out after ${timeoutMs} ms`)
    }, timeoutMs)
    child.stdout?.on("data", (chunk) => {
      stdout += chunk
    })
    child.stderr?.on("data", (chunk) => {
      stderr += chunk
    })
    child.on("error", (error) => finish(null, why(error)))
    child.on("close", (code) => finish(code))
  })

/** What `orca terminal send --json` answered. Orca prints the whole RPC response (out/cli/output/command-result-output.js,
 *  printResult): `{id, ok: true, result: {send: {accepted, handle, prompt: {requestId, stages, provider, observation}}}}`
 *  (out/cli/terminals/terminal-send.js), exiting 1 only when `accepted` is false; a --wait-submit timeout exits 0 with
 *  stages ["input_accepted"]. An error is `{id, ok: false, error: {code, message}}` (out/cli/output/cli-error.js). A
 *  legacy `{stage}` anywhere in the answer is still read. */
export type SendReceipt = { accepted?: boolean; stages: string[]; stage?: string; observation?: string; requestId?: string; refusedReason?: string; error?: string }

/** Parse one JSON answer from orca's stdout (it pretty-prints), or undefined. */
function orcaJson(stdout: string): Record<string, unknown> | undefined {
  const text = stdout.trim()
  for (const candidate of [text, text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)]) {
    try {
      const value: unknown = JSON.parse(candidate)
      if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>
    } catch {
      // not this candidate
    }
  }
  return undefined
}

const record = (value: unknown): Record<string, unknown> | undefined => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined)

/** The send receipt in `stdout`, or undefined when it holds no JSON. */
export function sendReceipt(stdout: string): SendReceipt | undefined {
  const value = orcaJson(stdout)
  if (!value) return undefined
  const error = record(value.error)
  if (value.ok === false || error) return { accepted: false, stages: [], stage: "error", error: String(error?.code ?? error?.message ?? "error") }
  const send = record(record(value.result)?.send)
  const prompt = record(send?.prompt)
  const stages = Array.isArray(prompt?.stages) ? prompt.stages.filter((s): s is string => typeof s === "string") : []
  // Legacy shape: a bare stage string somewhere in the answer.
  let legacy: string | undefined
  const visit = (node: unknown): void => {
    const object = record(node)
    if (!object || legacy) return
    for (const [key, child] of Object.entries(object)) {
      if (key === "stage" && typeof child === "string") legacy = child
      else visit(child)
    }
  }
  if (!stages.length) visit(value)
  return {
    ...(typeof send?.accepted === "boolean" ? { accepted: send.accepted } : {}),
    stages: stages.length ? stages : legacy ? [legacy] : [],
    stage: stages.at(-1) ?? legacy ?? (send?.accepted === false ? "refused" : undefined),
    ...(typeof prompt?.observation === "string" ? { observation: prompt.observation } : {}),
    ...(typeof prompt?.requestId === "string" ? { requestId: prompt.requestId } : {}),
    ...(typeof send?.refusedReason === "string" ? { refusedReason: send.refusedReason } : {}),
  }
}

/** The last stage of a send answer (turn_started, input_accepted, ...), "error" for an error answer. */
export const sendStage = (stdout: string): string | undefined => sendReceipt(stdout)?.stage

/** Whether a send answer is a delivery: accepted (when Orca says) and at least input_accepted. Typed is delivered: Orca
 *  never resends, so a --wait-submit timeout after the text went in counts. */
export function delivered(receipt: SendReceipt | undefined): boolean {
  if (!receipt || receipt.accepted === false) return false
  return receipt.stages.includes("input_accepted") || receipt.stages.includes("turn_started")
}

/** What `orca terminal wait --json` answered: `{ok, result: {wait: {handle, condition, satisfied, status, exitCode, blockedReason?}}}`
 *  (out/cli/terminals/terminal.js 'terminal wait', terminal-format.js formatTerminalWait); exit 1 when not satisfied. */
export function waitReceipt(stdout: string): { satisfied?: boolean; status?: string; blockedReason?: string; error?: string } | undefined {
  const value = orcaJson(stdout)
  if (!value) return undefined
  const error = record(value.error)
  if (value.ok === false || error) return { satisfied: false, error: String(error?.code ?? error?.message ?? "error") }
  const wait = record(record(value.result)?.wait)
  return {
    ...(typeof wait?.satisfied === "boolean" ? { satisfied: wait.satisfied } : {}),
    ...(typeof wait?.status === "string" ? { status: wait.status } : {}),
    ...(typeof wait?.blockedReason === "string" ? { blockedReason: wait.blockedReason } : {}),
  }
}

/** The longest stderr tail a drive-result line carries. */
export const STDERR_TAIL = 500
/** How long the reporter waits for the worker's terminal to go idle, and for a typed prompt to start a turn. */
export const DRIVE_IDLE_TIMEOUT_MS = 600_000
export const DRIVE_SUBMIT_WAIT_S = 60

export type DriveReportInput = {
  store: { readRun: (slug: string) => RunState | undefined; ledger: (slug: string, event: Record<string, unknown> & { type: string }) => void }
  slug: string
  runId: string
  turn: number
  terminal: string
  prompt: string
  env: Record<string, string | undefined>
  run?: OrcaRun
}

/** Why the prompt for (runId, turn, terminal) must not be typed now, or undefined when it still should be. */
function staleness(run: RunState | undefined, input: Pick<DriveReportInput, "runId" | "turn" | "terminal">): string | undefined {
  if (!run) return "the run could not be read (gone, or an unreadable run.json)"
  if (run.runId !== input.runId) return `the goal now runs ${run.runId}`
  if (run.status !== "running") return `the run is ${run.status}`
  if (run.turn > input.turn) return `the run moved on to turn ${run.turn}`
  if (run.driver?.terminal !== input.terminal) return `the run's driver terminal is ${run.driver?.terminal ?? "unrecorded"}`
  return undefined
}

/** The detached reporter (`cleo-goal drive`): wait for idle, re-check the run, type the prompt, record the outcome. */
export async function driveReport(input: DriveReportInput): Promise<Record<string, unknown> & { type: string }> {
  const { store, slug, turn, terminal } = input
  const run = input.run ?? runOrca
  const orca = orcaCommand(input.env)
  const tail = (result: OrcaResult) => (result.stderr.trim() || (result.exit === 0 ? "" : result.stdout.trim())).slice(-STDERR_TAIL)
  const append = (event: Record<string, unknown> & { type: string }) => {
    const line = { ...event, turn, terminal, source: "drive" }
    store.ledger(slug, line)
    return line
  }
  const waited = await run([orca, "terminal", "wait", "--terminal", terminal, "--for", "tui-idle", "--timeout-ms", String(DRIVE_IDLE_TIMEOUT_MS), "--json"], DRIVE_IDLE_TIMEOUT_MS + 60_000)
  const idle = waitReceipt(waited.stdout)
  if (waited.exit !== 0 || idle?.satisfied === false)
    return append({ type: "drive-result", ok: false, stage: "error", step: "wait", exit: waited.exit, ...(idle?.status ? { waitStatus: idle.status } : {}), ...(idle?.blockedReason ? { blockedReason: idle.blockedReason } : {}), ...(idle?.error ? { error: idle.error } : {}), stderrTail: tail(waited) })
  let current: RunState | undefined
  try {
    current = store.readRun(slug)
  } catch (error) {
    return append({ type: "drive-skipped", reason: `the run could not be read (${why(error)})`, unreadable: true })
  }
  const stale = staleness(current, input)
  // A run that cannot be read is not known to have moved on: status flags that skip, unlike a stale turn.
  // A rebind while this drive waited also leaves the worker unprompted: flagged too.
  if (stale) return append({ type: "drive-skipped", reason: stale, ...(current ? {} : { unreadable: true }), ...(current?.driver && current.driver.terminal !== input.terminal && current.runId === input.runId && current.status === "running" && current.turn <= turn ? { rebound: true } : {}) })
  const sent = await run([orca, "terminal", "send", "--terminal", terminal, "--text", input.prompt, "--enter", "--wait-submit", String(DRIVE_SUBMIT_WAIT_S), "--json"], (DRIVE_SUBMIT_WAIT_S + 60) * 1000)
  const receipt = sendReceipt(sent.stdout)
  const stage = receipt?.stage ?? (sent.exit === 0 ? "unknown" : "error")
  return append({
    type: "drive-result",
    ok: delivered(receipt),
    stage,
    stages: receipt?.stages ?? [],
    ...(receipt?.accepted !== undefined ? { accepted: receipt.accepted } : {}),
    ...(receipt?.observation ? { observation: receipt.observation } : {}),
    ...(receipt?.requestId ? { requestId: receipt.requestId } : {}),
    ...(receipt?.refusedReason ? { refusedReason: receipt.refusedReason } : {}),
    ...(receipt?.error ? { error: receipt.error } : {}),
    step: "send",
    exit: sent.exit,
    stderrTail: tail(sent),
  })
}
