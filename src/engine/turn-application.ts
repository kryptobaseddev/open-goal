// Turn application (v0.6.0, T108, T198, T233): what the engine does when a
// session's turn ends, fails or is interrupted, and when a prompt enters it.
// The DECISION is the pure `decide` in src/engine/loop.ts; these functions
// gather its signals and APPLY its side effects. Pattern B in function form:
// the host port carries persist/notice/transcript/decide, the continuation
// effects (admit, schedule, verify, summarize) and the engine's shared notes,
// timer and session-facts maps (the SAME objects admit, schedule and the
// context hook use). No Bun, no OpenCode. Moved out of app.ts unchanged
// (T224, slice 8 of docs/research/app-split-plan.md).
import type { Contract } from "../contract/types"
import { M, type EngineMessage } from "../server/messages"
import { GitOutputOverflow, measuredFingerprint } from "../util/git"
import { unseenFingerprint } from "./tick-record"
import { runHostCheck } from "../verify/pipeline"
import type { DecisionKind } from "./decisions"
import { decide } from "./loop"
import { budgetUse, isActive, setStatus, type PendingKind, type RunState } from "./state"
import type { LedgerInput, RunWriteOutcome, Store } from "./store"

/** Per-session host facts the event loop and the context hook keep. */
export type SessionFacts = { busy: boolean; drives?: boolean; forms: Set<string>; cancelledAt?: number; withdrawn?: { decision: string; by: string; at: number }; lastFormAnswer?: { labels: string[]; at: number }; deferred: string[] }

export type LoopHost = {
  /** The engine's options object itself (read at call time). */
  options: { liveChecks: boolean; cooldownMs: number; stallTurns: number; recoveryAt: number; backstopTurns: number; blockerRepeats: number; maxPromptFailures: number }
  store: Pick<Store, "recent">
  /** The engine's per-session continuation notes — the same object, never a copy. */
  notes: Map<string, string>
  /** The engine's timer map — the same object admit, schedule and stop() use. */
  timers: Map<string, ReturnType<typeof setTimeout>>
  /** The engine's session facts, created on first read. */
  factsOf(sessionID: string): SessionFacts
  contractOf(state: RunState): Contract | undefined
  executionRoot(contract: Contract | undefined): string
  persist(state: RunState, options?: { announce?: LedgerInput[] }): RunWriteOutcome
  notice(sessionID: string | undefined, message: EngineMessage): void
  transcript(sessionID: string, text: string): Promise<void>
  /** T325: `state` binds the decision to that exact run. */
  decide(sessionID: string | undefined, slug: string, kind: DecisionKind, message: EngineMessage, extra?: Record<string, unknown>, state?: RunState): void
  summarize(state: RunState, contract: Contract, continued?: boolean): Promise<unknown>
  admit(state: RunState, kind: PendingKind): Promise<void>
  schedule(state: RunState, delayMs: number, kind: PendingKind): void
  verify(state: RunState, contract: Contract, source: "claim" | "owner"): Promise<unknown>
}

/** A prompt entered the session: ours (tagged) or the owner's (a steer). */
export async function onEnqueued(host: LoopHost, state: RunState, data: any) {
  const meta = data.item?.payload?.metadata?.goal
  if (meta) return
  if (data.item?.type !== "user") return
  const contract = host.contractOf(state)
  if (isActive(state.status)) {
    if (contract?.autonomy.on_user_message === "pause") {
      setStatus(state, "paused", "owner sent a message")
      host.persist(state, { announce: [{ type: "paused", reason: "owner message" }] })
      host.notice(state.sessionID, M.pausedUserMessage())
    } else {
      state.steers += 1
      host.persist(state, { announce: [{ type: "steer", text: String(data.item?.payload?.text ?? "").slice(0, 1000) }] })
    }
  } else if (state.status === "paused" && state.reason?.startsWith("interrupted") && contract?.autonomy.on_interrupt === "resume-on-message") {
    setStatus(state, "running")
    host.persist(state, { announce: [{ type: "resumed", by: "owner message" }] })
  }
}

