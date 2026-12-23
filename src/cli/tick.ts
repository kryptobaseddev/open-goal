// The Stop-hook tick shared by `ocg tick` and the in-process export @cleocode/goal/tick that CLEO's Stop
// dispatcher calls instead of spawning the bin. It returns the stdout bytes the bin prints and hands each
// stderr line to a log callback as it happens, so a tick killed at its deadline has said what it did. It
// never writes to a stream, reads stdin or exits, and takes the project root and environment as arguments:
// nothing on this path reads process.cwd() or process.env past the export's default.
import type { CleoReader } from "../engine/cleo-rollup"
import { coreLockProvider, resetContractProvider } from "../contract/provider"
import { HUMAN_DECISION_TIMEOUT_MS, humanDecisionRequest, verifyHumanDecision } from "../engine/human-decision"
import { hasWriteGuard, tickAdapter } from "../engine/harness"
import { lockProviderOf } from "../engine/locked-contract"
import { Store } from "../engine/store"
import { tick as engineTick, tickDeadlineAt } from "../engine/tick"
import { readTranscriptFrom } from "../engine/tick-record"
import { boundedShell, runShell } from "../util/shell"
import { measuredFingerprint } from "../util/git"
import { why } from "../util/why"
import { verifyClaim } from "../verify/pipeline"
import { cleoRunner } from "./cleo-runner"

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

/** What one tick prints on stdout, exactly (empty when no goal is live), and its exit code; its stderr lines went to log. */
export type TickOutput = { stdout: string; exit: 0 }

/** One Stop tick for projectRoot; origin is the deadline's clock when the dispatcher states none (the bin's process start, or the call's entry). */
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
      // T339: only the tick's advance check may answer from the stat probe.
      fingerprint: () => measuredFingerprint(root, env, { probe: true }),
      payload: stdinJson,
      // T212: the dispatcher's deadline, counted from origin when it states none.
      deadlineAt: tickDeadlineAt(env, origin),
      // T212: lets the tick tell a verification an earlier tick left dead from one still running elsewhere.
      recentEvents: (slug, n) => store.recent(slug, n),
      // T270: only the bytes appended since the run's stored cursor are parsed.
      readTranscriptFrom,
      // Host checks only, each with the time left before the dispatcher's kill; the tick has no journaled approval or write guard, so no human pass counts.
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
          // T278: a word routed through CLEO (`ocg approve`) is honoured only after the decision re-verifies through
          // the cleo CLI. The tick has no host session list and never reports the lineage incomplete, so the lineage
          // is the run record's own and the accepted-agent check (OCGOAL_DECIDER_AGENTS, from the dispatcher's
          // environment) is the only guard against a subagent the worker spawned whose session no record names.
          // T335: the tick's children are workers, and each inherited its environment, so a stored decision recorded
          // under the tick's own CLEO_AGENT_ID or CLEO_SESSION_ID is refused, naming the variable. The engine applies
          // the same rule to its own environment; the bin does not, since it runs in the caller's shell. The request
          // is built by humanDecisionRequest from the run record and `env`, the tick's own environment, and nothing else.
          decision: ({ decisionId, act, criterion }) =>
            verifyHumanDecision(cleoRunner(env.OCGOAL_CLEO_BIN ?? "cleo", HUMAN_DECISION_TIMEOUT_MS, root), humanDecisionRequest(state, env, { decisionId, act, criterion }), HUMAN_DECISION_TIMEOUT_MS),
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

/** The exact stdout `ocg tick` prints for this Stop JSON ("" when no goal is live); never throws for a tick failure, that is the bin's {"final":false}. */
export async function tick(stdinJson: string, opts: TickOptions): Promise<string> {
  return (await runTick(stdinJson, opts)).stdout
}
