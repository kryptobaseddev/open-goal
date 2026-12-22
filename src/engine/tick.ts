// v0.7.0 - the `ocg tick` entry point: RECORD the turn, DECIDE, then act.
//
// CLEO's Stop dispatcher spawns `ocg tick` with the harness's Stop JSON on stdin
// and reads JSON ONLY from stdout:
//   {"decision":"block","reason":"<continuation>"}  keep the agent working
//   {"final":false}                                 hold the session open
//   anything else (including non-JSON, or nothing)  no live goal
// Logs go to stderr. It runs only where `.opencode/goals/` exists.
//
// T211 - continuing is a capability, not a default. Under a harness that
// declares none (Kimi: its Stop hook re-triggers the agent only once) the tick
// never sends a block; it holds the session, refuses the goal by name on stderr
// and in the ledger, and leaves the run as it is.
//
// v0.6.0 made the tick decide; it was read-only, so nothing advanced the counters
// the stall, recovery, wrap-up and claim decisions read - a goal could never be
// driven to an end outside OpenCode. v0.7.0 records the turn first (through OCG's
// own store, in the adapter's own shape) and RUNS the verification of a claim, so
// a host-only goal can actually reach `complete`. Everything it records is what a
// Stop-time observer can know or recover from the payload - never a guess, and a
// missing payload, transcript or store is a stated degradation, not an error.

import { existsSync } from "node:fs"
import { join } from "node:path"
import type { Contract } from "../contract/types"
import { renderTailNote } from "../contract/provider"
import type { TailKind } from "../contract/render"
import { missingCapabilities, unsupportedCapability } from "./capabilities"
import { budgetUse, isTerminal, newestRun, setStatus, type RunState } from "./state"
import { continuationTail, decide, type LoopLimits, type LoopSignals } from "./loop"
import { type RecordInputs, recordTurn, unseenFingerprint } from "./tick-record"
import { tickAdapter, type HarnessAdapter, type HarnessIdentity, type HarnessName } from "./harness"
import { resolveStoreRoots } from "./store-root"
import { announceAfterWrite, type LedgerInput, type RunWriteOutcome } from "./store"
import type { VerifyOutcome } from "../verify/pipeline"
import { why } from "../util/why"

/** The plugin's own defaults, so a tick agrees with the adapter unless overridden. */
export const TICK_LIMITS: LoopLimits = { blockerRepeats: 3, stallTurns: 3, recoveryAt: 2, backstopTurns: 200 }
export const TICK_COOLDOWN_MS = 1_500
/** CLEO caps a forwarded reason at 4000 characters. */
export const REASON_CAP = 4_000

/** The store surface the tick writes through - OCG's own store, never a hand edit. */
export type TickStore = {
  slugs: () => string[]
  readRun: (slug: string) => RunState | undefined
  /** T172: a refusal (newer on-disk generation) is reported, never swallowed. */
  writeRun: (state: RunState) => RunWriteOutcome | void
  readContract: (slug: string) => { contract?: Contract; text: string } | undefined
  ledger: (slug: string, event: Record<string, unknown> & { type: string }) => void
  evidence: (slug: string, runId: string, name: string, data: unknown) => string
}

export type TickDeps = {
  root: string
  store: TickStore
  /** The repository fingerprint now (git), or undefined when it cannot be taken. */
  fingerprint?: () => string | undefined | Promise<string | undefined>
  /** Run the claim verification. Absent means the tick cannot finish a goal. The budget (T212) bounds its host checks. */
  verify?: (state: RunState, contract: Contract, contractText: string, budget: TickBudget) => Promise<VerifyOutcome>
  /** The raw harness Stop payload, when the harness passed one. */
  payload?: string
  /** The dispatcher's environment. Defaults to the real one. */
  env?: Record<string, string | undefined>
  readTranscript?: (path: string) => string | undefined
  /** T270: the incremental transcript reader; see RecordInputs. */
  readTranscriptFrom?: RecordInputs["readTranscriptFrom"]
  limits?: LoopLimits
  cooldownMs?: number
  now?: number
  /** Milliseconds, for time actually spent (T212). `now` is the ledger clock and may be fixed in tests. */
  clock?: () => number
  /**
   * T212: the instant, in `clock`'s ms, the dispatcher kills this tick. Defaults
   * to the rule's duration from this tick's entry; the CLI passes
   * `tickDeadlineAt`, the process's true deadline.
   */
  deadlineAt?: number
  /**
   * T212: the last n ledger events of a goal, oldest first. Only a store that
   * can show them lets the tick recover a run left verifying (see below).
   */
  recentEvents?: (slug: string, n: number) => Array<{ type: string; [key: string]: unknown }>
  /** The declared harness. Defaults to the tick adapter for the real environment. */
  harness?: HarnessAdapter
}

