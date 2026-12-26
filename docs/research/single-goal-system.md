# CLEO Goal as the single goal system across harnesses (T405)

Status: research + first implementation (`cleo-goal mcp`). Owner directive 2026-12-26: CLEO Goal (the open-goal
runtime, integrated with CLEO) must be the one goal system for any CLEO project on any harness — OpenCode, Kimi,
Claude Code, Codex, Antigravity, T3 Code, Pi — including harnesses that ship their own goal features.

## What the other harnesses have (verified)

### Kimi Code CLI (installed 2.11.0; official docs, read 2026-12-26)

- **`/goal <objective>`** (`https://moonshotai.github.io/kimi-code/en/guides/goals`, and the Kimi help-centre CLI
  goals pages): Kimi saves the goal, sends it as the next user message and enters goal mode. After each turn it checks
  whether the goal is `complete`, `blocked`, `paused` or still `active`. The objective is free text, capped at 4000
  characters, and is expected to name its own finish line / evidence and stop condition; there is no separate stop
  flag.
- **Lifecycle**: the Web goal bar can pause, resume or cancel; `/goal resume` resumes a paused goal with its remaining
  budget. In prompt mode (`kimi -p "/goal ..."`) only creation is supported; the process exits `0` complete, `3`
  blocked, `6` paused.
- **`/goal next <objective>`** queues a follow-up goal. While the current goal runs the agent cannot see queued goals;
  the first starts when the current completes. A paused, cancelled or blocked goal does not start queued goals.
  `/goal next manage` opens an interactive reorder/edit/delete manager.
- **Installed binary evidence** (`~/.kimi-code/bin/kimi`, 2.11.0, Node SEA): per-session goal-mode state
  (`goalModeBySession`, `setGoalMode`/`toggleGoalMode`), goal messages rendered with role `goal` in the chat UI, and
  the Stop hook input carries `transcriptPath` (the T397/T210 note). The Stop hook re-triggers at most once (T211).
- **Provenance**: `scripts/prove-harness.ts` already installs Kimi's Stop hook under a scratch `KIMI_CODE_HOME`
  (`docs/proofs/kimi.json`); its first run was blocked at continuation because Kimi has no native loop, which T401
  (merged) addresses with the Orca terminal driver.

### Claude Code, Codex, Antigravity, OpenCode

From `docs/research/multi-harness-surface.md` (facts retrieved 2026-12-21; re-verify before quoting as current):

- **Claude Code** — `Stop` hook can block stop with `{"decision":"block","reason":…}` (capped at 8 consecutive
  continuations unless `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP` is raised); `AskUserQuestion`, project `.mcp.json`, a custom
  read-only verifier agent; hooks in project `.claude/settings.local.json`.
- **Codex** — `Stop` hook block becomes a new user prompt; `request_user_input` is limited; project
  `.codex/config.toml` MCP servers only in trusted projects; detached read-only verifier via `codex exec`.
- **Antigravity** — `Stop` hook with `{"decision":"continue","reason":…}` (forced-invocation cap unknown); workspace
  `.agents/hooks.json` and `.agents/mcp_config.json`; real hook env carries `ANTIGRAVITY_CONVERSATION_ID` (T397).
- **OpenCode** — the only harness with the full in-process OpenGoal plugin: native `goal_*` tools, `/goal` commands,
  `write-goal` skill, TUI, native forms, verifier child session.
- **Native goal/goal-writing features**: Claude Code and Codex have goal-style stop/judge mechanisms; Kimi's `/goal`
  is the most explicit user-facing goal mode. None of them share CLEO's task/evidence store, contract locks or
  written `goal.yaml`; a native goal has no CLEO task link and cannot be rolled up or closed through `cleo goal close`.

## What CLEO Goal already has across harnesses

| Surface | OpenCode | Tick harnesses (Claude, Codex, Kimi, AGY, driven Kimi) |
|---|---|---|
| Store | `.cleo/goals` (legacy `.opencode/goals` read) | same store |
| Loop | in-process engine | `cleo-goal tick` from CLEO Stop dispatcher / Orca driver (T401) |
| Worker status/progress/claim | `goal_status`, `goal_progress`, `goal_claim` | `ocg status/progress/claim` CLI |
| Blocker/unblock | `goal_block`, `goal_unblock` (T407) | `ocg block`, `ocg unblock` CLI (T407) |
| Launch | `/goal start`, `goal_start`, `cleo-goal start` | `cleo-goal start --session` + CLEO `cleo goal start` |
| Resume from budget hold | `/goal resume` / `/goal amend` | `ocg resume` (budget/backstop hold after confirmed amendment) |
| Amend/optimize | staged amendment + native owner review | no tick equivalent yet (OpenCode owner/channel only) |
| Verifier | child session | detached read-only on Claude Code / Codex; host-only on Kimi/AGY |
| Tool-native access | plugin tools | **new in T405: `cleo-goal mcp`** |

## T405 first implementation: `cleo-goal mcp`

