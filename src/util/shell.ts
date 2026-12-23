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
  /** T329: the signal that ended the command itself, when one did (exit is then 128). */
  signal?: string
}

const LIMIT = 64 * 1024

/** Keep head and tail of oversized output so a runaway log never floods the verdict. */
const clip = (out: string) =>
  out.length > LIMIT ? `${out.slice(0, LIMIT / 4)}\n…[truncated ${out.length - LIMIT / 2} chars]…\n${out.slice(-LIMIT / 4)}` : out

/** A failed table read is said at most once in this long, with a count of the reads it did not say. */
export const NO_TABLE_WARNING_EVERY_MS = 60_000

let noTableClock: () => number = Date.now
let noTableSaidAt = Number.NEGATIVE_INFINITY
let noTableUnsaid = 0

/**
 * Arms the no-table warning again, so the next failed read is said at once.
 * For a test that asserts how often it is said.
 * @param clock - Milliseconds, for the rate limit.
 */
export function armNoTableWarning(clock: () => number = Date.now): void {
  noTableClock = clock
  noTableSaidAt = Number.NEGATIVE_INFINITY
  noTableUnsaid = 0
}

/**
 * A process's parent, process group and start time. The start time is what
 * tells a process from a later one that was given its pid: `ps`'s lstart, or
 * field 22 (starttime) of `/proc/<pid>/stat`.
 */
export type ProcessRow = { ppid: number; pgid: number; start: string }

/** Less time than this left for a table read counts as no read: no ps is spawned with less (T259). */
export const MIN_VERIFY_MS = 20

/** Why a spawn failed, in a few words: "not found on PATH", "EACCES". */
const spawnFailure = (error: Error) => ((error as NodeJS.ErrnoException).code === "ENOENT" ? "not found on PATH" : ((error as NodeJS.ErrnoException).code ?? error.message))

/**
 * Every process this host can see: pid to parent, process group and start
 * time. From `/proc/<pid>/stat` where there is one (Linux: start time in
 * clock ticks); from `ps` where there is not (macOS: start time to the
 * second). Both together get `timeoutMs`. Undefined when
 * neither can be read in time, which is said on stderr with each source and
 * why it failed (a ps timeout, its exit status, an unreadable /proc), at most
 * once a minute: a timed-out command's children are then not ended, and that
 * must not pass silently for a complete kill.
 * @param env - Where `ps` is looked up.
 * @param procRoot - The proc filesystem; a parameter so a test can supply one.
 * @param timeoutMs - How long the read may take, ps and /proc together.
 */
export function processTable(env: NodeJS.ProcessEnv = process.env, procRoot = "/proc", timeoutMs = 1000, log: (line: string) => void = (line) => console.error(line)): Map<number, ProcessRow> | undefined {
  const why: string[] = []
  // Short: this runs inside a check's time budget.
  const started = Date.now()
  // /proc first: its start time is in clock ticks, where ps's lstart is to the second.
  const table = readProc(procRoot, started + timeoutMs, why) ?? psIfTime(env, started + timeoutMs - Date.now(), why)
  if (table) return table
  const now = noTableClock()
  if (now - noTableSaidAt >= NO_TABLE_WARNING_EVERY_MS) {
    const unsaid = noTableUnsaid ? ` [${noTableUnsaid} more failed read(s) since the last warning]` : ""
    noTableSaidAt = now
    noTableUnsaid = 0
    log(`runShell: no process table could be read (${why.join("; ")}); a timed-out command's children are not ended, only the command itself${unsaid}`)
  } else {
    noTableUnsaid++
  }
  return undefined
}

/** The table from `/proc/<pid>/stat`, or undefined with the reason pushed to `why`. */
function readProc(procRoot: string, deadline: number, why: string[]): Map<number, ProcessRow> | undefined {
  let entries: string[]
  try {
    entries = readdirSync(procRoot)
  } catch (error) {
    why.push(`${procRoot}: unreadable (${(error as NodeJS.ErrnoException).code ?? String(error)})`)
    return undefined
  }
  const out = new Map<number, ProcessRow>()
  for (const entry of entries) {
    // A part-read table is not the table: a missing ancestor or child would be taken for absent.
    if (Date.now() > deadline) {
      why.push(`${procRoot}: not read in time`)
      return undefined
    }
    if (!/^\d+$/.test(entry)) continue
    // A process may exit between the listing and the read. Under churn that
    // happens constantly, and one vanished entry must not cost the whole
    // table: a timeout would then end only the command and say so wrongly.
    try {
      // "pid (comm) state ppid pgrp ... starttime(22)": the comm may hold spaces and a bracket, so read after the last ")"; field n is then at n - 3.
      const stat = readFileSync(join(procRoot, entry, "stat"), "utf8")
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/)
      out.set(Number(entry), { ppid: Number(fields[1]), pgid: Number(fields[2]), start: fields[19] ?? "" })
    } catch {
      // vanished: not in the table
    }
  }
  if (out.size) return out
  why.push(entries.length ? `${procRoot}: no process entry could be read` : `${procRoot}: no process entries`)
  return undefined
}

