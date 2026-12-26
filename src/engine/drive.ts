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
  return (request) => {
    const entry = options.entry ?? ocgEntry()
    const command = [options.execPath ?? process.execPath, ...(entry ? [entry] : []), ...driveArgs(request)]
    if (!entry) return { ok: false, error: "the cleo-goal bin (dist/cli.js) was not found beside this module", command }
    try {
      const child = spawn(command[0]!, command.slice(1), { cwd: request.root, detached: true, stdio: "ignore", env: { ...process.env, ...env } as NodeJS.ProcessEnv })
      child.on("error", () => {})
      if (!child.pid) return { ok: false, error: `${command[0]} did not start (missing or not executable)`, command }
      child.unref()
      return { ok: true, pid: child.pid, command }
    } catch (error) {
      return { ok: false, error: why(error), command }
    }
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

/** The stage `orca terminal send --json` reports (turn_started, input_accepted, ...), or "error" for an error answer. */
export function sendStage(stdout: string): string | undefined {
  let value: unknown
  try {
    value = JSON.parse(stdout.trim())
  } catch {
    return undefined
  }
  let errored = false
  const visit = (node: unknown): string | undefined => {
    if (!node || typeof node !== "object") return undefined
    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      if (key === "stage" && typeof child === "string") return child
      if (key === "error" && child) errored = true
      const found = visit(child)
      if (found) return found
    }
    return undefined
  }
  return visit(value) ?? (errored ? "error" : undefined)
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
  const record = (event: Record<string, unknown> & { type: string }) => {
    const line = { ...event, turn, terminal, source: "drive" }
    store.ledger(slug, line)
    return line
  }
  const waited = await run([orca, "terminal", "wait", "--terminal", terminal, "--for", "tui-idle", "--timeout-ms", String(DRIVE_IDLE_TIMEOUT_MS), "--json"], DRIVE_IDLE_TIMEOUT_MS + 60_000)
  if (waited.exit !== 0) return record({ type: "drive-result", ok: false, stage: "error", step: "wait", exit: waited.exit, stderrTail: tail(waited) })
  let current: RunState | undefined
  try {
    current = store.readRun(slug)
  } catch (error) {
    return record({ type: "drive-skipped", reason: `the run could not be read (${why(error)})`, unreadable: true })
  }
  const stale = staleness(current, input)
  // A run that cannot be read is not known to have moved on: status flags that skip, unlike a stale turn.
  if (stale) return record({ type: "drive-skipped", reason: stale, ...(current ? {} : { unreadable: true }) })
  const sent = await run([orca, "terminal", "send", "--terminal", terminal, "--text", input.prompt, "--enter", "--wait-submit", String(DRIVE_SUBMIT_WAIT_S), "--json"], (DRIVE_SUBMIT_WAIT_S + 60) * 1000)
  const stage = sendStage(sent.stdout) ?? (sent.exit === 0 ? "unknown" : "error")
  // Typed is delivered: input_accepted counts, including a --wait-submit timeout after the text went in (Orca never resends).
  const ok = stage === "turn_started" || stage === "input_accepted"
  return record({ type: "drive-result", ok, stage, step: "send", exit: sent.exit, stderrTail: tail(sent) })
}
