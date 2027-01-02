// T458: a worker follows the commands the tick gives it word for word. `ocg claim`, `progress`, `block` and `unblock` with no
// session refuse a run that records one, so for a harness with no session variable of its own (Hermes, or one recorded as
// unknown or not at all) the commands given to its worker name the run's session. For every other harness the text stays as it is.
import type { RunState } from "./state"

/** Harnesses whose worker shell names its own session (harnessSessionFromEnv reads a variable for each). */
const NAMES_OWN_SESSION: ReadonlySet<string> = new Set(["claude", "codex", "kimi", "pi", "t3code", "antigravity", "opencode"])
const WORKER_COMMAND = /\b(ocg|cleo-goal) (claim|progress|block|unblock)\b(?! --session)/g

/** `text` with `--session <the run's session>` after every worker command, when the run's harness names no session of its own. */
export function withRunSession(text: string, run: Pick<RunState, "harness" | "bound" | "sessionID">): string {
  const session = run.bound?.sessionID ?? run.sessionID
  if (!session || NAMES_OWN_SESSION.has(run.harness?.name ?? "unknown")) return text
  const arg = /^[\w.:@-]+$/.test(session) ? session : `'${session.replace(/'/g, "'\\''")}'`
  return text.replace(WORKER_COMMAND, (command) => `${command} --session ${arg}`)
}
