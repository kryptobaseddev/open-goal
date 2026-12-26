// Worker tool bodies run after their guard. A Stop harness can also record a progress note through the CLI.
import type { Contract } from "../contract/types"
import { M, type EngineMessage } from "../server/messages"
import { setStatus, type RunState } from "./state"
import type { LedgerInput, RunWriteOutcome } from "./store"

export type WorkerToolHost = {
  contractOf(state: RunState): Contract | undefined
  persist(state: RunState, options?: { announce?: LedgerInput[] }): RunWriteOutcome
  notice(sessionID: string | undefined, message: EngineMessage): void
  /** Consecutive reports of one blocker before the goal stops (Options.blockerRepeats). */
  blockerRepeats: number
}

type ProgressArgs = Pick<NonNullable<RunState["progress"]>, "note" | "next"> & { step?: string; step_done?: boolean }

/** goal_progress and CLI notes on a run `modelCan(state, "progress")` allows. Only the tool has a contract for step changes. */
export function recordProgress(host: Pick<WorkerToolHost, "persist"> & Partial<Pick<WorkerToolHost, "contractOf">>, state: RunState, args: ProgressArgs) {
  if (args.step) {
    const contract = host.contractOf?.(state)
    const id = String(args.step).toUpperCase()
    if (!contract?.plan.some((s) => s.id === id)) throw new Error(`unknown plan step ${id}`)
    const before = state.steps[id]
    state.steps[id] = args.step_done ? "done" : "active"
    if (args.step_done) {
      const nextStep = contract!.plan.find((s) => state.steps[s.id] === "pending" && s.depends_on.every((d) => state.steps[d] === "done"))
      if (nextStep) state.steps[nextStep.id] = "active"
    }
    if (before !== state.steps[id]) state.turnFacts.stepsChanged = true
  }
  state.progress = { note: String(args.note).slice(0, 400), ...(args.next ? { next: String(args.next).slice(0, 400) } : {}), at: Date.now(), turn: state.turn }
  state.turnFacts.goalCalls += 1
  // A recorded progress note is host-visible work, so it counts as progress for the stall detector.
  state.turnFacts.progressRecorded = true
  const result = host.persist(state, { announce: [{ type: "progress", turn: state.turn, step: args.step, done: !!args.step_done, note: state.progress.note, next: state.progress.next }] })
  if (!result.written) return { ok: false, recorded: false, status: state.status, slug: state.slug, runId: state.runId, message: `Progress not recorded: ${result.reason} run. Check the current goal status.` }
  return { ok: true, recorded: true, status: state.status, slug: state.slug, runId: state.runId, message: "Recorded. Plan progress does not approve completion criteria." }
}

/** goal_claim on a run `modelCan(state, "claim")` allows. */
export function recordClaim(host: WorkerToolHost, state: RunState, args: any) {
  const contract = host.contractOf(state)!
  const evidence = Object.fromEntries(Object.entries(args.evidence ?? {}).map(([k, v]) => [k.toUpperCase(), String(v).slice(0, 1000)]))
  const missing = contract.criteria.filter((c) => c.essential && !evidence[c.id]).map((c) => c.id)
  if (missing.length) throw new Error(`Give evidence for every essential criterion; missing: ${missing.join(", ")}`)
  state.claim = { at: Date.now(), turn: state.turn, summary: String(args.summary).slice(0, 2000), evidence }
  for (const id of Object.keys(evidence)) if (state.criteria[id] && state.criteria[id]!.status !== "pass") state.criteria[id]!.status = "claimed"
  host.persist(state, { announce: [{ type: "claim", turn: state.turn, summary: state.claim.summary }] })
  return "Claim recorded. End your turn now; the host will verify it and either complete the goal or return a verdict."
}

/** goal_block on a run `modelCan(state, "block")` allows. T407: a blocker never stops the run; the loop schedules an
 *  unblock turn and the host asks the lead/peers for help once the repeat threshold is crossed. */
export function reportBlocker(host: WorkerToolHost, state: RunState, args: any) {
  const key = String(args.key).toLowerCase().replace(/[^a-z0-9-]+/g, "-").slice(0, 80)
  // T407 review HIGH: the same blocker key keeps its count and unblock attempts across every report, including
  // repeated calls in one turn and reports on non-consecutive turns; only a different key starts a new blocker.
  const same = state.blocker?.key === key
  const count = same ? state.blocker!.count + (state.blocker!.lastTurn === state.turn ? 0 : 1) : 1
  state.blocker = {
    key,
    count,
    reason: String(args.reason).slice(0, 500),
    ...(args.needs ? { needs: String(args.needs) } : {}),
    lastTurn: state.turn,
    unblocks: same ? (state.blocker!.unblocks ?? 0) : 0,
  }
  host.persist(state, { announce: [{ type: "block", key, count: state.blocker.count, reason: state.blocker.reason }] })
  return state.blocker.count >= host.blockerRepeats
    ? `Blocker recorded (${state.blocker.count}/${host.blockerRepeats}): the goal stays live. The host will schedule an unblock turn and ask the lead/peer agents for help. Keep independent work moving, try a workaround, and call goal_unblock when it is resolved.`
    : `Blocker noted (${state.blocker.count}/${host.blockerRepeats}). Continue with any work that does not depend on it.`
}

/** goal_unblock on a run `modelCan(state, "unblock")` allows: clear the reported blocker and its unblock counter. */
export function clearBlocker(host: WorkerToolHost, state: RunState) {
  if (!state.blocker) return "No blocker was recorded on this goal; nothing to clear."
  const key = state.blocker.key
  state.blocker = undefined
  state.turnFacts.goalCalls += 1
  host.persist(state, { announce: [{ type: "unblocked", key, turn: state.turn }] })
  return `Blocker "${key}" cleared. The goal continues toward the outcome; no unblock turns will be scheduled unless a blocker is reported again.`
}

/** goal_flag on a run `modelCan(state, "flag")` allows. */
export function flagCriterion(host: WorkerToolHost, state: RunState, args: any) {
  state.flags.push({ ...(args.criterion ? { criterion: String(args.criterion).toUpperCase() } : {}), kind: String(args.kind), reason: String(args.reason).slice(0, 800), at: Date.now() })
  setStatus(state, "needs_review", `${args.criterion ? `${String(args.criterion).toUpperCase()} ` : ""}flagged ${args.kind}: ${String(args.reason).slice(0, 160)}`)
  host.persist(state, { announce: [{ type: "flag", ...state.flags.at(-1) }] })
  host.notice(state.sessionID, M.needsReview(state.reason ?? "criterion failed repeatedly"))
  return "Flag recorded; the goal is stopped for the owner's review. End your turn."
}

/** goal_wait on a run `modelCan(state, "wait")` allows. */
export function scheduleWait(host: WorkerToolHost, state: RunState, args: any) {
  const seconds = Math.max(10, Math.min(3000, Number(args.seconds) || 60))
  state.wait = { until: Date.now() + seconds * 1000, reason: String(args.reason).slice(0, 300) }
  state.activity = { kind: "waiting", since: Date.now(), until: state.wait.until, detail: state.wait.reason }
  host.persist(state, { announce: [{ type: "wait", seconds, reason: state.wait.reason }] })
  host.notice(state.sessionID, M.goalWait(seconds, state.wait.reason))
  return `The goal will resume in ${seconds}s. End your turn now.`
}
