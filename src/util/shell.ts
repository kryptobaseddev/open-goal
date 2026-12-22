// Runs owner-declared check commands in the owner's login shell, so PATH and
// toolchains match their terminal rather than the background service.
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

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

/** The no-table warning is written once per process, not once per timeout. */
let warnedNoTable = false

/** Arms the no-table warning again. For a test that asserts it is written exactly once. */
export function armNoTableWarning(): void {
  warnedNoTable = false
}

/**
 * The parent of every process this host can see: pid to ppid. From `ps` where
 * there is one; from `/proc/<pid>/stat` where there is not (a slim image,
 * BusyBox). Undefined when neither can be read, which is said once on stderr:
 * a timed-out command's children are then not ended, and that must not pass
 * silently for a complete kill.
 * @param env - Where `ps` is looked up.
 * @param procRoot - The proc filesystem; a parameter so a test can supply one.
 */
export function parents(env: NodeJS.ProcessEnv = process.env, procRoot = "/proc", timeoutMs = 1000): Map<number, number> | undefined {
  // Short: this runs inside a check's time budget.
  const table = spawnSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8", timeout: timeoutMs, env })
  if (table.status === 0 && typeof table.stdout === "string") {
    const out = new Map<number, number>()
    for (const line of table.stdout.split("\n")) {
      const row = /^\s*(\d+)\s+(\d+)\s*$/.exec(line)
      if (row) out.set(Number(row[1]), Number(row[2]))
    }
    if (out.size) return out
  }
  let entries: string[] = []
  try {
    entries = readdirSync(procRoot)
  } catch {
    // no proc filesystem on this host
  }
  const out = new Map<number, number>()
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    // A process may exit between the listing and the read. Under churn that
    // happens constantly, and one vanished entry must not cost the whole
    // table: a timeout would then end only the command and say so wrongly.
    try {
      // "pid (comm) state ppid ...": the comm may hold spaces and a bracket, so read after the last ")".
      const stat = readFileSync(join(procRoot, entry, "stat"), "utf8")
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/)
      out.set(Number(entry), Number(fields[1]))
    } catch {
      // vanished: not in the table
    }
  }
  if (out.size) return out
  if (!warnedNoTable) {
    warnedNoTable = true
    console.error("runShell: no process table could be read (neither ps nor /proc); a timed-out command's children are not ended, only the command itself")
  }
  return undefined
}

/**
 * Every process below `pid`, deepest first. A child that starts its own
 * session or group (setsid, setpgrp) is still found: that changes its group,
 * not its parent.
 */
function descendants(pid: number, parentsOf: Map<number, number>): number[] {
  const childrenOf = new Map<number, number[]>()
  for (const [child, parent] of parentsOf) childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), child])
  const out: number[] = []
  const walk = (at: number) => {
    for (const child of childrenOf.get(at) ?? []) {
      walk(child)
      out.push(child)
    }
  }
  walk(pid)
  return out
}

/** Passes to freeze what a command started. Each freezes everything unfrozen it can see, so few are ever needed. */
const FREEZE_PASSES = 10
/**
 * All the time a timeout spends freezing what a command started, passes
 * together. It sits well inside the tick's write margin, so the dispatcher's
 * kill cannot land in the middle of a freeze and leave stopped processes
 * behind. Whatever is frozen when it runs out is killed all the same.
 */
export const FREEZE_BUDGET_MS = 500

/**
 * Kill the command and everything it started. The command is NOT detached: it
 * stays in its parent's process group, so it dies with the parent the way it
 * always did, under the dispatcher's group kill and under Ctrl-C. So that a
 * timeout can still end what the command started, its descendants are taken
 * from the process table and killed, and the shell last: once the shell exits,
 * its children are reparented and the chain is lost. Killing the shell alone
 * left its children holding the output pipes, and "close" waits for every
 * holder: `sleep 6; echo done` with a one-second timeout returned after six.
 *
 * Freeze, then kill. Reading the table once and then killing loses a race
 * with a command that forks in a loop: a process forked after the read is
 * reparented when its parent dies, and survives. So the shell is stopped
 * first, so it cannot fork, and everything below it is stopped as it is
 * found, in passes until one finds nothing new. A stopped process cannot
 * fork, so the set converges.
 *
 * Nothing is killed until the set is complete. Killing a process the moment
 * it is stopped looks equivalent, and is not: a child that is itself forking
 * leaves what it forked after the last read re-parented, where no later pass
 * can find it. A process left stopped keeps its children below it in the
 * table, so the next pass sees them. The whole frozen set is killed at the
 * end, deepest first, and the shell last of all, since once the shell exits
 * its children are re-parented and the chain through the table is lost.
 *
 * The freeze has a budget. Each pass's table read gets what is left of it,
 * and when it runs out, or a pass cannot read the table, the set as it
 * stands is killed all the same, in a finally: a stopped process that was
 * never killed would never end. The budget sits well inside the tick's write
 * margin, so the dispatcher's kill cannot land in the middle of a freeze.
 */
function killTree(child: ChildProcess): void {
  const shell = child.pid
  if (shell === undefined) return
  const signal = (pid: number, how: NodeJS.Signals) => {
    try {
      process.kill(pid, how)
    } catch {
      // already gone
    }
  }
  signal(shell, "SIGSTOP")
  const deadline = Date.now() + FREEZE_BUDGET_MS
  const seen = new Set<number>()
  const frozen: number[] = []
  try {
    for (let pass = 0; pass < FREEZE_PASSES; pass++) {
      const left = deadline - Date.now()
      if (left <= 0) break
      const table = parents(undefined, undefined, left)
      if (!table) break
      let found = false
      for (const pid of descendants(shell, table)) {
        if (seen.has(pid)) continue
        seen.add(pid)
        frozen.push(pid)
        signal(pid, "SIGSTOP")
        found = true
      }
      if (!found) break
    }
  } finally {
    // Deepest first: the last found are the newest, and so the deepest.
    for (const pid of frozen.reverse()) signal(pid, "SIGKILL")
    signal(shell, "SIGKILL")
  }
}

export async function runShell(command: string, cwd: string, timeoutSeconds = 300, extraEnv: Record<string, string> = {}): Promise<ShellResult> {
  const shell = process.env.SHELL && process.env.SHELL.startsWith("/") ? process.env.SHELL : "/bin/sh"
  const started = Date.now()
  // node:child_process so the bin also runs on plain Node (Bun implements it too).
  // Not detached: the command shares this process's group, so a group kill that
  // ends this process ends the command too (killTree ends it on a timeout).
  const child = spawn(shell, ["-lc", command], { cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...extraEnv, CI: process.env.CI ?? "1" } })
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
    // Anything that escaped the table (it was reparented before the kill) may
    // still hold the pipes. Stop waiting on it: the tick must return.
    child.stdout.destroy()
    child.stderr.destroy()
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
