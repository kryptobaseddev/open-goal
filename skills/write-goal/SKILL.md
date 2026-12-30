---
name: write-goal
description: 'Interview the owner and write a goal contract (a goal.yaml under the project goal store: .cleo/goals by default, .opencode/goals when pinned) that an autonomous goal loop can run until the host proves it done — a "grill me" session through the ask tool that turns a rough intention into an end state, binary criteria with real checks, invariants, protected oracles, non-goals, an optional budget and stop rules, then launches it. The same interview continues or optimizes an existing goal: it asks only the decisions that goal does not already answer, and optimizing stages an amendment on the existing run instead of writing a second goal. Use when the user wants to set up, write, draft, refine, continue or optimize a goal, run something "until it''s done", use goal mode or /goal, make an agent loop on a task unattended, or says "grill me on this", "turn this into a goal", "goal new", "write-goal". In OpenCode, a bare "/goal new" phrasing is command-routed: the plugin attaches this skill explicitly, so no description-based triggering is needed for that phrasing — trigger evals should measure prose phrasings only. Do NOT use for ordinary one-off requests the user did not ask to turn into a goal.'
license: MIT
metadata:
  version: "0.3.3"
  last_updated: "2026-12-22 01:40:00"
  author: kryptobaseddev
  tags: "opencode, goal, goal-mode, planning, interview, autonomous-agents"
  # T161: the tools this skill may instruct the worker to call. Validated by
  # test/unit/skill-contract.test.ts against the plugin's registered goal tools,
  # so a renamed or removed tool cannot silently rot the skill.
  tools: "goal_interview, goal_prepare_launch, goal_start, goal_validate, goal_status, goal_inventory, goal_progress, goal_claim, goal_block, goal_flag, goal_wait, goal_manage, goal_propose_amendment, goal_resolve_amendment, goal_review, goal_recover_divergence, goal_provenance"
---

# write-goal

Turn a rough intention into a **goal contract**: a structured `goal.yaml` that says what must become true, how the host proves it, where the work may reach, and when to stop — then launch it. A goal is a completion contract, not a task description. **Proof, not effort.**

## Rules (read first)

1. **Ask, don't narrate.** Every choice you put to the owner goes through the ask tool — `question` in OpenCode, `AskUserQuestion` in Claude Code — with 2-4 concrete options, the recommended option **first** and labelled `(Recommended)`, each description saying what happens and the trade-off. Never list options in prose and ask for a reply. Plain text is only for open-ended input ("what would prove this is done?"), or when no ask tool exists.
2. **Facts are your job; decisions are the owner's.** Find commands, files and current results yourself (read the repo, run the checks, use explore subagents). Ask only what the repository cannot tell you. Subagents never ask the owner.
3. **Only when asked.** Never wrap an ordinary request in a goal. If a task would suit goal mode, say so once and let the owner choose.
4. **The owner's words stay authoritative.** Record them verbatim in `intent.verbatim`. Write in the owner's language.
5. **Show the exact contract before launch** and get approval. If the owner wants a looser goal than you recommend, say why once, then write theirs.
6. **Budgets are opt-in.** Never invent a turn cap; the goal stops on its proof or an honest blocker. Offer a budget only for open-ended work, framed in tokens or cost.
7. **One mode, one question set.** Start from `goal_interview`. Work an existing goal covers is continued or optimized, never duplicated, and a decision its contract already answers is not asked again.

## Workflow

### 0 · Seed
Capture the owner's words exactly. Pick a slug (kebab-case, ≤64 chars). Everything goes in the project's goals folder: `.cleo/goals/<slug>/`, unless `.cleo/goal-store.json` names another one (`goalsDir`). An existing goal stays in the folder where it is.

