// The Stop-hook tick shared by `ocg tick` and the in-process export @cleocode/goal/tick that CLEO's Stop
// dispatcher calls instead of spawning the bin. It returns the stdout bytes the bin prints and hands each
// stderr line to a log callback as it happens, so a tick killed at its deadline has said what it did. It
// never writes to a stream, reads stdin or exits, and takes the project root and environment as arguments:
// nothing on this path reads process.cwd() or process.env past the export's default. The verification it
// runs is built beside it (src/cli/tick-verification.ts), where a test can drive it. The library installs no
// signal handlers and never ends its host (T210, review of #164 round 2: the bin `ocg tick` installs the stop
// handler that ends the rounds it started; a host calling this in-process keeps its own listeners and lives on).
import { realpathSync } from "node:fs"
import { resolve } from "node:path"
import type { CleoReader } from "../engine/cleo-rollup"
import { finishMove } from "./move"
import { hintOnChange } from "./store-hint"
import { resetContractProvider } from "../contract/provider"
import { reviveWaits } from "../engine/goal-wait"
import { heldSteps } from "../engine/prerequisites"
import { Store } from "../engine/store"
import { tick as engineTick, TICK_LIMITS, TICK_WRITE_MARGIN_MS, tickDeadlineAt } from "../engine/tick"
import { readTranscriptFrom } from "../engine/tick-record"
import { measuredFingerprint, type ProbeSlot } from "../util/git"
import { why } from "../util/why"
import { VERIFIER_CHILD_ENV } from "../verify/runner"
import { tickVerification } from "./tick-verification"

export type { CleoReader, CleoTaskRecord, CleoEvidenceAtom, CleoSagaMember, CleoSagaCounts } from "../engine/cleo-rollup"

/**
 * Tick options. projectRoot is where the bin would run; env is the dispatcher's environment (CLEO_HOOK_PROVIDER,
 * CLEO_GOAL_TICK_DEADLINE_MS, CLEO_GOAL_TICK_TIMEOUT_MS, SHELL, CI and the checks' environment), default process.env,
 * read and never changed. cleo is readStatus's CleoReader: the tick reads nothing from CLEO, so it is accepted for one
 * call shape and any CLEO read goes through it. A CLEO-routed sign-off (T278) is re-verified through the cleo CLI
 * (`OCGOAL_CLEO_BIN`), not through that reader (src/engine/human-decision.ts).
 */
export type TickOptions = {
  projectRoot: string
  env?: Readonly<Record<string, string | undefined>>
  cleo?: CleoReader
  /** Each line the bin writes to stderr, as it happens; default dropped. */
  log?: (line: string) => void
}
/** Recovery for dead detached wait evaluators, for tests to replace; not part of the published options. */
type TickSeams = { revive?: typeof reviveWaits }

/** What one tick prints on stdout, exactly (empty when no goal is live), and its exit code; its stderr lines went to log. */
export type TickOutput = { stdout: string; exit: 0 }

/** T352: when worktree reads must stop starting. A share of the remaining deadline, except the would-pause 3/4 read:
 *  that is capped at deadline minus TICK_WRITE_MARGIN_MS so the in-flight reads and the run/ledger writes fit inside the
 *  Stop deadline, but never below a quarter of the remaining time. */
export function worktreeReadDeadline(now: number, deadlineAt: number, share: number): number {
  const remaining = Math.max(0, deadlineAt - now)
  if (share < 3 / 4) return now + remaining * share
  const capped = Math.min(remaining * 3 / 4, remaining - TICK_WRITE_MARGIN_MS)
  return now + Math.max(remaining / 4, capped)
}

/** T346: the real path of the run's bound workspace, read first by the fingerprint; none when unbound or unresolvable. */
function workspaceOf(store: Store, slug: string, root: string): string[] {
  try {
    const workspace = store.readContract(slug)?.contract?.workspace
    return workspace ? [realpathSync(resolve(root, workspace))] : []
  } catch {
    return []
  }
}

