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

/** Why a spawn failed, in a few words: "not found on PATH", "EACCES". */
const spawnFailure = (error: Error) => ((error as NodeJS.ErrnoException).code === "ENOENT" ? "not found on PATH" : ((error as NodeJS.ErrnoException).code ?? error.message))

/**
 * Every process this host can see: pid to parent, process group and start
 * time. From `ps` where there is one; from `/proc/<pid>/stat` where there is
 * not (a slim image, BusyBox). Both together get `timeoutMs`. Undefined when
 * neither can be read in time, which is said on stderr with each source and
 * why it failed (a ps timeout, its exit status, an unreadable /proc), at most
 * once a minute: a timed-out command's children are then not ended, and that
 * must not pass silently for a complete kill.
 * @param env - Where `ps` is looked up.
 * @param procRoot - The proc filesystem; a parameter so a test can supply one.
 * @param timeoutMs - How long the read may take, ps and /proc together.
 */
export function processTable(env: NodeJS.ProcessEnv = process.env, procRoot = "/proc", timeoutMs = 1000): Map<number, ProcessRow> | undefined {
  const why: string[] = []
  // Short: this runs inside a check's time budget.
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
  let entries: string[] = []
  try {
    entries = readdirSync(procRoot)
  } catch (error) {
    why.push(`${procRoot}: unreadable (${(error as NodeJS.ErrnoException).code ?? String(error)})`)
  }
  let out = new Map<number, ProcessRow>()
  for (const entry of entries) {
    // A part-read table is not the table: a missing ancestor or child would be taken for absent.
    if (Date.now() - started > timeoutMs) {
      why.push(`${procRoot}: not read within ${timeoutMs} ms`)
      out = new Map()
      break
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
  if (why.at(-1)?.includes("not read within")) {
    // said above
  } else if (entries.length) why.push(`${procRoot}: no process entry could be read`)
  else if (why.length === 1) why.push(`${procRoot}: no process entries`)
  const now = noTableClock()
  if (now - noTableSaidAt >= NO_TABLE_WARNING_EVERY_MS) {
    const unsaid = noTableUnsaid ? ` [${noTableUnsaid} more failed read(s) since the last warning]` : ""
    noTableSaidAt = now
    noTableUnsaid = 0
    console.error(`runShell: no process table could be read (${why.join("; ")}); a timed-out command's children are not ended, only the command itself${unsaid}`)
  } else {
    noTableUnsaid++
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
 * read again just before the kill: a frozen process whose row is gone, or
 * whose start time or group changed (someone else killed it, and its pid was
 * reused), is not killed. The group is compared only once it was seen
 * after the SIGSTOP landed: before that, a process may still have left it
 * (setsid) between the read and the stop. When that read fails, the frozen
 * set is resumed (SIGCONT, harmless even to a reused pid), only the shell is
 * killed, and that is said: a survivor is better than an unrelated process
 * killed, and better than one stopped for good.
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
  const read = ports.read ?? ((ms: number) => processTable(undefined, undefined, ms))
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
  // row: as last seen; settled: seen again after its SIGSTOP landed, when nothing about it can change any more
  const frozen = new Map<number, { row: ProcessRow; depth: number; settled: boolean }>()
  try {
    for (let pass = 0; pass < FREEZE_PASSES; pass++) {
      const left = started + FREEZE_BUDGET_MS - VERIFY_RESERVE_MS - Date.now()
      if (left <= 0) break
      const table = read(left)
      if (!table) break
      // A row read before its SIGSTOP landed may be stale: a process can still setsid in between. Re-seen now, it is settled.
      for (const [pid, at] of frozen) {
        const now = table.get(pid)
        if (now !== undefined && now.start === at.row.start) frozen.set(pid, { ...at, row: now, settled: true })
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
    const now = frozen.size ? read(Math.max(1, started + FREEZE_BUDGET_MS - Date.now())) : undefined
    if (frozen.size && !now) {
      // Unverified, so not killed; but never left stopped for good. SIGCONT is harmless even to a reused pid.
      for (const pid of frozen.keys()) signal(pid, "SIGCONT")
      console.error(`runShell: the process table could not be read again before the kill; ${frozen.size} process(es) the command started were resumed (SIGCONT), not killed, rather than risk killing a reused pid; only the shell is killed`)
    }
    // The same process: same start time, and the same group once its group was seen settled.
    const same = (pid: number, { row, settled }: { row: ProcessRow; settled: boolean }) => {
      const at = now?.get(pid)
      return at !== undefined && at.start === row.start && (!settled || at.pgid === row.pgid)
    }
    const deepestFirst = [...frozen].filter(([pid, at]) => same(pid, at)).sort((a, b) => b[1].depth - a[1].depth)
    for (const [pid] of deepestFirst) signal(pid, "SIGKILL")
    if (!reaped()) signal(shell, "SIGKILL")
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
