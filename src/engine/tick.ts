// The `ocg tick` Stop entry point: RECORD the turn, DECIDE, then act. CLEO's dispatcher reads JSON only from stdout:
//   {"decision":"block","reason":"<continuation>"}  keep the agent working
//   {"final":false}                                 hold the session open
//   anything else (non-JSON, or nothing)            no live goal
// Logs go to stderr. Continuing is a capability: under a harness that declares none (Kimi) the tick never blocks; it holds
// the session, refuses the goal by name on stderr and in the ledger, and leaves the run. It records the turn first and runs
// a claim's verification, so a host-only goal can reach `complete`; a missing payload, transcript or store is a stated
// degradation, never a guess or an error.

import { existsSync } from "node:fs"
import { join } from "node:path"
import type { Contract } from "../contract/types"
import { checkLockSettled, clipTailNote, parseContract, renderTailNote } from "../contract/provider"
import type { TailKind } from "../contract/render"
import { claimHeld, type Held, heldLine, nothingToStart, settleWaits } from "../contract/step-order"
import { capabilityReport, missingCapabilities, reportingAdapter } from "./capabilities"
import { sinceBinding, budgetUse, holdsStopReadOnly, isTerminal, newestRun, noteLockSkew, setStatus, type RunState, OWNER_STALL } from "./state"
import { continuationTail, decide, type LoopLimits, type LoopSignals } from "./loop"
import { restDelay, UNBLOCK_TRIES, unblockPeerTarget, unblockRequestText } from "./unblock"
import { applyWait, isExternalWait, restForOrder, timerWait, waitLine, waitUntil } from "./goal-wait"
import { ownerStall } from "./owner-stall"
import { parseMessageId } from "./peer-transport"
import { type RecordInputs, recordTurn, unseenFingerprint } from "./tick-record"
import { withRunSession } from "./worker-commands"
import { CONTINUATION_DRIVER_ENV, declaredDriver, STOP_NAMES_SESSION, tickAdapter, type ContinuationDriver, type HarnessAdapter, type HarnessIdentity, type HarnessName } from "./harness"
import { breakStale, claim, removeIfSame, startedAfter } from "./lineage-store"
import { resolveStoreRoots } from "./store-root"
import { announceAfterWrite, type LedgerInput, type RunWriteOutcome } from "./store"
import type { VerifyOutcome } from "../verify/pipeline"
import { awaitRound, cancelRound, doneText, pendingText, roundsDir, VOID_ROUNDS, voidText } from "../verify/round"
import { why } from "../util/why"
import { type Drive, spawnDrive } from "./drive"
import { budgetCheckpoint, buildPostGoalSummary } from "../summary/build"
import { completionAudit } from "../summary/audit"
import { cleoFacts, type Runner } from "./cleo-link"
import { runShell } from "../util/shell"

/** T354 round 2: the tick's CLEO linkage probe for its summary, through the shell like the engine's runner. */
function tickCleoRunner(root: string, env: Record<string, string | undefined> | undefined): Runner {
  const quote = (arg: string) => `'${arg.replace(/'/g, "'\\''")}'`
  return async (command, args, timeoutMs = 2500) => {
    const result = await runShell([command, ...args].map(quote).join(" "), root, timeoutMs / 1000, {}, { env: env ?? process.env })
    return { stdout: result.stdout, exit: result.exit }
  }
}

/** T407 AC3: a Stop-tick harness asks the lead/peer once for help on the first unblock turn, over the same opt-in
 *  AgentMBX channel the engine uses. Never the owner, never a broadcast; a failed or absent send is named in the ledger. */
async function tickUnblockRequest(deps: TickDeps, live: RunState, contract: Contract, blocker: NonNullable<RunState["blocker"]>): Promise<LedgerInput> {
  const env = deps.env ?? process.env
  const identity = (env.OCGOAL_PEER_IDENTITY ?? "").trim()
  if (!identity) return { type: "unblock-peer-skipped", key: blocker.key, reason: "no peer identity configured (set OCGOAL_PEER_IDENTITY)" }
  const target = unblockPeerTarget(env.OCGOAL_UNBLOCK_TO)
  if (!target.ok) return { type: "unblock-peer-skipped", key: blocker.key, reason: target.reason }
  const bin = (env.OCGOAL_PEER_BIN ?? "agentmbx").trim() || "agentmbx"
  const quote = (arg: string) => `'${arg.replace(/'/g, "'\\''")}'`
  const timeoutMs = Number(env.OCGOAL_UNBLOCK_TIMEOUT_MS) > 0 ? Number(env.OCGOAL_UNBLOCK_TIMEOUT_MS) : 3000
  const argv = [
    bin, "send", "--as", identity, "--to", target.to,
    "--subject", `unblock ${live.slug}: ${blocker.key}`.slice(0, 200), "--kind", "request",
    "-m", unblockRequestText({ state: live, contract, blocker }),
  ]
  const result = await runShell(argv.map(quote).join(" "), deps.root, timeoutMs / 1000, {}, { env: env as Record<string, string | undefined> })
  if (result.exit !== 0) return { type: "unblock-peer-failed", key: blocker.key, to: target.to }
  const id = parseMessageId(result.stdout ?? "")
  return id ? { type: "unblock-peer-requested", key: blocker.key, to: target.to, messageId: id } : { type: "unblock-peer-failed", key: blocker.key, to: target.to }
}

/** The plugin's own defaults, so a tick agrees with the adapter unless overridden. */
export const TICK_LIMITS: LoopLimits = { blockerRepeats: 3, stallTurns: 3, recoveryAt: 2, backstopTurns: 200 }
export const TICK_COOLDOWN_MS = 1_500
/** CLEO caps a forwarded reason at 4000 characters. */
export const REASON_CAP = 4_000

/** The store surface the tick writes through - OCG's own store, never a hand edit. */
export type TickStore = {
  slugs: () => string[]
  readRun: (slug: string) => RunState | undefined
  /** T451: the goals folder a goal stands in, as the messages name it (Store.relOf); absent: the project's own. */
  relOf?: (slug: string) => string
  /** T172: a refusal (newer on-disk generation) is reported, never swallowed. */
  writeRun: (state: RunState, options?: { skipUnchanged?: boolean }) => RunWriteOutcome | void
  readContract: (slug: string) => { contract?: Contract; text: string; lock?: string } | undefined
  /** T373: the exact bytes of a run's locked contract snapshot, when the store has one. */
  lockedText?: (slug: string, runId: string, lock: string) => string
  ledger: (slug: string, event: Record<string, unknown> & { type: string }) => void
  evidence: (slug: string, runId: string, name: string, data: unknown) => string
  /** T401: claim `name` for this run exactly once across processes (an O_EXCL marker in its evidence folder); false when another
   *  process holds it. A store without it claims nothing, so every caller proceeds. */
  claimOnce?: (slug: string, runId: string, name: string) => boolean
}

