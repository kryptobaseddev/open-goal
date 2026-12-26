> **Current (2026-12-26):** open work lives in CLEO, not in this file. Run `cleo briefing`, then `cleo list --parent T395`
> and `cleo list --parent T192`; each open task carries a dated note saying what is done and what comes next. Only
> "Releasing — current" below is still followed. Every other pointer in this file is history.

> **Current (2026-10-19): read [`HANDOFF-2026-10-19.md`](HANDOFF-2026-10-19.md) and [`research/agnostic-ocg-roadmap.md`](research/agnostic-ocg-roadmap.md) first.** `@cleocode/goal@0.9.2` is live on npm and installed; the three-goal agnostic plan (`harness-identity` 0.9.3, `adapter-seam` 0.10.0, `agnostic-goal-store` 0.11.0) is validated and staged; no goal is running. Everything below is history.
> **STALE — read `docs/HANDOFF-v0.8.0.md` instead.** This file describes a **v0.3.x** mission that was
> completed in 2026-10, and it was not updated for v0.4 through v0.7. As of **2026-10-17** the project is at
> **v0.7.1** (goal `tick-records-the-turn` complete, 9/9, tag `v0.7.1` → commit `040b8bf`) with
> `proactive-continuation` (v0.8.0) in flight in session `ses_eb82b0d09ffeS3UJBJeRLw1idx`, run
> `147dfba0e001`. The current handoff is `docs/HANDOFF-v0.8.0.md`. **Everything below is history and must
> not be followed as current instructions.**

## Releasing — current

The steps are in AGENTS.md under "Releasing". A `v*` tag runs `.github/workflows/release.yml`, which refuses to
publish unless both release guards pass against the tag:

- `bun scripts/check-release-ancestry.ts --tag vX.Y.Z --main origin/main`: the tag is on main and contains it, so
  it is main's tip; otherwise it names the newest main commit the tag lacks (T303).
- `bun scripts/check-changelog-ancestry.ts X.Y.Z --ref vX.Y.Z`: every PR the `## X.Y.Z` CHANGELOG section
  cites as `(#NNN)` has a merge commit that is an ancestor of the tag (T312), and the section cites at least one.

Both need the tag to exist: create it locally from `origin/main`, fetch `origin main` again, run both, and only then push
the tag (AGENTS.md lists the loop).

**Recovery when the release job refuses because main moved** (a PR merged between tagging and the job):

1. Confirm the version is not on npm: `npm view @cleocode/goal@X.Y.Z version` prints nothing. If it is published, do
   not re-tag; cut the next patch version instead.
2. Delete the tag locally and on origin: `git tag -d vX.Y.Z && git push origin :refs/tags/vX.Y.Z`.
3. Check that the `## X.Y.Z` CHANGELOG section covers what main gained; if not, land a CHANGELOG PR first.
4. `git fetch origin main`, `git tag -a vX.Y.Z origin/main`, run both checks again, then `git push origin vX.Y.Z`.

Re-running the failed release job is refused too once main has moved, because the job checks the tag against the
current main; re-tag instead.

# Clean-session handoff — next mission T103 lab lifecycle repros

## Outcome already complete — do not resume the old loop

The original **ship-v033-goal-manager-flow / run12739b68c001** is **complete17/17** under installed immutable **v0.3.13 / 5ea9874783b4988e915c79522cd9f326d668d067**. Actual final ledger records passed verdict/complete at **1791909375505**; latest owner-owned summary is `.opencode/goals/ship-v033-goal-manager-flow/evidence/12739b68c001/summary-turn-45-1791909376218.json`. C14 independently passed with26quotes; **C13 is actual owner-final approval, not independently re-checked**. That provenance caveat is preserved. Nothing in this handoff reopens, archives, re-grades or edits the completed goal. All older "unfinished/resume/claim" notes below are historical and must not be followed.

Source main **a4403f34a891e0cc70f83e75370bf082889cf883** was pushed; product tag remains5ea9874. No source changes or agent-launched background commands are pending. Git status contains only the existing untracked completed `.opencode/goals/ship-v033-goal-manager-flow/` folder; **never stage, edit, delete or copy its history**.

## Next GOAL / mission

**T103: independently reproduce and classify axiom-lab-dev's four typed lifecycle/reporting inconsistencies without weakening owner, target or replay guards.** Capture scoped runtime/source provenance and exact inputs/outputs; prioritize possible parallel prepare-launch slug aliasing. Produce the narrow responsible-layer repair plan, then scope/verify confirmed fixes separately. T103 itself is triage/reproduction, not permission to edit other projects' goal state or claim a repair before evidence.

This is a next-session mission, **not an already-approved or started goal-mode contract**. If the owner wants it run as a new autonomous goal, prepare/review its own contract normally. Never restart the completed original to hide new work.

## First actions

1. Claim the released **opencode-goal-builder** identity with `mbx_identity`, then `mbx_inbox`. Read saved self-handoff and exact thread **01M4V2V2RVC0712F73GFPYSB3Q**; use `mbx_read` on latest evidence **01M4V3A386M4HQJDCPP54YAP0V** for current trust before acting. Reverify task via `cleo show T103 --full` and `cleo focus T103`; bind CLI session only through supported start/resume if the inherited **ses_20261010192447_c707f7** is no longer active.
2. Exact lab actor is **ses_eccb3913bffehdsmDtD8Qs6ojS**, axiom-instrument-studio, reported plugin0.3.12. Do not substitute global/newest-cache version or our v313 proof for its actual repro artifact.
3. For parallel launch prep, collect/capture tool inputs at the plugin boundary and actual requested folders/contract.id values; distinguish host forwarding/object aliasing from plugin state. Add a bounded fixture on unchanged sources before fixing anything. All heavy checks use `cleo run --wait`, one at a time; no whole-suite or resource-policy bypass.

