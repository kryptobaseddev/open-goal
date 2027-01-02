// A read-only agent run on a harness CLI, for the Stop tick (T210). The tick has no child session, so where a harness can run
// one, the independent verifier is a headless run of that harness's own CLI. What keeps each run read-only is what the HOST
// does, never an instruction in the prompt. It holds as far as the flags' own documentation goes (`claude --help` 2.1.357,
// `codex exec --help` 0.179.0, and their documentation read through Context7 on 2026-12-23): none of it was observed live.
//   Claude Code  `--tools` leaves the built-in Read, Grep and Glob; `--disallowedTools "mcp__*"` denies every MCP tool;
//                `--strict-mcp-config` loads no configured MCP server, so none is even started; `--permission-prompts none`
//                denies anything that would prompt, since nobody can answer; `--settings` turns hooks off.
//   Codex        `--sandbox read-only` is the OS sandbox's read-only policy; `--ignore-rules` loads none of the execpolicy
//                rules that could let a command run outside that sandbox without asking; `--disable hooks` turns Codex's
//                hooks off; no MCP server is enabled: the configured ones are listed first with `codex mcp list --json
//                --disable apps --disable plugins` (apps and plugins off in that call too, since their bundled servers
//                cannot be disabled one by one) and each configured server is then disabled by name
//                (`-c mcp_servers.<name>.enabled=false`), with apps and plugins off in the round as well; the user's model
//                and provider are kept. `-c approval_policy="never"` pins approvals off (T344): by source reading of
//                codex 0.179.0 a user config with `approvals_reviewer = "auto_review"` could otherwise route an approval
//                request through automatic review and let an escalation out of the sandbox.
// Every runner also keeps to:
//   - the prompt goes in on stdin and never on the command line;
//   - the environment is passed through with OCGOAL_VERIFIER_CHILD=1, so a Stop hook that fires inside the round starts no
//     nested tick (src/cli/tick.ts runTick answers it with nothing); it is a second guard behind Claude's hooks-off
//     setting and Codex's --disable hooks;
//   - the working directory is the project root;
//   - no model is passed: the harness's default is used, and `model` is reported as null.
// A round ends one of three ways, and none leaves the CLI running. The CLI exits by itself: the watchdog that leads its
// process group exits with the CLI's status. The budget passes: the runner kills the whole group. The process that started
// the round dies (since T462 that is `cleo-goal judge`, a process of its own that outlives the Stop: src/verify/round.ts): the bin installs the stop-signal handler (endRoundsOnSignal) that kills every live round's
// group before it ends as the signal asked; the in-process export (runTick) installs nothing, so a host's own signal
// listeners are never touched; and when no handler runs, because the process was SIGKILLed, each round's watchdog sees its
// parent gone (exited, or a zombie where `ps` can tell) within about 200 ms and kills its own group, itself included.
// Plain Node only (node:child_process), because the packed bin and the in-process tick export use no Bun API. The runners
// are proved against stub CLIs that speak each tool's documented stream shape (test/unit/verifier-runner.test.ts).
import { spawn, type ChildProcess } from "node:child_process"
import { why } from "../util/why"

export type ReadOnlyAgentRequest = {
  /** The whole prompt; it goes to the child on stdin. */
  prompt: string
  /** The project root: the child's working directory. */
  cwd: string
  /** Contract-listed extra read-only roots (absolute). */
  readRoots: string[]
  /** Milliseconds the round may take; the process is killed when they pass. */
  budgetMs: number
  /** The environment passed through (PATH, HOME, API keys). */
  env: Record<string, string | undefined>
}

export type ReadOnlyAgentResult = {
  done: "completed" | "timeout" | "failed"
  /** The final assistant text as the CLI reported it; empty unless completed. */
  text: string
  /** The harness's default model was used and is not reported here: always null. */
  model: string | null
  /** Why the round did not complete, when it did not. */
  cause?: string
}

/** Run a read-only agent once, under the guarantees in the header. */
export type ReadOnlyAgentRun = (request: ReadOnlyAgentRequest) => Promise<ReadOnlyAgentResult>

/** Set to "1" in every verifier round's environment; a Stop hook that fires inside the round inherits it and starts no nested tick. */
export const VERIFIER_CHILD_ENV = "OCGOAL_VERIFIER_CHILD"

/** The most output kept from either stream, so a runaway CLI cannot grow the tick's memory. */
const OUTPUT_CAP = 16 * 1024 * 1024

