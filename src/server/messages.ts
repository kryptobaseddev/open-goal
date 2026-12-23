// T054 — actionable message content. Owner directive: "treat users like
// they need everything spelled out — actionable, option-based." Every
// engine notice carries the CAUSE plus CONCRETE CHOICES: what to run, what
// to approve, what to read. This module owns the wording of every notice
// the engine emits; app.ts renders nothing raw. The choices render inline
// (a plain toast stays actionable) and ride the rpc payload as structured
// choices the T050 dialogs wire to rpc.act.
export type Choice = {
  /** short imperative label for a dialog button, e.g. "Resume goal" */
  label: string
  /** the owner command or worker action to run, e.g. "/goal resume" */
  run: string
  /** rpc.act action for dialog wiring (optional; commands run as commands) */
  act?: string
  arg?: string
}

export type EngineMessage = {
  id: string
  text: string
  choices: Choice[]
  level: "info" | "success" | "warning" | "error"
  attention?: "done" | "question" | "error"
}

const msg = (id: string, level: EngineMessage["level"], text: string, choices: Choice[], attention?: EngineMessage["attention"]): EngineMessage => ({
  id,
  level,
  text,
  choices,
  ...(attention ? { attention } : {}),
})

/** Inline rendering: cause + explicit choices, one line, toast-safe. */
export function renderMessage(m: EngineMessage): string {
  return `${m.text} — ${m.choices.map((c) => c.run).join(" · ")}`
}

const resume = { label: "Resume goal", run: "/goal resume", act: "resume" }
const abort = { label: "Abort goal", run: "/goal abort", act: "abort" }
const status = { label: "Show status", run: "/goal status" }
const verify = { label: "Verify now", run: "/goal verify", act: "verify" }
const archive = { label: "Archive goal", run: "/goal archive", act: "archive" }