/** `readPs` when at least MIN_VERIFY_MS is left after /proc; else no ps is spawned, and that is said in `why`. */
function psIfTime(env: NodeJS.ProcessEnv, leftMs: number, why: string[]): Map<number, ProcessRow> | undefined {
  if (leftMs >= MIN_VERIFY_MS) return readPs(env, leftMs, why)
  why.push(`ps: not run, ${Math.max(0, leftMs)} ms left after /proc`)
  return undefined
}

/** The table from `ps`, or undefined with the reason pushed to `why`. */
function readPs(env: NodeJS.ProcessEnv, timeoutMs: number, why: string[]): Map<number, ProcessRow> | undefined {
  const started = Date.now()
  const table = spawnSync("ps", ["-axo", "pid=,ppid=,pgid=,lstart="], { encoding: "utf8", timeout: timeoutMs, env })
  if (table.status === 0 && typeof table.stdout === "string") {
    const out = new Map<number, ProcessRow>()
    for (const line of table.stdout.split("\n")) {
      const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line)
      if (row) out.set(Number(row[1]), { ppid: Number(row[2]), pgid: Number(row[3]), start: row[4] as string })
    }
    if (out.size) return out
    why.push("ps: printed no rows")
  } else if ((table.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" || (table.signal && Date.now() - started >= timeoutMs)) {
    why.push(`ps: timed out after ${timeoutMs} ms`)
  } else if (table.error) {
    why.push(`ps: ${spawnFailure(table.error)}`)
  } else if (table.signal) {
    why.push(`ps: killed by ${table.signal}`)
  } else {
    const said = typeof table.stderr === "string" ? table.stderr.trim().split("\n")[0]?.slice(0, 120) : ""
    why.push(`ps: exit ${table.status}${said ? ` (${said})` : ""}`)
  }
  return undefined
}

/**
 * The parent of every process this host can see: pid to ppid. See
 * `processTable`, which this reads.
 */
export function parents(env: NodeJS.ProcessEnv = process.env, procRoot = "/proc", timeoutMs = 1000): Map<number, number> | undefined {
  const table = processTable(env, procRoot, timeoutMs)
  return table && new Map([...table].map(([pid, row]) => [pid, row.ppid]))
}

/**
 * Every process below each of `roots`, with its depth below its root (a
 * child is 1). One pass over the table, and each process is visited once. A
 * child that starts its own session or group (setsid, setpgrp) is still
 * found: that changes its group, not its parent.
 */
function descendants(roots: number[], table: Map<number, ProcessRow>): Map<number, number> {
  const childrenOf = new Map<number, number[]>()
  for (const [child, { ppid }] of table) {
    const siblings = childrenOf.get(ppid)
    if (siblings) siblings.push(child)
    else childrenOf.set(ppid, [child])
  }
  const depth = new Map<number, number>()
  const isRoot = new Set(roots)
  const queue: Array<[number, number]> = roots.map((root) => [root, 0])
  for (let i = 0; i < queue.length; i++) {
    const [at, d] = queue[i] as [number, number]
    for (const child of childrenOf.get(at) ?? []) {
      if (depth.has(child) || isRoot.has(child)) continue
      depth.set(child, d + 1)
      queue.push([child, d + 1])
    }
  }
  return depth
}

/**
 * Processes of this process's group that were re-parented to PID 1: what a
 * shell that exited early left behind (`sleep 77 & exit 0`, or zsh exiting
 * when its job table is full), where no walk down from the shell can find
 * them. Never this process, its ancestors, or the group's leader. When the
 * walk up from this process does not reach PID 1 or 0 cleanly (an ancestor
 * exited mid-read, so its row is missing), there are none: an ancestor could
 * then pass for an orphan.
 * @param table - The process table.
 * @param self - This process; a parameter so a test can supply one.
 */
