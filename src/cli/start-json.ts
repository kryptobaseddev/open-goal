// `ocg start --json`: exactly one JSON object on stdout (warnings to stderr); a refusal carries its kind's stable code and the host's reason.
import { SLUG_SHAPE, type StartRefusalCode } from "../engine/start"
import type { ParentRun, StartProvenance } from "../engine/state"
import type { TriageTarget } from "../engine/kickoff-triage"

/** What the bin itself refuses before admission runs, beside admission's own codes. */
export type StartBinCode = "E_USAGE" | "E_STATE_CORRUPT" | "E_INTERNAL"

export type StartJsonCode = StartRefusalCode | StartBinCode

/**
 * Every code `ocg start --json` can print, with its exit status and meaning.
 * The README and docs/research/harness-adapter.md carry the same table; a
 * test pins that every refusal kind maps to exactly one row.
 */
export const START_JSON_CODES: Readonly<Record<StartJsonCode, { exit: number; meaning: string }>> = {
  E_USAGE: { exit: 2, meaning: "the slug or --session is missing, or a provenance flag is missing its value, repeated, or not a short single-line string" },
  E_SLUG: { exit: 1, meaning: "the slug is not a goal id (lower-case letters, digits and dashes)" },
  E_SESSION_BUSY: { exit: 1, meaning: "the session already owns a live goal" },
  E_GOAL_LIVE: { exit: 1, meaning: "the goal already has a live run in another session" },
  E_CONTRACT: { exit: 1, meaning: "no goal.yaml for the slug, or it is invalid" },
  E_LOCK: { exit: 1, meaning: "the contract changed after the launch review, or during the rehearsal" },
  E_TRIAGE: { exit: 1, meaning: "a live goal has the same words; --alongside <slug> starts this one beside it (T439)" },
  E_CAPABILITY: { exit: 1, meaning: "the contract needs something this harness cannot provide" },
  E_SUPERSEDES: { exit: 1, meaning: "the supersedes pointer does not resolve, does not match, or its predecessor is live or changed" },
  E_WORKSPACE: { exit: 1, meaning: "the contract's workspace is not a git work-tree root inside the project, or the working directory the bin was run from no longer exists (T289)" },
  E_REHEARSAL: { exit: 1, meaning: "a command check cannot run at all" },
  E_INTERRUPTED: { exit: 1, meaning: "the host went away during admission, or the bin got SIGINT, SIGTERM or SIGHUP; no run was created" },
  E_WRITE_REFUSED: { exit: 1, meaning: "the run record on disk is a newer generation; nothing was started" },
  E_PARENT_RUN: { exit: 1, meaning: "--parent-run, checked again after the rehearsal, is no longer a running goal the parent session drives; nothing was started (T398)" },
  E_STATE_CORRUPT: { exit: 1, meaning: "the goal's run.json is there but is not a readable run; it was not started over (T275)" },
  E_INTERNAL: { exit: 1, meaning: "the bin failed unexpectedly (an unresolvable goal-store config, an uncaught error); the reason says how" },
}

export type StartJsonSuccess = { ok: true; runId: string; slug: string; harness: string; lock: string; provenance?: StartProvenance; parentRun?: ParentRun; unread?: string[]; unguarded?: string[]; similar?: TriageTarget[] }
export type StartJsonRefusal = { ok: false; code: StartJsonCode; reason: string }

/** The success line: exactly these keys, in this order; `provenance` only when the start was given one, then T398's `parentRun` only when the run has a parent session, then T431's `unread` only when goal.yaml says something that is not read, then T434's `unguarded` only when a protect entry matches no file, then T439's `similar` only when an unfinished goal is alike. */
export const startSuccess = (slug: string, runId: string, harness: string, lock: string, provenance?: StartProvenance, parentRun?: ParentRun, unread?: string[], unguardedEntries: string[] = [], similar: TriageTarget[] = []): StartJsonSuccess => ({ ok: true, runId, slug, harness, lock, ...(provenance ? { provenance } : {}), ...(parentRun ? { parentRun } : {}), ...(unread ? { unread } : {}), ...(unguardedEntries.length ? { unguarded: unguardedEntries } : {}), ...(similar.length ? { similar } : {}) })