/** The POSIX shell the watchdog runs under: by absolute path, so a PATH that holds only the harness CLI still finds it. */
const SH = "/bin/sh"

/**
 * The watchdog every CLI runs under. It is the round's process-group leader (the runner spawns it detached), it ignores the
 * signals a stop is told with, and it starts the CLI as its own child in that group with the signals back to their defaults.
 * While the CLI lives it checks that the process which started the round, its parent, still exists: when that is gone nobody
 * is left to read the round, so it kills its whole process group, itself included. When the CLI exits by itself it exits with
 * the CLI's status, so the runner still reads the exit code. The CLI and its argv are `$1` onwards, arguments and never part
 * of this text, so what the CLI sees as its argv is exactly what the runner built; its stdio is the watchdog's, the runner's
 * pipes, so parsing is unchanged.
 */
const WATCHDOG = `# open-goal verifier round watchdog (T210). $1 is the CLI and $2 onwards its argv: arguments, never part of this text.
trap '' TERM INT HUP
command -v "$1" >/dev/null 2>&1 || { echo "open-goal: $1 is not on the PATH" >&2; exit 127; }
# A background command is given /dev/null to read (dash puts it there before any "<&0"). So the prompt's pipe is kept on
# descriptor 3 first, the CLI is started from that, and the copy is closed before the CLI runs.
exec 3<&0
( trap - TERM INT HUP; exec 3<&-; exec "$@" ) <&3 &
cli=$!
# The kill utility over the builtin: it takes "-- -<group>" the same way on every shell.
killer=kill
for candidate in /bin/kill /usr/bin/kill; do
  [ -x "$candidate" ] && { killer=$candidate; break; }
done
# While the CLI lives, check that the tick which started the round is still there. The first pause is short and doubles as the
# search for a sleep: one that takes fractions then checks five times a second, any other once a second. A parent that is a
# zombie has exited but not been reaped yet: 'kill -0' still sees it, so 'ps' (when the PATH has it) tells the state.
interval=1
sleeper=
psbin=
for candidate in /bin/ps /usr/bin/ps; do
  [ -x "$candidate" ] && { psbin=$candidate; break; }
done
parent_gone() {
  kill -0 "$PPID" 2>/dev/null || return 0
  [ -n "$psbin" ] || return 1
  case "$("$psbin" -o stat= -p "$PPID" 2>/dev/null)" in Z*) return 0 ;; esac
  return 1
}
first=yes
while kill -0 "$cli" 2>/dev/null; do
  if parent_gone; then
    "$killer" -s KILL "$cli" 2>/dev/null
    "$killer" -s KILL -- -$$ 2>/dev/null
    exit 137
  fi
  if [ -n "$sleeper" ]; then
    "$sleeper" "$interval" >/dev/null 2>&1
  elif [ "$first" = yes ]; then
    first=no
    for candidate in sleep /bin/sleep /usr/bin/sleep; do
      if "$candidate" 0.05 >/dev/null 2>&1; then interval=0.2; sleeper=$candidate; break; fi
    done
    if [ -z "$sleeper" ]; then
      for candidate in sleep /bin/sleep /usr/bin/sleep; do
        "$candidate" 0 >/dev/null 2>&1 && { sleeper=$candidate; break; }
      done
    fi
  fi
done
wait "$cli"
`

/** Every round this process started and has not seen the end of: its watchdog, which leads the CLI's process group. */
const live = new Set<ChildProcess>()

/**
 * Kill the round's whole process group. It leads its own (it is spawned detached), so one group signal reaches the CLI and
 * everything the CLI spawned: a launcher killed alone would leave the real CLI running.
 */
function killRound(child: ChildProcess): void {
  try {
    if (process.platform === "win32") child.kill("SIGKILL")
    else process.kill(-child.pid!, "SIGKILL")
  } catch {
    child.kill("SIGKILL") // already gone, or no group to signal
  }
}

/** Kill every live round's process group at once, and forget them; returns how many were live. Nothing is awaited. */
export function killLiveRounds(): number {
  const rounds = [...live]
  live.clear()
  for (const child of rounds) killRound(child)
  return rounds.length
}

/** The signals a tick is told to stop with: CLEO's dispatcher's SIGTERM first of all. */
const STOP_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const