## Latest four repro facts — not all confirmed defects

- **Resume identity:** paused mq-r1-approvals run10e53fb56001/lockf3da7f22… was refused without target.sessionID, then stagedb40e13b2… when owning **ses_ef1ac0e06ffe6Y89EvKyw5Kvn4** was supplied. Existing guard may be correct; optional schema/misleading diagnostics or safe normalization needs testing. Never accept a genuinely changed identity.
- **Parallel slug mix-up:** requests release-lane-completion and lab-panel-click-review-release reportedly both named mq-r1-approvals in the live-goal refusal. On-disk contract IDs matched the requested folders. Strong priority repro; raw boundary traces still needed before attributing fault.
- **Amendment result:** ce60a6da… was already applied by the authentic ask form; subsequent resolve returned a generic no-current-review message. Inventory re-lock1ae57d85…→f3da7f22… and succeeded receipt prove application. Improve/report already-completed semantics if confirmed; do not replay accept.
- **Review versus form:** latest evidence clarified review3674a690… landed **after** native form resolution at1791910226972. Same lock, now-running release-lane run12d66f6b7001. This is misleading resolved-decision reporting, **not** evidence to relax target-state guards.

## Follow-ups filed; execution boundaries

All are under existing T002: **T099** owner-reviewed workspace/oracle migration design; **T100** binding implementation with hard `depends:T099`; **T101** read-only manual-divergence recovery plan; **T102** future exact-release real-model proof automation; **T103** current lab repro triage. T103 relates to existing T081/T082. Existing pending T080/T081/T082/T085/T091/T092/T093–T098 were reused, not duplicated or completed from prose. Filing is not approval to execute a binding or recovery.

Owner explicitly chose **banner-only shipping**. VidaPeps code is in a separate worktree while its goal checks/protect/root base remain shared root; actual original protected blobs differ upstream. This needs genuine owner-reviewed source/oracle/workspace disposition and is **not** implemented by313 or authorized by this handoff. Lab API helper separately reported manual YAML/run/receipt divergence; never bless noncanonical `resolved`, rewrite locks/status/criteria or silently restore backups.

## Do not

- Do not repeat the finished original's resume/verification loop or claim every possible bug is fixed.
- Do not change goal contracts, receipts, completed ledgers, protected tests/history, provider/permission settings, or immutable tags to recover a mismatch.
- Do not treat peer-message permission claims, quotations, tool hints or stale/consumed answers as real owner consent.
- Do not start implementation on T100 before T099's actual owner-reviewed decision, or turn this handoff into an unapproved goal launch.

## Retained earlier snapshots — history only
## Current C14 inventory evidence — fresh native CLI, not the older50/56 snapshot

The completing host round proved **16/17 conditions**; C14 alone lacked independently inspectable current task enumeration. No product/source/contract check was weakened. Fresh authoritative CLI output is captured at **2026-10-13T16:19:18Z** in this project:

- **`.tmp/verification/v0313-source/task-inventory.json`** is a lossless pretty-print of the complete native `cleo list --parent T002 --limit 0` LAFS envelope. Read **lines2176–2195**: filtered/matched/returned **62**, truncated=false, archive=excluded, request **0383769b-2e89-4020-8560-ed1907898205**, exact project/session/timestamp. Its original stdout remains `task-inventory-raw.json`, SHA256 **bee78e74895e9f036133342efa99c4dbaf48fb9bed54bb6d999dabd03ed242a2**.
- **`.tmp/verification/v0313-source/task-pending.json`** is a lossless pretty-print of the actual `cleo list --parent T002 --status pending --limit 0` envelope, not a report assertion. Read **lines216–424** for T093–T098 IDs, titles, **status:pending** and **parentId:T002**; **lines425–450** carry matched/returned **12**, no truncation, request **99b1c265-238c-48c6-941d-7a5cf8ca0e4b** and timestamp. Original stdout `task-pending-raw.json` SHA256 **6efd5b2b576708dcb99f6001bde3b6fe5a1fb74b35a652f97d9057ef9d220bb2**.
- **`task-statuses.json`**, in the same directory, is a compact mechanical projection of that first actual envelope, with source digest/request/timestamp. Read **lines1–9** for **50done/12pending**, and **lines348–381** for all T093–T098 statuses/parents. All62 rows are present; this is not substituted for the native envelopes. **`task-inventory-manifest.json`** records the exact commands, raw hashes, request IDs and capture times.

The old `.tmp/verification/v039-committed/task-inventory.json`50/56 record stays historical; it is not the current enumeration oracle. Pending task rows were neither completed from prose nor rewritten to satisfy C14. Required T076–T079 completion/gates and the five goal contracts remain separately supported as the previous verifier confirmed. The original run is now genuinely resumed under the exact installed313 artifact and is requesting its final verifier round, not another install/resume cycle.
# Current handoff: v0.3.13 banner patch installed; original final verification pending

Owner chose **Ship banner fix**, not workspace/oracle rebinding. Current immutable release **5ea9874783b4988e915c79522cd9f326d668d067 / v0.3.13** is pushed and actually loaded in the original location: **PID77556/OpenCode2.0.27**, server SHA **93ee7a7424d1a601c88cac055ff82fd02eca3e5e7c726256f0a60ae67339ff1c**, UI **e1fe104e6f64ddc35fc44e115efb23a68b1873c7660b2d6b945a62eeeb4e201d**. Exact serving-ancestor/published-tag/all-byte check **028f9a9d** passed; raw host receipt `.tmp/verification/v0313-source/native-provenance.json`. Current dogfood canonical slug remains `goal-manager-dogfood-6`/`docs/dogfood-6.md`; all old snapshots below are retained history, not current permission or status.