/** T277: the start's provenance flags, and the key each records (T281: --agent too). */
export const PROVENANCE_FLAGS = { "--actor": "actor", "--on-behalf-of": "onBehalfOf", "--delegation": "delegation", "--source": "source", "--agent": "agent" } as const satisfies Record<string, keyof StartProvenance>

/** T263: `ocg start --parent <session id>` records the launching lead as parentSessionID. */
export const PARENT_FLAG = "--parent"

/** T398: `ocg start --parent-run <runId>` names the lead run outright; absent, the parent session's running goal is resolved. */
export const PARENT_RUN_FLAG = "--parent-run"

/** T439: `ocg start --alongside <slug>`, repeatable: run beside a live goal that has the same words. */
export const ALONGSIDE_FLAG = "--alongside"

/** The goals named with `--alongside`, or why they are refused. */
export function parseAlongside(args: readonly string[]): { ok: true; alongside: string[] } | { ok: false; reason: string } {
  const values = args.flatMap((arg, i) => (arg === ALONGSIDE_FLAG ? [args[i + 1]] : []))
  const alongside = values.filter((value): value is string => value !== undefined && SLUG_SHAPE.test(value))
  return alongside.length === values.length ? { ok: true, alongside: [...new Set(alongside)] } : { ok: false, reason: `${ALONGSIDE_FLAG} needs the id of a goal` }
}

/** T281: the start's value flags. */
export const START_VALUE_FLAGS: readonly string[] = ["--session", PARENT_FLAG, PARENT_RUN_FLAG, ALONGSIDE_FLAG, ...Object.keys(PROVENANCE_FLAGS)]

/** T281: split each `--flag=value` of a start value flag into `--flag value`, so neither form is ever ignored. */
export const splitValueFlags = (args: readonly string[]): string[] =>
  args.flatMap((arg) => {
    const eq = arg.indexOf("=")
    return eq > 0 && START_VALUE_FLAGS.includes(arg.slice(0, eq)) ? [arg.slice(0, eq), arg.slice(eq + 1)] : [arg]
  })

/** The longest provenance value accepted. */
export const PROVENANCE_MAX = 200

const validValue = (value: string) => !!value.trim() && value.length <= PROVENANCE_MAX && ![...value].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)

/** T263 round 2: the harness host session variables a lead's shell carries (the session id the engine records leads by). */
export const HOST_SESSION_ENV = ["OPENCODE_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "CODEX_THREAD_ID"] as const

/** The distinct valid host session ids the shell environment names (T263 round 3: a nested shell can carry several). */
export function hostSessionIds(env: Readonly<Record<string, string | undefined>> = {}): string[] {
  const ids = new Set<string>()
  for (const key of HOST_SESSION_ENV) {
    const value = env[key]
    if (value !== undefined && validValue(value)) ids.add(value)
  }
  return [...ids]
}

/**
 * T263: the launching lead's session: `--parent <id>` (split by splitValueFlags), else CLEO_SESSION_ID when valid.
 * A repeated --parent or one without a valid value is refused; an invalid env value is ignored.
 * T263 round 2: the CLEO_SESSION_ID fallback is ignored when it names the caller itself (the session starting the goal).
 * T263 round 3: if ANY host session variable names the session starting the goal, there is no parent (a session is
 * never its own or an ancestor's parent when it launches itself). A lead named by its CLEO session id resolves to its
 * host session id only when the host variables name exactly one unambiguous session; with a nested shell's several
 * host ids (Codex from a Claude shell, or a Claude shell inheriting OPENCODE_SESSION_ID) the CLEO id is kept.
 * Accepted limit: a worker whose harness exports no host session variable still records its own CLEO id as parent.
 * @returns The parent session id (absent when none was named), or why it is refused.
 */
export function parseParentSession(args: readonly string[], env: Readonly<Record<string, string | undefined>> = {}, sessionID?: string): { ok: true; parentSessionID?: string } | { ok: false; reason: string } {
  let parent: string | undefined
  let seen = false
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== PARENT_FLAG) continue
    const value = args[++i]
    if (seen) return { ok: false, reason: `${PARENT_FLAG} is given more than once` }
    seen = true
    if (value === undefined || value.startsWith("--")) return { ok: false, reason: `${PARENT_FLAG} needs a value` }
    if (value === "") continue
    if (!validValue(value)) return { ok: false, reason: `${PARENT_FLAG} must be a single line of 1 to ${PROVENANCE_MAX} characters` }
    parent = value
  }
  const hosts = hostSessionIds(env)
  // T263 round 3 (a): a host session variable naming the started session itself drops the parent, explicit or fallback.
  if (sessionID !== undefined && hosts.includes(sessionID)) return { ok: true }
  const fromEnv = env.CLEO_SESSION_ID
  if (parent === undefined && fromEnv !== undefined && validValue(fromEnv) && fromEnv !== sessionID) parent = fromEnv
  // T263 round 3 (b): translate a CLEO session id only when the host variables name exactly one unambiguous session.
  if (parent !== undefined && fromEnv !== undefined && parent === fromEnv && hosts.length === 1 && hosts[0] !== parent) parent = hosts[0]
  return parent ? { ok: true, parentSessionID: parent } : { ok: true }
}