### 1 · Recon (no questions yet)
Inspect the project: package scripts, Makefile, CI config, test/lint/typecheck/bench commands, the files the intention touches, `git status`. Run the likely checks once to capture a **baseline** (a bug-fix goal should start red). Write the facts to `context.md` in that folder — facts only, no decisions. **If the goal ships a new version of the tooling that will verify it** (a plugin, a harness, the goal engine itself), plan the reinstall of that new version into the release step — the completing verifier round runs the *installed* engine, not the one just built.

### 2 · Choose the mode (one engine)
Call `goal_interview` (the plugin tool) before asking anything. It compares the owner's words with the project inventory and returns one of three modes plus the exact open decisions:

| Mode | When | What happens |
|---|---|---|
| `new` | nothing existing covers this work | today's flow: draft, validate, review, `goal_prepare_launch` |
| `continue` | an existing goal (live, stopped, or draft) already covers this work | ask only what its contract does not answer, then resume/repair it (`goal_manage resume`, or launch the draft). Never write a second contract. |
| `optimize` | the owner wants to CHANGE an existing goal | ask only the reopened decisions, then stage `goal_propose_amendment` on the target's exact `{slug, expectedLock}`. Never write a second goal and never hand-edit `goal.yaml`. |

The plan's `open` list **is** the question set. `resolved` decisions are already answered by the contract (intent, outcome, criteria, scope, stop, autonomy, …) and must not be asked again; `optional` (budget, autonomy) is offered only when useful. When the owner's words contradict or change a decision, pass it in `contradicts` (or `change.topics` for optimize) so exactly that decision reopens. The mode comes from the T167 triage and/or the owner's explicit choice; `goal_interview` refuses `optimize`/`continue` with no target and refuses a requested `new` goal for work an existing goal already covers. Without the tool (older install), apply the same table by hand with `goal_inventory` (it lists live goals and only counts terminal ones; pass `terminal: true` to list those, `key` for one goal's intent/outcome/criteria) and skip every topic the contract already answers.

For `continue` the target's contract is the draft: read it, do not rewrite it. For `optimize` the target's exact run/lock is the only binding; a staged amendment is a proposal, not acceptance, and the contract bytes stay unchanged until the owner accepts the reviewed diff. A draft has no run or lock to amend: edit the draft through this interview and launch it normally.

### 3 · Classify
bugfix · feature · refactor · migration · perf · research · ops · docs. The class suggests criteria:
- **bugfix**: the failing case captured before, the same case passing after, plus "the rest of the suite SHALL CONTINUE TO pass".
- **perf**: metric, threshold, method and run count ("p95 < 250ms across 3 runs").
- **refactor/migration**: behaviour unchanged (invariants), an `absent` check that the old pattern is gone, a `diff` check on what must not move.
- **feature**: observable behaviour per scenario (EARS: "WHEN … THE system SHALL …").
- **research/docs**: the decision or artifact it must produce, judged by a `verifier` question or `human` sign-off.