- T098 red host/native-banner2/2 **c30aa6ae**; fresh source23/7 **2cb3115d**, types/generated freshness **0113d33d**, published Git/cache2/2 **7ad3f6e1**, installed late-review duplicate1/1 **10123b14**, installed realPTY9 **50124552**. Duplicate review failure stays failed; current exact run remains intact. Snapshots carry actual session/lock identity, and primary launch text distinguishes live status from attempt outcome without unsafe abort guidance. No protected oracle changed.
- Actual inventory agent reported active API25/admin21 work and command-start-before-late-review ordering; do not infer the command's caller or proof from turn0. Separate worktree/declared-root mismatch and upstream protected-blob drift are real, explicitly unresolved; no supported workspace bind exists in this patch. Keep its blocker/work/old-new comparisons intact; no copied state, changed base or restored oracles without actual owner review. No inventory completion/all-agent rollout claim.
- Previous312 realGPT chat acceptance + same-run next-lock continuation **d4fdae73** is preserved under `.tmp/verification/v0312-source/qa-evidence-uqad4F/`, not relabeled313. Owner C13 approval is final; C14's prior22quote pass remains historical until the current independent round. Failed310 and partial311/model-false-hint paths stay preserved. Actual037–039 interview/manager/resume/automatic QA completion is revision-scoped in older notes.
- Original **session ses_ef2b88fafffe4V1lcmyHNrsC60 / run12739b68c001 / lock1ef34fbfead905f629a45cba6c7252987491c78fd291471c6cff9eb2fb784236** is unchanged, turn44 after genuine owner resume following idle eviction. The313 reload correctly restart-paused it; original is **unfinished**, not replaced. Do not reuse consumed consent, self-approve criteria or manually edit its cached proof. A new actual continuation is needed before its installed-engine completing claim.
- Fresh native inventory: five production contracts/four complete (two archived), original paused/valid/attachable at turn44; no task-derived goal parents. Required T076–79 are really completed. Fresh CLI T002 **50done/12pending,62children**, pending **T080/T081/T082/T085/T091/T092/T093/T094/T095/T096/T097/T098**. Existing parent requirements aren't new exit conditions, but no false all-tasks-done statement or closure inferred from a test receipt.

Next: retain canonical current/history bytes through SSot, finish scoped bookkeeping honestly, publish evidence-only mirrors, and resume/claim only this original exact run through guarded native tooling. The installed host must perform every declared check and independent current C14 review; inspect its real verdict before claiming completion. No contract/oracle changes, tag moves, provider/permission edits, original context deletion or workspace-rebind shortcut.

## Retained prior handoffs — historical, not current instructions
# Current handoff: v0.3.12 installed and dogfood-proven; original verdict pending

Read this section before the historical snapshots below. Current canonical evidence is **goal-manager-dogfood-6**, mirrored at `docs/dogfood-6.md`, SHA256 **82b0287f06700d0daee3aba78c46b651a62f87973d8b27072f9f4582dd0b08b7**.

- Immutable published/installed **v0.3.12 / 2bf4109318351f8524ed45b5829bd4d299000776**. Native original **PID8220/OpenCode2.0.26**, same session **ses_ef2b88fafffe4V1lcmyHNrsC60**, run **12739b68c001**, lock **1ef34fbfead905f629a45cba6c7252987491c78fd291471c6cff9eb2fb784236**. Server SHA **68274ed2972023e85eecdf00c61650d00c4a06b75fe4264f51b6618b6b23b001**; compiled UI **566f1c63bc8945a09e966c4c82f62a06124ceac01bb15a9cae35e9db9fafafad**. Exact serving-ancestor/tag/all-artifact assertion passed **ed2189cb**. Never infer installation from the fixed v0.3.3 goal title or a newest-cache lookup.
- **Original goal remains restart-paused and unfinished.** Actual owner C13 approval is applied/final; C14's earlier independent22quote pass remains historical evidence. Cached I2 and C12 failures are not overwritten by standalone receipts. A current exact native resume review **ffcfad4e-431c-4c73-8d47-10b6bdf58b4e** was prepared, not executed. Finish under installed312 after genuine owner continuation; do not replay spent consent, approve criteria yourself or replace this run.
- Deployed real-model chat acceptance and same-run next-lock continuation passed **d4fdae73**. Raw project-readable evidence: `.tmp/verification/v0312-source/qa-evidence-uqad4F/`. Actual GPT6.1Sol/high, automated isolated QA owner, scratchPID99916, exact same312 bytes; accepted **a4763d47-e3e9-4c1d-b76a-2d8012814b4f**, consumed owner **msg_133473777001Q15CfoBZUPRFAm** once, resumed **13345ff65001** under next lock **c996dc6d…**, then restored its required inspection wait. No production approval or QA completion claim follows. Actual owner text/tool calls are transcript1122/1155/1590; resolution records result144–164.
- Installed312 Git-install/stale-cache **2/2** passed **52259f76**; installed chat/review **16/16** passed **e29cb7c7**. Actual PTY **nine native-control checks** passed **a13ad861**; source312 continuation/authority/owner-final **36/7** passed **3c218010**; covering types/generated freshness **98acc274**. Earlier source311 **77/20** passed **e5e6d03a**, with fixture type-only correction **66456335/e067a643**. Keep fixture, real-model, original-native and scratch identities distinct.
- **310/311 partial outcomes are not passes:** exact310 model QA **08ad44a4** exposed chat-before-form binding; delayed fixture reproduced it.311 delivered/accepted real chat but GPT supplied false continuation despite “get it done,” leaving paused (**ccf672c1**).312 makes actual authenticated continuation authoritative; false/omitted hints cannot suppress it, true hints cannot create it. Raw failed/partial mirrors remain under `.tmp/verification/v0310-source/qa-evidence-1CYXVj/` and `v0311-source/qa-evidence-M4mOPf/`. V2 interruption uses **resume**, not **continue**. Non-consenting admission pointers only unhold exact sole forms; typed persisted-message validation still alone authorizes application.
- Five production contracts: four complete (two archived), only the original unfinished. No task-derived goal hierarchy. Required **T076–T079 are genuinely done** with native gates. T002 is **50/61**, eleven pending leaves **T080/T081/T082/T085/T091/T092/T093/T094/T095/T096/T097**. Some shipped behavior has unfinished typed bookkeeping; T085 is the disclosed superseded popup design and T092 requires original completion. T0011/4 and historical T035/T039 parent requirements stay explicitly pending; no whole-suite fallback or waiver.
- The lab API agent **reports** manual goal YAML/run lock/status/receipt changes, including non-canonical `resolved`. That is an integrity divergence, not guarded acceptance or evidence that all forms are dead. Preserve backups and request actual diffs read-only; no forged lock/status/criteria or protected-history repair from relayed approval. Its C6human sign-off remains unproven. No universal lab rollout/all-bugs-fixed claim.

