// T405: shared harness-session resolution for worker writes (ocg claim/progress/archive/rebind and the MCP server).
// A worker tool acts only on the live goal bound to the harness session this process runs in; a goal owned by
// another session is refused, never claimed by slug.
import { AGENT_SESSION_ENV, ANTIGRAVITY_CONVERSATION_ENV, PI_AGENT_ENV, T3CODE_THREAD_ENV, tickAdapter } from "../engine/harness"
import { isTerminal, newestRun, type RunState } from "../engine/state"
import { liveRun } from "../engine/tick"
import type { Store } from "../engine/store"

type Env = Record<string, string | undefined>

/** T212/T345/T372/T373: the harness session the calling shell runs in, read for the declared harness only (shared by claim, progress, archive, rebind and mcp). */
export function harnessSessionFromEnv(declaredHarness: string, env: Env = process.env): { session?: string; ambiguous?: string } {
  const first = (...keys: string[]) => keys.map((key) => env[key]?.trim()).find(Boolean)
  if (declaredHarness === "claude") return { session: first("CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID") }
  if (declaredHarness === "codex") return { session: first("CODEX_THREAD_ID") }
  // T372: Kimi Code injects KIMI_CODE_SESSION_ID into Bash tool child processes (kimi-code 2.10.1); read it for Kimi
  // only, never borrow another harness's session id, and still treat it as absent when unset.
  if (declaredHarness === "kimi") return { session: first("KIMI_CODE_SESSION_ID") }
  // T399: Pi exports PI_SESSION_ID to its bash tool; T3 Code sets T3CODE_THREAD_ID for the agents it runs. tickAdapter
  // names either only when no other agent's session variable is set.
  if (declaredHarness === "pi") return { session: first("PI_SESSION_ID") }
  if (declaredHarness === "t3code") return { session: first(T3CODE_THREAD_ENV) }
  if (declaredHarness === "antigravity") return { session: first(ANTIGRAVITY_CONVERSATION_ENV) }
  // Claude Code started from a Pi shell and Pi started from a Claude Code shell carry the same variables: refuse.
  if (declaredHarness === "unknown" && env[PI_AGENT_ENV]?.trim() === "true") {
    const others = AGENT_SESSION_ENV.filter((key) => env[key]?.trim())
    if (others.length) return { ambiguous: [env.PI_SESSION_ID?.trim() ? "PI_SESSION_ID" : PI_AGENT_ENV, ...others].join(", ") }
  }
  const named = ["CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "CODEX_THREAD_ID", "KIMI_CODE_SESSION_ID"]
    .map((key) => ({ key, value: env[key]?.trim() ?? "" }))
    .filter((x) => x.value)
  // T373: a Kimi shell that inherited a Claude or Codex session variable is never resolved by blind precedence.
  if (named.some((x) => x.key === "KIMI_CODE_SESSION_ID") && named.length > 1) return { ambiguous: named.map((x) => x.key).join(", ") }
  if (new Set(named.map((x) => x.value)).size > 1) return { ambiguous: named.map((x) => x.key).join(", ") }
  return { session: named[0]?.value }
}

export type WorkerResolution = { ok: true; run: RunState; session?: string } | { ok: false; reason: string }

/** T405: resolve the live goal for this harness session the way `ocg claim`/`ocg progress` do, and (for MCP writes)
 *  never fall back to a goal bound to a DIFFERENT session. An unbound single goal still resolves when no session
 *  env is set (legacy unbound runs), matching the CLI fallback; a bound goal never does. */
export function resolveWorkerRun(store: Store, env: Env, opts: { harness?: string; slug?: string } = {}): WorkerResolution {
  const log: string[] = []
  const declaredHarness = opts.harness ?? tickAdapter(env).identity().name
  const envPick = harnessSessionFromEnv(declaredHarness, env)
  if (envPick.ambiguous)
    return { ok: false, reason: `ambiguous harness session: ${envPick.ambiguous} are all set and CLEO_HOOK_PROVIDER names no harness; set CLEO_HOOK_PROVIDER to the harness running this worker` }
  const session = envPick.session
  let live: RunState | undefined
  if (session) {
    const picked = liveRun(store, log, session)
    if (picked.live) live = picked.live
    else if (picked.unreadable) return { ok: false, reason: `${log.join("; ") || "could not read the run store"}; cannot tell which goal this worker is for` }
    else if (picked.ambiguous?.length) return { ok: false, reason: `several live goals are unbound to a session (${picked.ambiguous.join(", ")}); cannot tell which one this worker is for` }
    else if (picked.elsewhere?.length) return { ok: false, reason: `no live goal in this session; live goal(s) bound to another session: ${picked.elsewhere.join(", ")}. To go on with one of them here: cleo-goal takeover <slug>` }
  }
  if (!live) {
    let states: RunState[]
    try {
      states = store.slugs().flatMap((slug) => {
        try {
          const state = store.readRun(slug)
          return state && !isTerminal(state.status) ? [state] : []
        } catch {
          return []
        }
      })
    } catch {
      return { ok: false, reason: "could not read the run store; cannot tell which goal this worker is for" }
    }
    if (states.length > 1) return { ok: false, reason: `several live goals here (${states.map((state) => state.slug).sort().join(", ")}); this harness session names none of them` }
    const only = states[0]
    // A goal bound to another session is never writable by a shell that names no session (or a foreign one).
    if (only?.bound && only.bound.sessionID !== session)
      return { ok: false, reason: `no live goal in this session; the only live goal ${only.slug} is bound to another session (${only.bound.sessionID}); set this harness's session variable or run in that goal's session` }
    live = newestRun(states)
  }
  if (!live) return { ok: false, reason: "no live goal here" }
  if (live.harness?.name === "opencode") return { ok: false, reason: `goal "${live.slug}" is driven by OpenCode; use the goal tools in its session` }
  // T405 review: an UNBOUND legacy run still carries the sessionID it was started for; never let another session (or
  // a shell naming no session) write it through the single-unbound fallback.
  const ownerSession = live.bound?.sessionID ?? live.sessionID
  if (ownerSession && ownerSession !== session)
    return { ok: false, reason: `goal "${live.slug}" belongs to another harness session (${ownerSession}); a worker acts only on its own goal` }
  if (opts.slug && live.slug !== opts.slug)
    return { ok: false, reason: `goal "${opts.slug}" is not the live goal of this harness session (that is "${live.slug}"); a worker can act only on its own goal` }
  return { ok: true, run: live, ...(session ? { session } : {}) }
}