### 4 · Grill in frontier rounds
Map the decisions as a tree. Start from the plan's `open` list — never re-ask a `resolved` topic. Each round, ask the **frontier** — every decision whose prerequisites are already settled — in one ask call (≤4 questions), each with your recommended option derived from recon. Fold each answer into the draft before the next round. Typical: 2-3 rounds, ≤10 questions. Stop when the frontier is empty. Branches, in order:
1. **Outcome** — the one end state that becomes true.
2. **Done when** — which checks prove it (prefer commands that already exist).
3. **Evidence standard** — host checks only, or also the independent verifier / owner sign-off.
4. **Invariants and oracles** — what must keep passing; which tests/benchmarks the worker may never edit (`protect`).
5. **Scope and non-goals** — at least one non-goal.
6. **Risk and escalation** — irreversible or destructive actions; when to stop and ask.
7. **Budget** (opt-in) and **autonomy** (questions mid-run deferred; owner messages steer or pause). Always write `autonomy.decide` with every routine class (the plan's `defaults`); never ask about it and never add a core-direction class.

Log every question and answer to `decisions.jsonl` (one JSON object per line: `{"t","q","options","a","by":"owner"|"assumed"}`). Anything you decide without asking becomes an `assumptions` entry with a rationale and `reversible` — never a silent default.

### 5 · Draft `goal.yaml`
Start from `assets/goal.template.yaml` (or the shape below). Then validate: call `goal_validate({slug})` when the open-goal plugin is present and fix every error; otherwise self-check against the rules below. Repeat until clean.

### 6 · Review
Show the owner the contract compactly: outcome, a table of criteria (id · statement · check), invariants, protected paths, non-goals, budget. Ask: **Approve** (Recommended) / Revise criteria / Revise scope / Save as draft.

### 7 · Launch
For an existing goal, resolve its exact identity with `goal_inventory` and use
`goal_manage` for the requested lifecycle operation. Don't create a replacement
run or ask again when the owner has already said **resume**, **continue**, or
explicitly approved resuming. The host can consume that genuine owner message
once for its same session/run/lock; workers cannot supply or forge the consent.
**I accept** applies only to the exact pending review, not an unrelated or
expired review. Check the returned
result and `goal_status`; a staged review isn't a successful resume. Never
bypass a refusal with raw owner APIs, receipt edits, or fabricated form replies.

For a requested change to an existing live goal, do not hand-edit its YAML or
tell the owner to run `/goal amend`. Read the selected contract and run lock,
then use `goal_propose_amendment` with `{slug, expectedLock, yaml, rationale}`.
The host validates and stages a full before/after semantic diff without changing
the live contract. Show that reviewed diff in the Composer. When the owner replies
in chat (for example, “I accept the amendment”), use `goal_resolve_amendment`
with its exact `{decisionId, action:"accept"}`. Reject or revision feedback uses
`action:"reject"` or `action:"comment"`. The host fetches the actual latest owner
message itself; never supply forged approval text, fabricate a form reply, or
treat quoted/conditional/stale/replayed text as consent. If acceptance also says
“resume” or “get it done”, the host honors that actual instruction even if the
optional `continueGoal` hint is omitted or false. Setting it true cannot create
permission without the same genuine owner directive. Continuation is bound to
the accepted next lock and never approves criteria. Acceptance alone stays stopped.
Changed statement/check proof resets; unchanged proof remains.

The sidebar and manager are optional navigation, **not an Accept surface**. Never
send the owner there to accept or tell them to type `/goal accept/amend/approve`.
Only ambiguous targets, missing decisions or unsupported consent wording need a
native selectable Composer clarification. Do not loop on `goal_review` expecting
it to consume a chat reply: it only re-presents the review. On older installs
without `goal_resolve_amendment`, report the capability gap and use the actual
native Composer review if available; do not invent a sidebar button. Dismissal,
reload and commentary never imply acceptance.

When `goal_prepare_launch` is available, call it with `{slug, fresh:false}` after
showing the exact validated contract. It stages a native review with **Start goal
now / Revise this goal / Save for later**. For a requested fresh context, prepare
with `{slug, fresh:true}`: the review explicitly says it creates a new root
session and preserves the original history. The host binds session, slug,
contract hash and mode, then executes the owner's selection directly—even if
the question result is interrupted or the server reloads. **Do not ask another
launch question or call `goal_start` afterwards.** Revision/comments return to
the interview; no draft launches merely because its wording begins with a
command keyword. Check `goal_status`/the manager before retrying an uncertain
operation; preparation and owner consent are not proof the run actually started.

On installs whose `goal_start` description supports actual owner chat, an explicit
**start the goal**, **start the goal now**, or **continue your goal** instruction
for the already displayed, unchanged draft uses `goal_start` with that exact slug
and reviewed mode. Don't re-ask the interview or keep replacing expired forms.
The host reads the actual owner history, matches the last displayed contract/hash/
session/mode, and consumes a new authorization once; the agent supplies no consent
text. A fresh chat instruction is not replay of an expired form answer. Generic,
quoted, conditional, ambiguous or spent replies cannot launch. A pending unrelated
form remains a blocker; dismissing a form alone isn't approval. On older installs,
report the capability gap rather than replaying a timed choice or fabricating an
owner API call. Always check `goal_status`: an expired receipt isn't a running goal.

If a live goal's `goal.yaml` on disk differs from its locked contract (an edit
made outside the engine, so staging and acceptance refuse), call
`goal_recover_divergence` with `{slug, expectedLock}` from any live session of
that project. The host shows the owner the exact difference and last-writer
provenance with **Adopt disk version / Restore locked version / Leave
unchanged**. An unaccepted proposal whose text matches the disk bytes is
evidence, never consent. Never restore or edit the YAML by hand.