export type TickResult = {
  /** Exactly what goes to stdout (empty when no goal is live). */
  stdout: string
  /** Lines for stderr. */
  log: string[]
  /** The harness this tick declared (from CLEO_HOOK_PROVIDER), never guessed. */
  harness: HarnessName
  /** T211: set when the harness declared no continuation and the goal needed it. Never set together with a Stop block. */
  refusal?: ContinuationRefusal
}

/** T211: a goal the harness cannot continue, stated once for the log, the ledger and the caller. */
export type ContinuationRefusal = {
  /** The harness that declared no continuation, by its own name. */
  harness: HarnessName
  /** The goal that needs continuing. */
  goal: string
  /** How many times the harness re-triggers the agent from a Stop hook, when it declared a number. */
  limit: number | null
  /** The way out. */
  remedy: string
}

/** The way out of a harness that cannot continue a goal. */
export const CONTINUATION_REMEDY = "Run the goal on a harness that can continue it, or drive it with CLEO-issued prompts."

/** T211: the refusal for a harness that declares no continuation. It names the harness, the goal and the way out. */
export function continuationRefusal(identity: HarnessIdentity, goal: string): ContinuationRefusal {
  return { harness: identity.name, goal, limit: identity.continuationLimit ?? null, remedy: CONTINUATION_REMEDY }
}

/** The refusal as one plain line. */
function refusalLine(refusal: ContinuationRefusal): string {
  const why =
    refusal.limit === 1
      ? "its Stop hook re-triggers the agent only once"
      : refusal.limit === null
        ? "it declares no continuation"
        : `its Stop hook re-triggers the agent at most ${refusal.limit} times`
  return `${refusal.harness} cannot keep an agent working turn after turn (${why}). ${refusal.remedy}`
}

// T212: CLEO's Stop dispatcher kills the tick at its deadline, 30 s by default
// and 60 s at most, and treats a killed tick as "no goal". A verification whose
// host checks outlived that deadline died with the tick and left the run in
// `verifying` forever: the loop decision ignores that status, and nothing
// resumed it. The tick therefore learns its deadline by the dispatcher's own
// rule, bounds every host check by the time that remains, and returns a run it
// finds stuck in `verifying` to one the agent can continue.
export const TICK_DEFAULT_DEADLINE_MS = 30_000
export const TICK_MAX_DEADLINE_MS = 60_000
/** Time kept after the last check for folding the verdict and writing it. */
export const TICK_WRITE_MARGIN_MS = 2_000
/** A run `verifying` for longer than this was left by a tick that died: no tick can still be verifying. */
export const TICK_STALE_VERIFY_MS = TICK_MAX_DEADLINE_MS * 2

/** The deadline the dispatcher kills this tick at, from its start: the rule stop-dispatch-entry.ts applies. */
export function tickDeadlineMs(env: Record<string, string | undefined> = process.env): number {
  return Math.min(Number(env.CLEO_GOAL_TICK_TIMEOUT_MS) || TICK_DEFAULT_DEADLINE_MS, TICK_MAX_DEADLINE_MS)
}

/** T212: the dispatcher states the instant it will kill this tick, in epoch ms, when it can. */
export const TICK_DEADLINE_AT = "CLEO_GOAL_TICK_DEADLINE_MS"

/**
 * T212: the instant the dispatcher kills this tick at, in epoch ms. When the
 * dispatcher states it (TICK_DEADLINE_AT) that is the answer, kept within the
 * longest deadline any tick can have: never before now, so a stated instant
 * that has passed leaves nothing to spend instead of a negative budget, and
 * never after this process's start plus the cap, so a stated instant far in
 * the future cannot hand the tick an endless budget. Otherwise it is the
 * process's own start plus the rule's duration, because loading the module and
 * reading the Stop payload from stdin run on the dispatcher's clock too. A
 * tick that started its clock on entry had already spent some of its budget.
 * @param env - The dispatcher's environment.
 * @param origin - The process's start, in epoch ms.
 * @param now - The present, in epoch ms.
 */
