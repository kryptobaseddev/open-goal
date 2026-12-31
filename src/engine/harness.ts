// The HarnessAdapter seam: one interface for the OpenCode in-process engine (src/server/app.ts) and the CLEO Stop tick
// (src/engine/tick.ts), each harness declaring, never sniffed:
//   identity, capabilities, admission (how a goal enters a session), continuation (how the host keeps the agent working),
//   events (how a turn end is observed), forms (native owner forms, or null), verification (how the independent verifier runs)
// A capability must have its surface: test/unit/harness-adapter.test.ts fails otherwise. The matrix (HARNESS_NAMES /
// adapterFor) is documented in docs/research/harness-adapter.md and pinned by test/unit/harness-matrix.test.ts.
// The TUI stays OpenCode-only by owner decision: a harness with no TUI declares none and is never asked to invent one.

import type { TailKind } from "../contract/render"
import { CLAUDE_RUNNER, CODEX_RUNNER, claudeVerifierRun, codexVerifierRun, type ReadOnlyAgentRun } from "../verify/runner"

/** The harnesses this seam names. `unknown` is a real answer, not a fallback. */
export type HarnessName = "opencode" | "claude" | "codex" | "hermes" | "kimi" | "antigravity" | "pi" | "t3code" | "unknown"

export const HARNESS_NAMES: readonly HarnessName[] = ["opencode", "claude", "codex", "hermes", "kimi", "antigravity", "pi", "t3code", "unknown"]

/**
 * T457: the harnesses whose Stop always names its session, so a Stop that names none is never one of theirs. From recorded
 * Stop payloads (docs/proofs: `session_id` for Claude Code, Codex and Kimi, `conversationId` for Antigravity) and from this
 * package's own Pi extension (`session_id`). Not here: Hermes and T3 Code, which have no Stop of their own, and `unknown`.
 */
export const STOP_NAMES_SESSION: ReadonlySet<HarnessName> = new Set(["claude", "codex", "kimi", "antigravity", "pi"])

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
  /** The independent verifier can run: as a child session (OpenCode), or as a detached read-only run of the harness's own CLI (Claude Code, Codex; T210). */
  readonly verifier: boolean
  /** There is an in-process UI surface (the TUI). */
  readonly tui: boolean
  /** Owner messages can reach the run mid-turn. */
  readonly steering: boolean
  /** A harness transcript is readable (a Stop payload may name one). */
  readonly transcript: boolean
  /** The harness reports its own version. */
  readonly version: boolean
  /** The owner can approve a criterion through a channel the worker cannot write; the start reads only this declaration. */
  readonly humanApproval: boolean
}

/** The identity a run records. Optional and additive: old runs never had one. */
export type HarnessIdentity = {
  name: HarnessName
  version: string | null
  /** Null means "not known on this path" — never an empty array pretending to be a set. */
  capabilities: string[] | null
  /** The most Stop-hook re-triggers the harness documents (Kimi: 1); absent means none is declared, never that there is none. */
  continuationLimit?: number
  /** T401: the external driver that keeps this harness's agent working, when the harness cannot itself. */
  continuationDriver?: ContinuationDriver["kind"]
}

/**
 * Whether the EXECUTING harness guards the goal store from worker tool writes (only OpenCode does); never ask a run's recorded producer, which a worker can write.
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
  | { kind: "cleo-start"; reason: string }

export type ContinuationSurface =
  | { kind: "session-prompt"; tail: TailKind; reason: string }
  | { kind: "stop-block"; tail: TailKind; reason: string; payload: string }
  /** T211: the harness cannot keep the agent working turn after turn; `reason` says why. */
  | { kind: "none"; reason: string }
  /** T401: an external driver keeps the agent working: the tick hands it the next prompt, and the harness's own Stop ends. */
  | { kind: "driver"; tail: TailKind; reason: string; driver: ContinuationDriver }

/** T401: who re-prompts a worker whose harness cannot continue it itself. `orca`: a detached `cleo-goal drive` reporter waits
 *  until the worker's own terminal is idle and types the prompt into it (orca terminal send; src/engine/drive.ts). */
