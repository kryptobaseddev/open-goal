# Multi-harness goal surface: tools, turn signals, owner forms and verifier per harness

Status: design note for **T202**, the research input to **T200** ("Verifier and form capabilities for every harness, not only OpenCode"), written 2026-12-21 for the lead architect of ADR-097 amendment A1 and for the owner. It changes no code.

**Revision 2 (2026-12-21).** The lead reviewed revision 1 against ADR-097 A1 revision 8 (accepted, sha `9b3d5b95…`) and owner decision (d). Revision 1's §3.5 made a typed command "a request" and dropped resume-by-chat, which would have removed shipped owner paths. This revision keeps every shipped owner path as owner intent: typed `/goal` commands, TUI RPC acts, native forms and resume-by-chat. Each is labelled and audited as a phase-G guardrail entry, in the vocabulary of ADR-097 A1 rev 8 and PR #46 (T207). The security findings stay as findings and are closed additively: phase G refuses worker tool acts and lineage acts on protected changes, phase C adds signatures after cleocode T15383, and a per-harness attestation is an additional proof where one exists. Sections 3.5, 6 and 7 are rewritten; sentences in 3.1, 3.2, 3.4, 3.6, 3.7, 3.8, 4 and 5 that contradicted revision 8 are fixed in place, and the boundary is reconciled with the T201 app-split plan (PR #48). Code citations moved from `2be6dc6` to `4be3951`.