export function tickDeadlineAt(env: Record<string, string | undefined> = process.env, origin = performance.timeOrigin, now = Date.now()): number {
  const stated = env[TICK_DEADLINE_AT] ? Number(env[TICK_DEADLINE_AT]) : NaN
  return Number.isFinite(stated) ? Math.min(Math.max(stated, now), origin + TICK_MAX_DEADLINE_MS) : origin + tickDeadlineMs(env)
}

/** T212: what a verification may spend. `remainingMs` is read just before each host check. */
export type TickBudget = {
  /** The dispatcher's deadline for this tick, in ms. */
  deadlineMs: number
  /** Milliseconds left for checks, after the write margin. Never negative. */
  remainingMs(): number
}

/** T212: the budget of a tick the dispatcher kills at `deadlineAt` (epoch ms), by `clock`. */
export function tickBudget(deadlineAt: number, clock: () => number, deadlineMs: number): TickBudget {
  return {
    deadlineMs,
    remainingMs: () => Math.max(0, deadlineAt - TICK_WRITE_MARGIN_MS - clock()),
  }
}

const HOLD = JSON.stringify({ final: false })

/** The newest non-terminal run in the project, by `updatedAt`.
 *
 * An absent or unreadable store is a stated degradation, never an exception: a
 * crash looks exactly like "no live goal" to the dispatcher (empty stdout), which
 * would silently drop the run. If a record cannot be read we cannot rule out a
 * live goal, so the caller HOLDS rather than printing nothing. */
function liveRun(store: TickStore, log: string[]): { live?: RunState; unreadable: boolean; foreign?: string[] } {
  let slugs: string[]
  try {
    slugs = store.slugs()
  } catch (error) {
    log.push(`could not read the run store (${why(error)}); cannot rule out a live goal`)
    return { unreadable: true }
  }
  const candidates: RunState[] = []
  let unreadable = false
  const foreign: string[] = []
  for (const slug of slugs) {
    let state: RunState | undefined
    try {
      state = store.readRun(slug)
    } catch (error) {
      log.push(`could not read the run record for ${slug} (${why(error)}); cannot rule it out`)
      unreadable = true
      continue
    }
    if (!state?.slug || isTerminal(state.status)) continue
    // T214: a run produced by OpenCode has its own driver, the in-process
    // engine, which alone holds the record of the owner's approvals. The only
    // way a tick meets one is another agent's Stop in the same project, and
    // that agent is not this goal's worker. Nothing is written to its store.
    if (state.harness?.name === "opencode") {
      foreign.push(slug)
      continue
    }
    candidates.push(state)
  }
  return { live: newestRun(candidates), unreadable, foreign }
}

