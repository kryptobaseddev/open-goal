// Worker tool bodies run after their guard. A Stop harness can also record a progress note through the CLI.
import { claimHeld, type Held, nextStep } from "../contract/step-order"
import type { GoalExternalWait } from "../contract/goal-wait"
import type { Contract } from "../contract/types"
import { M, type EngineMessage } from "../server/messages"
import { setStatus, type RunState } from "./state"
import type { LedgerInput, RunWriteOutcome } from "./store"
import { restsOnBlocker } from "./unblock"
import { applyWait, hostEvaluated, timerWait, validateDescriptor, waitLine, waitTarget } from "./goal-wait"

export type WorkerToolHost = {
  contractOf(state: RunState): Contract | undefined
  /** T446: the steps that wait for another goal (src/engine/prerequisites.ts); every host that can record a step gives it. */
  held?(state: RunState, contract: Contract): Held
  /** The call that reports a finished step here; without it, the command line's. */
  reportStep?(step: string): string
  persist(state: RunState, options?: { announce?: LedgerInput[] }): RunWriteOutcome
  notice(sessionID: string | undefined, message: EngineMessage): void
  /** Consecutive reports of one blocker before the goal stops (Options.blockerRepeats). */
  blockerRepeats: number
  /** T408: start the host's evaluation of a just-registered descriptor wait (the OpenCode engine evaluates in-process). */
  hostWait?(state: RunState): void
  /** T455: keep an mbx wait's receipt token in a file of the goal's own; a host without it refuses such a wait. */
  keepReceiptToken?(state: RunState, wait: GoalExternalWait): GoalExternalWait
}

/** T447: a tool whose run write was refused says so instead of answering as if it had been recorded. */
function written(result: RunWriteOutcome, what: string): void {
  if (!result.written) throw new Error(`${what} not recorded: the run write was refused (${(result as { reason?: string }).reason ?? "unknown reason"} run). Read the goal's status and try again.`)
}

type ProgressArgs = Pick<NonNullable<RunState["progress"]>, "note" | "next"> & { step?: string; step_done?: boolean }

