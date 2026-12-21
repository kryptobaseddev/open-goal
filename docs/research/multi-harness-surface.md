# Multi-harness goal surface: tools, turn signals, owner forms and verifier per harness

Status: design note for **T200** ("Verifier and form capabilities for every harness, not only OpenCode"), written 2026-12-21 for the lead architect of ADR-097 amendment A1 and for the owner. It changes no code.

Code is cited at commit `2be6dc6` (open-goal), with one later commit named where it is used, and `d6c1a8411` (cleocode). Harness facts were retrieved from the official documentation on 2026-12-21 and are listed in §8 with their dates. A fact is marked **unknown** wherever the documentation did not answer it. Nothing said about a harness below comes from memory.

## Read this first

Nine findings change the plan:

1. **The shared profile is wrong for Kimi.** All five non-OpenCode harnesses return the same `TICK_CAPABILITIES` object (`src/engine/harness.ts:182-193`, `195-218`). Kimi Code's documentation says its Stop hook "can only re-trigger once", so `continuation: true` is false for Kimi.
2. **No goal can be started outside OpenCode.** The tick declares admission "owner-only: CLEO starts the goal" (`harness.ts:202`), but `cleo goal` has only `draft`, `close`, `install` and `status` (`packages/cleo/src/cli/commands/goal.ts:218-229`). The host test writes `run.json` by hand (`test/host/claude-harness.test.ts:116-124`).
3. **A verifier criterion fails after the work is done, not before.** The refusal exists only at verification (`src/verify/pipeline.ts:203-204`; pinned by `test/unit/harness-matrix.test.ts:97-126`). Nothing checks the contract against the harness at start.
4. **Without the write guard, the worker can forge an owner sign-off.** The guard is an OpenCode tool hook (`src/server/app.ts:4682-4712`). On every other harness the agent can write `run.json`, and `verifyClaim` honours a `pass` recorded `by: "human"` without asking for a receipt (`pipeline.ts:178-181`, `194`, `244`). The only record of a typed approval is one line in the same ledger folder (`app.ts:3905-3906`). Derived from reading the code; not reproduced.
5. **The tick's deadline is shorter than one host check.** The tick writes `verifying` (`src/engine/tick.ts:226-228`), then awaits checks whose default timeout is 300 s (`pipeline.ts:52`). CLEO kills the tick at 30 s by default and 60 s at most (`packages/cleo/src/cli/stop-dispatch-entry.ts:64`, `67`) and treats the kill as "no goal" (`:131`). `decide()` ignores a `verifying` run (`src/engine/loop.ts:71`) and the `cleo-goal` bin has no resume, so the run is stuck. Derived from reading the code; not reproduced.
6. **Owner authority is drawn from text today, on every harness.** A chat message matching a resume spelling executes a resume with no form (`app.ts:4547-4575`); launch and amendment accept regex-matched chat (`app.ts:1344`, `1928`, `4626-4651`; `src/engine/owner-intent.ts`). On Codex the Stop continuation "acts as a new user prompt" and on Claude Code `UserPromptSubmit` "also fires on turns Claude Code starts on its own", so on those harnesses the "owner's words" can be the runtime's own continuation.
7. **The tick ignores the session.** It picks the newest live run in the project (`tick.ts:84-107`) and reads the Stop payload only for a transcript path (`tick.ts:174`). Any session's Stop drives the one live goal.
8. **Claude Code caps Stop continuations at 8** unless `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP` is raised. The count resets when Claude calls a tool.
9. **Codex now has `SessionEnd`.** CLEO's registry still says it has none (`packages/caamp/src/core/hooks/generated.ts:593-596`, reviewed 2026-10-10 at Codex 0.162.1).

PR #42 (T198, in flight) is evidence of the same class as finding 6: a typed "accept" or "launch" in a native form counted as consent. It fixes launch and amendment forms; decision forms still use the option index as the value (`src/engine/decisions.ts:16`).

## 1. The gap, precisely

### 1.1 What an agent and an owner can do today

| | OpenCode (in-process) | Claude Code, Codex, Kimi, Antigravity, Hermes (Stop tick) |
|---|---|---|
| Agent calls goal tools | 19 tools, `goal_*` (`app.ts:4776-5034`) | None. `TICK_CAPABILITIES.tools` is false (`harness.ts:186`), so `registerTools` returns early (`app.ts:4746-4749`) |
| Agent reports progress | `goal_progress` | Nothing. The tick mines the transcript for a call named like `goal_progress` (`src/engine/tick-record.ts:45`), which no harness offers |
| Agent claims | `goal_claim` | `ocg claim` shell command (`cli/ocg.ts:121-150`) |
| Agent reports a blocker, flags, waits | `goal_block`, `goal_flag`, `goal_wait` | Nothing |
| Agent sees the contract | Rendered into every request and re-rendered at compaction (`app.ts:4654-4680`) | Only the Stop reason, at most 4,000 characters (`tick.ts:34`) |
| Goal folder and protected paths guarded | Yes (`app.ts:4682-4712`) | No |
| Goal started | `/goal start`, `goal_start` after an owner review | Not at all (finding 2) |
| Owner decides | Composer form (`form.replied`, `app.ts:2872-2974`) and TUI dialog (`rpc.act`, `app.ts:4714-4738`) | Nothing: the tick never asks; a stop decision prints `{"final":false}` (`tick.ts:270-275`) |
| Owner acts | `/goal …` and the TUI | No verb exists in `cleo-goal` or `cleo goal` |
| Independent verifier | Child session with a read-only agent (`app.ts:3418-3556`) | Never: host checks only (`cli/ocg.ts:177-179`) |