export type ContinuationDriver = { kind: "orca"; terminal: string }

/** T401: the environment variable a launcher sets to declare a driver: `orca` (the terminal from ORCA_TERMINAL_HANDLE) or `orca:<terminal handle>`. */
export const CONTINUATION_DRIVER_ENV = "OCGOAL_CONTINUATION_DRIVER"

/** T401: the driver the environment declares, or why the declaration cannot be used (undefined when none is declared). */
export function declaredDriver(env: Record<string, string | undefined>): { driver?: ContinuationDriver; error?: string } | undefined {
  const raw = env[CONTINUATION_DRIVER_ENV]?.trim()
  if (!raw) return undefined
  const [kind, handle] = raw.split(/:(.*)/s) as [string, string | undefined]
  if (kind !== "orca") return { error: `${CONTINUATION_DRIVER_ENV}=${raw} names no driver this version knows (orca, or orca:<terminal handle>)` }
  // An explicit handle is judged on its own; only a bare `orca` reads ORCA_TERMINAL_HANDLE.
  if (handle !== undefined) {
    const terminal = handle.trim()
    return TERMINAL_HANDLE.test(terminal) ? { driver: { kind: "orca", terminal } } : { error: `${CONTINUATION_DRIVER_ENV}=${raw} names a malformed Orca terminal handle (${JSON.stringify(terminal)}); expected term_ followed by letters, digits, _ or -` }
  }
  const inherited = env.ORCA_TERMINAL_HANDLE?.trim()
  if (!inherited) return { error: `${CONTINUATION_DRIVER_ENV}=orca takes the terminal from ORCA_TERMINAL_HANDLE, which is unset; run the worker in an Orca terminal or name one with orca:<terminal handle>` }
  if (!TERMINAL_HANDLE.test(inherited)) return { error: `${CONTINUATION_DRIVER_ENV}=orca takes the terminal from ORCA_TERMINAL_HANDLE, which is malformed (${JSON.stringify(inherited)}); expected term_...` }
  return { driver: { kind: "orca", terminal: inherited } }
}

/** An Orca terminal handle: one argv element that cannot be read as a flag, a path or two words. */
export const TERMINAL_HANDLE = /^term_[A-Za-z0-9_-]+$/

export type EventSurface =
  | { kind: "session-events"; turnSignal: string }
  | { kind: "stop-only"; detail: string }

export type FormSurface = { kind: "native-ask"; tool: string }

export type VerificationSurface =
  | { kind: "verifier-child" }
  /** T210: a detached read-only run of the harness's own CLI, for the Stop tick; `runner` names the command for the log and the ledger. */
  | { kind: "detached-read-only"; run: ReadOnlyAgentRun; runner: string }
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
  /** T401: why a declared continuation driver cannot be used here; carried into the capability refusal and its remedy. */
  readonly continuationError?: string
  /** T401: the external driver that continues this adapter's agent, when one does; a start records its terminal on the run. */
  readonly driver?: ContinuationDriver
}

// ── the CLEO dispatcher signal

/**
 * The names a tick adapter can carry: everything except the in-process harness. Only claude, codex and kimi can be declared
 * by a Stop dispatcher (harnessFromHookProvider); Hermes and Antigravity are reached only by name.
 */
export type DispatchedHarness = Exclude<HarnessName, "opencode">

/** CLEO's dispatcher sets this when it spawns the tick (CLEO T13884). */
export const CLEO_HOOK_PROVIDER = "CLEO_HOOK_PROVIDER"