export async function onTurnEnd(host: LoopHost, state: RunState) {
  // Only the host's actual execution.succeeded signal clears the streak.
  // This also covers successful goal_wait turns, whose status is waiting.
  if (isActive(state.status)) state.counters.failures = 0
  if (state.status !== "running" && !(state.status === "waiting" && state.claim)) return
  const contract = host.contractOf(state)
  if (!contract) return
  const kind = state.pending?.kind
  state.pending = undefined
  host.notes.delete(state.sessionID)

  if (state.claim) return host.verify(state, contract, "claim")
  // Started from a tool call while the session was busy: kick off now.
  if (state.turn === 0) return host.admit(state, "kickoff")

  // Progress is authoritative state change, not activity (R3).
  // T289: over 64 MiB of git output is no change (the last fingerprint is kept), and the stall reason names it.
  let fp: string | undefined
  const couldNotSee: string[] = []
  try {
    fp = await measuredFingerprint(host.executionRoot(contract))
  } catch (error) {
    if (!(error instanceof GitOutputOverflow)) throw error
    couldNotSee.push(error.gap)
    fp = state.fingerprint
  }
  const changed = fp !== undefined && fp !== state.fingerprint
  state.fingerprint = fp
  // T108: recording progress with goal_progress is the supported way for an
  // agent to say what it did; it must count, or agents are pushed to editing
  // run.json to make their work visible. Host-visible activity is recorded
  // too, so a stalled-but-working run is never described as idle.
  const turnFacts = { ...state.turnFacts }
  let progress = changed || turnFacts.stepsChanged || turnFacts.progressRecorded
  if (changed && host.options.liveChecks) progress = (await liveChecks(host, state, contract)) || progress
  state.counters.noProgress = progress ? 0 : state.counters.noProgress + 1
  state.turnFacts = { tools: 0, goalCalls: 0, stepsChanged: false, progressRecorded: false }
  // T233: the turn's counters reach run.json before its ledger line; the
  // stall check below reads that line back.
  host.persist(state, { announce: [{ type: "turn", turn: state.turn, kind, tools: turnFacts.tools, activity: turnFacts.tools > 0, changed, progress, noProgress: state.counters.noProgress }] })

  // v0.6.0: the DECISION is the extracted pure function (src/engine/loop.ts).
  // This method only APPLIES its side effects, which are unchanged - the
  // OpenCode adapter and the `ocg tick` entry point share one decision.
  const use = budgetUse(state, contract)
  const backstop = !contract.budget.turns && state.turn >= host.options.backstopTurns
  const stallTurns = state.counters.noProgress
  const stalled = stallTurns >= host.options.stallTurns
  const active = stalled && host.store.recent(state.slug, 100).filter((e) => e.type === "turn").slice(-stallTurns).some((e) => e.activity === true || Number(e.tools) > 0)
  const stallReason = active
    ? `stalled: no visible change for ${stallTurns} turns while the agent kept working (host-visible activity)${unseenFingerprint(couldNotSee)}`
    : `stalled: no change the host could see for ${stallTurns} turns${unseenFingerprint(couldNotSee)}`
  const action = decide(
    state,
    {
      turn: "succeeded",
      pending: kind,
      changed,
      progressRecorded: turnFacts.progressRecorded,
      stepsChanged: turnFacts.stepsChanged,
      activeStalled: active,
      stallReason,
      onStall: contract.autonomy.on_stall,
      budgetRatio: use.ratio,
      backstop,
      cooldownMs: host.options.cooldownMs,
    },
    {
      blockerRepeats: host.options.blockerRepeats,
      stallTurns: host.options.stallTurns,
      recoveryAt: host.options.recoveryAt,
      backstopTurns: host.options.backstopTurns,
    },
  )

  switch (action.kind) {
    case "none":
      return
    case "admit":
      if (action.tail === "wrapup") {
        state.wrapup = true
        host.persist(state, { announce: [{ type: "wrapup", ratio: use.ratio, backstop }] })
        return host.admit(state, "wrapup")
      }
      return host.admit(state, action.tail)
    case "schedule": {
      if (action.waiting) {
        setStatus(state, "waiting", action.waiting.reason)
        state.activity = { kind: "waiting", since: Date.now(), until: state.wait!.until, detail: action.waiting.reason }
        host.persist(state)
        return host.schedule(state, action.delayMs, action.tail)
      }
      if (stalled) {
        state.counters.noProgress = 0
        host.persist(state, { announce: [
          { type: "stall", turns: stallTurns, activity: active, reason: stallReason, policy: contract.autonomy.on_stall },
          { type: "stall-report", turns: stallTurns, action: "continued", policy: contract.autonomy.on_stall },
        ] })
        host.notice(state.sessionID, M.stallReported(stallTurns))
        return host.schedule(state, action.delayMs, action.tail)
      }
      state.wait = undefined
      host.persist(state)
      return host.schedule(state, action.delayMs, action.tail)
    }
    case "stop": {
      switch (action.code) {
        case "blocked":
          setStatus(state, "blocked", action.reason)
          host.persist(state, { announce: [{ type: "blocked", blocker: state.blocker }] })
          host.decide(state.sessionID, state.slug, "blocked", M.blocked(String(state.blocker?.key), String(state.blocker?.reason), state.blocker?.needs), { blocker: state.blocker }, state)
          await host.transcript(state.sessionID, `◎ blocked on ${state.blocker?.key}: ${state.blocker?.reason}${state.blocker?.needs ? ` (needs ${state.blocker.needs})` : ""}. Only the owner can resolve this; stop working around it and wait.`)
          return host.persist(state)
        case "wrapup":
          setStatus(state, "budget_limited", action.reason)
          host.persist(state, { announce: [{ type: "budget_limited" }] })
          host.decide(state.sessionID, state.slug, "budget_limited", M.budgetStopped(contract.title), {}, state)
          await host.transcript(state.sessionID, `◎ budget used (${contract.title}). The owner decides: raise the budget in goal.yaml and amend, or abort. Do not start new work.`)
          // T286: summarize() persists the stop, then journals its summary line: that is the stop's last write (as app.ts verify after T284). Only a failed summary leaves the write to this line.
          if (!(await host.summarize(state, contract))) host.persist(state)
          return
        case "budget":
          setStatus(state, "budget_limited", action.reason)
          host.decide(state.sessionID, state.slug, "budget_limited", M.budgetStopped(contract.title), {}, state)
          await host.transcript(state.sessionID, `◎ budget used (${contract.title}). The owner decides: raise the budget in goal.yaml and amend, or abort. Do not start new work.`)
          if (!(await host.summarize(state, contract))) host.persist(state)
          return
        case "backstop":
          setStatus(state, "backstop_limited", action.reason)
          host.persist(state, { announce: [{ type: "backstop_limited", turns: state.turn, backstopTurns: host.options.backstopTurns }] })
          host.decide(state.sessionID, state.slug, "backstop_limited", M.backstopStopped(contract.title, host.options.backstopTurns), {}, state)
          await host.transcript(state.sessionID, `◎ turn backstop reached (${contract.title}): no contract budget was set. The owner decides: set budget.turns in goal.yaml and amend, or abort. Do not start new work.`)
          if (!(await host.summarize(state, contract))) host.persist(state)
          return
        case "stalled":
          setStatus(state, "paused", action.reason)
          host.notice(state.sessionID, M.pausedStalled(state.reason ?? "stalled", contract.autonomy.on_stall))
          return host.persist(state, { announce: [
            { type: "stall", turns: stallTurns, activity: active, reason: stallReason, policy: contract.autonomy.on_stall },
            { type: "paused", reason: state.reason, activity: active },
          ] })
      }
    }
  }
}