/**
 * T210 (review of #164 round 2): the BIN's stop-signal handling, never the library's. Called only by `ocg tick` (cli/ocg.ts):
 * on SIGTERM, SIGINT or SIGHUP every live round's process group is killed at once, then this process's own handlers are
 * removed and the signal is raised again, so the default disposition ends the process as the signal asked within the
 * dispatcher's cleanup grace. A host that calls the tick in-process (`@cleocode/goal/tick`, runTick) installs nothing: its
 * own signal listeners are left alone and it is never ended from here. Returns what removes the handlers.
 */
export function endRoundsOnSignal(beforeStop?: () => void): () => void {
  const installed: Array<{ signal: NodeJS.Signals; handler: () => void }> = []
  for (const signal of STOP_SIGNALS) {
    const handler = () => {
      // T212: whatever the bin must write before it dies (the interrupted verification of the run it was checking).
      try {
        beforeStop?.()
      } catch {
        // the interruption write must never stop the signal from ending the bin
      }
      killLiveRounds()
      for (const i of installed) process.off(i.signal, i.handler)
      process.kill(process.pid, signal)
    }
    installed.push({ signal, handler })
    process.on(signal, handler)
  }
  return () => {
    for (const i of installed) process.off(i.signal, i.handler)
  }
}

type Parsed = { text: string; failed?: string }

/**
 * Run `binary` with `argv` (never the prompt) under the watchdog and turn what it prints into a result. The exit status
 * decides failure: 127 is the watchdog's own, for a CLI that is not on the PATH; anything else is the CLI's. The parse decides
 * the text. A round that outlives its budget is killed and resolved at once, without waiting for the pipes to close: a
 * grandchild holding them open must not hold the tick past its deadline.
 */
function runCli(binary: string, argv: string[], request: Pick<ReadOnlyAgentRequest, "prompt" | "cwd" | "budgetMs" | "env">, parse: (stdout: string) => Parsed, reasonOf?: (stdout: string) => string | undefined): Promise<ReadOnlyAgentResult> {
  const command = [binary, ...argv].join(" ")
  return new Promise((resolve) => {
    const failed = (cause: string): ReadOnlyAgentResult => ({ done: "failed", text: "", model: null, cause })
    // Read as the round starts: the tick's deadline, less the time anything before it took.
    const ms = Math.floor(request.budgetMs)
    if (!(ms > 0)) return resolve({ done: "timeout", text: "", model: null, cause: `no time was left for the round (budget ${ms} ms)` })
    let child: ChildProcess
    try {
      child = spawn(SH, ["-c", WATCHDOG, SH, binary, ...argv], { cwd: request.cwd, env: { ...request.env, [VERIFIER_CHILD_ENV]: "1" }, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" })
    } catch (error) {
      return resolve(failed(`${command} could not be started (${why(error)})`))
    }
    live.add(child)
    let stdout = ""
    let stderr = ""
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (result: ReadOnlyAgentResult) => {
      if (settled) return
      settled = true
      live.delete(child)
      clearTimeout(timer)
      resolve(result)
    }
    timer = setTimeout(() => {
      killRound(child)
      finish({ done: "timeout", text: "", model: null, cause: `${command} was killed after ${ms} ms, the whole time the round had` })
    }, ms)
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      if (stdout.length < OUTPUT_CAP) stdout += chunk
    })
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < OUTPUT_CAP) stderr += chunk
    })
    // A child that exits before it reads the prompt breaks this pipe; its exit reports that, so the pipe error is dropped.
    child.stdin!.on("error", () => {})
    child.stdin!.end(request.prompt)
    child.on("error", (error) => {
      live.delete(child)
      finish(failed(`${command} could not be run (${why(error)})`))
    })
    child.on("close", (code, signal) => {
      // T441: the reason the CLI gives in its own words comes first; a CLI's whole output is never quoted, for it can hold what files say.
      const reason = reasonOf?.(stdout)?.replace(/\s+/g, " ").trim().slice(0, 400)
      const said = reason ? `; it said: ${reason}` : stderr.trim() ? `; stderr: ${stderr.trim().split("\n").slice(-3).join(" | ").slice(0, 400)}` : ""
      if (code === 127) return finish(failed(`${command} is not on the PATH`))
      if (code !== 0) return finish(failed(`${command} ${code === null ? `was ended by signal ${signal}` : `exited with code ${code}`}${said}`))
      const parsed = parse(stdout)
      finish(parsed.failed ? failed(`${command} ${parsed.failed}`) : { done: "completed", text: parsed.text, model: null })
    })
  })
}