/**
 * Map the dispatcher's provider id onto a harness name. Only the values CLEO
 * actually sets are mapped: `STOP_DISPATCH_PROVIDERS` in CLEO's Stop dispatcher
 * (packages/cleo/src/cli/stop-dispatch-entry.ts) is `['claude-code', 'codex',
 * 'kimi']`, so those three are all, and everything else is `unknown` on purpose.
 * Hermes and Antigravity have no dispatcher value, so no Stop ever names them
 * here: they are reached only by name (`adapterFor`), and a run recorded for one
 * is reported under that recorded name (src/engine/tick.ts). This is the single
 * convention — no `OCGOAL_HARNESS`, no `--harness` flag — and a transcript is
 * never consulted (a Stop payload cannot rename the harness).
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
 * The profile of a tick harness with no verifier runner (Hermes, and any name the
 * dispatcher did not declare). The tick is a Stop-time observer in a session it
 * does not own. There it can continue the agent (CLEO's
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
 * T210: what Claude Code and Codex add to that profile. The tick has no child
 * session there either, but each CLI runs a read-only agent of its own (`claude -p`
 * with read, grep and glob only, every MCP tool denied, no configured MCP server
 * loaded, prompts denied and hooks off; `codex exec` under the read-only sandbox,
 * with no rule and no MCP server loaded), so the independent verifier does run:
 * detached, within the tick's time (src/verify/runner.ts says exactly what keeps
 * each run read-only, and that it was not observed live). Every other key is the
 * shared profile's.
 */
export const DETACHED_VERIFIER_TICK_CAPABILITIES: HarnessCapabilities = { ...TICK_CAPABILITIES, verifier: true }

/**
 * Kimi Code: Stop hooks re-trigger only once (https://moonshotai.github.io/kimi-cli/en/customization/hooks.html),
 * so the profile withholds `continuation` and `tick()` refuses a goal that needs continuing.
 */
export const KIMI_STOP_RETRIGGER_LIMIT = 1

export const KIMI_TICK_CAPABILITIES: HarnessCapabilities = { ...TICK_CAPABILITIES, continuation: false }

/** Why the Kimi adapter has no continuation surface, in the documentation's terms. */
export const KIMI_NO_CONTINUATION = "Kimi Code's Stop hook can only re-trigger once, so it cannot keep an agent working turn after turn"

/**
 * T397: the environment marker Antigravity's Stop hook process carries (`ANTIGRAVITY_CONVERSATION_ID=<conversation id>`,
 * observed in the real `.agents/hooks.json` hook process; its cwd is `<project>/.agents`). The tick detects this marker
 * even though CLEO's Stop dispatcher has no Antigravity provider value yet (cleocode T15744).
 */
export const ANTIGRAVITY_CONVERSATION_ENV = "ANTIGRAVITY_CONVERSATION_ID"

/**
 * T210 (review of #164) / T397: Antigravity, by name. Its Stop hook answers `{"decision":"continue","reason":…}`, so the
 * tick can keep it working when the hook calls the tick directly; CLEO's Stop dispatcher does not relay that decision yet,
 * so this is not a `CLEO_HOOK_PROVIDER` value. The headless `agy -p` is not built here, so there is no verifier; no
 * transcript is read.
 */
export const ANTIGRAVITY_CAPABILITIES: HarnessCapabilities = { ...TICK_CAPABILITIES, transcript: false }

/** The Antigravity Stop answer that keeps the agent working; `tick` emits it from the adapter's continuation surface. */
export function antigravityContinuation(reason: string): string {
  return JSON.stringify({ decision: "continue", reason })
}

/** Why the Antigravity adapter has no verifier here. */
export const ANTIGRAVITY_NO_VERIFIER = "no headless agy -p runner is built for the independent verifier"

/**
 * T210: the tick harnesses whose verifier runs detached and read-only, by name. A harness is here only with a runner whose
 * host keeps its run read-only and that takes its prompt on stdin (src/verify/runner.ts). Kimi, Hermes and Antigravity are
 * not: none of the three has such a runner.
 */
const TICK_VERIFIERS: Partial<Record<DispatchedHarness, { run: ReadOnlyAgentRun; runner: string }>> = {
  claude: { run: claudeVerifierRun, runner: CLAUDE_RUNNER },
  codex: { run: codexVerifierRun, runner: CODEX_RUNNER },
}

