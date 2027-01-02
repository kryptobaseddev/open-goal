# The HarnessAdapter seam

Status: **S1, S2 and S3 landed** (interface and capability model, the OpenCode
path behind the seam, the tick adapter, and a real Claude project through CLEO's
Stop dispatcher). Written 2026-10-28 for the `adapter-seam` goal; the seam ships
in 0.10.0 and 0.10.1 is its packaging-only install fix (a top-level `build`
script made OpenCode's git plugin preparation fail). It states what the code
declares today, so the note never claims more than the seam delivers. Updated
2026-12-21 (T211): Kimi declares no continuation. Updated 2026-12-23 (T210):
Claude Code and Codex declare the verifier, which the tick runs detached and
read-only, and every unsupported capability is reported with its harness's name.
Updated 2026-12-23 again (review of #164): the note states exactly what keeps
each detached run read-only (Codex's rules and MCP servers off, Claude Code's
MCP servers not loaded), a round cannot outlive its tick, and Antigravity is
named.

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
| `verification` | how the independent verifier runs | `{kind:"verifier-child"}` | `{kind:"detached-read-only", run, runner}` on Claude Code and Codex (T210, below); `{kind:"host-only"}` on Kimi, Hermes, Antigravity and unknown |

Both paths use the seam for the continuation they already sent: `GoalApp.admit`
takes its note from `adapter.continuation(...)`, and `tick()` builds CLEO's
`{"decision":"block"}` payload through the same call. The text is unchanged —
the seam owns the mechanism, not the wording.

The seam also owns the rest of the in-process engine's declarations, in code:

```ts
// GoalApp.start(): the engine exists only where a harness admits in-process.
const admission = this.adapter.admission()
if (admission.kind !== "in-process") throw new Error(`${this.adapter.name} cannot admit a goal into the in-process engine: ${admission.reason}`)

// GoalApp.registerTools(): no tools are registered for a harness without them, and the ledger says which harness, once (T210).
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
  /** The independent verifier can run: as a child session (OpenCode), or as a
   * detached read-only run of the harness's own CLI (Claude Code, Codex; T210). */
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
come with `forms !== null`, `verifier: true` with `{kind:"verifier-child"}` or
with `{kind:"detached-read-only"}` and a runner, and so on) for **every** named
harness. That invariant is what "declares only what it can deliver" means in code.

## The matrix

`test/unit/harness-matrix.test.ts` pins this table; the note and the code cannot
drift apart silently.

| Harness | start | continuation | events | tools | forms | verifier | tui | steering | transcript | version |
|---|---|---|---|---|---|---|---|---|---|---|
| **OpenCode** (in-process) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ child session | ✅ | ✅ | — | ✅ |
| **Claude** (`CLEO_HOOK_PROVIDER=claude-code`) | — | ✅ | — | — | — | ✅ detached (T210) | — | — | ✅ | — |
| **Codex** (`CLEO_HOOK_PROVIDER=codex`) | — | ✅ | — | — | — | ✅ detached (T210) | — | — | ✅ | — |
| **Hermes** | — | ✅ | — | — | — | — | — | — | ✅ | — |
| **Kimi** (`CLEO_HOOK_PROVIDER=kimi`; T211: no continuation) | — | — | — | — | — | — | — | — | ✅ | — |
| **Antigravity** (hook env `ANTIGRAVITY_CONVERSATION_ID`; no dispatcher value) | — | ✅ | — | — | — | — | — | — | — | — |
| **Pi** (env `PI_CODING_AGENT=true`; T399: the `agent_before_settle` extension) | — | ✅ | — | — | — | — | — | — | ✅ | — |
| **T3 Code** (env `T3CODE_THREAD_ID`; T399: no turn-end hook) | — | — | — | — | — | — | — | — | — | — |
| **unknown** (no signal / any other value) | — | ✅ | — | — | — | — | — | — | ✅ | — |

Notes that keep the table honest:

- **OpenCode** is the only path with the whole surface. It does not read a
  transcript because it sees session events instead.
- **Claude / Codex** are two of the three values CLEO's dispatcher can declare
  (`CLEO_HOOK_PROVIDER`, CLEO T13884). They are install-and-tick cases: the tick
  continues the agent and mines a transcript the Stop payload names, and, since
  T210, runs the independent verifier as a detached read-only round of the
  harness's own CLI ("The detached verifier", below). That one column is the
  whole difference from the shared profile: nothing else is claimed.
- **Hermes / Kimi / Antigravity** are install-and-tick smoke cases (assumption
  A3), not parity claims. CLEO's dispatcher has no value for Hermes or
  Antigravity, so a Stop under Hermes records `unknown` as the executing harness
  rather than guessing the name. The Hermes row is the tick mechanism the
  harnesses share; the Kimi and Antigravity rows each differ from it, below.
  None of the three has a verifier runner (T210): none of their CLIs has a run
  known to be kept read-only by the host, the way "The detached verifier" states
  for the two that do, while taking its prompt off the command line.
- **Antigravity is detected from its hook environment and continues with its
  native decision (T397).** CLEO's `STOP_DISPATCH_PROVIDERS` is still
  `['claude-code', 'codex', 'kimi']`, so `harnessFromHookProvider` is not
  extended for it and no dispatcher value names it. The real AGY CLI's
  `.agents/hooks.json` hook process carries `ANTIGRAVITY_CONVERSATION_ID=<id>`
  (observed 2026-12-25, with cwd `<project>/.agents`); `tickAdapter` reads that
  marker when no recognised provider is declared and returns the Antigravity
  adapter, so the run records `antigravity`. Its Stop hook answers
  `{"decision":"continue","reason":…}`, so the continuation surface is a
  `stop-block` carrying exactly that payload and `continuation` is true; a CLEO
  dispatcher value for Antigravity (cleocode T15744) must relay that decision
  rather than the `block` shape. No transcript is read. The headless `agy -p` is
  not built here, so the verifier is `{kind:"host-only"}` and the reason says so.
- **Pi continues through its extension API (T399).** Pi (pi-coding-agent 1.12)
  has no shell hooks; it loads TypeScript or JavaScript extensions. The package
  manifest's `"pi": {"extensions": ["./cli/pi-extension.js"]}` makes
  `pi install npm:@cleocode/goal` (or `pi -e <path>`) load
  `cli/pi-extension.js`, which handles `agent_before_settle`: it runs
  `ocg tick` with a Stop payload (`session_id` from
  `ctx.sessionManager.getSessionId()`, `transcript_path` from
  `getSessionFile()` when the session is on disk, `cwd`), and on a
  `{"decision":"block","reason":…}` answer returns the event's entries plus a
  `custom_message` carrying the reason with `continue: true`, so Pi runs
  another turn with the reason as its next user message. An aborted turn, a
  failed tick or any other answer lets Pi settle. Pi sets
  `PI_CODING_AGENT=true` in its own process, so every child (the tick, its
  bash tool) inherits it, and `tickAdapter` reads it when no recognised
  provider is declared. The tick mines Pi's session JSONL (`{"type":"message",
  "message":{"role":…}}` lines, `toolCall` blocks). `ocg claim` and `ocg
  progress` read `PI_SESSION_ID`, which Pi's bash tool exports. No read-only
  `pi -p` runner is built, so the verifier is `{kind:"host-only"}`. Pi documents no
  re-trigger limit for `agent_before_settle` (its docs leave stopping to the
  handler), so no `continuationLimit` is declared, and the tick's own budget,
  stall and backstop stops bound the loop. `bun scripts/prove-pi-offline.ts`
  runs the real Pi against a fake model on loopback, with other network denied
  on macOS, and takes a seeded goal to `complete`; it is not a live proof.
- **Pi's and T3 Code's markers are inherited, so an agent's own session variable
  outranks them (T399).** With `CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`,
  `KIMI_CODE_SESSION_ID` or `OPENCODE_SESSION_ID` set and no
  `CLEO_HOOK_PROVIDER`, `tickAdapter` names neither. Inside T3 Code the inner
  agent then starts and claims by its own session. Beside a Pi marker the claim
  is refused as ambiguous, since Claude Code started from Pi and Pi started from
  Claude Code look the same; `--session` names the right one. The Pi extension
  drops those variables from the tick it spawns, which is always Pi's.
- **T3 Code declares nothing of its own (T399).** T3 Code (t3 0.1.17) is a host
  for other agents (Codex, Claude Code, Cursor, ACP agents, Pi); it sets
  `T3CODE_THREAD_ID` in the environment of the agents it launches and has no
  turn-end hook. A goal run in T3 continues through the inner agent's own Stop
  hook or extension, which names that harness (precedence: a declared
  `CLEO_HOOK_PROVIDER`, then Antigravity's marker, then Pi's, then
  `T3CODE_THREAD_ID`). The `t3code` row is what remains for an inner agent
  with no hook: continuation `{kind:"none"}` with the reason, no transcript, so
  a start is refused there unless a continuation driver (T401) is declared.
  Driving a T3 thread through its MCP server (`t3_thread_wait` /
  `t3_thread_send`) is a possible follow-up, not built.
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
- **Kimi keeps `transcript: true` (T210, a correction to the multi-harness
  note).** `docs/research/multi-harness-surface.md` section 1.2 says a transcript
  is "absent from Kimi's hook payload", from the kimi-cli documentation, which
  lists no transcript path. The installed CLI here is kimi-code 2.10.1
  (`kimi --version`), a single native binary, and its embedded code says
  otherwise: the Stop hook's input data carries
  `transcriptPath: this.wire.journalPath() ?? null`. That is a nullable
  transcript path in the very field `src/engine/tick-record.ts` already reads
  (`transcriptPath`), so the capability stays declared. The same code re-triggers
  a Stop at most once (`if (stopHookContinuation) return`), which is T211's
  limit. Read from the installed binary's strings on 2026-12-23; no Kimi session
  was run.
- **unknown** is a real answer, not a fallback: the tick still continues and
  verifies, but the run does not pretend to know who drove it. Its label to the
  owner says the same: `An unnamed harness (CLEO's Stop dispatcher declared
  none)`. A capability report on such a Stop names the run's **recorded**
  producer when the run has one (review of #164): a goal started for Hermes or
  Antigravity, which no dispatcher value names, reads "Hermes cannot run this
  goal…" or "Antigravity cannot run this goal…" in the ledger and in the
  criterion's detail. `reportingAdapter` in `src/engine/capabilities.ts` makes
  that identity: the recorded name with the dispatcher's version and
  capabilities. The capabilities judged are still the executing adapter's.
- **The TUI stays OpenCode-specific** (assumption A1/A4): no harness is asked to
  invent an abstraction for a UI it does not have.

## Whether a Stop names its session (T457)

`STOP_NAMES_SESSION` in `src/engine/harness.ts` is this list. A Stop that names no session is never one of the harnesses
marked "always", so it does not touch their goals; it drives another goal only when that is the only live one.

| Harness | Its Stop names the session | Source |
|---|---|---|
| Claude Code | always, `session_id` | recorded payload, `docs/proofs/claude/2b01ce92c001/hook-observations.jsonl` |
| Codex | always, `session_id` | recorded payload, `docs/proofs/codex/2b01d5d35001/hook-observations.jsonl` |
| Kimi | always, `session_id` | recorded payloads, `docs/proofs/kimi/2b01f308d001` and `2b0e249b8001` |
| Antigravity | always, `conversationId` | recorded payload, `docs/proofs/agy/2b01e106d001/hook-observations.jsonl` |
| Pi | always, `session_id` | written by this package's extension, `cli/pi-extension.js` |
| Hermes | no Stop of its own reaches the tick | no dispatcher value; no payload seen |
| T3 Code | no Stop of its own | it has no turn-end hook; the inner agent's Stop names that agent's session |
| unknown | not known | nothing names the harness, so nothing can be said about its Stop |
| OpenCode | not used | its own engine drives the goal; a tick never does |

"Always" rests on the payloads recorded in the proofs, not on a promise by the vendor.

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

The mapping is exactly CLEO's `STOP_DISPATCH_PROVIDERS`
(`packages/cleo/src/cli/stop-dispatch-entry.ts`), which is `['claude-code',
'codex', 'kimi']`. Hermes and Antigravity have no dispatcher value there, so
this function is not extended for them (review of #164): a Stop can never
declare either through it, and naming them in the mapping would be a guess.
`adapterFor("hermes")` and `adapterFor("antigravity")` reach them by name.
Separately, T397 makes `tickAdapter` detect Antigravity from the environment its
real `.agents/hooks.json` hook process carries (`ANTIGRAVITY_CONVERSATION_ID`)
and returns the `adapterFor("antigravity")` adapter, recording `antigravity`.

## What the tick cannot do

Stated plainly, because a goal that needs one of these must run under the
in-process adapter. Outside Claude Code and Codex the tick drives **host-only
goals**: a goal whose criteria are host checks (command, file, contains, absent,
diff). On those two it also verifies a `verifier` criterion (T210, below). It has:

- **No forms.** The tick cannot put a decision in front of the owner. A contract
  whose check is `human`, or a step that needs an amendment review, is not a tick
  goal: verification reports the criterion as `awaiting owner sign-off`, so the
  run can never complete, and the stall guard pauses it rather than looping.
- **No verifier child, and no verifier at all on four harnesses.** The tick has
  no session to spawn a child in. On Claude Code and Codex the verifier runs
  detached instead (T210, below). On Kimi, Hermes, Antigravity and an unnamed
  harness a `verifier` criterion cannot be verified: the Stop reports the need
  once as a `capability-unsupported` event naming the harness (T210; before, it
  was reported to nobody), the goal is not held, and at verification the
  criterion fails closed with that report as its detail. A verify that hands
  `verifyClaim` no verifier at all still gets the pipeline's own bare text,
  `verifier unavailable; failing closed`, and `test/unit/harness-matrix.test.ts`
  drives exactly that case so the claim is not just prose.
- **Nothing unsupported is dropped (T210).** At every Stop the tick writes one
  `capability-unsupported` ledger event per run, lock and unmet capability,
  carrying the structured report (`capabilityReport`: harness, version,
  capability, what needs it, the way out, the text). An unmet owner approval
  holds the session as before; a verifier need does not; a missing continuation
  keeps its own refusal. The in-process engine reports a harness without tools
  the same way (source `engine`), where it wrote a bare `tools-unsupported` line
  that nothing read. When the dispatcher declared nothing recognizable and the
  run records its own producer, the report is made under that recorded name
  (review of #164): see "unknown" under the matrix.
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

// T210: what Claude Code and Codex add to the shared profile. Every other key stays the profile's.
export const DETACHED_VERIFIER_TICK_CAPABILITIES: HarnessCapabilities = { ...TICK_CAPABILITIES, verifier: true }

// Review of #164: Antigravity declares only what the tick can deliver there today: nothing.
export const ANTIGRAVITY_CAPABILITIES: HarnessCapabilities = {
  start: false, continuation: false, events: false, tools: false, forms: false,
  verifier: false, tui: false, steering: false, transcript: false, version: false,
  humanApproval: false,
}
```

## The detached verifier (T210)

The tick has no child session, so where a harness can run a read-only agent of
its own, `verification` is `{kind:"detached-read-only", run, runner}` and `run`
(`src/verify/runner.ts`, a `ReadOnlyAgentRun`) starts it with
`node:child_process`, which the packed bin and the in-process tick export share.
What every runner keeps to: the prompt goes in on stdin and never on the command
line; the tick's environment is passed through with `OCGOAL_VERIFIER_CHILD=1`;
the working directory is the project root; the process, with all it spawned, is
killed when the budget passes. Since T462 the budget is 240 s and the round runs
in a process of its own, `cleo-goal judge` (`src/verify/round.ts`), because a
Stop has 30 to 60 s: the tick waits for it as long as it can, then leaves the
claim open and names the round in `run.json`, and a later Stop takes the verdict.
The round ends early, within half a second, when it is cancelled (a failed host
check), when the run has another claim, another lock or is paused or over, or
when its tick is gone and the run does not name it. Its request and its answer
lie outside the project (`goal-verifier-rounds` beside the lineage store). The
request records the state of the work (`workState` in `src/util/git.ts`), and a
verdict is taken only when no file of the project has changed since. A run is read-only because of what the host
enforces, never an instruction in the prompt, and exactly this:

- **Claude Code:** the tool list leaves read, grep and glob; every MCP tool is
  denied; no configured MCP server is loaded; anything that would prompt is
  denied; hooks are off.
- **Codex:** the OS sandbox is read-only; the rules that could let a command run
  outside it are not loaded; hooks are off (`--disable hooks`); no MCP server is
  enabled; apps and plugins are off; and the user's model and provider are kept.

It holds as far as those flags document, and was not observed live (below). The
prompt is built by the same function the in-process child gets it from
(`src/verify/verifier-prompt.ts`), minus the instruction to call `goal_verdict`,
which the tick has no tool for: there the fenced JSON block is the only answer
shape, read by the parser that already existed.

| Harness | argv (the prompt is not in it) | Read-only because | Parsed as |
|---|---|---|---|
| Claude Code | `claude -p --output-format json --tools Read,Grep,Glob --disallowedTools "mcp__*" --strict-mcp-config --permission-prompts none --settings '{"disableAllHooks":true}'`, then `--add-dir <root>` for each extra read root | `--tools` leaves the built-in Read, Grep and Glob; `--disallowedTools "mcp__*"` denies every MCP tool, which `--tools` does not govern; `--strict-mcp-config` loads no configured MCP server, so none is started (denying the tools alone leaves the server processes running); `--permission-prompts none` denies anything that would prompt; `--settings` turns hooks off | one result object: `result` is the final text, unless `is_error` is true or the subtype is not `success`, when it is an error's text |
| Codex | `codex exec --sandbox read-only --ignore-rules --disable hooks -c approval_policy="never" --json --skip-git-repo-check --disable apps --disable plugins`, then `-c mcp_servers.<name>.enabled=false` for each server `codex mcp list --json --disable apps --disable plugins` reported | `--sandbox read-only` is the OS sandbox's read-only policy; `--ignore-rules` loads none of the user or project execpolicy `.rules`, a rule in which can let a command run outside the sandbox without asking; `--disable hooks` turns Codex's hooks off; `-c approval_policy="never"` pins approvals off (T344: by source reading of codex 0.179.0 a user config with `approvals_reviewer = "auto_review"` could otherwise route an approval request through automatic review and let an escalation out of the sandbox); each configured MCP server is disabled by name; `--disable apps` and `--disable plugins` turn off the other sources of tools Codex loads. The user's config is still read, so the model and provider are the user's | JSONL events; the answer is the last `agent_message` item's `text` |

Why Codex lists its servers first (review of #164, revised in round 2): a `-c`
override is deep-merged over the configuration and "there is no
null/delete mechanism anywhere in the override path", so an empty table such as
`-c mcp_servers={}` clears nothing: Codex's own test says an empty table
"restores inherited servers". The documented way to turn a server off is the
per-server `enabled = false` ("When `false`, Codex skips initializing this MCP
server"), which needs its name. Codex's own one-off "no apps, no plugins, no MCP
servers" run does the same: it sets those two features off, then sets every
server's `enabled` to false. So the runner runs `codex mcp list --json --disable
apps --disable plugins` first (bounded to 5 s, out of the round's budget), and
disables each server it names. Apps and plugins are disabled in the listing call
too: without that `codex mcp list --json` also reports the servers plugins bundle
(this machine has three), and disabling one of those by name makes codex 0.179.0
reject its config ("invalid transport"), so every round would fail closed for
anyone with such a plugin. A list that cannot be read or understood refuses the
round, and nothing starts: a server left out could write. A server whose name
cannot be written as one `mcp_servers.<name>.enabled=false` key refuses the round
the same way.

**No live round was run to write this**, nor to revise it for the review of
#164. Nothing here was settled by asking a
model, and no model credits were spent: every flag was read from the installed
binary's own `--help`, every output shape and every meaning from the
documentation through Context7, and the runners are proved against stub CLIs
that speak each tool's documented stream shape
(`test/unit/verifier-runner.test.ts` for the runners,
`test/unit/tick-verifier.test.ts` through the tick's own wiring,
`test/unit/verifier-round-lifetime.test.ts` for a round's lifetime on the bin,
`test/unit/verifier-signals-host.test.ts` for an in-process host's own signals).
The stubs sit on a PATH of their own, so a test can never reach a real CLI.

| Fact relied on | Installed `--help` | Documentation (Context7) | Could not be verified |
|---|---|---|---|
| `claude -p` reads its prompt on stdin | `-p, --print` (2.1.357) | headless: "Non-interactive mode reads stdin" | |
| `--output-format json` is one result object | listed, "single result" | headless: "json returns structured JSON with result, session ID, and metadata. Check the `is_error` field before using the `result` field"; the subtype list | the full key set of the object |
| `--tools` | listed | CLI reference: "Restrict which built-in tools Claude can use"; "doesn't affect MCP tools" | |
| `--disallowedTools "mcp__*"` | listed | CLI reference: "to deny those too, use `--disallowedTools "mcp__*"`" | |
| `--strict-mcp-config` (review of #164) | listed: "Only use built-in MCP servers and those from `--mcp-config`, ignoring all other MCP configurations" | | whether Claude Code has "built-in MCP servers" of its own: none is configured, and every MCP tool is denied in any case |
| `--permission-prompts none` | listed | CLI reference: "pass `none` when nobody can answer and Claude Code denies them. Requires v2.1.259 or later" | |
| hooks off: `--settings '{"disableAllHooks":true}'` | `--settings <file-or-json>` listed | settings reference: `disableAllHooks` "temporarily turn off hooks … without deleting them" | **that 2.1.357 honours the key under `-p`.** `--bare` would skip hooks on its own but "Anthropic auth is strictly ANTHROPIC_API_KEY", refusing the owner's sign-in, so it is not used |
| a hook that still runs | | "only managed settings can disable managed hooks" | so `OCGOAL_VERIFIER_CHILD=1` is the second guard on Claude Code |
| `--add-dir` per extra read root | listed, "More directories Claude can access" | | that an extra read root needs it |
| `codex exec` reads its prompt on stdin | `[PROMPT]`: "read from stdin when omitted" (0.179.0) | `codex-rs/exec/src/cli.rs` | |
| `--sandbox read-only` | listed | `shared_options.rs`; "The sandbox only permits reading files" | |
| `--ignore-rules` (review of #164) | listed: "Do not load user or project execpolicy `.rules` files" (0.179.0) | `exec/src/cli.rs`; and an exec-policy allow rule "can be auto-approved without an extra prompt … (including any sandbox bypass)", which is why a rule must not be loaded | rules from a source that is neither user nor project: none is documented, and none is claimed to be excluded |
| `-c mcp_servers.<name>.enabled=false` (review of #164) | `-c, --config <key=value>`: "Deprecated. Override a legacy configuration key … Values are parsed as TOML or, if parsing fails, as literal strings" | the installed binary's own `-c` vocabulary lists `mcp_servers.*` with `enabled` among its fields; `config/src/mcp_types.rs`: "When `false`, Codex skips initializing this MCP server" | |
| `codex mcp list --json` (review of #164) | listed: "Output the configured servers as JSON" | `cli/src/mcp_cmd.rs`: one object per server with `name`, `enabled`, `disabled_reason`, `transport`, … | the exact top-level shape (an array is documented; an object under a `servers` key is also read), and that it lists every server `codex exec` would load |
| `--disable apps`, `--disable plugins` (review of #164) | listed: "Disable a feature (repeatable)" | `features.apps` and `features.plugins` are feature keys of the installed binary, and Codex's own run with "no apps, no plugins, and no MCP servers" sets exactly those two off | |
| `-c mcp_servers={}` | syntax only: an inline TOML table | deep-merged with what is configured: "no null/delete mechanism anywhere in the override path"; an empty table "restores inherited servers" | **not used**: it would leave every configured server loaded |
| `--json` | listed, "Print events to stdout as JSONL" | `exec_events.rs`: `thread.started`, `turn.started`, `turn.completed`, `turn.failed`, `item.started`, `item.updated`, `item.completed`, `error`; an `agent_message` item carries `text` | |
| `--skip-git-repo-check` | listed | `cli.rs`: "Allow running Codex outside a Git repository" | |
| `codex mcp list --json --disable apps --disable plugins` (review of #164 round 2) | listed: "Output the configured servers as JSON", `--disable <FEATURE>` "Disable a feature (repeatable)" | the listing otherwise also reports plugin-bundled servers (three on this machine), and disabling one of those by name fails with "invalid transport"; with apps and plugins off only the configured servers come back (24 against 27 on this machine) | that every server `codex exec` would load is named |
| `--disable hooks` (review of #164 round 2) | listed: "Disable a feature (repeatable)" (0.179.0); works on Codex | | |
| Codex approval policy (T344) | `codex exec --help` has no approval-policy flag (only `--approve-for-me`, which routes approvals through automatic review, and `--dangerously-bypass-approvals-and-sandbox`); `-c, --config <key=value>` overrides a configuration key, "Values are parsed as TOML" | `approval_policy` is a Codex configuration key; by source reading of 0.179.0 a user config with `approvals_reviewer = "auto_review"` could route an approval request through automatic review and let an escalation out of the sandbox | that the user's `approvals_reviewer` setting is overridden by `approval_policy="never"` in every case: pinned in the argv, accepted by 0.179.0, not observed live |
| Codex reading outside the project | | | whether the read-only sandbox allows it; no read root is passed to Codex, and the prompt's "every other path outside the project is denied" was not checked against it |

Limits, stated:

- **A round cannot outlive its tick (review of #164; revised in round 2).** It
  ends one of three ways, and none leaves the CLI running. The CLI exits by
  itself: the watchdog that leads its process group exits with the CLI's status.
  The budget passes: the runner kills the whole group. The process dies: CLEO's
  dispatcher ends a tick that overruns with SIGTERM and then SIGKILL, and a round
  started detached would outlive it, spending model credits with nobody to read
  it. So the bin `ocg tick` installs, for the length of its tick, handlers for
  SIGTERM, SIGINT and SIGHUP (`endRoundsOnSignal`, cli/ocg.ts) that kill every
  live round's process group, remove only their own handlers and re-raise the
  signal so the bin dies as the signal asked; the in-process export (`runTick`,
  `@cleocode/goal/tick`) installs nothing, so a host that calls it in-process
  (CLEO's dispatcher does) keeps its own signal listeners and is never ended
  from here (`test/unit/verifier-signals-host.test.ts`). And every CLI runs under
  a small POSIX shell watchdog that ignores those signals, starts the CLI as its
  child in the group it leads, checks about every 200 ms that the process that
  started the round (its parent) still exists, and kills its own group, itself
  included, when it is gone: that is what holds when the process was SIGKILLed
  and no handler could run, and for an in-process host that dies. Where `ps` is
  on the PATH a parent that has exited but is not reaped yet (a zombie) counts as
  gone; on a PATH without `ps` the watchdog sees it only once it is reaped. A
  reused pid is not told apart. The CLI and its argv reach the watchdog as
  arguments, never as script text, and its stdio is the runner's pipes. Proved
  with real processes and real signals on `bun cli/ocg.ts tick` and
  `node dist/cli.js tick` (`test/unit/verifier-round-lifetime.test.ts`), and the
  watchdog text under `/bin/sh`, dash and zsh, since the runner's `sh` is bash
  here and dash on a Linux CI runner.
- **Codex's managed layers are above its overrides.** The list-then-disable
  covers what `codex mcp list` reports. Codex's documentation places managed
  configuration above project and session layers, so a server an administrator's
  managed config adds may still load, and `--ignore-rules` is documented for
  user and project rules only. Neither was observed.
- **The listing costs time.** `codex mcp list --json` is one more Codex start,
  bounded to 5 s and taken out of the round's budget.
- **No model is passed.** The harness's default is used, and `model` is `null` in
  the `verifier-transcript` event and the evidence file. (The documented Claude
  result object carries per-model usage, which a later change could record.)
- **The round has only the tick's time.** `budgetMs` is the tick's remaining
  budget, read when the round runs. A round that does not finish is killed and
  fails closed with its cause, which names the budget. Until the per-project
  daemon exists (multi-harness note, section 3.8), a long verification belongs on
  OpenCode.
- **The tick's prompt carries no worker claim.** The tick consumes the claim
  before verification (`src/engine/tick.ts`), so the lines the in-process child
  gets under "The worker's claim" are left out there.
- **`messages` and `structured` are not filled.** No runner has them, so none are
  invented.
- **Kimi, Hermes and Antigravity have no runner.** Kimi: the installed CLI is
  kimi-code 2.10.1, whose `-p, --prompt <prompt>` takes its prompt as an argument;
  neither its `--help` nor the kimi-code documentation says it reads one from
  stdin (only the older kimi-cli `--print` did). An agent file's `tools` allowlist
  is documented as enforced before execution, so a runner looks possible, but
  "the prompt never on the command line" cannot be met from what is documented,
  and no session was run to find out. Hermes: no run of its CLI is known to be
  kept read-only by the host. Antigravity: it is named, with an adapter that
  declares nothing, and its headless `agy -p` runner is not built.
- **One real round per harness is the owner's to run.**
  `OCGOAL_REAL_VERIFIER=1 bun test test/unit/verifier-real-round.test.ts` runs
  it, by file name, and spends model credits; the file is skipped otherwise. It
  is also the one way to observe `codex mcp list --json` as this machine's Codex
  prints it.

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
`test/unit/harness-matrix.test.ts`). Antigravity has no dispatcher value
either, and none is added for it (review of #164): its row is proven under its
adapter, in the same unit file.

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
| `E_TRIAGE` | 1 | a live goal has the same words; `--alongside <slug>` starts this one beside it (T439) |
| `E_CAPABILITY` | 1 | the contract needs something this harness cannot provide |
| `E_SUPERSEDES` | 1 | the `supersedes` pointer does not resolve or match, or its predecessor is live or changed |
| `E_WORKSPACE` | 1 | the contract's workspace is not a git work-tree root inside the project, or the working directory the bin was run from no longer exists (T289) |
| `E_REHEARSAL` | 1 | a command check cannot run at all |
| `E_INTERRUPTED` | 1 | the host went away during admission, or the bin got SIGINT, SIGTERM or SIGHUP; no run was created |
| `E_WRITE_REFUSED` | 1 | the run record on disk is a newer generation; nothing was started |
| `E_PARENT_RUN` | 1 | `--parent-run`, checked again after the rehearsal, is no longer a running goal the parent session drives; nothing was started (T398) |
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
own: `blocker`, `wait`, `pending`; empty for a finished run), `steps` (T368: the
locked plan's `{id, title, status}` entries in contract order; `[]` when none;
`null` with an additive `stepsReason` when no locked contract can be read —
unreadable/invalid goal.yaml, or a diverged goal.yaml with no recorded locked
snapshot; the unlocked file is never used and the recorded snapshot answers
when present), `progress` (T368: the last run.json progress note `{note, next?, at, turn}`, or
`null`), `title`, `proven` and `total` (T426: as without a slug; all `null` with a
`provenReason` when no locked contract can be read), and `updatedAt`. Both `steps` and `progress` are also on
`status --json` without a slug, so the clipped tick reason's
`cleo-goal status --json` restores an omitted Plan or Last progress.
One additive field (T277) may be absent: `provenance`, present only when the
run's start recorded one.
`status --json` without a slug keeps schemaVersion 1 and the newest-run rule,
now with `steps` and `progress` as additive fields; `--summary` stays bounded
and does not carry either.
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
   and, since CLEO T15415, `kimi`), a start that records it, or a new entry path.
   Hermes and Antigravity are named for the matrix but have no dispatcher value,
   so a Stop under either executes as `unknown` instead of guessing, and reports
   under the name the run was recorded for. Do not extend
   `harnessFromHookProvider` for a harness CLEO's `STOP_DISPATCH_PROVIDERS` does
   not list (review of #164).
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
  and a goal that needs an owner form is not a host-only goal, so it is not a
  tick goal; a verifier child is OpenCode's, and the verifier on a tick is the
  detached read-only round of "The detached verifier (T210)".
- **No behavioral parity** is claimed for Claude, Codex, Hermes or Kimi beyond
  the columns in the matrix.