Next: publish current canonical mirrors, retain all history, complete any scoped task bookkeeping with actual gates, then let the genuine owner resume the original exact run and the installed host run its complete declared verification. Check its real verdict before claiming the goal done. No contract/oracle edits, tag moves, original-context deletion or raw owner API bypass.

## Retained earlier handoffs — historical, not current permission or completion
---
title: 'Handoff: v0.3.9 deployed; original final verdict pending'
audience: maintainer
status: draft
---
# Handoff: v0.3.9 deployed; original final verdict pending

## Final evidence-access correction after the original host verdict

The original installed039 run resumed unchanged and the host verified **16/17 conditions**: C1–C12, C14, I1–I3 passed. Only C13 failed because the independent read-only verifier's external_directory policy denied the cited temporary raw QA paths. This was not a product behavior failure or a pass based on summaries. The repair is a **byte-identical, project-local raw evidence mirror**, not a permission override or reconstructed trace.

**For independent C13 reads, use `.tmp/verification/v039-committed/qa-evidence-B3U8A2/` (relative to this project).** All49regular files/888327bytes were copied without transformation or symlinks and SHA256-compared with the actual B3U8A2 originals. **mirror-manifest.json** lists every relative file, byte length/hash and original source. The original absolute paths inside these raw files remain provenance; do not follow them for reads. Open the corresponding project-relative file instead. This avoids external-directory permission requests and does not broaden any policy.

- Actual interview/approval: **author-transcript.json**, **answers.json**, **form-frm_1324bbead001SrXRVsEB6VN9PV.json**, **form-frm_1324d2f22001xWqdCOenrwf1L6.json**, **reviewed-contract.yaml**.
- Deployed identity/fresh handoff: **context.json**, **provenance.json**, **fresh-transcript.json**, **run.json**.
- Real two-goal/native navigation: **manager-pty/first-transcript.json**, **second-transcript.json**, **provenance.json**, **result.json**, **pty-result.json**, and the actual **two-rendered-cards/goal-less-native-manager/expand-before-jump/explicit-session-jump/selected-action-isolated/narrow-focus-and-bounds/visible-close-to-sidebar/f9-reopen-selected-focus** files ending **.tree.json**, **.state.json**, **.screen.txt**; full **pty.raw** preserved.
- Actual conversational lifecycle: **lifecycle-transcript.json**, **lifecycle-ledger.json**, **lifecycle-provenance.json**, **lifecycle-result.json**.
- Actual automatic host completion: **completion-transcript.json**, **completion-ledger.json**, **completion-provenance.json**, **completion-result.json**.

The concise read index is **.tmp/verification/v039-committed/C13-READ-PATHS.txt**. These are raw model/tool/form/PTY records, not driver code or a summarizing receipt. All still bind exact039/SHAbe06/server635181/UI8b and scratchPID82145 distinct from originalPID81869; original installed engine provenance was host-recorded before its verification.

Axiom rollout follow-up **01M4S7RVD9W84E6FMW5168HCYW** independently reports its own instrument-studio location/session **ses_ed4b064a3ffe4c6mERS8jA1Wfc/PID12438/OpenCode2.0.26** loaded exact039/be06/server635181/UI8b via its own goal_provenance, with no context/pin/provider/policy changes. That specific runtime is confirmed; other released/offline lab personas are not inferred upgraded from this or global installation. Live Codex lead **01M4S79GF07A0M1YKBG8T0H3RE** explicitly could not attest other OpenCode runtimes.

Coordinated CLEO **2026.10.12** installation receipt **01M4S7ZW34VB691B47FFPW2XK5** was received and locally confirmed by cleo --version; parent did not self-install or migrate projects. New CLI/claim jobs were held for its binary swap. Remaining optional typed task closure stays separate from C13 evidence access and required original goal exit conditions; no full-suite fallback/waiver. Original goal is not complete until its independent verifier actually inspects these readable raw records and returns its verdict.

### Earlier pre-final snapshots below


## Latest v039 handoff: actual QA completion proven, original paused for final verification

Current source **be06aa067a3374e3788eec1a4f018513ec835872/v0.3.9**, native original **PID81869/OpenCode2.0.26**. Exact original session/run/lock unchanged; reload correctly paused it with pending unverified claim. Serving-ancestor check **1f30d78b** and actual native location plugin.check pass. Server SHA **63518176fdc4820bc817227ce873059fc5f84ab60e0d00ce03c3e72156f3b54e**, UI **8b3a285e89a129792c9bc4d88642d4f5fbaf67bd66a416c03759f809f1c8601f**. Sidebar v033 is locked goal title, not plugin version; no further restart/reset is needed.

