// T397 privacy: committed proof artifacts live in a public repository. They may
// record only the small allow-list of harness/host marker env NAMES the proofs
// assert (never arbitrary environment key names, and never values), and every
// absolute home path is reduced to `~` before hashing and archiving.
import { homedir } from "node:os"

/** The only environment key names a committed hook observation may contain. */
export const PROOF_ENV_ALLOWLIST = [
  "ANTIGRAVITY_CONVERSATION_ID",
  "CLEO_HOOK_PROVIDER",
  "CLEO_DIR",
  "CLEO_HOME",
  "CLEO_AGENT_ROLE",
  "CLEO_ASK_ENFORCE",
  "CLEO_HEAVY_COMMAND_HOOK",
  "CLAUDE_CODE_SESSION_ID",
  "CODEX_THREAD_ID",
  "KIMI_CODE_SESSION_ID",
] as const

export const REDACTED = "<redacted>"

/** Rewrite the current home directory to `~` in text destined for a committed artifact. */
export function sanitizeText(text: string, home: string = homedir()): string {
  if (!home) return text
  return text.split(`${home}/`).join("~/").split(home).join("~")
}

/** Rewrite home paths in every string of a JSON-like value. */
export function sanitizeValue<T>(value: T, home: string = homedir()): T {
  if (typeof value === "string") return sanitizeText(value, home) as unknown as T
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, home)) as unknown as T
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = sanitizeValue(item, home)
    return out as T
  }
  return value
}

/** Absolute paths under a user's macOS/Linux home directory, as they appear in leaked artifacts. */
const HOME_PATH = /\/Users\/[A-Za-z0-9][A-Za-z0-9._-]*/

/** Privacy findings for one committed text artifact. */
export function privacyLeaks(text: string, home: string = homedir()): string[] {
  const leaks: string[] = []
  if (home && text.includes(home)) leaks.push("contains the user's home directory path")
  const match = HOME_PATH.exec(text)
  if (match) leaks.push(`contains an absolute home path (${match[0]})`)
  return leaks
}