/** Why claude failed: the text of its result object, or the one plain line it prints when it cannot start a turn ("Not logged in"). */
function claudeReason(stdout: string): string | undefined {
  try {
    const { result } = JSON.parse(stdout) as { result?: unknown }
    return typeof result === "string" ? result : undefined
  } catch {
    return stdout.trim().includes("\n") || stdout.length > 300 ? undefined : stdout
  }
}

/** Why codex failed: the message of its last `error` or `turn.failed` event. Every other event can hold file contents or a command's output. */
function codexReason(stdout: string): string | undefined {
  return stdout.split("\n").flatMap((line): string[] => {
    try {
      const event = JSON.parse(line) as { type?: string; message?: unknown; error?: { message?: unknown } } | null
      const message = event?.type === "error" ? event.message : event?.type === "turn.failed" ? event.error?.message : undefined
      return typeof message === "string" && message.trim() ? [message] : []
    } catch {
      return []
    }
  }).at(-1)
}

/** `claude -p --output-format json` prints one result object: `result` is the final text, unless `is_error` is true or the subtype is not `success`, when it is an error's text. */
function claudeResult(stdout: string): Parsed {
  let value: any
  try {
    value = JSON.parse(stdout)
  } catch {
    return { text: "", failed: "printed no JSON result object" }
  }
  if (!value || typeof value !== "object") return { text: "", failed: "printed no JSON result object" }
  if (value.is_error === true || (value.subtype !== undefined && value.subtype !== "success"))
    return { text: "", failed: `ended with an error (${String(value.subtype ?? "success")}): ${String(value.result ?? "").trim().slice(0, 400) || "no error text"}` }
  if (typeof value.result !== "string") return { text: "", failed: "printed a result with no text" }
  return { text: value.result }
}

/** `codex exec --json` prints JSONL events; the agent's answer is the text of the last `agent_message` item. */
function codexResult(stdout: string): Parsed {
  let text = ""
  for (const line of stdout.split("\n")) {
    let event: any
    try {
      event = JSON.parse(line)
    } catch {
      continue // not an event line
    }
    if (event?.item?.type === "agent_message" && typeof event.item.text === "string") text = event.item.text
  }
  return { text }
}

/** How each runner is named in the log and the ledger. */
export const CLAUDE_RUNNER = "claude -p"
export const CODEX_RUNNER = "codex exec"

/**
 * Claude Code's argv, prompt excluded. Read-only because the host restricts it: `--tools` leaves the built-in Read, Grep and
 * Glob; `--disallowedTools "mcp__*"` denies every MCP tool, which `--tools` does not govern; `--strict-mcp-config` loads no
 * configured MCP server, so none is started (the denial alone would leave the server processes running); `--permission-prompts
 * none` denies anything that would prompt, since nobody can answer; `--settings` turns hooks off (`--bare` would too, but it
 * refuses the owner's claude.ai sign-in); each extra read root is an `--add-dir`. `--output-format json` is the one result
 * object parsed above. Verified: every flag in `claude --help` (2.1.357); what the MCP flags and the settings key do in the
 * documentation. Not observed live.
 */
export function claudeVerifierArgv(readRoots: readonly string[]): string[] {
  return [
    "-p",
    "--output-format",
    "json",
    "--tools",
    "Read,Grep,Glob",
    "--disallowedTools",
    "mcp__*",
    "--strict-mcp-config",
    "--permission-prompts",
    "none",
    "--settings",
    '{"disableAllHooks":true}',
    ...readRoots.flatMap((dir) => ["--add-dir", dir]),
  ]
}

/** Claude Code's verifier: the default model, read, grep and glob only. */
export const claudeVerifierRun: ReadOnlyAgentRun = (request) => runCli("claude", claudeVerifierArgv(request.readRoots), request, claudeResult, claudeReason)

/** The most the listing of Codex's configured MCP servers may take; it comes out of the round's budget. */
const CODEX_LIST_MS = 5_000

