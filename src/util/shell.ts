// Runs owner-declared check commands in the owner's login shell, so PATH and
// toolchains match their terminal rather than the background service.
import { spawn, type ChildProcess } from "node:child_process"

export type ShellResult = {
  exit: number
  stdout: string
  stderr: string
  timedOut: boolean
  ms: number
  /**
   * T212: set when the command produced no result because a budget stopped it.
   * A stopped result is never a verdict about the command, whatever its exit
   * status or output say, so every reader checks this first.
   */
  stopped?: string
}

const LIMIT = 64 * 1024

/** Keep head and tail of oversized output so a runaway log never floods the verdict. */
const clip = (out: string) =>
  out.length > LIMIT ? `${out.slice(0, LIMIT / 4)}\n…[truncated ${out.length - LIMIT / 2} chars]…\n${out.slice(-LIMIT / 4)}` : out

/**
 * Kill the shell and everything it started. The shell is spawned detached, so
 * it leads its own process group and the whole group can be signalled. Killing
 * the shell alone left its children holding the output pipes, and "close" waits
 * for every holder: `sleep 6; echo done` with a one-second timeout returned
 * after six.
 */
function killTree(child: ChildProcess): void {
  try {
    if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL")
  } catch {
    // The group is already gone, or the platform has no process groups.
    child.kill("SIGKILL")
  }
}

export async function runShell(command: string, cwd: string, timeoutSeconds = 300, extraEnv: Record<string, string> = {}): Promise<ShellResult> {
  const shell = process.env.SHELL && process.env.SHELL.startsWith("/") ? process.env.SHELL : "/bin/sh"
  const started = Date.now()
  // node:child_process so the bin also runs on plain Node (Bun implements it too).
  // detached: the command leads its own process group, so a timeout can kill
  // what it started as well.
  const child = spawn(shell, ["-lc", command], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...extraEnv, CI: process.env.CI ?? "1" } })
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    if (stdout.length < LIMIT * 2) stdout += chunk
  })
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    if (stderr.length < LIMIT * 2) stderr += chunk
  })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    killTree(child)
  }, Math.max(1, timeoutSeconds) * 1000)
  const exit = await new Promise<number>((resolve) => {
    child.on("error", () => resolve(127))
    child.on("close", (code, signal) => resolve(code ?? (signal ? 128 : 1)))
  })
  clearTimeout(timer)
  return { exit: timedOut ? 124 : exit, stdout: clip(stdout), stderr: clip(stderr), timedOut, ms: Date.now() - started }
}

/** Less time than this cannot run a check at all. */
const MIN_COMMAND_MS = 1000

/**
 * T212: a shell that never lets one command outlive a deadline. The Stop
 * dispatcher kills a goal tick at its deadline, so a host check that ran longer
 * than the time left was cut off with the tick: the run stayed in `verifying`
 * and nothing said why. Through this wrapper a check gets at most the time that
 * remains, and when the budget runs out it is STOPPED: the result carries the
 * reason in `stopped`, a negative exit status (no process exited) and no
 * output. It must never be read as the command's own result. The first head
 * returned exit 1 with empty output, which an `absent` check read as "no
 * matches" and a check expecting exit 1 read as a pass.
 * @param shell - The runner to bound (the real one, or a test's).
 * @param remainingMs - Milliseconds left before the deadline, read just before each command.
 * @param clock - Milliseconds, for the duration on a synthetic result.
 * @returns A runner with the same contract as `runShell`.
 */
export function boundedShell(shell: typeof runShell, remainingMs: () => number, clock: () => number = Date.now): typeof runShell {
  const stopped = (started: number, detail: string): ShellResult => ({ exit: -1, stdout: "", stderr: `stopped: ${detail}`, timedOut: false, ms: Math.max(0, clock() - started), stopped: detail })
  return async (command, cwd, timeoutSeconds = 300, extraEnv = {}) => {
    const started = clock()
    const left = remainingMs()
    if (left < MIN_COMMAND_MS) return stopped(started, "the goal tick's time budget ran out before this check could start")
    const seconds = Math.min(timeoutSeconds, left / 1000)
    const result = await shell(command, cwd, seconds, extraEnv)
    // A check's own timeout is its verdict about the command; a cut made by the budget is the tick's to report.
    return result.timedOut && seconds < timeoutSeconds
      ? stopped(started, `the goal tick's time budget ran out while this check was running (it had ${Math.floor(seconds)}s of its ${timeoutSeconds}s)`)
      : result
  }
}

export const tail = (text: string, lines = 12, chars = 1200) => {
  const t = text.trimEnd().split("\n").slice(-lines).join("\n")
  return t.length > chars ? `…${t.slice(-chars)}` : t
}
