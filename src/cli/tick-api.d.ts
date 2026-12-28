// T307: the declarations of @cleocode/goal/tick (dist/tick.js). Hand-kept;
// build:cli copies this file to dist/tick.d.ts. CleoReader comes from the
// sibling @cleocode/goal/status declaration; TickOptions and tick alias the
// implementation types so they cannot drift. test/unit/tick-export.test.ts
// fails typecheck when another type here drifts from src/cli/tick.ts.
import type { CleoReader } from "./status.js"

export type { CleoReader, CleoTaskRecord, CleoEvidenceAtom, CleoSagaMember, CleoSagaCounts } from "./status.js"

export type TickOptions = import("../src/cli/tick.js").TickOptions

/**
 * The exact stdout `ocg tick` prints for this Stop JSON, project and
 * environment: one JSON line with its newline, or "" when no goal is live.
 * A tick that fails holds the session ({"final":false}), as the bin does.
 * Never writes to stdout or stderr, never reads stdin, never exits.
 */
export declare const tick: typeof import("../src/cli/tick.js").tick