`cleo-goal mcp` is a dependency-free stdio MCP (JSON-RPC 2.0) server in `src/cli/mcp.ts`, bundled into
`dist/cli.js`. It implements protocol revision `2024-11-05`; `initialize` echoes a client's requested revision
only when it is in `MCP_SUPPORTED_PROTOCOL_VERSIONS` and otherwise answers `2024-11-05`. It exposes **worker/read
tools only**, addressed to the project's `.cleo/goals` store, so an agent on Kimi, Claude Code, Codex or
Antigravity can call the same operations as the OpenCode plugin's worker tools without shelling out:

- `goal_status` (live or named finished/archived goal: status, criteria, plan, progress, blocker, verdict)
- `goal_inventory` (compact live-first rows; terminal/archived with `terminal:true`)
- `goal_progress` (note/next/step; refused while verifying)
- `goal_claim` (requires evidence for every essential criterion of the run's **locked** contract; records the claim for the next Stop)
- `goal_block` / `goal_unblock` (records/clears the blocker on the run; once T407 / #224 is merged the goal stays live and the host schedules unblock turns)
- `goal_wait` (schedule the wait, 10–3000 s; the next Stop honours it)

**Session binding.** Every mutating tool (`goal_progress`, `goal_claim`, `goal_block`, `goal_unblock`,
`goal_wait`) resolves the calling harness session first, with the same `harnessSessionFromEnv` + `liveRun`
resolution as `ocg claim` / `ocg progress` (shared in `src/cli/worker-session.ts`). It acts only on the live
goal bound to that session; a goal bound to another session, an unbound legacy run started for another
session (`run.sessionID`), or a `slug` that is not that session's live goal is refused with nothing written. A
shell that names no session never falls back to a bound goal or a goal started for another session. Read-only
tools (`goal_status`, `goal_inventory`) are not session-bound.

**Input validation.** Arguments are validated against each tool's declared `inputSchema` before any write:
required non-empty strings, the `needs` enum (`decision|credential|access|external`), finite numeric `seconds`
within 10–3000, object-valued `evidence` with non-empty string values, booleans, and no extra properties.

Owner acts (`goal_manage`, approve/reject/resume/pause/abort/archive, amendments, start consent) are **not**
exposed; they stay on the owner surfaces (`/goal …`, TUI/RPC, native forms, the guarded `cleo goal` CLI, and
`ocg approve/reject` for human criteria). Calling a non-exposed name returns a named error saying so.

Register it in the harness's project config (CLEO's `cleo goal install --harness <h>` side should write these):

- Claude Code — `.mcp.json`: `{"mcpServers":{"cleo-goal":{"command":"cleo-goal","args":["mcp"]}}}`
- Codex — `.codex/config.toml`: `[mcp_servers.cleo-goal]` `command = "cleo-goal"` `args = ["mcp"]`
- Antigravity — `.agents/mcp_config.json`: `{"mcpServers":{"cleo-goal":{"command":"cleo-goal","args":["mcp"]}}}`
- Kimi — `~/.kimi/mcp.json` or `--mcp-config-file <project file>` at launch (Kimi's per-project MCP config is not
  auto-loaded)
- OpenCode — already has the in-process plugin tools; MCP is optional

Tests: `test/unit/mcp.test.ts` covers initialize negotiation/tools/list, read-only status/inventory,
progress/block/unblock/wait writes + ledger lines, claim evidence validation against the locked contract,
session binding (another session's goal and a foreign slug refused), schema validation of bad inputs,
owner-tool refusal, and the line-delimited stdio transport.

## Remaining gaps (next tasks)

1. **T405 owner/agent verbs on tick harnesses (split out — open-goal T409)**: agent-facing launch is
   `cleo-goal start` + `cleo goal start`; pause/abort/resume outside budget holds and the amendment/optimize flow
   still have no tick-harness command, and `cleo-goal mcp` deliberately exposes no launch/resume/amend tools.
   CLEO owns the `cleo goal` verbs; open-goal must keep the same guards (owner consent, lineage, locks) when they
   call it.
2. **Native `/goal` precedence**: in a CLEO project on Kimi, a user typing Kimi's `/goal` creates a Kimi-native goal
   that CLEO Goal cannot see or close. CLEO `goal install --harness kimi` should install a project instruction/skill
   and the MCP server and tell the agent to use CLEO Goal (`cleo goal` / `cleo-goal`) instead of Kimi's native
   `/goal`; detecting a concurrently active native goal and warning the owner is a follow-up.
3. **Live proofs**: `docs/proofs/*.json` are currently all `ok:false` — OpenCode/Claude/Codex/AGY are blocked at
   `cleo goal close` by the CLEO signing broker (cleocode T15833/T15846, the other agent's work), and Kimi is blocked
   at continuation (fixed by merged T401, proof not yet rerun through the Orca driver). Once those land, rerun
   `scripts/prove-harness.ts` per harness and `scripts/check-proof.ts`.
4. **T399** T3 Code and Pi adapters and **T398** recursive lead/worker proofs (PR #221) remain open children of
   T395; T405 links them.
