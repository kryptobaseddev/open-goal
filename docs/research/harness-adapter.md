# The HarnessAdapter seam

Status: **S1, S2 and S3 landed** (interface and capability model, the OpenCode
path behind the seam, the tick adapter, and a real Claude project through CLEO's
Stop dispatcher). Written 2026-10-28 for the `adapter-seam` goal; the seam ships
in 0.10.0 and 0.10.1 is its packaging-only install fix (a top-level `build`
script made OpenCode's git plugin preparation fail). It states what the code
declares today, so the note never claims more than the seam delivers. Updated
2026-12-21 (T211): Kimi declares no continuation.

Before this seam, "a harness" meant the OpenCode plugin plus an env var for
everything else. The seam makes the difference explicit: one interface, two
implementations, and a capability set each implementation must be able to back
with a surface. Code: [`src/engine/harness.ts`](../../src/engine/harness.ts);
tests: `test/unit/harness-adapter.test.ts`, `test/unit/harness-matrix.test.ts`.

## The interface

```ts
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
```

The seven members are the seven things the engine needs from a harness:

| Member | Meaning | OpenCode in-process | CLEO tick |
|---|---|---|---|
| `identity()` | who the harness is, in the shape a run records | `{name:"opencode", version:<serving version>, capabilities:[…]}` | `{name:"claude"\|"codex"\|"unknown", version:null, capabilities:null}`; Kimi (T211): `{name:"kimi", version:null, capabilities:["transcript"], continuationLimit:1}` |
| `capabilities` | what it can actually deliver (below) | see matrix | see matrix |
| `admission()` | how a goal gets into a session | `{kind:"in-process", tool:"goal_start"}` | `{kind:"cleo-start"}` — CLEO starts the goal (`cleo goal start`, through `ocg start`; named `owner-only` before T277) |
| `continuation()` | how the host keeps the agent working | `{kind:"session-prompt"}` | `{kind:"stop-block", payload:'{"decision":"block","reason":…}'}` |
| `events()` | how the host sees a turn end | `{kind:"session-events", turnSignal:"session.execution.succeeded\|failed\|interrupted"}` | `{kind:"stop-only"}` |
| `forms` | native owner form surface, or `null` | `{kind:"native-ask", tool:"ask"}` | `null` |
| `verification` | can the independent verifier child run | `{kind:"verifier-child"}` | `{kind:"host-only"}` |

Both paths use the seam for the continuation they already sent: `GoalApp.admit`
takes its note from `adapter.continuation(...)`, and `tick()` builds CLEO's
`{"decision":"block"}` payload through the same call. The text is unchanged —
the seam owns the mechanism, not the wording.

The seam also owns the rest of the in-process engine's declarations, in code:

```ts
// GoalApp.start(): the engine exists only where a harness admits in-process.
const admission = this.adapter.admission()
if (admission.kind !== "in-process") throw new Error(`${this.adapter.name} cannot admit a goal into the in-process engine: ${admission.reason}`)

// GoalApp.registerTools(): no tools are registered for a harness without them.
if (!this.adapter.capabilities.tools) { …; return }

// GoalApp.startGoalLocked(): the run records the adapter's own identity.
initialRun(contract, { …, harness: this.adapter.identity({ version: this.packageVersion }) })

// GoalApp.verify(): the verifier child is passed only where it is declared.
...(this.adapter.verification.kind === "verifier-child" ? { verifier: … } : {})
```

For OpenCode every one of those is the same behaviour as before (in-process
admission, tools, a verifier child, the same identity list), which is why the
protected oracle suites are untouched; for any other adapter the declaration is
what decides, not a guess.

## The capability model

```ts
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
}
```

A capability is a claim about behaviour, so `test/unit/harness-adapter.test.ts`
fails when a declared capability has no surface behind it (`forms: true` must
come with `forms !== null`, `verifier: true` with `{kind:"verifier-child"}`, and
so on) for **every** named harness. That invariant is what "declares only what it
can deliver" means in code.

## The matrix

`test/unit/harness-matrix.test.ts` pins this table; the note and the code cannot
drift apart silently.

| Harness | start | continuation | events | tools | forms | verifier | tui | steering | transcript | version |
|---|---|---|---|---|---|---|---|---|---|---|
| **OpenCode** (in-process) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | — | ✅ |
| **Claude** (`CLEO_HOOK_PROVIDER=claude-code`) | — | ✅ | — | — | — | — | — | — | ✅ | — |
| **Codex** (`CLEO_HOOK_PROVIDER=codex`) | — | ✅ | — | — | — | — | — | — | ✅ | — |
| **Hermes** | — | ✅ | — | — | — | — | — | — | ✅ | — |
| **Kimi** (`CLEO_HOOK_PROVIDER=kimi`; T211: no continuation) | — | — | — | — | — | — | — | — | ✅ | — |
| **unknown** (no signal / any other value) | — | ✅ | — | — | — | — | — | — | ✅ | — |

Notes that keep the table honest:

- **OpenCode** is the only path with the whole surface. It does not read a
  transcript because it sees session events instead.
- **Claude / Codex** are the two values CLEO's dispatcher can declare
  (`CLEO_HOOK_PROVIDER`, CLEO T13884). They are install-and-tick cases: the tick
  continues the agent and mines a transcript the Stop payload names, and does
  nothing else.
- **Hermes / Kimi** are install-and-tick smoke cases (assumption A3), not parity
  claims. CLEO's dispatcher has no value for them today, so a tick under one
  records `unknown` rather than guessing the name. The Hermes row is the tick
  mechanism the harnesses share; the Kimi row differs on one column, below.
- **Kimi declares no continuation (T211).** Kimi Code's documentation says
  "Stop hooks can only re-trigger once to prevent infinite loops" (Kimi Code
  CLI, Hooks (Beta), "Stop Hook Anti-Loop":
  <https://moonshotai.github.io/kimi-cli/en/customization/hooks.html>, read
  2026-12-21). One re-trigger is not a loop, so `continuation` is a capability
  Kimi does not have. The adapter declares the limit (`continuationLimit: 1`)
  and a capability list without `continuation`, has no continuation surface
  (`{kind:"none"}`), and `tick()` refuses a goal that needs continuing under
  it — held, never blocked — naming Kimi, the goal and the way out, with one
  `continuation-unsupported` ledger event. A goal that finishes without a
  continuation (a claim that verifies at the Stop) still completes.
- **unknown** is a real answer, not a fallback: the tick still continues and
  verifies, but the run does not pretend to know who drove it.
- **The TUI stays OpenCode-specific** (assumption A1/A4): no harness is asked to
  invent an abstraction for a UI it does not have.

## The signal, and what is never sniffed

```ts
/** CLEO's dispatcher sets this when it spawns the tick (CLEO T13884). */
export const CLEO_HOOK_PROVIDER = "CLEO_HOOK_PROVIDER"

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
```

One convention: no `OCGOAL_HARNESS`, no `--harness` flag, no transcript mining
for a name. The tick reads the signal once, before it looks at any run or Stop
payload, so a payload cannot rename the harness. On the dispatcher path the
recorded identity is name-only: version and capabilities are `null`, because CLEO
does not tell the dispatcher either (harness-identity assumption A1).

## What the tick cannot do

Stated plainly, because a goal that needs one of these must run under the
in-process adapter. The tick drives **host-only goals** only: a goal whose
criteria are host checks (command, file, contains, absent, diff). It has:

- **No forms.** The tick cannot put a decision in front of the owner. A contract
  whose check is `human`, or a step that needs an amendment review, is not a tick
  goal: verification reports the criterion as `awaiting owner sign-off`, so the
  run can never complete, and the stall guard pauses it rather than looping.
- **No verifier child.** Verification runs the host checks only
  (`verifyClaim`). A `verifier` criterion — anything asking for an independent
  read-only verifier — needs OpenCode, so such a goal is not a host-only goal.
  The tick fails such a criterion closed with `verifier unavailable; failing
  closed`, and `test/unit/harness-matrix.test.ts` drives exactly that case so the
  claim is not just prose.
- **Cannot start a goal.** CLEO starts it and owns the session; the tick only
  continues, records and verifies.
- **No continuation on Kimi (T211).** Under the Kimi adapter the tick never
  sends a Stop block. It records the turn, verifies a claim, and holds; the
  refusal names Kimi, the goal and the way out — run the goal on a harness that
  can continue it, or drive it with CLEO-issued prompts — in the log and in one
  `continuation-unsupported` ledger event. The decision keys on the declared
  capability, so any adapter that withdraws it gets the same answer. CLEO's
  dispatcher ignores the tick's stderr and forwards only `{decision, reason}`,
  so on a real Stop the refusal reaches the ledger and `status --json` (the
  recorded harness lists no `continuation`), not the owner's screen.
- **No OCG tools.** The agent claims through `ocg claim`, not `goal_claim`.
- **No live events.** It sees one turn, at Stop; it does not see tool calls as
  they happen, and a transcript is optional (a missing one is a stated
  degradation, never a guess).
- **No steering and no TUI.** No owner message mid-turn, no sidebar.
- **No version.** `identity().version` is `null` on this path.

## What is declared today

```ts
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
}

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
}

// T211: "Stop hooks can only re-trigger once to prevent infinite loops."
export const KIMI_STOP_RETRIGGER_LIMIT = 1

export const KIMI_TICK_CAPABILITIES: HarnessCapabilities = { ...TICK_CAPABILITIES, continuation: false }
```

## The Claude proof (what S2/S3 landed)

`test/host/claude-harness.test.ts` is the executable claim, and nothing at the
harness boundary is stubbed: a fresh project is initialized with the real `cleo`
CLI, `cleo goal install --harness claude` installs the project-level Stop
dispatcher in `.claude/settings.local.json`, and the exact hook command Claude
Code would run is executed with a real Stop payload on stdin. CLEO's dispatcher
(`cleo hook stop --provider claude-code`) spawns `cleo-goal tick` with
`CLEO_HOOK_PROVIDER=claude-code`; the tick records `harness: claude` on the run,
continues the turn, and after the agent claims through `ocg claim` verifies
every host criterion and finishes with an empty answer (the session may end).

The test also pins the honesty of the signal: the Stop payload it sends carries
`"harness":"codex"`, and the run still records `claude`. The `cleo-goal status
--json` and `cleo goal status --json` reads both report
`{name:"claude", version:null, capabilities:null}`.

**Codex / Hermes / Kimi** are install-and-tick smoke cases (assumption A3), not
parity claims. The same test file proves the Codex boundary: `cleo goal install
--harness codex` installs the project Stop in `.codex/hooks.json`, and one real
Stop through it records `codex` on the run. Hermes and Kimi have no dispatcher
value today (CLEO returns `E_NOT_IMPLEMENTED` for their install), so a tick under
them records `unknown` rather than guessing the name — the Hermes row describes
the tick mechanism they share, and the Kimi row differs on continuation (T211:
there is no Kimi-shaped Stop to drive through the real dispatcher, so the
refusal is proven under the Kimi adapter directly, in
`test/unit/harness-matrix.test.ts`).

**Recording identity on the run** (`harness` in `run.json`, `goal_status`,
`status --json`) comes from the `harness-identity` goal (T126–T131); this seam
supplies the declaration and `src/engine/harness-identity.ts` now derives the
recorded shape from the adapter instead of repeating it. There is one
`OPENCODE_CAPABILITIES` list, one provider mapping and one `HarnessName` union.

## The machine-readable bin (T266)

`cleo goal start` (cleocode T15448) shells out to the bin and never parses
prose, so the bin has two surfaces whose stdout is exactly one JSON object.

**`ocg start <slug> --session <id> --json`** runs the one admission
(`admitStart`, then `commitStart`, in `src/engine/start.ts`). On success it
prints `{"ok":true,"runId","slug","harness","lock"}` and exits 0, with a
trailing `"provenance"` object when the start was given one (T277, below). On refusal it
prints `{"ok":false,"code","reason"}` and exits non-zero. The code is the kind
of refusal: each `refuse` in admission and the commit names its
`StartRefusalCode`, so it never depends on the wording of `reason`. Warnings
(an unknown harness) and the started line go to stderr only. Without `--json`
the command answers as it did before. Under `--json` the bin installs its
`uncaughtException`, `unhandledRejection` and signal handlers before any store
or contract work, and every answer goes through one guarded, synchronous write,
so stdout is one line even when the store root cannot be resolved or the run is
interrupted. Flags may come in any order around the slug. The table lives in
`src/cli/start-json.ts` (`START_JSON_CODES`), and
`test/unit/start-json.test.ts` drives a real refusal of every kind and checks
that each one maps to a row.

| Code | Exit | Meaning |
|---|---|---|
| `E_USAGE` | 2 | the slug or `--session` is missing, or a provenance flag is missing its value, repeated, or not a short single-line string |
| `E_SLUG` | 1 | the slug is not a goal id (lower-case letters, digits and dashes) |
| `E_SESSION_BUSY` | 1 | the session already owns a live goal |
| `E_GOAL_LIVE` | 1 | the goal already has a live run in another session |
| `E_CONTRACT` | 1 | no `goal.yaml` for the slug, or it is invalid |
| `E_LOCK` | 1 | the contract changed after the launch review, or during the rehearsal |
| `E_TRIAGE` | 1 | the kickoff triage found the same work already in flight |
| `E_CAPABILITY` | 1 | the contract needs something this harness cannot provide |
| `E_SUPERSEDES` | 1 | the `supersedes` pointer does not resolve or match, or its predecessor is live or changed |
| `E_WORKSPACE` | 1 | the contract's workspace is not a git work-tree root inside the project, or the working directory the bin was run from no longer exists (T289) |
| `E_REHEARSAL` | 1 | a command check cannot run at all |
| `E_INTERRUPTED` | 1 | the host went away during admission, or the bin got SIGINT, SIGTERM or SIGHUP; no run was created |
| `E_WRITE_REFUSED` | 1 | the run record on disk is a newer generation; nothing was started |
| `E_INTERNAL` | 1 | the bin failed unexpectedly (an unresolvable `.cleo/goal-store.json`, an uncaught error); `reason` says how |
| `E_STATUS` | 1 | `status --json <slug>` only: the slug is not a goal id (a flag such as `-bad` included) |
| `E_STATE_CORRUPT` | 1 | `status --json <slug>`, and `start` (T275): the run.json is there but is not a readable run (invalid JSON, repeated keys, not version 1, or missing `runId`, `lock`, `status`, `turn` or `updatedAt`); never reported as missing, never started over |

**`ocg status --json <slug>`** reads one goal through the engine store and
writes nothing. It answers in `open-goal.status/v1` with every key present:
`schema`, `slug`, `state` (`live`, `finished` for a terminal run in the store
or archived, `missing` when there is no run), `status` (the run's, `"draft"`
for a `goal.yaml` with no run, else `null`), `runId`, `lock`, `harness` (the
recorded name), `turn`, `lastTick` (`{at, turn}` of the newest Stop tick after
this run's start, or `null`), `holds` (what keeps a live run from moving on its
own: `blocker`, `wait`, `pending`; empty for a finished run) and `updatedAt`.
One additive field (T277) may be absent: `provenance`, present only when the
run's start recorded one.
`status --json` without a slug is unchanged (schemaVersion 1, the newest run).
`test/host/start-json-bin.test.ts` runs both through `node dist/cli.js`.

**Start provenance (T277, CLEO decision D001).** Leads and orchestrators start
goals with no human step, so every start can say who did it. `ocg start` takes
`--actor <id>`, `--on-behalf-of <id>`, `--delegation <ref>`,
`--source <text>` and `--agent <name>` (T281), optional and in any order, as
`--flag value` or `--flag=value` (as is `--session`). Each value is a single
line of 1 to 200 characters, given once; anything else is `E_USAGE` and starts
nothing. An empty value (`--actor ""`, an unset variable) is absent. An absent
actor falls back to `CLEO_SESSION_ID` and an absent agent to `CLEO_AGENT_ID`,
when that is a valid value. They are kept verbatim as
`provenance: {actor, onBehalfOf, delegation, source, agent}` (only the keys
present) on the run (`RunState.provenance`), on its `start` ledger line, in the `--json` success line and in `status --json <slug>`. The in-process
engine passes none through `commitStart`. Recorded, not enforced.
The actor and agent also still fill the start line's `actorSessionID` and `agent`, as before.

## Adding a harness

The seam is meant to make this a declaration plus a test, not a copy of
OpenCode's behaviour:

1. **Declare the name.** `HarnessName` in `src/engine/harness.ts` is the union the
   run can record. Add a name only when something can actually declare it — a
   dispatcher value (as `CLEO_HOOK_PROVIDER` does for `claude-code`, `codex`
   and, since CLEO T15415, `kimi`) or a new entry path. Hermes is named for the
   matrix but has no dispatcher value, so a tick under it records `unknown`
   instead of guessing.
2. **Declare the capabilities.** Build the adapter from `tickAdapterFor(...)` (or
   a new in-process shape) with a `HarnessCapabilities` object whose `true` keys
   each have a surface behind them. `test/unit/harness-adapter.test.ts` fails a
   declaration with no surface for any name in `HARNESS_NAMES`. A capability the
   harness lacks is declared `false`, and its surface is `{kind:"none", reason}`
   the way Kimi's continuation is (T211); the tick then refuses a goal that
   needs it, by name, instead of guessing. A documented numeric limit rides on
   the identity (`continuationLimit`), never on a capability.
3. **Pin the row.** Add the row to the table in this note and to `MATRIX` in
   `test/unit/harness-matrix.test.ts`; the two must agree exactly. Then add the
   install proof: `cleo goal install --harness <h>` plus a real Stop through the
   dispatcher, the way `test/host/claude-harness.test.ts` does for Claude.

Nothing in `GoalApp` changes: it already takes identity, tools, verifier and
admission from the declaration.

## What is still not abstracted (honest scope)

- **The TUI** stays OpenCode-specific (assumption A1/A4): a harness with no TUI
  declares `tui: false` and is never asked to invent one. The store layout is
  likewise unchanged — moving it to a harness-neutral path is a separate goal
  (non-goal of this contract).
- **Live events and steering** are OpenCode surfaces. The tick sees only Stop,
  and a goal that needs an owner form or a verifier child is not a host-only
  goal, so it is not a tick goal.
- **No behavioral parity** is claimed for Claude, Codex, Hermes or Kimi beyond
  the columns in the matrix.