function tickAdapterFor(name: DispatchedHarness): HarnessAdapter {
  const verifier = TICK_VERIFIERS[name]
  const tick: HarnessAdapter = {
    name,
    capabilities: verifier ? DETACHED_VERIFIER_TICK_CAPABILITIES : TICK_CAPABILITIES,
    // CLEO does not tell the dispatcher the harness version or its capabilities
    // (harness-identity A1), so the recorded identity is name-only and says so.
    identity: () => ({ name, version: null, capabilities: null }),
    admission: () => ({ kind: "cleo-start", reason: "CLEO starts the goal; the Stop dispatcher only continues and verifies it" }),
    continuation: (tail, reason) => ({ kind: "stop-block", tail, reason, payload: JSON.stringify({ decision: "block", reason }) }),
    events: () => ({ kind: "stop-only", detail: "the dispatcher sees the turn only when it ends; there is no live event stream" }),
    forms: null,
    verification: verifier
      ? { kind: "detached-read-only", run: verifier.run, runner: verifier.runner }
      : { kind: "host-only", reason: "the tick has no session to spawn the independent verifier child in" },
  }
  if (name === "antigravity")
    return {
      ...tick,
      capabilities: ANTIGRAVITY_CAPABILITIES,
      continuation: (tail, reason) => ({ kind: "stop-block", tail, reason, payload: antigravityContinuation(reason) }),
      verification: { kind: "host-only", reason: `the tick has no session to spawn the independent verifier child in, and ${ANTIGRAVITY_NO_VERIFIER}` },
    }
  if (name === "pi")
    return { ...tick, capabilities: PI_CAPABILITIES, verification: { kind: "host-only", reason: `the tick has no session to spawn the independent verifier child in, and ${PI_NO_VERIFIER}` } }
  if (name === "t3code")
    return {
      ...tick,
      capabilities: T3CODE_CAPABILITIES,
      identity: () => ({ name, version: null, capabilities: capabilityList(T3CODE_CAPABILITIES) }),
      continuation: () => ({ kind: "none", reason: T3CODE_NO_CONTINUATION }),
    }
  if (name !== "kimi") return tick
  // Declared, not accidental: no continuation capability or surface, and the identity records the limit for a reader of the run.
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

/** T399: the session variables an agent sets for its own shells; one of them outranks a marker inherited from Pi or T3 Code. */
export const AGENT_SESSION_ENV = ["CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "CODEX_THREAD_ID", "KIMI_CODE_SESSION_ID", "OPENCODE_SESSION_ID"] as const

/**
 * T399: Pi (@earendil-works/pi-coding-agent). Pi has no shell hooks; its turn-end surface is an extension event, and this
 * package ships the extension (cli/pi-extension.js, loaded through the package's `pi` manifest). At
 * `agent_before_settle`, "the final actionable boundary" where a handler "can append session entries and request one
 * continuation" (Pi docs/extensions.md, 1.12.0), it runs this tick and, on a block, returns the reason as a message with
 * `continue: true`: Pi sends it to the model as the next user turn (observed with a local fake provider). The tick knows
 * it runs under Pi from PI_CODING_AGENT=true, which Pi's CLI and RPC entry points set and children inherit (Pi
 * docs/environment-variables.md, "Process Marker"). The payload names Pi's session id and its JSONL session file, whose
 * `toolCall` blocks and user messages the tick mines (src/engine/tick-record.ts). Pi can register tools and show dialogs
 * from an extension, but neither is built here, and no read-only `pi -p` verifier runner is, so those stay undeclared.
 */
export const PI_AGENT_ENV = "PI_CODING_AGENT"

export const PI_CAPABILITIES: HarnessCapabilities = { ...TICK_CAPABILITIES }

/** Why the Pi adapter has no verifier here. */
export const PI_NO_VERIFIER = "no read-only pi -p runner is built for the independent verifier"

/**
 * T399: T3 Code is a host for other agents (Codex, Claude Code, Cursor, ACP agents, Pi). It sets T3CODE_THREAD_ID in the
 * environment of the agent processes it launches: its Pi adapter, its Muse adapter and its ACP agents' MCP processes (the
 * t3 0.1.17 binary's launchers, `{...environment, T3CODE_THREAD_ID: threadId}`). It has no
 * turn-end hook of its own: a goal is continued by the Stop hook of the agent T3 runs, and that hook names its own harness
 * (CLEO_HOOK_PROVIDER, or Pi's marker), which wins over this one. What is left (an agent inside T3 with no Stop hook) is
 * named t3code, with no continuation unless a driver is declared (OCGOAL_CONTINUATION_DRIVER), and no transcript: T3 keeps
 * the thread in its own store, readable over its MCP server (t3_thread_read), not as a file a Stop payload names.
 */
export const T3CODE_THREAD_ENV = "T3CODE_THREAD_ID"

export const T3CODE_CAPABILITIES: HarnessCapabilities = { ...TICK_CAPABILITIES, continuation: false, transcript: false }

/** Why the T3 Code adapter has no continuation surface of its own. */
export const T3CODE_NO_CONTINUATION =
  "T3 Code has no turn-end hook of its own: the agent it runs continues a goal through that agent's own Stop hook (Claude Code, Codex, Kimi, Pi), which names that harness instead"

const marked = (env: Record<string, string | undefined>, key: string): boolean => typeof env[key] === "string" && env[key]!.trim() !== ""

/** The tick adapter for the harness the dispatcher or hook environment declared (default: the real env). T401: a harness
 *  that cannot continue itself gains continuation through a declared external driver; one that can keeps its own surface. */
export function tickAdapter(env: Record<string, string | undefined> = process.env): HarnessAdapter {
  const named = harnessFromHookProvider(env[CLEO_HOOK_PROVIDER])
  // T399: Pi's and T3 Code's markers are inherited by every agent started under them, so neither names the harness when
  // another agent's own session variable is set. The Pi extension drops those variables from the tick it spawns.
  const otherAgent = AGENT_SESSION_ENV.some((key) => marked(env, key))
  // T397: Antigravity's hook process carries ANTIGRAVITY_CONVERSATION_ID (CLEO has no Stop provider value for it yet).
  // T399: Pi's extension-spawned tick carries PI_CODING_AGENT=true; T3 Code's agents carry T3CODE_THREAD_ID. The agent's own
  // marker wins over the host's: Pi inside T3 Code is Pi, whose extension continues it.
  const base =
    named !== "unknown"
      ? tickAdapterFor(named)
      : marked(env, ANTIGRAVITY_CONVERSATION_ENV)
        ? tickAdapterFor("antigravity")
        : !otherAgent && env[PI_AGENT_ENV]?.trim() === "true"
          ? tickAdapterFor("pi")
          : !otherAgent && marked(env, T3CODE_THREAD_ENV)
            ? tickAdapterFor("t3code")
            : tickAdapterFor("unknown")
  return withDeclaredDriver(base, env)
}

/** T401: `base`, continued by the driver the environment declares when it cannot continue itself. */
export function withDeclaredDriver(base: HarnessAdapter, env: Record<string, string | undefined>): HarnessAdapter {
  const declared = declaredDriver(env)
  if (base.capabilities.continuation || !declared) return base
  return declared.driver ? withDriver(base, declared.driver) : { ...base, continuationError: declared.error }
}

/** T401: `adapter` with its continuation provided by `driver`; the identity records the driver for a reader of the run. */
export function withDriver(adapter: HarnessAdapter, driver: ContinuationDriver): HarnessAdapter {
  const capabilities: HarnessCapabilities = { ...adapter.capabilities, continuation: true }
  return {
    ...adapter,
    capabilities,
    driver,
    identity: (input) => ({ ...adapter.identity(input), capabilities: capabilityList(capabilities), continuationDriver: driver.kind }),
    continuation: (tail, reason) => ({ kind: "driver", tail, reason, driver }),
  }
}

/** The declared adapter for any named harness — the seam's matrix, in code. */
export function adapterFor(name: HarnessName): HarnessAdapter {
  return name === "opencode" ? OPENCODE_ADAPTER : tickAdapterFor(name)
}