export async function tick(deps: TickDeps): Promise<TickResult> {
  const log: string[] = []
  const now = deps.now ?? Date.now()
  const clock = deps.clock ?? (() => Date.now())
  // T212: the dispatcher's deadline for this tick. Every host check is bounded by it.
  const deadlineMs = tickDeadlineMs(deps.env)
  const deadlineAt = deps.deadlineAt ?? clock() + deadlineMs
  const limits = deps.limits ?? TICK_LIMITS
  // The one seam: the tick is the CLEO Stop-dispatch adapter, and its identity is
  // whatever the dispatcher declared. It is read once, before any decision, so a
  // Stop payload can never rename it.
  const adapter = deps.harness ?? tickAdapter(deps.env ?? process.env)
  const identity = adapter.identity()
  const harness = identity.name
  // Keep the agent working through the adapter's own continuation surface, so the
  // tick and the in-process path share the mechanism as well as the decision.
  const block = (tail: TailKind, reason: string): string => {
    const surface = adapter.continuation(tail, reason)
    if (surface.kind !== "stop-block") throw new Error(`${adapter.name} cannot continue a session through the Stop dispatcher`)
    return surface.payload
  }
  // T172: the tick must never overwrite a run row it has not observed. A
  // refusal is a stated stop, not a silent no-op: the store journals the
  // receipt and this line carries the same fact to the dispatcher's log.
  // T233: the events that announce a transition are appended after its write.
  const write = (state: RunState, announce: LedgerInput[] = []): boolean => {
    const outcome = deps.store.writeRun(state)
    const written = !outcome || outcome.written
    announceAfterWrite((event) => deps.store.ledger(state.slug, event), written, announce)
    if (written) return true
    if (outcome.journalled)
      log.push(`refused to overwrite a newer run.json for ${state.slug}: this tick holds generation ${outcome.mine.revision}, disk is generation ${outcome.disk.revision} (${outcome.reason}); the disk bytes were left untouched and a stale-write receipt was journalled`)
    return false
  }
  // Outside a goal project there is nothing to tick at all - print nothing.
  // T150: the active store is canonical by default; a project that has not
  // migrated yet still lives in the legacy store, so either one counts.
  let storeRoots: ReturnType<typeof resolveStoreRoots>
  try {
    storeRoots = resolveStoreRoots(deps.root)
  } catch (error) {
    log.push(`the goal-store configuration cannot be resolved (${why(error)}); holding`)
    return { stdout: HOLD, log, harness }
  }
  if (!existsSync(storeRoots.goals) && !existsSync(storeRoots.legacy.goals)) {
    log.push("no .opencode/goals or .cleo/goals directory; nothing to tick")
    return { stdout: "", log, harness }
  }
  const { live, unreadable, foreign } = liveRun(deps.store, log)
  for (const slug of foreign ?? []) log.push(`goal ${slug} is driven by OpenCode, which keeps its own record of the owner's approvals; not ticked`)
  if (!live && unreadable) {
    log.push("a run record could not be read; cannot rule out a live goal - holding")
    return { stdout: HOLD, log, harness }
  }
  if (!live) {
    log.push("no live goal here; nothing to tick")
    return { stdout: "", log, harness }
  }
  log.push(`harness ${identity.name}: ${identity.capabilities ? identity.capabilities.join(", ") : "capabilities not declared by the dispatcher"}`)
  let read: { contract?: Contract; text: string } | undefined
  try {
    read = deps.store.readContract(live.slug)
  } catch (error) {
    log.push(`could not read the contract for ${live.slug} (${why(error)}); holding`)
    return { stdout: HOLD, log, harness }
  }
  if (!read?.contract) {
    log.push(`goal ${live.slug} has no readable contract; holding`)
    return { stdout: HOLD, log, harness }
  }
  const contract = read.contract

  // ── 0. ASK whether this harness can give the goal what only the owner can.
  // T213: a contract says what it needs from its harness, and the start refuses
  // a goal this harness cannot run. That closes one way round; this closes the
  // other: a goal started where it could run (OpenCode) and continued by a Stop
  // here, where its human criterion cannot be met honestly, since a worker on
  // this harness has no approval it cannot forge. The other two needs are
  // already refused or failed closed further down, each with a reason the agent
  // sees: a harness without a loop refuses by name (T211), and a verifier
  // criterion is failed closed at verification rather than pretended to (T147).
  // Keyed on the declared capability, never on a harness name. Nothing is
  // recorded and the run is left as it is; the reason is said in the ledger and
  // in the log, and the session is held.
  const unmet = missingCapabilities(adapter, contract).filter((need) => need.capability === "humanApproval")
  if (unmet.length) {
    // A Stop arrives many times for a held run; the reason is said once per
    // run and lock, and the log says it every time.
    const said = deps.recentEvents?.(live.slug, 1000).some((e) => e.type === "capability-unsupported" && e.runId === live.runId && e.lock === live.lock)
    if (!said)
      deps.store.ledger(live.slug, { type: "capability-unsupported", runId: live.runId, lock: live.lock, harness: identity.name, needs: unmet.map((need) => ({ capability: need.capability, neededBy: need.neededBy, remedy: need.remedy })), source: "tick" })
    log.push(`goal ${live.slug}: not driven from ${identity.name} - ${unsupportedCapability(adapter, unmet[0]!)}`)
    return { stdout: HOLD, log, harness }
  }

  // T212: a run still `verifying` is one an earlier tick left behind. It wrote
  // the status and then died before it could write a verdict, which is what the
  // dispatcher's kill at the deadline does. Only a verification a TICK started
  // qualifies: the run's last `verify-start` was written by a tick. An owner's
  // Verify in the OpenCode server, for a run another harness produced, verifies
  // for as long as it needs and is left alone, whatever the run's producer and
  // the run's own files say. And only once no tick could still be verifying.
  // The claim was consumed, so the run goes back to `running` with a verdict
  // that says what happened, and the agent claims again.
  const lastVerifyStart = deps.recentEvents?.(live.slug, 500).findLast((e) => e.type === "verify-start")
  if (live.status === "verifying" && lastVerifyStart?.by === "tick" && now - (live.updatedAt ?? 0) > TICK_STALE_VERIFY_MS) {
    const since = live.updatedAt ?? 0
    setStatus(live, "running", "verification interrupted")
    live.verdict = {
      passed: false,
      lines: ["the previous verification ended without a verdict: the goal tick was stopped before its checks finished. Claim again to verify."],
      at: now,
      turn: live.turn,
    }
    log.push(`goal ${live.slug} was left verifying by an earlier tick; returned to running so it can be claimed again`)
    if (!write(live, [{ type: "verify-interrupted", turn: live.turn, since }])) return { stdout: HOLD, log, harness }
  }

  // ── 1. RECORD the turn, through OCG's own store, in the adapter's own shape.
  const record = await recordTurn(live, contract, { fingerprint: deps.fingerprint ?? (() => undefined), ...(deps.payload ? { payload: deps.payload } : {}), ...(deps.readTranscript ? { readTranscript: deps.readTranscript } : {}), ...(deps.readTranscriptFrom ? { readTranscriptFrom: deps.readTranscriptFrom } : {}), now })
  // ── 1a. DECLARE the harness that produced this run, once. CLEO's dispatcher
  // names it (`CLEO_HOOK_PROVIDER`); absent or unrecognised is `unknown`, never a
  // guess from the payload. A run already carries its producer, so it is never
  // renamed by a later tick. The identity comes from the same adapter that
  // produced the continuation, so the seam owns both.
  const recorded: LedgerInput[] = []
  if (!live.harness) {
    live.harness = identity
    recorded.push({ type: "harness", name: identity.name, version: identity.version, capabilities: identity.capabilities, source: "tick" })
    log.push(`recorded harness ${identity.name}${identity.name === "unknown" ? " (no CLEO_HOOK_PROVIDER declared)" : ""}`)
  } else if (live.harness.name !== identity.name && identity.name !== "unknown") {
    log.push(`harness is already recorded as ${live.harness.name}; the dispatcher declared ${identity.name} - keeping the producer`)
  }
  recorded.push({
    type: "turn",
    turn: live.turn,
    kind: "tick",
    tools: live.turnFacts.tools,
    activity: live.turnFacts.tools > 0,
    changed: record.changed,
    progress: record.progress,
    noProgress: live.counters.noProgress,
  })
  if (!write(live, recorded)) return { stdout: HOLD, log, harness }
  log.push(`recorded turn ${record.turn} for ${live.slug} (${record.progress ? "progress" : "no progress"}${record.claimHonoured ? ", claim honoured" : ""})`)
  for (const gap of record.couldNotSee) log.push(`could not see ${gap}`)

  // ── 2. DECIDE, with the same pure function the OpenCode adapter uses.
  const signals: LoopSignals = {
    turn: "succeeded",
    ...(live.pending ? { pending: live.pending.kind } : {}),
    changed: record.changed,
    progressRecorded: record.progress,
    stepsChanged: false,
    activeStalled: false,
    // T289: a fingerprint that could not be taken is named, so a repo that stays over 64 MiB says why it stalls.
    stallReason: `stalled: no change the host could see for ${live.counters.noProgress} turns${unseenFingerprint(record.couldNotSee)}`,
    onStall: contract.autonomy.on_stall,
    budgetRatio: budgetUse(live, contract).ratio,
    backstop: false,
    cooldownMs: deps.cooldownMs ?? TICK_COOLDOWN_MS,
    now,
  }
  const action = decide(live, signals, limits)

  // ── 3. ACT.
  // T211: a harness that declares no continuation never gets a Stop block it
  // cannot honour. The goal is refused by name instead — the harness, the goal
  // and the way out — once, in the ledger and in the log; the run is left as it
  // is. The decision keys on the declared capability, never on a harness name.
  const canContinue = adapter.capabilities.continuation
  const refuse = (tail: TailKind): TickResult => {
    const refusal = continuationRefusal(identity, live.slug)
    deps.store.ledger(live.slug, { type: "continuation-unsupported", harness: refusal.harness, goal: refusal.goal, kind: tail, limit: refusal.limit, remedy: refusal.remedy, source: "tick" })
    log.push(`goal ${live.slug}: decision ${tail}; not continuing - ${refusalLine(refusal)}`)
    return { stdout: HOLD, log, harness, refusal }
  }
  switch (action.kind) {
    case "verify": {
      if (!deps.verify) {
        log.push("a claim is pending but this tick cannot verify; holding")
        return { stdout: HOLD, log, harness }
      }
      live.claim = undefined
      setStatus(live, "verifying", "tick verification")
      // T212: `by: "tick"` is what lets a later tick tell its own dead verification from one still running elsewhere.
      if (!write(live, [{ type: "verify-start", source: "claim", turn: live.turn, by: "tick" }])) return { stdout: HOLD, log, harness }
      // T212: the checks get only the time this tick has left, so a slow one fails by name instead of being cut off with the tick.
      const outcome = await deps.verify(live, contract, read.text, tickBudget(deadlineAt, clock, deadlineMs))
      // T276: a lock only core reproduces is accepted; name the skew once per run.
      if (outcome.lockSkew && live.lockSkew !== outcome.lockSkew.core) {
        live.lockSkew = outcome.lockSkew.core
        deps.store.ledger(live.slug, { type: "contract-lock-skew", runId: live.runId, ...outcome.lockSkew, source: "tick" })
      }
      const demoted = new Set((outcome.demotions ?? []).map((d) => d.criterion))
      for (const r of outcome.results) {
        const prev = live.criteria[r.id]
        // T214: a recorded human pass that verification would not honour is retired
        // to `unknown`, as the in-process engine retires it, never left as a pass or
        // written as a `fail` that would mean the owner rejected it.
        const refused = !r.pass && r.by === "human" && prev?.by === "human" && prev.status === "pass"
        const status = r.pass ? "pass" : refused ? "unknown" : r.by === "disputed" ? "disputed" : demoted.has(r.id) ? "stale" : "fail"
        live.criteria[r.id] = { status, by: r.by, at: now, detail: r.detail.slice(0, 600), rejections: prev?.rejections ?? 0, ...(r.evidence ? { evidence: r.evidence } : !r.pass && prev?.evidence ? { evidence: prev.evidence } : {}) }
      }
      live.verdict = { passed: outcome.passed, lines: outcome.lines.slice(0, 20), at: now, turn: live.turn }
      deps.store.evidence(live.slug, live.runId, `verify-tick-${live.turn}`, outcome)
      // T179: no verifier child here, but a disputed outcome (from a verify that
      // did run one) still stops for the owner instead of folding into a fail.
      const disputed = outcome.results.filter((r) => r.by === "disputed").map((r) => r.id)
      if (disputed.length) {
        setStatus(live, "needs_review", `host and verifier disagree on ${disputed.join(", ")}`)
        if (!write(live, [{ type: "disputed", criteria: disputed, turn: live.turn }])) return { stdout: HOLD, log, harness }
        log.push(`goal ${live.slug} needs an owner decision: host and verifier disagree on ${disputed.join(", ")}`)
        return { stdout: HOLD, log, harness }
      }
      if (outcome.passed) {
        setStatus(live, "complete", "all required criteria verified")
        // A completion this tick could not record is not reported as complete.
        if (!write(live, [{ type: "complete", turn: live.turn }])) return { stdout: HOLD, log, harness }
        log.push(`goal ${live.slug} complete: ${outcome.lines[0] ?? "all required criteria verified"}`)
        return { stdout: "", log, harness } // no live goal remains; the harness session may end
      }
      // Not proven: keep the run going and hand the agent the verdict.
      setStatus(live, "running")
      if (!write(live)) return { stdout: HOLD, log, harness }
      log.push(`goal ${live.slug} did not pass verification: ${outcome.lines.slice(0, 2).join(" ").slice(0, 200)}`)
      if (!canContinue) return refuse("verdict")
      return { stdout: block("verdict", renderTailNote(live, contract, "verdict", now).slice(0, REASON_CAP)), log, harness }
    }
    case "admit":
    case "schedule": {
      const tail = continuationTail(action)!
      if (!canContinue) return refuse(tail)
      if (!write(live)) return { stdout: HOLD, log, harness }
      const reason = renderTailNote(live, contract, tail, now).slice(0, REASON_CAP)
      log.push(`goal ${live.slug}: decision ${action.kind}; continuing with the ${tail} continuation (${reason.length} chars)`)
      return { stdout: block(tail, reason), log, harness }
    }
    default: {
      if (action.kind === "stop") setStatus(live, action.status, action.reason)
      if (!write(live)) return { stdout: HOLD, log, harness }
      log.push(`goal ${live.slug}: decision ${action.kind}${action.kind === "stop" ? ` (${action.code})` : ""}; holding the session`)
      return { stdout: HOLD, log, harness }
    }
  }
}