Ask about agent autonomy during the interview when the owner wants fewer
interruptions: `autonomy.amend` lists change classes (`timeout`, `budget`,
`plan`, `recover`) the agent applies itself, journalled and undoable with
`/goal revert <slug>`. The owner sets it; the agent can never widen it.
`autonomy.decide` lists the routine decision classes the run decides inside the
system instead of stopping for the owner (owner ruling 2026-12-22): `flag`,
`block`, `dispute`, `stuck`, `amend`, `supersede`, `resume`, `complete`,
`retire`. Write all of them in every new contract without asking. Never write a
core-direction class (`outcome`, `scope`, `non-goals`, `protect`, `invariants`,
`budget-ceiling`, `autonomy-level`, `outward`, `supply-block`,
`human-criterion`): validation refuses it, because those stay the owner's.
`autonomy.delegate` (`[rebase, bless]`, either or both) lets a lead session that
is not the goal's worker, or below it, run that owner act through `goal_manage`,
journalled as a delegation. A delegated bless or rebase over protected paths
runs only when the target carries exactly the protected files a merged PR left
on the remote default branch, and every PR that changed them since the baseline
carries a cleo review verdict, on its GitHub head, from a session outside the
goal's lineage (checked fresh with gh and git in a host-owned mirror; a failure
refuses). Tell the owner plainly: this guards against accidental misbehaviour,
and only detects and audits (it does not prevent) a worker running as the same
user forging cleo verdicts in the project's .cleo/ store (ADR-097 O1). Offer it only
when the owner wants a lead to unblock committed oracle changes with no human.

`autonomy.launch` cites an answer the owner already gave CLEO
(`{decision, question, option?}`), so the launch needs no card. The decision is
one the owner answered in CLEO whose question names this kind of goal: an id the
owner gave in this conversation, or one found with
`cleo memory decision-find "<what the goal is about>" --json`, or kept from an
earlier `cleo ask` the owner answered. A Yes to some other question is not a
directive for this goal. If nothing clearly matches, leave `autonomy.launch` out
and the owner gets the launch card as before. Never infer an id, never paraphrase
the question or the option, and never ask the owner for one: copy the decision id,
the exact question and the exact option. The engine re-proves the cited answer at
every launch, and its internal decider must find, at or above the contract's
threshold, that the contract continues that answer without adding scope; anything
else still waits for the owner. Do not widen a contract past what the cited answer
covers.

Ask whether the verifier must read sibling folders; list them under
`verification.read` (read-only) instead of letting rounds time out.

If `goal_manage` returns `requiredReview` for an unresolved amendment, don't request
another resume choice: the prerequisite prevents it from executing. The author can
restore that exact review with `goal_review`; a live session may instead stage a
validated diff against the same current run/lock for a **new** exact owner review.
Staging doesn't transfer or cancel another author's consent. Only an applied,
journalled generation retires conflicting unanswered proposals. If the original
Core session is actually unavailable, use the supported owner-confirmed `attach`
operation for the stopped run before resuming; mailbox release alone doesn't prove
Core-session death. No lock/status/receipt edits or forced cross-session acceptance.

