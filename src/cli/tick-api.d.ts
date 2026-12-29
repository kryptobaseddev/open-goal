// T307: the declarations of @cleocode/goal/tick (dist/tick.js). Hand-kept;
// build:cli copies this file to dist/tick.d.ts. Its one import is the sibling
// @cleocode/goal/status declaration (dist/status.d.ts), so the CleoReader shape
// is declared once; nothing here may name a file of src/, which a consumer's
// tsc would then check. test/unit/tick-export.test.ts fails typecheck when a
// type here drifts from src/cli/tick.ts.
import type { CleoReader } from "./status.js"

export type { CleoReader, CleoTaskRecord, CleoEvidenceAtom, CleoSagaMember, CleoSagaCounts } from "./status.js"

export type TickOptions = {
  /** The project the tick runs for: the directory `ocg tick` would run in. */
  projectRoot: string
  /** The dispatcher's environment (CLEO_HOOK_PROVIDER, CLEO_GOAL_TICK_DEADLINE_MS, ...); default process.env. Read, never changed. */
  env?: Readonly<Record<string, string | undefined>>
  /** CLEO's typed reads. Accepted for one call shape and unused today: the tick reads nothing else from CLEO. A CLEO-routed sign-off (T278) is re-verified through the cleo CLI (`OCGOAL_CLEO_BIN`), not through this reader, because its two reads are argv-bound until the CLI lands them (src/engine/human-decision.ts). */
  cleo?: CleoReader
  /** Each line `ocg tick` writes to stderr, as it happens; default dropped. */
  log?: (line: string) => void
}

/**
 * The exact stdout `ocg tick` prints for this Stop JSON, project and
 * environment: one JSON line with its newline, or "" when no goal is live.
 * A tick that fails holds the session ({"final":false}), as the bin does.
 * Never writes to stdout or stderr, never reads stdin, never exits.
 */
export declare function tick(stdinJson: string, opts: TickOptions): Promise<string>