export type TickDeps = {
  root: string
  store: TickStore
  /** The repository fingerprint now (git), or undefined when it cannot be taken. */
  fingerprint?: RecordInputs["fingerprint"]
  /** T401: starts the detached reporter that hands the next prompt to an external continuation driver (default: `cleo-goal drive`). */
  drive?: Drive
  /** T446: the steps that wait for another goal; absent: none does. */
  held?: (contract: Contract, run: RunState) => Held
  /** Run the claim verification. Absent means the tick cannot finish a goal. The budget (T212) bounds its host checks. */
  verify?: (state: RunState, contract: Contract, contractText: string, budget: TickBudget) => Promise<VerifyOutcome>
  /** The raw harness Stop payload, when the harness passed one. */
  payload?: string
  /** The dispatcher's environment. Defaults to the real one. */
  env?: Record<string, string | undefined>
  /** T270: the incremental transcript reader; see RecordInputs. */
  readTranscriptFrom?: RecordInputs["readTranscriptFrom"]
  limits?: LoopLimits
  cooldownMs?: number
  now?: number
  /** Milliseconds, for time actually spent (T212). `now` is the ledger clock and may be fixed in tests. */
  clock?: () => number
  /** The instant, in `clock`'s ms, the dispatcher kills this tick; defaults to the rule's duration from entry (the CLI passes `tickDeadlineAt`). */
  deadlineAt?: number
  /** The last n ledger events of a goal, oldest first; only a store that shows them lets the tick recover a run left verifying. */
  recentEvents?: (slug: string, n: number) => Array<{ type: string; [key: string]: unknown }>
  /** T212: the pid recorded in verify-start (default process.pid). A test names a process that is gone. */
  pid?: number
  /** The declared harness. Defaults to the tick adapter for the real environment. */
  harness?: HarnessAdapter
  /** T369: observes the budget-stop CLEO probe decision in the tick's own clock: time left at decision, the probe
   *  budget after the write reserve, the reserve left after that budget, and whether the probe was spawned. */
  onBudgetProbe?: (probe: { remainingMs: number; probeMs: number; reserveMs: number; spawned: boolean }) => void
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
  /** T441: the goal rests on a blocker from now on; the caller starts the process that ends the rest. */
  rests?: true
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
  /** T401: why a declared continuation driver could not be used, when one was declared. */
  driverError?: string
}

/** The way out of a harness that cannot continue a goal. */
export const CONTINUATION_REMEDY = `Run the goal on a harness that can continue it, or launch the worker in an Orca terminal with ${CONTINUATION_DRIVER_ENV}=orca (or orca:<terminal handle>) so Orca re-prompts it.`

/** T211: the refusal for a harness that declares no continuation. It names the harness, the goal and the way out; T401: and why
 *  a declared driver could not be used. */
export function continuationRefusal(identity: HarnessIdentity, goal: string, driverError?: string): ContinuationRefusal {
  return {
    harness: identity.name,
    goal,
    limit: identity.continuationLimit ?? null,
    remedy: driverError ? `${driverError}. ${CONTINUATION_REMEDY}` : CONTINUATION_REMEDY,
    ...(driverError ? { driverError } : {}),
  }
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

// The dispatcher kills the tick at its deadline (30 s default, 60 s max), so host checks are bounded by the time left and a run stuck in `verifying` is returned to the agent.
export const TICK_DEFAULT_DEADLINE_MS = 30_000
export const TICK_MAX_DEADLINE_MS = 60_000
/** Time kept after the last check for folding the verdict and writing it. */
export const TICK_WRITE_MARGIN_MS = 2_000
/** A run `verifying` for longer than this was left by a tick that died: no tick can still be verifying. */
export const TICK_STALE_VERIFY_MS = TICK_MAX_DEADLINE_MS * 2
/** T212: the grace CLEO's Stop dispatcher allows between SIGTERM and SIGKILL (stop-dispatch-entry.ts), ms. A verifying tick past its deadline by this and our write margin cannot still be running. */
export const TICK_KILL_GRACE_MS = 250
/** T212: the verdict line a run gets when the tick verifying it was stopped at its deadline before the checks finished. */
export const VERIFY_INTERRUPTED = "the previous verification ended without a verdict: the goal tick was stopped before its checks finished. Claim again to verify."

/** The deadline the dispatcher kills this tick at, from its start: the rule stop-dispatch-entry.ts applies. */
export function tickDeadlineMs(env: Record<string, string | undefined> = process.env): number {
  return Math.min(Number(env.CLEO_GOAL_TICK_TIMEOUT_MS) || TICK_DEFAULT_DEADLINE_MS, TICK_MAX_DEADLINE_MS)
}

/** T212: the dispatcher states the instant it will kill this tick, in epoch ms, when it can. */
export const TICK_DEADLINE_AT = "CLEO_GOAL_TICK_DEADLINE_MS"

/**
 * The instant the dispatcher kills this tick, in epoch ms: TICK_DEADLINE_AT clamped to [now, origin + cap], else the process start plus the rule's
 * duration (module load and stdin read already run on the dispatcher's clock).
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
  /** T462: when the claim being verified was made; a verifier round belongs to one claim. */
  claimAt?: number
}

/** T212: the budget of a tick the dispatcher kills at `deadlineAt` (epoch ms), by `clock`. */
export function tickBudget(deadlineAt: number, clock: () => number, deadlineMs: number): TickBudget {
  return {
    deadlineMs,
    remainingMs: () => Math.max(0, deadlineAt - TICK_WRITE_MARGIN_MS - clock()),
  }
}

/** T212: the harness session a Stop payload names: the session field each harness puts in its Stop input (`session_id` for Claude Code, Codex and Kimi, `conversationId`/`conversation_id` for Antigravity). Absent or malformed names none. */
export function payloadSession(payload: string | undefined): string | undefined {
  if (!payload?.trim()) return undefined
  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>
    for (const key of ["session_id", "sessionId", "conversationId", "conversation_id"]) {
      const value = parsed?.[key]
      if (typeof value === "string" && value.trim()) return value.trim()
    }
  } catch {
    // not JSON: the payload names no session
  }
  return undefined
}

/** T212: whether `pid` is a live process of this machine (a permission error means it exists). */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM"
  }
}

/**
 * T212: whether the tick that wrote `start` can no longer be verifying a run. It recorded its pid at verify-start (gone:
 * a kill, so no handler wrote an interruption) and its deadline (past it by the dispatcher's SIGTERM-to-SIGKILL grace and
 * our write margin: it can be killed and the dispatcher has moved on). An event from before those fields existed is judged
 * by age alone. `pidOf` is this tick's own pid: a tick never recovers its own verification.
 */
export function verifyingTickGone(start: Record<string, unknown> | undefined, now: number, updatedAt: number, pidOf: number): boolean {
  if (!start) return false
  if (typeof start.pid === "number" && Number.isFinite(start.pid) && start.pid !== pidOf && !processAlive(start.pid)) return true
  if (typeof start.deadlineAt === "number" && Number.isFinite(start.deadlineAt)) return now > start.deadlineAt + TICK_KILL_GRACE_MS + TICK_WRITE_MARGIN_MS
  return now - updatedAt > TICK_STALE_VERIFY_MS
}

/** T370 round 2: whether the tick that wrote this budget-stop run.json can no longer be finishing its ledger appends.
 *  Reuses the T249/T212 pid liveness (verifyingTickGone): a live writer process skips recovery until it is gone (or
 *  stale); our own pid from an earlier in-process tick is gone, as the lineage store's lock rule treats it. */
function budgetStopWriterGone(live: RunState, now: number, pidOf: number): boolean {
  const writer = live.writtenBy
  if (!writer) return true
  if (writer.pid === pidOf) return true
  if (startedAfter(writer.pid, writer.startedAt)) return true
  return verifyingTickGone({ pid: writer.pid }, now, live.writtenAt ?? live.updatedAt ?? 0, pidOf)
}

/**
 * T212: what to do when a stop signal arrives while this process is verifying a run: write the interruption, so the run
 * is not left `verifying` for want of a verdict. Set in the verify branch, called synchronously by the tick's signal
 * handler (cli/ocg.ts, the bin) before the rounds end and the process dies.
 */
let interrupting: (() => void) | undefined
export function interruptVerifyingTick(): boolean {
  const write = interrupting
  if (!write) return false
  interrupting = undefined
  write()
  return true
}

const HOLD = JSON.stringify({ final: false })

/** T456: the way on for a session that means to work on another session's goal. */
export const TAKE_OVER = "To go on with one of them here: cleo-goal takeover <slug>"