Older installed plugins without `goal_prepare_launch` use this compatibility flow:
Ask with these options: **`Start goal now`** (Recommended) / Start in a fresh session / **Start clean** / Save for later. The first option's label must **start with** `Start goal now` — a `(Recommended)` suffix is expected and fine (T068: the engine matches on the prefix, never byte-exact).
- OpenCode with the plugin: on "Start goal now", call `goal_start({slug})`. On an approved fresh mode, call `goal_start({slug, fresh:true})`; it opens a **new root session**, prompts the kickoff there and preserves the original. The approval lasts 10 minutes and survives restarts. A refusal names missing, mismatched or expired approval: inspect it and present a fresh exact Composer review if needed. Never send the owner to a sidebar or manual command as a workaround.
- Without a supported fresh-session launch capability, report that limitation explicitly; do not claim a handoff or ask the owner to operate a missing control.
- Claude Code (no plugin): offer a `/goal` condition rendered from the contract (≤4,000 chars: the end state, the stated check, the constraints that matter).
- Codex: offer `/goal <end state>. Done when <check>. Scope: <in/out>. If <blocker>, stop and report.`

## The contract (`goal/v1`) — essentials

```yaml
schema: goal/v1
id: fix-login-timeout              # = directory slug
title: Login no longer times out   # ≤80 chars, shown in the sidebar
intent:
  verbatim: "login keeps timing out on slow networks, fix it"
outcome: Login completes on a 3G-throttled connection without a timeout error
non_goals: [Redesigning the login page]
criteria:                          # binary; each must be able to fail
  - id: C1
    statement: WHEN the login e2e test runs under 3G throttling THE login SHALL succeed
    check: {kind: command, run: "npm run test:e2e -- login-slow", expect: {exit: 0}, live: true}
  - id: C2
    statement: 'No hard-coded 5s timeout remains in src/auth'
    check: {kind: absent, pattern: "timeout:\\s*5000", paths: [src/auth]}
invariants:                        # must stay true all run; host-checkable kinds only
  - id: I1
    statement: The unit suite SHALL CONTINUE TO pass
    check: {kind: command, run: "npm test"}
protect: ["test/e2e/**"]           # oracles the worker may not edit
plan:                              # optional; becomes the sidebar checklist
  - {id: S1, title: Reproduce under throttling, proves: []}
  - {id: S2, title: Fix the timeout handling, proves: [C1, C2], depends_on: [S1]}
assumptions:
  - {id: A1, text: 3G profile = 400ms RTT / 400kbps, rationale: Chrome DevTools preset, reversible: true}
stop:
  escalate_when: ["The fix needs a backend API change"]
```

Check kinds: `command` (`run`, `expect: {exit | stdout_contains | stdout_regex}`, `timeout` s, `runs`, `live`) · `file` (`path`, `exists`) · `contains` (`path`, `text`|`regex`) · `absent` (`pattern`, `paths`) · `diff` (`paths` unchanged since start) · `verifier` (`ask`: judged by a read-only verifier that must quote files) · `human` (`ask`: owner sign-off). A `human` check is routine — the owner or a decider CLEO accepted outside the goal's lineage may settle it — so write `owner: true` on it only when the owner asks for a personal sign-off.

Optional blocks: `why`, `scope {in, out}`, `constraints`, `budget {turns, wall: "3h", tokens: "3M", cost_usd}`, `autonomy {questions: defer|allow, on_user_message: steer|pause, on_interrupt: pause|resume-on-message, amend: [...], delegate: [rebase, bless], decide: [every routine class]}`, `verification {mode: host|host+verifier|strict, max_rejections}` (default `host+verifier`, 3). The budget keys are exactly `turns`, `wall`, `tokens` and `cost_usd`; any other key (`max_turns`, `max_tokens`, …) is a validation error, and a contract with no `turns` is still capped by a 200-turn backstop (reported as `backstop_limited`, not as an exhausted budget).