/** T398: `--parent-run <runId>` (split by splitValueFlags): given at most once, with a run id's shape (letters, digits, `_` and `-`). */
export function parseParentRun(args: readonly string[]): { ok: true; parentRunId?: string } | { ok: false; reason: string } {
  let parentRunId: string | undefined
  let seen = false
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== PARENT_RUN_FLAG) continue
    const value = args[++i]
    if (seen) return { ok: false, reason: `${PARENT_RUN_FLAG} is given more than once` }
    seen = true
    if (value === undefined || !/^[A-Za-z0-9_-]{1,80}$/.test(value)) return { ok: false, reason: `${PARENT_RUN_FLAG} needs a run id (letters, digits, _ and -)` }
    parentRunId = value
  }
  return parentRunId ? { ok: true, parentRunId } : { ok: true }
}

/**
 * Read the provenance flags (split by splitValueFlags) in any order, values verbatim; a missing, repeated, blank,
 * over-PROVENANCE_MAX or multi-line value is refused. An empty value is absent, and an absent actor or agent falls
 * back to CLEO_SESSION_ID or CLEO_AGENT_ID when that is valid.
 * @returns The provenance (absent when nothing was given), or why it is refused.
 */
export function parseProvenance(args: readonly string[], env: Readonly<Record<string, string | undefined>> = {}): { ok: true; provenance?: StartProvenance } | { ok: false; reason: string } {
  const provenance: StartProvenance = {}
  const seen = new Set<string>()
  const valid = validValue
  for (let i = 0; i < args.length; i++) {
    const name = args[i] as keyof typeof PROVENANCE_FLAGS
    if (!Object.hasOwn(PROVENANCE_FLAGS, name)) continue
    const value = args[++i]
    if (value === undefined || value.startsWith("--")) return { ok: false, reason: `${name} needs a value` }
    if (seen.has(name)) return { ok: false, reason: `${name} is given more than once` }
    seen.add(name)
    if (value === "") continue
    if (!valid(value)) return { ok: false, reason: `${name} must be a single line of 1 to ${PROVENANCE_MAX} characters` }
    provenance[PROVENANCE_FLAGS[name]] = value
  }
  for (const [key, variable] of [["actor", "CLEO_SESSION_ID"], ["agent", "CLEO_AGENT_ID"]] as const) {
    const value = env[variable]
    if (provenance[key] === undefined && value !== undefined && valid(value)) provenance[key] = value
  }
  return Object.keys(provenance).length ? { ok: true, provenance } : { ok: true }
}

/** A refusal and the exit status it carries. */
export function startRefusal(code: StartJsonCode, reason: string): { body: StartJsonRefusal; exit: number } {
  return { body: { ok: false, code, reason }, exit: START_JSON_CODES[code].exit }
}