/** Re-run cheap `live: true` command checks after a turn that changed files. */
export async function liveChecks(host: LoopHost, state: RunState, contract: Contract): Promise<boolean> {
  let transitioned = false
  for (const c of [...contract.criteria, ...contract.invariants]) {
    if (c.check.kind !== "command" || !c.check.live) continue
    // T297: a pass the internal decider gave a routine flag is final against live
    // re-checks too (T057, as an owner's sign-off): the check is what was wrong.
    if (state.criteria[c.id]?.status === "pass" && state.criteria[c.id]?.by === "decider") continue
    const r = await runHostCheck({ ...c.check, runs: 1 }, host.executionRoot(contract), state.base.commit)
    const prev = state.criteria[c.id]
    const status = r.pass ? "pass" : "fail"
    if (prev?.status !== status) transitioned = true
    state.criteria[c.id] = { status, by: "host", at: Date.now(), detail: r.detail.slice(0, 600), rejections: prev?.rejections ?? 0 }
  }
  return transitioned
}

export async function onFailed(host: LoopHost, state: RunState, error: any) {
  if (!isActive(state.status)) return
  const message = String(error?.message ?? error?.type ?? error ?? "unknown error")
  state.pending = undefined
  host.notes.delete(state.sessionID)
  state.counters.failures += 1
  const failed: LedgerInput = { type: "turn-failed", error: message, failures: state.counters.failures }
  let reason: string | undefined
  if (/\bmodel\b[^\n]*(?:unavailable|not found|not available|does not exist|disabled)/i.test(message)) reason = `model unavailable: ${message}`
  else if (/quota|insufficient|billing|credit|usage limit/i.test(message)) reason = `provider usage limit: ${message}`
  else if (/context|too long|maximum.*tokens/i.test(message)) reason = `context overflow: ${message}`
  else if (/auth|unauthorized|forbidden|api key/i.test(message)) reason = `provider auth error: ${message}`
  else {
    if (state.counters.failures < host.options.maxPromptFailures) {
      host.persist(state, { announce: [failed] })
      return host.schedule(state, 5000 * 2 ** state.counters.failures, "continue")
    }
    reason = `repeated errors: ${message}`
  }
  clearTimeout(host.timers.get(state.sessionID))
  host.timers.delete(state.sessionID)
  setStatus(state, "paused", reason.slice(0, 300))
  host.notice(state.sessionID, M.pausedInterrupted(reason))
  host.persist(state, { announce: [failed, { type: "paused", reason }] })
}

/** S8: Esc → reason "user"; a dismissed question → form.cancelled then "shutdown". */
export async function onInterrupted(host: LoopHost, state: RunState, reason: string) {
  if (!isActive(state.status)) return
  if (reason === "superseded") return
  const f = host.factsOf(state.sessionID)
  const why =
    // T313: closing a withdrawn decision's form ends the question turn waiting on it; name who withdrew it, not the owner.
    f.withdrawn && Date.now() - f.withdrawn.at < 10_000
      ? `interrupted: decision ${f.withdrawn.decision} was withdrawn by session ${f.withdrawn.by}`
      : reason === "user"
      ? "interrupted by you (Esc)"
      : reason === "shutdown" && f.cancelledAt && Date.now() - f.cancelledAt < 10_000
        ? "interrupted: a question was dismissed"
        : reason === "inactivity"
          ? "interrupted: host evicted the idle project"
          : `interrupted: ${reason}`
  // T313: the withdrawal is spent on the one interrupt it caused.
  f.withdrawn = undefined
  clearTimeout(host.timers.get(state.sessionID))
  setStatus(state, "paused", why)
  host.notice(state.sessionID, M.pausedStalled(why))
  host.persist(state, { announce: [{ type: "paused", reason: why }] })
}