### 1.2 What the capability booleans hide

`TICK_CAPABILITIES` claims `continuation: true` and `transcript: true` for all five. §2 shows both are per-harness:

- `continuation` is a loop on Claude Code (capped at 8), Codex and Antigravity; a single extra turn on Kimi; a bounded verify gate plus a background wake on Hermes.
- `transcript` is true for Claude Code and Antigravity, nullable on Codex, absent from Kimi's hook payload, and unknown on Hermes.
- A transcript is a file the agent may be able to write, so it is a diagnostic source and never evidence of what the owner did.

Three things the OpenCode engine gets from its live event stream have no tick equivalent (`app.ts:2978-3034`): tool-call counts (`:2993`), so "stalled but working" cannot be told from idle; token and cost usage (`:2996`), so token and cost budgets cannot be enforced; and owner messages mid-run (`:2991`), so steering and `on_user_message: pause` do not work. `goal_wait` and the 1.5 s cooldown also go: the tick turns every `schedule` into an immediate block (`tick.ts:262-269`).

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

One engine, many thin entry points. The engine is split on exactly the line T200 AC3 names: everything that needs the host leaves `GoalApp` and becomes a method on the `HarnessAdapter`. The T201 app-split plan was not readable when this was written (its worktree held no draft), so this boundary needs reconciling with T201.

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

- **One source, two transports.** Today the 19 tools are closures inside `registerTools()` (`app.ts:4754-5034`). Move each into `src/engine/goal-tools.ts` as `{ name, audience, description, input, run(args, core, caller) }`. OpenCode maps the catalogue onto `ctx.tool.transform` and keeps `options: { namespace: "goal", codemode: false }` (`app.ts:4757`). The MCP server maps the same objects onto `tools/list` and `tools/call`. `GoalRpc.methods.manage.input.properties.target` is already shared this way (`src/rpc.ts:10`, `app.ts:4776`).
- **The server is thin.** It holds a `GoalCore`, never a `GoalApp`. It answers fast: verification never runs inside a tool call (Codex and Kimi time a tool call out at 60 s).
- **Dependency.** Use the official MCP SDK, bundled into `dist/cli.js`. The OpenCode plugin entry stays dependency-free.
- **Registration.** `cleo goal install --harness <h>` writes the server entry into the harness's project config: `.mcp.json`, `.codex/config.toml`, `.agents/mcp_config.json`. Codex honors project config only in a trusted project, so in worktrees CLEO needs the owner's consent for the user-global file, as it already does for Codex hooks (T14999). Kimi and Hermes have only user-global files, so there CLEO passes `--mcp-config-file` when it launches the harness. On Claude Code the same install can ship as a repository plugin that bundles the hooks, the verifier agent and the `/goal` command; its MCP server still goes through the `.mcp.json` approval (S7†).

Who may call what (from `src/engine/state.ts:233-246`, `194-231`, and the tool descriptions):

