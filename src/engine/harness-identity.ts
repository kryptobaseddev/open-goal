// The recorded view of a run's harness identity {name, version, capabilities[]}, from the one seam (harness.ts), so a run
// and an adapter never disagree. Optional and additive: schemaVersion stays 1 and older runs parse. Never guessed:
//   opencode       the in-process engine knows its harness, package version and drivable surfaces (OPENCODE_ADAPTER)
//   claude/codex   named by CLEO's Stop dispatcher in CLEO_HOOK_PROVIDER; version and capabilities stay null
//                  ("not known on this path"), never an empty array pretending to be a set
//   kimi           CLEO_HOOK_PROVIDER=kimi; withholds `continuation` (Stop re-trigger limit)
//   hermes         no dispatcher value names it: reached only by name (adapterFor)
//   antigravity    no dispatcher value names it either (review of #164): reached only by name, and it declares nothing
//   pi             T399: the cleo-goal Pi extension's tick carries Pi's own PI_CODING_AGENT=true process marker
//   t3code         T399: T3CODE_THREAD_ID, set by T3 Code for the agents it runs, when no agent's own marker names it
// Anything else is `unknown`. A transcript never renames the harness, and there is deliberately no second convention
// (no OCGOAL_HARNESS variable, no --harness flag). A run recorded for a harness no dispatcher value names is reported under
// that recorded name (capabilities.ts reportingAdapter). Matrix: docs/research/harness-adapter.md, test/unit/harness-matrix.test.ts.

import { HARNESS_NAMES, OPENCODE_ADAPTER, type HarnessIdentity, type HarnessName } from "./harness"

export { CLEO_HOOK_PROVIDER, harnessFromHookProvider } from "./harness"
export type { HarnessIdentity, HarnessName }

/**
 * What the OpenCode in-process engine can actually deliver, in the adapter's own
 * declaration order. Each name is a surface this code base really drives; see
 * `OPENCODE_CAPABILITIES` in `src/engine/harness.ts` for the annotated set.
 */
export const OPENCODE_CAPABILITIES: readonly string[] = OPENCODE_ADAPTER.identity().capabilities ?? []

/** A recorded identity is usable only if it has the documented shape. */
export function isHarnessIdentity(value: unknown): value is HarnessIdentity {
  if (!value || typeof value !== "object") return false
  const identity = value as Partial<HarnessIdentity>
  return (
    HARNESS_NAMES.includes(identity.name as HarnessName) &&
    (identity.version === null || typeof identity.version === "string") &&
    (identity.capabilities === null || (Array.isArray(identity.capabilities) && identity.capabilities.every((c) => typeof c === "string"))) &&
    // T211: optional and additive, like the rest; a recorded limit is a number.
    (identity.continuationLimit === undefined || typeof identity.continuationLimit === "number")
  )
}