export const M = {
  managerOperation: (action: string, title: string) => msg("goal.manager.operation", "warning", `${action.toUpperCase()} the selected goal "${title}"? This applies only to the reviewed run and contract. History stays intact; no operation executes until you choose.`, [
    { label: `${action[0]!.toUpperCase()}${action.slice(1)} selected goal`, run: `answer with this option to ${action} the exact reviewed goal; preserve its history`, act: action },
    { label: "Cancel operation", run: "keep the selected goal unchanged" },
    { label: "Comment instead", run: "reply with commentary; no operation is authorized" },
  ]),
  ownerOperationFailed: (reason: string) => msg("goal.owner-operation.failed", "warning", `The selected owner operation did not succeed: ${reason}. No successful resolution was recorded.`, [{ label: "Inspect current status", run: "goal_status before requesting the exact review again" }, { label: "Restore pending review", run: "goal_review for a pending unchanged target" }]),
  amendmentExpired: () => msg("goal.amend.expired", "warning", "The amendment review expired; the locked contract and evidence are unchanged.", [{ label: "Stage a fresh diff", run: "goal_propose_amendment with the current target lock" }]),
  amendmentChanged: () => msg("goal.amend.changed", "warning", "The goal/run/contract changed after amendment review; no amendment was applied.", [{ label: "Read and stage again", run: "read the selected goal and stage a new reviewed diff" }]),
  amendmentInterrupted: () => msg("goal.amend.interrupted", "error", "The amendment commit was interrupted after recorded acceptance; no further work is safe until recovery finishes.", [{ label: "Recover the accepted generation", run: "open a reloaded location to recover the host write-ahead receipt" }]),
  launchExpired: () => msg("goal.launch.expired", "warning", "The launch review expired; nothing started. A fresh review is needed before consent can be used.", [{ label: "Review again", run: "start a new native launch review" }]),
  launchChanged: () => msg("goal.launch.changed", "warning", "The contract changed after review; nothing started. The previous choice cannot approve different bytes.", [{ label: "Review the new contract", run: "read the revised contract and start a new native review" }]),
  launchOutcome: (slug: string, outcome: string, result: string) =>
    msg("goal.launch.outcome", outcome === "succeeded" ? "success" : "warning", `Launch ${slug} (${outcome}): ${result}`, [status, { label: "Inspect the exact review", run: "goal_review; no old approval is replayed" }]),
  launchActivity: (slug: string, detail: string) =>
    msg("goal.launch.activity", "info", `${slug}: ${detail}`, [status]),
  launchFailed: (reason: string) => msg("goal.launch.failed", "error", `Launch failed; the decision has an explicit recoverable result: ${reason}`, [{ label: "Inspect and review again", run: "read the failed launch result and start a new native review" }]),
  goalStarted: (title: string) =>
    msg("goal.started", "success", `Goal started: ${title}. The contract is locked and rendered into every request.`, [status, resume]),
  cleanStarted: (targetID: string, slug: string) =>
    msg("goal.clean-start", "success", `Started clean: the kickoff prompt landed in the new session "${targetID}" (goal kickoff · ${slug}). This session stays untouched — nothing was cleared.`, [
      { label: `Open the goal session`, run: `open the session "goal kickoff · ${slug}"` },
      status,
    ]),
  startPicker: (goals: Array<{ slug: string; title: string; valid: boolean }>) =>
    msg("goal.start-picker", "info", `Start which goal? ${goals.length} startable in this project:`, goals.map((g) => ({
      label: `${g.slug} — ${g.title}`,
      run: `/goal start ${g.slug}`,
      act: "start",
      arg: g.slug,
    }))),
  startPickerEmpty: (folders: number) =>
    msg("goal.start-picker.empty", "warning", `No startable goal here (${folders} goal folder${folders === 1 ? "" : "s"} exist${folders ? ", none fresh" : ""}). Write one first.`, [
      { label: "Write a goal", run: "/goal new <what you want done>" },
    ]),
  goalSummary: (headline: string, caveats: number, status2: string) =>
    msg(`goal.summary.${status2}`, status2 === "complete" ? "success" : "warning", `goal.summary — ${headline}${caveats ? ` (${caveats} caveat${caveats > 1 ? "s" : ""}: provenance and unproven scope flagged in the dialog/evidence)` : ""}. The loop has stopped; follow-ups live in this dialog and the goal folder.`, [
      { label: "Show status", run: "/goal status" },
      ...(status2 === "complete" ? [{ label: "Archive", run: "/goal archive", act: "archive" }, { label: "Start the next goal", run: "/goal new <what you want next>" }] : [{ label: "Resolve review", run: "/goal approve <C#>" }]),
    ]),
  policyApplied: (kind: string, classes: string, summary: string, slug: string) =>
    msg("goal.policy.applied", "warning", `Agent applied an in-policy ${kind} (${classes}): ${summary}. It is journalled; the owner can undo it.`, [{ label: "Undo this change", run: `/goal revert ${slug}` }, status]),
  divergenceChanged: () => msg("goal.divergence.changed", "warning", "The divergence changed since the review; nothing applied.", [{ label: "Review again", run: "goal_recover_divergence for a fresh recovery review" }]),
  divergenceAdopted: (slug: string) => msg("goal.divergence.adopted", "success", `Adopted the disk contract of ${slug} as a new journalled generation; the goal stays paused.`, [resume, status]),
  divergenceRestored: (slug: string) => msg("goal.divergence.restored", "success", `Restored the locked contract of ${slug}; the divergent bytes are kept as evidence. The goal stays paused.`, [resume, status]),
  stallReported: (turns: number) =>
    msg("goal.stall.reported", "warning", `No visible change for ${turns} turns, but the agent kept working: the run continues under the owner-set on_stall policy and this stall is recorded.`, [status, resume]),
  runStateRepaired: (slug: string, kept: string) =>
    msg("goal.runstate.repaired", "warning", `run.json for ${slug} was malformed or carried duplicate keys; it was rebuilt from the run's own ledger and evidence. The raw bytes are kept at ${kept}.`, [status, resume]),
  staleWrite: (slug: string, mine: number, disk: number) =>
    msg("goal.runstate.stale-write", "warning", `A run.json write for ${slug} was REFUSED and the disk left untouched: the disk holds generation ${disk}, newer than the generation this process last observed (${mine}) — for example an owner repair. A stale-write receipt naming both generations was journalled; the newer bytes win.`, [status, { label: "Reload this location", run: "read goal_status, then reload the location so the engine adopts the newer run state before writing again" }]),
  amended: (generation: number, summary: string) =>
    msg("goal.amended", "success", `Goal amended (generation ${generation}): ${summary}. The contract re-locked; the next turn renders the new text.`, [verify, status]),
  baselineRebased: (slug: string, from: string | undefined, to: string) =>
    msg("goal.baseline.rebased", "success", `Baseline of ${slug} rebased ${from ? `${from.slice(0, 12)} → ` : "to "}${to.slice(0, 12)}. Verification now measures from this commit: files changed before it (a merged oracle update, for example) are no longer counted, while anything changed after it still is. The contract, its lock and its protect list are unchanged.`, [status, verify]),
  // T193: the owner blessed one protected path at one commit.
  protectedBlessed: (slug: string, path: string, commit: string) =>
    msg("goal.protected.blessed", "success", `Protected path ${path} of ${slug} blessed at ${commit.slice(0, 12)}. Verification accepts it while it holds exactly that commit's bytes; any later edit is caught again. The contract and its protect list are unchanged.`, [status, verify]),
  // T197: integrity failed only on protected paths changed in committed
  // history since the baseline. One click blesses one exact path at the exact
  // commit; the provenance (commits, authors, diff size) is in the question.
  protectedCommitted: (slug: string, base: string, head: string, paths: ReadonlyArray<{ path: string; added: number; removed: number; commits: ReadonlyArray<{ sha: string; author: string; subject: string }> }>, extra: Choice[] = []) =>
    msg("goal.protected.committed", "warning", [
      `INTEGRITY on ${slug}: protected path${paths.length === 1 ? "" : "s"} changed in committed history since the run baseline ${base.slice(0, 12)}, not in the worker's uncommitted edits.`,
      ...paths.map((p) => `- ${p.path} (+${p.added} -${p.removed}, ${base.slice(0, 12)}..${head.slice(0, 12)}): ${p.commits.slice(0, 5).map((c) => `${c.sha.slice(0, 12)} ${c.author} "${c.subject.slice(0, 80)}"`).join("; ") || "no single commit names it"}`),
      `Bless accepts one path at exactly commit ${head.slice(0, 12)} (any later edit is caught again). Rebase moves the baseline to ${head.slice(0, 12)} and accepts every change before it.`,
    ].join("\n"), [
      ...paths.map((p) => ({ label: `Bless ${p.path} at ${head.slice(0, 12)}`, run: `/goal bless ${slug} ${p.path} ${head}`, act: "bless", arg: `${p.path} ${head}` })),
      { label: `Rebase baseline to ${head.slice(0, 12)}`, run: `/goal rebase ${slug} ${head}`, act: "rebase", arg: head },
      ...extra,
      { label: "Cancel operation", run: "keep the baseline and blessings unchanged; verification keeps failing on these paths" },
    ], "question"),
  // T197: every owner act that applies to the goal now, each with its context.
  ownerActs: (slug: string, title: string, context: string, choices: Choice[]) =>
    msg("goal.owner.acts", "info", `Owner acts for ${slug} ("${title}").\n${context}`, [...choices, { label: "Cancel operation", run: "keep the goal unchanged" }], "question"),
  pausedAdmissionError: (reason: string) =>
    msg("goal.paused.admission", "error", `Goal paused: the host could not send the next turn (${reason}).`, [resume, abort], "error"),
  awaitingAnswer: (question: string) =>
    msg("goal.awaiting-answer", "warning", `The goal is waiting for your answer: ${question}. The loop is idle until you reply.`, [
      { label: "Answer in the session", run: "reply in the session" },
      abort,
    ], "question"),
  pausedUserMessage: () =>
    msg("goal.paused.user-message", "info", `Goal paused because you sent a message — reply to steer the run, or resume to hand control back.`, [
      { label: "Resume goal", run: "/goal resume", act: "resume" },
      { label: "Keep steering", run: "keep replying in the session" },
      abort,
    ]),
  budgetStopped: (title: string) =>
    msg("goal.budget.stopped", "warning", `Goal stopped at its budget: ${title}. Raise the budget to continue, or wrap up.`, [
      { label: "Raise budget (amend)", run: "reply in the Composer with the budget change; the agent stages a reviewed amendment" },
      abort,
      archive,
    ], "question"),
  // D9: a turn backstop is not an exhausted budget. Say what actually happened
  // and name the one key that turns it into an owner-set limit.
  backstopStopped: (title: string, turns: number) =>
    msg("goal.backstop.stopped", "warning", `Goal stopped at the ${turns}-turn backstop: ${title}. No contract budget was set, so the run had no limit to raise. Set budget.turns in goal.yaml and amend, or abort.`, [
      { label: "Set budget.turns (amend)", run: "reply in the Composer with `budget: {turns: <n>}`; the agent stages a reviewed amendment" },
      abort,
      archive,
    ], "question"),
  blocked: (key: string, reason: string, needs?: string) =>
    msg("goal.blocked", "warning", `Goal blocked on ${key}: ${reason}${needs ? ` — it needs: ${needs}` : " — only the owner can resolve this"}.`, [
      { label: "Resolve, then resume", run: "/goal resume", act: "resume" },
      { label: "Flag the criterion (worker)", run: "goal_flag it as contradictory/impossible/unsafe" },
      abort,
    ], "question"),
  pausedInterrupted: (why: string) =>
    msg("goal.paused.interrupted", "error", `Goal paused — ${why}.`, [
      { label: "Resume goal", run: "/goal resume", act: "resume" },
      { label: "Keep steering", run: "keep replying in the session" },
      abort,
    ], "error"),
  // T111: the stall notice names the owner-set autonomy.on_stall option and the
  // owner's choices, so a stalled run points at /goal resume and at the policy
  // that would have auto-continued a genuinely working run.
  pausedStalled: (why: string, onStall: "pause" | "continue" = "pause") =>
    msg("goal.paused.stalled", "info", `Goal paused — ${why}. Your autonomy.on_stall is "${onStall}". Choices: /goal resume to continue, /goal abort to stop, or set autonomy.on_stall: continue in goal.yaml so a stalled-but-active run keeps going with a recorded report.`, [resume, abort]),
  verifying: () => msg("goal.verifying", "info", `Verifying the goal: host checks run first, then the independent verifier child. Nothing to do until goal.summary lands.`, [{ label: "Show status", run: "/goal status" }]),
  complete: (title: string, caveats: number) =>
    msg("goal.complete", "success", `Goal complete: ${title}.${caveats ? ` ${caveats} caveat${caveats > 1 ? "s" : ""} in the summary (provenance/unproven scope).` : ""} Every required criterion was verified. The loop has stopped — nothing further runs on its own; follow-ups live in the summary dialog and the goal folder.`, [
      { label: "Archive goal", run: "/goal archive", act: "archive" },
    ], "done"),
  /**
   * D5: the completion fallback. Auto-continuation already reports a started
   * successor; this notice is what an owner sees when nothing was started. It
   * never offers "Start the next goal" — that offer was stale at v0.7.1 — and it
   * names a successor that is already live so the owner is not asked to start
   * what is already running.
   */
  completeFallback: (title: string, caveats: number, successor?: string) =>
    msg("goal.complete.notice", "success", successor
      ? `Goal complete: ${title}.${caveats ? ` ${caveats} caveat${caveats > 1 ? "s" : ""} in the summary.` : ""} A successor goal "${successor}" is already live, so no next-goal question is offered.`
      : `Goal complete: ${title}.${caveats ? ` ${caveats} caveat${caveats > 1 ? "s" : ""} in the summary.` : ""} No ready CLEO item and no live successor; nothing was started. Follow-ups live in the summary dialog and /goal archive closes it out.`, [
      { label: "Inspect the goal", run: "/goal status" },
      { label: "Archive goal", run: "/goal archive", act: "archive" },
    ], "done"),
  needsSignOff: (ids: string[]) =>
    msg("goal.needs-review.signoff", "warning", `Goal needs your sign-off on ${ids.join(", ")} — a human criterion only you can prove. Approve runs verification of everything else immediately (your approval is final and never re-checked).`, [
      { label: `Approve ${ids[0] ?? "<id>"} (triggers verify)`, run: `/goal approve ${ids[0] ?? "<id>"}`, act: "approve", arg: ids[0] },
      { label: "Reject with a reason", run: `/goal reject ${ids[0] ?? "<id>"} <why>`, act: "reject", arg: ids[0] },
      status,
    ], "question"),
  needsReview: (reason: string, ids: string[] = []) =>
    msg("goal.needs-review.rejected", "warning", `Goal needs review: ${reason}. A criterion failed verification repeatedly — decide it, change the work, or change the check. Approving runs verification of everything else immediately (final, never re-checked).`, [
      ...ids.map((id) => ({ label: `Approve ${id} (final, triggers verify)`, run: `/goal approve ${id}`, act: "approve", arg: id })),
      ...(ids.length ? [] : [{ label: "Inspect the failed criteria", run: "/goal status" }]),
      { label: "Amend the check", run: "start a Composer interview for the check change; no contract changes before reviewed acceptance", act: "amend", arg: "interview" },
      abort,
    ], "question"),
  /** T179: the host passed its check and the verifier did not. The owner sees
   *  both sides and decides; nothing is folded into a silent fail. */
  disputed: (ids: string[]) =>
    msg("goal.needs-review.disputed", "warning", `Goal needs your decision on ${ids.join(", ")}: the host check passed, but the independent verifier did not prove the criterion. Both sides are named in the verdict — approve the criterion (final, never re-checked), reject it with a reason, or amend the check.`, [
      ...ids.map((id) => ({ label: `Approve ${id} (final, triggers verify)`, run: `/goal approve ${id}`, act: "approve", arg: id })),
      ...ids.map((id) => ({ label: `Reject ${id} with a reason`, run: `/goal reject ${id} <why>`, act: "reject", arg: id })),
      { label: "Inspect both sides", run: "/goal status" },
      { label: "Amend the check", run: "start a Composer interview for the check change; no contract changes before reviewed acceptance", act: "amend", arg: "interview" },
      abort,
    ], "question"),
  /** T297: a routine flag was decided inside the system. The owner is told, not asked: no form, no decision. */
  criterionDecided: (criterion: string, decider: string, decisionId: string, confidence: number) =>
    msg("goal.flag.decided", "info", `Flag on ${criterion} was decided inside the system: the statement still stands and only its check was wrong or moved, so the criterion is passed by ${decider} (decision ${decisionId}, confidence ${confidence}). The goal keeps running; nothing is needed from you.`, [
      { label: "Show status", run: "/goal status" },
      { label: "Pause the goal", run: "/goal pause", act: "pause" },
    ]),
  /** T297: the decider found the run moot for the flagged criterion and retired it. The owner is told, not asked. */
  goalRetired: (criterion: string, reason: string) =>
    msg("goal.retired", "warning", `Goal retired inside the system: the run is moot for ${criterion} (it cannot be met, and the outcome is superseded or no longer wanted) — ${reason} The loop has stopped; the ledger and evidence stay in the goal folder.`, [
      { label: "Show status", run: "/goal status" },
      { label: "Archive goal", run: "/goal archive", act: "archive" },
      { label: "Start the next goal", run: "/goal new <what you want next>" },
    ]),
  claimRejected: (firstLine: string) =>
    msg("goal.claim.rejected", "warning", `Claim rejected by the host — the verdict goes back to the agent: ${firstLine}`, [
      { label: "Agent: fix and re-claim", run: "read the HOST VERDICT lines, fix the work, then goal_claim again" },
      { label: "Owner: verify again", run: "/goal verify", act: "verify" },
    ]),
  attached: (title: string, status2: string) =>
    msg("goal.attached", "success", `Goal attached here: ${title} (${status2}). Every /goal command and palette action now acts on it from this session.`, [
      { label: "Resume goal", run: "/goal resume", act: "resume" },
      status,
    ]),
  archived: (title: string, slug: string) =>
    msg("goal.archived", "success", `Goal archived: ${title} (history intact under .opencode/goals-archive/${slug}/; the registry still answers "was this ever a goal here?").`, [
      { label: "Start the next goal", run: "/goal new <what you want next>" },
      { label: "List everything", run: "/goal list all" },
    ]),
  goalWait: (seconds: number, reason: string) =>
    msg("goal.waiting", "info", `Goal waiting ${seconds}s: ${reason}. The loop resumes itself; the tracer counts down.`, [
      { label: "Show status", run: "/goal status" },
      { label: "Owner: keep steering", run: "reply in the session (it pauses the wait)" },
    ]),
  commandDeferred: (sub: string, held: "turn" | "form") =>
    msg("goal.command.deferred", "info", `/goal ${sub} acknowledged — queued behind the active ${held}; it runs the moment it ends. Nothing is lost, nothing runs early.`, [
      { label: "Show status", run: "/goal status" },
      { label: "Act now anyway", run: "/goal pause or /goal abort run immediately" },
    ]),
  amendProposed: (summary: string) =>
    msg("goal.amend.proposed", "warning", `Amendment proposed: ${summary}. Review the diff; confirming re-locks the contract with a new generation.`, [
      { label: "Confirm re-lock", run: "/goal amend confirm", act: "amend", arg: "confirm" },
      { label: "Revise the proposal", run: "reply in the Composer with your changes; the agent stages a revised diff" },
    ], "question"),
  supersedeAck: (slug: string, predecessor: string, status: string) =>
    msg("goal.supersede.ack", "warning", `Refused to start "${slug}": predecessor "${predecessor}" is still ${status}. Superseding a live predecessor forks the audit trail.`, [
      { label: "Acknowledge and supersede", run: `/goal start ${slug} acknowledge-supersede` },
      { label: "Abort predecessor first", run: "/goal abort", act: "abort" },
    ], "question"),
  pausedAfterVerdict: (firstLine: string) =>
    msg("goal.paused.verdict", "warning", `Verification did not pass while the goal is stopped — ${firstLine} Decide with the verdict in hand.`, [
      resume,
      { label: "Amend the check", run: "start a Composer interview for the check change; no contract changes before reviewed acceptance", act: "amend", arg: "interview" },
      abort,
    ], "question"),
  continueWork: (title: string, slug: string, taskId: string) =>
    msg("goal.continue-work", "success", `Goal complete: ${title}. Started the next ready CLEO item ${taskId} as "${slug}" — no owner decision was created.`, [
      { label: "Open the new goal", run: `/goal status ${slug}` },
      { label: "See all goals", run: "/goal list" },
    ], "done"),
  continueStopped: (reason: string) =>
    msg("goal.continue.stopped", "warning", `The loop did not take more work: ${reason}. Nothing was started.`, [
      { label: "Inspect the goal", run: "/goal status" },
      { label: "Start a goal yourself", run: "/goal new <what you want done>" },
    ], "question"),
  peerAnnounced: (taskId?: string) =>
    msg("goal.peer.announced", "info", `Goal complete. Announced availability to peers over AgentMBX${taskId ? ` (last linked task ${taskId})` : ""}; one announcement is outstanding.`, [
      { label: "Inspect the goal", run: "/goal status" },
    ]),
  peerReplied: (from: string, taskId?: string) =>
    msg("goal.peer.replied", "info", `${from} replied to the availability announcement${taskId ? ` about ${taskId}` : ""}; it is recorded as candidate work, not as consent.`, [
      { label: "Inspect the goal", run: "/goal status" },
    ], "question"),
  /** T169: one declared workstream's brief went out to its named worker. */
  workstreamDispatched: (id: string, worker: string, task: string) =>
    msg("goal.workstream.dispatched", "info", `Workstream ${id} dispatched to ${worker} (${task}); its return is checked against the evidence atoms the task declares.`, [
      { label: "Inspect the goal", run: "/goal status" },
    ]),
  /** T169: the host's verdict on a worker's return — accepted only with atoms. */
  workstreamReturned: (id: string, task: string, from: string, ok: boolean, reason?: string) =>
    msg(
      "goal.workstream.returned",
      ok ? "success" : "warning",
      ok ? `Workstream ${id} accepted (${task}) from ${from}.` : `Workstream ${id} rejected: ${reason ?? "unproven return"}.`,
      [{ label: "Inspect the goal", run: "/goal status" }],
      ok ? undefined : "error",
    ),
  completeDecision: (title: string, cleoPresent: boolean, unproven: number) =>
    msg("goal.complete.decision", "success", `Goal complete: ${title}.${unproven ? ` ${unproven} discussed-but-unproven item(s) are flagged in the summary.` : ""} The loop has stopped. What next?`, [
      // D5: no "Start the next goal" here. The completion offer was stale when a
      // successor was already running (v0.7.1) and it is never needed: the owner
      // can run /goal new at any time. Archive and Decompose remain real acts.
      // T070: "Decompose with CLEO" was a dead-end guidance row — it is a
      // real act now, dispatching the decomposition prompt into the session.
      ...(cleoPresent
        ? [{ label: "Decompose with CLEO", run: "file the follow-ups as CLEO tasks in this session", act: "decompose" }]
        : []),
      archive,
      // guidance rows carry no act — the TUI renders them as visible rows
      // instead of dropping them (T067: "why was I only offered Archive?");
      // with CLEO linked, Decompose is act-able, so only the install case
      // stays guidance
      ...(cleoPresent ? [] : [{ label: "Install CLEO for tracking", run: "install CLEO — no .cleo workspace in this project yet" }]),
    ], "done"),
  /* T188: the store-migration review. The act carries the plan digest, so the
   * move can only execute the exact folders the owner reviewed. */
  storeMigration: (plan: { source: { goals: string }; target: { goals: string }; totals: { goals: number; migratable: number } }, digest: string) =>
    msg("goal.store.migration", "warning", `Move ${plan.totals.migratable} of ${plan.totals.goals} goal folder(s) from ${plan.source.goals}/ into ${plan.target.goals}/? Finished and draft goals are copied; live, unreadable and conflicting runs are skipped. The legacy copies stay in place; nothing moves until you choose.`, [
      { label: `Move into ${plan.target.goals}/`, run: "answer with this option to confirm the exact reviewed migration; nothing else moves", act: "migrate", arg: digest },
      { label: "Cancel operation", run: "keep both stores exactly as they are" },
      { label: "Comment instead", run: "reply with commentary; no migration is authorized" },
    ], "question"),
}