export function strays(table: Map<number, ProcessRow>, self: number = process.pid): number[] {
  const group = table.get(self)?.pgid
  if (group === undefined) return []
  const walk = new Set<number>()
  for (let at = self; ; ) {
    const row = table.get(at)
    if (row === undefined || walk.has(at)) return []
    walk.add(at)
    if (row.ppid === 0 || row.ppid === 1) break
    at = row.ppid
  }
  const out: number[] = []
  for (const [pid, { ppid, pgid }] of table) if (ppid === 1 && pgid === group && pid !== group && !walk.has(pid)) out.push(pid)
  return out
}

/** Passes to freeze what a command started. Each freezes everything unfrozen it can see, so few are ever needed. */
const FREEZE_PASSES = 10
/**
 * All the time a timeout spends freezing what a command started and checking
 * it before the kill, passes together. It sits well inside the tick's write
 * margin, so the dispatcher's kill cannot land in the middle of a freeze and
 * leave stopped processes behind.
 */
export const FREEZE_BUDGET_MS = 500
/** The part of the budget kept for the read just before the kill. */
const VERIFY_RESERVE_MS = 150
/** What `killTree` reads and signals through; a test supplies its own. */
export type KillTreePorts = {
  read?: (timeoutMs: number) => Map<number, ProcessRow> | undefined
  send?: (pid: number, how: NodeJS.Signals) => void
  self?: number
  /** T307: where the resumed-processes line goes; default stderr. */
  log?: (line: string) => void
}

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
 * end, deepest first by depth, and the shell last of all, since once the shell
 * exits its children are re-parented and the chain through the table is lost.
 *
 * A shell that exits early (`sleep 77 & exit 0`, or zsh when its job table
 * is full) leaves its children re-parented to PID 1, where no walk down from
 * it finds them; so each pass also freezes, with the descendants, the
 * processes of this process's group that PID 1 has adopted and what is below
 * them (see `strays`).
 *
 * A pid is never signalled once it may name another process. The shell's is
 * not, once Node has reaped it. Another is frozen only when its SIGSTOP
 * landed: one already gone (ESRCH) has left its pid free. And the table is
 * read again just before the kill: a frozen process is killed only when that
 * read proves it the same process, with the same start time, the same group
 * and the same parent (or PID 1). Its identity is the one first seen after
 * its SIGSTOP landed, never overwritten after; until then, the row read
 * before the stop, since a process may still leave its group (setsid)
 * between the read and the stop. Every frozen process that is not proven,
 * or when that read fails or there is no time left for it, is resumed
 * (SIGCONT, harmless even to a reused pid), and that is said: a survivor is
 * better than an unrelated process killed, and better than one stopped for
 * good. The shell is killed on every path while Node has not reaped it.
 *
 * The freeze has a budget. Each pass's table read gets what is left of it,
 * less a reserve for the read before the kill, and when it runs out, or a
 * pass cannot read the table, the set as it stands is checked and killed, in
 * a finally. The budget sits well inside the tick's write margin, so the
 * dispatcher's kill cannot land in the middle of a freeze.
 */