| Audience | Tools |
|---|---|
| Worker (the session bound to the live run) | `status`, `progress`, `claim`, `block`, `flag`, `wait`, `inventory`, `validate` |
| Lead (any session of the project that is not the run's worker) | `interview`, `prepare_launch`, `propose_amendment`, `review`, `resolve_amendment`, `recover_divergence`, `provenance`, `migrate` (read-only), and `manage` as a request |
| Owner, by attestation only (§3.5) | resolving any decision: launch, approve, reject, amend, resume, pause, abort, archive, revert, rebase, bless |
| Verifier | `verdict` |

No tool resolves a decision. `goal_manage` already turns a model request into an owner decision for every action except one (`app.ts:4577-4590`); the exception, resume by chat message, is removed (§3.5).

Rejected: harness-native tool registration per harness. It would be four or five registrations of the same schemas, and Claude Code and Codex have no in-process API for it.

### 3.3 Session identity

The only place a harness attests which session is speaking is hook stdin: every harness passes a session or conversation id there (§2). No harness documents passing its session id to an MCP server: **unknown for all five.**

- **Bind at the Stop hook.** When a goal is started for harness H, the run records `harness` and an empty binding. The first Stop for a session seals `binding = (harness, harnessSessionID, runId)` through the store, with a ledger receipt. The id comes from the hook payload, which the model does not write.
- **The tick selects by binding.** It replaces `liveRun()` (`tick.ts:84-107`): the run bound to this session first; then, for runs written before bindings existed, the single unbound live run; if two live runs could match, it holds and names the ambiguity.
- **Several goals in one session** follow the rule `adopt()` already applies (`app.ts:449-457`): a new `runId` replaces the binding only when the previous run is terminal. `findRunForSession` (`app.ts:401-411`) keeps preferring the live generation.
- **MCP calls address the exact run** with the tuple `goal_manage` already requires: `key`, `runId`, `lock` (`rpc.ts:10`). The server checks that the run is live and belongs to its harness and project. The caller is treated as "a goal worker in this project", not as a named session. This limits the damage of a wrong caller to the worker tools, which act only on the run they name.
- **CLEO-driven workers** are bound at spawn, because CLEO creates the session and reads its id from the harness output: `init.session_id` (Claude Code), `thread.started` (Codex), `conversation_id` (Antigravity). Kimi and Hermes: unknown.

Rejected: a per-session token shown to the model in the continuation text. It would be readable from the store by any session that can read files, which is the thing being prevented.

### 3.4 Turn signals and continuation

Every harness gets a hook normaliser that turns its native event into one `turn-ended { outcome, sessionID }` for `GoalCore`. The dispatcher already normalises Claude Code and Codex; it gains the other three.

| Harness | Turn-end signal | Continuation | Limit the adapter must respect |
|---|---|---|---|
| OpenCode | `session.execution.succeeded\|failed\|interrupted` (`app.ts:3022-3026`) | synthetic prompt (`app.ts:2787-2789`) | none |
| Claude Code | `Stop`, `StopFailure`, `Interrupt` | `{"decision":"block","reason": tail}` | 8 continuations without a tool call |
| Codex | `Stop` | `{"decision":"block","reason": tail}` | cap unknown; the reason arrives as a user prompt |
| Antigravity | `Stop` | `{"decision":"continue","reason": tail}` | forced-invocation cap of unknown size; never continue after `USER_CANCELED` or while `fullyIdle` is false |
| Kimi | `Stop` | none in the TUI | one re-trigger per turn: **`continuation` is false** |
| Hermes | `on_session_end` | `async_rewake` on `post_llm_call`: tail on stderr, exit 2 | 20 wakes by default; needs user-global config and first-use consent |

- **The tail note protects itself on Claude Code.** Every continuation ends with an instruction to call `goal_status` once before ending the turn, so the cap resets. `cleo goal install --harness claude` also tells the owner to export `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`, because a hook cannot set an environment variable for the harness that runs it.
- **Kimi and Hermes are first-class only when CLEO drives them.** `cleo orchestrate spawn` starts `kimi --print --input-format=stream-json` or `hermes chat -q --format stream-json` and writes the next turn itself.
- **Where CLEO drives a harness there is a third continuation surface**, `external-prompt`: `claude -p --resume`, `codex exec resume`, `agy --conversation`. It gives back what a Stop hook cannot: a timer for `goal_wait`, a wake after a build finishes, and a prompt after a long verification.
- **Contract injection replaces the OpenCode context hook** (`app.ts:4654-4680`). The block is sent at session start and with every prompt, so a compaction is repaired by the next prompt: `SessionStart` and `UserPromptSubmit` on Claude Code and Codex, `PreInvocation` on Antigravity, `pre_llm_call` on Hermes. Kimi's prompt hooks are not documented as accepting context, so there CLEO puts the block into each turn it writes. The block stays byte-stable.
- **The write guard replaces the OpenCode tool hook** (`app.ts:4682-4712`) with a `PreToolUse` deny on Claude Code, Codex, Kimi and Antigravity, using each harness's tool names. It also covers the files that define hooks, MCP servers and agents, which today the guard does not (`app.ts:5249-5255`). Hermes and driven Kimi declare `guards: false`, so there `GoalCore` must not trust worker-writable state for authority (§3.5, R6).

What degrades with no live event stream, on every harness in this table: token and cost budgets, the "stalled but working" distinction unless a transcript is readable, steering, and the cooldown.

### 3.5 Owner forms, and how an owner act is authenticated

The requirement from the lead: owner authority is never established from terminal-typed input on its own. A git author identity is agent-settable and `CLEO_AGENT_ID` is environment-settable, so neither can stand behind a delegated act, a bless or an approval. This design depends on the **enrolled owner key (ADR-097 A1 revision 4)** and designs no key or signature scheme of its own.

**Rules**

- **R1. A request is not authority.** A typed `/goal …`, a chat message, or any model-authored tool argument creates or re-presents a decision. It never resolves one. A decision is resolved only by an attestation of one of two kinds: **(A)** a host-attested answer, produced by the harness's own UI control and delivered to the runtime over a channel the session's agent cannot write; **(K)** an act signed by the enrolled owner key.
- **R2. Bound once.** An attestation names `decisionId`, the target tuple `(key, runId, lock)` and one offered option. The reservation in `ownerAct` already refuses a second answer and a changed target (`app.ts:3607-3620`). The decision record gains `attestation: { kind, harness, surface, receipt }`.
- **R3. Free text is never an answer.** Only an answer equal to an offered option's label resolves a decision. An "Other" reply, a typed value, an auto-resolved dialog or a chat line is recorded as commentary. This is the PR #42 class of bug; `decisions.ts:16` still uses the option index as the value.
- **R4. The routing config is trusted computing.** Hooks, MCP servers, agents and permission hosts are written only by `cleo goal install`. Their hashes are recorded in the ledger at start and re-checked at every Stop. If the check fails, the adapter sets `forms` to false for that session and owner acts fall back to (K).
- **R5. No owner act through a tool.** No MCP tool argument resolves a decision.
- **R6. Worker-writable state carries no authority.** Today an approval writes `by: "human"` into `run.json` and one line into the ledger, with no decision record (`app.ts:3905-3906`). A `human` pass must carry an attestation of one of two kinds: a (K) signature, which stays verifiable wherever the record is stored, or an (A) receipt, which counts only where the guard keeps the store out of the worker's reach (R4, `guards`). Where neither holds, a `human` criterion is refused at start (§3.7). This closes finding 4 independently of any harness guard.
- **R7. Worker or descendant is a harness fact.** Whether a session is the run's worker is decided from the ids in hook payloads, never from an environment variable: `agent_id` and `agent_type` (Claude Code), the parent session id (Codex), `rootConversationId` (Antigravity), `conversation_id` (Hermes). For a CLEO-spawned worker it is the session id CLEO recorded at spawn.

**Per harness: what the host attests, and why the agent in the session cannot forge it**

| Harness | Host-attested path (A) | Why the session's agent cannot forge it | What is *not* attested |
|---|---|---|---|
| OpenCode | Composer form (`form.replied`) and TUI dialog (`rpc.act`) | The model cannot emit host events; the form id is bound to the decision (`app.ts:2888-2892`) | Chat text: it arrives from the composer or from the server's prompt API |
| Claude Code | MCP elicitation: the goal server raises the form; Claude Code's terminal dialog answers; the reply returns in the server process | The model is not in that path. It needs R4, because a hook or a `-p` permission host can answer for the user | Prompts and transcript files: `UserPromptSubmit` fires for self-started turns, and the Stop reason is fed back |
| Codex | On the app server, the client answers `tool/requestUserInput` or `mcpServer/elicitation/request`. TUI `request_user_input` where the feature allows it | The answering client is the UI. It needs R4: a `PostToolUse` hook can replace a tool result | Prompts: a Stop block "acts as a new user prompt" |
| Antigravity | `ask_question` in the App, IDE or CLI. In the SDK, `on_interaction` returns the answer to the embedding program | SDK: the program that registers the hook is the form surface. Hooks: not documented | Headless `ask_question`: unknown |
| Kimi | `AskUserQuestion` in the TUI | Hooks live in user-global config. Whether `PostToolUse` carries this tool's output: unknown | Print mode answers questions itself |
| Hermes | `clarify`; approval transports with request-bound decisions; `approvals.approvers` on platform identity | Stale request ids are rejected. Hooks need the owner's first-use consent, but consent is keyed on the command string, not the script's hash | A hook script edited after consent is still trusted |

**Where no (A) path is verified, the act falls back to (K), not to text.** That is: Antigravity headless, Kimi print mode, Codex Default mode without the feature, any `-p` run without a CLEO permission host, and any session that failed R4. The typed equivalent of a native form is `cleo goal act <decisionId> --option <label>`: a request that prints the exact act for the enrolled owner key to sign. A `/goal …` command on a harness that supports slash commands is the same request.

**By act**

| Act | Request | Authority |
|---|---|---|
| Approve, reject (`human` criteria) | `goal_claim`, or the worker asking | (A) or (K). A typed `/goal approve` no longer writes `by: "human"` directly (`app.ts:3900-3921`): it mints a decision first |
| Resume, pause, abort, archive, revert | `goal_manage`, `/goal …` | (A) or (K). Resume by chat message (`app.ts:4547-4575`) is removed |
| Launch | `goal_prepare_launch`, `goal_start`, `/goal start` | (A) or (K). Launch by chat message (`app.ts:1332-1372`) is removed |
| Amend | `goal_propose_amendment`, `/goal amend` | (A) or (K). `goal_resolve_amendment` no longer binds a chat message (`app.ts:1910-1958`) |
| Rebase | `/goal rebase` | (K): the baseline is what verification measures from |
| Bless | An INTEGRITY form, or `/goal bless` | One-click only when the commit is a **verified signed commit** (revision 4), never when the author string matches. Otherwise (K) |
| Delegated acts (ADR §8.3) | The named lead's tool call | The grant is an owner act. How the lead is authenticated is revision 4's to define; this design supplies R7 |

PR #42's `nativeForms` option is the right escape hatch for the OpenCode path and does not change these rules.

An attested form offers concrete options: each a label and a one-line consequence, as `decisionChoices` builds them today (`decisions.ts:15-17`). Where the surface caps the count (Claude Code 4 per question, Codex 3), a longer decision such as the start picker is paged, with "More" as the last option.

Rejected: reading `AskUserQuestion` and `request_user_input` answers from the transcript. A transcript is a file the agent may write, and on two harnesses it also holds the runtime's own continuation text.

### 3.6 The independent verifier where there is no child session

**Recommended: a neutral "run a read-only sub-agent and return its transcript" surface that each adapter fills, consumed by the reducers that already exist.**

```ts
// src/verify/runner.ts
type ReadOnlyAgentRun = (request: {
  prompt: string; readRoots: string[]; budgetMs: number; maxTurns?: number
  model?: { ref: { providerID: string; id: string; variant?: string }; label: string }
}) => Promise<{ done: "completed" | "timeout" | "failed"; messages: unknown[]; structured?: unknown; model: string | null }>
```

- `runVerifier` (`app.ts:3418-3556`) splits in two: the prompt builder, and the reducer sequence `verdictsFromTranscript`, then `parseFallbackVerdicts`, then `verifierCause` and the evidence write (`app.ts:3523-3550`, `5073-5089`, `5140`, `5170`). The reducers stay as they are and accept the transcript each runner returns.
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

- **It cannot run inside a Stop hook today.** A round is budgeted at 240 s (`app.ts` `verifierTimeoutMs`); the tick gets 30 to 60 s. Until the daemon in §3.8 exists, the tick runs the round synchronously with `budgetMs = tick deadline − elapsed − margin`, and a round that does not finish fails closed with its cause, as a timeout does now (`app.ts:3544-3550`). With the daemon, the tick starts the round, holds, and the daemon re-prompts the session when the verdict lands.
- **Independence is kept:** the runtime builds the prompt; the worker never does. The verifier's answer is untrusted until the host re-reads its quotes.

Rejected: letting the worker spawn the verifier through the harness's own subagent tool. The worker would write the prompt, and on Codex and Hermes the child keeps the worker's tools.

### 3.7 Capability declaration, refusal at start, reporting

- **One adapter per harness and mode.** `adapterFor(name, { mode: "interactive" | "driven" })`. `HarnessName` gains `"antigravity"` (`harness.ts:31`).
- **Booleans stay booleans; the vocabulary grows.** `harness-adapter.test.ts` requires each capability to be a boolean backed by a surface. Add `guards`, `inject`, `wait`, `usage`, `elicitation`, `headless`, `sessionBinding`, `interrupt`. Set `continuation: false` for Kimi in interactive mode. Numeric limits (Claude Code's 8, Hermes's 20) ride on the adapter's `identity()`, not on a capability.
- **A contract says what it needs.** `requiredCapabilities(contract)`: `verifier` when any check is `kind: verifier` or `verification.mode` is not `host`; `forms` when any check is `kind: human`, plus `guards` unless every approval is signed (R6); `continuation` for every goal.
- **Refuse at start.** `startGoalLocked` already rehearses command checks before creating a run (`app.ts:2213-2241`). The capability rehearsal runs beside them and refuses with `E_CAPABILITY_UNSUPPORTED`:

  > Claude Code cannot run this goal: criterion C3 needs the independent verifier, which this harness does not provide here. Run it on OpenCode, or make C3 a host check.

  This moves today's fail-closed from after the work to before it.
- **Report with the harness name.** One function, `unsupportedCapability(adapter, need)`, returns `{ harness, harnessVersion, capability, neededBy, remedy }`. It reaches three surfaces: the refusal text; a `capability-unsupported` ledger event, replacing the silent `tools-unsupported` write to `_errors` (`app.ts:4746-4749`); and the owner. On the owner's screen it needs the Stop answer's `systemMessage`, which the Claude Code and Codex Stop hooks both accept and CLEO's dispatcher strips (§2.6), so CLEO must forward it. Until then `cleo goal status` and briefing carry it.
- **Re-check at every Stop.** A run that reaches a capability it lost mid-run (R4 failure, a hook removed) is reported the same way and held.

### 3.8 Load path, and what can ship first

- **P1 (Node).** `cleo-goal mcp`, the verifier runners and the daemon run on Node. The bin's floor must become `>=24.16`; it is `>=22.14.0` today (`package.json`). `app.ts` uses `Bun.spawn`, `Bun.YAML` and `Bun.sleep` (`app.ts:61`, `2863`, `4017`, `4030`), which is one more reason the catalogue and `GoalCore` must not import it.
- **P2 (Bun in OpenCode).** Unchanged and still blocked on macOS: the T199 spike measured Bun 1.4.2 failing with `SQLITE_OMIT_LOAD_EXTENSION`. OpenCode keeps its own store adapter until the ADR's step 5, then reaches core through the `cleo serve` seam until the core change lands, as the spike recommends.
- **P3 (load discipline).** Core is dynamic-imported in the hook entry and the runtime boot. `cleo-goal mcp` and the daemon are runtime boots: one instance per process.
- **P4 (daemon).** The ADR calls one long-lived `cleo serve` per project a fallback. For hook harnesses it is the primary host process: it owns verification longer than a hook deadline, the `goal_wait` timer, the wake after an external process, the re-prompt of an idle session, and the engine memory that a fresh `cleo-goal tick` process loses on every call (`app.ts:57`, `140`). The MCP server reaches it over the project socket. Still one process per project, never one per call. The T199 spike measured what a per-Stop process pays instead: a one-time import of 487 ms and a first call of 149 ms on Node 24.21, on every turn, against a read median of 0.26 ms once loaded (`spikes/core-inprocess/REPORT.md`, merged in PR #40 after this note's base commit).

How the runtime is loaded on each harness:

| Harness | Turn-end entry | Tools entry | Owner acts | Work longer than a hook |
|---|---|---|---|---|
| OpenCode | in-process events | plugin `tool.transform` | composer form, TUI dialog | in-process |
| Claude Code | `.claude/settings.local.json`: `cleo hook stop --provider claude-code` | `.mcp.json`: `cleo-goal mcp` | elicitation, or `cleo goal act` | daemon, or `claude -p --resume` |
| Codex | `$CODEX_HOME/hooks.json` or `.codex/hooks.json`: `cleo hook stop --provider codex` | `.codex/config.toml`: `cleo-goal mcp` | client or elicitation, or `cleo goal act` | daemon, or `codex app-server` |
| Antigravity | `.agents/hooks.json`: `cleo hook stop --provider antigravity` | `.agents/mcp_config.json`: `cleo-goal mcp` | `cleo goal act` (elicitation unknown) | daemon, or `agy --conversation` |
| Kimi | `~/.kimi/config.toml` (Beta), or none | `--mcp-config-file`: `cleo-goal mcp` | `cleo goal act` | CLEO-driven over stream-json |
| Hermes | `~/.hermes/config.yaml`: rewake hook | `mcp_servers`: `cleo-goal mcp` | approval transport, or `cleo goal act` | CLEO-driven, or daemon |

Every cell runs on Node under P1 and loads core under P3. `cleo hook stop` is the hook entry; once `packages/goal` is in the monorepo (ADR migration order step 3) it calls the tick in-process instead of spawning `cleo-goal tick` (`stop-dispatch-entry.ts:434-477`).

| Ships before the contract and store consolidation (ADR steps 4 and 5) | Needs it |
|---|---|
| Per-harness adapters, start-time refusal, owner report (§3.7) | nothing in CLEO |
| `GoalCore` split and the `this.ctx` seam (§4) | nothing |
| Tool catalogue and `cleo-goal mcp` on the runtime's own store (§3.2) | P1 |
| Guards, context injection, binding at Stop (§3.3, §3.4) | dispatcher providers for Kimi, Antigravity and Hermes (T13822 pilots) |
| Neutral verifier surface and runners (§3.6) | P1 |
| Removing chat-message consent (§3.5) | nothing: a security fix on every harness |
| Attestation receipts, signed fallback acts, verified-signature bless | revision 4's key and the `tasks_goal_event` ledger |
| Binding and attestation records in the CLEO store | step 5 |
| Capability reports in `cleo briefing` | T15374 |
| Spawn-attested, CLEO-driven workers | `cleo orchestrate spawn --goal` (ADR step 7), T14380 |
| Delegated-act audit | T197, after step 5 |

## 4. Routing the existing `this.ctx` calls through the HarnessAdapter

`app.ts` has 61 `this.ctx.` uses at `2be6dc6`. The seam is consulted at eight uses (`app.ts:201`, `202`, `2250`, `2754`, `2756`, `3284`, `4746`, `4747`); every other host call goes straight to `this.ctx`. The constructor takes the host context (`app.ts:182`); after the change only `src/server/index.ts:22` touches `Plugin.Context`, to build the OpenCode adapter.

| `app.ts` lines | Host call | Capability | Adapter surface |
|---|---|---|---|
| 2853 | `ctx.event.subscribe` | events | `adapter.events.subscribe(signal)`; absent on Stop-only harnesses, where the tick synthesises `turn-ended` |
| 2978-2997, 3018, 3022-3034 | event-type dispatch (busy, steer, tool count, usage, compaction, deleted) | events, steering, usage | one normalised `HarnessEvent` union from the same surface |
| 2787, 2789 | `ctx.session.synthetic`, `.prompt` (continuation) | continuation | `adapter.continuation(tail, reason).send()` |
| 1033 | `ctx.session.synthetic` (notice row) | notices | `adapter.notice(text)`; OpenCode keeps the synthetic row, others get a ledger event, never a user-role message |
| 1027, 1237, 1388, 1868, 1990, 3654, 3668, 4168, 4296, 4311 | `ctx.session.prompt` (decision ask, revise, decompose, `/goal new`, intent) | continuation, forms | `adapter.prompt({ text, skill? })`; a harness without skills gets the skill body inlined |
| 1227, 1248, 1308, 1501, 1560, 1860, 1955, 2094 | `ctx.session.form.create`, `.get`, `.cancel` | forms | `adapter.forms.ask(decision)`; OpenCode `native-ask`, others `mcp-elicitation` or `signed-act` |
| 1336, 1702, 2132, 3573, 4371, 4489 | `ctx.session.get` (location, parent, model, liveness) | session info | `adapter.session.info(id)`; hook harnesses answer from the Stop payload |
| 1344, 1928, 4550 | `ctx.session.context` (chat-message consent) | transcript | removed as an authority source (§3.5); `adapter.transcript(id)` stays for diagnostics |
| 2138, 3441 | `ctx.session.create` (fresh kickoff, verifier child) | start, verifier | `adapter.spawn({ agent, prompt, readOnly, model })` |
| 3493-3555 | `ctx.session.prompt`, `.wait`, `.context`, `.interrupt`, `.remove` on the verifier child | verifier | `adapter.verification.run` (§3.6) |
| 2075, 4606, 4618 | `ctx.session.interrupt` | interrupt | `adapter.interrupt(id, { resume })`; absent on hook harnesses |
| 3580 | `ctx.model.default` | model | `adapter.defaultModel()` |
| 302-305 | `ctx.tool`, `command`, `skill`, `agent` `.reload` | hot reload | `adapter.reload?()`; OpenCode only |
| 3931, 3938 | `ctx.plugin.list`, `ctx.app.version` | version | `adapter.provenance()` |
| 3962, 3992, 5037 | `ctx.agent.transform`, `ctx.tool.transform` | tools | `adapter.registerTools(catalogue)`, `adapter.registerVerifierAgent()` |
| 4020 | `ctx.skill.transform` | skills | `adapter.registerSkill()` |
| 4084 | `ctx.command.transform` (`/goal`) | commands | `adapter.registerCommand("goal")` |
| 4626, 4654, 4674, 4682 | `ctx.session.hook("prompt" \| "context" \| "compaction")`, `ctx.tool.hook("execute.before")` | guards, inject | `adapter.guards.onToolCall(tool, input)`, `adapter.inject.context(session)`, `adapter.inject.onCompaction(session)` |
| 4716 | `ctx.rpc.register` (TUI) | tui | OpenCode only; `tui` stays false elsewhere |
| 4288 | `ctx.options.version` | options | moved into the adapter's options |

The proof for AC3 is a unit test that reads `src/server/app.ts`, finds every `this.ctx.` outside the constructor and the allow-listed adapter factory, and fails with the list.

## 5. Phased delivery

The project proves loop behaviour with host tests against a scripted provider at OpenCode's model boundary. For another harness there are two boundaries to script: the Stop payload on stdin, which `test/host/claude-harness.test.ts:67-175` already drives through the real `cleo` dispatcher, and the harness CLI's output stream for the verifier. A fixture script standing in for each CLI, emitting the documented stream shapes from §2, is the equivalent proof; an opt-in test behind `skipIf(!Bun.which("claude"))` adds one real round. The Codex smoke test still reads the project `.codex/hooks.json` (`claude-harness.test.ts:196-209`), which CLEO no longer writes; it is fixed with Phase 1.

| Phase | Claude Code agent | Codex agent | Kimi agent | Antigravity agent | Depends on | Proof |
|---|---|---|---|---|---|---|
| **0. Honest matrix, early refusal** | Unchanged; a goal it cannot run is refused at start and named | same | `continuation` corrected to false | gets a name | nothing | per-harness profile tests; `requiredCapabilities` against contract fixtures; report shape; the AC3 grep test |
| **1. Hook foundation** | Goal folder guarded; contract injected; run bound to its session | same | Install only | Stop continuation installed | CLEO T13822 pilots (dispatcher providers for Kimi, Antigravity, Hermes) and hook writers for `.agents/` | install-and-Stop tests per harness asserting the installed file, event and decision string |
| **2. Tools over MCP** | All worker and lead tools | same | In driven mode | All worker and lead tools | P1; `cleo goal install` writes the MCP entries | unit tests of the catalogue on both transports; a host test listing tools through the installed config |
| **3. Verifier through the Stop tick** | A `verifier` criterion is verified | same | Driven mode | A `verifier` criterion is verified | P1 | T200 AC1: fixture runner emitting each CLI's documented stream; verdict `by: "verifier"`, quotes re-read; timeout fails closed |
| **4. Authenticated owner acts** | Approve, launch, amend, abort through an elicitation form or a signed act | same | Signed act | Signed act; an elicitation form if S31's gap is closed | ADR-097 A1 revision 4; store ledger | a typed "accept" does not resolve; a second answer is refused; a changed target fails the decision; a hook edited after install downgrades `forms` |
| **5. CLEO-driven workers** | Spawned, waited, woken, steered | same | First-class for the first time | First-class | T15358, P1 to P4, ADR steps 3 to 5, T14380, T15374, T197 | one goal per worker driven end to end with no owner prompt |

Phase 0 satisfies T200 as filed. Phases 1 to 3 make Claude Code, Codex and Antigravity first-class in the owner's own terminal. Kimi becomes first-class at Phase 5.

## 6. Where this needs the ADR to change, or confirms it

**Confirms**

- One seam, declared capabilities (ADR §6).
- CLEO owns the protocol and the state; the runtime reaches it only through `@cleocode/core/goal`; the runtime reads no `.cleo/` file and no SQL. Every new entry point here uses the runtime's own store or that module.
- Owner acts are forms (ADR §8).

**Needs the ADR to change**

1. **§6 and the capability vocabulary.** `continuation: boolean` is false for Kimi and hides the Claude Code and Antigravity caps. Add the §3.7 keys and put numeric limits on the adapter identity.
2. **P4 is a fallback in the ADR.** For hook harnesses the per-project daemon is primary (§3.8): a hook deadline is shorter than one host check.
3. **§8.1: "A typed `/goal ...` command stays as the equivalent path."** Under the addendum a typed command is a request. The equivalent path is the signed act (§3.5, R1).
4. **§8.2: the one-click bless tests the commit's author identity.** It must test a verified signed commit (revision 4).
5. **§8.3: the delegated lead is "a CLEO agent id".** That id arrives through `CLEO_AGENT_ID`, which is settable. Revision 4 must define how a lead is authenticated; this design supplies R7.
6. **§9 and the tick contract.** The tick's stdout must be allowed to carry `systemMessage` for a capability report, and the dispatcher must forward it. `STOP_DISPATCH_PROVIDERS` needs Kimi, Antigravity and Hermes; `SESSION_END_PROVIDERS` can gain Codex, with its lazy firing noted.
7. **The seam API draft (§1).** It has goal-to-work binding (`goals.bind`) but no harness-session binding, no decision record with an attestation, and no capability report. The §4 field list already has `owner_session` and `harness`; add a binding receipt and a `harness_mode`.
8. **Migration order, step 7.** "Orchestrate spawn --goal, and harness capabilities" splits: capabilities, MCP and the verifier land before steps 4 and 5 (§3.8); attestation receipts and spawn-attested workers land after step 5.
9. **"What leaves open-goal".** `src/engine/cleo-runner.ts` is listed for retirement. The Node runners and the daemon need a Node-safe process runner in its place.

**What this design needs from revision 4**

1. The signed act for every class in the "By act" table, and the command that produces it. `cleo goal act` is its request side.
2. A statement of whether a host-attested answer is an acceptable proof, and under which conditions. This design proposes R2, R3 and R4 as those conditions.
3. Bless: a verified signed commit in place of the author identity.
4. How a lead is authenticated for a delegated act (ADR §8.3), given that `CLEO_AGENT_ID` is settable.
5. Where an attestation receipt is stored (`tasks_goal_event`) and its minimum fields: decision id, target tuple, option, harness, surface, kind.

## 7. Open questions for the lead and the owner

| # | Question | Recommended answer | Cost of getting it wrong |
|---|---|---|---|
| 1 | Is a host UI answer enough, or must every owner act be signed? | A host-attested answer is enough where the answering UI belongs to the harness and R4 holds. The signature is the fallback and the path for rebase, bless and delegation grants. | Too lax: a tampered hook or a worker-controlled permission host forges consent, the PR #42 bug at owner-act scale. Too strict: every approve needs a second step, and owners route around the loop. |
| 2 | Does "through CLEO" mean the owner's own terminal session, or a worker CLEO launches? | Both, in order: interactive for Claude Code, Codex and Antigravity; driven for Kimi and Hermes. | Choosing interactive only: Kimi can never be first-class. Choosing driven only: owners lose the harness UIs they already use. |
| 3 | May the per-project daemon be promoted from fallback to primary? | Yes. Without it, verification and `goal_wait` are bounded by a 30 to 60 s hook deadline. | No: long checks fail closed and `goal_wait` never works outside OpenCode. |
| 4 | Does any harness pass its session id to an MCP server? | Assume no; bind at the Stop hook and address runs by tuple. | If one does and we ignore it: a worker tool call from a stray session can act on another run's progress. |
| 5 | May the tick carry `systemMessage`? | Yes, for capability reports only. | No: an unsupported capability reaches the owner only through `cleo briefing`. |
| 6 | Which form-attestation paths are real? Not verified from documentation: Codex MCP elicitation in the TUI; whether a Codex hook can answer `request_user_input` before the owner sees it (on Claude Code the documentation says a hook can); Antigravity MCP elicitation and headless `ask_question`; Kimi `PostToolUse` for `AskUserQuestion`, and Kimi MCP elicitation | Treat every unverified path as absent, so the act falls back to the signature, and measure each in a half-day spike before Phase 4 | An auto-approved or hook-supplied answer is taken for the owner's |
| 7 | How large are Antigravity's forced-invocation cap and the Codex Stop cap? | Unknown until measured; the adapters assume they are small and throttle themselves | A loop that dies silently mid-goal |
| 8 | Who sets `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`? | The owner, as `cleo goal install --harness claude` instructs; the tail note protects itself regardless. | An interactive goal on Claude Code stops after 8 tool-free continuations. |
| 9 | Should CLEO write user-global config for Kimi and Hermes? | No; drive them with project config files instead. | Writing `~/.kimi` or `~/.hermes` breaks CLEO's own rule; not driving them leaves them second-class. |

Questions 1, 2 and 3 most need the owner.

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

- open-goal at `2be6dc6`: `src/engine/harness.ts`, `src/engine/tick.ts`, `src/engine/tick-record.ts`, `src/engine/loop.ts`, `src/engine/state.ts`, `src/engine/decisions.ts`, `src/engine/owner-intent.ts`, `src/engine/owner-reviews.ts`, `src/verify/pipeline.ts`, `src/rpc.ts`, `src/server/app.ts`, `src/server/index.ts`, `cli/ocg.ts`, `test/unit/harness-matrix.test.ts`, `test/unit/harness-adapter.test.ts`, `test/host/claude-harness.test.ts`, PR #42.
- open-goal at `2485105` (read after this note's base commit): `spikes/core-inprocess/REPORT.md` (T199, PR #40).
- cleocode at `d6c1a8411`: `packages/cleo/src/cli/stop-dispatch-entry.ts`, `packages/cleo/src/cli/commands/goal.ts`, `packages/core/src/goal/runtime.ts`, `packages/adapters/src/providers/shared/heavy-command-hook-delivery.ts`, `packages/adapters/src/providers/shared/heavy-command-hook-install.ts`, `packages/contracts/src/goal-runtime.ts`, `packages/caamp/src/core/hooks/generated.ts`.
- ADR-097 amendment A1, revision 3 (2026-12-21), and the lead's addendum on owner authority.