/** goal_progress and CLI notes on a run `modelCan(state, "progress")` allows. Only the tool has a contract for step changes. */
export function recordProgress(host: Pick<WorkerToolHost, "persist"> & Partial<Pick<WorkerToolHost, "contractOf" | "held">>, state: RunState, args: ProgressArgs) {
  if (args.step) {
    const contract = host.contractOf?.(state)
    const id = String(args.step).toUpperCase()
    if (!contract?.plan.some((s) => s.id === id)) throw new Error(`unknown plan step ${id}`)
    const held = host.held?.(state, contract)
    if (held?.has(id)) throw new Error(`step ${id} waits for ${held.get(id)}; it cannot start before that is done`)
    const before = state.steps[id]
    state.steps[id] = args.step_done ? "done" : "active"
    if (args.step_done) {
      const next = nextStep(contract, state, held)
      if (next) state.steps[next.id] = "active"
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
  const waits = claimHeld(contract, state, host.held?.(state, contract) ?? new Map(), host.reportStep)
  if (waits) throw new Error(waits)
  const evidence = Object.fromEntries(Object.entries(args.evidence ?? {}).map(([k, v]) => [k.toUpperCase(), String(v).slice(0, 1000)]))
  const missing = contract.criteria.filter((c) => c.essential && !evidence[c.id]).map((c) => c.id)
  if (missing.length) throw new Error(`Give evidence for every essential criterion; missing: ${missing.join(", ")}`)
  state.claim = { at: Date.now(), turn: state.turn, summary: String(args.summary).slice(0, 2000), evidence }
  for (const id of Object.keys(evidence)) if (state.criteria[id] && state.criteria[id]!.status !== "pass") state.criteria[id]!.status = "claimed"
  written(host.persist(state, { announce: [{ type: "claim", turn: state.turn, summary: state.claim.summary }] }), "Claim")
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
    // T459: reported again while the goal rests because of it: it still does.
    ...(same && state.blocker!.rest ? { rest: state.blocker!.rest } : {}),
  }
  written(host.persist(state, { announce: [{ type: "block", key, count: state.blocker.count, reason: state.blocker.reason }] }), "Blocker")
  return state.blocker.count >= host.blockerRepeats
    ? `Blocker recorded (${state.blocker.count}/${host.blockerRepeats}): the goal stays live. The host will schedule an unblock turn and ask the lead/peer agents for help. Keep independent work moving, try a workaround, and call goal_unblock when it is resolved.`
    : `Blocker noted (${state.blocker.count}/${host.blockerRepeats}). Continue with any work that does not depend on it.`
}

/** T441: the blocker is gone: the quiet turns it caused no longer count towards a stall, and its rest ends. A wait the worker asked for stays. */
export function endRest(state: RunState): void {
  state.counters.noProgress = 0
  state.unanswered = undefined
  if (!restsOnBlocker(state)) return
  state.wait = undefined
  setStatus(state, "running")
}

/** goal_unblock on a run `modelCan(state, "unblock")` allows: clear the reported blocker and its unblock counter. */
export function clearBlocker(host: WorkerToolHost, state: RunState) {
  if (!state.blocker) return "No blocker was recorded on this goal; nothing to clear."
  const key = state.blocker.key
  endRest(state)
  state.blocker = undefined
  state.turnFacts.goalCalls += 1
  written(host.persist(state, { announce: [{ type: "unblocked", key, turn: state.turn }] }), "Unblock")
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
  // T408: a CLEO T15869 descriptor (CI, a PR, a task, ...) is registered as given, validated strictly; the host evaluates it
  // without model turns and resumes the goal on its terminal outcome.
  if (args.descriptor !== undefined) {
    const parsed = typeof args.descriptor === "string" ? JSON.parse(args.descriptor) : args.descriptor
    const checked = validateDescriptor(parsed, state)
    if (!checked.ok) throw new Error(`${checked.code}: ${checked.reason}`)
    const token = checked.wait.kind === "mbx" && typeof checked.wait.receiptToken === "string"
    if (token && !host.keepReceiptToken) throw new Error("E_WAIT_UNSUPPORTED: this host cannot keep a receipt token; register the mbx wait with cleo-goal wait")
    const wait = token ? host.keepReceiptToken!(state, checked.wait) : checked.wait
    applyWait(state, wait)
    const outcome = host.persist(state, { announce: [waitLine(wait, { source: "goal_wait" })] })
    if (!outcome.written) return `Wait not recorded: ${outcome.reason} run. Check the current goal status.`
    if (hostEvaluated(wait)) host.hostWait?.(state)
    return `Waiting on the ${wait.kind} wait ${waitTarget(wait)} (${wait.waitId}, generation ${wait.generation}); the host checks it without model turns and resumes the goal when it settles. End your turn now.`
  }
  const seconds = Math.max(10, Math.min(3000, Number(args.seconds) || 60))
  const now = Date.now()
  // T408: the timer is a descriptor too (generation = previous + 1); readers of wait.until still see its instant.
  const wait = timerWait(state, now + seconds * 1000, String(args.reason).slice(0, 300), now)
  state.wait = wait
  state.waitGeneration = wait.generation
  state.activity = { kind: "waiting", since: now, until: wait.until, detail: wait.reason }
  host.persist(state, { announce: [{ type: "wait", seconds, reason: wait.reason, waitId: wait.waitId, generation: wait.generation, kind: "timer" }] })
  host.notice(state.sessionID, M.goalWait(seconds, state.wait.reason))
  return `The goal will resume in ${seconds}s. End your turn now.${timerGoesOn(state)}`
}

/** T443: on a Stop harness the session may end while the timer runs; what brings it back when the time has come. */
function timerGoesOn(state: RunState): string {
  if (!state.harness || state.harness.name === "opencode") return ""
  if (state.driver) return ` The session may end; when the time has come the goal runs again, and ${state.driver.kind === "orca" ? "Orca" : state.driver.kind} types its continuation into terminal ${state.driver.terminal}.`
  return ` The session may end; when the time has come the goal runs again, but nothing prompts this session by itself: send it any prompt then, or take the goal over from another session (cleo-goal takeover ${state.slug}).`
}
