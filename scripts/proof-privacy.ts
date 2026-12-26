// T397 privacy: committed proof artifacts live in a public repository. They may
// record only the small allow-list of harness/host marker env NAMES the proofs
// assert (never arbitrary environment key names, and never values), every
// absolute home path is reduced to `~`, per-user temp roots become `<TMPDIR>`,
// and Orca claude-profile paths become `<ORCA_PROFILE>` before hashing/archiving.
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
export const HOME_PLACEHOLDER = "<HOME>"
export const ORCA_PROFILE_PLACEHOLDER = "<ORCA_PROFILE>"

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

/** Claude's dash-encoded project folder spells path separators, underscores and other non-alphanumerics as `-`. */
const dashEncode = (path: string) => path.replace(/[^A-Za-z0-9-]/g, "-")

/** Rewrite home/temp/Orca-profile paths (slash and dash-encoded forms) to stable placeholders. */
export function sanitizeText(text: string, home: string = homedir()): string {
  let out = text
  if (home) {
    out = out.split(`${home}/`).join("~/").split(home).join("~")
    const encodedHome = dashEncode(home)
    if (encodedHome.startsWith("-")) out = out.split(encodedHome).join(HOME_PLACEHOLDER)
  }
  for (const root of currentTmpRoots()) {
    out = out.split(`${root}/`).join(`${TMPDIR_PLACEHOLDER}/`).split(root).join(TMPDIR_PLACEHOLDER)
    out = out.split(dashEncode(root)).join(TMPDIR_PLACEHOLDER)
  }
  // Any remaining slash temp path (for example another user's resolved form) is reduced wholesale.
  out = out.replace(/\/private\/var\/folders\/[A-Za-z0-9._/-]+/g, TMPDIR_PLACEHOLDER)
  out = out.replace(/\/var\/folders\/[A-Za-z0-9._/-]+/g, TMPDIR_PLACEHOLDER)
  // Orca claude profile root + UUID, in slash form or Claude's dash-encoded form.
  out = out.replace(/(?:~\/)?Library\/Application Support\/orca\/claude-profiles\/[0-9a-fA-F-]{36}/g, ORCA_PROFILE_PLACEHOLDER)
  out = out.replace(/(?:[A-Za-z0-9_-]*-)?Library-Application-Support-orca-claude-profiles-[0-9a-fA-F-]{36}/g, ORCA_PROFILE_PLACEHOLDER)
  return out
}

/** Rewrite home/temp/profile paths in every string of a JSON-like value. */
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

/** Absolute paths under a user's macOS/Linux home directory, in slash or dash-encoded form. */
const HOME_PATH = /\/Users\/[A-Za-z0-9][A-Za-z0-9._-]*/
const HOME_ENCODED = /(?:^|[^A-Za-z0-9])-Users-[A-Za-z0-9][A-Za-z0-9._-]*/
/** Per-user temp directories in slash or Claude dash-encoded form. */
const TMP_PATH = /\/private\/var\/folders\/|\/var\/folders\//
const TMP_ENCODED = /(?:^|[^A-Za-z0-9])-(?:private-)?var-folders-[A-Za-z0-9][A-Za-z0-9._-]*/
/** Orca claude-profile path/profile UUID in slash or dash-encoded form. */
const ORCA_PROFILE = /orca[\/-]claude[\/-]profiles|claude[\/-]profiles[\/-][0-9a-fA-F-]{36}/i
/** General sensitive env-like key names; no owner-specific private env names are listed here. */
const SENSITIVE_ENV = /\b(?:[A-Z][A-Z0-9_]*_(?:API_KEY|TOKEN|SECRET|PASSWORD|KEY)|(?:API_KEY|TOKEN|SECRET|PASSWORD))\b/

/** Privacy findings for one committed text artifact. */
export function privacyLeaks(text: string, home: string = homedir()): string[] {
  const leaks: string[] = []
  if (home && text.includes(home)) leaks.push("contains the user's home directory path")
  if (HOME_PATH.test(text)) leaks.push("contains an absolute home path")
  if (HOME_ENCODED.test(text)) leaks.push("contains a dash-encoded home path")
  if (TMP_PATH.test(text)) leaks.push("contains a per-user temp path")
  if (TMP_ENCODED.test(text)) leaks.push("contains a dash-encoded per-user temp path")
  if (ORCA_PROFILE.test(text)) leaks.push("contains an Orca claude-profile path or profile UUID")
  const envMatch = SENSITIVE_ENV.exec(text)
  if (envMatch) leaks.push(`contains a sensitive env key name (${envMatch[0]})`)
  return leaks
}