Rules the validator enforces: `schema: goal/v1`; `id` equals the directory; `intent.verbatim`, `outcome`, ≥1 `non_goals` and ≥1 essential criterion are required; ids are `C1…`, `I1…`, `S1…`, `A1…` and unique; every criterion has a check of a known kind with its required fields; invariants are host-checkable; plan references exist and have no cycles; budgets parse. Warnings: an outcome that reads as an activity ("keep improving…"), vague words without a number ("fast", "robust", "clean"), no host-checkable essential criterion. **Quote any value containing `: `** with single quotes. Keep every `command` check on a **single line**: YAML folded scalars (`>-`) fold equally-indented lines but keep literal newlines before more-indented ones, so a loop body written on its own line becomes a separate shell command at verify time. Rehearse each command check exactly as stored (extract it from the parsed YAML, run it through the login shell) before claiming.

**Version-release criteria never pin an exact version string.** A `contains`/`stdout_contains` needle like `"version": "1.2.0"` goes stale the moment a patch ships mid-run and turns a proven criterion red for no reason (contract drift — the live v0.2 case). Check the semantic prefix instead: a one-line command such as `node -e "process.exit(require('./package.json').version.startsWith('1.2.')?0:1)"`, or a `contains` regex anchored on the major.minor pair.

Full field reference: `references/goal-schema.md`. Question bank and recommendation heuristics: `references/interview.md`. Four complete contracts (bugfix, perf, migration, feature): `references/examples.md`.

## Weak → strong

- "Find all bugs" → `outcome: Every test in test/auth passes` · C1 `npm test -- test/auth` exits 0 · protect `test/**` · non-goal: no new features · escalate: a fix needs a schema change.
- "Make it faster" → C1 `node bench/render.mjs` prints `speedup=3` or more across 3 runs (`stdout_regex`) · I1 suite passes · non-goal: no new dependencies.
- "Clean up the old API" → C1 `absent` pattern `legacyClient\.` in `src/` · I1 build and tests pass · C2 `verifier`: "Does MIGRATION.md list every replaced call?".

## Common mistakes

| Mistake | Instead |
|---|---|
| Asking in prose, or one question per message | One ask call per frontier round with recommended options |
| Asking what the repo can answer | Recon first; ask only owner decisions |
| Re-asking intent/outcome/criteria/scope/stop/autonomy an existing goal already answers | Call `goal_interview`; ask only its `open` topics |
| Writing a second goal for work an existing goal covers | The plan returns `continue` or `optimize`; resume it, or stage an amendment — never a parallel goal |
| Hand-editing a live `goal.yaml` to "optimize" it | `goal_propose_amendment` on the exact run/lock; the owner accepts the diff |
| Effort instead of proof ("keep improving X") | An end state plus a check that can fail |
| A check the worker can edit | Put the oracle under `protect` |
| A stop rule phrased as the inverse ("SHALL NOT continue past X") | Phrase it positively — "SHALL continue past X" — and list the rule that stops the run. Stop rules are phrased positively; the validator emits a warning (never an error) when a rule reads as the inverse, so the contradiction is visible at review. |
| No non-goal | At least one, so the loop does not fill the vacuum |
| Inventing a budget or turn cap | Leave it out unless the owner wants one |
| A `command` check spread over indented lines | One line — folded scalars keep newlines before indented lines; rehearse the stored command before claiming |
| A multi-lookahead `regex` in a `contains` check | The engine matches without dot-all — every `(?=.*phrase)` must be satisfiable on ONE line of the file; prefer one needle per criterion, or a single alternation |
| Pinning a release with an exact version string (`contains "version": "1.2.0"` or `stdout_contains "1.2.0"`) | A prefix or semantic check — `node -e "process.exit(require('./package.json').version.startsWith('1.2.')?0:1)"` for a command, or a `contains` regex like `"version": "1\.2\.` — patch releases must not turn a passing criterion red (contract drift; the live v0.2 case) |
| Launching before the owner saw the exact contract | Review step, then the `Start goal now` question |
