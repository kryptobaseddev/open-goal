// T399: the cleo-goal Pi extension. Pi has no shell hooks; its turn-end surface is an extension event
// (docs/extensions.md in @earendil-works/pi-coding-agent 1.12.0): `agent_before_settle` is "the final actionable
// boundary", where a handler may append session entries and return `continue: true` to keep the agent working.
//
// At that boundary this runs the goal tick that ships beside it (dist/cli.js tick), on the node running Pi, with a
// Stop-shaped payload: the Pi session id, its JSONL session file and the cwd. The tick learns it runs under Pi from
// PI_CODING_AGENT=true, which Pi's CLI and RPC entry points set and every child inherits (docs/environment-variables.md).
// A tick that answers {"decision":"block","reason":...} continues the agent with that reason as a visible message; any
// other answer, an empty one, a failure or an aborted run lets Pi settle. Loaded through this package's `pi` manifest.
import { spawn } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const TICK = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js")
/** CLEO's Stop dispatcher deadline is 120 s (cleo hook stop); the tick keeps its own deadline inside it. */
const TIMEOUT_MS = 120_000
/** Other harnesses' markers, inherited when Pi was started from their shell. This tick is Pi's, so it must not see them. */
const FOREIGN_ENV = ["CLEO_HOOK_PROVIDER", "ANTIGRAVITY_CONVERSATION_ID", "CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "CODEX_THREAD_ID", "KIMI_CODE_SESSION_ID", "OPENCODE_SESSION_ID"]

/** The tick's stdout for one Stop payload, or "" when it failed, timed out or was aborted. */
export function runTick(payload, cwd, signal, tick = TICK) {
  return new Promise((resolve) => {
    let out = ""
    const env = { ...process.env }
    for (const key of FOREIGN_ENV) delete env[key]
    let child
    try {
      child = spawn(process.execPath, [tick, "tick"], { cwd, env, stdio: ["pipe", "pipe", "ignore"], signal })
    } catch {
      return resolve("")
    }
    const timer = setTimeout(() => child.kill("SIGTERM"), TIMEOUT_MS)
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk) => (out += chunk))
    child.on("error", () => {})
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve(code === 0 ? out : "")
    })
    child.stdin.on("error", () => {})
    child.stdin.end(payload)
  })
}

/** The reason a tick answer asks Pi to continue with, or undefined when it asks nothing. */
export function continuationReason(stdout) {
  const text = String(stdout ?? "").trim()
  if (!text) return undefined
  try {
    const answer = JSON.parse(text)
    return answer?.decision === "block" && typeof answer.reason === "string" && answer.reason.trim() ? answer.reason : undefined
  } catch {
    return undefined
  }
}

export default function cleoGoal(pi, deps = {}) {
  const tick = deps.runTick ?? runTick
  pi.on("agent_before_settle", async (event, ctx) => {
    if (ctx.signal?.aborted) return
    const sessions = ctx.sessionManager
    const file = sessions.getSessionFile?.()
    const payload = JSON.stringify({
      hook_event_name: "Stop",
      session_id: sessions.getSessionId(),
      ...(file ? { transcript_path: file } : {}),
      cwd: ctx.cwd,
    })
    const reason = continuationReason(await tick(payload, ctx.cwd, ctx.signal))
    if (!reason) return
    return {
      entries: [...(event.entries ?? []), { type: "custom_message", customType: "cleo-goal", content: reason, display: true }],
      continue: true,
    }
  })
}