Code is cited at commit `4be3951` (open-goal `origin/main`, the merge of PR #46) and `d6c1a8411` (cleocode). Harness facts were retrieved from the official documentation on 2026-12-21 and are listed in §8 with their dates. A fact is marked **unknown** wherever the documentation did not answer it. Nothing said about a harness below comes from memory.

## Read this first

Nine findings change the plan:

1. **The shared profile is wrong for Kimi.** All five non-OpenCode harnesses return the same `TICK_CAPABILITIES` object (`src/engine/harness.ts:182-193`, `195-218`). Kimi Code's documentation says its Stop hook "can only re-trigger once", so `continuation: true` is false for Kimi.
2. **No goal can be started outside OpenCode.** The tick declares admission "owner-only: CLEO starts the goal" (`harness.ts:202`; renamed `cleo-start` in T277), but `cleo goal` has only `draft`, `close`, `install` and `status` (`packages/cleo/src/cli/commands/goal.ts:218-229`). The host test writes `run.json` by hand (`test/host/claude-harness.test.ts:116-124`).
3. **A verifier criterion fails after the work is done, not before.** The refusal exists only at verification (`src/verify/pipeline.ts:203-204`; pinned by `test/unit/harness-matrix.test.ts:97-126`). Nothing checks the contract against the harness at start.
4. **Without the write guard, the worker can forge an owner sign-off.** The guard is an OpenCode tool hook (`src/server/app.ts:4784-4814`). On every other harness the agent can write `run.json`, and `verifyClaim` honours a `pass` recorded `by: "human"` without asking for a receipt (`pipeline.ts:178-181`, `194`, `244`). A typed approval leaves one line in the same ledger folder, which PR #46 now stamps with the acting session (`app.ts:3991`), plus an `authority-act` guardrail entry when it is typed in the goal's own session (`app.ts:3844`). Both live where that worker can write. Derived from reading the code; not reproduced.
5. **The tick's deadline is shorter than one host check.** The tick writes `verifying` (`src/engine/tick.ts:226-228`), then awaits checks whose default timeout is 300 s (`pipeline.ts:52`). CLEO kills the tick at 30 s by default and 60 s at most (`packages/cleo/src/cli/stop-dispatch-entry.ts:64`, `67`) and treats the kill as "no goal" (`:131`). `decide()` ignores a `verifying` run (`src/engine/loop.ts:71`) and the `cleo-goal` bin has no resume, so the run is stuck. Derived from reading the code; not reproduced.
6. **Owner intent is read from text today, on every harness.** The owner's typed `/goal …` (`app.ts:4314-4329`), a resume spelled in chat (`app.ts:4649-4677`) and a launch or amendment accepted in chat (`app.ts:1346`, `1931`, `4728-4753`; `src/engine/owner-intent.ts`) are shipped owner paths, and all of them stay (§3.5). The risk is that someone who is not the owner can produce the same text. On Codex a Stop continuation "acts as a new user prompt", and on Claude Code `UserPromptSubmit` "also fires on turns Claude Code starts on its own". ADR-097 A1 rev 8 states the same limit in its own words: phase-G checks "do not stop a hostile agent". §3.5 lists the additive closure.
7. **The tick ignores the session.** It picks the newest live run in the project (`tick.ts:84-107`) and reads the Stop payload only for a transcript path (`tick.ts:174`). Any session's Stop drives the one live goal.
8. **Claude Code caps Stop continuations at 8** unless `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP` is raised. The count resets when Claude calls a tool.
9. **Codex now has `SessionEnd`.** CLEO's registry still says it has none (`packages/caamp/src/core/hooks/generated.ts:593-596`, reviewed 2026-10-10 at Codex 0.162.1).

PR #42 (T198, in flight) is evidence of the same class as finding 6: a typed "accept" or "launch" in a native form counted as consent. It fixes launch and amendment forms; decision forms still use the option index as the value (`src/engine/decisions.ts:16`).

**What stays.** By owner decision (d) ("never remove shipped functionality") and ADR-097 A1 rev 8, every shipped owner path is kept: typed `/goal` commands in the goal's own tab, TUI RPC acts, native forms, and resume, launch and amendment by chat. Findings 4 and 6 are risks closed around those paths, never reasons to drop one (§3.5).

## 1. The gap, precisely

### 1.1 What an agent and an owner can do today

| | OpenCode (in-process) | Claude Code, Codex, Kimi, Antigravity, Hermes (Stop tick) |
|---|---|---|
| Agent calls goal tools | 19 tools, `goal_*` (`app.ts:4878-5139`) | None. `TICK_CAPABILITIES.tools` is false (`harness.ts:186`), so `registerTools` returns early (`app.ts:4848-4851`) |
| Agent reports progress | `goal_progress` | Nothing. The tick mines the transcript for a call named like `goal_progress` (`src/engine/tick-record.ts:45`), which no harness offers |
| Agent claims | `goal_claim` | `ocg claim` shell command (`cli/ocg.ts:164-193`) |
| Agent reports a blocker, flags, waits | `goal_block`, `goal_flag`, `goal_wait` | Nothing |
| Agent sees the contract | Rendered into every request and re-rendered at compaction (`app.ts:4756-4782`) | Only the Stop reason, at most 4,000 characters (`tick.ts:34`) |
| Goal folder and protected paths guarded | Yes (`app.ts:4784-4814`) | No |
| Goal started | `/goal start`, `goal_start` after an owner review | Not at all (finding 2) |
| Owner decides | Composer form (`form.replied`, `app.ts:2880-2982`) and TUI dialog (`rpc.act`, `app.ts:4816-4840`) | Nothing: the tick never asks; a stop decision prints `{"final":false}` (`tick.ts:270-275`) |
| Owner acts | Typed `/goal …` in the goal's tab (`app.ts:4314-4329`), TUI RPC acts (`app.ts:4833`), and resume, launch and amendment accepted in chat (`app.ts:4649-4677`, `1334-1374`, `1912-1960`) | No verb exists in `cleo-goal` or `cleo goal` |
| Independent verifier | Child session with a read-only agent (`app.ts:3426-3564`) | Never: host checks only (`cli/ocg.ts:220-222`) |

### 1.2 What the capability booleans hide

`TICK_CAPABILITIES` claims `continuation: true` and `transcript: true` for all five. §2 shows both are per-harness:

- `continuation` is a loop on Claude Code (capped at 8), Codex and Antigravity; a single extra turn on Kimi; a bounded verify gate plus a background wake on Hermes.
- `transcript` is true for Claude Code and Antigravity, nullable on Codex, absent from Kimi's hook payload, and unknown on Hermes.
- A transcript is a file the agent may be able to write, so it is a diagnostic source and never evidence of what the owner did.

Three things the OpenCode engine gets from its live event stream have no tick equivalent (`app.ts:2986-3042`): tool-call counts (`:3001`), so "stalled but working" cannot be told from idle; token and cost usage (`:3004`), so token and cost budgets cannot be enforced; and owner messages mid-run (`:2999`), so steering and `on_user_message: pause` do not work. `goal_wait` and the 1.5 s cooldown also go: the tick turns every `schedule` into an immediate block (`tick.ts:262-269`).

## 2. Per-harness facts

Status is **yes**, **no**, **limited** or **unknown**. Sources are numbered in §8; † means the fact was read through the Context7 index on 2026-12-21 rather than fetched from the page.

### 2.1 Claude Code

| Capability | Status | What the documentation says | Source |
|---|---|---|---|
| MCP client, server per project | yes | `claude mcp add --scope project` writes `.mcp.json` at the project root; the owner approves project servers in an interactive session (`enabledMcpjsonServers`). Local scope is kept in `~/.claude.json`. | S3†, S4†, S9† |
| Hook events | yes | `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PermissionRequest`, `PostToolUse`, `SubagentStart`, `SubagentStop`, `Stop`, `StopFailure`, `Interrupt`, `PreCompact`, `PostCompact`, `Elicitation`, `SessionEnd`, among others. | S1 |
| Turn-end signal | yes | `Stop`. Input includes `session_id`, `stop_hook_active`, `last_assistant_message`. | S1 |
| Block the stop | yes, capped | `{"decision":"block","reason":"…"}`. **After 8 consecutive continuations the next block is overridden; the count resets each time Claude calls a tool; `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP` raises it.** | S1 |
| Inject a next prompt | yes | The Stop `reason`; `additionalContext` on `UserPromptSubmit`, `SessionStart`, `PostCompact`. `UserPromptSubmit` "also fires on turns Claude Code starts on its own". | S1 |
| Multiple-choice question | yes | `AskUserQuestion`: 1 to 4 questions, 2 to 4 options each. A `PreToolUse` or `PermissionRequest` hook can supply the answer for the user (`updatedInput.answers`); in `-p` mode a permission host answers; a `PostToolUse` hook can replace the result. An MCP server can elicit a form, and an `Elicitation` hook can answer that too. | S1, S3, S8† |
| Sub-agents | yes, restrictable | `Agent` tool. A custom agent's `tools:` list is enforced by the host; `Read, Grep, Glob` leaves it no write tool. `--agents <json>` in `-p`; `--forward-subagent-text` reconstructs the transcript. | S5†, S6† |
| Session id in hooks | yes | `session_id` is a common input field; `agent_id` and `agent_type` identify a subagent. | S1 |
| Headless | yes | `claude -p --output-format stream-json --verbose`; `claude -p --resume <session-id>`. Hooks run unless `--bare`. | S1, S2 |

### 2.2 Codex

| Capability | Status | What the documentation says | Source |
|---|---|---|---|
| MCP client, server per project | yes | `[mcp_servers.<name>]` in `.codex/config.toml` (trusted projects only) or `~/.codex/config.toml`. `tool_timeout_sec` defaults to 60. | S11, S24† |
| Hook events | yes | `PreToolUse`, `PermissionRequest`, `PostToolUse`, `PreCompact`, `PostCompact`, `UserPromptSubmit`, `Stop`, `Interrupt`, `SessionStart`, `SessionEnd`, subagent and per-model-request events. Config in `$CODEX_HOME/hooks.json` or trusted project `.codex/hooks.json`. | S10, S17† |
| Turn-end signal | yes | `Stop`. Input includes `turn_id`, `stop_hook_active`, `last_assistant_message`. | S10 |
| Block the stop | yes | `{"decision":"block","reason":"…"}`. **It "automatically creates a new continuation prompt that acts as a new user prompt, using your `reason` as that prompt text."** A cap is not documented: unknown. | S10 |
| Inject a next prompt | yes | The Stop `reason`, as a user prompt; `additionalContext` on `SessionStart` and `UserPromptSubmit` (from the hook output parser; `PostCompact`: not verified). | S10, S18† |
| Multiple-choice question | limited | `request_user_input`: 1 to 3 questions, 2 to 3 options. Always in Plan mode; in Default mode only with `Feature::DefaultModeRequestUserInput`. On the app server the client answers `tool/requestUserInput` and `mcpServer/elicitation/request`. MCP elicitation in the TUI: unknown. | S14, S15†, S16† |
| Sub-agents | yes, not restrictable | `spawn_agent`. "Subagents inherit your current sandbox policy… don't create a separate read-only sandbox." A separate `codex exec --sandbox read-only` process is read-only. | S12, S19†, S20†, S21† |
| Session id in hooks | yes | `session_id` ("Subagent hooks use the parent session id"), `transcript_path` (nullable), `turn_id`. | S10 |
| Session end | yes, lazy | `SessionEnd` runs on archive or delete, on normal close, or after 30 minutes idle. | S10 |
| Headless | yes | `codex exec --json` and `codex exec resume <id>`. `codex app-server` gives a client `turn/start`, `turn/steer`, `turn/completed`, a per-thread `sandbox`, and both question requests. | S13, S14, S22†, S23† |

### 2.3 Kimi Code CLI

| Capability | Status | What the documentation says | Source |
|---|---|---|---|
| MCP client, server per project | yes; per-project no | Config is the user-global `~/.kimi/mcp.json`. A project file can be loaded only with `--mcp-config-file` at launch. Every MCP tool call prompts unless the session is YOLO or AFK. | S26, S27, S30 |
| Hook events | yes, Beta | 13 events including `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`, `StopFailure`, `SessionStart`, `SessionEnd`, `SubagentStop`. Config only in the user-global `~/.kimi/config.toml`, or `--config-file` at launch. | S25, S26 |
| Turn-end signal | yes | `Stop`, "When Agent turn ends". | S25 |
| Block the stop | once | **"Stop hooks can only re-trigger once to prevent infinite loops."** The Stop output format is not shown: unknown. | S25 |
| Inject a next prompt | unknown | Not documented beyond the single re-trigger. | S25 |
| Multiple-choice question | TUI yes; print mode no | `AskUserQuestion`: 1 to 4 questions, 2 to 4 options, "the system adds an Other option automatically". `--print` enables AFK mode, where questions "are also handled automatically". | S28, S29 |
| Sub-agents | yes, restrictable | `Agent` tool. A custom agent YAML (`--agent-file`) sets an explicit `tools` list. | S28 |
| Session id in hooks | yes | `session_id` in the hook's stdin JSON. No transcript path is listed. | S25 |
| Headless | yes | `kimi --print`, `--output-format=stream-json`, `--input-format=stream-json` (reads user messages until stdin closes). | S29 |

### 2.4 Google Antigravity

| Capability | Status | What the documentation says | Source |
|---|---|---|---|
| MCP client, server per project | yes | Workspace `.agents/mcp_config.json` and global `~/.gemini/config/mcp_config.json`. Per-server `timeoutSeconds`, `enabledTools`. | S32† |
| Hook events | yes | `SessionStart`, `PreToolUse`, `PostToolUse`, `PreInvocation`, `PostInvocation`, `Stop`. Workspace `.agents/hooks.json` (blocked in Restricted Mode until the workspace is trusted) or global `~/.gemini/config/hooks.json`. Timeout 30 s, fail open. | S31 |
| Turn-end signal | yes | `Stop`. Input includes `executionNum`, `terminationReason`, `fullyIdle`, `continuationActive`, `conversationId`, `transcriptPath`. | S31 |
| Block the stop | yes, capped | `{"decision":"continue","reason":"…"}`; `reason` is "injected as a system message". A `MAX_FORCED_INVOCATIONS` termination reason exists, so a cap exists; its size is not documented: unknown. | S31 |
| Inject a next prompt | yes | The Stop `reason`, as a system message. `PreInvocation` can `injectSteps`. | S31 |
| Multiple-choice question | yes; headless unknown | `ask_question` and `ask_permission`. Headless `permission_mode` is `request-review` by default; how `ask_question` is answered headless is not documented. The SDK's `on_interaction` hook lets the embedding program answer. | S31, S33, S34, S36† |
| Sub-agents | yes, restrictable | `invoke_subagent`. A custom agent's frontmatter has a `tools:` list; `define_subagent` takes `enable_write_tools`. | S31, S35†, S37† |
| Session id in hooks | yes | `conversationId`; `rootConversationId` from App v2.38.0 and CLI v1.5.22. | S31 |
| Headless | yes | `agy -p`, `--output-format json`, `--json-schema` (schema-enforced `structured_output`), `--agent`, `--conversation <id>`. | S33 |

### 2.5 Hermes Agent

| Capability | Status | What the documentation says | Source |
|---|---|---|---|
| MCP client, server per project | yes; per-project unknown | Config in `~/.hermes/config.yaml` under `mcp_servers`. No project-level file is documented. | S40, S41 |
| Hook events | yes | Shell hooks in `~/.hermes/config.yaml`. Events include `pre_tool_call`, `pre_llm_call`, `post_llm_call`, `on_session_end`, `subagent_stop`, `pre_verify`. Each `(event, command)` pair needs the owner's first-use approval, keyed on the command string, "not the script's hash". | S39 |
| Turn-end signal | yes | `on_session_end` and `post_llm_call`. Both are observers: "return ignored". | S39 |
| Block the stop | limited | No general Stop block. `pre_verify` fires "once per turn when the agent edited code" and can keep the agent going; it is bounded, size unknown. `async_rewake` on `post_llm_call` or `on_session_end`: "when it exits 2 Hermes starts a new turn in the session that fired it"; 20 consecutive wakes by default. | S39 |
| Inject a next prompt | yes | The wake text arrives as a user-role notice that says "treat it as information from the command, not as a message from the user"; transcripts "never count it as something you typed". | S39 |
| Multiple-choice question | yes | `clarify` tool. An approval transport returns a "request-bound decision" and rejects stale request ids. `approvals.approvers` limits who may answer in shared chats. MCP elicitation consent is an approval kind. | S39, S43†, S44† |
| Sub-agents | yes, not restrictable | `delegate_task`; children have "inherited tool access". | S42 |
| Session id in hooks | yes | `session_id`, `turn_id`, `conversation_id`. `client` and `client_version` are self-declared: "never grant anything on it". | S39 |
| Headless | yes | `hermes chat -q`, `--format stream-json`, `--toolsets`, `hermes --resume <session_id>`. | S45† |

### 2.6 What CLEO does today

- The Stop dispatcher serves `claude-code` and `codex` only (`stop-dispatch-entry.ts:51`). It re-serialises the tick's answer as exactly `{decision, reason}`, so a tick cannot emit `systemMessage` (`:18-21`, `140-142`).
- `cleo goal install` accepts `opencode`, `claude`, `codex`, `hermes`, `kimi`; `hermes` and `kimi` return `E_NOT_IMPLEMENTED` (`packages/core/src/goal/runtime.ts:46`, `342-349`). There is no `antigravity`.
- Kimi's hook system is recorded as `none` (`generated.ts:753-765`), while the Kimi documentation describes a Beta hook system (§2.3). One of the two is out of date.

## 3. The design

### 3.1 Shape

One engine, many thin entry points. The engine is split on exactly the line T200 AC3 names: everything that needs the host leaves `GoalApp` and becomes a method on the `HarnessAdapter`. The T201 app-split plan (`docs/research/app-split-plan.md`, PR #48) reaches this boundary from the other side and says the two compose if its slices land first: each port it defines (`RecoveryHost`, `WorkstreamHost`, `LoopHost`, `AmendmentHost`, `OwnerActionHost`) is a set of host methods, the per-harness `HarnessAdapter` is the object that supplies them, and the modules are `GoalCore`'s parts. Two details line up. Its slice 2 already moves the three verifier reducers to `src/verify/verifier-transcript.ts` (§3.6). Its slice 8 keeps every `tool(...)` registration in `app.ts` and moves the five pure worker-tool bodies, which is the `run(args, core, caller)` half of the catalogue in §3.2.

```text
GoalCore             store, runs, decisions, ledger, verifyClaim, the loop. No host calls.
└─ HarnessAdapter    one per harness and mode; declares what the harness delivers
   ├─ OpenCode       in-process plugin: events, synthetic prompts, forms, verifier child
   ├─ Claude Code    Stop hook, PreToolUse guard, MCP server, detached verifier
   ├─ Codex          Stop hook, PreToolUse guard, MCP server, detached verifier
   ├─ Antigravity    Stop hook, PreToolUse guard, MCP server, detached verifier
   ├─ Kimi           driven by CLEO over stream-json, MCP server (TUI: one continuation only)
   └─ Hermes         rewake hook, MCP server, detached verifier
```

- `GoalCore` is the part of `GoalApp` with no `this.ctx` call: store, runs, decisions, ledger, `verifyClaim`, the loop.
- Each adapter declares what its harness really delivers (§3.7).
- OpenCode keeps the in-process plugin. Every other harness reaches `GoalCore` through hooks, an MCP server, and a per-project daemon (§3.8).

### 3.2 Goal tools on every harness

**Recommended: one MCP server in the runtime, `cleo-goal mcp`, exposing a tool catalogue extracted from `registerTools`.** Harness-native tool registration stays OpenCode-only.

- **One source, two transports.** Today the 19 tools are closures inside `registerTools()` (`app.ts:4856-5139`). Move each into `src/engine/goal-tools.ts` as `{ name, audience, description, input, run(args, core, caller) }`. OpenCode maps the catalogue onto `ctx.tool.transform` and keeps `options: { namespace: "goal", codemode: false }` (`app.ts:4859`). The MCP server maps the same objects onto `tools/list` and `tools/call`. `GoalRpc.methods.manage.input.properties.target` is already shared this way (`src/rpc.ts:10`, `app.ts:4878`).
- **The server is thin.** It holds a `GoalCore`, never a `GoalApp`. It answers fast: verification never runs inside a tool call (Codex and Kimi time a tool call out at 60 s).
- **Dependency.** Use the official MCP SDK, bundled into `dist/cli.js`. The OpenCode plugin entry stays dependency-free.
- **Registration.** `cleo goal install --harness <h>` writes the server entry into the harness's project config: `.mcp.json`, `.codex/config.toml`, `.agents/mcp_config.json`. Codex honors project config only in a trusted project, so in worktrees CLEO needs the owner's consent for the user-global file, as it already does for Codex hooks (T14999). Kimi and Hermes have only user-global files, so there CLEO passes `--mcp-config-file` when it launches the harness. On Claude Code the same install can ship as a repository plugin that bundles the hooks, the verifier agent and the `/goal` command; its MCP server still goes through the `.mcp.json` approval (S7†).

Who may call what (from `src/engine/state.ts:241-254`, `202-239`, the tool descriptions, and `src/engine/authority.ts`, PR #46):

| Audience | Tools and acts |
|---|---|
| Worker (the session that runs the goal) | `status`, `progress`, `claim`, `block`, `flag`, `wait`, `inventory`, `validate`. It self-manages within its contract and autonomy level (ADR-097 A1 rev 8 §8) |
| Parent (the host-observed session that launched the goal, or a lead above it) | The worker's tools, plus `interview`, `prepare_launch`, `propose_amendment`, `review`, `resolve_amendment`, `recover_divergence`, `provenance`, `migrate` (read-only). Through `manage` it executes `PARENT_ACTS` on the child directly, with no human (`authority.ts:29`; §3.5) |
| Any other session | The same read and staging tools. Its `manage` request becomes the owner decision, as today (`app.ts:4679-4692`); the sensitive acts through the tool are reserved to the parent or a lead above (§3.5) |
| Owner, on the owner surfaces (§3.5) | Typed `/goal …`, TUI RPC acts, native forms and chat: launch, approve, reject, amend, resume, pause, abort, archive, revert, rebase, bless |
| Verifier | `verdict` |

What exists today stays. `goal_manage` turns a model request into an owner decision for every action (`app.ts:4679-4692`), except resume by chat message (`app.ts:4649-4677`). PR #46, now on `main`, adds the parent path beside those: the host-recorded parent, or a lead above it, executes `PARENT_ACTS` directly (`app.ts:4641-4648`), and a sensitive act through the tool from any other session is refused (`app.ts:4604-4614`).

Rejected: harness-native tool registration per harness. It would be four or five registrations of the same schemas, and Claude Code and Codex have no in-process API for it.

### 3.3 Session identity

The only place a harness attests which session is speaking is hook stdin: every harness passes a session or conversation id there (§2). No harness documents passing its session id to an MCP server: **unknown for all five.**

- **Bind at the Stop hook.** When a goal is started for harness H, the run records `harness` and an empty binding. The first Stop for a session seals `binding = (harness, harnessSessionID, runId)` through the store, with a ledger receipt. The id comes from the hook payload, which the model does not write.
- **The tick selects by binding.** It replaces `liveRun()` (`tick.ts:84-107`): the run bound to this session first; then, for runs written before bindings existed, the single unbound live run; if two live runs could match, it holds and names the ambiguity.
- **Several goals in one session** follow the rule `adopt()` already applies (`app.ts:450-459`): a new `runId` replaces the binding only when the previous run is terminal. `findRunForSession` (`app.ts:402-413`) keeps preferring the live generation.
- **MCP calls address the exact run** with the tuple `goal_manage` already requires: `key`, `runId`, `lock` (`rpc.ts:10`). The server checks that the run is live and belongs to its harness and project. The caller is treated as "a goal worker in this project", not as a named session. This limits the damage of a wrong caller to the worker tools, which act only on the run they name.
- **CLEO-driven workers** are bound at spawn, because CLEO creates the session and reads its id from the harness output: `init.session_id` (Claude Code), `thread.started` (Codex), `conversation_id` (Antigravity). Kimi and Hermes: unknown.

Rejected: a per-session token shown to the model in the continuation text. It would be readable from the store by any session that can read files, which is the thing being prevented.

### 3.4 Turn signals and continuation

Every harness gets a hook normaliser that turns its native event into one `turn-ended { outcome, sessionID }` for `GoalCore`. The dispatcher already normalises Claude Code and Codex; it gains the other three.

| Harness | Turn-end signal | Continuation | Limit the adapter must respect |
|---|---|---|---|
| OpenCode | `session.execution.succeeded\|failed\|interrupted` (`app.ts:3030-3034`) | synthetic prompt (`app.ts:2795-2797`) | none |
| Claude Code | `Stop`, `StopFailure`, `Interrupt` | `{"decision":"block","reason": tail}` | 8 continuations without a tool call |
| Codex | `Stop` | `{"decision":"block","reason": tail}` | cap unknown; the reason arrives as a user prompt |
| Antigravity | `Stop` | `{"decision":"continue","reason": tail}` | forced-invocation cap of unknown size; never continue after `USER_CANCELED` or while `fullyIdle` is false |
| Kimi | `Stop` | none in the TUI | one re-trigger per turn: **`continuation` is false** |
| Hermes | `on_session_end` | `async_rewake` on `post_llm_call`: tail on stderr, exit 2 | 20 wakes by default; needs user-global config and first-use consent |

- **The tail note protects itself on Claude Code.** Every continuation ends with an instruction to call `goal_status` once before ending the turn, so the cap resets. `cleo goal install --harness claude` also tells the owner to export `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`, because a hook cannot set an environment variable for the harness that runs it.
- **Kimi and Hermes are first-class only when CLEO drives them.** `cleo orchestrate spawn` starts `kimi --print --input-format=stream-json` or `hermes chat -q --format stream-json` and writes the next turn itself.
- **Where CLEO drives a harness there is a third continuation surface**, `external-prompt`: `claude -p --resume`, `codex exec resume`, `agy --conversation`. It gives back what a Stop hook cannot: a timer for `goal_wait`, a wake after a build finishes, and a prompt after a long verification.
- **Contract injection replaces the OpenCode context hook** (`app.ts:4756-4782`). The block is sent at session start and with every prompt, so a compaction is repaired by the next prompt: `SessionStart` and `UserPromptSubmit` on Claude Code and Codex, `PreInvocation` on Antigravity, `pre_llm_call` on Hermes. Kimi's prompt hooks are not documented as accepting context, so there CLEO puts the block into each turn it writes. The block stays byte-stable.
- **The write guard replaces the OpenCode tool hook** (`app.ts:4784-4814`) with a `PreToolUse` deny on Claude Code, Codex, Kimi and Antigravity, using each harness's tool names. It also covers the files that define hooks, MCP servers and agents, which today the guard does not (`app.ts:5354-5360`). Hermes and driven Kimi declare `guards: false`. There finding 4 in §3.5 applies in full: the worker can write the run record. It is closed by adding a guard where the harness offers one and by phase C's verified events, never by removing an owner path.

What degrades with no live event stream, on every harness in this table: token and cost budgets, the "stalled but working" distinction unless a transcript is readable, steering, and the cooldown.

### 3.5 Owner forms and owner acts: every shipped path stays

This section follows ADR-097 A1 revision 8 (accepted 2026-12-21, sha `9b3d5b95…`) and owner decision (d): never remove shipped functionality, and build full autonomy. Goals run without a human intervening; human owner acts are available but never required. The control that keeps goals honest is **separation of duties plus independent verification**, not proving a human was present (rev 8 §8).

**The shipped owner paths, all kept as owner intent**

| Path | What it does today | Where |
|---|---|---|
| Typed `/goal …` in the goal's own tab | `/goal pause`, `resume`, `abort`, `verify`, `approve C#`, `reject C#`, `amend`, `archive`, `attach`, `revert`, `rebase`, `bless` and `start` run as plugin code | `command()` (`app.ts:4186`), the act cases (`app.ts:4314-4329`), `start` (`app.ts:4260`) |
| RPC (TUI) acts | The command palette and the decision dialog call `rpc.act` with `via: "dialog"` | `app.ts:4833`, `ownerAct` (`app.ts:3611`) |
| Native forms | The composer form for launch, amendment and engine decisions. The host binds the form to the decision, and only its reply dispatches the act | `app.ts:1227`, `1861`, `1451`, `2880-2982` |
| Resume by chat | An explicit "resume" or "continue" from the owner in the goal's tab resumes without a form | `app.ts:4649-4677`, `src/engine/owner-intent.ts:4-28` |
| Launch and amendment by chat | "start the goal" launches the displayed draft; "accept" or "reject" settles the displayed amendment | `app.ts:1334-1374`, `1912-1960`, the prompt hook `app.ts:4728-4753` |

None of these is removed or reclassified. Each already binds its target: a form reply dispatches only the decision it was bound to (`app.ts:2896-2900`), `ownerAct` refuses a second answer and a changed target (`app.ts:3615-3628`), and a chat message is consumed once.

**How they are labelled: phase G, now, a guardrail**

Rev 8 §8 keeps every authority act working in both phases and changes only whether it is a guardrail or a control. PR #46 (T207), merged in `4be3951`, implements phase G:

- **Recorded with actor and surface.** The sensitive acts, bless, approve, reject and rebase (`SENSITIVE_ACTS`, `authority.ts:27`), are journaled with the acting session's id as the harness delivered it and with the source surface: `command`, `rpc` or `tool`. Every entry carries `authority: "guardrail"`.
- **Typed and RPC acts in the goal's own session stay allowed and are audited.** A typed command there is an `authority-act` with standing `worker-session-typed`; a TUI act is one with standing `worker-session-rpc` (`app.ts:3818-3824`, `3839-3844`). PR #46's host test pins both as "stays allowed, audited" (`test/host/parent-acts.test.ts:87-97`).
- **Parent acts.** The parent, or a lead above it, acts on the goal it launched through `goal_manage` with no human. `PARENT_ACTS` are pause, resume, verify, abort, archive, rebase, bless, approve, reject (`authority.ts:29`). Each is journaled as a `parent-act` with standing `parent` or `ancestor`.
- **Briefing shows the label.** Rev 8: "briefing shows it with `authority: guardrail`". `goal_status` returns the most recent authority acts to the worker (`app.ts:4927-4929`).

**What phase G refuses, and for whom (PR #46)**

- **Worker tool acts.** A tool call from the goal's worker, or from anything it spawned, never blesses, approves, rejects or rebases that goal: `lineage-refused` (`authority.ts:7-11`, `109-120`; `app.ts:3830-3837`, `4609-4614`). The worker model has only tools, which is why the typed and RPC paths in that same session are the owner's.
- **Lineage acts on protected changes.** No session in the goal's lineage, the parent included, accepts a protected change: a bless, or a rebase whose range touches a protected path (`authority.ts:109-120`; `app.ts:3678-3697`). A parent may sign off only a `kind: human` criterion; a host or verifier criterion is refused to it.
- **Who the parent is.** Only what the host observed: the session that invoked the fresh start, never a tool argument, a contract field or an environment variable (`authority.ts:20-23`; `app.ts:2264`). Rev 8 §8 says the same: `CLEO_SESSION_ID`, `CLEO_AGENT_ID`, `--session`, role names and the git author never name an authority.

**What phase C adds, after cleocode T15383, T15381 and T15382**

Rev 8 §8: per-agent keys held by a broker that signs only for the harness-bound session; typed acts, parent acts and parent-bound events signed by the actor's key and verified on read; a typed act refused when its keystroke sender is not that session's own agent; lineage separation becomes enforcement. No path is removed. Until T15383 lands a signature cannot tell lead, worker and verifier apart, which is why phase G is a guardrail. This note designs no signature scheme.

**Findings that stay open until then**

These are risks. Each is closed additively, around the shipped paths.

1. **Owner intent is read from text (finding 6).** Typed commands, chat resume and chat launch all trust a message, and a hostile agent that can reach the prompt channel can produce the same text. Rev 8 says it in its own words: phase-G checks "stop honest mistakes and casual self-approval" and "do not stop a hostile agent". Closure: phase G labels every act with its actor session and surface; phase C signs it and verifies it on read.
2. **A worker can write the run record where there is no write guard (finding 4).** On a harness without a `PreToolUse` deny the agent can write `run.json` and the ledger, and `verifyClaim` honours a `pass` recorded `by: "human"` (`src/verify/pipeline.ts:178-181`). Closure: add the guard on harnesses that offer one (§3.4); report `guards` as a capability where they do not (§3.7); in phase C each authority event is verified on read, "so a row inserted by raw SQL is never trusted" (rev 8 §8).
3. **A hook or permission host can answer a form on some harnesses.** Claude Code documents a `PreToolUse` hook and a `-p` permission host supplying an `AskUserQuestion` answer; Codex documents a `PostToolUse` hook replacing a tool result (§2). Closure: record the integrity of the harness's hook, MCP and agent configuration beside every form answer, then phase C's keystroke-sender check.
4. **The runtime's own continuation can read as a user message.** On Codex a Stop block "acts as a new user prompt"; on Claude Code `UserPromptSubmit` fires for self-started turns. OpenCode already keeps its own messages out of chat intent by their `metadata.goal` tag (`src/engine/owner-intent.ts:14`). Closure: each adapter marks the continuations it issues, so the chat-intent readers never match one. That is a requirement on §3.4, not a change to the readers.
5. **A typed value in a native form counted as consent (PR #42).** An answer must equal an offered option's label; a custom value is commentary. PR #42 fixes launch and amendment forms; decision forms still use the option index as the value (`src/engine/decisions.ts:16`).

**Per-harness attestation: an additional proof where it exists**

A harness can say more about an answer than "it arrived on this surface". That is recorded on the act as an additional proof. It never replaces a shipped path, and where a harness offers none the typed command is still a typed act with its surface and its session. Rev 8 does not say whether such a proof changes an act's standing, and this note does not decide it.

| Harness | What the host itself attests about an answer | What it does not attest |
|---|---|---|
| OpenCode | A composer form reply and a TUI act are host events the model cannot emit; the form id is bound to the decision (`app.ts:2896-2900`) | Chat text: it arrives from the composer or from the server's prompt API |
| Claude Code | An MCP elicitation dialog is Claude Code's own, and the reply returns in the server process | Prompts and transcript files; `UserPromptSubmit` fires for self-started turns, and a hook or a `-p` permission host can answer `AskUserQuestion` |
| Codex | On the app server the client answers `tool/requestUserInput` or `mcpServer/elicitation/request` | Prompts: a Stop block "acts as a new user prompt"; a `PostToolUse` hook can replace a tool result |
| Antigravity | `ask_question` in the App, IDE or CLI; in the SDK `on_interaction` returns the answer to the embedding program | Headless `ask_question`: unknown |
| Kimi | `AskUserQuestion` in the TUI | Print mode answers questions itself |
| Hermes | `clarify`; approval transports with request-bound decisions; `approvals.approvers` names who may answer in shared chats | A hook script edited after its first-use consent is still trusted |

**The typed equivalent where no native form exists.** On Claude Code the `/goal …` command can ship as a plugin command (S7†). Elsewhere it is a slash command where the harness has them, or the `cleo goal` verb typed by the owner in their own terminal. Both are typed acts: recorded with `source: "command"` and the receiving host session, labelled `authority: "guardrail"`, and journaled as an `authority-act` when the session is the goal's own worker, exactly as on OpenCode. The `cleo goal` act verbs do not exist yet; adding them is additive.

**By act**

| Act | Shipped paths that stay | Phase G refuses, and for whom (PR #46) | Phase C adds |
|---|---|---|---|
| Approve, reject a `kind: human` criterion | Typed `/goal approve C#` and `/goal reject C#` (`app.ts:3985-4006`); the `needs_review` decision form (`app.ts:3395`); the TUI act; the parent's `goal_manage`. T278: a criterion without `owner: true` is routine and may also be settled through CLEO — `ocg approve <slug> --criterion <C#> --run … --lock … --decision <id>`, proven by the owner's own answer or by a stored decision the lead's agent recorded from outside the lineage, and honoured only after the engine re-verifies it | By tool: from the worker or anything it spawned, always; from the parent or a lead above it, for a criterion that is not `kind: human` | Signed and verified on read. A parent's approval writes `parent-verdict` and never counts as a `cleo review verdict` (rev 8 §8) |
| Resume, pause, verify, abort, archive, revert | Typed `/goal …`; TUI acts; resume by chat (`app.ts:4649-4677`); the owner-operation form that a `goal_manage` request raises (`app.ts:4679-4692`) | Nothing: these are not sensitive acts. A parent or a lead above executes them directly through `goal_manage` | Parent acts signed. A parent's resume never resets an exhausted budget (rev 8 §8) |
| Launch | The native launch form (`app.ts:1227`); typed `/goal start`; launch by chat (`app.ts:1334-1374`); the TUI start act | Nothing on the owner surfaces. The parent-bound event is written by the host from the session it saw launching | The event signed by the parent |
| Amend | The native amendment form (`app.ts:1861`); typed `/goal amend confirm`; accept, reject or comment by chat (`app.ts:1912-1960`) | Nothing. A parent's amendment keeps the launch invariants: protect list a superset, autonomy and budget within the parent's | Rev 8 names no signature step for amendments |
| Rebase | Typed `/goal rebase` (`app.ts:3905`); the parent's `goal_manage` rebase. Before PR #46 a model-called rebase was refused outright; PR #46 replaced that with the rule in the next column | By tool: from every session that is neither the parent nor a lead above it; from the parent or a lead above it when the range touches a protected path. Rev 8 also refuses a typed rebase over protected paths to every lineage session; PR #46 as merged audits it instead (§6, item 4) | Typed acts signed |
| Bless | Typed `/goal bless <path> [commit]` (`app.ts:3944`) | By tool: from every session that is neither the parent nor a lead above it; from the parent or a lead above it always, because a bless is a protected change. A typed `/goal bless` in the goal's own session is journaled as an `authority-act`, not refused; rev 8 reads differently (§6, item 4) | Signed-commit verification (R2, cleocode T15382) as a later strengthening, not a precondition. The one-click Bless in the INTEGRITY form, offered to the owner and to the parent, is open-goal T197 (rev 8 §8) |
| Parent acts (rev 8 §8) | `goal_manage` from the host-recorded parent or a lead above it; or a message to the worker, which its runtime executes after checking the parent link | Bless and protected rebases, and approvals of criteria that are not `kind: human` (above) | The parent's signature checked |

What a typed act does today is unchanged, and PR #46 adds around it. `/goal approve C3` still writes `by: "human"` on the criterion and one ledger line (`app.ts:3985-4006`). PR #46 adds the acting session to that line (`app.ts:3991`) and, when the command is typed in the goal's own session, an `authority-act` entry beside it (`app.ts:3839-3844`).

A session outside the lineage, the owner or another lead, can always act: "R1 or a key outside the lineage may always act" (rev 8 §8; `authority.ts:18`).

PR #42's `nativeForms` option keeps the OpenCode question-tool path testable and changes none of this.

A form offers concrete options: each a label and a one-line consequence, as `decisionChoices` builds them today (`src/engine/decisions.ts:15-17`). Where the surface caps the count (Claude Code 4 per question, Codex 3), a longer decision such as the start picker is paged, with "More" as the last option.

Rejected: mining `AskUserQuestion` and `request_user_input` answers from the transcript *in place of* a shipped path. A transcript is a file the agent may write, and on two harnesses it also holds the runtime's own continuation text.

### 3.6 The independent verifier where there is no child session

**Recommended: a neutral "run a read-only sub-agent and return its transcript" surface that each adapter fills, consumed by the reducers that already exist.**

```ts
// src/verify/runner.ts
type ReadOnlyAgentRun = (request: {
  prompt: string; readRoots: string[]; budgetMs: number; maxTurns?: number
  model?: { ref: { providerID: string; id: string; variant?: string }; label: string }
}) => Promise<{ done: "completed" | "timeout" | "failed"; messages: unknown[]; structured?: unknown; model: string | null }>
```

- `runVerifier` (`app.ts:3426-3564`) splits in two: the prompt builder, and the reducer sequence `verdictsFromTranscript`, then `parseFallbackVerdicts`, then `verifierCause` and the evidence write (`app.ts:3531-3558`, `5178-5194`, `5245`, `5275`). The reducers stay as they are and accept the transcript each runner returns. T201's slice 2 moves them to `src/verify/verifier-transcript.ts`; the runner takes them from there.
- `verifyClaim` keeps its contract: a `VerifierRun` (`pipeline.ts:33`), quotes re-read by `checkQuotes` (`pipeline.ts:127`).
- The adapter's `verification` surface gains `{ kind: "detached-read-only", run: ReadOnlyAgentRun }` beside `verifier-child` and `host-only`.

How each harness runs a verifier that is read-only by construction, not by instruction:

| Harness | Runner | Read-only because |
|---|---|---|
| Claude Code | `claude -p --agents <json> --agent goal-verifier --output-format stream-json --verbose`, agent `tools: ["Read","Grep","Glob"]` | the host restricts the agent to its tool list |
| Codex | `codex exec --sandbox read-only --json` | the OS sandbox; an in-session subagent is rejected because it inherits the worker's sandbox |
| Antigravity | `agy -p --output-format json --json-schema <verdicts> --agent goal-verifier` | the agent's `tools:` list; `structured_output` is schema-enforced |
| Kimi | `kimi --agent-file goal-verifier.yaml --print --output-format=stream-json`, `tools: [ReadFile, Glob, Grep]` | the agent file's tool list (print mode auto-approves tools, so the list is the only control) |
| Hermes | `hermes chat -q --format stream-json --toolsets <read-only set>` | the toolset; the read-only set's name is unknown |

Sources: S5†, S6†, S19†, S22†, S29, S33, S45†.

- **It cannot run inside a Stop hook today.** A round is budgeted at 240 s (`app.ts` `verifierTimeoutMs`); the tick gets 30 to 60 s. Until the daemon in §3.8 exists, the tick runs the round synchronously with `budgetMs = tick deadline − elapsed − margin`, and a round that does not finish fails closed with its cause, as a timeout does now (`app.ts:3552-3558`). With the daemon, the tick starts the round, holds, and the daemon re-prompts the session when the verdict lands.
- **Independence is kept:** the runtime builds the prompt; the worker never does. The verifier's answer is untrusted until the host re-reads its quotes.

Rejected: letting the worker spawn the verifier through the harness's own subagent tool. The worker would write the prompt, and on Codex and Hermes the child keeps the worker's tools.

### 3.7 Capability declaration, refusal at start, reporting

- **One adapter per harness and mode.** `adapterFor(name, { mode: "interactive" | "driven" })`. `HarnessName` gains `"antigravity"` (`harness.ts:31`).
- **Booleans stay booleans; the vocabulary grows.** `harness-adapter.test.ts` requires each capability to be a boolean backed by a surface. Add `guards`, `inject`, `wait`, `usage`, `elicitation`, `headless`, `sessionBinding`, `interrupt`. Set `continuation: false` for Kimi in interactive mode. Numeric limits (Claude Code's 8, Hermes's 20) ride on the adapter's `identity()`, not on a capability.
- **A contract says what it needs.** `requiredCapabilities(contract)`: `verifier` when any check is `kind: verifier` or `verification.mode` is not `host`; `forms` when any check is `kind: human`; `continuation` for every goal. `guards` is declared and reported (finding 4 in §3.5), not refused on.
- **Refuse at start.** `startGoalLocked` already rehearses command checks before creating a run (`app.ts:2218-2246`). The capability rehearsal runs beside them and refuses with `E_CAPABILITY_UNSUPPORTED`:

  > Claude Code cannot run this goal: criterion C3 needs the independent verifier, which this harness does not provide here. Run it on OpenCode, or make C3 a host check.

  This moves today's fail-closed from after the work to before it.
- **Report with the harness name.** One function, `unsupportedCapability(adapter, need)`, returns `{ harness, harnessVersion, capability, neededBy, remedy }`. It reaches three surfaces: the refusal text; a `capability-unsupported` ledger event, replacing the silent `tools-unsupported` write to `_errors` (`app.ts:4848-4851`); and the owner. On the owner's screen it needs the Stop answer's `systemMessage`, which the Claude Code and Codex Stop hooks both accept and CLEO's dispatcher strips (§2.6), so CLEO must forward it. Until then `cleo goal status` and briefing carry it.
- **Re-check at every Stop.** A run that reaches a capability it lost mid-run (a hook removed, a harness configuration changed since start) is reported the same way and held.

### 3.8 Load path, and what can ship first

- **P1 (Node).** `cleo-goal mcp`, the verifier runners and the daemon run on Node. The bin's floor must become `>=24.16`; it is `>=22.14.0` today (`package.json`). `app.ts` uses `Bun.spawn`, `Bun.YAML` and `Bun.sleep` (`app.ts:61`, `2871`, `4106`, `4119`), which is one more reason the catalogue and `GoalCore` must not import it.
- **P2 (Bun in OpenCode).** Unchanged and still blocked on macOS: the T199 spike measured Bun 1.4.2 failing with `SQLITE_OMIT_LOAD_EXTENSION`. OpenCode keeps its own store adapter until the ADR's step 5, then reaches core through the `cleo serve` seam until the core change lands, as the spike recommends.
- **P3 (load discipline).** Core is dynamic-imported in the hook entry and the runtime boot. `cleo-goal mcp` and the daemon are runtime boots: one instance per process.
- **P4 (daemon).** Rev 8 calls one long-lived `cleo serve` per project a fallback, and says it does not exist yet: it is new work, tracked as cleocode T15380. For hook harnesses it is the primary host process: it owns verification longer than a hook deadline, the `goal_wait` timer, the wake after an external process, the re-prompt of an idle session, and the engine memory that a fresh `cleo-goal tick` process loses on every call (`app.ts:57`, `141`). The MCP server reaches it over the project socket. Still one process per project, never one per call. The T199 spike measured what a per-Stop process pays instead: a one-time import of 487 ms and a first call of 149 ms on Node 24.21, on every turn, against a read median of 0.26 ms once loaded (`spikes/core-inprocess/REPORT.md`, PR #40).

How the runtime is loaded on each harness:

| Harness | Turn-end entry | Tools entry | Owner acts | Work longer than a hook |
|---|---|---|---|---|
| OpenCode | in-process events | plugin `tool.transform` | typed `/goal`, TUI RPC acts, native forms, resume by chat | in-process |
| Claude Code | `.claude/settings.local.json`: `cleo hook stop --provider claude-code` | `.mcp.json`: `cleo-goal mcp` | typed `/goal` (plugin command), native form by elicitation | daemon, or `claude -p --resume` |
| Codex | `$CODEX_HOME/hooks.json` or `.codex/hooks.json`: `cleo hook stop --provider codex` | `.codex/config.toml`: `cleo-goal mcp` | typed `/goal` or `cleo goal` verb; native form on the app server (TUI: unknown) | daemon, or `codex app-server` |
| Antigravity | `.agents/hooks.json`: `cleo hook stop --provider antigravity` | `.agents/mcp_config.json`: `cleo-goal mcp` | typed `/goal` or `cleo goal` verb (native form: unknown) | daemon, or `agy --conversation` |
| Kimi | `~/.kimi/config.toml` (Beta), or none | `--mcp-config-file`: `cleo-goal mcp` | typed `/goal` or `cleo goal` verb | CLEO-driven over stream-json |
| Hermes | `~/.hermes/config.yaml`: rewake hook | `mcp_servers`: `cleo-goal mcp` | typed `cleo goal` verb; `clarify` or an approval transport | CLEO-driven, or daemon |

Every owner act in that column is a typed act or a native form, journaled with its source surface and `authority: "guardrail"` (§3.5). Every cell runs on Node under P1 and loads core under P3. `cleo hook stop` is the hook entry; once `packages/goal` is in the monorepo (ADR migration order step 3) it calls the tick in-process instead of spawning `cleo-goal tick` (`stop-dispatch-entry.ts:434-477`).

| Ships before the contract and store consolidation (ADR steps 4 and 5) | Needs it |
|---|---|
| Per-harness adapters, start-time refusal, owner report (§3.7) | nothing in CLEO |
| `GoalCore` split and the `this.ctx` seam (§4) | nothing |
| Tool catalogue and `cleo-goal mcp` on the runtime's own store (§3.2) | P1 |
| Guards, context injection, binding at Stop (§3.3, §3.4) | dispatcher providers for Kimi, Antigravity and Hermes (T13822 pilots) |
| Neutral verifier surface and runners (§3.6) | P1 |
| Typed `/goal` and native forms on each harness, journaled with actor session and source surface as `authority-act` guardrail entries; worker tool acts and lineage protected changes refused (§3.5) | T207 (PR #46, merged) on OpenCode, against the current store; the harness's own session id (§3.3) |
| Authority events written only through `goals.owner.*` | ADR step 5 (rev 8 §4) |
| One-click Bless in the INTEGRITY form | open-goal T197, after step 5 (rev 8 §8) |
| Phase C: typed acts, parent acts and parent-bound events signed and verified on read | cleocode T15383, T15381, T15382 (rev 8 §8) |
| The per-project daemon | cleocode T15380 (rev 8 §2) |
| Capability reports and authority acts in `cleo briefing` | T15374 (rev 8 §7, §8) |
| Parent-bound events written by the host from the session it saw launching; CLEO-driven workers | `cleo orchestrate spawn --goal` (ADR step 7), T14380 |

## 4. Routing the existing `this.ctx` calls through the HarnessAdapter

`app.ts` has 61 `this.ctx.` uses at `4be3951`. The seam is consulted at eight uses (`app.ts:202`, `203`, `2255`, `2762`, `2764`, `3292`, `4848`, `4849`); every other host call goes straight to `this.ctx`. The constructor takes the host context (`app.ts:183`); after the change only `src/server/index.ts:22` touches `Plugin.Context`, to build the OpenCode adapter.

| `app.ts` lines | Host call | Capability | Adapter surface |
|---|---|---|---|
| 2861 | `ctx.event.subscribe` | events | `adapter.events.subscribe(signal)`; absent on Stop-only harnesses, where the tick synthesises `turn-ended` |
| 2985-3005, 3026, 3030-3042 | event-type dispatch (busy, steer, tool count, usage, compaction, deleted) | events, steering, usage | one normalised `HarnessEvent` union from the same surface |
| 2795, 2797 | `ctx.session.synthetic`, `.prompt` (continuation) | continuation | `adapter.continuation(tail, reason).send()` |
| 1035 | `ctx.session.synthetic` (notice row) | notices | `adapter.notice(text)`; OpenCode keeps the synthetic row, others get a ledger event, never a user-role message |
| 1029, 1239, 1390, 1870, 1992, 3704, 3718, 4257, 4386, 4401 | `ctx.session.prompt` (decision ask, revise, decompose, `/goal new`, intent) | continuation, forms | `adapter.prompt({ text, skill? })`; a harness without skills gets the skill body inlined |
| 1229, 1250, 1310, 1503, 1562, 1862, 1957, 2096 | `ctx.session.form.create`, `.get`, `.cancel` | forms | `adapter.forms.ask(decision)`; OpenCode `native-ask`; another harness uses its native form where it has one, else the typed act (§3.5) |
| 1338, 1704, 2134, 3581, 3664, 4461, 4572 | `ctx.session.get` (location, parent, model, liveness) | session info | `adapter.session.info(id)`; hook harnesses answer from the Stop payload. PR #46's `standingIn` reads the session's `parentID` chain through it (`app.ts:3660-3675`) |
| 1346, 1930, 4652 | `ctx.session.context` (launch, amendment and resume by chat) | transcript | kept (§3.5): `adapter.ownerChat(session)` returns the owner's latest message, minus the continuations the runtime itself issued |
| 2140, 3449 | `ctx.session.create` (fresh kickoff, verifier child) | start, verifier | `adapter.spawn({ agent, prompt, readOnly, model })` |
| 3501-3563 | `ctx.session.prompt`, `.wait`, `.context`, `.interrupt`, `.remove` on the verifier child | verifier | `adapter.verification.run` (§3.6) |
| 2077, 4708, 4720 | `ctx.session.interrupt` | interrupt | `adapter.interrupt(id, { resume })`; absent on hook harnesses |
| 3588 | `ctx.model.default` | model | `adapter.defaultModel()` |
| 303-306 | `ctx.tool`, `command`, `skill`, `agent` `.reload` | hot reload | `adapter.reload?()`; OpenCode only |
| 4020, 4027 | `ctx.plugin.list`, `ctx.app.version` | version | `adapter.provenance()` |
| 4051, 4081, 5142 | `ctx.agent.transform`, `ctx.tool.transform` | tools | `adapter.registerTools(catalogue)`, `adapter.registerVerifierAgent()` |
| 4109 | `ctx.skill.transform` | skills | `adapter.registerSkill()` |
| 4173 | `ctx.command.transform` (`/goal`) | commands | `adapter.registerCommand("goal")`: the typed `/goal` path on every harness that has commands (§3.5) |
| 4728, 4756, 4776, 4784 | `ctx.session.hook("prompt" \| "context" \| "compaction")`, `ctx.tool.hook("execute.before")` | guards, inject, chat intent | `adapter.guards.onToolCall(tool, input)`, `adapter.inject.context(session)`, `adapter.inject.onCompaction(session)`, `adapter.onUserPrompt(session)` for launch, amendment and resume by chat (§3.5) |
| 4818 | `ctx.rpc.register` (TUI) | tui | OpenCode only; `tui` stays false elsewhere |

The count was 60 at `44285bf`. PR #47 removed the `ctx.options.version` use, and PR #46 added the `session.get` in `standingIn` (`app.ts:3664`).

The proof for AC3 is a unit test that reads `src/server/app.ts`, finds every `this.ctx.` outside the constructor and the allow-listed adapter factory, and fails with the list.

## 5. Phased delivery

The project proves loop behaviour with host tests against a scripted provider at OpenCode's model boundary. For another harness there are two boundaries to script: the Stop payload on stdin, which `test/host/claude-harness.test.ts:67-175` already drives through the real `cleo` dispatcher, and the harness CLI's output stream for the verifier. A fixture script standing in for each CLI, emitting the documented stream shapes from §2, is the equivalent proof; an opt-in test behind `skipIf(!Bun.which("claude"))` adds one real round. The Codex smoke test still reads the project `.codex/hooks.json` (`claude-harness.test.ts:196-209`), which CLEO no longer writes; it is fixed with Phase 1.

| Phase | Claude Code agent | Codex agent | Kimi agent | Antigravity agent | Depends on | Proof |
|---|---|---|---|---|---|---|
| **0. Honest matrix, early refusal** | Unchanged; a goal it cannot run is refused at start and named | same | `continuation` corrected to false | gets a name | nothing | per-harness profile tests; `requiredCapabilities` against contract fixtures; report shape; the AC3 grep test |
| **1. Hook foundation** | Goal folder guarded; contract injected; run bound to its session | same | Install only | Stop continuation installed | CLEO T13822 pilots (dispatcher providers for Kimi, Antigravity, Hermes) and hook writers for `.agents/` | install-and-Stop tests per harness asserting the installed file, event and decision string |
| **2. Tools over MCP** | All worker and lead tools | same | In driven mode | All worker and lead tools | P1; `cleo goal install` writes the MCP entries | unit tests of the catalogue on both transports; a host test listing tools through the installed config |
| **3. Verifier through the Stop tick** | A `verifier` criterion is verified | same | Driven mode | A `verifier` criterion is verified | P1 | T200 AC1: fixture runner emitting each CLI's documented stream; verdict `by: "verifier"`, quotes re-read; timeout fails closed |
| **4. Owner paths kept on every harness** | Typed `/goal` and a native form, journaled as `authority-act` guardrail entries; worker tool acts refused | same | Typed `/goal` | Typed `/goal` | T207 (PR #46, merged); the harness's own session id (§3.3) | a typed act in the goal's own session is journaled with `authority: "guardrail"` and takes effect; a worker tool act gets `lineage-refused`; a form answer equal to an offered label resolves, and a custom value is commentary (PR #42) |
| **5. CLEO-driven workers** | Spawned, waited, woken, steered | same | First-class for the first time | First-class | T15358, P1 to P4 (T15380 for `cleo serve`), ADR steps 3 to 5, T14380, T15374 | one goal per worker driven end to end with no owner prompt |

Phase 0 satisfies T200 as filed. Phases 1 to 3 make Claude Code, Codex and Antigravity first-class in the owner's own terminal. Kimi becomes first-class at Phase 5.

All six phases sit inside the ADR's phase G. Phase C, after cleocode T15383, T15381 and T15382, signs the authority acts these phases record and verifies them on read. Nothing shipped in Phases 0 to 5 is removed when it lands.

## 6. Where this needs the ADR to change, or confirms it

**Confirms, against ADR-097 A1 revision 8**

- **The seam (rev 8 §1).** CLEO owns the protocol and the state; the runtime reaches it only through `@cleocode/core/goal`, loaded by dynamic import and never bundled; the runtime reads no `.cleo/` file and no SQL. Every entry point in §3.8 uses the runtime's own store until step 5, which rev 8's Consequences allow, and then that module. Authority events go through `goals.owner.*`, the only writer rev 8 §4 allows for them.
- **One seam, declared capabilities** (rev 8 §6, open-goal T200).
- **Preconditions P1 to P4** (rev 8 §2), including that `cleo serve` is new work under cleocode T15380.
- **Owner acts** (rev 8 §8, owner decisions (c) and (d)). Typed commands, RPC acts, native forms and chat stay as owner intent. Phase G is a guardrail; phase C adds signatures. §3.5 adds per-harness paths beside them and removes none.
- **Lineage rules** (rev 8 §8; PR #46). Worker tool acts and lineage acts on protected changes are refused. The parent is the host-observed launching session. Grantees and parents are named by key fingerprint, never by `CLEO_SESSION_ID`, `CLEO_AGENT_ID`, `--session`, a role or the git author. §3.3's binding uses the session id the harness delivers, for the same reason.
- **One-click Bless and R2** (rev 8 §8). Bless is offered to the owner and to the parent; signed-commit verification is a later strengthening, not a precondition. Open-goal T197, after step 5.
- **Phase C order** (rev 8 §8): after cleocode T15383, T15381 and T15382. This note depends on it and designs no signature scheme.
- **The app.ts split** (T201, `docs/research/app-split-plan.md`, PR #48): its ports are the host methods the adapter supplies, its slices 9 and 10 move the owner-chat paths verbatim, and whatever phase C adds lands inside the new modules as an addition.

**Still differs from rev 8.** Each is a change unless marked open.

1. **Capability vocabulary (rev 8 §6).** Change. `continuation: boolean` is false for Kimi and hides the Claude Code and Antigravity caps. Add the §3.7 keys and put numeric limits on the adapter identity.
2. **P4 as a fallback (rev 8 §2).** Change. For hook harnesses the per-project daemon is primary (§3.8): a hook deadline is shorter than one host check.
3. **Guardrail entries outside rev 8's event list (rev 8 §4, §8).** Change, small. Rev 8 names six typed events: `parent-bound`, `authority-revoke`, `parent-act`, `parent-verdict`, `protected-bless` and `owner-act`. PR #46 also writes `authority-act` and `lineage-refused`. Either the list grows by two, or the implementation maps them onto `owner-act`. Rev 8 does not say.
4. **A typed bless in the goal's own session (rev 8 §8, "Typed acts").** Open. Rev 8 says typed acts "follow the lineage rules whichever session types them", and that T207 "durably closes the shipped typed-bless gap, without removing the command". PR #46 as merged journals a typed act in the goal's own session as an `authority-act` guardrail and lets it take effect. Its two last commits are titled "keep the owner's typed /goal and native forms in the worker session" (`cd33ea4`) and "the RPC is the owner surface; only tool calls are refused for the worker" (`9453d44`); their diffs were not read. §3.5 describes PR #46 as merged, as the lead directed. Which reading the ADR keeps is for the lead.
5. **The seam API draft (rev 8 §1).** Change. It has goal-to-work binding (`goals.bind`) but no harness-session binding and no capability report. The §4 field list already has `owner_session` and `harness`; add a binding receipt and a `harness_mode`.
6. **§9 and the tick contract.** Change. The tick's stdout must be allowed to carry `systemMessage` for a capability report, and the dispatcher must forward it. `STOP_DISPATCH_PROVIDERS` needs Kimi, Antigravity and Hermes; `SESSION_END_PROVIDERS` can gain Codex, with its lazy firing noted.
7. **Phase C on the other harnesses (rev 8 §8).** Open. Rev 8 names the keystroke sender through Orca and the host session through the OpenCode plugin. Which fact plays each role on Claude Code, Codex, Antigravity, Kimi and Hermes is not stated. §3.3 proposes the session id from hook stdin.
8. **Migration order (rev 8).** Confirmation, with a scheduling note. Step 7 names harness capabilities. The pieces in §3.8's first table need only the runtime's own store, which the Consequences allow until step 5, and T207 lands "against the current store", as rev 8 §8 says.
9. **"What leaves open-goal" (rev 8).** Change, small. `src/engine/cleo-runner.ts` is listed for retirement. The Node runners and the daemon need a Node-safe process runner in its place.

## 7. Open questions, separately for the owner and the lead

**Already answered by ADR-097 A1 revision 8 or owner decision (d)**

- Must a typed command or a chat resume give way to a form or a signature? No. Rev 8 §8 and decision (d): every shipped owner path stays as owner intent, and signatures are additive in phase C, after cleocode T15383.
- Does a goal need a human? No. Rev 8 §8: goals run without a human; a lead or orchestrator drives the goals it launched, and workers self-manage. Human owner acts are available and never required.
- May a lead bless, or rebase over, protected paths? Only with the rev 8 exception: a recorded `cleo review verdict` from a reviewer outside the lineage (rev 8 §8).
- Is one-click Bless conditional on a signed commit? No. R2 signed-commit verification is a later strengthening (cleocode T15382), not a precondition (rev 8 §8).

**For the owner**

| # | Question | Recommended answer | Cost of getting it wrong |
|---|---|---|---|
| O1 | Until phase C lands, an owner act on a harness without a write guard is audited, not enforced: a worker there can still write the run record (finding 4), and on two harnesses a hook can answer a form (finding 3). Accept that until T15383, or raise T15383's priority? | Accept it, as rev 8 already does for phase G, and raise T15383's priority. Rev 8 §8: "The honest guarantee is detection and audit, not prevention". | Accepted with no priority: forged approvals stay possible on those harnesses for the life of phase G. Refused: shipped paths would have to be removed, which decision (d) forbids. |
| O2 | Kimi and Hermes keep hooks and MCP config in user-global files (§2.3, §2.5). May CLEO write there? | Ask per project, as CLEO already does for Codex hooks (T14999), and drive Kimi and Hermes with project config files where the harness allows it. | Writing `~/.kimi` or `~/.hermes` unasked breaks CLEO's own rule; never writing leaves two harnesses second-class. |
| O3 | `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP` is an environment variable of the owner's own Claude Code process. Will the owner export it? | Yes, when `cleo goal install --harness claude` says so. The tail note protects itself either way (§3.4). | Not exported: an interactive goal on Claude Code stops after 8 tool-free continuations. |

**For the lead**

| # | Question | Recommended answer | Cost of getting it wrong |
|---|---|---|---|
| L1 | Is a typed `/goal bless` in the goal's own session refused or audited? Rev 8 §8 applies the lineage rules to typed acts; PR #46 as merged audits it as an `authority-act` (§6, item 4). | Decide it in the ADR text, then make PR #46 and rev 8 say the same thing. | Left open: the ADR claims a closure the runtime does not implement, or the runtime refuses an act the owner was told stays. |
| L2 | Do `authority-act` and `lineage-refused` join rev 8's typed events, written through `goals.owner.*`? (§6, item 3) | Add both. A guardrail entry and a refusal are what `cleo goal audit` must show in phase G. | Not added: either they pass as ordinary receipts, outside the authority audit, or the store refuses them. Rev 8 does not say which. |
| L3 | May the per-project daemon be promoted from fallback to primary? | Yes. Without it, verification and `goal_wait` are bounded by a 30 to 60 s hook deadline. | No: long checks fail closed and `goal_wait` never works outside OpenCode. |
| L4 | Does any harness pass its session id to an MCP server? | Assume no; bind at the Stop hook and address runs by tuple (§3.3). | If one does and we ignore it: a worker tool call from a stray session can act on another run's progress. |
| L5 | Which fact plays "keystroke sender" and "host session" on each non-OpenCode harness in phase C? (§6, item 7) | The session id from hook stdin (§3.3), recorded on every act with its source surface. | Undefined: phase C's typed-act refusal cannot be evaluated on those harnesses. |
| L6 | Does a per-harness attestation change an act's standing, or is it only recorded? (§3.5) | Record it on the `authority-act` entry as an extra proof; leave standing to the lineage rules. | Treated as standing: two classes of owner act appear, which rev 8 does not define. |
| L7 | Which form-attestation paths are real? Not verified from documentation: Codex MCP elicitation in the TUI; whether a Codex hook can answer `request_user_input` before the owner sees it (Claude Code documents that a hook can); Antigravity MCP elicitation and headless `ask_question`; Kimi `PostToolUse` for `AskUserQuestion`, and Kimi MCP elicitation | Treat every unverified path as absent, so no act depends on it, and measure each in a half-day spike before Phase 4. | An auto-approved or hook-supplied answer is taken for a host-attested one. |
| L8 | May the tick carry `systemMessage`? | Yes, for capability reports only. | No: an unsupported capability reaches the owner only through `cleo briefing`. |
| L9 | How large are Antigravity's forced-invocation cap and the Codex Stop cap? | Unknown until measured; the adapters assume they are small and throttle themselves. | A loop that dies silently mid-goal. |

Two need a decision soon: O1 from the owner, L1 from the lead.

## 8. Sources

All pages were retrieved on 2026-12-21. Where the fetch tool served a crawl taken earlier than that, the crawl date is given. † marks a fact read through the Context7 index of the same page.

**Claude Code**

- S1 Hooks reference: https://code.claude.com/docs/en/hooks
- S2 Run Claude Code programmatically: https://code.claude.com/docs/en/headless
- S3 MCP: https://code.claude.com/docs/en/mcp †
- S4 MCP quickstart: https://code.claude.com/docs/en/mcp-quickstart †
- S5 Sub agents: https://code.claude.com/docs/en/sub-agents †
- S6 CLI reference: https://code.claude.com/docs/en/cli-reference †
- S7 Loading plugins: https://code.claude.com/docs/en/plugins/loading †
- S8 Agent SDK, Python: https://code.claude.com/docs/en/agent-sdk/python †
- S9 Settings reference: https://code.claude.com/docs/en/settings-reference †

**Codex**

- S10 Hooks: https://developers.openai.com/codex/hooks
- S11 Model Context Protocol: https://developers.openai.com/codex/mcp (crawl 2026-12-20)
- S12 Subagents: https://developers.openai.com/codex/subagents (crawl 2026-12-18)
- S13 Non-interactive mode: https://developers.openai.com/codex/noninteractive (crawl 2026-12-17)
- S14 App Server: https://developers.openai.com/codex/app-server
- S15 `request_user_input` schema: https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/handlers/request_user_input_spec.rs †
- S16 Tool availability by mode: https://github.com/openai/codex/blob/main/codex-rs/tools/src/tool_config.rs †
- S17 Hook event names: https://github.com/openai/codex/blob/main/codex-rs/hooks/src/lib.rs †
- S18 Hook output parser: https://github.com/openai/codex/blob/main/codex-rs/hooks/src/engine/output_parser.rs †
- S19 Shared CLI options (`--sandbox`): https://github.com/openai/codex/blob/main/codex-rs/utils/cli/src/shared_options.rs †
- S20 Sandbox modes: https://github.com/openai/codex/blob/main/codex-rs/protocol/src/config_types.rs †
- S21 Subagent inherits the parent's sandbox: https://github.com/openai/codex/blob/main/codex-rs/core/src/agent/child_config.rs †
- S22 `codex exec --json` events: https://github.com/openai/codex/blob/main/codex-rs/exec/src/exec_events.rs †
- S23 `codex exec` CLI: https://github.com/openai/codex/blob/main/codex-rs/exec/src/cli.rs †
- S24 Project-local MCP server test: https://github.com/openai/codex/blob/main/codex-rs/core/src/config/mcp_config_tests.rs †

**Kimi Code CLI**

- S25 Hooks (Beta): https://moonshotai.github.io/kimi-cli/en/customization/hooks.html (crawl 2026-10-27)
- S26 Config files: https://moonshotai.github.io/kimi-cli/en/configuration/config-files.html (crawl 2026-10-13)
- S27 Model Context Protocol: https://moonshotai.github.io/kimi-cli/en/customization/mcp.html (crawl 2026-09-30)
- S28 Agents and subagents: https://moonshotai.github.io/kimi-cli/en/customization/agents.html (crawl 2026-12-01)
- S29 Print mode: https://moonshotai.github.io/kimi-cli/en/customization/print-mode.html (crawl 2026-12-15)
- S30 `kimi mcp`: https://moonshotai.github.io/kimi-cli/en/reference/kimi-mcp.html (crawl 2026-12-19)

**Google Antigravity**

- S31 Hooks: https://antigravity.google/docs/hooks (crawl 2026-12-20)
- S32 MCP: https://antigravity.google/docs/mcp †
- S33 Headless mode: https://antigravity.google/docs/cli/headless/ (crawl 2026-12-15)
- S34 SDK lifecycle hooks: https://antigravity.google/docs/sdk/lifecycle (crawl 2026-12-20)
- S35 SDK subagents: https://antigravity.google/docs/sdk/subagents †
- S36 SDK personas: https://antigravity.google/docs/sdk/personas †
- S37 Build plugins: https://antigravity.google/docs/build-plugins †

**Hermes Agent**

- S39 Event hooks: https://hermes-agent.nousresearch.com/docs/user-guide/features/hooks
- S40 MCP: https://hermes-agent.nousresearch.com/docs/user-guide/features/mcp (crawl 2026-12-18)
- S41 MCP config reference: https://hermes-agent.nousresearch.com/docs/reference/mcp-config-reference (crawl 2026-12-20)
- S42 Subagent delegation: https://hermes-agent.nousresearch.com/docs/user-guide/features/delegation (crawl 2026-12-06)
- S43 Plugins: https://hermes-agent.nousresearch.com/docs/user-guide/features/plugins †
- S44 Security: https://hermes-agent.nousresearch.com/docs/user-guide/security †
- S45 CLI: https://hermes-agent.nousresearch.com/docs/user-guide/cli and https://hermes-agent.nousresearch.com/docs/reference/cli-commands †

**Repositories**

- open-goal at `4be3951`: `src/engine/harness.ts`, `src/engine/tick.ts`, `src/engine/tick-record.ts`, `src/engine/loop.ts`, `src/engine/state.ts`, `src/engine/decisions.ts`, `src/engine/owner-intent.ts`, `src/engine/owner-reviews.ts`, `src/verify/pipeline.ts`, `src/rpc.ts`, `src/server/app.ts`, `src/server/index.ts`, `cli/ocg.ts`, `spikes/core-inprocess/REPORT.md` (T199, PR #40), `test/unit/harness-matrix.test.ts`, `test/unit/harness-adapter.test.ts`, `test/host/claude-harness.test.ts`, PR #42 (T198).
- open-goal PR #46 (T207), merged in `4be3951`: `src/engine/authority.ts`, the `src/server/app.ts`, `src/rpc.ts`, `src/engine/state.ts` and `src/util/git.ts` changes, `test/host/parent-acts.test.ts`. PR #48 (T201): `docs/research/app-split-plan.md`.
- cleocode at `d6c1a8411`: `packages/cleo/src/cli/stop-dispatch-entry.ts`, `packages/cleo/src/cli/commands/goal.ts`, `packages/core/src/goal/runtime.ts`, `packages/adapters/src/providers/shared/heavy-command-hook-delivery.ts`, `packages/adapters/src/providers/shared/heavy-command-hook-install.ts`, `packages/contracts/src/goal-runtime.ts`, `packages/caamp/src/core/hooks/generated.ts`.
- ADR-097 amendment A1, revision 8, accepted 2026-12-21, sha256 `9b3d5b95…`, read with `cleo docs fetch adr-097-a1-integrate-goal-runtime`: owner decision (d), §2, §4, §6, §7, §8, §9. Revision 3 and the lead's addendum on owner authority are superseded by it.