// T194 — owner-command target resolution. These return as the command's result
// text ({ ok, message }), so they are plain strings rather than M builders; the
// exact commands are the choices. The order itself lives in
// src/engine/owner-target.ts.

/** The command that names a candidate. Verdicts take the criterion first;
 *  bless takes the protected path and an optional commit after the slug. */
export function ownerTargetCommand(action: string, slug: string): string {
  if (action === "approve" || action === "reject") return `/goal ${action} <C#> ${slug}`
  return action === "bless" ? `/goal bless ${slug} <protected path> [commit]` : `/goal ${action} ${slug}`
}

/** No single target. Only the session's own candidates are named — or, for a
 *  session with no recorded stake, the goals waiting on the owner — never every
 *  live goal. Nothing acts without a slug. */
export function ownerTargetRefusal(action: string, owned: ReadonlyArray<{ slug: string; status: string }>, waiting: ReadonlyArray<{ slug: string; status: string }>, liveCount: number): string {
  const rows = (goals: typeof owned) => goals.map((g) => `${g.slug} (${g.status})`).join(", ")
  const commands = (goals: typeof owned) => goals.map((g) => ownerTargetCommand(action, g.slug)).join(" · ")
  if (owned.length)
    return `This session has a recorded stake in ${owned.length} live goal${owned.length === 1 ? "" : "s"} and no single one is waiting on the owner: ${rows(owned)}. Name one — ${commands(owned)}`
  if (waiting.length)
    return `No goal is bound to this session and this session has no recorded stake in these goals. ${waiting.length} live goal${waiting.length === 1 ? " waits" : "s wait"} on the owner: ${rows(waiting)}. Name one — ${commands(waiting)}`
  return `No goal is bound to this session and this session has no recorded stake in the ${liveCount} live goal${liveCount === 1 ? "" : "s"}, and none is waiting on the owner. /goal list shows them — /goal ${action} <slug> names one, or /goal attach <slug> works on it here.`
}

/** Every engine notice comes from M — the unit suite pins none is actionless. */
export const MESSAGE_BUILDERS = Object.keys(M)