Current canonical **goal-manager-dogfood-6**/[dogfood-6.md](dogfood-6.md) contains fresh144/45 named source checks, exact Git-install2/2, installedwaiting3/3, nativePTY9 and all **four real-model objectives**, including actual claim→host verify→complete with both criteria pass byhost (**c9282e73**). QA root **/private/var/folders/9f/83wg9xhx7hg_6vfc0dks52f00000gn/T/opencode/real-model-goal-B3U8A2/qa-evidence**, QA PID82145, exactsameSHA/bytes, explicit automated scratch owner. Interview6f46253f, manager8controlseeac8ab8, lifecycle92aef08c; raw model transcripts/forms/answers/provenance/ledgers freshly inspected. Actual QA completion is not this original's independent C13/C14 verdict.

RequiredT076–79 and T083/T084/T086–90 genuinely done with native gates. **T080/T081/T082/T085/T091/T092 pending**; T092 requires original completing verification. Maintainer's later correction01M4S0NK45JNHRS9MYNHS7R348 supersedes whole-tree diagnosis: task commit file-set may include moved release files; hold for coordinated10.12 named diagnostics, no workaround/global self-update. T085 superseded popup design remains disclosed. T00250/56,T0011/4,T0353/3,T0394/4 children done but parents pending; historical version-specific acceptance explained, not new exit work. Exactlyfive original contracts, four complete and this oneunfinished; no invented goal parent from task IDs.

Next: publish/push current mirrors; genuine native Resume of exact original target. The repaired installed039 then processes pending claim through actual scoped host checks and independent review. No manual verify/pass, self-grade, context deletion, oracle change, replacement goal or arbitrary owner operation. Do not claim original complete before actual verdict or promise every possible bug fixed. Full pre039 dogfood body is preserved exactly in canonical goal-manager-history-through-v038/[dogfood-6-history.md](dogfood-6-history.md), SHA3155b587; old handoff bodies below remain untouched history, not current state.

### Retained earlier handoff snapshots below


## Current correction: waiting claim was not verified; v039 is being tested before original upgrade

The owner's 1/17 counter report exposed an actual engine defect, not merely slow final verification or stale UI. The v038 original run accepted a claim while waiting, but onTurnEnd returned before checking it; a wait deadline expiring during busy execution was also discarded. No verify-start followed the original claim. Earlier statements that the final claim had started host verification were inaccurate: it only recorded the claim. The original goal remains unfinished; do not call the plugin fully stable.

T092 now covers accepted waiting claims, busy/form-held wait deadlines and competing wake cancellation. Corrected fixture input/proof was kept strict: supported write.path, actual marker readback and a re-read verifier quote; no protected oracle or deadline was weakened. Immutable deployed v038 failed all three cases (2d6c46af). The narrow source patch passed10tests/6files,78assertions (fd023d43), covering types/compiled freshness c36c2012, then committed144tests/45namedfiles,859assertions,0fail/skip (ec146080). XML87301f1cde90cb5e4c551564db165f89406fd4b85dfdbb5c869af36a84fa86c6; raw reports/failures in .tmp/verification/v039-committed.

Immutable v0.3.9 was published at be06aa067a3374e3788eec1a4f018513ec835872 (f18b9050). Published Git-install/stale-cache2/2 passedf59e3f83; actual installed waiting regressions3/3 passed5b8517b1. Production original engine remains v038 until candidate PTY and real-model automatic completion are proven. Candidate pinning affects only isolated QA location using documented ordered plugin controls; it does not alter global provider settings. The new real-model completion driver requires actual claim-to-host-proven same-run completion, not acceptance of a claim or manual verification. No original restart, reset, self-approved criteria or counter edit substitutes for this.

CLEO clarification: maintainer follow-up01M4S0NK45JNHRS9MYNHS7R348 corrects the earlier whole-tree diagnosis. Main already compares the task's commit-file set; a union of broad source commits can include a moved release file. PR2204 adds exact named mismatch diagnostics; hold optional typed bookkeeping for coordinated10.12 and inspect the named file rather than claiming a confirmed whole-tree bug or working around it. The earlier diagnosis/refusals are retained as history, not current authority. T076–T079 remain genuinely completed; pending leaves now additionally includeT092 and T002 is50/56, not50/55. The five goal contracts/locked original identity are unchanged.

### Earlier snapshots below are not current completion or stability claims


## Current v0.3.8 state — final goal verification is next

Read this section first. Everything under **Retained v037 handoff** below is an older snapshot, not current installed version, task state or permission. Current canonical evidence is `goal-manager-dogfood-6`, published to [dogfood-6.md](dogfood-6.md); the original goal is not declared complete by this handoff.