/**
 * Codex's argv, prompt excluded, with `servers` the MCP servers Codex configured. Read-only because the host restricts it:
 * `--sandbox read-only` is the OS sandbox's read-only policy; `--ignore-rules` loads none of the user or project execpolicy
 * `.rules` files, a rule in which can let a command run outside the sandbox without asking; `-c mcp_servers.<name>.enabled=false`
 * for every configured server skips initializing it (`-c` is marked "Deprecated. Override a legacy configuration key" in the
 * help: there is no dedicated flag, and it is the documented way to turn a server off, since an override cannot delete a
 * table); `--disable apps` and `--disable plugins` turn off the other sources of tools Codex loads; `--disable hooks` turns
 * Codex's hooks off (round 2: the flag exists and works; OCGOAL_VERIFIER_CHILD stays as a second guard). The user's config
 * is still read, so their model and provider are kept. `--json` is the JSONL event stream parsed above;
 * `--skip-git-repo-check` lets the round run in a project root that is not a Git repository, and changes nothing in one
 * that is. T344: `-c approval_policy="never"` pins approvals off, because by source reading of codex 0.179.0 a user config
 * with `approvals_reviewer = "auto_review"` could otherwise route an approval request through automatic review and let an
 * escalation out of the sandbox; `-c` overrides a configuration key ("Override a legacy configuration key", the help).
 * Verified: every flag in `codex exec --help` (0.179.0); what the rules, the `enabled` key, the features and
 * `approval_policy` do in the documentation. Not observed live.
 */
export function codexVerifierArgv(servers: readonly string[] = []): string[] {
  return ["exec", "--sandbox", "read-only", "--ignore-rules", "--disable", "hooks", "-c", 'approval_policy="never"', "--json", "--skip-git-repo-check", "--disable", "apps", "--disable", "plugins", ...servers.flatMap((name) => ["-c", `mcp_servers.${name}.enabled=false`])]
}

/**
 * T210 (review of #164 round 2): the argv of the call that lists Codex's configured MCP servers. Apps and plugins are
 * disabled in this call too: `codex mcp list --json` otherwise also reports the servers plugins bundle (this machine has
 * three), and disabling one of those by name makes codex 0.179.0 reject its config ("invalid transport"). With them off
 * only the servers the user configured come back.
 */
export const CODEX_MCP_LIST_ARGV: readonly string[] = ["mcp", "list", "--json", "--disable", "apps", "--disable", "plugins"]

/**
 * The names of the MCP servers `codex mcp list --json` reported. One array of objects, each with a `name`, is accepted (also
 * under a `servers` key); anything else is refused, because a server left out of the list could write. So is a name that
 * cannot be written as one `-c mcp_servers.<name>.enabled=false` key.
 */
function codexServerNames(stdout: string): { names: string[] } | { refused: string } {
  const text = stdout.trim()
  let listed: unknown
  try {
    listed = JSON.parse(text)
  } catch {
    const from = text.search(/[[{]/)
    if (from < 0) return { refused: "printed no JSON" }
    try {
      listed = JSON.parse(text.slice(from))
    } catch {
      return { refused: "printed no JSON array of servers" }
    }
  }
  const rows = Array.isArray(listed) ? listed : listed && typeof listed === "object" && Array.isArray((listed as { servers?: unknown }).servers) ? ((listed as { servers: unknown[] }).servers) : undefined
  if (!rows) return { refused: "printed no JSON array of servers" }
  const names: string[] = []
  for (const row of rows) {
    const name = (row as { name?: unknown } | null)?.name
    if (typeof name !== "string" || !/^[A-Za-z0-9_-]+$/.test(name)) return { refused: `reported a server whose name cannot be disabled one by one (${JSON.stringify(name) ?? "none"})` }
    names.push(name)
  }
  return { names }
}

/**
 * Codex's verifier: the default model under the read-only sandbox, with no rule and no MCP server loaded. Codex's config is
 * still read, for the user's model and provider, so the servers it configures are listed first and each is disabled by name.
 * A list that cannot be read or understood refuses the round: nothing starts, and the cause says why.
 */
export const codexVerifierRun: ReadOnlyAgentRun = async (request) => {
  const started = Date.now()
  const listed = await runCli("codex", [...CODEX_MCP_LIST_ARGV], { ...request, prompt: "", budgetMs: Math.min(request.budgetMs, CODEX_LIST_MS) }, (stdout) => ({ text: stdout }))
  const listCmd = `codex ${CODEX_MCP_LIST_ARGV.join(" ")}`
  if (listed.done !== "completed")
    return { done: "failed", text: "", model: null, cause: `${listCmd} ${listed.done === "timeout" ? "did not answer in time" : "failed"} (${listed.cause}), so the round did not start: a configured MCP server could write` }
  const servers = codexServerNames(listed.text)
  if ("refused" in servers) return { done: "failed", text: "", model: null, cause: `${listCmd} ${servers.refused}, so the round did not start: a configured MCP server could write` }
  return runCli("codex", codexVerifierArgv(servers.names), { ...request, budgetMs: request.budgetMs - (Date.now() - started) }, codexResult, codexReason)
}
