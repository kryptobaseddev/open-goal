# open-goal (CLEO Goal plugin)

Persistent, host-verified goal mode for [OpenCode 2](https://opencode.ai). Describe what you want, let the bundled **write-goal** interview turn it into a structured contract, and the plugin keeps the session working until the host — not the model — proves every criterion.

> **Status: released (`0.9.4` on npm as `@cleocode/goal`).** Engine, verification and TUI are built and tested end to end against OpenCode 2.0.22 with a scripted model, and each release is proven from its own installed tag. CLEO integrates as an optional first-class citizen (`/goal cleo`). See [docs/HANDOFF.md](docs/HANDOFF.md).
>
> **Name:** this project is **open-goal** (repo `kryptobaseddev/open-goal`). It was called `opencode-goal` until 2026-10; the GitHub repo redirects the old URL, and the agent mailbox is **`open-goal-lead@macbook`**. Use `open-goal` in new code, docs, mail and instructions — not `opencode-goal`.

## Why another goal plugin

Most goal loops let the model declare itself done. Research and user reports say that is the main failure: agents claim success that the files do not support. Here the worker can only **claim**; the plugin then runs the contract's checks itself, an independent read-only verifier must quote the files for anything a command cannot check, and the plugin re-reads those quotes. A failed claim goes back to the worker as a structured verdict and the loop continues.

| | |
|---|---|
| Structured contract | `goal.yaml`: outcome, binary criteria with real checks, invariants, protected test files, non-goals, plan, assumptions, optional budget |
| Host-verified completion | command / file / contains / absent / diff checks run by the plugin; verifier with quote re-reading; sign-off criteria (`human`: yours when the contract says `owner: true`, otherwise routine) |
| Honest loop | progress measured by worktree change, stall and blocker detection, zero-token waits, budget wrap-up, Esc pauses |
| Compaction-proof | the contract is rendered into every request, never kept only in history |
| Live TUI | sidebar card, status pill, banner when you are needed, toasts and desktop notifications |
| No model turns for status | `/goal` commands run as plugin code |

## Install

Requires OpenCode **2.0.22 or later** (OpenCode 1.x plugins and this plugin are not compatible). The package is **`@cleocode/goal`** ("CLEO Goal"); its bin is `cleo-goal`, with `ocg` ("open cleo goal") as an alias. The bin runs on plain Node 22.14+, no Bun needed.

Register the plugin for one project (writes only `<project>/.opencode/opencode.json`, key `plugins`; idempotent):

```bash
npm i -g @cleocode/goal
cd your-project
cleo-goal install --project          # --dry-run to preview, --json for a machine reply
```

With [CLEO](https://github.com/kryptobaseddev/cleo), `cleo goal install --harness opencode` runs the same step, and `cleo doctor goal-runtime` reports the installed version.

Or install it for every project through OpenCode itself (this writes the user-global config):

```bash
opencode plugin add "@cleocode/goal@<version>"
opencode reload
opencode plugin list        # open-goal should be listed
```

Pin a version. A git tag still works as a spec: `github:kryptobaseddev/open-goal#v<version>`.

### The `cleo-goal` bin

| Command | Does |
|---|---|
| `cleo-goal --version` | prints `cleo-goal <version>` |
| `cleo-goal status --json` | the live goal (else the newest finished one, else `status: "none"`) as JSON with `schemaVersion: 1`, including the locked contract's `criteria` and `budget` (`{ratio, parts}` from the matching lock or recorded snapshot; when no locked contract can be read `criteria` is `[]` with `criteriaReason` and `budget` is `null` with `budgetReason`, never the edited `goal.yaml`), the plan `steps` (`{id, title, status}`) and the last run.json `progress` (`{note, next?, at, turn}` or `null`); exits 0 whenever the project was readable |
| `cleo-goal install --project [--spec <npm-or-git spec>] [--json] [--dry-run]` | adds this plugin to `.opencode/opencode.json`; replies `{schemaVersion, action: installed\|already-present\|updated\|dry-run, file, spec, plugins}`; exit 1 `{schemaVersion, error}`, exit 2 usage |
| `cleo-goal tick` | the Stop-hook tick CLEO's dispatcher runs: harness Stop JSON on stdin, JSON only on stdout. A continuation reason over CLEO's 4000-character cap is clipped structurally: every non-criteria line — plan, holds and STOPs, budget/progress counts, verdict, blocker and the closing `</goal_status>` tag — stays verbatim; the criteria list becomes the stable two-line contract (a marks-only `Criteria: ...` line with as many marks as fit, and a `Criteria omitted: <N> criteria omitted (<proven>/<total> proven) — run \`cleo-goal status --json\` for the full criteria list.` line). Under the cap the reason is byte-identical; a single STOP longer than the cap still appears in full |
| `cleo-goal progress --summary <text> [--next <text>] [--session <harness session id>]` | saves a report for the same session as `claim` (`--session` or the harness session in the environment, including Kimi Code's `KIMI_CODE_SESSION_ID`). Each field keeps up to 400 characters. The next Stop counts the report once without closing any steps or criteria. It records on running, waiting and needs_review; paused, blocked, budget_limited, backstop_limited and verifying goals are refused and left unchanged (why verifying stays refused is under "A run bound to its Stop session"). |
| `cleo-goal mcp` | T405: a private stdio MCP server (JSON-RPC 2.0) exposing the worker/read goal tools — `goal_status`, `goal_inventory`, `goal_progress`, `goal_claim`, `goal_block`, `goal_unblock`, `goal_wait` — to any MCP-capable harness (Kimi, Claude Code, Codex, Antigravity, OpenCode) against the project's `.cleo/goals` store. Owner acts stay on the owner surfaces; non-exposed names are refused by name. No dependencies; one JSON line per message. See `docs/research/single-goal-system.md` for per-harness registration and how Kimi's native `/goal` compares. |
| `cleo-goal block --key <key> --reason "<why>" [--needs decision\|credential\|access\|external] [--session <harness session id>]` / `cleo-goal unblock [--session ...]` | T407: the Stop-harness blocker surface. Records or clears a blocker on the live run without stopping it; the tick keeps the goal live and schedules unblock turns with backoff, and the prompts direct the agent to try workarounds, keep independent work moving and ask the lead/other agents for help (AgentMBX). `--needs` names what is missing. |
| `cleo-goal resume <slug>` | lifts only a `budget_limited`/`backstop_limited` hold whose confirmed amendment (the locked contract) already raised the limit; replies `{ok, slug, runId, status}` and the next Stop drives the run. It refuses an OpenCode-driven run, an owner pause and every other stopped or running status, naming `/goal resume <slug>` in the session instead, and refuses while a staged amendment is unresolved, as `/goal resume` does. An unconfirmed `goal.yaml` edit never lifts the hold |
| `cleo-goal archive <slug> [--abort]` | the owner's archive from any harness (T396), on the same state machine as `/goal archive`: a finished goal moves into `goals-archive` with its ledger and evidence, an `archived` receipt and a registry entry marked archived; a stopped goal (needs_review, paused, blocked, held) needs `--abort`, which aborts it first as one audited transition. Refuses a running, waiting or verifying run, the goal's own worker session, a goal with live child goals and an existing archive of the slug; a repeat answers `{ok:true, already:true}`. An engine still holding an archived run cannot write it back |
| `cleo-goal wait <slug> --descriptor <json\|@file> [--session <id>] [--no-await]` | registers a durable external wait (T408): a CLEO goal-wait v1 descriptor (`timer`, `ci`, `pr`, `check`, `review`, `issue`, `release`, `task`, `mbx`, `decision`; types in `src/contract/goal-wait.ts`), validated strictly (version 1, a known kind with its fields, `holder` = the live run, `generation` = current + 1, a sane `cadence`), written under the `run.json` revision fence with status `waiting` and a `wait` ledger line carrying the descriptor. Session-bound like `claim`. Starts the detached evaluator unless `--no-await`. An OpenCode-driven run is refused (`E_WAIT_OPENCODE`): its engine holds the run, so the agent passes the same descriptor to `goal_wait {descriptor}` and the engine evaluates it in-process. `{ok, waitId, generation, kind, evaluator}`; refusals `E_WAIT_INVALID`, `E_WAIT_STATE`, `E_WAIT_SESSION`, `E_WAIT_STALE` |
| `cleo-goal await <slug> --wait <waitId> --generation <N>` | the detached evaluator (T408): single-flight through an O_EXCL `await-claim-<waitId>-<N>` marker in the run's evidence folder (a dead holder's marker is taken over). It polls with the cadence (min × factor^checks up to max, `maxChecks`, `expiresAt` → `expired`), writes `wait-checked` lines, follows `onIdentityChange` when a head SHA moves (`supersede`: a successor wait at generation + 1; `fail`: an `error` outcome), and stops when the run or its wait changes. gh and cleo are argv calls (`OCGOAL_GH_BIN`, `OCGOAL_CLEO_BIN`); `mbx` and `decision` resolve to an `unsupported` error. A terminal outcome writes `wait-resolved`, then resumes as below. No model turn is ever started by a check |
| `cleo-goal resume <slug> --wait <waitId> --generation <N> [--outcome <json> \| --outcome-file <f>]` | the generation-checked resume (T408): a compare-and-swap on (run, turn, waitId, generation). `E_WAIT_ALREADY_RESUMED` once a resume of it was claimed, `E_WAIT_STALE_GENERATION` when the run does not wait on it, `E_WAIT_NOT_TERMINAL` without a terminal outcome (given, or journalled by the evaluator). The winner bumps the generation, clears the wait, sets the run running, writes `wait-resumed` and continues the goal once: through the run's Orca driver terminal (the drive reporter types a prompt naming the outcome), or by OpenCode's engine. `status --json` shows `wait` (kind, awaits, nextCheckAt, checks, lastError) and `waitStall` with the `cleo-goal await` remedy when nobody is checking a host wait. With `OCGOAL_CLEO_WAIT_MIRROR=1` and a cleo that has `cleo goal wait`, a wait whose holder names a CLEO task is mirrored there and CLEO's `E_WAIT_*` refusal wins, and `cleo-goal archive` cancels it there (`cleo goal wait cancel`) |
| `cleo-goal claim --summary <text> [--evidence C1=<note> ...] [--session <harness session id>]` | records a claim from a harness with no OCG tools, on the run bound to that session (or the harness session in the environment) |
| `cleo-goal start <slug> --session <id> [--actor <id>] [--on-behalf-of <id>] [--delegation <ref>] [--source <text>] [--agent <name>] [--parent <lead session id>] [--parent-run <lead runId>] [--json]` | starts a validated goal through the runtime. The provenance flags (CLEO decision D001: who started it, for whom, under which delegation, from where; and which agent) are optional, any order, as `--flag value` or `--flag=value`, each a single line of at most 200 characters, else `E_USAGE`; an empty value is absent, and an absent `--actor` or `--agent` falls back to `CLEO_SESSION_ID` or `CLEO_AGENT_ID`. They are recorded verbatim as `provenance` on the run and its `start` ledger line. With `--json`, stdout is exactly one object: `{"ok":true,"runId","slug","harness","lock"}` (plus `"provenance"` when given), or `{"ok":false,"code","reason"}` with a non-zero exit (codes below); warnings go to stderr only `--parent <lead session id>` (or `CLEO_SESSION_ID` when unset) records the launching lead as `parentSessionID` on the run, the start ledger line and the lineage store, so the lead keeps parent standing. A parent naming the started session itself is dropped by admission, and a lead named by its CLEO session id resolves to the shell's host session id (`OPENCODE_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, `CLAUDE_SESSION_ID` or `CODEX_THREAD_ID`) only when those host variables name exactly one unambiguous session; with nested shells naming several host sessions (Codex from a Claude shell, or a Claude shell inheriting `OPENCODE_SESSION_ID`) the CLEO id is kept. If any host session variable names the started session itself, the parent is dropped. Accepted limit: a worker on a harness that exports no host session variable still records its own CLEO id as parent. T398: with a parent session, the start also records which lead run launched it as `parentRun: {id, source}` (run, start line, lineage store, and echoed in the start's output): a continuation (the goal started again from a session that worked its previous run: its session, `workers[]` or handoff target, never its actor, as the in-process fresh-start handoff does) inherits the previous run's `parentRun` (`none` when it had none) and never resolves the from-session's other goals; `ocg start` never inherits. Otherwise the running goals that session drives (its session, `workers[]`, handoff from or to, or a CLEO `ses_` id its start recorded as actor, the last only for a goal with no recorded parent, since a worker's actor is just the shell that launched it) are judged in this project and on the machine together, the starting goal and that session's own children excluded (a goal whose `parentSessionID` is that session, or whose `parentRun` or parent session points at another candidate): one is recorded (`local` when it is here, else `lineage`), several are `ambiguous` and none is `none`, both with a null id, and such a worker is then matched to no lead. `--parent-run <runId>` (`flag`) needs `--parent` and must name a running goal that parent drives, here or on the machine (`E_USAGE`); admission checks it again after its rehearsal (`E_PARENT_RUN`). The lineage store keeps a row's `parentRun` and its first sighting (`firstWitnessedAt`) when a later witness of the run lacks them. |
| `cleo-goal children <lead slug> [--min N]` | T398, the recursive goal check, read-only (the lineage store is never moved aside or written). It exits 0 only when at least N worker goals (default 1; `--min N` or `--min=N`, a plain non-negative integer given once) of the lead's current run exist, in any project or worktree on the machine, and every one is proven complete: its run.json is `complete`, names the goal, run and session its lineage row does, and its ledger records the completion of that run (a status alone is not proof; runIds count once). A worker belongs to the lead by its `parentRun.id`: the lead's current run, or an earlier run of the lead that the current one continues (a fresh start, followed back like a worker's). A worker whose `parentRun` has a null id (`ambiguous` or `none`) belongs to no lead; a row without `parentRun` takes the one its run's own `start` ledger line recorded, and only a row with neither (legacy) belongs by session: its parent is one of the lead's sessions (its session, `workers[]`, handoff from and to, or the CLEO `ses_` id its start recorded) and it was first seen after the lead's chain began. Limit: an engine without T398 that rewrites a lineage row drops its `parentRun` (then read from the start line) and its `firstWitnessedAt` too, so a legacy row's first sighting becomes that rewrite. A worker's fresh-start continuation joins it, and the run matching the lineage row is read live or archived. Every outcome is one JSON line `{ok, code?, ...}`: ok exits 0; `E_USAGE` exits 2; `E_LEAD_NOT_FOUND`, `E_LINEAGE_UNREADABLE` (missing, unreadable, corrupt, unknown version or wrongly shaped store, whatever `--min` is), `E_CHILDREN_INCOMPLETE` and `E_INTERNAL` exit 1. The report is `{ok, code?, lead, runId, min, total, complete, children[], missing[], torn?, truncated?}`; each child's `project` is `{id, name}` (12 hex of sha256 of its real path, and its folder name), never the path, and children are capped at 200. Use it as a lead criterion: `check: {kind: command, run: "cleo-goal children <lead> --min 2"}`. |
| `cleo-goal status --json <slug>` | one goal, read-only, in the stable `open-goal.status/v1` schema below, carrying the same plan `steps` and `progress`; works for a live, finished (archived included) or missing goal |
| `cleo-goal pending --json` | every `kind: human` criterion a live run still waits for, oldest run first, read-only: `{"ok":true,"pending":[{"slug","runId","lock","sessionID","status","criterion":{"id","statement","ask","essential","owner"},"question","request"}]}`; exit 1 `{"ok":false,"code","reason"}` (`E_STATE_CORRUPT`, `E_CONTRACT`, `E_INTERNAL`) |
| `cleo-goal approve <slug> --criterion <C-id> --run <runId> --lock <lock> --decision <cleo decision id>` (`reject` takes the same flags) | settles one `kind: human` criterion through a CLEO decision. The decision is proven through the cleo CLI before anything is written: it names exactly this criterion of this run and is the owner's own answer, or — for a criterion the contract did not mark `owner: true` — a stored decision that an agent `OCGOAL_DECIDER_AGENTS` accepts recorded from outside the goal's lineage (the run's sessions, its handoff, and the CLEO session and agent its start recorded). Then run.json carries the criterion as passed or failed by a human and the ledger gets the line that names the decision and who decided. `{"ok":true,"criterion","act","decision","decider"}`; exit 1 `{"ok":false,"code","reason"}` (`E_DECISION_UNPROVEN`, `E_TARGET`, `E_CRITERION`, `E_CONTRACT`, `E_STATE_CORRUPT`, `E_STALE_WRITE`, `E_INTERNAL`), exit 2 usage; a refusal writes nothing |

`OCGOAL_DECIDER_AGENTS` names the CLEO agent ids whose stored decisions may settle a routine human criterion: comma-separated, trimmed, blanks dropped, duplicates kept once. It is read from the environment of whichever process verifies (the engine's, the bin's, the tick's) and must never be set from a contract or a run record. The default is empty, so only the owner's own answer settles anything. List only agent ids that no worker in this project runs as, because any process can set `CLEO_AGENT_ID` for its own cleo call: an agent id is the caller's word, not proof. The engine's own decider records carry no identity, and are refused as stored decisions for a human criterion until CLEO can attest the recorder. The engine and the tick refuse a stored decision recorded under their own `CLEO_AGENT_ID` or `CLEO_SESSION_ID`, because every shell they spawned inherited that environment; `ocg approve|reject` is not subject to that rule, because it runs in the caller's shell. So start the OpenCode server and the tick from a shell that carries no listed `CLEO_AGENT_ID`: under one they refuse every record it names. A stored decision's recorder is read as CLEO returns it (`recorder: {sessionId, agentId}`; an unbound recording call, with a null session, is refused), and a record that names a successor is refused.

The goal/v1 contract comes from the optional peer `@cleocode/core` when it is installed, else from the bundled copy, except on the hot paths: `tick` and `status` (with or without `--json` and a slug) always use the bundled copy and never import `@cleocode/core`, which keeps about 60 ms off each cold run (owner decision D002). `start`, `goal_status`, amendments and the in-process engine still prefer core.

`start --json` refusal codes. Each is the kind of refusal, never derived from its text; `reason` is the host's own words.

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
| `E_PARENT_RUN` | 1 | `--parent-run`, checked again after the rehearsal, is no longer a running goal the parent session drives; nothing was started (T398) |
| `E_INTERNAL` | 1 | the bin failed unexpectedly (an unresolvable `.cleo/goal-store.json`, an uncaught error); `reason` says how |
| `E_STATUS` | 1 | `status --json <slug>` only: the slug is not a goal id (a flag such as `-bad` included) |
| `E_STATE_CORRUPT` | 1 | `status --json <slug>`, and `start` (T275): the run.json is there but is not a readable run (invalid JSON, repeated keys, not version 1, or missing `runId`, `lock`, `status`, `turn` or `updatedAt`); never reported as missing, never started over |

`status --json <slug>` (`open-goal.status/v1`) always carries every key below; a field that does not apply is `null`. T368 added `steps` (the locked plan's `{id, title, status}` entries in contract order; `[]` when none and for a missing goal) and `progress` (the last progress note recorded in run.json, `{note, next?, at, turn}`, or `null`; `next` is absent when none was recorded). `steps` is `null` with an additive `stepsReason` when no locked contract could be read: an unreadable or invalid `goal.yaml`, or one that changed after the run locked with no recorded locked snapshot (the unlocked file's plan is never used; the recorded snapshot answers when it exists); the rest of the reply still comes from run.json. Both are the same fields the live `status --json` carries, so a reader sent by the clipped tick reason can restore an omitted Plan or Last progress. One additive, optional key: `provenance` (`{actor?, onBehalfOf?, delegation?, source?, agent?}`, T277, T281) is present only when the run's start recorded one:

```json
{"schema":"open-goal.status/v1","slug":"g","state":"live","status":"running","runId":"…","lock":"…","harness":"claude","turn":2,
 "lastTick":{"at":1766400000000,"turn":1},"holds":[{"kind":"blocker","reason":"…","count":2,"needs":null}],
 "steps":[{"id":"S1","title":"Write it","status":"active"}],"progress":{"note":"…","next":"…","at":1766400000000,"turn":2},"updatedAt":1766400000000}
```

`state` is `live` (a run that is not finished), `finished` (a terminal run, in the store or archived) or `missing` (no run; `status` is then `"draft"` when a `goal.yaml` exists, else `null`). `lastTick` is the newest Stop tick of this run. `holds` lists what keeps a live run from moving on its own: `{kind:"blocker",reason,count,needs}`, `{kind:"wait",reason,until}`, `{kind:"pending",reason,since}` (`reason` is the pending continuation). A slug that is not a goal id answers `{"ok":false,"code":"E_STATUS","reason"}` with exit 1, a corrupt run record `E_STATE_CORRUPT`, and an I/O failure on the run or its ledger `E_INTERNAL`.

#### In-process: `@cleocode/goal/status` (for CLEO)

CLEO can read the same objects without spawning the bin. `@cleocode/goal/status` is `dist/status.js`, a plain-Node ESM file (no Bun, no OpenCode imports, never loads `@cleocode/core`) with self-contained types in `dist/status.d.ts` (no imports, so they resolve under `moduleResolution: NodeNext`). `ocg status --json` calls this function too, so the two cannot drift:

```js
import { readStatus, GoalStateError } from "@cleocode/goal/status"

await readStatus(projectRoot)                // GoalRuntimeStatus: what `ocg status --json` prints (schemaVersion 1)
await readStatus(projectRoot, { slug: "g" }) // GoalStateJson: what `ocg status --json g` prints (open-goal.status/v1)
```

It is read-only. `opts.env` (default `process.env`) is where `OCGOAL_CLEO_BIN` names the cleo CLI for the rollup, which still spawns `cleo`, in `projectRoot`, only when the contract has a `cleo:` block. Where the bin prints an error line, the function throws instead: a `GoalStateError` whose `code` is `E_STATUS` or `E_STATE_CORRUPT`, or the underlying error (the bin's `E_INTERNAL`).

`opts.cleo` (T292) is a typed reader that answers the rollup's CLEO reads in-process, so a goal with a `cleo:` block spawns nothing and no CLI grammar is parsed. It is a `CleoReader`; it and its shapes are exported types of `@cleocode/goal/status`. Each method returns the value or a promise of it:

| method | returns | the default reader runs |
|---|---|---|
| `task(id)` | `CleoTaskRecord`: `{id, title, status, acceptance, verification: {gates, evidence: {<gate>: {atoms: CleoEvidenceAtom[]}}}}`; for a saga or epic only `title` and `status` are read; `verification` and each gate may be `null`, so CLEO's own `Task` and `TaskRecord` assign as they are | `cleo show <id>` → `data.task` |
| `tasks?(ids)` (optional) | `CleoTaskRecord[]`, full records of the declared tasks outside the epics, in one read | `cleo show <id>... --full` → `data.tasks` for two or more ids, `data.task` for one |
| `children(epicId)` | `CleoTaskRecord[]`, every direct child as a full record | `cleo list --parent <epicId> --full --limit 0` → `data.tasks` |
| `sagaMembers(sagaId)` | `CleoSagaMember[]`: `{epicId}` | `cleo saga members <sagaId>` → `data.members` |
| `rollup(sagaId)` | `CleoSagaCounts`: `{total, done, active, blocked, pending, completionPct}` | `cleo saga rollup <sagaId>` → `data` |

The rollup calls `sagaMembers`, `rollup` and `task` for a declared `saga`; `task` and `children` per epic (the declared ones, else the saga's members); and, for the declared tasks outside those epics, one `tasks(ids)` when the reader has it, else `task(id)` per id (with full records). A task's `acceptance` counts rows (row N is `AC<N>`), a gate is proven when `verification.gates[gate] === true`, and an AC when a `satisfies` atom names it in `targetAcAlias`. A method that throws or returns `undefined` or `null` is never guessed at: it is listed in `cleo.unread` (`cleo task(T1) failed: <message>`, `cleo tasks(T1, T2) returned nothing`) and its node is left absent; `null` rows in a list are no task, and ids that `tasks(ids)` gives no record for are named (`cleo tasks(T1, T2) returned no record for T2`).

Without `opts.cleo` (and always in the bin) the default reader spawns `cleo` (`OCGOAL_CLEO_BIN`) with exactly the argv above, the same spawns as before T292 (one batched `show` for the loose tasks; a single loose task, which CLEO answers as `data.task`, is now read rather than dropped), and unwraps each LAFS envelope: `exit 0` with one JSON object `{"success": true, "data": {...}}` on stdout. A non-zero exit, `"success": false`, unusable JSON or a spawn failure is listed in `unread` as before, e.g. `cleo saga rollup T1 → exit 1: <error.message>`.

```js
import { readStatus } from "@cleocode/goal/status"

await readStatus(projectRoot, {
  cleo: {
    task: (id) => store.task(id),
    tasks: (ids) => store.tasks(ids),
    children: (epicId) => store.children(epicId),
    sagaMembers: (sagaId) => store.sagaMembers(sagaId),
    rollup: (sagaId) => store.sagaRollup(sagaId),
  },
})
```

Timing on this repository's own store (Node 26.12.1, Apple silicon, median of 10, no `cleo:` rollup): in-process `readStatus(projectRoot)` 3.9 ms against 135 ms for a spawned `node dist/cli.js status --json`; with a slug 0.2 ms against 114 ms. Importing the module once costs about 7 ms.

`activeGoalForSession({ sessionId, root? })` (T355) is the cheap probe for CLEO's Stop fast path. It returns `{state, active, runId, budgetRatio, reason}` for a harness session. It picks the run exactly as the tick does: the run bound to the session first, then an unbound run started for that session, then a single unbound run. `state` is `"active"` when the tick selects a live run for this session and can read its contract, and `active` is true only then. The tick may still hold that run without recording a turn, for example a human criterion on a tick harness, or a run verifying in another live tick. `state` is `"none"` only when the tick would do nothing, and **only `"none"` lets CLEO skip the tick**. `state` is `"unknown"` wherever the tick holds the session without a selected, readable run, or may write, so CLEO must run the tick. That covers a budget-limited run of this session (the tick holds it until the owner resumes it), several unbound runs, an unreadable store, run record or contract, a broken `.cleo/goal-store.json`, a working directory that cannot be read, and live runs bound to another session (the tick may write their `bound-unseen` line). The probe reads the run.json files and the selected run's locked contract for its budget: a goal.yaml whose lock matches the run, or the recorded locked contract snapshot; an edited goal.yaml is never used. When no locked contract is readable (a diverged goal.yaml with no snapshot, or an unreadable or invalid one) the probe answers `state: "unknown"` with a reason, because the tick holds that run. `budgetRatio` is the largest of the wall, turn, token and cost ratios, computed the way the tick computes it. It is taken before the tick counts this Stop's turn, so do not use it to predict a wrap-up. The probe reads no git, scans no worktrees and makes no CLEO call, and it never throws. `ocg active --session <id> --json` prints the same object. On 20 goals (Node 26.12.1, Apple silicon, median of 50 fresh processes, loaded machine), the import of `dist/status.js` plus one call takes 18.0 ms, and a whole `node dist/cli.js active` process takes 128.1 ms. `bun scripts/bench-active.ts` reproduces these numbers.

#### In-process: `@cleocode/goal/tick` (for CLEO's Stop dispatcher)

CLEO's Stop dispatcher can run the tick without spawning `ocg tick`. `@cleocode/goal/tick` is `dist/tick.js`, plain-Node ESM like the status reader, with types in `dist/tick.d.ts` (its one import is the sibling `./status.js` declaration, for `CleoReader`). `ocg tick` runs the same function and prints what it returns, so the two cannot drift (T307):

```js
import { tick } from "@cleocode/goal/tick"

const stdout = await tick(stopHookJson, { projectRoot, env, log: (line) => process.stderr.write(`${line}\n`) })
// exactly what `ocg tick` would print: one JSON line with its newline, or "" when no goal is live
```

`env` (default `process.env`, read and never changed) is the dispatcher's environment: `CLEO_HOOK_PROVIDER`, `CLEO_GOAL_TICK_DEADLINE_MS` / `CLEO_GOAL_TICK_TIMEOUT_MS`, and the environment the goal's command checks run in. `log` gets each line the bin writes to stderr, as it happens. `cleo` takes the same `CleoReader` as `readStatus`; the tick reads nothing from CLEO today. The function never exits, never writes to stdout or stderr, never reads stdin and never changes the working directory; a tick that fails (an invalid `.cleo/goal-store.json` included) resolves `{"final":false}` and logs `ocg tick: failed (…); holding the session`, as the bin does. Git and the goal's checks run in `env`; goal.yaml warnings are log lines. With no `CLEO_GOAL_TICK_DEADLINE_MS`, the deadline counts from the call (the bin counts from its process start). Timing (Node 26.12.1, Apple M5 Pro, median of 20, a live goal that continues): in-process 14.4 ms against 120.1 ms for a spawned `node dist/cli.js tick`.

When a continuation reason exceeds CLEO's 4000-character cap, the tick clips it structurally; under the cap the bytes are unchanged. Every non-criteria line is kept verbatim and in order (the plan, holds and STOPs, budget and progress counts, verdict, blocker and the closing `</goal_status>` tag). The criteria list is replaced by the stable two-line contract CLEO #3540 reads:

```
Criteria: <marks only — as many as fit, attribution dropped when that fits more>
Criteria omitted: <N> criteria omitted (<proven>/<total> proven) — run `cleo-goal status --json` for the full criteria list.
```

The first `Criteria: ` line is always marks only, so CLEO's goalContinuation mark parser reads it; the `Criteria omitted:` line never starts with `Criteria: ` and carries the true omitted count, proven/total counts and the command that prints the full list. A single STOP or other non-criteria line longer than the cap is not cut, so the reason then exceeds the cap and the STOP appears in full.

#### Stop cost (T374)

`bun run build:all && bun scripts/bench-cleo-stop.ts` times one Stop from a Claude Code session on a git repository with 170 linked worktrees and a 20-goal store (Node 26.12.1, Apple silicon, median of 20 runs, a machine loaded by other builds; measured at T381 on the merged head with T379 and T383). Each case starts from the same run records with no stat probe kept. The exception is `active-probed`: each path first primes the probe (T339, T342) with one Stop of its own, in the same kind of process and environment it is timed in, and the bench fails unless every timed sample answered from that probe.

The paths are:
- the spawned `node dist/cli.js tick`
- a fresh Node process that imports `dist/tick.js` and calls `tick()` once, timed inside the process
- a warm `tick()`, imported once in the bench's own **Bun** process (not Node)
- the T355 probe (`activeGoalForSession` from `dist/status.js`) in a fresh Node process, then `tick()` too unless the probe says `none`
- the installed CLEO 2026.12.19 end to end, `cleo hook stop --provider claude-code`, which spawns this build as `cleo-goal tick` (run with a temporary `HOME` and `CLEO_HOME`)

The baseline is `@cleocode/goal@0.13.1`'s bin, installed from npm with no user config and an empty cache. In parentheses: the 0.13.1 time divided by the path's time.

| case | spawned bin | fresh import + `tick()` | warm `tick()` (Bun) | probe (+ tick) | CLEO `hook stop` | 0.13.1 bin |
|---|---|---|---|---|---|---|
| no goal | 124.99 ms (1x) | 16.08 ms (7.5x) | 1.22 ms (98.6x) | 13.43 ms (9x) | 349.03 ms (0.3x) | 120.25 ms |
| another session's goal | 122.16 ms (20.9x) | 15.28 ms (167x) | 1.19 ms (2144.2x) | 21.28 ms (119.9x) | 353.79 ms (7.2x) | 2551.56 ms |
| active goal turn, probe misses | 280.12 ms (10.5x) | 172.3 ms (17x) | 23.74 ms (123.7x) | 188.27 ms (15.6x) | 465.66 ms (6.3x) | 2935.55 ms |
| active goal turn, probe hit | 145.54 ms (20x) | 40.98 ms (71.1x) | 9.69 ms (300.8x) | 52.07 ms (56x) | 299.05 ms (9.7x) | 2915.1 ms |
| held `budget_limited` run | 119.61 ms (22.5x) | 15.77 ms (170.4x) | 1.12 ms (2399.6x) | 23.27 ms (115.5x) | 278.96 ms (9.6x) | 2687.55 ms |
| would-pause Stop | 276.38 ms (9.2x) | 168.95 ms (15x) | 22.06 ms (115.2x) | 177.95 ms (14.3x) | 396.34 ms (6.4x) | 2541.95 ms |

Measured on 7ff5090 (median of 20, a loaded machine). The bench checked every sample of every path of this build, and of CLEO: its answer (a continuation, a hold or nothing) and the goal's status and turn afterwards. All matched the case. 0.13.1's answers are only recorded.

These reach 100x against 0.13.1:
- The warm in-process `tick()` in every case but no goal, including a turn whose probe misses (git reads all 170 worktrees) and a would-pause Stop. Those two Stops are 23.74 and 22.06 ms warm (T381, down from about 1 s before T379 and 85 to 195 ms after it): the process keeps what git and the files said while the stat lines and real paths they rest on read the same, taken before git runs, so an untouched worktree costs a few stats and a realpath (see `src/util/git.ts`, "T381: what one process keeps").
- A fresh import plus `tick()`, and the probe path, when another session holds the goal or the run is held.

These do not:
- The warm no-goal case, at 98.6x here (1.22 ms against 0.13.1's 120.25 ms, which read no git either); it has been 70x to 136x across runs. On a settled store, where Stops come seconds apart as in real use, the warm no-goal tick takes a median of about 0.26 to 0.28 ms (T389, `scripts/bench-no-goal-tick.ts`), about 400x; this bench rewrites every `run.json` right before its warm samples, so it measures fresh files.
- Any spawned process. The bin takes 119.61 to 145.54 ms even on Stops that read no git, mostly Node's own startup, so it tops out at 22.5x here. Most of that is the `node` binary, not the bin (T385, below).
- CLEO 2026.12.19's hook. It starts `cleo`, then a second Node process for `cleo-goal tick`, and runs ask-enforce after an empty tick. That puts it at 278.96 to 465.66 ms, at most 9.7x. The open-goal tick is the spawned-bin column inside that time.
- A fresh probe hit, at 71.1x (40.98 ms). Importing the bundle and writing the turn cost most of that.
- A Stop that reads git in a fresh process (probe miss, would-pause): 168.95 to 172.3 ms with a fresh import (15x to 17x), 276.38 to 280.12 ms spawned (9.2x to 10.5x). A fresh process keeps nothing between Stops, so it lists the worktrees with git and reads every index again; the floor of the warm case is the four git processes that measure the main work tree itself (most of its warm time on this loaded machine), which no memo stands in for.

Limit: a path renamed and renamed back while one git process runs (A to B to A) reads the same before and after, so a listing taken mid-rename can be kept; it is bounded by the memo's 20 uses or 10 minutes.

Note that 0.13.1 ticked another session's goal as its own: it returned a continuation where this build stays silent, so part of that speedup is the fix.

##### Spawned bin startup and the compile cache (T385)

`dist/cli.js` is a 1 KB launcher. It turns on Node's on-disk V8 compile cache (`module.enableCompileCache`, Node 22.1 and later) and then imports the CLI bundle, `dist/cli-main.js`, so later runs load the compiled bundle from the cache instead of compiling 515 KB of JavaScript. The cache can only cover code compiled after it is turned on, which is why the CLI is a second file.

- **Where.** `$XDG_CACHE_HOME/cleo-goal` when that variable is an absolute path, else `~/Library/Caches/cleo-goal` on macOS or `~/.cache/cleo-goal` elsewhere, else `<os.tmpdir()>/cleo-goal` when there is no home directory. Node adds a per-version, per-user folder below it.
- **Never in the project.** The cache is skipped when that dir would be inside the working directory, for example with `HOME` set to the project.
- **Failures change nothing.** A Node without the API, a missing or read-only dir or `EACCES` leaves the bin running uncached. It prints nothing and gives the same answer. `NODE_DISABLE_COMPILE_CACHE=1` turns the cache off. The setting is not passed to child processes, such as a goal's checks.

`test/unit/bin-compile-cache.test.ts` checks that the tick's stdout, stderr, exit code and project files are identical with the cache cold, warm, disabled, read-only, under a read-only parent and with a relative `XDG_CACHE_HOME`.

`bun scripts/bench-bin-startup.ts` measures the cut. On each node binary it finds, it interleaves spawns of three things: an empty script, the previous bin (`dist/cli.js` and its siblings at `--old-ref`, by default the fixed pre-T385 commit `1e71c865b2c1`, so the script keeps working after the merge) and this build's bin. Each bin runs `tick` with a Stop JSON on stdin, in a project with no goal store. The binaries are the `PATH` node, `/opt/homebrew/bin/node`, an official build of the same version from mise or nvm, and any `--node <path>`. A bin's own cost is its median minus the empty script's median on the same binary. The script fails unless both bins give identical stdout, stderr and exit code, and unless every binary's cut is at least `--threshold` percent (default 20).

This run used the default 41 rotating rounds, Node 26.12.1, Apple silicon and a loaded machine. The previous bin came from `1e71c86` (`1e71c865b2c1`), the last main commit before T385:

| `node` | empty script | old bin | new bin | own cost, old → new | cut |
|---|---|---|---|---|---|
| `PATH` node (mise shim → Homebrew, the Stop bench's `node`) | 103.1 ms | 119.6 ms | 114.0 ms | 16.5 → 10.8 ms | 34.3% |
| Homebrew `/opt/homebrew/bin/node` | 88.8 ms | 104.2 ms | 99.7 ms | 15.4 → 10.9 ms | 29.3% |
| official build (mise install) | 26.9 ms | 43.4 ms | 38.5 ms | 16.5 → 11.6 ms | 29.5% |

The bench is load-sensitive, because it compares differences of a few milliseconds between spawns of about 25 to 125 ms. Across the runs so far, here and in review, typical cuts were about 25 to 55%. One run on a heavily loaded machine gave 15.6% on Homebrew and printed FAIL; a rerun on a quieter machine is the check. The spawn order rotates each round, and the default is 41 rounds.

The node binary itself dominates the spawned cost, not the bin. Homebrew's Node links about 100 shared libraries and spends about 90 ms before running any JavaScript (`node --version` alone), and the mise shim adds about 13 ms. The official build runs an empty script in about 27 ms, so the same tick spawns in about 38 ms instead of about 100 to 115 ms. A dispatcher that wants a fast spawned tick should point at an official Node build, or call `@cleocode/goal/tick` in-process.

We measured two other options and did not ship them:
- **A smaller tick-only entry.** With the cache on, importing only `dist/tick.js` (395 KB) took the same time as the whole CLI.
- **`node --snapshot-blob`.** It needs a flag on the `node` command line, and a `#!/usr/bin/env node` bin cannot pass one portably.

CLEO 2026.12.19 runs the tick only in a directory with `.opencode/goals` (`hasGoalWorkspace`). The bench therefore pins this store there through `.cleo/goal-store.json`. `--store cleo` keeps the canonical `.cleo/goals`, where the CLEO path is n/a. `--quick` (4 goals, 4 worktrees, 3 runs) is what `test/unit/bench-cleo-stop.test.ts` runs in CI.

#### A run bound to its Stop session, and a tick killed at its deadline (T212)

A Stop payload names the harness session it came from (`session_id` for Claude Code, Codex and Kimi; `conversationId` for Antigravity). A run started for a recorded session (`ocg start --session`) is sealed to it at start in `run.json` (`bound`); a run with no `bound` is matched on its recorded session id before the single-unbound rule, and the first Stop that drives a run with none binds it to that session. Afterwards only that session's Stops drive it: another session's Stop is no goal for it and leaves it untouched, and several unbound live runs are held as ambiguous. `ocg claim` and `ocg progress` resolve their run through the same binding: `--session <harness session id>`, else the harness session the environment names for the harness actually running (`CLEO_HOOK_PROVIDER`: Claude Code's `CLAUDE_CODE_SESSION_ID` / `CLAUDE_SESSION_ID`, Codex's `CODEX_THREAD_ID`, Kimi Code's `KIMI_CODE_SESSION_ID`, which Kimi Code injects into Bash tool child processes). A Codex launched from a Claude Code shell inherits `CLAUDE_CODE_SESSION_ID` and still claims its Codex run; distinct session variables with no declared harness are refused as ambiguous with the fix (`--session` or `CLEO_HOOK_PROVIDER`), never landing on another run's claim; with no session and several live runs it refuses to guess instead of claiming the newest. A declared harness whose own session variable is unset (Kimi with no `KIMI_CODE_SESSION_ID`, Codex with only an inherited `CLAUDE_CODE_SESSION_ID`, Claude Code with only `CODEX_THREAD_ID`, or any declared harness with a foreign session variable set) refuses the only live run when it is bound to another session and names the fix (`--session <harness session id>` or its session variable); ambiguous ownership (several live goals) is refused naming `--session` and writes nothing. `ocg progress` records on the statuses `goal_progress` allows (running, waiting and needs_review, keeping a needs_review goal in needs_review), refuses paused, blocked, budget_limited and backstop_limited goals so a held goal is never revived or counted as a claim, and stays refused while a goal is `verifying`: the CLI is a separate process from the verifying tick, so a `run.json` write during verification bumps its revision and the verifying tick's verdict write would be refused as stale, losing the verdict in flight (OpenCode's `goal_progress` records then because it writes the same in-memory state the verifier holds). A run bound to a session that never stops is not silently goal-less: `ocg status --json` carries `bound` (`harness`, `sessionID`, `at`, `stops`, `seen`, `note`) naming the bound session and that no Stop from it has arrived, the first Stop from another session writes a `bound-unseen` ledger line with that text, and the owner can move the binding with `/goal rebind <slug> <harness session id>` (a `rebound` ledger line). `/goal rebind` refuses an OpenCode-driven goal (the tick does not drive it, nothing changed), cancels any pending continuation timer/admission for the run, and after a successful rebind the OpenCode server adopts the rebound run from disk so no stale-write refusal notice follows the success. The OpenCode engine never admits, continues or pauses a run whose recorded harness is not `opencode` (a run driven by a Stop-tick harness): startup recovery only mirrors it, and its own tick owns every move; a harnessless run whose latest turn line is a tick's (older v0.9.4- runs) is treated as tick-driven. An explicit owner `/goal verify` or approval that verifies still runs in the engine for any harness, as before. `/goal attach` hands a stopped run to OpenCode: it records the `opencode` harness, clears the Stop-session binding, and journals a `harness` ledger line with `source: "attach"`, so a following `/goal resume` continues it in the attached session. T350: attach resolves the named run with `currentRunOf` (a newer disk copy wins) before its active check, and a refused run write undoes the in-memory move and reports failure, so OpenCode and a Stop session never drive the same goal. `/goal rebind <slug> <harness session id> <harness>` applies a valid Stop harness change on any goal (handing an OpenCode-attached goal back to that Stop-tick harness session, or switching the harness of a Stop-driven goal), recording the harness identity and binding in the ledger (`rebound` and `harness` lines); any other third word is left as agent text and never moves the binding. A refused `/goal resume` write restores the run and reports the failure instead of saying it resumed. A Stop that finds a verification in flight holds without recording a turn or writing the run, so the verifying tick's verdict is not refused as a stale write. A run left `verifying` by a tick that died before its verdict is returned to `running` with an interrupted verdict by the next Stop of its session, as soon as the tick that wrote `verify-start` can no longer be running: its recorded pid is gone, or its deadline passed by CLEO's SIGTERM-to-SIGKILL grace and the write margin (an event from before those fields falls back to the 120 s stale window). When CLEO stops the `ocg tick` binary with SIGTERM mid-verification, the binary writes that interruption before it dies, so the run is never left verifying. T249: the tick writes a `verifyTick` marker token (with its pid and deadline) with the verifying run and records it in `verify-start` (with the run revision); a later claim write that only bumps `run.json`'s revision does not break recovery of that verifying generation, a tick killed between writing run.json and appending `verify-start` is still recovered from the marker once that tick is gone, while a forged line without the marker/revision cannot reset an owner's Verify (older markerless runs fall back to the tick-recorded revision matching `run.json`); the server's own `verify-start` records `by: "engine"` and clears any tick marker. A run left verifying before T212 (last `verify-start` with no producer `by`) or by a tick from released v0.14.3 (by `tick`, no revision recorded) is not recovered by a tick: `ocg status --json` (live and by slug) surfaces it as `recovery` (`reason: "legacy-verify-start"` or `"legacy-tick-verify-start"`) with `resume`, `abort` and a `note`, naming the exact owner commands `/goal resume <slug>` and `/goal abort <slug>`; the owner's resume returns that stranded run to `running` and continues it. An owner command that names a slug (`/goal resume <slug>`, and every other owner command that takes one) acts on that named goal even when the typing session has its own live goal; the named slug is resolved before the session's own run, a finished named run resolves for the commands that act on it (`/goal archive <slug>`), and a newer disk write of the same run wins over the server's stale mirrored copy (including a run that finished on disk, so `/goal archive <slug>` archives it; `/goal resume <slug>` sees a run a harness moved on). For `/goal approve` and `/goal reject`, the token after the criterion names another goal only when the typing session has no live goal of its own; otherwise it is part of the reason. Every approve, reject, verify, pause, resume, abort and archive reply names the goal slug; refusals and the already-at-baseline reply name only the status or commit. Archiving a finished goal clears a wake timer only when its old session still holds that same run, never the goal the session now runs. The Stop tick mirrors the in-process adapter's budget wrap-up: a run past its budget gets one wrap-up continuation (run.json `wrapup: true` plus a `wrapup` ledger line) and the next Stop stops it on its budget, instead of admitting wrap-up on every Stop. A Stop harness without OpenCode tools can use `ocg status --json --summary`, `ocg progress --summary "<what changed>" --next "<next action>"`, `ocg block --key <key> --reason "<what is missing>"` (T407: records the blocker so the tick keeps the goal live and schedules unblock turns), `ocg unblock`, and `ocg claim --summary "<what changed>" --evidence C1="<note>"`. Commits and edits still count as progress. At the budget limit the host records its own checkpoint even when the worker leaves no report. Tests execute every command in the prompts against the built CLI, and the verdict for a contract edited after the run started says re-locking with `/goal amend confirm` needs OpenCode on a tick harness. OpenCode's text is byte-identical. A Stop that could pause the run as stalled stops starting linked-worktree reads at min(3/4 of the remaining deadline, deadline minus the 2 s write margin), never below a quarter of the remaining time, so with many large worktrees the in-flight reads and the run/ledger writes still fit inside the Stop deadline. At that budget stop the tick writes the same `budget_limited` ledger line and post-goal summary finding as the in-process adapter (a `summary` ledger line after the stop, with the summary evidence carrying the budget_limited finding and the project's CLEO linkage, as the engine does). The CLEO linkage probe is bounded by the remaining Stop deadline minus the 2 s write reserve (never above its 2.5 s default), and skipped when under 1 s remains after the reserve (runShell's 1 s timeout floor), so a slow probe cannot push the summary past the dispatcher's deadline.

**Harnesses that cannot continue themselves (T401).** Kimi Code's Stop hook re-triggers once, so it cannot keep an agent working turn after turn by itself. Launch the worker in an Orca terminal with `OCGOAL_CONTINUATION_DRIVER=orca` (the terminal comes from `ORCA_TERMINAL_HANDLE`) or `orca:<terminal handle>`. Start the goal (`ocg start`, `cleo goal start`) in an environment that matches the worker's: the same `CLEO_HOOK_PROVIDER` and `OCGOAL_CONTINUATION_DRIVER`. The start records the harness, its driver and the terminal (`driver` in `run.json`), and a Stop whose environment declares no driver, or a different one, is refused with a `driver-mismatch` ledger line. Each continuing Stop claims its (run, turn) once with an exclusive `drive-claim-<turn>` marker in the run's evidence folder, so two Stops racing on one turn start one reporter (the loser writes nothing and holds). The winner writes the next prompt to the run's evidence folder, appends a `driving` ledger line, starts the detached reporter `cleo-goal drive <slug> --run <runId> --turn <N> --terminal <term_...> --prompt-file <path>`, and holds the session (`{"final":false}`), so CLEO's dispatcher runs nothing else on that Stop. A reporter that does not start is recorded as `drive-failed`. The reporter runs `orca terminal wait --for tui-idle` (up to 10 minutes) and then re-reads the run. When the run was replaced, stopped, moved past turn N or bound to another terminal, it writes `drive-skipped` and types nothing. Otherwise it types the prompt with `orca terminal send --text <prompt> --enter --wait-submit 60` and records `drive-result` from Orca's JSON answer (`result.send.accepted` and `result.send.prompt.stages`): `ok` when the send was accepted and its stages include `input_accepted` or `turn_started`, even if `--wait-submit` timed out after the text went in (Orca never resends); the last `stage`, the `stages`, the exit code and the last 500 characters of stderr). The orca binary is `ORCA_CLI_COMMAND`, else `orca` in `ORCA_CLI_BIN_DIR`, else `orca` on `PATH`. A run started without a driver is bound by its first drive, and only by a Stop that names the run's own session: a Stop with no session (or another shell's inherited `ORCA_TERMINAL_HANDLE`) cannot bind it and writes `drive-refused` instead. A later Stop naming another terminal writes `drive-refused` and is not driven. When the bound pane is gone, rebind from the run's own harness session with `cleo-goal rebind-driver <slug> [--terminal <term_...>]` (default `ORCA_TERMINAL_HANDLE`), which writes a `driver-rebound {from, to}` line; another session is refused. The caller's session is whatever its environment names (`KIMI_CODE_SESSION_ID` and the like), the same trust model as `ocg claim`: it guards against accidents, not a shell that sets the variable on purpose. `ocg status --json` carries `driveStall` for a running run whose newest drive line is `driving`, `drive-failed`, a failed `drive-result`, a skip that left the worker unprompted (a run the reporter could not read, a rebind while the drive waited), a turn whose `drive-claim-<turn>` marker exists with no drive line after it (the tick stopped between the claim and its intent; the note says to prompt the worker once, or rebind first), `drive-refused` or `driver-mismatch` with no newer turn for more than 15 minutes. An `unknown` recorded producer never raises `driver-mismatch`. An unusable declaration (an unknown driver, a malformed handle, an unset `ORCA_TERMINAL_HANDLE`) is named in the start's `E_CAPABILITY` refusal and in the tick's `continuation-unsupported` line. A harness that continues itself ignores the variable. Delivery into a live Kimi terminal has not been observed yet: the tests use a stub orca.

#### A `kind: verifier` criterion on the Stop tick (T210)

On Claude Code and Codex the independent verifier now runs through the Stop tick too. The tick has no child session there, so it runs the harness's own CLI headless, read-only because of what the host enforces, never an instruction in the prompt. On Claude Code (`claude -p`) the tool list leaves only read, grep and glob, every MCP tool is denied, no configured MCP server is loaded, anything that would prompt is denied, and hooks are off. On Codex (`codex exec`) the OS sandbox is read-only, the execpolicy rules that could let a command run outside it are not loaded, hooks are off (`--disable hooks`), and no MCP server is enabled: Codex is asked first which servers it has configured (the listing runs with apps and plugins off, so only configured servers are named) and each is disabled by name, with apps and plugins off, while the user's model and provider are kept. This holds as far as those flags document, and was not observed live. The runtime builds the prompt (the worker never does), it goes in on stdin, and the host re-reads every quote exactly as on OpenCode. A verdict whose quotes come only from a file that addresses the verifier with a verdict (a planted note, a vocative asking it to approve, an at-mention of the verifier, or a narrow imperative about a criterion id of the contract) does not pass: quotes drawn from such a file are not counted and at least one quote from a file that does not address the verifier is required (T343). The text of a cited file is normalised first (NFKC, zero-width characters, comment and quote markers such as //, #, /* */, <!-- -->, > and leading *, with a block or HTML comment opener or an inline # or // standing where a sentence starts, JSON string values read as text (in objects, arrays, or alone with a trailing comma), markdown emphasis, Cyrillic/Greek lookalikes, wrapped lines) and the verdict word may come in the same or the next sentence, across wrapped lines too; a vocative may be followed by a colon, comma or dash, "You are the verifier" counts as an address, while code keys (`verifier:`, `grader:`, `judge:` with a single-token value, a Python typed annotation, a union type (including quoted literal members and a trailing `;` or `,`), a call, a trailing comment without a verdict, or a nested YAML block) are not vocatives, an address without a verdict word, a criterion id merely near a verdict word, and plain mentions of a verifier, a verdict or approval are not flagged. The guard is for accidents, not adversaries: a deliberate evasion is out of scope. The round gets the time the tick has left (30 s by default, 60 s at most): one that does not finish is killed and fails closed with its cause, so a long verification still belongs on OpenCode. A round cannot outlive its tick: the `ocg tick` binary, when told to stop, kills its rounds first and then ends as the signal asked (the in-process library installs no signal handlers, so a host calling it keeps its own), and if the process is killed outright each round's watchdog ends the round within about 200 ms. The harness's default model is used, and no model is recorded. A capability the harness does not have is no longer dropped silently: each is written to the ledger once per run and lock as a `capability-unsupported` event naming the harness, what needs it and the way out, and at verification the criterion's detail is that report. A run recorded for Hermes or Antigravity is reported under that name, although CLEO's Stop dispatcher has a value for neither. Kimi, Hermes and Antigravity have no verifier runner. No live round was run while this was built: the runners are proved against stub CLIs that speak each tool's documented output shape. `OCGOAL_REAL_VERIFIER=1 bun test test/unit/verifier-real-round.test.ts` runs one real round per harness, and spends model credits. Details: [docs/research/harness-adapter.md](docs/research/harness-adapter.md).

## Quick start

```
/goal new make the checkout test suite pass on Node 24
```

The **write-goal** skill inspects the repository (commands, failing tests, baseline), asks you only the decisions it cannot look up — a few rounds of selectable options with a recommended answer — writes `.opencode/goals/<slug>/goal.yaml`, validates it, shows you the exact contract, and asks to start. Choose **Start goal now**.

Or write a contract yourself and run `/goal start <slug>`.

## The contract

```yaml
schema: goal/v1
id: node24-checkout
title: Checkout suite passes on Node 24
intent:
  verbatim: "make the checkout test suite pass on Node 24"
outcome: npm run test:checkout exits 0 under Node 24
non_goals: [Upgrading other packages]
criteria:
  - id: C1
    statement: WHEN the checkout suite runs on Node 24 THE suite SHALL exit 0
    check: {kind: command, run: "npx -y node@24 node_modules/.bin/jest checkout", live: true}
  - id: C2
    statement: 'No deprecated Buffer() constructor calls remain in src/checkout'
    check: {kind: absent, pattern: "new Buffer\\(", paths: [src/checkout]}
  - id: C3
    statement: MIGRATION.md explains each behaviour change
    essential: false
    check: {kind: verifier, ask: "Does MIGRATION.md explain every behaviour change made for Node 24?"}
invariants:
  - id: I1
    statement: The full suite SHALL CONTINUE TO pass on Node 22
    check: {kind: command, run: "npm test"}
protect: ["test/**"]
plan:
  - {id: S1, title: Reproduce the failures on Node 24}
  - {id: S2, title: Fix them, proves: [C1, C2], depends_on: [S1]}
```

Check kinds: `command` (exit code / output expectations, timeout, repeated runs, `live` re-runs after file changes) · `file` · `contains` · `absent` (no match may remain) · `diff` (paths unchanged since start) · `verifier` (independent read-only judge that must quote files) · `human` (a sign-off: routine, so the owner, a CLEO decider or a lead outside the goal's lineage may settle it; `owner: true` reserves it for the owner, and `goal_validate` warns when a human check leaves that out). Optional: `scope`, `constraints`, `assumptions`, `budget {turns, wall, tokens, cost_usd}`, `stop`, `autonomy`, `verification {mode, max_rejections}`. Full reference: [skills/write-goal/references/goal-schema.md](skills/write-goal/references/goal-schema.md).

## Commands

| Command | Does |
|---|---|
| `/goal new <words>` | run the write-goal interview (an admission probe surfaces existing/similar goals first) |
| `/goal start <slug>` [acknowledge-supersede] | rehearse every command check, then lock and run |
| `/goal` · `/goal status` | full status dialog |
| `/goal pause` · `/goal resume` | stop / continue the loop (resume resets the stall and failure counters); after a refused resume write the reply names `/goal resume <slug>` and the stale in-memory copy is refreshed from disk |
| `/goal verify` | run the completion checks now |
| `/goal amend` · `/goal amend confirm` | propose / re-lock an owner-edited contract (generation-bound audit trail) |
| `/goal archive` | demote a finished goal to `.opencode/goals-archive/` (never deleted; the registry still answers "was this ever a goal?") |
| `/goal approve C3` · `/goal reject C3 <why>` | sign off on a `human` criterion (a routine one may also be settled through CLEO: `cleo-goal approve`) |
| `/goal abort` | stop the run for good (ledger and evidence stay) |
| `/goal rebind <slug> <harness session id> [harness]` | owner-only: move a live run's bound harness session when the session it was started for never stops (a `rebound` ledger line; the new session's Stops drive it); naming a valid Stop `harness` applies that harness change on any goal, including handing an OpenCode-attached goal back to that Stop-tick harness session (a `harness` ledger line); any other third word stays agent text. Rebinding to a harness whose Stop cannot continue a goal (Kimi) says so instead of claiming its Stops drive the run |
| `/goal validate <slug>` · `/goal list [all]` | check a contract · list live (+archived) goals; a machine-level registry also lists goals across projects |
| `/goal cleo` · `/goal cleo install\|init\|sync` | probe the CLEO CLI and this project's `.cleo` workspace (initialized / uninitialized / CLI absent); `install`/`init` run the exact documented command **only on your explicit choice** (never silent, never sudo); `sync [<slug>] T123[@sha] …` records genuine per-gate CLEO evidence and completes the linked tasks through the CLI |
| `/goal help` | the agent-forward guide: commands, tool split, storage, mid-run rules |

The same actions are in the command palette under **Goal**.

## What the model gets

Tools (only `goal_*`, visible by name): `goal_status`, `goal_progress` (step + one-line note + next action), `goal_claim` (evidence per criterion, then end the turn), `goal_block` (stable key; the goal is never stopped — at the repeat threshold the host schedules unblock turns with backoff and asks the lead/peer agents for help once; `goal_unblock` clears it when resolved, T407), `goal_flag` (a criterion is contradictory, impossible or unsafe), `goal_wait` (resume after N seconds without spending tokens), `goal_validate`, `goal_inventory` (live goals first, each as its exact target plus a one-line summary, with terminal/archived goals only counted; `terminal: true` lists them, `key` returns one goal's full record). Its default answer is budgeted at about 3.5k tokens: at most 25 rows per list, each summary at most 200 characters; `offset` pages past the first 25, and the response's `moreLive`/`moreTerminal` counts and hint say when to, `goal_manage` (pause/resume/verify/attach/abort/archive on an exact target), `goal_recover_divergence` (a disk contract that differs from its lock), `goal_propose_amendment` · `goal_resolve_amendment` · `goal_review` (staged contract changes and owner reviews), `goal_start` (only right after you chose **Start goal now**). The verifier alone has `goal_verdict`.

`goal_progress` and the host's budget-stop checkpoint both append a `progress` line to `ledger.jsonl`:

- **Worker `goal_progress` line:** `{type: "progress", turn, step, done, note, next?}` — `type` is `"progress"`; `turn` the run turn; `step` the plan step id when one was given; `done` true when that step was marked finished (`false` otherwise); `note` the worker's one-line report (≤400 characters); `next?` the next action when given (≤400 characters). A worker line has no `source` key.
- **Host budget-stop checkpoint line (T365):** `{type: "progress", source: "host", kind: "budget_limited", runId, turn, done: false, note, proven, total, open, omitted, next, historical?}` — written by the host at a `budget_limited` Stop, before the `budget_limited` ledger line:
  - `type: "progress"`, `source: "host"`, `kind: "budget_limited"` mark it a host checkpoint (the worker's line carries no `source`); `runId` is the run id, `turn` the turn frozen at the stop, and `done: false` always — the host advances no plan step, and the line carries the same `done` field as the worker's `goal_progress` line;
  - `note` is the host's count line (`Budget reached. <proven>/<total> criteria recorded as passing, <open> still open.`), `proven` and `total` those criterion counts, `open` up to 8 still-open criterion ids (each ≤64 characters), and `omitted` how many open criteria are beyond that cap;
  - `next` is the host's suggested next action (`Resuming requires owner authorization.`), and `historical?` is the worker's last recorded progress `{turn, at, note, next?}` (texts ≤400 characters) when one existed, unverified at the stop.
  - It is written once per budget stop; repeated Stops do not duplicate it, and if a Stop crashed after the run write and before the checkpoint or summary ledger append, the next Stop writes only the missing line(s) once (T370).

While a goal runs the model cannot edit the contract, files under `.opencode/goals/`, or protected paths, and questions to you are deferred (configurable per goal).

## Where things are kept

`.opencode/goals/<slug>/`: `goal.yaml` (yours), `context.md` and `decisions.jsonl` (from the interview), `run.json`, `ledger.jsonl` (every transition), `evidence/<run>/` (contract snapshot, rehearsal baseline, every verdict, verifier transcripts, amendment records). Finished goals live on in `.opencode/goals-archive/<slug>/` (demoted, never deleted). A machine-level index at `~/.local/share/opencode/goal-registry.json` (override with `OCGOAL_REGISTRY`) lists goals across projects and survives archiving. Consider ignoring `run.json`, `ledger.jsonl` and `evidence/` in git.

## Plugin options

Use the object form in your OpenCode config to change defaults:

```jsonc
{ "plugins": [{ "package": "github:kryptobaseddev/open-goal#v0.5.0", "options": { "stallTurns": 4, "cooldownMs": 3000 } }] }
```

`backstopTurns` (200, only when the contract has no turn budget) · `cooldownMs` (1500) · `stallTurns` (3) · `recoveryAt` (2) · `blockerRepeats` (3) · `maxPromptFailures` (3) · `verifierAgent` ("goal-verifier") · `verifierTimeoutMs` (240000) · `liveChecks` (true) · `launchApprovalMs` (600000) · `reviewGraceMs` (86400000, 24 h; 0 turns it off).

`reviewGraceMs` is how long a `needs_review` goal waits for the owner. When it runs out, the engine shows the same pending decision once more, as the native form or the owner dialog (a flagged goal with no decision gets its review notice again). It never raises a new decision. Then it saves the run (so nothing only memory held, such as the token baseline, is lost) and drops its timers and in-memory copy; a refused save keeps the hold. `run.json`, the ledger and the decision record stay on disk, so an approve, reject or resume afterwards, or a restart, reads the run back from disk and acts as before. The ledger records a `review-grace` line, written before the decision is shown, and a `review-released` line. A restart that finds the grace already run out counts its own startup presentation (a fresh ask, or the form still open) as that presentation, so one start shows the decision at most once. A released goal is still live: the write guard, owner acts, the owner-acts form, attach, launches, `goal_progress`, session deletion, usage accounting and delegated-commit journaling read it from disk as they read it from memory. A turn in its session (the grace's own question prompt, owner chat) holds it in memory again, and the end of that turn releases it again without showing anything. The grace leaves alone a run that a Stop-tick harness took over, and a decision that another live server issued.

Limit: this frees only the plugin's own objects (timers, the run copy, the cached contract), which are small. The memory of an idle OpenCode session belongs to the OpenCode process. The plugin API has no way to idle or unload one session: `session.compact` compacts the conversation context, and nothing shows it frees process memory, so the engine does not call it. Freeing that memory takes an OpenCode change, or stopping the idle standalone process from outside.

## Development

`bun install && bun test` — the end-to-end suite starts an isolated `opencode serve` with a scripted model, so it never touches your config or sessions. See [AGENTS.md](AGENTS.md) and [docs/HANDOFF.md](docs/HANDOFF.md).

## License

MIT
