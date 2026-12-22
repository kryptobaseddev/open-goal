// v0.10.0 - the HarnessAdapter seam.
//
// One interface, two paths: the OpenCode in-process engine (`src/server/app.ts`)
// and the CLEO Stop-time tick (`src/engine/tick.ts`). Before this module the two
// paths were two code shapes with implicit differences; a harness was "whatever
// OpenCode does" plus an env var for everything else. The seam makes the
// difference explicit and declarative:
//
//   identity      who the harness is, in the shape the run records
//   capabilities  what this harness can actually deliver, declared (never sniffed)
//   admission     how a goal is admitted into a session
//   continuation  how the host keeps the agent working after a turn
//   events        how the host observes a turn ending
//   forms         the native owner form surface, or null
//   verification  whether the independent verifier child can run here
//
// A capability is a claim about behaviour, so the two must never disagree: the
// surfaces are what a capability means, and `test/unit/harness-adapter.test.ts`
// fails when a profile declares a capability it has no surface for. The matrix
// (what each named harness can do) lives in `HARNESS_NAMES` / `adapterFor` and is
// documented in docs/research/harness-adapter.md; `test/unit/harness-matrix.test.ts`
// pins the table so the note cannot drift from the code.
//
// The TUI stays OpenCode-specific by owner decision (assumptions A1/A4 of the
// adapter-seam contract): a harness with no TUI declares no TUI, it is never
// asked to invent one.

import type { TailKind } from "../contract/render"

/** The harnesses this seam names. `unknown` is a real answer, not a fallback. */
export type HarnessName = "opencode" | "claude" | "codex" | "hermes" | "kimi" | "unknown"

export const HARNESS_NAMES: readonly HarnessName[] = ["opencode", "claude", "codex", "hermes", "kimi", "unknown"]

/**
 * What a harness can deliver. Every key is a claim the adapter must be able to
 * back with a surface; `true` with no surface is the bug this model exists to
 * prevent.
 */
export type HarnessCapabilities = {
  /** Can admit a new goal into a session by itself. */
  readonly start: boolean
  /** Can keep the agent working after a turn ends. */
  readonly continuation: boolean
  /** Has a live stream of turn events (not just a Stop-time notification). */
  readonly events: boolean
  /** The agent can call OCG tools by name. */
  readonly tools: boolean
  /** The host can put a native form in front of the owner. */
  readonly forms: boolean
  /** The independent verifier can run as a child session. */
  readonly verifier: boolean
  /** There is an in-process UI surface (the TUI). */
  readonly tui: boolean
  /** Owner messages can reach the run mid-turn. */
  readonly steering: boolean
  /** A harness transcript is readable (a Stop payload may name one). */
  readonly transcript: boolean
  /** The harness reports its own version. */
  readonly version: boolean
  /**
   * T213: the owner can approve a criterion through a channel the worker cannot
   * write. OpenCode has it: the write guard keeps the store from the agent's
   * tools, and the engine honours only the approvals it watched the owner give
   * (T214). A tick harness has none yet; T246 turns it on here, and the start
   * reads this declaration and nothing else.
   */
  readonly humanApproval: boolean
}

/** The identity a run records. Optional and additive: old runs never had one. */
export type HarnessIdentity = {
  name: HarnessName
  version: string | null
  /** Null means "not known on this path" — never an empty array pretending to be a set. */
  capabilities: string[] | null
  /**
   * T211: the most times the harness re-triggers the agent from a Stop hook,
   * where its documentation states a number (Kimi: 1). Absent means none is
   * declared on this path, never that there is none.
   */
  continuationLimit?: number
}

/**
 * T214: whether a harness keeps the goal store out of the worker's reach with a
 * tool write guard. Only OpenCode installs one today (`execute.before` denies a
 * write under the store for every session). It is asked of the adapter that is
 * EXECUTING, never of a run's recorded producer: that record is in the file a
 * worker on an unguarded harness can write. When an adapter installs a guard,
 * declare it here.
 * @param identity - The executing adapter's identity.
 * @returns True when a record in the store was written by the engine, not the worker.
 */
export const hasWriteGuard = (identity: Pick<HarnessIdentity, "name">): boolean => identity.name === "opencode"

/** Everything an adapter may need to answer who it is. */
export type IdentityInput = {
  /** The serving package version, when the path knows it. */
  version?: string | null
  /** The environment the harness declared itself in. */
  env?: Record<string, string | undefined>
}