/** The newest non-terminal run in the project, by `updatedAt`.
 *
 * An absent or unreadable store is a stated degradation, never an exception: a
 * crash looks exactly like "no live goal" to the dispatcher (empty stdout), which
 * would silently drop the run. If a record cannot be read we cannot rule out a
 * live goal, so the caller HOLDS rather than printing nothing.
 *
 * T212: when the Stop payload names a harness session (`session`), the run bound to that session drives this Stop; then
 * an unbound run whose recorded session (`state.sessionID`, from `ocg start --session`) is that session. T456: every
 * other live run, bound or not, is another session's goal (`elsewhere`): every start names its session, so a run is never
 * taken because it is the only one here; `cleo-goal takeover` moves it. T457: a payload naming no session drives the only
 * live run, and only when neither that run's harness nor the Stop's own (stopHarness) is one whose Stop always names its session (STOP_NAMES_SESSION). Exported so `ocg claim` resolves its run through the same binding. */
export function liveRun(
  store: Pick<TickStore, "slugs" | "readRun">,
  log: string[],
  session: string | undefined,
  stopHarness?: string,
): { live?: RunState; unreadable: boolean; foreign?: string[]; elsewhere?: string[]; elsewhereRuns?: RunState[] } {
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
    // An OpenCode run's in-process engine alone holds the owner's approvals; a Stop here is another agent's, so nothing is written to its store.
    if (state.harness?.name === "opencode") {
      foreign.push(slug)
      continue
    }
    candidates.push(state)
  }
  const names = () => candidates.map((state) => `${state.slug} (${state.bound?.sessionID ?? state.sessionID ?? "unnamed"})`).sort()
  if (!session) {
    const only = candidates.length === 1 ? candidates[0] : undefined
    // T458: the Stop's own harness decides too: one that always names its session sent a Stop that is not its goal's, also when the goal's harness is recorded as unknown.
    if (only && !STOP_NAMES_SESSION.has(only.harness?.name ?? "unknown") && !STOP_NAMES_SESSION.has((stopHarness ?? "unknown") as HarnessName)) return { live: only, unreadable, foreign }
    return { unreadable, foreign, elsewhere: names() }
  }
  const mine = candidates.filter((state) => state.bound?.sessionID === session)
  if (mine.length) return { live: newestRun(mine), unreadable, foreign }
  const recorded = candidates.filter((state) => !state.bound && state.sessionID === session)
  if (recorded.length) return { live: newestRun(recorded), unreadable, foreign }
  return { unreadable, foreign, elsewhere: names(), elsewhereRuns: candidates }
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
  // T401: a driver surface starts the detached reporter that types the prompt into the worker's terminal once it is idle,
  // and holds the session ({"final":false}), so CLEO's dispatcher runs nothing else on this Stop and the harness's own Stop ends.
  const block = (tail: TailKind, said: string, run: RunState): string => {
    const reason = withRunSession(said, run)
    const surface = adapter.continuation(tail, reason)
    if (surface.kind === "driver") return drive(surface.driver, tail, reason, run)
    if (surface.kind !== "stop-block") throw new Error(`${adapter.name} cannot continue a session through the Stop dispatcher`)
    return surface.payload
  }
  // T401: one turn number (the turn this Stop recorded) in every line. The first drive binds the run to its terminal; a later
  // Stop naming another terminal (an inherited ORCA_TERMINAL_HANDLE, an explicit orca:<term>) is refused, never driven.
  const drive = (driver: ContinuationDriver, tail: TailKind, reason: string, run: RunState): string => {
    const { kind, terminal } = driver
    const turn = run.turn
    if (run.driver && run.driver.terminal !== terminal) {
      const fix = `cleo-goal rebind-driver ${run.slug} --terminal ${terminal}`
      deps.store.ledger(run.slug, { type: "drive-refused", turn, expected: run.driver.terminal, got: terminal, fix, source: "tick" })
      log.push(`goal ${run.slug}: not driving turn ${turn}: the run is bound to Orca terminal ${run.driver.terminal}, and this Stop declares ${terminal}; if that pane is gone, rebind from the run's own session: ${fix}`)
      return HOLD
    }
    if (!run.driver) {
      // Only a Stop that names this run's own session may bind its terminal: a sessionless Stop (or one inheriting another
      // shell's ORCA_TERMINAL_HANDLE) would otherwise capture the binding and lock the real pane out.
      if (!sessionMatchesBinding) {
        deps.store.ledger(run.slug, { type: "drive-refused", turn, expected: null, got: terminal, reason: "no-session", fix: `cleo-goal rebind-driver ${run.slug} --terminal <the worker's term_...>`, source: "tick" })
        log.push(`goal ${run.slug}: not driving turn ${turn}: the run has no driver terminal yet and this Stop names no session of the run, so it cannot bind ${terminal}`)
        return HOLD
      }
      run.driver = { kind, terminal, at: now }
      if (!write(run)) return HOLD
    }
    // Two Stops of the same turn (concurrent ticks both recording it) must start one reporter: the first to claim the
    // (runId, turn) marker drives; the other writes nothing more and holds.
    let claimed: boolean
    try {
      claimed = deps.store.claimOnce?.(run.slug, run.runId, `drive-claim-${turn}`) ?? true
    } catch (error) {
      deps.store.ledger(run.slug, { type: "drive-failed", turn, error: `the drive claim could not be taken (${why(error)})`, source: "tick" })
      return HOLD
    }
    if (!claimed) {
      log.push(`goal ${run.slug}: turn ${turn} is already being driven by another tick; holding`)
      return HOLD
    }
    let promptFile: string
    try {
      promptFile = deps.store.evidence(run.slug, run.runId, `drive-turn-${turn}`, { turn, tail, prompt: reason })
    } catch (error) {
      deps.store.ledger(run.slug, { type: "drive-failed", turn, error: `the prompt could not be written (${why(error)})`, source: "tick" })
      return HOLD
    }
    deps.store.ledger(run.slug, { type: "driving", driver: kind, terminal, turn, tail, chars: reason.length, source: "tick" })
    const started = (deps.drive ?? spawnDrive(deps.env ?? process.env))({ root: deps.root, slug: run.slug, runId: run.runId, turn, terminal, promptFile })
    if (!started.ok) {
      deps.store.ledger(run.slug, { type: "drive-failed", turn, error: started.error, source: "tick" })
      log.push(`goal ${run.slug}: the ${kind} driver for turn ${turn} did not start: ${started.error}`)
    } else log.push(`goal ${run.slug}: handed the ${tail} continuation for turn ${turn} to the ${kind} driver (${terminal}, reporter pid ${started.pid})`)
    return HOLD
  }
  // Never overwrite an unobserved run row; a refusal is a stated stop, logged here as well, and transition events are appended after the write.
  const write = (state: RunState, announce: LedgerInput[] = []): boolean => {
    // T339: a run already on disk exactly as this tick last wrote it is not written again.
    const outcome = deps.store.writeRun(state, { skipUnchanged: true })
    const written = !outcome || outcome.written
    announceAfterWrite((event) => deps.store.ledger(state.slug, event), written, announce)
    if (written) return true
    if (outcome.journalled)
      log.push(`refused to overwrite a newer run.json for ${state.slug}: this tick holds generation ${outcome.mine.revision}, disk is generation ${outcome.disk.revision} (${outcome.reason}); the disk bytes were left untouched and a stale-write receipt was journalled`)
    return false
  }
  // Outside a goal project print nothing; the canonical or the not-yet-migrated legacy store both count.
  let storeRoots: ReturnType<typeof resolveStoreRoots>
  try {
    storeRoots = resolveStoreRoots(deps.root)
  } catch (error) {
    log.push(`the goal-store configuration cannot be resolved (${why(error)}); holding`)
    return { stdout: HOLD, log, harness }
  }
  if (!existsSync(storeRoots.goals) && !existsSync(storeRoots.legacy.goals)) {
    log.push(`no ${[...new Set([storeRoots.legacy.goalsRel, storeRoots.goalsRel])].join(" or ")} directory; nothing to tick`)
    return { stdout: "", log, harness }
  }
  // T212: the session this Stop came from (the Stop payload's own id; never the model's word) selects the run.
  const session = payloadSession(deps.payload)
  const { live, unreadable, foreign, elsewhere, elsewhereRuns } = liveRun(deps.store, log, session, harness)
  for (const slug of foreign ?? []) log.push(`goal ${slug} is driven by OpenCode, which keeps its own record of the owner's approvals; not ticked`)
  if (!live && unreadable) {
    log.push("a run record could not be read; cannot rule out a live goal - holding")
    return { stdout: HOLD, log, harness }
  }
  if (!live) {
    if (elsewhere?.length) {
      log.push(
        session
          ? `no live goal in this session; live goal(s) bound to another session: ${elsewhere.join(", ")}. ${TAKE_OVER}`
          : `this Stop names no session, so it drives none of the live goals: ${elsewhere.join(", ")}`,
      )
      // T345: a run bound to a session that never stops must not be silently goal-less. The first Stop from another
      // session writes one ledger line per binding on the run naming its bound session and that no Stop from it has
      // arrived since the binding; only Stops tagged with the bound session count (an untagged pre-T345 turn does not),
      // and a run rebound after earlier turns is unseen again until its new session stops.
      for (const run of elsewhereRuns ?? []) {
        if (!run.bound) continue
        const events = deps.recentEvents?.(run.slug, 1000) ?? []
        const since = sinceBinding(events, run.runId)
        if (since.some((e) => (e.type === "turn" && e.kind === "tick" && e.boundSessionID === run.bound!.sessionID) || (e.type === "held" && e.runId === run.runId && e.boundSessionID === run.bound!.sessionID && e.boundAt === run.bound!.at))) continue
        const already = events.some((e) => e.type === "bound-unseen" && e.runId === run.runId && e.boundSessionID === run.bound!.sessionID && e.boundAt === run.bound!.at)
        if (already) continue
        const text = `goal ${run.slug} is bound to harness session ${run.bound.sessionID}, and no Stop from it has arrived; the Stop from ${session ?? "another session"} does not drive it`
        log.push(text)
        deps.store.ledger(run.slug, { type: "bound-unseen", runId: run.runId, boundSessionID: run.bound.sessionID, boundHarness: run.bound.harness, boundAt: run.bound.at, fromSessionID: session, turn: run.turn, text, source: "tick" })
      }
    } else log.push("no live goal here; nothing to tick")
    return { stdout: "", log, harness }
  }
  // T373: when goal.yaml diverged from the run's lock, use the exact locked snapshot (contract.yaml /
  // contract-<lock>.yaml) for the plan, tail note and verification, never the unlocked file. With a snapshot the
  // verification still receives the edited disk text so its lock check reports an INTEGRITY line. Without a snapshot a
  // diverged goal.yaml holds the tick with an integrity reason instead of rendering or verifying from the edited file.
  const readTickContract = (): { contract?: Contract; text: string; lock?: string; editedText?: string; integrity?: string } | undefined => {
    let disk: { contract?: Contract; text: string; lock?: string } | undefined
    let diskError: unknown
    try {
      disk = deps.store.readContract(live.slug)
    } catch (error) {
      diskError = error
    }
    if (disk?.contract && (disk.lock === undefined || disk.lock === live.lock)) return disk
    const diverged = Boolean(disk?.contract)
    try {
      const text = deps.store.lockedText?.(live.slug, live.runId, live.lock)
      if (text) {
        const parsed = parseContract(text, { slug: live.slug })
        if (parsed.contract && checkLockSettled(text, live.lock).ok) {
          return { contract: parsed.contract, text, ...(diverged ? { editedText: disk!.text } : {}) }
        }
      }
    } catch {
      // a torn or missing snapshot; a diverged disk goal.yaml is not a substitute
    }
    if (diverged) {
      return {
        text: disk!.text,
        integrity: "goal.yaml changed since the run started and no locked contract snapshot exists; holding without verifying. Restore goal.yaml to the locked contract, or amend it and confirm with /goal amend confirm.",
      }
    }
    if (diskError) throw diskError
    return disk
  }
  // T364: leave the budget stop intact until the owner resumes. Even capability checks can append ledger entries.
  let budgetWriterAlive = false
  if (live.status === "budget_limited") {
    // T370: a crash after the budget-stop run write and before the checkpoint, budget_limited or summary ledger
    // append leaves run.json budget_limited with one or more of those lines missing. The next Stop repairs exactly the
    // missing lines once, in their original order, without recording a turn, scanning the worktree or spawning git.
    // Round 3: recovery holds the lineage lock beside the run and re-reads the ledger inside it; two Stops after a
    // crash (or a Stop paused between reading the ledger and checking the pid) therefore repair once, never twice.
    if (deps.recentEvents) {
      const readEvents = () => deps.recentEvents!(live.slug, 1000) ?? []
      const missingOf = (events: Array<{ type: string; [key: string]: unknown }>) => {
        const started = events.findLastIndex((e) => e.type === "start" && e.runId === live.runId)
        const since = started === -1 ? events : events.slice(started + 1)
        const hasCheckpoint = since.some((e) => e.type === "progress" && e.source === "host" && e.kind === "budget_limited" && e.runId === live.runId && Number(e.turn) === live.turn)
        const hasBudgetLine = since.some((e) => e.type === "budget_limited")
        const hasSummary = since.some((e) => e.type === "summary" && e.status === "budget_limited" && Number(e.turn) === live.turn)
        return { hasCheckpoint, hasBudgetLine, hasSummary, missing: !hasCheckpoint || !hasBudgetLine || !hasSummary }
      }
      const first = missingOf(readEvents())
      if (first.missing) {
        const pidOf = deps.pid ?? process.pid
        if (!budgetStopWriterGone(live, now, pidOf)) {
          // T370 round 2: the tick that wrote run.json may still be in its CLEO probe and about to append the lines:
          // skip recovery so two Stops cannot write a second summary.
          budgetWriterAlive = true
          log.push(`the tick that wrote run.json for ${live.slug} is still alive (pid ${live.writtenBy?.pid}); not repairing the budget-stop ledger lines here`)
        } else {
          // Resolve optional linkage before taking the lock (await outside it), config fallback only.
          const cleo = await cleoFacts(deps.root, async () => ({ stdout: "", exit: 1 }), 1)
          const dir = existsSync(join(storeRoots.goals, live.slug, "run.json")) ? join(storeRoots.goals, live.slug) : join(storeRoots.legacy.goals, live.slug)
          const lockPath = join(dir, ".recovery.lock")
          const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`
          const until = Date.now() + 5_000
          let lock: { path: string; raw: string } | undefined
          for (;;) {
            try {
              lock = { path: lockPath, raw: claim(lockPath, token) }
              break
            } catch (error) {
              if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") break
              breakStale(lockPath)
              if (Date.now() >= until) break
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
            }
          }
          if (!lock) log.push(`could not acquire the budget-stop recovery lock for ${live.slug}; holding without repairing`)
          else {
            try {
              // Re-read inside the lock after the writer is gone: another Stop may have repaired or the writer may have
              // appended while this Stop was between its first read and the pid check.
              const events = readEvents()
              const current = missingOf(events)
              if (current.missing) {
                let read: { contract?: Contract; text: string } | undefined
                try {
                  read = readTickContract()
                } catch (error) {
                  log.push(`could not read the contract for ${live.slug} (${why(error)}); cannot recover the budget-stop ledger lines`)
                }
                if (read?.contract) {
                  const checkpoint = budgetCheckpoint(read.contract, live, deps.held?.(read.contract, live))
                  const ledgerEvents = [...events]
                  if (!current.hasCheckpoint) {
                    deps.store.ledger(live.slug, checkpoint)
                    ledgerEvents.push(checkpoint)
                    log.push(`recovered the missing host checkpoint line for ${live.slug} (turn ${live.turn})`)
                  }
                  if (!current.hasBudgetLine) {
                    deps.store.ledger(live.slug, { type: "budget_limited" })
                    ledgerEvents.push({ type: "budget_limited" })
                    log.push(`recovered the missing budget_limited line for ${live.slug} (turn ${live.turn})`)
                  }
                  if (!current.hasSummary) {
                    const summary = buildPostGoalSummary({
                      contract: read.contract,
                      state: live,
                      checkpoint,
                      ledgerEvents,
                      cleo,
                      scopeAudit: completionAudit(read.contract, live),
                      goalsRel: deps.store.relOf?.(live.slug) ?? storeRoots.goalsRel,
                    })
                    const file = deps.store.evidence(live.slug, live.runId, `summary-turn-${live.turn}-${Date.now()}`, summary)
                    deps.store.ledger(live.slug, { type: "summary", turn: live.turn, status: live.status, headline: summary.headline, file })
                    log.push(`recovered the missing budget-stop summary line for ${live.slug} (turn ${live.turn})`)
                  }
                }
              }
            } finally {
              removeIfSame(lock.path, lock.raw, token)
            }
          }
        }
      }
    }
  }
  // T370 round 2: while the tick that wrote run.json may still append the budget-stop lines, this Stop writes nothing at all.
  if (budgetWriterAlive) return { stdout: HOLD, log, harness }
  // T364/T367: a held run (paused, budget_limited, backstop_limited) leaves the Stop read-only: no turn, no worktree
  // scan, no git spawn. An unbound held run is bound to the session it records at that session's first Stop, once; a held
  // Stop from the bound session is recorded once per binding (a `held` line) when no turn or held line records it yet,
  // so after a rebind another session's Stop never logs a false bound-unseen line. Repeated held Stops write nothing.
  if (holdsStopReadOnly(live.status)) {
    const boundSession = live.bound?.sessionID
    if (session && !live.bound) {
      live.bound = { harness: live.harness?.name ?? identity.name, sessionID: session, at: now }
      const heldEvent: LedgerInput = { type: "held", runId: live.runId, boundSessionID: session, boundHarness: live.bound.harness, boundAt: live.bound.at, status: live.status, turn: live.turn, source: "tick" }
      if (!write(live, [{ type: "bound", harness: live.bound.harness, sessionID: session, runId: live.runId, source: "tick" }, heldEvent])) return { stdout: HOLD, log, harness }
      log.push(`goal ${live.slug} bound to harness session ${session}`)
    } else if (session && boundSession === session && deps.recentEvents) {
      const events = deps.recentEvents(live.slug, 1000) ?? []
      const since = sinceBinding(events, live.runId)
      const seen = since.some((e) => (e.type === "turn" && e.kind === "tick" && e.boundSessionID === boundSession) || (e.type === "held" && e.runId === live.runId && e.boundSessionID === boundSession && e.boundAt === live.bound!.at))
      if (!seen) deps.store.ledger(live.slug, { type: "held", runId: live.runId, boundSessionID: boundSession, boundHarness: live.bound!.harness, boundAt: live.bound!.at, status: live.status, turn: live.turn, source: "tick" })
    }
    log.push(`goal ${live.slug} is ${live.status}; holding without recording a turn`)
    return { stdout: HOLD, log, harness }
  }
  log.push(`harness ${identity.name}: ${identity.capabilities ? identity.capabilities.join(", ") : "capabilities not declared by the dispatcher"}`)
  // A run left `verifying` by a tick that died before its verdict goes back to `running`, with a verdict saying what
  // happened, once no tick could still be verifying; the claim was consumed, so the agent claims again. Only when the run's
  // last `verify-start` was written by a tick AND carries the run revision that tick recorded, matching run.json: an
  // owner's Verify in the server is left alone, whatever the run's producer or files say, and a forged ledger line cannot
  // reset it (T249). T212: the killed tick recorded its pid and its deadline at verify-start, so its run is recovered by
  // the next Stop of the session it is bound to as soon as that tick is gone (a kill, no handler ran), not only by age.
  const lastVerifyStart = deps.recentEvents?.(live.slug, 500).findLast((e) => e.type === "verify-start")
  // T249 review: a tick verification is bound by the verifying marker token written with the verifying run, so a later
  // claim write that only bumps run.json's revision does not break recovery; older/handcrafted runs without the marker
  // fall back to the tick-recorded revision matching run.json. A tick killed between writing run.json (the marker) and
  // appending verify-start leaves no matching line: the marker itself carries the pid and deadline, so its run is still
  // recovered once that tick is gone. In every case the T212 pid/deadline check applies.
  const marker = live.verifyTick
  let tickStart: Record<string, unknown> | undefined
  if (marker) {
    const line = lastVerifyStart?.by === "tick" && typeof lastVerifyStart.token === "string" && lastVerifyStart.token === marker.token ? lastVerifyStart : undefined
    tickStart = { ...(marker.pid !== undefined ? { pid: marker.pid } : {}), ...(marker.deadlineAt !== undefined ? { deadlineAt: marker.deadlineAt } : {}), ...(line ?? {}) }
  } else if (lastVerifyStart?.by === "tick" && typeof lastVerifyStart.revision === "number" && lastVerifyStart.revision === live.revision) {
    tickStart = lastVerifyStart
  }
  if (live.status === "verifying" && tickStart && verifyingTickGone(tickStart, now, live.updatedAt ?? 0, deps.pid ?? process.pid)) {
    const since = live.updatedAt ?? 0
    live.verifyTick = undefined
    setStatus(live, "running", "verification interrupted")
    live.verdict = {
      passed: false,
      lines: [VERIFY_INTERRUPTED],
      at: now,
      turn: live.turn,
    }
    log.push(`goal ${live.slug} was left verifying by an earlier tick; returned to running so it can be claimed again`)
    if (!write(live, [{ type: "verify-interrupted", turn: live.turn, since, killed: true }])) return { stdout: HOLD, log, harness }
  }

  // Review round 1: a Stop that finds a verification still in flight must not touch the run. Recording a turn here would
  // bump the revision, and the verifying tick's verdict would then be refused as a stale write. Hold without writing; the
  // tick that is verifying owns the run until its verdict lands (or its death is detected above).
  if (live.status === "verifying") {
    log.push(`goal ${live.slug} is verifying in another tick; holding without recording a turn`)
    return { stdout: HOLD, log, harness }
  }

  let read: { contract?: Contract; text: string; lock?: string; editedText?: string; integrity?: string } | undefined
  try {
    read = readTickContract()
  } catch (error) {
    log.push(`could not read the contract for ${live.slug} (${why(error)}); holding`)
    return { stdout: HOLD, log, harness }
  }
  if (read?.integrity) {
    log.push(`goal ${live.slug}: INTEGRITY: ${read.integrity}`)
    return { stdout: HOLD, log, harness }
  }
  if (!read?.contract) {
    log.push(`goal ${live.slug} has no readable contract; holding`)
    return { stdout: HOLD, log, harness }
  }
  const contract = read.contract

  // ── 0. SAY what this harness cannot give the goal: every unmet need, each said once per run, lock and capability, as a
  // structured report with the harness's name (T210). Keyed on the declared capability, never a harness name. What follows
  // depends on the need. An approval the worker cannot forge, unmet, holds the session here: a goal started where it could
  // run and continued by a Stop here cannot meet a human criterion honestly. A verifier unmet does not hold: the goal goes
  // on, and at verification the criterion's detail is this report (tickVerification hands it to verifyClaim). A continuation
  // unmet keeps its own refusal further down.
  // Review of #164: when the dispatcher declared nothing recognizable and the run records its own producer (Hermes and
  // Antigravity have no dispatcher value), the reports name that recorded harness, which is the one the owner can act on.
  const unmet = missingCapabilities(adapter, contract)
  const reporting = reportingAdapter(adapter, live.harness)
  // A Stop arrives many times for a held run; each reason is said once per run and lock.
  const said = (capability: string) => deps.recentEvents?.(live.slug, 1000).some((e) => e.type === "capability-unsupported" && e.runId === live.runId && e.lock === live.lock && e.capability === capability)
  for (const need of unmet) {
    const report = capabilityReport(reporting, need)
    if (!said(report.capability))
      deps.store.ledger(live.slug, { type: "capability-unsupported", runId: live.runId, lock: live.lock, harness: report.harness, harnessVersion: report.harnessVersion, capability: report.capability, neededBy: report.neededBy, remedy: report.remedy, text: report.text, source: "tick" })
    // The owner's approval is logged with the hold below; the log says every other need here.
    if (need.capability !== "humanApproval") log.push(`goal ${live.slug}: ${report.text}`)
  }
  const unapproved = unmet.find((need) => need.capability === "humanApproval")
  if (unapproved) {
    // Nothing is recorded, the run is left as it was, and the session is held.
    log.push(`goal ${live.slug}: not driven from ${identity.name} - ${capabilityReport(reporting, unapproved).text}`)
    return { stdout: HOLD, log, harness }
  }

  // T462: the verifier of the open claim is still at work. This Stop only waits for it: no turn is counted, no check is run again and
  // nothing is written. A driver that types into a terminal takes one prompt a turn, so there the Stop goes on as any other.
  const judging = live.round
  if (judging && live.status === "running" && live.claim?.at === judging.claimAt && judging.lock === live.lock && adapter.capabilities.continuation && adapter.continuation("verdict", "").kind === "stop-block") {
    const dir = roundsDir(deps.env ?? process.env)
    if (!(await awaitRound(dir, judging, 0))) {
      const done = await awaitRound(dir, judging, tickBudget(deadlineAt, clock, deadlineMs).remainingMs())
      log.push(`goal ${live.slug}: the verifier ${done ? "is done; the next Stop takes its verdict" : "is still judging the claim"}`)
      return { stdout: block("verdict", done ? doneText(live.slug) : pendingText(live.slug, judging), live), log, harness }
    }
  }

  // ── 1. RECORD the turn, through OCG's own store, in the adapter's own shape.
  const record = await recordTurn(live, contract, { fingerprint: deps.fingerprint ?? (() => undefined), ...(deps.payload ? { payload: deps.payload } : {}), ...(deps.readTranscriptFrom ? { readTranscriptFrom: deps.readTranscriptFrom } : {}), now })
  // ── 1a. DECLARE the harness that produced this run, once. CLEO's dispatcher
  // names it (`CLEO_HOOK_PROVIDER`); absent or unrecognised is `unknown`, never a
  // guess from the payload. A run already carries its producer, so it is never
  // renamed by a later tick. The identity comes from the same adapter that
  // produced the continuation, so the seam owns both.
  const recorded: LedgerInput[] = []
  // T397: a goal started through a command before any hook ran records `unknown`; the first Stop whose hook
  // declares a real harness (CLEO_HOOK_PROVIDER or AGY's ANTIGRAVITY_CONVERSATION_ID) names that producer, but
  // ONLY when the Stop payload names the run's session (present and equal to its binding, or binding it now). A
  // sessionless stop, or one from another session, never renames the producer. A run already carrying a real
  // producer is never renamed by a later tick.
  const sessionMatchesBinding = Boolean(session) && (!live.bound || live.bound.sessionID === session)
  const unknownProducer = live.harness?.name === "unknown"
  if (unknownProducer && identity.name !== "unknown" && sessionMatchesBinding) {
    const previous = live.harness?.name
    live.harness = identity
    if (live.bound && live.bound.harness === "unknown") live.bound = { ...live.bound, harness: identity.name }
    recorded.push({ type: "harness", name: identity.name, version: identity.version, capabilities: identity.capabilities, source: "tick", ...(previous ? { previous } : {}) })
    log.push(`recorded harness ${identity.name} from the Stop hook`)
  } else if (unknownProducer && identity.name !== "unknown") {
    log.push(`harness is recorded as unknown; not renaming it to ${identity.name} without this run's session in the Stop payload`)
  } else if (!live.harness) {
    // A legacy run has no producer recorded yet. A Stop with no session cannot take a harness name from the
    // environment (it may be another process's hook); it records `unknown`, and a later Stop that carries a
    // session can still name the producer through the unknown-producer upgrade above.
    const named: HarnessIdentity = session ? identity : { name: "unknown", version: null, capabilities: null }
    live.harness = named
    recorded.push({ type: "harness", name: named.name, version: named.version, capabilities: named.capabilities, source: "tick" })
    const detail =
      named.name !== "unknown"
        ? ""
        : identity.name !== "unknown"
          ? ` (no session in the Stop payload; did not take ${identity.name})`
          : " (no CLEO_HOOK_PROVIDER declared)"
    log.push(`recorded harness ${named.name}${detail}`)
  } else if (live.harness.name !== identity.name && identity.name !== "unknown") {
    log.push(`harness is already recorded as ${live.harness.name}; the dispatcher declared ${identity.name} - keeping the producer`)
  }
  // T212: bind the run to the harness session this Stop came from, once, when it carries none (a run started for a
  // recorded session was sealed at start; selection already leaves runs bound to other sessions out).
  if (session && !live.bound) {
    live.bound = { harness: live.harness?.name ?? identity.name, sessionID: session, at: now }
    recorded.push({ type: "bound", harness: live.bound.harness, sessionID: session, runId: live.runId, source: "tick" })
    log.push(`goal ${live.slug} bound to harness session ${session}`)
  }
  recorded.push({
    type: "turn",
    turn: live.turn,
    kind: "tick",
    ...(live.bound ? { boundSessionID: live.bound.sessionID } : {}),
    tools: live.turnFacts.tools,
    activity: live.turnFacts.tools > 0,
    changed: record.changed,
    progress: record.progress,
    noProgress: live.counters.noProgress,
  })
  // T433: written with a quiet turn and cleared with the answer to it (the decision's own write), so a kill in between shows at the next Stop.
  if (live.counters.noProgress > 0) live.unanswered = true
  if (!write(live, recorded)) return { stdout: HOLD, log, harness }
  live.unanswered = undefined
  log.push(`recorded turn ${record.turn} for ${live.slug} (${record.progress ? "progress" : "no progress"}${record.claimHonoured ? ", claim honoured" : ""})`)
  for (const gap of record.couldNotSee) log.push(`could not see ${gap}`)

  const folder = deps.store.relOf?.(live.slug) ?? storeRoots.goalsRel
  // T446: what comes after a step of another goal is not started before it; a goal with nothing else to do is not stalled.
  const held: Held = deps.held?.(contract, live) ?? new Map()
  settleWaits(contract, live, held)
  const nothing = nothingToStart(contract, live, held)
  if (nothing) live.counters.noProgress = 0
  // T452: a claim from before the wait was known is not verified: a check that happens to pass is no proof of a step that may not start.
  const waits = live.claim && claimHeld(contract, live, held)
  if (waits) {
    live.claim = undefined
    deps.store.ledger(live.slug, { type: "claim-refused", turn: live.turn, reason: waits, source: "tick" })
    log.push(`goal ${live.slug}: ${waits}`)
  }

  // ── 2. DECIDE, with the same pure function the OpenCode adapter uses.
  const signals: LoopSignals = {
    turn: "succeeded",
    ...(live.pending ? { pending: live.pending.kind } : {}),
    changed: record.changed,
    progressRecorded: record.progress,
    stepsChanged: false,
    activeStalled: false,
    // T289: a fingerprint that could not be taken is named, so a repo that stays over 64 MiB says why it stalls.
    // T444: a stall pause the owner's autonomy.on_stall: pause (or level: conservative) asks for waits for the owner; read only when it may pause.
    stallReason: `${live.counters.noProgress >= limits.stallTurns && ownerStall(read?.text) ? OWNER_STALL : ""}stalled: no change the host could see for ${live.counters.noProgress} turns${unseenFingerprint(record.couldNotSee)}. A progress note counts as well as a change (cleo-goal progress). To go on: cleo-goal resume ${live.slug}`,
    onStall: contract.autonomy.on_stall,
    budgetRatio: budgetUse(live, contract, now).ratio,
    backstop: false,
    cooldownMs: deps.cooldownMs ?? TICK_COOLDOWN_MS,
    now,
  }
  const action = decide(live, signals, limits)

  // ── 3. ACT. A harness that declares no continuation never gets a block: the goal is refused by name once and the run left as is (keyed on capability).
  // T401: a run started with a continuation driver is continued only by a Stop whose environment declares the same driver: the
  // start and the worker's Stop read different environments (CLEO_HOOK_PROVIDER, OCGOAL_CONTINUATION_DRIVER).
  const recordedDriver = live.harness?.continuationDriver
  const declared = declaredDriver(deps.env ?? process.env)
  // Only a real recorded harness carries a driver claim; an "unknown" producer (filled in at the first Stop) never mismatches.
  const driverMismatch =
    recordedDriver && live.harness?.name !== "unknown" && declared?.driver?.kind !== recordedDriver
      ? `goal ${live.slug} was started with the ${recordedDriver} continuation driver, but this Stop's environment ${declared?.driver ? `declares ${declared.driver.kind}` : declared?.error ? `declares one it cannot use (${declared.error})` : `declares none (${CONTINUATION_DRIVER_ENV} is unset)`}; not continuing. The worker's Stop environment must match the start's.`
      : undefined
  const canContinue = adapter.capabilities.continuation && !driverMismatch
  const refuse = (tail: TailKind): TickResult => {
    write(live)
    if (driverMismatch) {
      deps.store.ledger(live.slug, { type: "driver-mismatch", turn: live.turn, kind: tail, recorded: recordedDriver, declared: declared?.driver?.kind ?? null, ...(declared?.error ? { error: declared.error } : {}), text: driverMismatch, source: "tick" })
      log.push(driverMismatch)
      return { stdout: HOLD, log, harness }
    }
    const refusal = continuationRefusal(identity, live.slug, adapter.continuationError)
    deps.store.ledger(live.slug, { type: "continuation-unsupported", harness: refusal.harness, goal: refusal.goal, kind: tail, limit: refusal.limit, remedy: refusal.remedy, ...(refusal.driverError ? { driverError: refusal.driverError } : {}), source: "tick" })
    log.push(`goal ${live.slug}: decision ${tail}; not continuing - ${refusalLine(refusal)}`)
    return { stdout: HOLD, log, harness, refusal }
  }
  switch (action.kind) {
    case "verify": {
      if (!deps.verify) {
        log.push("a claim is pending but this tick cannot verify; holding")
        return { stdout: HOLD, log, harness }
      }
      const claim = live.claim
      live.claim = undefined
      // T462: a round of another claim or contract ends here. Were it still named while this Stop verifies, the next round would take itself for an old one.
      if (live.round && (live.round.claimAt !== claim?.at || live.round.lock !== live.lock)) {
        cancelRound(roundsDir(deps.env ?? process.env), live.round)
        live.round = undefined
      }
      setStatus(live, "verifying", "tick verification")
      // T212: `by: "tick"` lets a later tick tell its own dead verification from one still running elsewhere; the pid and
      // the deadline let the next Stop of this run's session recover it as soon as this tick is certainly gone.
      // T249: the run is written first, then verify-start records the revision of that verifying run.json and the
      // verifying marker token, so a later tick recovers only a verify-start matching this verification (a later claim
      // does not break it; a forged line cannot reset an owner Verify).
      const verifyToken = `${process.pid}:${now}:${Math.random().toString(36).slice(2)}`
      const pid = deps.pid ?? process.pid
      // T249 round 3: the marker also records the pid and deadline, so a tick killed between this run.json write and the
      // verify-start line is still recoverable by the next Stop.
      live.verifyTick = { token: verifyToken, at: now, pid, deadlineAt }
      if (!write(live)) return { stdout: HOLD, log, harness }
      deps.store.ledger(live.slug, { type: "verify-start", source: "claim", turn: live.turn, by: "tick", revision: live.revision, token: verifyToken, pid, deadlineAt })
      // T212: a stop signal while these checks run writes the interruption before this process dies, so the run is never
      // left verifying for want of a verdict (interruptVerifyingTick, called from the signal handler in cli/ocg.ts).
      // `stopped` keeps a tick whose signal handler let it continue (an in-process caller, not a dying process) from folding
      // an outcome over the interruption it just wrote.
      let stopped = false
      interrupting = () => {
        stopped = true
        live.verifyTick = undefined
        setStatus(live, "running", "verification interrupted")
        // T462: a verifier round goes on by itself, so its claim stays open for the next Stop.
        if (live.round) live.claim = claim
        else live.verdict = { passed: false, lines: [VERIFY_INTERRUPTED], at: now, turn: live.turn }
        write(live, [{ type: "verify-interrupted", turn: live.turn, since: now, killed: true, ...(live.round ? { round: live.round.id } : {}) }])
      }
      let outcome: VerifyOutcome
      try {
        // T212: the checks get only the time this tick has left, so a slow one fails by name instead of being cut off with the tick.
        // T373: with the locked snapshot contract, pass the diverged disk text so the lock check still reports INTEGRITY.
        outcome = await deps.verify(live, contract, read.editedText ?? read.text, { ...tickBudget(deadlineAt, clock, deadlineMs), ...(claim ? { claimAt: claim.at } : {}) })
      } finally {
        interrupting = undefined
      }
      if (stopped) return { stdout: HOLD, log, harness }
      live.verifyTick = undefined
      noteLockSkew(live, outcome.lockSkew, deps.store, "tick")
      // T462: the verifier needs longer than this Stop has. The claim stays open and the worker is told how to wait; the next Stop checks again and takes the verdict.
      if (outcome.pending && live.round && claim) {
        live.claim = claim
        setStatus(live, "running")
        live.counters.noProgress = 0
        if (!write(live, [{ type: "verify-pending", turn: live.turn, round: live.round.id, until: live.round.until }])) return { stdout: HOLD, log, harness }
        log.push(`goal ${live.slug}: the verifier is still judging the claim; the next Stop takes its verdict`)
        if (!canContinue) return refuse("verdict")
        return { stdout: block("verdict", pendingText(live.slug, live.round), live), log, harness }
      }
      const demoted = new Set((outcome.demotions ?? []).map((d) => d.criterion))
      for (const r of outcome.results) {
        const prev = live.criteria[r.id]
        // A human pass verification would not honour is retired to `unknown`, never kept as a pass or written as an owner `fail`.
        const refused = !r.pass && r.by === "human" && prev?.by === "human" && prev.status === "pass"
        const status = r.pass ? "pass" : refused ? "unknown" : r.by === "disputed" ? "disputed" : r.unjudged ? "unknown" : demoted.has(r.id) ? "stale" : "fail"
        live.criteria[r.id] = { status, by: r.by, at: now, detail: r.detail.slice(0, 600), rejections: prev?.rejections ?? 0, ...(r.evidence ? { evidence: r.evidence } : !r.pass && prev?.evidence ? { evidence: prev.evidence } : {}) }
      }
      live.verdict = { passed: outcome.passed, lines: outcome.lines.slice(0, 20), at: now, turn: live.turn }
      deps.store.evidence(live.slug, live.runId, `verify-tick-${live.turn}`, outcome)
      // A disputed outcome still stops for the owner instead of folding into a fail.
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
      // T462: each round costs model use, so the same obstacle is not paid for again and again.
      if (outcome.void) live.counters.voids = (live.counters.voids ?? 0) + 1
      else if (!outcome.results.some((r) => r.unjudged)) live.counters.voids = undefined
      if (outcome.void && live.counters.voids! >= VOID_ROUNDS) {
        setStatus(live, "paused", `no verdict could count, ${live.counters.voids} times in a row: ${outcome.void}`)
        if (!write(live, [{ type: "paused", reason: live.reason }])) return { stdout: HOLD, log, harness }
        log.push(`goal ${live.slug} paused: ${live.reason}`)
        if (!canContinue) return { stdout: HOLD, log, harness }
        return { stdout: block("verdict", voidText(live.slug, live.reason!), live), log, harness }
      }
      // Not proven: keep the run going and hand the agent the verdict.
      setStatus(live, "running")
      if (!write(live)) return { stdout: HOLD, log, harness }
      log.push(`goal ${live.slug} did not pass verification: ${outcome.lines.slice(0, 2).join(" ").slice(0, 200)}`)
      if (!canContinue) return refuse("verdict")
      return { stdout: block("verdict", clipTailNote(renderTailNote(live, contract, "verdict", now, folder, adapter.capabilities, held), REASON_CAP), live), log, harness }
    }
    case "admit":
    case "schedule": {
      const tail = continuationTail(action)!
      if (!canContinue) return refuse(tail)
      if (nothing && tail !== "wrapup") {
        const wait = restForOrder(live, held, now)
        if (!write(live, [waitLine(wait, { source: "order", evaluator: "detached", mirror: false })])) return { stdout: HOLD, log, harness }
        log.push(`goal ${live.slug}: ${heldLine(held)}; nothing else is open, so it rests until ${new Date(wait.until).toISOString()}. Once that is done: cleo-goal takeover ${live.slug}`)
        return { stdout: HOLD, log, harness, rests: true }
      }
      live.orderRest = undefined
      // T443: a Stop hook cannot wait before it answers either, so a goal_wait timer drove the session turn after turn until its time
      // had come. Now the session may end: the goal waits, and the evaluator every timer has sets it running again when the time is up.
      const asked = live.wait
      if (action.kind === "schedule" && action.waiting && isExternalWait(asked) && asked.kind === "timer" && (waitUntil(asked) ?? 0) > now) {
        applyWait(live, asked, now)
        // The turn that asked for the wait did what it meant to: it is no quiet turn towards a stall.
        live.counters.noProgress = Math.max(0, live.counters.noProgress - 1)
        if (!write(live, [waitLine(asked, { source: "goal_wait", evaluator: "detached", mirror: false })])) return { stdout: HOLD, log, harness }
        log.push(`goal ${live.slug}: it waits as its worker asked until ${new Date(waitUntil(asked)!).toISOString()} (${asked.reason}); the session may end, and the goal runs again then`)
        return { stdout: HOLD, log, harness, rests: true }
      }
      // T441: a Stop hook cannot wait before it answers, so the delay of an unblock turn was never kept and a goal nobody could unblock
      // drove its session without end. After a few tries a turn that changed nothing lets the session end and the goal waits, for longer
      // each time; the evaluator every timer has sets it running again.
      const tries = live.blocker?.unblocks ?? 0
      if (tail === "unblock" && live.blocker && tries >= UNBLOCK_TRIES && !record.changed) {
        const until = now + restDelay(tries)
        const wait = timerWait(live, until, `blocked on "${live.blocker.key}": ${live.blocker.reason}`.slice(0, 300), now)
        live.blocker = { ...live.blocker, unblocks: tries + 1, rest: wait.waitId }
        applyWait(live, wait, now)
        if (!write(live, [waitLine(wait, { source: "blocker", evaluator: "detached", mirror: false, key: live.blocker.key, attempt: tries + 1 })])) return { stdout: HOLD, log, harness }
        log.push(`goal ${live.slug}: ${tries} unblock turns did not remove "${live.blocker.key}"; it rests until ${new Date(until).toISOString()}. When the blocker is gone: cleo-goal unblock`)
        return { stdout: HOLD, log, harness, rests: true }
      }
      // T351: a wrap-up admission marks the run so the next Stop can stop it (the in-process adapter does the same in
      // turn-application). Without this flag every Stop admitted another wrap-up turn and run.json kept wrapup: false.
      const wrapup = tail === "wrapup"
      if (wrapup) live.wrapup = true
      const events: LedgerInput[] = []
      if (wrapup) events.push({ type: "wrapup", ratio: budgetUse(live, contract, now).ratio, backstop: false })
      // T407: a Stop-tick harness's unblock turn counts the attempt (backoff reads it) and journals it, exactly as the
      // in-process engine does; the goal stays live, and a blocked run never stops here.
      if (tail === "unblock" && live.blocker) {
        const attempt = (live.blocker.unblocks ?? 0) + 1
        live.blocker = { ...live.blocker, unblocks: attempt }
        events.push({ type: "unblock", turn: live.turn, key: live.blocker.key, count: live.blocker.count, attempt, delayMs: action.kind === "schedule" ? action.delayMs : 0 })
      }
      if (!write(live, events)) return { stdout: HOLD, log, harness }
      if (tail === "unblock" && live.blocker && live.blocker.unblocks === 1) {
        const asked = await tickUnblockRequest(deps, live, contract, live.blocker)
        deps.store.ledger(live.slug, asked)
        log.push(`goal ${live.slug}: unblock peer request ${asked.type === "unblock-peer-requested" ? `sent (${String(asked.messageId)})` : `not sent (${asked.type})`}`)
      }
      const reason = clipTailNote(renderTailNote(live, contract, tail, now, folder, adapter.capabilities, held), REASON_CAP)
      log.push(`goal ${live.slug}: decision ${action.kind}; continuing with the ${tail} continuation (${reason.length} chars)`)
      return { stdout: block(tail, reason, live), log, harness }
    }
    default: {
      // T354: a budget stop has the same receipts as the OpenCode engine: the budget_limited ledger line and a
      // post-goal summary whose findings name the budget stop (summary evidence + ledger line, after the run write).
      if (action.kind === "stop") setStatus(live, action.status, action.reason)
      // T365: announce host progress only if this stop wins the run write. Keep the worker's own progress unchanged.
      const checkpoint = action.kind === "stop" && action.status === "budget_limited" ? budgetCheckpoint(contract, live, held) : undefined
      if (!write(live, checkpoint ? [checkpoint, { type: "budget_limited" }] : [])) return { stdout: HOLD, log, harness }
      if (checkpoint) {
        const events = [...(deps.recentEvents?.(live.slug, 200) ?? [])]
        if (!events.some((e) => e.type === "budget_limited")) events.push({ type: "budget_limited" })
        // T361: the CLEO linkage probe must leave room to write the summary before the dispatcher's deadline: bound it
        // by the remaining Stop time after the write margin (and never above the probe's own 2.5 s default). runShell
        // raises any timeout under 1 s to its 1 s floor, so below 1 s skip the spawn (T361 round 2) and still read
        // .cleo/project-context.json through cleoFacts' config fallback.
        const probeAt = clock()
        const remainingMs = Math.max(0, deadlineAt - probeAt)
        const probeMs = Math.max(0, Math.min(2_500, deadlineAt - TICK_WRITE_MARGIN_MS - probeAt))
        const reserveMs = Math.max(0, remainingMs - probeMs)
        const runProbe = probeMs >= 1_000
        deps.onBudgetProbe?.({ remainingMs, probeMs, reserveMs, spawned: runProbe })
        const cleo = await cleoFacts(
          deps.root,
          runProbe ? tickCleoRunner(deps.root, deps.env) : async () => ({ stdout: "", exit: 1 }),
          runProbe ? probeMs : 1,
        )
        const summary = buildPostGoalSummary({
          contract,
          state: live,
          checkpoint,
          ledgerEvents: events,
          cleo,
          scopeAudit: completionAudit(contract, live),
          goalsRel: folder,
        })
        const file = deps.store.evidence(live.slug, live.runId, `summary-turn-${live.turn}-${Date.now()}`, summary)
        if (!write(live, [{ type: "summary", turn: live.turn, status: live.status, headline: summary.headline, file }])) return { stdout: HOLD, log, harness }
      }
      log.push(`goal ${live.slug}: decision ${action.kind}${action.kind === "stop" ? ` (${action.code})` : ""}; holding the session`)
      return { stdout: HOLD, log, harness }
    }
  }
}
