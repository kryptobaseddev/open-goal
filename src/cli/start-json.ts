// T266 — `ocg start --json`: the machine-readable answer CLEO's `cleo goal
// start` reads. Exactly one JSON object on stdout; warnings and the started
// line go to stderr. A refusal carries the stable code of its kind (from
// admitStart/commitStart, never from its text) and the host's own reason.
import type { StartRefusalCode } from "../engine/start"
import type { StartProvenance } from "../engine/state"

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
  E_TRIAGE: { exit: 1, meaning: "the kickoff triage found the same work already in flight" },
  E_CAPABILITY: { exit: 1, meaning: "the contract needs something this harness cannot provide" },
  E_SUPERSEDES: { exit: 1, meaning: "the supersedes pointer does not resolve, does not match, or its predecessor is live or changed" },
  E_WORKSPACE: { exit: 1, meaning: "the contract's workspace is not a git work-tree root inside the project, or the working directory the bin was run from no longer exists (T289)" },
  E_REHEARSAL: { exit: 1, meaning: "a command check cannot run at all" },
  E_INTERRUPTED: { exit: 1, meaning: "the host went away during admission, or the bin got SIGINT, SIGTERM or SIGHUP; no run was created" },
  E_WRITE_REFUSED: { exit: 1, meaning: "the run record on disk is a newer generation; nothing was started" },
  E_STATE_CORRUPT: { exit: 1, meaning: "the goal's run.json is there but is not a readable run; it was not started over (T275)" },
  E_INTERNAL: { exit: 1, meaning: "the bin failed unexpectedly (an unresolvable goal-store config, an uncaught error); the reason says how" },
}

export type StartJsonSuccess = { ok: true; runId: string; slug: string; harness: string; lock: string; provenance?: StartProvenance }
export type StartJsonRefusal = { ok: false; code: StartJsonCode; reason: string }

/** The success line: exactly these keys, in this order; `provenance` last, and only when the start was given one. */
export const startSuccess = (slug: string, runId: string, harness: string, lock: string, provenance?: StartProvenance): StartJsonSuccess => ({ ok: true, runId, slug, harness, lock, ...(provenance ? { provenance } : {}) })

/** T277: the start's provenance flags, and the key each records (T281: --agent too). */
export const PROVENANCE_FLAGS = { "--actor": "actor", "--on-behalf-of": "onBehalfOf", "--delegation": "delegation", "--source": "source", "--agent": "agent" } as const satisfies Record<string, keyof StartProvenance>

/** T281: the start's value flags. */
export const START_VALUE_FLAGS: readonly string[] = ["--session", ...Object.keys(PROVENANCE_FLAGS)]

/** T281: split each `--flag=value` of a start value flag into `--flag value`, so neither form is ever ignored. */
export const splitValueFlags = (args: readonly string[]): string[] =>
  args.flatMap((arg) => {
    const eq = arg.indexOf("=")
    return eq > 0 && START_VALUE_FLAGS.includes(arg.slice(0, eq)) ? [arg.slice(0, eq), arg.slice(eq + 1)] : [arg]
  })

/** The longest provenance value accepted. */
export const PROVENANCE_MAX = 200

/**
 * T277: read the provenance flags from the start's arguments (split by
 * splitValueFlags), in any order. Each value is kept verbatim; one that is
 * missing, repeated, blank, longer than PROVENANCE_MAX or not a single line
 * (any control character) is refused. T281: an empty value ("" from an unset
 * variable) is absent, and an absent actor or agent falls back to
 * CLEO_SESSION_ID or CLEO_AGENT_ID, when that is a valid value.
 * @returns The provenance (absent when nothing was given), or why it is refused.
 */
export function parseProvenance(args: readonly string[], env: Readonly<Record<string, string | undefined>> = {}): { ok: true; provenance?: StartProvenance } | { ok: false; reason: string } {
  const provenance: StartProvenance = {}
  const seen = new Set<string>()
  const valid = (value: string) => !!value.trim() && value.length <= PROVENANCE_MAX && ![...value].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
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