/** True capability names, in declaration order — what a run's `capabilities[]` lists. */
export function capabilityList(capabilities: HarnessCapabilities): string[] {
  return (Object.keys(capabilities) as Array<keyof HarnessCapabilities>).filter((key) => capabilities[key])
}

// ── the surfaces a capability means

export type AdmissionSurface =
  | { kind: "in-process"; tool: string }
  | { kind: "owner-only"; reason: string }

export type ContinuationSurface =
  | { kind: "session-prompt"; tail: TailKind; reason: string }
  | { kind: "stop-block"; tail: TailKind; reason: string; payload: string }
  /** T211: the harness cannot keep the agent working turn after turn; `reason` says why. */
  | { kind: "none"; reason: string }

export type EventSurface =
  | { kind: "session-events"; turnSignal: string }
  | { kind: "stop-only"; detail: string }

export type FormSurface = { kind: "native-ask"; tool: string }

export type VerificationSurface =
  | { kind: "verifier-child" }
  | { kind: "host-only"; reason: string }

/** The one seam both paths implement. */
export interface HarnessAdapter {
  readonly name: HarnessName
  readonly capabilities: HarnessCapabilities
  identity(input?: IdentityInput): HarnessIdentity
  admission(): AdmissionSurface
  continuation(tail: TailKind, reason: string): ContinuationSurface
  events(): EventSurface
  readonly forms: FormSurface | null
  readonly verification: VerificationSurface
}

// ── the CLEO dispatcher signal

/** The names a Stop dispatcher can declare: everything except the in-process harness. */
export type DispatchedHarness = Exclude<HarnessName, "opencode">

/** CLEO's dispatcher sets this when it spawns the tick (CLEO T13884). */
export const CLEO_HOOK_PROVIDER = "CLEO_HOOK_PROVIDER"

/**
 * Map the dispatcher's provider id onto a harness name. Only the values CLEO
 * actually sets are mapped (`STOP_DISPATCH_PROVIDERS`: claude-code, codex and,
 * since CLEO T15415, kimi); everything else is `unknown` on purpose. This is the
 * single convention — no `OCGOAL_HARNESS`, no `--harness` flag — and a transcript
 * is never consulted (a Stop payload cannot rename the harness).
 */
export function harnessFromHookProvider(value: string | undefined): DispatchedHarness {
  switch ((value ?? "").trim()) {
    case "claude-code":
      return "claude"
    case "codex":
      return "codex"
    case "kimi":
      return "kimi"
    default:
      return "unknown"
  }
}

// ── the OpenCode in-process adapter

/**
 * OpenCode is the only path with the whole surface: the agent calls OCG tools,
 * the host sees session events, puts native forms in the composer, spawns the
 * verifier child, paints the TUI, and takes owner messages mid-turn. It does not
 * read a transcript — it sees events instead.
 */
export const OPENCODE_CAPABILITIES: HarnessCapabilities = {
  start: true,
  continuation: true,
  events: true,
  tools: true,
  forms: true,
  verifier: true,
  tui: true,
  steering: true,
  transcript: false,
  version: true,
  humanApproval: true,
}

export const OPENCODE_ADAPTER: HarnessAdapter = {
  name: "opencode",
  capabilities: OPENCODE_CAPABILITIES,
  identity: (input) => ({ name: "opencode", version: input?.version ?? null, capabilities: capabilityList(OPENCODE_CAPABILITIES) }),
  admission: () => ({ kind: "in-process", tool: "goal_start" }),
  continuation: (tail, reason) => ({ kind: "session-prompt", tail, reason }),
  events: () => ({ kind: "session-events", turnSignal: "session.execution.succeeded|failed|interrupted" }),
  forms: { kind: "native-ask", tool: "ask" },
  verification: { kind: "verifier-child" },
}

// ── the CLEO tick adapter

/**
 * The tick is a Stop-time observer in a session it does not own. On four of
 * the five harnesses below it can continue the agent (CLEO's
 * `{"decision":"block","reason":…}`) and mine a transcript the Stop payload
 * names. It cannot start a goal, call tools, show a form, spawn the verifier
 * child, paint a TUI or take a mid-turn owner message — so it declares none of
 * those, and a goal that needs one of them is not a tick goal. Kimi is the
 * exception on continuation: see `KIMI_TICK_CAPABILITIES`.
 */
