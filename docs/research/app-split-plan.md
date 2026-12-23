# app.ts split plan: slice map for a no-behavior-change extraction

Status: **proposed**, written 2026-12-21 for T201 (research). Governing decision: ADR-097 amendment A1, "Not on the deletion list" — *"The app.ts split (5,275 lines, one class) is a no-behavior-change refactor tracked separately, guarded by the existing host suite."* This note is that "tracked separately": it maps `GoalApp` (`src/server/app.ts`), cuts it into ten single-PR slices along the seams ADR-097-A1 will later move or retire, and files one task per slice.

**Analysed commit: `44285bf669ecca616fcb9d3961d415344ad07576`** (origin/main, "Merge pull request #47 from kryptobaseddev/fix/T203-verified-owner-facing-defects"). `src/server/app.ts` there is **5,316 lines**: class `GoalApp` at 131–5048, module helpers at 5050–5316. Every line number in this note is for that commit.

main moved five times while this was written (`3afe108` → `077062a` → `2be6dc6` → `2485105` → `44285bf6`), and it will move again. **Treat every number as a hint and locate by member name:** `grep -n "private async proposeAmendment" src/server/app.ts`. The ranges are member-inclusive (a member's doc comment through its closing brace).

No test or build was run to produce this note. Guard suites were named by reading test sources; the three earlier audit passes were used as leads only.

## 0. Summary for the lead

- **Ten slices plus a delete-first PR.** Slices 1–2 move code that needs no host effect; slices 3–6 move narrow, mostly pure regions; slices 7–10 are the coupled ones. Each is one PR and one task, cut in order.
- **Net effect on `app.ts`: roughly −2,000 lines (5,316 → about 3,100–3,300).** What leaves is the code ADR-097-A1 retires or moves (about 550 lines: CLEO calls, store migration, the launch-approval file, workstreams, continue-work, handoff, `cleoRollupFor`) plus the harness-neutral rules (run reads, contract resolution, recovery, interview admission, worker tools, turn application, amendment and divergence flow, owner-act transitions). What stays is the OpenCode adapter surface, the loop's event source and admission, the verifier child, and owner-form presentation — which the ADR keeps in the runtime.
- **Start condition:** every slice waits for PR #42 (T198) to merge, because its CI job is the parity proof (section 5). Slice 4 also overlaps code that PR #42 edits, slice 1 one line that PR #46 adds, and slice 10 overlaps PR #46 and T197 (section 3).
- **Three decisions are the lead's** (section 8): whether slice 10 waits indefinitely for T197; whether to add the host job to `.cleo/project-context.json`; and whether slice 0 ships as its own PR.

## 1. Shape of GoalApp today

Binding classes used below:

- **OpenCode-bound** — calls `this.ctx.*` (61 lines in the file), subscribes to OpenCode event names (`session.execution.*`, `form.created|replied|cancelled`), depends on OpenCode form or question shapes (`form.create` fields, `questions[].options[].label`, the `GOAL_DECISION_JSON:` / `GOAL_FORM_JSON:` ask-tool text), emits rpc event names (`updated`, `notice`, `summary`, `decision`, `decision.resolved`, `decision.failed`, `handoff`), or sniffs OpenCode message-part shapes.
- **Harness-neutral, host-coupled** — no OpenCode API, but uses `this.serial`, `this.persist` (59 call sites), `this.noticeM`, `this.decide`, `this.transcript`, `this.emitUpdate`, `this.timers`, or Bun-only APIs (6 lines: 61, 2269, 2701, 2702, 2866, 4035).
- **Already pure** — reads only its inputs and the store/engine modules.

| # | Region and members | Lines | What it is responsible for | Binding |
|---|---|---|---|---|
| 1 | Module header: imports, `askedDecisionIds`, `defaultRunner`, `Options`/`DEFAULTS`, local types, `canonical`, `json` | 1–130 | wiring; the once-per-process set of asked decisions; the Bun cleo runner; plugin options | host-coupled (`defaultRunner` 58–66 is Bun-only); rest neutral |
| 2 | Class opening, fields and constructor | 131–193 | the shared maps (`runs`, `loaded`, `notes`, `facts`, `timers`) and the three owner-review stores | OpenCode-bound (`ctx.location.directory`, `ctx.options`) |
| 3 | Lifecycle: `start`, `resumeRestarted`, `stop`, `disposeRegistrations`, `announceSurface` | 197–317 | recover, register the whole surface atomically, re-announce it on hot-load, resume restarted runs | OpenCode-bound |
| 4 | `recover` | 319–365 | applies the pure `restartDecision` to every goal on disk and mirrors runs into memory | neutral, host-coupled |
| 5 | Disk-backed run reads: `diskRun`, `fresh`, `shadowSafe`, `recency`, `findRunForSession`, `stateFor`, `runOf`, `liveRunOf`, `adopt`, `mirrorDisk` | 369–484 | which copy of a run a read sees (memory or run.json) | **already pure** (reads `this.store`, `this.runs`) |
| 6 | `reconcile` | 486–501 | `/goal reload`: mirror disk, re-announce the surface | OpenCode-bound (`announceSurface`) |
| 7 | Run-state repair: `recoverRunState`, `repairRunState` | 503–555 | a corrupt run.json is repaired only from its own ledger and evidence | neutral, host-coupled (`noticeM`) |
| 8 | `serial` | 557–565 | the one mutation queue | host primitive |
| 9 | Contract/lock helpers: `load`, `priorContract`, `contractOf`, `recoveryCall`, `targetOf`, `divergenceOf`, `divergenceRefusal` | 569–652 | the locked generation of a run; divergence detection and its refusal text | **already pure** (store + `loaded` cache) |
| 10 | `persist` | 654–672 | account, write run.json, refresh the registry, push a TUI update | neutral, host-coupled |
| 11 | `factsOf`, `executionRoot`, `deferIfHeld`, `flushDeferred` | 674–720 | per-session facts; the execution root; `/goal` commands deferred behind a busy turn | first two pure; last two host-coupled |
| 12 | Legacy launch-approval file (T068): `approvalsFile`, `readLaunchApprovals`, `writeLaunchApproval`, `clearLaunchApproval`, `launchApproval` | 722–762 | `.launch-approvals.json`, the pre-review launch consent | **already pure** (fs over owner-state paths) |
| 13 | `bindLegacyLaunchForm` | 764–781 | seals a legacy launch choice at form creation | OpenCode-bound (form shape) |
| 14 | View and emitters: `timelineOf`, `view`, `emitUpdate`, `summarize`, `notice`, `noticeM` | 783–898 | the `GoalView` the TUI and tools read; post-goal summary; notices | first two pure; rest OpenCode-bound (rpc events, `transcript` which wraps `session.synthetic`, cleo spawn) |
| 15 | Owner-decision presentation: `decisionTarget`, `decide`, `publishDecision`, `restorePendingDecision`, `reaskDecisionForm`, `askDecisionForm`, `transcript` | 900–1034 | every owner decision point: durable request, rpc `decision`, the composer question | OpenCode-bound; `decisionTarget`, `restorePendingDecision`, `reaskDecisionForm` are pure |
| 16 | Launch receipts: `publishLaunch`, `launchDisposition`, `launchActivity` | 1036–1054 | launch review receipts and activity | OpenCode-bound (rpc `updated`, `transcript`) |
| 17 | Kickoff triage and interview: `kickoffTriage`, `interviewAnswers`, `interview`, `triageRefusal` | 1056–1185 | the store-backed adapters over the pure `kickoff-triage.ts` and `interview.ts` | **already pure** (one ledger write) |
| 18 | Launch review flow: `prepareLaunch`, `presentLaunch`, `recoverLaunchReviews`, `recoverOwnerReviews`, `reviewLaunch`, `launchFromOwnerChat`, `resolveLaunch` | 1187–1429 | stage, present, recover and execute a launch review | mixed: admission neutral; presentation OpenCode-bound (7 `this.ctx.*` lines) |
| 19 | Owned-question matchers: `ownedLaunchQuestion`, `ownedAmendmentQuestion`, `ownedDecisionQuestion` | 1431–1447 | is this `question` call the engine's own? | pure logic, OpenCode question shape |
| 20 | Decision-form resolution and recovery: `resolveDecisionForm`, `silenceDecision`, `recoverDecisions`, `reviewDecision` | 1449–1577 | map a form answer to an owner act; silence stale decisions | OpenCode-bound; `silenceDecision` neutral |
| 21 | Amendment and divergence state machine (14 members) | 1579–2114 | propose, apply by policy, recover, resolve, revert and retire contract generations | mostly neutral, host-coupled (29 host-effect lines; 8 `this.ctx.*` lines in 6 members) |
| 22 | Start and admit: `startClean`, `startGoal`, `startGoalLocked`, `amendGoal`, `resumeAccepted` | 2118–2353 | supersession, rehearsal, run creation; `/goal amend confirm` | `startClean` OpenCode-bound; rest neutral, host-coupled (one `Bun.write`) |
| 23 | Peer channel and workstreams: `peerChannel`, `peerCooldownMs`, `peerPollMs`, `liveSuccessor`, `dispatchWorkstreams`, `scheduleWorkstreamPoll`, `consumeWorkstreamReplies` | 2357–2519 | AgentMBX workstream dispatch and return validation | neutral, host-coupled |
| 24 | Continue-work, announce, peer poll: `continueWork`, `startContinuation`, `announceAvailability`, `schedulePeerPoll` | 2521–2688 | what the loop does after a goal completes | neutral, host-coupled |
| 25 | `writeHandoff` | 2690–2737 | writes `handoff.md` / `handoff.json` for a fresh launch | neutral, Bun-only |
| 26 | `admit`, `schedule` | 2739–2849 | send the continuation; arm the next wake | `admit` OpenCode-bound at the send only (reached through `adapter.continuation`); rest neutral, host-coupled |
| 27 | Event loop: `eventLoop`, `onEvent` | 2853–3039 | subscribe, filter to this location, dispatch | OpenCode-bound |
| 28 | Turn application: `onEnqueued`, `onTurnEnd`, `liveChecks`, `onFailed`, `onInterrupted` | 3041–3255 | apply the pure `decide` to a turn end or failure | neutral, host-coupled (33 host-effect lines) |
| 29 | Verify round: `verify`, `required` | 3259–3418 | run `verifyClaim`, fold the verdict, route to complete / needs_review / running | neutral, host-coupled (19 host-effect lines) |
| 30 | Verifier child: `runVerifier`, `resolveVerifierModel` | 3420–3590 | the read-only child session, its rounds, timeouts and transcript | OpenCode-bound (10 `this.ctx.*` lines) |
| 31 | `ownedSlugs`, `ownerAct`, `ownerActLocked` | 3594–3928 | decision reservation; resolve the target; apply an owner act | mixed: wrapper and five host-bound acts OpenCode-shaped; the transition switch 3769–3927 is neutral, host-coupled |
| 32 | `provenance`, `scopedVerifierAgent`, `registerAgents`, `registerSkill` | 3932–4030 | runtime provenance; the verifier agents; the skill | OpenCode-bound |
| 33 | CLEO glue: `gitText`, `cleoRun`, `scopedCleoReport`, `runCleoBridge`, `cleoLinkFor` | 4032–4085 | the runners the bridge needs | neutral, Bun-only |
| 34 | `registerCommand`, `command`, `goalIntent` | 4087–4318 | the `/goal` command | mixed: `command.transform`, three `session.prompt` lines and one `ctx.options` read are OpenCode-bound; dispatch neutral |
| 35 | `cleoRollupFor`, `statusText`, `listText`, `list`, `inventory`, `goalDetails`, `withSessionMetadata` | 4320–4388 | rollup, status text, project inventory | text and list pure; `cleoRollupFor` neutral; `withSessionMetadata` OpenCode-bound |
| 36 | Store-migration surface: `migrationRoots`, `storeMigrationPlan`, `describeMigrationPlan`, `migrateStore`, `migrateStoreLocked` | 4392–4482 | `/goal migrate` and `goal_migrate` | neutral, host-coupled |
| 37 | `manageGoal`, `unholdAmendmentChat`, `unholdLaunchChat` | 4484–4627 | the `goal_manage` path; release a form so admitted chat reaches the agent | mixed (4 `this.ctx.*` lines) |
| 38 | Hooks: prompt, context, compaction, `execute.before` | 4629–4718 | inject the contract; the write guard | OpenCode-bound |
| 39 | RPC registration | 4720–4744 | the eight TUI methods | OpenCode-bound |
| 40 | Tools (19 registrations) | 4748–5048 | every `goal_*` tool | OpenCode-bound shell; about 65 lines of pure bodies (progress, claim, block, flag, wait) |
| 41 | Module helpers (12 functions and one type re-export) | 5050–5316 | verifier transcript readers, write-guard matchers, timeline text | **already pure** |

The regions sum to 5,255 lines; the other 61 are blank separators, the twelve section markers and the class's closing brace. Roughly **1,900 lines (36%) are OpenCode-bound outright, 650 (12%) are already pure, and 2,750 (52%) are harness-neutral but host-coupled** — that last group is the "two-thirds" the task title names, and it is where the slices cut.

## 2. Slices

Each slice is one pull request and one task. They are cut **in the order below**, each on main after the previous one merges, because they all edit the same file. Three extraction patterns are used; a slice names which. Guard suites are given by file stem: a host name is `test/host/<name>.test.ts`, a unit name `test/unit/<name>.test.ts`.

- **Pattern A — pure functions.** The member reads only its inputs. Its body becomes an exported function; `this.<data>` becomes a parameter. `GoalApp` keeps a one-line private method with the old name where call sites are many.
- **Pattern B — a flow object with a port.** The members call host effects. They move into a class constructed once by `GoalApp` with a small typed `host` object. Bodies are copied verbatim: `this.<hostEffect>` becomes `this.host.<name>`, and a shared map is passed as the **same object reference**.
- **Pattern C — narrow callbacks, never `ctx`.** Where moved code used `this.ctx.session.*`, the port exposes one function per use (`actorIsLive(sessionID)`), so the module holds no OpenCode type.

### Slice 1 — the view and status text (the pattern-prover)

- **Moves:** `targetOf` 626–629; `timelineOf` 783–789; the body of `view` 794–844; `statusText` 4346–4351; `listText` 4353–4357; `timelineText` 5206–5245.
- **Target:** new `src/server/view.ts` (Pattern A). It builds the server→TUI contract (`GoalView`, `GoalTarget` from `src/rpc.ts`) and the `/goal status` and `/goal list` text. It does not go into `src/tui/format.ts`: that is the TUI's own formatter and it is in the TUI bundle, so editing it would force a `dist/tui.js` rebuild (Appendix B). Exports: `targetOf(state)`, `timelineOf(store, state)`, `buildGoalView({ state, contract, timeline, awaitingUser, store })`, `statusText(view, rollup)`, `listText(goals)`, `timelineText(event)`.
- **Host needs:** none.
- **What stays in `app.ts`:** `view(state)` keeps its signature **and its early return** — today `timelineOf` and `factsOf` are not called when the contract is missing, and `factsOf` creates a facts entry as a side effect. `targetOf`, `statusText` and `listText` stay as one-line delegators, so their call sites do not change (`targetOf` ×6: 807, 1760, 4459, 4512, 4520, 4535; `statusText` 4120; `listText` 4117, 4125; `view` 848, 4347, 4727, 4830).
- **One accepted reorder, not observable:** `timelineOf` and `factsOf` are now evaluated before `budgetUse` and `workstreamRows` instead of after. Both of those are pure reads. If PR #46 has merged, `view` carries one more line (`parentSessionID`, inserted after 806); it moves with the body.
- **Guards.** Host: `refresh`, `refresh-convergence`, `multi-goal-refresh`, `session-goal-shadowing`, `waiting-completion`, `live-counters`, `command-ack`, `priority`, `harness-identity`, `read-only-calls`. Unit: `tui-format`, `tui-card`, `tui-dashboard` and `activity-tracer` (the last three carry the snapshot files), which consume a `GoalView` and must not change.
- **Parity proof:** the three host shards green on the PR plus those ten host files locally (section 5). No golden file covers `app.ts` output.
- **Reduction:** 113 lines leave; about 11 stay or are added (delegators and one import) — **about −102**.
- **Risk: low.** Pure functions, a typed input, no host effect.
- **Depends on:** nothing.

### Slice 2 — the module-scope helpers leave `app.ts`

- **Moves:** `contractVerifierModel` 5059–5067; `messageParts` 5069–5076; `verdictsFromTranscript` 5078–5093; `verifierCause` 5095–5117; `compactTranscript` 5119–5138; `exchangeEmpty` 5140–5165; `parseFallbackVerdicts` 5167–5204; `targetPaths` 5255–5261; `shellWriteTargets` 5263–5298; `globMatch` 5300–5314; the `export type { Status }` line 5316 (deleted, see section 4).
- **Targets (Pattern A):** new `src/verify/verifier-transcript.ts` for the seven verifier functions and new `src/engine/write-guard.ts` for the three write-guard functions. `makeUserMessage` (5247–5253) **stays**: it sniffs the host's `Message` class and its only caller is the context hook.
- **A trap for the implementer:** lines 5052–5058 are three doc comments stacked above `contractVerifierModel`. They belong to three functions — 5052 to `compactTranscript`, 5053–5055 to `verifierCause`, 5056–5058 to `contractVerifierModel`. Carry each to its function.
- **Host needs:** none. `verifier-transcript.ts` needs only `relative` from `node:path` and the `VerifierVerdict` type; `write-guard.ts` needs `LEGACY_GOALS_REL` for the default parameter of `shellWriteTargets`.
- **Call-site changes:** `runVerifier` (3420–3560) keeps its body and calls the imports; the `execute.before` hook (4688–4716) keeps its body and calls `targetPaths` / `globMatch`. The one external importer, `test/host/verifier-verdict-grace.test.ts:2`, is repointed to `../../src/verify/verifier-transcript` in the same PR; no re-export shim is left in `app.ts`.
- **Guards.** Host: `verifier-verdict-grace` (imports the moved functions), `verifier-empty-response`, `verifier-reliability`, `verifier-diagnostics`, `verifier-quote-escaping`, `verifier-model-effort`, `verifier-budget-floor`, `run-state-write-guard`, `amend`, `conversational-amend`, `owner-state-store`. Unit: `verifier-timeout` (it pins the `perRoundMs` line, which stays in `app.ts`).
- **Parity proof:** three host shards green plus those eleven host files locally.
- **Reduction:** 215 lines leave; two imports are added — **about −213**.
- **Risk: low.** These are already module-scope functions with no `this`. The write guard has no unit test today; its only guards are host suites that assert its two error strings.
- **Depends on:** nothing.

### Slice 3 — run reads, locked-contract resolution and restart recovery

- **Moves:** `diskRun` 369–373, `fresh` 375–386, `shadowSafe` 388–392, `recency` 394–396, `findRunForSession` 398–412, `stateFor` 414–426, `runOf` 428–435, `liveRunOf` 437–444, `adopt` 446–458, `mirrorDisk` 460–484; `recover` 319–365, `recoverRunState` 503–527, `repairRunState` 529–555; `load` 569–578, `priorContract` 580–590, `contractOf` 592–619, `recoveryCall` 621–624, `divergenceOf` 631–641, `divergenceRefusal` 643–652; the `Loaded` type at 116.
- **Targets (Pattern A, three modules):**
  - new `src/engine/run-reads.ts`: the ten run reads over `{ runs, store }`. `RunStoreReader = Pick<Store, "readRun" | "slugs">`. `fresh` is renamed `runIsFresh` at module scope; every other name is kept.
  - new `src/engine/locked-contract.ts`: `loadContract(store, cache, slug)` (was `load`), `priorContract`, `lockedContract(store, cache, state)` (was `contractOf`), `recoveryCall`, `divergenceOf(store, state)`, `divergenceRefusal(state, disk)`; `LoadedContract` (was `Loaded`), `ContractCache = Map<string, LoadedContract>`.
  - new `src/engine/run-recovery.ts` (Pattern B in function form): `recoverRuns(host)`, `recoverRunState(host, slug)`, `repairRunState(host, slug, text, duplicates)`.
- **Host needs:** the run reads and the contract helpers need none. `run-recovery.ts` takes `RecoveryHost = { store: Pick<Store, "slugs" | "readContract" | "writeRun" | "ledger" | "readRunRaw" | "recent" | "locate" | "keepCorruptRun">; runs: Map<string, RunState>; amendmentReviews: Pick<AmendmentStore, "all">; recoveredAmendmentRuns: Set<string>; pendingResumes: RunState[]; notice(sessionID, message): void }`. Pass the **review store itself**, not a precomputed answer: `recover` reads its sidecar once per slug today and must keep doing so.
- **What stays in `app.ts`:** one-line delegators for `stateFor` (11 call sites), `contractOf` (24), `load` (9), `recoverRunState`, `divergenceOf`, `divergenceRefusal`; `recover()` called from `start()` at 207. The five direct `this.loaded.set(...)` writes in the amendment commit paths (1678, 1795, 1851, 2026, 2325) stay and keep working on the same `Map`.
- **Why this seam:** ADR-097-A1 moves the store behind `@cleocode/core/goal`. After this slice the engine's disk reads go through two narrow reader types (`RunStoreReader`, and `Pick<Store, …>` for contracts), so the later store swap changes the object `GoalApp` passes, not the rules. `RunStoreReader` is the read part of the `TickStore` shape `tick.ts` already takes.
- **Guards.** Host: `session-goal-shadowing`, `refresh`, `refresh-convergence`, `multi-goal-refresh`, `restart-continuity`, `recovery-hardening`, `recovery-target-key`, `stale-writer`, `read-only-calls`, `manager-inventory`, `run-state-corruption`, `reload-atomicity`, `invalid-locked-contract-repair`, `divergent-contract-recovery`, `amendment-review-recovery`, `store-layout-compat`, `paths`, `session-fallback`. Unit: `inventory` (it pins `preferredRun`, a sibling rule that is deliberately not unified — section 7), `interrupt-policy`, `stale-writer`, `store-layout-compat`.
- **Parity proof:** three host shards green plus those eighteen host files locally. The ledger events written at startup (`recovered`, `recovery-shadow-avoided`, `run-state-corruption`, `run-state-repaired`, `run-state-unprovable`) keep their names and fields.
- **Reduction:** 296 lines leave; about 24 stay or are added — **about −272**.
- **Risk: medium-low.** `stateFor` and `contractOf` are the hottest reads in the file, and `recover` writes run.json and the ledger before anything is registered. Eighteen host suites assert on both.
- **Depends on:** slice 0 (it simplifies `load`). PR #47's edit to `load`'s "no goal named" text (573) is merged: it reads `this.store.roots.goalsRel`, and moves unchanged because the module function takes the store.

### Slice 4 — every CLEO process spawn in one module

- **Moves:** `defaultRunner` 58–66; `gitText` 4032–4041; `cleoRun` 4043–4047; `scopedCleoReport` 4049–4065; `runCleoBridge` 4067–4075; `cleoLinkFor` 4077–4085; `cleoRollupFor` 4320–4344.
- **Target:** new `src/server/cleo-host.ts` (Pattern A). Exports: `defaultRunner`, `gitText(root, args)`, `cleoRun`, `scopedCleoReport(root, testFiles)`, `runCleoBridge({ root, tasks, links, commitByTask })`, `cleoLinkFor(contract, task)`, `cleoRollupFor(contract, state)`. `root` replaces `this.root`.
- **Why `src/server/` and not `src/engine/cleo-link.ts`:** no module under `src/engine/`, `src/verify/`, `src/contract/`, `src/util/` or `src/cli/` references `Bun.` today (checked with `git grep`), and the CLI bin refuses a bundle that does. `defaultRunner` and `gitText` are `Bun.spawn`. Putting them in the engine would break that convention. The ADR lists "CLEO calls" and `cleoRollupFor` among the `app.ts` concerns that leave and retires `cleo-bridge.ts` unported; after this slice all of that is one file.
- **Host needs:** none. The nine other uses of `defaultRunner` in `app.ts` (864, 2275, 2277, 2536, 2537, 3381, 3667, 4249, 4256) import it.
- **Call-site changes:** `verify` 3358 (`runCleoBridge`, `cleoLinkFor`); `/goal cleo` 4246–4291 (`gitText` 4283, `cleoLinkFor` 4280, `runCleoBridge` 4287, `cleoRollupFor` 4265); `/goal status` 4119 (`cleoRollupFor`). `cleoRollupFor` takes the contract its caller resolved; the one-line delegator in `app.ts` keeps `this.contractOf(state)`.
- **Do not change while moving:** `scopedCleoReport` discards its `runShell` result and writes under `.opencode/cleo-reports/`; `continueWork` honours `OCGOAL_CLEO_BIN` (2536) while `cleoRun` does not (4045); `defaultRunner` drops stderr. These are recorded follow-ups (section 5, rule 3).
- **Guards.** Host: `cleo-health`, `cleo-linkage`, `cleo-evidence-bridge`, `cleo-evidence-rollup`, `summary`, `continue-work`, `goal`, `decompose-act`, `complete-decision`. Unit: `cleo-link`, `cleo-criterion-map`, `cleo-rollup`, `cli-contract`.
- **Parity proof:** three host shards green plus those nine host files locally.
- **Reduction:** 84 lines leave; about 7 stay — **about −77**.
- **Risk: medium-low.** Same commands, but these functions spawn `cleo`, `git` and `bun test`; a wrong `cwd` would change behavior silently. Nine host suites run them against a fixture `cleo` on `PATH`.
- **Depends on:** PR #42. It rewrites the two body lines of `cleoRun` (4045–4046) into a try/catch; the slice moves that shape, not the one printed here.

### Slice 5 — the store-migration surface and the legacy launch-approval file

- **Moves:** `migrationRoots` 4392–4400, `storeMigrationPlan` 4402–4414, `describeMigrationPlan` 4416–4425, `migrateStoreLocked` 4466–4482; `LegacyLaunchApproval` (type, 118), `approvalsFile` 722–730, `readLaunchApprovals` 731–743, `writeLaunchApproval` 744–749, `clearLaunchApproval` 750–756, `launchApproval` 757–762.
- **Targets (Pattern A):** new `src/engine/store-migration-surface.ts` and new `src/engine/launch-approvals.ts`. Both take `{ root, roots }` where the methods used `this.root` and `this.store.roots`; `launchApproval` also takes the TTL (`this.options.launchApprovalMs`).
- **Why new files:** the ADR lists "store migration" and "launch-approval file" separately as `app.ts` concerns that leave. The existing `src/engine/store-migration.ts` is in the CLI bundle; adding host-only surface text to it would force a `dist/cli.js` rebuild for no gain. `src/engine/owner-state.ts` already names `.launch-approvals.json` in `OWNER_STATE_FILES`; the new module is its file format.
- **What stays in `app.ts`:** `migrateStore` 4427–4464 (it creates the owner decision through `decide` and `askDecisionForm`) and `bindLegacyLaunchForm` 764–781 (it reads the OpenCode form shape), plus one-line delegators for `storeMigrationPlan` (4438, 4469, 4822), `launchApproval` (4984), `readLaunchApprovals` (4992) and `clearLaunchApproval` (5006). The `form.replied` handler keeps calling `writeLaunchApproval` at 2944.
- **Host needs:** none.
- **Guards.** Host: `store-migration`, `migrate-bin`, `migrate-goal-ux`, `launch-approval`, `owner-state-store`, `goal-launch-flow`, `natural-goal-flow`, `paths`. Unit: `store-migration-plan`, `owner-state-paths`, `launches`, `store-layout-compat`.
- **Parity proof:** three host shards green plus those eight host files locally.
- **Reduction:** 93 lines leave; about 12 stay — **about −81**.
- **Risk: medium-low.** A wrong path here loses pending approvals; `launch-approval` and `owner-state-store` assert the resolved locations.
- **Depends on:** slice 0 (it edits the `launchApprovedAt` lines in this region).

### Slice 6 — kickoff triage and interview admission

- **Moves:** `kickoffTriage` 1056–1080, `interviewAnswers` 1082–1114, `interview` 1116–1178, `triageRefusal` 1180–1185.
- **Target:** new `src/engine/kickoff-admission.ts` (Pattern A). It is the store-backed adapter over the pure `src/engine/kickoff-triage.ts` and `src/engine/interview.ts`, which are not edited. Exports: `kickoffTriage(goals, slug, contract, options?)`, `interviewAnswers(deps, slug)`, `interviewPlan(deps, args)` (was `interview`), `triageRefusal(assessment)`.
- **Host needs:** `InterviewDeps = { list: () => GoalSummary[]; readContract(slug); runOf(slug, runId); contractOf(state); ledger(slug, event) }`. Pass **`list` as a callback**: `interview` builds the project inventory twice (1143, 1157) and `interviewAnswers` once more (1087, reached from `interview` at 1132). Hoisting that to one call would be an optimization, not a move.
- **Dropped with the move:** the `_sessionID` parameter of `interview` (1116) has no uses; the module function takes only `args`. The tool handler at 4812 changes to `this.interview(args)`.
- **What stays in `app.ts`:** delegators `kickoffTriage` (1200, 2180), `triageRefusal` (1202, 2182) and `interview` (4812).
- **Guards.** Host: `kickoff-triage`, `duplicate-launch`, `duplicate-launch-guidance`, `interview-modes`, `goal-launch-flow`, `lab-lifecycle-triage`, `inventory-tool`, `owner-chat-launch`, `launch-disposition`. Unit: `kickoff-triage`, `interview`, `similarity`.
- **Parity proof:** three host shards green plus those nine host files locally. The `kickoff-triage` and `interview-plan` ledger events keep their shape.
- **Reduction:** 127 lines leave; about 16 stay — **about −111**.
- **Risk: medium-low.** Read-only apart from one ledger write; `prepareLaunch` and `startGoalLocked` both gate on the triage answer.
- **Depends on:** nothing (it can use the slice-3 readers through the delegators).

### Slice 7 — workstreams, peer polling, continue-work and the launch handoff

- **Moves:** `peerChannel` 2357–2367, `peerCooldownMs` 2369–2372, `peerPollMs` 2374–2377, `liveSuccessor` 2379–2390, `dispatchWorkstreams` 2394–2441, `scheduleWorkstreamPoll` 2443–2469, `consumeWorkstreamReplies` 2471–2519, `continueWork` 2521–2591, `startContinuation` 2593–2632, `announceAvailability` 2634–2655, `schedulePeerPoll` 2657–2688, `writeHandoff` 2690–2737; the fields `peerChannelInstance` 175–176, `dispatchingWorkstreams` 177–178, `workstreamPolls` 179–180.
- **Target:** new `src/engine/workstreams-flow.ts` (Pattern B): one class `WorkstreamsFlow` holding the three fields and the twelve methods. One class, not three modules, because the members call each other in both directions (`continueWork` → `announceAvailability` → `schedulePeerPoll` → `consumeWorkstreamReplies`).
- **Host needs:** `WorkstreamHost = { root; store: Store; serial(fn); persist(state); notice(sessionID, message); transcript(sessionID, text); contractOf(state); timers: Map<string, ReturnType<typeof setTimeout>>; disposed(): boolean; startClean(fromSessionID, slug, options); list(): GoalSummary[]; run: Runner }`. `timers` is the **same `Map`** `GoalApp.schedule()` and the owner acts clear: the poll keys are `workstreams:<session>` and `peer:<session>`, the loop's key is `<session>`, and `stop()` clears all of them. The six `process.env` reads stay inside the class and stay read at call time.
- **Why this seam:** ADR-097-A1 lists "app.ts … workstreams, continue-work and handoff" as leaving, "workstreams, peer-announce" as moving behind the API, and `continue-work.ts` as ported to `core/goal/draft.ts`; `peer-transport` stays in the runtime. After this slice each of those is a module swap.
- **What stays in `app.ts`:** delegators for `dispatchWorkstreams` (called from `admit` 2773), `continueWork` (from `verify` 3365) and `writeHandoff` (from `startGoalLocked` 2267).
- **Guards.** Host: `workstreams`, `peer-announce-host`, `continue-work`, `fresh-handoff`, `continuation-store`, `complete-decision`, `complete-decision-live-successor`, `clean-start`, `summary`, `goal`. Unit: `workstreams`, `peer-announce`, `continue-work`, `handoff`, `next-work`, `loop-stop-rules`.
- **Parity proof:** three host shards green plus those ten host files locally.
- **Reduction:** 374 lines leave; about 34 stay (three delegators and the port wiring) — **about −340**.
- **Risk: medium-high.** Timers and closures capture run objects; two pollers share one inbox; `dispatchWorkstreams` runs outside `serial` today and must keep doing so.
- **Depends on:** slice 4 (`run` is `defaultRunner` from `src/server/cleo-host.ts`).

### Slice 8 — worker tool bodies and turn application

- **Moves:** the `this.serial(...)` bodies of the `progress`, `claim`, `block`, `flag` and `wait` tools (4844–4872, 4884–4896, 4909–4920, 4933–4942, 4954–4964); `onEnqueued` 3041–3062, `onTurnEnd` 3064–3194, `liveChecks` 3196–3208, `onFailed` 3210–3235, `onInterrupted` 3237–3255; the `SessionFacts` type (117).
- **Targets (Pattern B in function form):** new `src/engine/worker-tools.ts` (`recordProgress`, `recordClaim`, `reportBlocker`, `flagCriterion`, `scheduleWait`) and new `src/engine/turn-application.ts` (`onEnqueued`, `onTurnEnd`, `liveChecks`, `onFailed`, `onInterrupted`).
- **Host needs:** `WorkerToolHost = { contractOf(state); ledger(slug, event); persist(state); notice(sessionID, message); blockerRepeats: number }`. `LoopHost = { options: Pick<Options, "liveChecks" | "cooldownMs" | "stallTurns" | "recoveryAt" | "backstopTurns" | "blockerRepeats" | "maxPromptFailures">; store: Pick<Store, "recent" | "ledger">; notes: Map<string, string>; contractOf(state); executionRoot(contract); persist(state); notice(sessionID, message); transcript(sessionID, text); decide(sessionID, slug, kind, message, extra?); summarize(state, contract, continued?); admit(state, kind); schedule(state, delayMs, kind); verify(state, contract, source); timers: Map<string, ReturnType<typeof setTimeout>>; factsOf(sessionID) }`. `notes`, `timers` and the facts map are the same objects `admit`, `schedule` and the context hook use.
- **What stays in `app.ts`:** every `tool("name", …)` registration with its description and schema (the `modelCan` guard and the `this.ready` check stay in the handler shell); `onEvent` and its `this.serial(() => this.onTurnEnd(state))` dispatch; the `session.usage.updated` branch, which reads an OpenCode payload.
- **Source pin:** `test/unit/skill-contract.test.ts:39-51` asserts each `tool("name"` token is in `src/server/app.ts`. This slice keeps them there; a later slice that moves registrations must repoint that test.
- **Guards.** Host: `goal`, `stall-activity-and-policy`, `stall-notice-policy`, `failed-execution`, `waiting-completion`, `wait-drain-round-trip`, `claim-behind-busy-turn`, `live-counters`, `session-fallback`, `progress-preconditions`, `worktree-progress`, `autonomy-level`, `decision-dialogs`, `lifecycle-authority`, `protected-bless`, `run-state-write-guard`. Unit: `loop-decision`, `tick`, `flagged-progress`, `state`.
- **Parity proof:** three host shards green plus those sixteen host files locally. The `turn`, `stall`, `stall-report`, `paused`, `wrapup`, `budget_limited`, `backstop_limited`, `blocked`, `progress`, `claim`, `block`, `flag` and `wait` ledger events keep their names, fields and order.
- **Reduction:** about 290 lines leave; about 45 stay (handler shells, port wiring, imports) — **about −245**.
- **Risk: medium-high.** This is the loop's state machine. A miswired port would double-persist or reorder a ledger write. Nearly every host suite exercises it, which is also why it is safe to move under the CI job.
- **Depends on:** nothing hard; cut it after slice 3 so `contractOf` is a delegator to a module function.

### Slice 9 — the amendment and divergence state machine

- **Moves:** `proposeAmendment` 1579–1654, `applyByPolicy` 1656–1692, `divergenceProvenance` 1694–1707, `recoverDivergence` 1709–1763, `resolveRecovery` 1765–1826, `revertPolicyChange` 1828–1857, `reviewAmendment` 1877–1908, `resolveAmendmentChat` 1910–1958, `resolveAmendment` 1960–2043, `recoverAmendmentCommits` 2045–2057, `retireAmendmentReviews` 2059–2079, `invalidateOldDecision` 2081–2091, `recoverAmendmentReviews` 2093–2114.
- **Stays in `app.ts`:** `presentAmendment` 1859–1875. It is the native form or question-tool presentation, PR #42 edits it, and ADR-097-A1 keeps owner forms in the runtime. The flow reaches it through the port.
- **Target:** new `src/engine/amendment-flow.ts` (Pattern B): one class `AmendmentFlow` constructed at the end of the `GoalApp` constructor.
- **Host needs (Patterns B and C):** `AmendmentHost = { serial(fn); runs; loaded: ContractCache; store; amendmentReviews; decisions; launches; timers; factsOf(sessionID); persist(state); emitUpdate(state); notice(sessionID, message); transcript(sessionID, text); decide(...); askDecisionForm(...); resumeAccepted(state, decisionId); presentAmendment(request); actorIsLive(sessionID): Promise<boolean>; ownerMessages(sessionID): Promise<any>; sendRevisionPrompt(sessionID, text): Promise<void>; cancelForm(sessionID, formID): Promise<void>; interruptSession(sessionID): Promise<void>; formState(sessionID, formID): Promise<{ state?: { status?: string; answer?: any } } | undefined> }`. The last six replace the module's `this.ctx.session.*` uses one for one: 1702 (`session.get`), 1928 (`session.context`), 1955 (`form.cancel`), 1990 (`session.prompt`), 2075 (`session.interrupt`), 2094 and 2105 (`form.get`). The module imports `loadContract`, `lockedContract`, `priorContract`, `divergenceOf` and `divergenceRefusal` from slice 3 directly.
- **Do not unify while moving:** the four commit-after-acceptance blocks (`applyByPolicy` 1672–1683, `resolveRecovery` 1789–1805, `revertPolicyChange` 1848–1855, `resolveAmendment` 2020–2040) repeat `delete state.claim; delete state.verdict; if (!…priority) delete state.priority`, which `amendedState` in `src/engine/amendment.ts:39-48` already does. They stay four blocks. A fifth copy sits in `amendGoal` (2319–2321), which this slice does not touch.
- **What stays in `app.ts`:** delegators for the entry points called from outside the region: `recoverAmendmentCommits` (206), `recoverAmendmentReviews` (1291), `reviewAmendment` (1531, 3762), `resolveAmendmentChat` (4799), `proposeAmendment` (4800), `resolveAmendment` (2922), `recoverDivergence` (4801), `revertPolicyChange` (3824), `invalidateOldDecision` (3715).
- **Guards.** Host: `amend`, `amend-statements`, `amendment-continuation`, `amendment-continuity`, `amendment-early-reply`, `amendment-resume-prerequisite`, `amendment-review-recovery`, `autonomy-policy`, `autonomy-level`, `composer-amendment`, `composer-amendment-consent`, `conversational-amend`, `divergent-contract-recovery`, `divergence-guidance`, `divergence-prerequisite-guidance`, `invalid-locked-contract-repair`, `lab-review-dispositions`, `recovery-hardening`, `recovery-target-key`, `stale-decision-silence`, `run-state-write-guard`, `owner-state-store`. Unit: `amendment`, `amendment-owner-intent`, `autonomy-policy`, `review-policy`, `decisions`, `stale-decisions`, `composer-decisions`.
- **Parity proof:** three host shards green plus those 22 host files locally. This is the largest single reduction and the most consent-critical code in the file.
- **Reduction:** 519 lines leave; about 55 stay (nine delegators and the port) — **about −464**.
- **Risk: high.** Fourteen members, six host calls, four write-ahead commit paths, and 22 host suites that assert on exact refusal messages.
- **Depends on:** slice 3.

### Slice 10 — owner-act transitions

- **Moves:** `ownerActLocked` 3756–3927 — the `ownerCan` guard, the two amendment guards, and the switch `pause` 3770 / `resume` 3781 / `abort` 3806 / `amend` 3813 / `revert` 3823 / `rebase` 3825 / `bless` 3864 / `archive` 3888 / `verify` 3901 / `approve` and `reject` 3905–3926.
- **Stays in `app.ts`:** `ownerAct` 3606–3650 (decision reservation), `ownedSlugs` 3594–3604 and the target resolution 3736–3755 (both T194), and the five host-bound acts that precede the switch: `start-next` 3656–3659, `decompose` 3664–3684, `migrate` 3689, `start` 3693–3698, `attach` 3702–3735.
- **Target:** new `src/engine/owner-actions.ts` (Pattern B in function form): `applyOwnerAction(host, { sessionID, action, arg, state, contract })` returning `{ ok, message }`.
- **Host needs:** `OwnerActionHost = { timers: Map<string, ReturnType<typeof setTimeout>>; persist(state); notice(sessionID, message); transcript(sessionID, text); executionRoot(contract); admit(state, kind); verify(state, contract, source); amendGoal(state, confirmed); revertPolicyChange(state); startAmendmentInterview(sessionID, slug); registry: Pick<Registry, "update">; loaded: ContractCache; runs: Map<string, RunState>; store: Pick<Store, "archive" | "ledger"> }`. `startAmendmentInterview` replaces the `goalIntent` call at 3816 (it sends an OpenCode prompt).
- **Why this seam:** ADR-097-A1 §8.1 makes every owner act a form and §8.3 adds audited delegation over the same acts. With the transition table in one module, T197 and the later CLEO ask/HITL integration re-point the presentation, not the rules.
- **Guards.** Host: `baseline-rebase`, `protected-bless`, `criterion-approval`, `criterion-approval-binding`, `owner-resume`, `owner-target`, `busy-owner-resume`, `resume-busy-turn`, `resume-deferral-cases`, `archive`, `lifecycle-authority`, `manager-actions`, `manager-activation`, `decompose-act`, `start-picker`, `command-ack`, `target-bound-decisions`, `durable-goal-decisions`, `goal`, `amendment-resume-prerequisite`, `divergence-prerequisite-guidance`. Unit: `state` (`ownerCan`), `verdict-binding`, `owner-final`, `owner-intent`, `owner-target`, `goal-intent`.
- **Parity proof:** three host shards green plus those 21 host files locally.
- **Reduction:** 172 lines leave; about 42 stay — **about −130**.
- **Risk: high.** Consent-critical, and the code T193, T194 and T197 all edit.
- **Depends on:** slice 9 (`revertPolicyChange` lives in the flow module), PR #46 (it rewrites this whole region; the slice moves the post-T207 shape described in section 3) and T197.

### Result

| Slice | Lines that leave | Lines that stay or are added | Net | Risk |
|---|---|---|---|---|
| 0 delete-first | 13 deleted | 1 | −12 | low |
| 1 view and status text | 113 | 11 | −102 | low |
| 2 module-scope helpers | 215 | 2 | −213 | low |
| 3 run reads, contract, recovery | 296 | 24 | −272 | medium-low |
| 4 CLEO process glue | 84 | 7 | −77 | medium-low |
| 5 migration surface, launch approvals | 93 | 12 | −81 | medium-low |
| 6 kickoff triage and interview | 127 | 16 | −111 | medium-low |
| 7 workstreams, peer, continue-work, handoff | 374 | 34 | −340 | medium-high |
| 8 worker tools, turn application | 290 | 45 | −245 | medium-high |
| 9 amendment and divergence flow | 519 | 55 | −464 | high |
| 10 owner-act transitions | 172 | 42 | −130 | high |
| **Total** | **2,296** | **249** | **about −2,050** | |

The "stay or are added" column counts delegators, port wiring and imports by estimate, so treat the net as ±50 per slice. After slice 10, `app.ts` is roughly 3,100–3,300 lines (PR #42 adds 44 more before slice 1 starts). What remains, with its reason for staying: lifecycle (121), owner-decision presentation (135), decision-form resolution (129), launch review flow (243), event loop (187), verify round (160), verifier child (171), start and admit (347), `manageGoal` (144), the host-bound owner acts and reservation wrapper (about 190), hooks, RPC, tools, command and their registrations (about 760), and `persist`, `summarize`, `emitUpdate`, `notice`, `transcript` plus the delegators.

## 3. Sequencing around in-flight work

State at 2026-12-21 08:55 UTC, after `git fetch origin`. The tip of main is the analysed commit, `44285bf6`. main moved five times while this note was written. **Before cutting a slice, re-run the fetch and `git diff origin/main...<branch> -- src/server/app.ts` for every open PR that touches the file.**

**Merged, all in the analysed commit. Nothing waits for them.**

- **T193, PR #39** (08:00 UTC, `077062a`). It edited `deferIfHeld` (703), added `case "bless"` to the `ownerActLocked` switch (3864–3887) and to the `/goal` command switch (4241), and changed the `goal_progress` description (4834).
- **T194, PR #41** (08:07 UTC, `2be6dc6`). It added `ownedSlugs` (3594–3604) and replaced the no-bound-run branch of `ownerActLocked` (the `resolveOwnerTarget` call at 3750–3754). The brief listed it as in flight; it landed while this note was being written.
- **T203, T204, T205, PR #47** (08:50 UTC, `44285bf6`). Ten edits in `app.ts`: `load`'s "no goal named" text names the resolved store (573); `startGoalLocked`'s "already in another session" refusal no longer begins with `Goal "` (2169); seven owner-facing messages stop hard-coding `.opencode/goals/` (3384, 3677, 3708, 4125, 4197, 4968, 4972); `/goal help` prints the installed version (4294). It adds six comment lines, which is why the file is 5,316 lines, and two tests that read `app.ts` as text (rule 6).

**Open and editing `src/server/app.ts` — two branches.**

- **T198, PR #42 — draft.** Nine `app.ts` hunks, +44 lines: the `nativeForms` option (after 98 and 113), a `nativeReviewForms` field (after 143), `nativeFormApi()` and `presentLaunch` (1225–1245), two spots in `launchFromOwnerChat` (1332–1372), `presentAmendment` (1859–1875), the `form.created` branch of `onEvent` (2879–2885), and `cleoRun` (4045–4046), which becomes a try/catch that returns exit 127 when `cleo` cannot be spawned. Native review-form options now use the label as their value, which fixes a consent bug on OpenCode 2.6. It also adds the first CI job that runs `test/host` (rule 13).
- **T207, PR #46, `task/T207`, draft.** "A goal's parent acts on it with no human; its worker never judges it." In `app.ts`: `view` gains `parentSessionID` (after 806); `ownerAct` and `ownerActLocked` gain an `act` context and two new methods, `standingIn` and `actFacts`, are inserted before `ownerActLocked`; a separation-of-duties guard precedes the switch, and the switch becomes an async IIFE followed by a `parent-act` receipt; `manageGoal` and the `goal_manage` and `goal_status` tools change. Outside `app.ts` it adds the pure module `src/engine/authority.ts` (a Pattern A precedent), ledger events `parent-act` and `lineage-refused`, and fields in `src/engine/state.ts` and `src/rpc.ts`.

**Open and not touching `app.ts`:** PR #44 (T202, a design note — see below) and PR #45 (T208: `cli/ocg.ts` and a new `src/cli/export.ts`, which rebuilds `dist/cli.js` itself). PR #40 (T199, spikes) and PR #43 (release) merged without touching it either.

**Not yet written: T197.** From its acceptance criteria and ADR-097-A1 §8 it is expected to edit: the failing-verdict path at the end of `verify` (3387–3414), where an INTEGRITY failure on committed protected paths would offer the one-click bless form; the `rebase`, `bless`, `approve`, `reject` and `resume` acts and a worker/descendant refusal in `ownerActLocked`; the decision presentation (`decide`, `askDecisionForm`, `manageGoal` 4484–4601); `src/verify/pipeline.ts`, `src/contract/*`, `src/engine/state.ts` and `src/server/messages.ts`. ADR §8.3 schedules it **after** the store lands in CLEO. PR #46 already builds part of its AC2 (delegation to a lead session, never the worker).

| Slice | Merged work inside the region (T193, T194, T203–T205) | T197 (not written) | PR #42 (T198) | PR #46 (T207) | Waits for |
|---|---|---|---|---|---|
| 0 delete-first | no deleted line was edited | no | no | no | nothing; can go before or with #42 |
| 1 view and status text | PR #47 edited 4125, a `listText` call site this slice does not touch | no | no | **yes**: one line added to the `view` body (after 806) | #42; #46 only if it merges first, otherwise #46 rebases that one line into `src/server/view.ts` |
| 2 module helpers | no | no | no; it runs against the `run-state-write-guard.test.ts` #42 rewrites | no | #42 |
| 3 run reads, contract, recovery | PR #47's `load` edit (573) is inside the moved body and moves with it | no | no | no | #42 |
| 4 CLEO process glue | no | no | **yes**: `cleoRun` 4043–4047 becomes a try/catch | no | #42 |
| 5 migration surface, launch approvals | no | no | no | no | #42 |
| 6 kickoff triage and interview | no | no | no | no | #42 |
| 7 workstreams, peer, continue-work, handoff | no | no | no | no | #42 |
| 8 worker tools, turn application | the `goal_progress` description T193 edited (4834) stays in `app.ts`; the body is unchanged | **possible**: T197 AC3 may change the `goal_flag` body or what follows `needs_review`; check when T197 is written | no | no: it edits `goal_status`, which stays | #42; re-check against T197 |
| 9 amendment and divergence flow | no | **possible**: ADR §8.3 says delegation can never cover `amend`; if T197 adds an actor check inside `resolveAmendmentChat` or `resolveAmendment` it overlaps | **no**: `presentAmendment` (the only #42 hunk in this region) stays in `app.ts` and is reached through the port | no: its `manageGoal` changes stay in `app.ts` | #42. Recommended order: this slice before T197, since T197 is scheduled after the store lands; whichever lands second rebases |
| 10 owner-act transitions | **yes**: it moves T193's `case "bless"` and T194's target resolution | **yes**: the acts T197 turns into forms and opens to delegation are this slice's switch | no | **yes**: it rewrites the whole region | #42, **#46**, T197 |

Three consequences:

- Every slice waits for PR #42 for its CI job; slice 4 also overlaps its code. Slice 10 waits for PR #46 as well, and moves the post-T207 shape: after #46 the switch is an async IIFE with `parentAct(…)` receipts, and `ownerActLocked` takes an `act` context. The port then receives `standing` and the `actFacts` result as values, so the module still makes no `ctx.session` call.
- If the lead decides T197 is deferred for long, slice 10 can be cut against the T193 + T194 + T207 shape; T197 would then edit `src/engine/owner-actions.ts` instead of `app.ts`. That is a lead decision (section 8), not this plan's default.
- Pending **T195** and **T196** (decision re-surfacing and owner commentary) sit in the decision presentation (900–1034, 1449–1577), which no slice moves. **T200** (verifier and form capabilities for every harness) will edit `src/engine/harness.ts`, which is in both bundles, and the verifier child; slice 2 moves the verifier reducers it needs into `src/verify/`, so slice 2 should land first.

### Relation to T202 (PR #44)

T202 (`docs/research/multi-harness-surface.md`, PR #44) proposes the same boundary from the other side and says so: "everything that needs the host leaves `GoalApp` and becomes a method on the `HarnessAdapter`", leaving a `GoalCore` with "no `this.ctx` call"; it notes that its boundary "needs reconciling with T201". The two compose if the slices land first:

- Each port this plan defines (`RecoveryHost`, `WorkstreamHost`, `LoopHost`, `AmendmentHost`, `OwnerActionHost`) is a set of host methods. T202's per-harness `HarnessAdapter` is the object that supplies them; the modules are `GoalCore`'s parts, and `GoalCore` can be a thin facade that constructs them in one place.
- T202 wants `runVerifier` split into a prompt builder and the reducer sequence `verdictsFromTranscript`, `parseFallbackVerdicts`, `verifierCause`. Slice 2 already moves those three into `src/verify/verifier-transcript.ts`.
- T202 proposes moving the 19 tool handlers out of `registerTools` into a tool catalogue. This plan keeps every `tool("name"` registration in `app.ts` (rule 6) and moves only the five pure worker-tool bodies (slice 8). That is compatible: slice 8's `worker-tools.ts` is the `run(args, core, caller)` half of T202's catalogue, and a T200 slice can add the catalogue and repoint `test/unit/skill-contract.test.ts`.
- T202 keeps every shipped owner path, resume-by-chat, launch-by-chat and amendment-by-chat included, as owner intent labelled and audited as a guardrail entry. That is owner decision (d) ("never take stuff out") and ADR-097 A1 revision 8; an earlier T202 draft removed those paths and the lead rejected it. Slices 9 and 10 move those paths verbatim and nothing deletes them afterwards. Any attestation or signature Phase C adds lands inside the new modules as an addition, not another split.

## 4. Delete first

Each item was verified by searching all of `src/`, `cli/`, `test/`, `scripts/`, `skills/`, `server.ts`, `rpc.ts`, `tui.tsx` and `README.md` at the analysed commit. Ship them as one small PR before slice 1 (slice 0), or fold each into the slice that moves its lines.

1. **`verifierScopes` is write-only.** Declaration with its comment 151–153; set 3447; delete 3557. Three references in the whole tree, none a read; the stalled-round cause it was kept for is computed by `verifierCause` (5095) from `readRoots`. Delete all three lines.
2. **`reviewDecision` re-checks a status it already returned for.** Line 1553 throws for a status outside `["pending", "interrupted", "expired"]`; 1537–1538 already threw for the same list on the same `request.status`, and nothing between them writes `request`. Delete 1553.
3. **`load()`'s cached branch cannot run.** `load(slug, fresh = false)` at 569 returns the cache at 570–571 only when `fresh` is false, and all nine call sites pass `true` (1191, 1264, 1299, 1334, 1395, 2170, 2248, 4620, 4637); `load` is private and has no other caller. Delete 570–571 and the `fresh` parameter, and drop the `true` at the nine sites. `this.loaded` itself stays: `contractOf` and five amendment paths use it.
4. **`command()`'s `case "":` is unreachable.** Line 4114. `directGoalCommand("", known)` returns `false` (`src/server/intent.ts` falls to its default), so bare `/goal` goes to `goalIntent` at 4104; `test/unit/goal-intent.test.ts:8-9` pins that. Delete the line; `case "status"` follows it.
5. **`timelineText`'s `case "waiting"` has no writer.** Lines 5226–5227. `goal_wait` writes `{ type: "wait", … }` (4960) and nothing in the tree writes a `"waiting"` ledger event. Delete the two lines.
6. **`manageGoal`'s fallback target is unreachable.** On 4525, `: this.stateFor(sessionID)` is dead: `selected` is assigned at 4498 and every path where it is undefined returns at 4502–4504. Change the line to `const state = this.runOf(selected.slug, selected.runId)`. This line is inside `manageGoal`, which T197 edits: do it after T197 or in whichever slice touches the method.
7. **`export type { Status }` has no importer.** Line 5316. The only importers of `src/server/app` are `src/server/index.ts`, three `test/fixtures/*/server.ts`, `test/unit/harness-adapter.test.ts` (all `GoalApp`), `test/unit/verifier-timeout.test.ts` and `test/host/verifier-budget-floor.test.ts` (`DEFAULTS`), and `test/host/verifier-verdict-grace.test.ts` (`verifierCause`, `verdictsFromTranscript`). Delete the line; `Status` is still imported from `src/engine/state` at 14 for the file's own use.
8. **`SessionFacts.launchApprovedAt` is write-only.** Type field 117; write 2943, read back only on 2944 in the same statement group; reset 5003. No decision reads it: `launchApproval` (757–762) reads the disk file only, and its doc comment at 757 ("fresh in memory, else fresh on disk") is false. Replace 2943–2944 with a local `const approvedAt = Date.now()` used as `at`, delete 5003 and the field, and reword the comment to "fresh on disk, else none".

Checked and **deliberately not listed**:

- `state.steers` (`src/engine/state.ts:111`, written at 3053) is never read, but it is persisted in `run.json` and appears in four hand-written test fixtures. Removing it changes stored bytes; that is not a no-behavior-change deletion.
- `continuation-unsupported` (2759) and the `tools-unsupported` guard (4752–4755) cannot run with the shipped adapter, because `start()` refuses any other. They are the `HarnessAdapter` seam's declared branches for the harnesses ADR-097-A1 adds, not dead code.
- `resumeAccepted`'s return value (2335–2353) is discarded by its one caller; removing it changes a signature for no gain and is left alone.
- The legacy launch flow (`.launch-approvals.json`, `bindLegacyLaunchForm`, the `goal_start` legacy branch) is alive: `test/host/launch-approval.test.ts`, `test/host/owner-state-store.test.ts`, `test/host/natural-goal-flow.test.ts` and a compatibility paragraph in `skills/write-goal/SKILL.md` keep it.

## 5. Rules every slice follows

**Move, do not rewrite.**

1. Same logic, same error handling, same messages, same ledger event names and fields, same order of side effects. Comments travel with their code, T-tags included.
2. If a slice finds a bug, it does not fix it. It records the bug in the PR body and keeps the behavior.
3. No behavior unification across modules. Known drifts that stay as they are: verdict folding in `verify` (3303–3324) versus `src/engine/tick.ts:230-236`; three "which run copy wins" rules (`fresh` / `mirrorDisk` / `stateFor`, `preferredRun` in `src/engine/inventory.ts:17-27`, `liveRun` in `tick.ts:84-107`); loop limits in `DEFAULTS` versus `TICK_LIMITS` (`tick.ts:31`); `globMatch` versus `globToRegExp` / `matchesAny` in `src/util/git.ts:150-165`; `required()` (3416–3418) versus `src/verify/pipeline.ts:253`; `cleoRollupFor` versus `statusRollupInput` in `src/cli/status.ts:148-163`; `continueWork` honouring `OCGOAL_CLEO_BIN` while `cleoRun` does not. Also left alone: `defaultRunner` drops stderr, and `scopedCleoReport` discards its `runShell` result. They are follow-ups.
4. No new dependencies.

**Keep the host surface stable.**

5. `GoalApp`'s constructor, `readonly adapter`, `start()`, `stop()`, `startGoal()`, `ownerAct()`, `command()`, `list()`, `view()`, and the exports `LAUNCH_LABEL`, `Options`, `DEFAULTS` keep their names and shapes. Since T210 the constructor is `(adapter, host)`: `GoalApp` holds no plugin context, `opencodeHost(ctx)` in `src/server/host.ts` builds the host surface, and `src/server/index.ts` is the only place that touches the context. They are pinned by `src/server/index.ts`, four test fixtures, `test/unit/harness-adapter.test.ts` (which constructs the engine with `test/unit/fake-host.ts`: no flow may touch the host at construction) and `test/unit/host-seam.test.ts` (no `this.ctx` in `app.ts`), and `test/unit/verifier-timeout.test.ts`.
6. Tests that read `app.ts` as text constrain where code may live. Today two: `test/unit/skill-contract.test.ts:39-51` (every `tool("name"` stays in `app.ts`) and `test/unit/verifier-timeout.test.ts:34-40` (the literal `const perRoundMs = Math.max(Math.max(1, this.options.verifierMinRoundMs), this.options.verifierTimeoutMs)` stays in `app.ts`). PR #47 added two more: `test/unit/app-store-paths.test.ts` (no code line of `app.ts` may contain `.opencode/goals/` — a slice must not carry such a literal into a new module where that test cannot see it) and `test/unit/start-messages.test.ts` (the bodies of `startGoalLocked` and `startClean` are read from `app.ts`; no slice here moves them). A slice that would move a pinned line stops and reports.
7. When an exported helper moves, the slice repoints its test imports in the same PR and leaves no re-export shim in `app.ts`.
8. Shared state stays one object: `runs`, `loaded`, `notes`, `facts`, `timers`, the `serial` queue and the module-scope `askedDecisionIds` are passed by reference, never copied or wrapped.
9. A guard clause that precedes a side effect stays in the delegating method (slice 1's `view` is the example).
10. New code goes in **new** module files outside the CLI and TUI bundle closures (Appendix B), so no slice rebuilds `dist/`. If a slice must edit a module in a closure, it runs `bun run build:cli` or `bun run build:tui` and commits the `dist/` file in the same PR; `bun run typecheck` fails on a stale one.
11. Modules under `src/engine/`, `src/verify/` and `src/contract/` stay Bun-free and OpenCode-free: no `Bun.`, no runtime `@opencode/*` import, no `this.ctx`. Bun-only code lives in `src/server/`. Host effects go through a typed port or callbacks.
12. Remove the imports a move orphans. Neither tool flags them here: `tsconfig.json` sets no `noUnusedLocals`, and a Biome 2.6.4 probe with an unused import reported nothing.

**Parity proof, per slice.**

13. **CI:** the job PR #42 adds — `Host suite (OpenCode 2.6.6, shard N/3)`, three shards of `test/host/*.test.ts` on OpenCode 2.6.6 — green on the slice's PR, together with the existing `Typecheck, unit tests, Node bin` job. That is the proof for the whole host suite on every slice.
14. **Locally:** the slice's named host files, through the machine-wide governor, from inside its own worktree:
    `CLEO_SESSION_ID=ses_20261221030134_4b61dc cleo run --wait --class test -- bun test test/host/<files> --timeout 120000`
    and `CLEO_SESSION_ID=ses_20261221030134_4b61dc cleo run --wait --class test -- bun run typecheck`, plus `bun run lint` (fast; it must report no error on the slice's files). Record the local `opencode --version` in the PR: CI pins 2.6.6, while `test/host/harness.ts` defaults to `~/.opencode/bin/opencode`.
15. **No golden file covers `app.ts`.** The only snapshots are TUI formatting snapshots (`test/unit/__snapshots__/activity-tracer`, `tui-card`, `tui-dashboard`), which consume a `GoalView`. A diff in them is a behavior change.
16. A slice may add unit tests for its new module that pin what the moved code does today. They are written from the moved code and never replace the host suites.
17. The PR body states: lines of `app.ts` before and after, the host files run locally, the CI run link, the local OpenCode version, and any bug found and left alone.

**Process.**

18. One slice PR at a time, rebased on main after the previous one merges. The task is filed with the ranges printed here; the implementer re-locates by member name.
19. Each slice's task is proven per `docs/cleo-evidence.md` (`pr:`, `files:`, `ci:`), with receipts recorded after the last commit they describe.

## 6. Proposed tasks

Filed under T192 like the sibling tasks. Titles and criteria are ready to paste; sizes follow the repo's small / medium / large convention.

**T-A — Delete the dead code in `app.ts` (slice 0)** — small. Files: `src/server/app.ts`.
1. Section 4 items 1–5, 7 and 8 are deleted exactly as listed; no other line changes. Item 6 waits for T197 and lands with whichever task next edits `manageGoal`.
2. `test/unit/goal-intent.test.ts`, `test/unit/verifier-timeout.test.ts`, `test/unit/skill-contract.test.ts` and `test/unit/harness-adapter.test.ts` pass unchanged.
3. The three host shards are green on the PR; `run-state-corruption`, `restart-continuity`, `launch-approval`, `manager-actions` and `owner-target` pass locally through the governor.


**T-B — Move the view and status text out of GoalApp (slice 1)** — small. Files: `src/server/app.ts`, new `src/server/view.ts`.
1. `targetOf`, `timelineOf`, the `view` body, `statusText`, `listText` and `timelineText` live in `src/server/view.ts` with the signatures in section 2; `view()` keeps its early return; the thirteen call sites are unchanged.
2. A new `test/unit/view.test.ts` pins the `GoalView` and the two text renderers for one fixture run, written from the moved code.
3. The ten named host suites pass locally through the governor and the three host shards are green; the TUI snapshot files are byte-identical.

**T-C — Move the module-scope helpers out of `app.ts` (slice 2)** — small. Files: `src/server/app.ts`, new `src/verify/verifier-transcript.ts`, new `src/engine/write-guard.ts`, `test/host/verifier-verdict-grace.test.ts` (one import line).
1. The ten functions are byte-identical in their new modules; `runVerifier` and the `execute.before` hook keep their bodies; each stacked doc comment sits on its own function.
2. `test/host/verifier-verdict-grace.test.ts` imports from `src/verify/verifier-transcript`; `app.ts` re-exports nothing.
3. A new `test/unit/write-guard.test.ts` pins today's `shellWriteTargets` and `targetPaths` results for the commands the host suite exercises.
4. The eleven named host suites pass locally through the governor and the three host shards are green.

**T-D — Extract run reads, locked-contract resolution and restart recovery (slice 3)** — medium. Files: `src/server/app.ts`, new `src/engine/run-reads.ts`, `src/engine/locked-contract.ts`, `src/engine/run-recovery.ts`.
1. The 19 members and the `Loaded` type move with the signatures in section 2; the five `this.loaded.set` sites keep working on the same `Map`.
2. Startup ledger events (`recovered`, `recovery-shadow-avoided`, `run-state-corruption`, `run-state-repaired`, `run-state-unprovable`) are unchanged in name, fields and order.
3. New unit tests pin `stateFor` / `runOf` / `adopt` / `mirrorDisk` and `recoverRunState` for a fixture store, written from the moved code.
4. The 18 named host suites pass locally through the governor and the three host shards are green.

**T-E — Put every CLEO process spawn in one module (slice 4)** — small. Files: `src/server/app.ts`, new `src/server/cleo-host.ts`.
1. The seven members move with `root` passed in; the nine `defaultRunner` uses import it; no module under `src/engine` references `Bun.`.
2. `/goal cleo`, `/goal status` (rollup), `/goal cleo sync` and the completion bridge call the module with the same arguments and working directory as before.
3. The nine named host suites pass locally through the governor and the three host shards are green.

**T-F — Extract the store-migration surface and the launch-approval file (slice 5)** — small. Files: `src/server/app.ts`, new `src/engine/store-migration-surface.ts`, `src/engine/launch-approvals.ts`.
1. The nine members and the `LegacyLaunchApproval` type move; `migrateStore` and `bindLegacyLaunchForm` stay in `app.ts`.
2. `.launch-approvals.json` and the migration refusal and plan texts are byte-identical for the same inputs.
3. The eight named host suites and `test/unit/store-migration-plan.test.ts`, `test/unit/owner-state-paths.test.ts` pass locally through the governor and the three host shards are green.

**T-G — Extract kickoff triage and interview admission (slice 6)** — small. Files: `src/server/app.ts`, new `src/engine/kickoff-admission.ts`.
1. The four members move; `list` is passed as a callback and still called three times per interview; the unused `_sessionID` parameter is gone.
2. The `kickoff-triage` and `interview-plan` ledger events are unchanged.
3. The nine named host suites pass locally through the governor and the three host shards are green.

**T-H — Extract the workstream and continue-work flow (slice 7)** — large. Files: `src/server/app.ts`, new `src/engine/workstreams-flow.ts`.
1. The twelve members and three fields move into `WorkstreamsFlow`; `timers` is the same `Map` the loop uses; `dispatchWorkstreams` still runs outside `serial`.
2. The `workstream-dispatch*`, `workstream-return`, `peer-*`, `continue-*` and `handoff-*` ledger events are unchanged in name, fields and order.
3. The ten named host suites and the six named unit suites pass locally through the governor and the three host shards are green.

**T-I — Extract worker tool bodies and turn application (slice 8)** — large. Files: `src/server/app.ts`, new `src/engine/worker-tools.ts`, `src/engine/turn-application.ts`.
1. The five tool bodies and the five turn members move; every `tool("name"` registration stays in `app.ts`; `onEvent` keeps its dispatch.
2. The 13 ledger event types named in section 2 are unchanged in name, fields and order.
3. `test/unit/skill-contract.test.ts` passes without edits; new unit tests pin each worker-tool body and one `onTurnEnd` stop branch.
4. The 16 named host suites pass locally through the governor and the three host shards are green.

**T-J — Extract the amendment and divergence state machine (slice 9)** — large. Files: `src/server/app.ts`, new `src/engine/amendment-flow.ts`.
1. The 13 members move; `presentAmendment` stays in `app.ts`; the six `ctx.session` uses become the six port callbacks, one for one.
2. The four commit-after-acceptance blocks stay four; every refusal message is byte-identical.
3. New unit tests pin `applyByPolicy`, `resolveRecovery` and `revertPolicyChange` against a fixture store and review store.
4. The 22 named host suites pass locally through the governor and the three host shards are green.

**T-K — Extract owner-act transitions (slice 10)** — medium. Files: `src/server/app.ts`, new `src/engine/owner-actions.ts`.
1. `ownerActLocked` 3756–3927 moves as `applyOwnerAction`; the five host-bound acts, `ownerAct` and the T194 target resolution stay in `app.ts`.
2. The `paused`, `resumed`, `aborted`, `baseline-rebase`, `protected-bless`, `amended`, `archived`, `approve` / `reject` and `attached` ledger events are unchanged in name, fields and order; every return message is byte-identical.
3. The 21 named host suites pass locally through the governor and the three host shards are green.

T-D and T-E are cut after PR #42 merges; T-K after PR #46 and T197 (section 3).

## 7. What this plan does not do

- **It does not move the OpenCode-bound third**: hooks, tool / command / RPC / skill / agent registration, the event loop, the verifier child, provenance, and the presentation of owner decisions and launch reviews. ADR-097-A1 keeps those in the runtime as harness adapters.
- **It does not move four more harness-neutral regions.** They are candidates for later slices, each with the reason it is not proposed now: the verify round (3259–3418, 160 lines; T197 edits its failing-verdict path, and its verdict folding must first be reconciled with `tick.ts` by a separate decision); start admission (`startGoalLocked` 2157–2286, 130 lines; rehearsal and supersession write run state and the registry, and it is the path every host suite starts through); `manageGoal` validation (4484–4601, 118 lines; T197 edits it); the launch review flow's neutral half (about 120 of 243 lines; its presentation is OpenCode-bound and PR #42 edits `presentLaunch`).
- **It does not touch `src/engine/tick.ts`, the CLI bin, the TUI or `dist/`.** No slice edits a bundled module (Appendix B).
- **It does not fix the defects the audits and this read found.** Two matter for owners and are not dead code: `/goal decompose <slug>` is named in a refusal (3669) but `directGoalCommand` has no `decompose` case, so the typed command opens the interview instead; and `/goal amend interview` (3816) is not a direct command either.
- **It does not change `.cleo/project-context.json`.** That file names only the `Typecheck, unit tests, Node bin` job in `release.prRequiredWorkflows` and `evidence.ciChecks`. Until the three host shards are added there, a `ci:<pr>` atom attests only the first job, and the merge sweep does not require the host shards green. The lead's guard (rule 13) holds by review until then.
- **It does not adopt T202's design** (the `GoalCore` facade, the MCP tool catalogue, the attested and signed owner acts of phase C). Section 3 only shows that its boundary and this plan's ports compose; the order — slices first, then T200/T202 — is the lead's call.
- **It ran no test and no build.** Every guard list is read from test sources.

## 8. Decisions for the lead

1. **Slice 10 and the branches that rewrite owner acts.** Default: slice 10 waits for PR #46 (T207) and then for T197. Alternative: cut it against the T193 + T194 + T207 shape once #46 merges and let T197 edit `src/engine/owner-actions.ts`. Recommended: wait for #46, and treat T197 as the lead's call once its PR exists.
2. **CI evidence for the host job.** Add the three `Host suite (OpenCode 2.6.6, shard N/3)` check names to `.cleo/project-context.json` so `ci:<pr>` and the merge sweep require them. Recommended: yes, in PR #42 or right after it.
3. **Slice 0 as its own PR.** Recommended: yes — thirteen deleted lines with no behavior change are the cheapest proof that the CI job catches a bad `app.ts` change.

## Appendix A — which CI shard each named host suite is in

PR #42 shards `ls test/host/*.test.ts` with `awk -v n=3 -v s=<shard> 'NR % n == s % n'`. At the analysed commit there are 124 files. The lists below were computed locally with that awk; the `ls` order was identical under `LC_ALL=C` and `en_US.UTF-8` on this machine and should match the runner for these ASCII names, but the job's own output is the authority. The shard number is not a contract — it moves for every file after a newly added host test (T194's `owner-target` did that); the file name is.

- **Shard 1:** `amend-statements`, `amendment-continuity`, `amendment-review-recovery`, `autonomy-level`, `busy-owner-resume`, `clean-start`, `cleo-health`, `complete-decision-live-successor`, `composer-amendment`, `conversational-amend`, `decision-ask-once`, `decision-expiry-feedback`, `divergence-guidance`, `dogfood-workflow`, `durable-goal-decisions`, `fresh-handoff`, `goal-store-default`, `harness-port-identity`, `invalid-locked-contract-repair`, `lab-lifecycle-triage`, `launch-disposition`, `manager-actions`, `migrate-bin`, `natural-goal-flow`, `owner-facing-defects`, `owner-target`, `persistent-feedback`, `protected-bless`, `recovery-target-key`, `rehearsal`, `restart-continuity`, `run-state-corruption`, `session-fallback`, `stale-writer`, `start-picker`, `summary`, `tick-bin`, `verifier-diagnostics`, `verifier-git-digest`, `verifier-reliability`, `wait-drain-round-trip`, `worktree-progress`.
- **Shard 2:** `amend`, `amendment-early-reply`, `archive`, `autonomy-policy`, `claim-behind-busy-turn`, `cleo-evidence-bridge`, `cleo-linkage`, `complete-decision`, `continuation-store`, `criterion-approval-binding`, `decision-choice-recovery`, `decision-ledger`, `divergence-prerequisite-guidance`, `duplicate-launch-guidance`, `exact-run-workspace-binding`, `git-install`, `goal`, `harness`, `inventory-tool`, `lab-review-dispositions`, `lifecycle-authority`, `manager-activation`, `migrate-goal-ux`, `npm-install`, `owner-resume`, `paths`, `priority`, `read-only-calls`, `refresh-convergence`, `release-artifact`, `resume-busy-turn`, `run-state-write-guard`, `session-goal-shadowing`, `stall-activity-and-policy`, `store-layout-compat`, `supersede`, `tick-scripted-harness`, `verifier-disputed`, `verifier-model-effort`, `verifier-verdict-binding`, `waiting-completion`.
- **Shard 3:** `amendment-continuation`, `amendment-resume-prerequisite`, `ask-tool-decisions`, `baseline-rebase`, `claude-harness`, `cleo-evidence-rollup`, `command-ack`, `composer-amendment-consent`, `continue-work`, `criterion-approval`, `decision-dialogs`, `decompose-act`, `divergent-contract-recovery`, `duplicate-launch`, `failed-execution`, `goal-launch-flow`, `harness-identity`, `interview-modes`, `kickoff-triage`, `launch-approval`, `live-counters`, `manager-inventory`, `multi-goal-refresh`, `owner-chat-launch`, `owner-state-store`, `peer-announce-host`, `progress-preconditions`, `recovery-hardening`, `refresh`, `reload-atomicity`, `resume-deferral-cases`, `runtime-provenance`, `stale-decision-silence`, `stall-notice-policy`, `store-migration`, `target-bound-decisions`, `verifier-budget-floor`, `verifier-empty-response`, `verifier-quote-escaping`, `verifier-verdict-grace`, `workstreams`.

## Appendix B — bundle closures at the analysed commit

`bun run typecheck` fails when `dist/cli.js` or `dist/tui.js` is stale, and CI runs it. These are the modules each bundle pulls in by value import (walked from `cli/ocg.ts` and `src/tui/index.tsx`; `bun run check:cli` and `bun run check:tui` are the authority):

- **CLI (`dist/cli.js`):** `src/cli/cleo-runner.ts`, `src/cli/install.ts`, `src/cli/status.ts`, `src/contract/adr-guard.ts`, `src/contract/parse.ts`, `src/contract/render.ts`, `src/contract/types.ts`, `src/engine/cleo-bridge.ts`, `src/engine/cleo-rollup.ts`, `src/engine/harness.ts`, `src/engine/loop.ts`, `src/engine/state.ts`, `src/engine/store-migration.ts`, `src/engine/store-root.ts`, `src/engine/store.ts`, `src/engine/tick-record.ts`, `src/engine/tick.ts`, `src/engine/workstreams.ts`, `src/util/git.ts`, `src/util/shell.ts`, `src/verify/evidence.ts`, `src/verify/pipeline.ts`.
- **TUI (`dist/tui.js`):** `src/contract/types.ts`, `src/rpc.ts`, `src/tui/dashboard.ts`, `src/tui/format.ts`, `src/tui/index.tsx`, `src/tui/manager.ts`, `src/tui/navigation.ts`, `src/tui/pointer-select.ts`, `src/tui/tracer.ts`.

The server plugin is loaded from source (`server.ts` re-exports `./src/server/index`), so no slice needs a build. No slice edits a module in either list. The CLI build also fails if its bundle mentions `Bun.`, which is rule 11.

One more pinned path: `src/verify/artifact.ts:97` lists `src/server/app.ts` among the files a release manifest must hold. Every slice keeps that file.