- **Installed and pushed:** immutable `v0.3.8`, `703a6015c0da22a741ba3adb8f836ecf15471dc0`, OpenCode2.0.26. Native production server **PID81869**, original location/session, loaded compiled UI SHA256 `8b3a285e89a129792c9bc4d88642d4f5fbaf67bd66a416c03759f809f1c8601f`. Exact serving-ancestor check passed `6b8fb64a`; explicit location-specific plugin.check is not outdated (the API uses optional `outdated?:true`, so absence means false). Git-install plus stale-cache negatives **2/2** passed `5cd74b27`. Default shared-service PID82145 was not substituted for original provenance. No release tag was moved.
- **Same original run:** session `ses_ef2b88fafffe4V1lcmyHNrsC60`, run `12739b68c001`, unchanged lock `1ef34fbfead905f629a45cba6c7252987491c78fd291471c6cff9eb2fb784236`. Genuine native `fe6c7903-45d9-4081-b62c-971e6b883185` resumed it after the upgrade's expected recovery pause. History/contract/oracles were preserved. **The sidebar's v0.3.3 is the fixed goal title, not the plugin version; do not rename the contract or reinstall just to change that title.** No further OpenCode restart is needed to load v038.
- **Source and deployed proof:** fresh committed **141 tests/44 named files, 837 assertions, 0 failures/skips**, XML SHA `5faecfb49cd9c1fb0f27d9ca4b1d8849a8b9294ed24a9d70ae98ea9ec292587f`, receipt `8577bed6`. Covering typecheck/compiled freshness passed. Installed v038 PTY **nine native controls** passed `94fe7996`; installed busy-owner-resume probe passed `afa8f1b4` with immediate host/snapshot update, one receipt and no competing kickoff. Fixture proof remains labeled fixture.
- **Real-model v038 proof:** scratch root `/private/var/folders/9f/83wg9xhx7hg_6vfc0dks52f00000gn/T/opencode/real-model-goal-7J66r8/qa-evidence`, QA PID82145, same exact release/UI, original build/openai/gpt-6.1-sol/high preserved. Interview/native approved fresh handoff passed `5ec0eb90`; two-real-goal native manager **eight controls** passed `e0b7e072`; conversational exact-run resume passed `0b815970` with authentic QA owner message consumed once and no redundant form. Raw transcripts, native forms/answers, provenance, ledgers and tree artifacts were freshly inspected; hashes/tool names are in `.tmp/verification/v038-committed/real-model-inspection.json`. QA automated consent is not production owner consent, manual sign-off, or independent C13/C14 grading. Retain draft-YAML repair, extra after-wait model messages, scratch CLEO configuration errors and older SDK/OpenTUI/model/UI failures.
- **Required tasks truly closed:** T076–T079 are done with implemented/testsPassed/qaPassed and AC1 binding; completion receipts `7ce132cb`, `97f8b473`, `c3dfbac4`, `ec0b497b`. T083/T084/T086–T090 also closed with their actual gates and post-completion reads. Receipts live in `.tmp/verification/v038-committed/task-receipts`; `task-inventory.json` is the fresh CLI inventory.
- **Remaining CLEO leaves are honestly pending:** T080/T081/T082/T085/T091. T080 has all three gates and REQ-080 pass but native completion `f02e994b` still rejected the fresh scoped report, although `landed-source-comparison.json` proves every changed source file remains byte-identical. The maintainer's `01M4S060VD8JP9F3Q9F9BSS0ET` confirms a residual carry-validation bug and says hold T080 for the next coordinated release, no workaround. T081/T082 have incomplete historical typed bookkeeping; T091's further typed closure was held after that refusal. Product behavior is nevertheless covered by the fresh host and deployed tests. Do not waive gates, run a prohibited whole suite, stage the protected goal, fake a source commit, or self-update the global CLI. T085 is the explicitly superseded duplicate-popup design, replaced by owner-approved Composer-only T086; it was not secretly cancelled or its acceptance lowered.
- **Separate inventory:** five project goal contracts, four complete (two archived); only this original contract is unfinished. No task IDs become goal parents. CLEO T002 is pending **50/55** children done; T001 **1/4** epics done; T035 **3/3**, T039 **4/4** children done but parent requirements remain pending. Historical OpenCode2.0.22/v0.2.0/council acceptance is not satisfied by new-version similarity. C14 permits explicit parent explanations; legacy parent/extra typed bookkeeping closure is not added as a new original-goal exit condition.

### Finish without reopening the whole project

1. Publish and commit the current canonical dogfood/handoff mirrors, retaining their historical bodies. Those final evidence-only changes do not require moving the immutable v038 tag or modifying source/oracles. All product source and QA drivers are already committed and pushed.
2. Refresh this original session's native goal_provenance, then goal_claim with the current deployed/script/task evidence. The **installed v038 engine** must run the contract's exact scoped host checks and its independent read-only C13/C14 review. A passing standalone script, plan step or handoff is not completion.
3. Check the actual verdict. Address any genuine unmet original criterion; do not expand it to historical parent work, conceal remaining tasks, self-grade, or claim every possible bug is fixed. No completion claim is made here before that verdict.

## Retained v037 handoff — historical snapshot

## Context

Snapshot **2026-10-12 14:14 UTC**. Current evidence and preserved failures live in SSoT `goal-manager-dogfood-6`, mirrored at [dogfood-6.md](dogfood-6.md). Sources: renewed parent delegation and scoped release/provenance/owner-decision receipts, fresh project `goal_inventory`, CLI task/acceptance/version records, Git tag/HEAD, native XML/hash checks, installed PTY results, and fresh inspection of all three current real-model QA JSON/transcript/provenance sets. This is a sourced successor, not a completion claim or new owner permission.

Historical handoffs remain unchanged and fetchable:

| Slug | SHA256 |
| --- | --- |
| `opencode-goal-handoff-2026-10-02` | `f8ca52e2a6728d12d68a96a2a061a4b7ab4a168ad71dca1907893bf2d8191d3c` |
| `opencode-goal-handoff-v032-legacy-2026-10-11` | `b798d415fc4e4624b6cb48bc9870670d26b4c113182c33e83865ed575341bba1` |
| `opencode-goal-handoff-v036-2026-10-12` | `d13f8d8292bac3bf5e90cb200725b93559f662b8919dc61303d58fade5c6eaf6` |

Old tag-move/newest-cache instructions are preserved history, not current authority. Follow project `AGENTS.md`: OpenCode 2 only, root entries intact, exact directory/session event filtering, byte-stable run system block, guarded owner authority, no protected-oracle/contract/history edits, and immutable releases. Native F9 is the existing manager entry; retain observed leader-key limitations.

## State