export const TICK_CAPABILITIES: HarnessCapabilities = {
  start: false,
  continuation: true,
  events: false,
  tools: false,
  forms: false,
  verifier: false,
  tui: false,
  steering: false,
  transcript: true,
  version: false,
  humanApproval: false,
}

/**
 * T211 — Kimi Code cannot continue a goal, and says so.
 *
 * Kimi Code's documentation: "Stop hooks can only re-trigger once to prevent
 * infinite loops" (Kimi Code CLI, Hooks (Beta), "Stop Hook Anti-Loop":
 * https://moonshotai.github.io/kimi-cli/en/customization/hooks.html, read
 * 2026-12-21). One re-trigger is not a loop, so `continuation` — keeping the
 * agent working turn after turn — is a capability Kimi does not have. The
 * profile withholds it, the limit is declared beside it for a caller to read,
 * and `tick()` refuses a goal that needs continuing instead of emitting a Stop
 * block that Kimi would honour only once.
 */
export const KIMI_STOP_RETRIGGER_LIMIT = 1

export const KIMI_TICK_CAPABILITIES: HarnessCapabilities = { ...TICK_CAPABILITIES, continuation: false }

/** Why the Kimi adapter has no continuation surface, in the documentation's terms. */
export const KIMI_NO_CONTINUATION = "Kimi Code's Stop hook can only re-trigger once, so it cannot keep an agent working turn after turn"

function tickAdapterFor(name: DispatchedHarness): HarnessAdapter {
  const tick: HarnessAdapter = {
    name,
    capabilities: TICK_CAPABILITIES,
    // CLEO does not tell the dispatcher the harness version or its capabilities
    // (harness-identity A1), so the recorded identity is name-only and says so.
    identity: () => ({ name, version: null, capabilities: null }),
    admission: () => ({ kind: "owner-only", reason: "CLEO starts the goal; the Stop dispatcher only continues and verifies it" }),
    continuation: (tail, reason) => ({ kind: "stop-block", tail, reason, payload: JSON.stringify({ decision: "block", reason }) }),
    events: () => ({ kind: "stop-only", detail: "the dispatcher sees the turn only when it ends; there is no live event stream" }),
    forms: null,
    verification: { kind: "host-only", reason: "the tick has no session to spawn the independent verifier child in" },
  }
  if (name !== "kimi") return tick
  // Declared differences, not accidental ones (T211): the profile without
  // continuation, no continuation surface, and an identity that records what
  // Kimi can do — `continuation` is not in the list — and the limit. A name
  // alone would not tell a reader of the run that this harness cannot continue.
  return {
    ...tick,
    capabilities: KIMI_TICK_CAPABILITIES,
    identity: () => ({
      name,
      version: null,
      capabilities: capabilityList(KIMI_TICK_CAPABILITIES),
      continuationLimit: KIMI_STOP_RETRIGGER_LIMIT,
    }),
    continuation: () => ({ kind: "none", reason: KIMI_NO_CONTINUATION }),
  }
}

/** The tick adapter for the harness the dispatcher declared (default: the real env). */
export function tickAdapter(env: Record<string, string | undefined> = process.env): HarnessAdapter {
  return tickAdapterFor(harnessFromHookProvider(env[CLEO_HOOK_PROVIDER]))
}

/** The declared adapter for any named harness — the seam's matrix, in code. */
export function adapterFor(name: HarnessName): HarnessAdapter {
  return name === "opencode" ? OPENCODE_ADAPTER : tickAdapterFor(name)
}

/**
 * A runtime conformance check. TypeScript proves shape at compile time; this
 * proves the object the engine actually holds answers every member, which is
 * what the host test and the seam tests assert.
 */
export function isHarnessAdapter(value: unknown): value is HarnessAdapter {
  if (!value || typeof value !== "object") return false
  const a = value as Partial<HarnessAdapter>
  return (
    HARNESS_NAMES.includes(a.name as HarnessName) &&
    typeof a.capabilities === "object" &&
    a.capabilities !== null &&
    typeof a.identity === "function" &&
    typeof a.admission === "function" &&
    typeof a.continuation === "function" &&
    typeof a.events === "function" &&
    (a.forms === null || typeof a.forms === "object") &&
    typeof a.verification === "object" &&
    a.verification !== null
  )
}
