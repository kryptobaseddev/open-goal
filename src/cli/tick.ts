// T307: the Stop-hook tick as one function, shared by `ocg tick` and the
// in-process export @cleocode/goal/tick (dist/tick.js) that CLEO's Stop
// dispatcher calls instead of spawning the bin. It RETURNS the stdout bytes the
// bin prints and hands each stderr line to a log callback as it happens (the
// bin writes each at once, so a tick killed at its deadline has said what it
// did). It never writes to a stream, never reads stdin, never exits, and takes
// the project root and the environment as arguments, so nothing on this path
// reads process.cwd() or process.env past the export's default: the checks
// and git run in the passed environment.
import type { CleoReader } from "../engine/cleo-rollup"
import { coreLockProvider, resetContractProvider } from "../contract/provider"
import { hasWriteGuard, tickAdapter } from "../engine/harness"
import { lockProviderOf } from "../engine/locked-contract"
import { Store } from "../engine/store"
import { tick as engineTick, tickDeadlineAt } from "../engine/tick"
import { readTranscriptFrom } from "../engine/tick-record"
import { boundedShell, runShell } from "../util/shell"
import { measuredFingerprint } from "../util/git"
import { why } from "../util/why"
import { verifyClaim } from "../verify/pipeline"

export type { CleoReader, CleoTaskRecord, CleoEvidenceAtom, CleoSagaMember, CleoSagaCounts } from "../engine/cleo-rollup"

/**
 * T307: tick options. projectRoot is the directory the bin would run in; env is
 * the dispatcher's environment (CLEO_HOOK_PROVIDER, CLEO_GOAL_TICK_DEADLINE_MS,
 * CLEO_GOAL_TICK_TIMEOUT_MS, SHELL, CI and the checks' environment), default
 * process.env as readStatus does; it is read, never changed. cleo is the same
 * typed CleoReader readStatus takes: the tick reads nothing from CLEO today, so
 * it is accepted for one call shape and any future CLEO read goes through it.
 */
export type TickOptions = {
  projectRoot: string
  env?: Readonly<Record<string, string | undefined>>
  cleo?: CleoReader
  /** Each line the bin writes to stderr, as it happens; default dropped. */
  log?: (line: string) => void
}

/** What one tick prints on stdout, exactly (empty when no goal is live), and its exit code; its stderr lines went to log. */
export type TickOutput = { stdout: string; exit: 0 }

/**
 * T307: one Stop tick for projectRoot, the shared body of `ocg tick`. origin is
 * the clock the deadline counts from when the dispatcher states none: the bin's
 * process start (its module load and stdin read ran on the dispatcher's clock),
 * or the call's own entry in-process.
 */
export async function runTick(stdinJson: string, { projectRoot, env = process.env, log = () => {} }: TickOptions, origin = Date.now()): Promise<TickOutput> {
  const shellHost = { env, log }
  // A fresh bin starts on the bundled contract copy; so does every call here (T272).
  resetContractProvider()
  if (stdinJson.trim()) log(`ocg tick: received ${stdinJson.length} bytes of Stop payload`)
  const result = await (async () => {
    const root = projectRoot
    const store = new Store(root, undefined, { log, contract: { projectRoot: root, onWarning: (message) => log(`ocg tick: goal.yaml warning: ${message}`) } })
    return engineTick({
      root,
      store,
      env,
      fingerprint: () => measuredFingerprint(root, env),
      payload: stdinJson,
      // T212: the dispatcher's deadline, counted from origin when it states none.
      deadlineAt: tickDeadlineAt(env, origin),
      // T212: lets the tick tell a verification an earlier tick left dead from one still running elsewhere.
      recentEvents: (slug, n) => store.recent(slug, n),
      // T270: only the bytes appended since the run's stored cursor are parsed.
      readTranscriptFrom,
      // Host checks only: a contract that asks for the independent verifier child is
      // the adapter's mechanism, and the tick does not claim to run one.
      // T212: each check gets only the time this tick has left before the dispatcher kills it.
      // T214: a recorded human pass counts only with the approval the engine journaled for it, and only behind a write guard.
      // The tick has none, whatever a run's record says about its producer.
      verify: (state, contract, contractText, budget) =>
        verifyClaim(contract, state, {
          root,
          contractText,
          shell: boundedShell((command, cwd, seconds, extraEnv) => runShell(command, cwd, seconds, extraEnv, shellHost), budget.remainingMs),
          ledger: () => store.all(state.slug),
          guarded: hasWriteGuard(tickAdapter(env).identity()),
          lockProvider: () => lockProviderOf(store, state),
          // T307: a lock re-check needs only core's lockOf; core never parses here.
          loadCore: () => coreLockProvider(log),
          env,
        }),
    })
  })().catch((error: unknown) => {
    // A crash is never the answer. Empty stdout means "no live goal" to the
    // dispatcher, which would silently drop the run; holding keeps the session
    // alive and the reason goes to stderr where it belongs.
    log(`ocg tick: failed (${why(error)}); holding the session`)
    return { stdout: JSON.stringify({ final: false }), log: [] as string[] }
  })
  for (const line of result.log) log(line) // logs ONLY on stderr
  return { stdout: result.stdout ? `${result.stdout}\n` : "", exit: 0 } // JSON ONLY on stdout
}

/**
 * T307: the exact stdout `ocg tick` prints for this Stop JSON, project and
 * environment (newline included; "" when no goal is live), computed in-process.
 * Never throws for a tick failure: that is the bin's hold, {"final":false}.
 */
export async function tick(stdinJson: string, opts: TickOptions): Promise<string> {
  return (await runTick(stdinJson, opts)).stdout
}