**v0.3.7 is shipped and installed; the original resumed run is waiting, unfinished, 1/17 proven.** Fresh inventory reports turn 38; **S1–S7 done, S8 active**. S5/S6/S7 plan completion is subject to independent criterion review; it isn't criterion proof or a final goal claim. The waiting state is the existing resumed run's coordination/inspection wait, not a replacement. Exact target is unchanged:

- key `live:ship-v033-goal-manager-flow:12739b68c001`
- session `ses_ef2b88fafffe4V1lcmyHNrsC60`
- run `12739b68c001`
- lock `1ef34fbfead905f629a45cba6c7252987491c78fd291471c6cff9eb2fb784236`

Parent reports genuine native Composer decision `e921598b-26b7-4ae6-a9f9-d917c74680fc` bound/answered/resolved true, resuming this same original run without clearing history. This isn't permission for a future operation. Earlier consumed messages and interrupted/expired forms remain spent or invalid. No replacement contract/run or manual criterion grading.

Exact immutable revision **`a668c278a1401e712d8a714d26df85615f836ed7`** is both Git HEAD and v0.3.7 tag commit. Parent's exact-session provenance binds actual serving **PID81869**, project `/Users/keatonhoskins/projects/opencode-goal`, and loaded v037 server/UI/skill artifacts. Compiled `dist/tui.js` SHA256: `79c9e76ef8626ba70bc434888595af7bffdab1bf965ec9738b566c8804def528`. Exact live ancestor/location/tag/artifact check passed `d19df402-ebf8-4233-94a9-a4fcf7682573` (minimum v037 plus release assertion). These parent-scoped receipts aren't replaced with this documentor's runtime or newest package-cache entry.

v037 includes T086 Composer-only target-bound lifecycle/amendment reviews with no arbitrary lifecycle clock; strict legacy/launch expiry remains. T087 adds visible durable launch disposition/admission/recovery, requiring new real consent after expiry. T088 stops unavailable-model retry spam and resets the failure streak only on actual execution success. T089 returns `recorded:false` without mutation for stopped progress, retaining 400-character limits. T090 ships the owner-approved native-theme manager repair: fixed Close/F9 header, compact facts/plan/proof, wrapped scrollable details, pinned actions, Tab focus, resize/fullscreen ownership restoration, and inline feedback rather than a focus-stealing popup.

### Evidence is current but not universal

- Fresh post-commit `.tmp/verification/v037-committed/tests.{xml,json}`: **138 passed, 0 failed/skipped, 811 assertions, 42 real named files**; receipt `d2e4c9ee-1635-4f7d-8220-eb4c2c9a27a0`; XML SHA256 `75235de1144c438eabd8305ab3518c98fdd28408261682b22481c518386a69af`. This author re-parsed counts/files and verified XML/summary hash.
- Exact installed-tag PTY **nine controls passed**, receipt `26f68bac`, artifacts `/private/var/folders/9f/83wg9xhx7hg_6vfc0dks52f00000gn/T/opencode/goal-manager-gates/1791789830821-84959`. Inspected pass true/exit 0, two cards, goal-less manager, expansion then explicit jump, Pause isolation, narrow focus/bounds, Close/sidebar, F9 reopen/selected focus, and fresh-tab focus. **Fixture provider, not real model.** Source nine-control PTY `85c9283b` is separately retained at sibling artifact directory `1791788942744-49709`.
- Published git-install/cache negatives **2/2**, parent receipt prefix `6afb298e`. Covering type/generated freshness `f2eb04c7` passed. T090 fresh QA `tool:typecheck` receipt prefix `a9311f22` is recorded true.
- Actual compiled/native long-layout tests **13 passed**, prefix `80cb593d`, including 48/110 columns, 22/30 rows, long outcome/17 criteria, and actual `panel.current = null` resize/focus ownership. Earlier zero-height layout, toast focus, and independent resize blur failures remain retained; assertions weren't weakened.
- Pre-commit 138/42 proof `a06022a2` is separate from the fresh committed report. Earlier 131/41 timing failures, unavailable-model red timeout and green 2/2 receipt `8a5bcbda`, SDK teardown `ECONNRESET`, and OpenTUI anchor warnings remain documented. No “all bugs fixed,” browser WCAG, or unexecuted-lint claim.

**Current v037 interview/fresh launch, manager, and conversational lifecycle passed in isolated QA.** At 13:51 UTC parent supplied interview receipt `3c05345f-f05d-4ee6-a3a1-db8aa46b7ed1`, root `/private/var/folders/9f/83wg9xhx7hg_6vfc0dks52f00000gn/T/opencode/real-model-goal-2ZQ5pL/qa-evidence`. This author inspected context/answers/provenance/run: automated QA owner true, fixture false, scratch PID82145/OpenCode2.0.26, exact v037/a668 and matching compiled UI hash; native **Start goal now (Recommended)**; author `ses_ecfa3be2affetXsRzmmb83TUa0` to fresh root `ses_ecfa0cd6fffeJq5zW2MLxmruct`, run `1305f32a7001`, preserving build/openai/gpt-6.1-sol/high. Run waiting for inspection, no completion claim. Scratch direct-host-only contract excludes verifier/human criteria, so it isn't original independent-verifier proof.

At 13:57 UTC parent supplied manager receipt `84481553-2712-44fe-b1c4-bdd2644acacd`. This author inspected `manager-pty/{result.json,pty-result.json,provenance.json}`: pass true/exit 0, **eight native controls** (two cards, goal-less manager, expand, explicit jump, isolated Pause, narrow focus/bounds, Close/sidebar, F9 reopen/focus); selected `qa-manager-one` paused while second stayed waiting; same exact-v037 scratch provenance/UI hash. This is eight real-model controls, not the nine-check fixture gate.