/** One Stop tick for projectRoot; origin is the deadline's clock when the dispatcher states none (the bin's process start, or the call's entry). */
export async function runTick(stdinJson: string, { projectRoot, env = process.env, log = () => {}, revive = reviveWaits }: TickOptions & TickSeams, origin = Date.now()): Promise<TickOutput> {
  // T210: a Stop hook that fires inside a headless verifier round (`claude -p`, `codex exec`) reaches this code with the
  // round's environment, which carries OCGOAL_VERIFIER_CHILD=1. It must start no nested tick: the outer tick still holds the
  // run in `verifying`, and a second writer here would turn the outer tick's own completion into a refused stale write.
  if (env[VERIFIER_CHILD_ENV] === "1") {
    log(`ocg tick: this Stop fired inside a verifier round (${VERIFIER_CHILD_ENV}=1); nothing to tick`)
    return { stdout: "", exit: 0 }
  }
  // A fresh bin starts on the bundled contract copy; so does every call here (T272).
  resetContractProvider()
  if (stdinJson.trim()) log(`ocg tick: received ${stdinJson.length} bytes of Stop payload`)
  // T210 (review of #164 round 2): no signal handlers are installed here. The in-process export answers a host that may hold
  // its own listeners; the bin (`ocg tick`) installs the stop handler (endRoundsOnSignal) that ends the rounds it started and
  // ends the bin as the signal asked. A SIGKILL needs no handler: each round's watchdog watches for its parent.
  try {
    const root = projectRoot
    const store = new Store(root, undefined, { log, contract: { projectRoot: root, onWarning: (message) => log(`ocg tick: goal.yaml warning: ${message}`) } })
    hintOnChange(store, env)
    // T430: a split or combine killed after its decision is finished before anything is read, so no goal is driven half moved.
    try {
      const moved = finishMove(store, root)
      if (moved) log(`ocg tick: ${moved.ok ? "finished a split or combine that was stopped half way" : moved.reason}`)
    } catch (error) {
      log(`ocg tick: a split or combine that was stopped half way could not be finished (${why(error)})`)
    }
    try {
      for (const revived of revive(store, { ...env })) {
        if (revived.result === "failed") log(`ocg tick: could not revive ${revived.slug}/${revived.waitId}/${revived.generation}: ${revived.reason}`)
      }
    } catch (error) {
      log(`ocg tick: wait revival failed (${why(error)}); continuing the tick`)
    }
    const deadlineAt = tickDeadlineAt(env, origin)
    // T346/T349: linked worktree reads stop starting an eighth of the way to the deadline on a normal turn (well under a quarter,
    // leaving the rest to the checks; the workspace is always read), and three quarters on a turn that could pause the run as
    // stalled, so that pause rests on a full reading wherever one fits.
    const readsBy = (share: number) => worktreeReadDeadline(Date.now(), deadlineAt, share)
    const result = await engineTick({
      root,
      store,
      env,
      held: (contract, run) => heldSteps(store, contract, run),
      // T339: only the tick's advance check may answer from the stat probe; T342: it is kept in the run's probe.json, so a fresh
      // process reads it, and only while the run's fingerprint is the one it was taken with.
      fingerprint: async (run) => {
        const slot: ProbeSlot = { ...store.readProbe(run.slug, run.runId), fingerprint: run.fingerprint, turn: run.turn }
        const before = { probe: slot.probe, unsupported: slot.unsupported }
        const kept = store.readTreeCache(run.slug, run.runId)
        let reading: { cached: string[]; unread: string[]; moved: string[] } = { cached: [], unread: [], moved: [] }
        const lastBeforeStall = (run.counters.noProgress ?? 0) >= TICK_LIMITS.stallTurns - 1 && !run.claim
        const fp = await measuredFingerprint(root, env, {
          probe: slot,
          deadlineAt: readsBy(lastBeforeStall ? 3 / 4 : 1 / 8),
          first: workspaceOf(store, run.slug, root),
          cache: kept.trees,
          onReading: (read) => {
            reading = read
          },
        })
        store.keepProbe(run.slug, before, slot, run.runId)
        const partial = reading.cached.length + reading.unread.length > 0
        // A known fingerprint decides by itself; a move counts only when a never-read worktree leaves it unknown.
        const moved = fp === undefined && reading.moved.length > 0
        if (partial)
          log(`ocg tick: ${reading.cached.length + reading.unread.length} linked worktree(s) not read before the fingerprint budget ran out (${reading.cached.length} answered from their last read, ${reading.unread.length} never read); the next tick reads them first${moved ? `; ${reading.moved.length} read changed since their last read (progress)` : ""}`)
        // T346: a moved fingerprint, or a tree read this turn that moved while the fingerprint is unknown, is progress. A partial reading with no move is a stall turn only when every tree was read
        // since the last progress or stall turn (a fresh rotation each), so no stall rests on an old read; when every tree fits in one
        // tick that is every turn, as on main.
        const changed = moved || (fp !== undefined && fp !== run.fingerprint)
        const confirmed = partial && fp !== undefined && Object.values(kept.trees).every((tree) => tree.at > kept.since)
        if (changed || !partial || confirmed) kept.since = Date.now()
        store.keepTreeCache(run.slug, kept, run.runId)
        return { fingerprint: fp, partial, confirmed, moved }
      },
      payload: stdinJson,
      // T212: the dispatcher's deadline, counted from origin when it states none.
      deadlineAt,
      // T212: lets the tick tell a verification an earlier tick left dead from one still running elsewhere.
      recentEvents: (slug, n) => store.recent(slug, n),
      // T270: only the bytes appended since the run's stored cursor are parsed.
      readTranscriptFrom,
      // The host checks, a word routed through CLEO, and where the harness runs one the verifier round: the wiring lives beside this file.
      verify: tickVerification({ root, env, log, store }),
    })
    for (const line of result.log) log(line) // logs ONLY on stderr
    // T441: the rest was written just now; the reviver starts the process that ends it, as it does for one that died.
    if (result.rests)
      for (const started of revive(store, { ...env })) if (started.result === "failed") log(`ocg tick: ${started.slug} rests, but nothing will end the rest by itself: ${started.reason}`)
    return { stdout: result.stdout ? `${result.stdout}\n` : "", exit: 0 } // JSON ONLY on stdout
  } catch (error) {
    // A crash is never the answer. Empty stdout means "no live goal" to the
    // dispatcher, which would silently drop the run; holding keeps the session
    // alive and the reason goes to stderr where it belongs. The store is built
    // inside this try too: an unreadable goal-store config is a hold, not a crash.
    log(`ocg tick: failed (${why(error)}); holding the session`)
    return { stdout: `${JSON.stringify({ final: false })}\n`, exit: 0 }
  }
}

/** The exact stdout `ocg tick` prints for this Stop JSON ("" when no goal is live); never throws for a tick failure, that is the bin's {"final":false}. */
export async function tick(stdinJson: string, opts: TickOptions): Promise<string> {
  return (await runTick(stdinJson, opts)).stdout
}
