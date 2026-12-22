// T266 — `ocg start --json`: the machine-readable answer CLEO's `cleo goal
// start` reads. Exactly one JSON object on stdout; warnings and the started
// line go to stderr. A refusal carries the stable code of its kind (from
// admitStart/commitStart, never from its text) and the host's own reason.
import type { StartRefusalCode } from "../engine/start"

/** What the bin itself refuses before admission runs, beside admission's own codes. */
export type StartBinCode = "E_USAGE" | "E_INTERNAL"

export type StartJsonCode = StartRefusalCode | StartBinCode

/**
 * Every code `ocg start --json` can print, with its exit status and meaning.
 * The README and docs/research/harness-adapter.md carry the same table; a
 * test pins that every refusal kind maps to exactly one row.
 */
export const START_JSON_CODES: Readonly<Record<StartJsonCode, { exit: number; meaning: string }>> = {
  E_USAGE: { exit: 2, meaning: "the slug or --session is missing" },
  E_SLUG: { exit: 1, meaning: "the slug is not a goal id (lower-case letters, digits and dashes)" },
  E_SESSION_BUSY: { exit: 1, meaning: "the session already owns a live goal" },
  E_GOAL_LIVE: { exit: 1, meaning: "the goal already has a live run in another session" },
  E_CONTRACT: { exit: 1, meaning: "no goal.yaml for the slug, or it is invalid" },
  E_LOCK: { exit: 1, meaning: "the contract changed after the launch review, or during the rehearsal" },
  E_TRIAGE: { exit: 1, meaning: "the kickoff triage found the same work already in flight" },
  E_CAPABILITY: { exit: 1, meaning: "the contract needs something this harness cannot provide" },
  E_SUPERSEDES: { exit: 1, meaning: "the supersedes pointer does not resolve, does not match, or its predecessor is live or changed" },
  E_WORKSPACE: { exit: 1, meaning: "the contract's workspace is not a git work-tree root inside the project" },
  E_REHEARSAL: { exit: 1, meaning: "a command check cannot run at all" },
  E_INTERRUPTED: { exit: 1, meaning: "the host went away during admission, or the bin got SIGINT, SIGTERM or SIGHUP; no run was created" },
  E_WRITE_REFUSED: { exit: 1, meaning: "the run record on disk is a newer generation; nothing was started" },
  E_INTERNAL: { exit: 1, meaning: "the bin failed unexpectedly (an unresolvable goal-store config, an uncaught error); the reason says how" },
}

export type StartJsonSuccess = { ok: true; runId: string; slug: string; harness: string; lock: string }
export type StartJsonRefusal = { ok: false; code: StartJsonCode; reason: string }

/** The success line: exactly these keys, in this order. */
export const startSuccess = (slug: string, runId: string, harness: string, lock: string): StartJsonSuccess => ({ ok: true, runId, slug, harness, lock })

/** A refusal and the exit status it carries. */
export function startRefusal(code: StartJsonCode, reason: string): { body: StartJsonRefusal; exit: number } {
  return { body: { ok: false, code, reason }, exit: START_JSON_CODES[code].exit }
}