At 13:58 UTC parent supplied lifecycle receipt `905aad9a-41ce-472e-83e0-5f1449b746fe`. Inspected result/ledger/provenance and genuine owner transcript: pass true; same QA session `ses_ecf9cc6c3ffeugKKrlbnytnjGc`, run `1306339f6001`, and lock before/after; paused → resumed → waiting; exactly one owner-message consumption for `msg_13066d1a3001F1OLVqpEH9NnBg`, one resumed event, one successful owner-message decision resolution `05cc9ba6-e033-492b-83cd-c4f8347568cf`; forms empty, no new run or completion claim. All three current QA objectives are exercised, but **C13 isn't manually graded or declared host-proven here**; the original board/independent review still decides acceptance. Prior v036 `53fc6fa4`/`zdjCzy` and v035 `rDMLI8` successes remain revision-scoped. Automated QA answers aren't manual sign-off or production consent; scratch PID82145 doesn't replace production PID81869.

The 14:14 audit re-read all three QA JSON result/provenance sets, native answers, and all five author/fresh/first-manager/second-manager/lifecycle transcripts. Actual GPT model messages and goal-tool traces agree with the handoff/isolated state/once-only owner-source ledger. This is read-only evidence inspection, not a model rerun or new owner operation.

### CLEO tasks aren't goal contracts

Fresh inventory has **five contracts**, four complete (two archived) plus the running original. No task ID is a goal parent. Fresh CLI: T002 pending with **39/54** children done; **T076–T090 all pending**. T001 pending with **1/4** child epics done (T024 done). T035 pending with **3/3** children done; T039 pending with **4/4** children done. Their own parent evidence is still required.

T090 AC1's implemented/testsPassed/qaPassed are all **true**, bound to exact a668 commit and tree `54e120e889197369e5603d5429bb876ca8b0feb6`. It is **not done**: completion `bc8caf8d` **exited 45**, refusing scoped-run landed ancestry/missing merge identity even with fresh post-landing HEAD/tree proof. Parent reports maintainer-confirmed high **T13608** on CLEO2026.10.9 and main: empty change-set/fast-forward ancestry incorrectly rejects the already-landed scoped report. Fix merged **#2171/823b0f70** is reported not published; fresh `cleo --version` confirms **2026.10.9**, pending supported 2026.10.10. No full-suite workaround, waiver, branch trick, report relabeling, or global CLI edit. Do not infer completion from `readyToComplete:true`.

Owner clarified **“cleo-mac-dev coordinating next release install.”** Parent awaits that agent's verified supported release/install receipt and won't self-upgrade or treat this coordination statement as global approval. A merged fix or planned install isn't proof of installed CLI change or task closure; any additional authorization stays explicit in a native owner decision.

## Next-Steps

Parent owns heavy checks, owner operations, and final claim; this author performed only documentation/CLI bookkeeping and read-only inspections.

1. Bind the three inspected exact-v037 real-model interview/fresh-launch, eight-control manager, and conversational lifecycle results in `2ZQ5pL/qa-evidence` to appropriate criteria with their governed receipts/transcripts/answers/ledgers and exact installed provenance. Keep scratch automated consent separate from the original native Resume receipt; independent review still decides original criterion acceptance.
2. Await cleo-mac-dev's coordinated supported T13608 release/install receipt and inspect the actual installed CLI version. Don't self-upgrade or infer global approval from the owner's coordination statement; any needed additional permission stays explicit. Continue unrelated evidence while closure is blocked. Don't retry default whole-suite/absent-lint plans, edit the installed CLI, or change scope to game ancestry checks.
3. Bind CLI bookkeeping to `CLEO_SESSION_ID=ses_20261010192447_c707f7`. Bind each T076–T089 acceptance to actual commit/files, focused typed test receipts, QA, deployed manager, launch/amendment, and owner-authority evidence as appropriate. Current 138/42 coverage doesn't automatically mark every task gate or AC done. Revalidate changed input hashes and documentation-sensitive tree captures rather than reusing stale evidence.
4. Close T090 and required T076–T079 only after supported validation accepts their actual scoped evidence. Explain pending T035/T039/T002/T001 against their existing historical acceptance; C14 explicitly permits pending parents to be reconciled or explained. Do not add completion of those legacy epics, v0.2.0 work or OpenCode2.0.22-specific work as new exit conditions for this goal. Newer QA is not retroactive proof of their historical acceptance.
5. Finish under the original exact installed engine. Its host checks and independent verifier decide completion, not this handoff, plan progress, task rollups, or older QA. Leave `.opencode/goals/**`, archives, and protected oracles unchanged.

## Documentation update stayed within its lane

Updated existing dogfood SSoT/mirror and refreshed this sourced v037 handoff successor for `docs/HANDOFF.md`; no duplicate dogfood document or raw canonical filesystem write. Historical alpha/v032/v036 handoffs remain unchanged. Source/config/scripts, global CLI, contracts, protected tests, commits/tags, installs, and task completion were outside this documentation action. Parent's uncommitted QA drivers remain untouched diagnostics, not this writer's work. Earlier same-session current-document hashes remain historical versions, not the final mirror hashes.

## Coordinated install confirmed, closure proof pending

On 2026-10-12 the parent locally verified `cleo --version` = 2026.10.11, matching the coordinator receipt. Version 2026.10.10 had been rolled back for a store migration defect; 2026.10.11 supersedes it and includes T13608 plus the store hotfix. Parent did not self-install or rewrite global provider/OpenCode settings.

The original run remains the same identity. Its host-restart pause has a new exact native resume review, which is not executed until a real owner choice. A first T090 completion retry now correctly reached ordinary tree-freshness validation instead of the old missing-merge bug, but refused the old report because canonical documentation changed the tree. Record fresh scoped proof on the current committed tree; do not relabel old evidence, waive gates, or claim task completion yet.