export function killTree(child: Pick<ChildProcess, "pid" | "exitCode" | "signalCode">, ports: KillTreePorts = {}): void {
  const shell = child.pid
  if (shell === undefined) return
  const log = ports.log ?? ((line: string) => console.error(line))
  const read = ports.read ?? ((ms: number) => processTable(undefined, undefined, ms, log))
  const send = ports.send ?? ((pid: number, how: NodeJS.Signals) => void process.kill(pid, how))
  const reaped = () => child.exitCode !== null || child.signalCode !== null
  const signal = (pid: number, how: NodeJS.Signals): boolean => {
    try {
      send(pid, how)
      return true
    } catch {
      return false // gone (ESRCH), or not ours
    }
  }
  if (!reaped()) signal(shell, "SIGSTOP")
  const started = Date.now()
  const tried = new Set<number>()
  // row: the identity the kill must find again. Provisional while settled is false: it was read before the
  // SIGSTOP landed, and a process can still setsid in between. The first read after the stop that shows the
  // same process (same start time, same parent or PID 1) records it for good: nothing about a stopped process
  // changes, so it is never overwritten after that.
  const frozen = new Map<number, { row: ProcessRow; depth: number; settled: boolean }>()
  const sameParent = (now: ProcessRow, was: ProcessRow) => now.ppid === was.ppid || now.ppid === 1
  try {
    for (let pass = 0; pass < FREEZE_PASSES; pass++) {
      const left = started + FREEZE_BUDGET_MS - VERIFY_RESERVE_MS - Date.now()
      // A pass's read gets at least MIN_VERIFY_MS, or there is no pass (T259).
      if (left < MIN_VERIFY_MS) break
      const table = read(left)
      if (!table) break
      for (const [pid, at] of frozen) {
        if (at.settled) continue
        const now = table.get(pid)
        if (now !== undefined && now.start === at.row.start && sameParent(now, at.row)) frozen.set(pid, { ...at, row: now, settled: true })
      }
      const orphans = strays(table, ports.self)
      const found = descendants(reaped() ? orphans : [shell, ...orphans], table)
      for (const pid of orphans) found.set(pid, 0)
      let fresh = false
      for (const [pid, depth] of found) {
        const row = table.get(pid)
        if (row === undefined || tried.has(pid)) continue
        tried.add(pid)
        if (signal(pid, "SIGSTOP")) {
          frozen.set(pid, { row, depth, settled: false })
          fresh = true
        }
      }
      if (!fresh) break
    }
  } finally {
    // A freeze that overran its budget has no time left to read: that is a failed read, not a 1 ms ps.
    const left = started + FREEZE_BUDGET_MS - Date.now()
    const now = frozen.size && left >= MIN_VERIFY_MS ? read(left) : undefined
    // The same process, proven: same start time, same group, same parent or PID 1.
    const same = (pid: number, row: ProcessRow) => {
      const at = now?.get(pid)
      return at !== undefined && at.start === row.start && at.pgid === row.pgid && sameParent(at, row)
    }
    const proven = [...frozen].filter(([pid, { row }]) => same(pid, row)).sort((a, b) => b[1].depth - a[1].depth)
    for (const [pid] of proven) signal(pid, "SIGKILL")
    // Every frozen process not killed is resumed, on every path: never stopped for good. SIGCONT is harmless even to a reused pid.
    const killed = new Set(proven.map(([pid]) => pid))
    const resumed = [...frozen.keys()].filter((pid) => !killed.has(pid))
    for (const pid of resumed) signal(pid, "SIGCONT")
    if (resumed.length) {
      const reason = !now ? (left < MIN_VERIFY_MS ? "no time was left to read the process table again before the kill" : "the process table could not be read again before the kill") : "they could not be proven the same processes just before the kill"
      log(`runShell: ${reason}; ${resumed.length} process(es) the command started were resumed (SIGCONT), not killed, rather than risk killing a reused pid`)
    }
    if (!reaped()) signal(shell, "SIGKILL")
  }
}

/** T289: the runShell commands still running in this process. */
const running = new Set<ChildProcess>()

/** T289: kill every runShell command still running, and what each started (killTree), for a process about to exit on a signal or a crash. */
export function killRunningShells(): void {
  for (const child of running) killTree(child)
}

/** T307: the environment a check runs in and where its kill lines go; default this process's env and stderr. */
export type ShellHost = { env?: Readonly<Record<string, string | undefined>>; log?: (line: string) => void }

export async function runShell(command: string, cwd: string, timeoutSeconds = 300, extraEnv: Record<string, string> = {}, host: ShellHost = {}): Promise<ShellResult> {
  const env = host.env ?? process.env
  const shell = env.SHELL?.startsWith("/") ? env.SHELL : "/bin/sh"
  const started = Date.now()
  // node:child_process so the bin also runs on plain Node (Bun implements it too).
  // Not detached: the command shares this process's group, so a group kill that
  // ends this process ends the command too (killTree ends it on a timeout).
  const child = spawn(shell, ["-lc", command], { cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...env, ...extraEnv, CI: env.CI ?? "1" } })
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
    killTree(child, host.env || host.log ? { read: (ms) => processTable(env as NodeJS.ProcessEnv, undefined, ms, host.log), ...(host.log ? { log: host.log } : {}) } : {})
    // Anything that escaped the table (it was reparented before the kill) may
    // still hold the pipes. Stop waiting on it: the tick must return.
    child.stdout.destroy()
    child.stderr.destroy()
  }, Math.max(1, timeoutSeconds) * 1000)
  running.add(child)
  let signal: string | undefined
  const exit = await new Promise<number>((resolve) => {
    child.on("error", () => resolve(127))
    child.on("close", (code, sig) => {
      if (code === null && sig) signal = sig
      resolve(code ?? (sig ? 128 : 1))
    })
  })
  running.delete(child)
  clearTimeout(timer)
  return { exit: timedOut ? 124 : exit, stdout: clip(stdout), stderr: clip(stderr), timedOut, ms: Date.now() - started, ...(signal && !timedOut ? { signal } : {}) }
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
