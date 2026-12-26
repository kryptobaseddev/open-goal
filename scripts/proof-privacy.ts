// T397 privacy: committed proof artifacts live in a public repository. They may
// record only the small allow-list of harness/host marker env NAMES the proofs
// assert (never arbitrary environment key names, and never values), every
// absolute home path is reduced to `~`, and per-user temp roots become
// `<TMPDIR>` before hashing and archiving.
import { realpathSync } from "node:fs"
import { homedir, tmpdir } from "node:os"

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
export const TMPDIR_PLACEHOLDER = "<TMPDIR>"

const currentTmpRoots = (): string[] => {
  const roots = new Set<string>()
  try {
    roots.add(tmpdir().replace(/\/+$/, ""))
  } catch {}
  try {
    roots.add(realpathSync(tmpdir()).replace(/\/+$/, ""))
  } catch {}
  return [...roots].filter(Boolean).sort((a, b) => b.length - a.length)
}

/** Rewrite the current home directory to `~` and per-user temp roots to `<TMPDIR>` in committed text. */
export function sanitizeText(text: string, home: string = homedir()): string {
  let out = text
  if (home) out = out.split(`${home}/`).join("~/").split(home).join("~")
  for (const root of currentTmpRoots()) out = out.split(`${root}/`).join(`${TMPDIR_PLACEHOLDER}/`).split(root).join(TMPDIR_PLACEHOLDER)
  return out
}

/** Rewrite home/temp paths in every string of a JSON-like value. */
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
/** Per-user temp directories, both resolved and raw macOS forms and Linux /tmp-like fallbacks. */
const TMP_PATH = /\/private\/var\/folders\/|\/var\/folders\//
/** Sensitive environment key names that must never be committed in proof artifacts or bundles. */
const SENSITIVE_ENV =
  /\b(?:CF_API_TOKEN|HONCHO_API_KEY|AXIOM_HELPDESK_MCP_KEY[A-Z0-9_]*|AXIOM_LAB_STUDIO_QA_KEY|ORCA_AGENT_HOOK_TOKEN|CLAUDE_CODE_MESSAGING_TOKEN|ASPHALT_API_KEY|ROBLOX(?:_GROUP|_PERSONAL)?_API_KEY|CONTEXT7_API_KEY|[A-Z][A-Z0-9_]*(?:API_KEY|TOKEN|SECRET)(?:_[A-Z0-9_]+)?)\b/

/** Privacy findings for one committed text artifact. */
export function privacyLeaks(text: string, home: string = homedir()): string[] {
  const leaks: string[] = []
  if (home && text.includes(home)) leaks.push("contains the user's home directory path")
  const homeMatch = HOME_PATH.exec(text)
  if (homeMatch) leaks.push(`contains an absolute home path (${homeMatch[0]})`)
  const tmpMatch = TMP_PATH.exec(text)
  if (tmpMatch) leaks.push(`contains a per-user temp path (${tmpMatch[0]})`)
  const envMatch = SENSITIVE_ENV.exec(text)
  if (envMatch) leaks.push(`contains a sensitive env key name (${envMatch[0]})`)
  return leaks
}
