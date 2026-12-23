// The verification the Stop tick runs (src/cli/tick.ts runTick): host checks only, each with the time left before the
// dispatcher's kill, and a word routed through CLEO re-verified through the cleo CLI. It is built here, apart from
// runTick, so a test can drive this very wiring with a harness adapter that declares humanApproval. No dispatched harness
// declares it, so runTick itself holds every Stop for a run whose contract has a kind:human criterion before any
// verification (src/engine/tick.ts, step 0), and the decision port below is otherwise never reached with a stored decision
// (test/unit/tick-decision-call-site.test.ts).
import { coreLockProvider } from "../contract/provider"
import { HUMAN_DECISION_TIMEOUT_MS, humanDecisionRequest, verifyHumanDecision } from "../engine/human-decision"
import { hasWriteGuard, tickAdapter } from "../engine/harness"
import { lockProviderOf } from "../engine/locked-contract"
import type { Store } from "../engine/store"
import type { TickDeps } from "../engine/tick"
import { boundedShell, runShell } from "../util/shell"
import { verifyClaim } from "../verify/pipeline"
import { cleoRunner } from "./cleo-runner"

/**
 * The tick's verification for one project: `env` is the tick's own environment (the dispatcher's) and `store` the store
 * it runs on, both exactly as runTick holds them.
 */
export function tickVerification({
  root,
  env,
  log,
  store,
}: {
  root: string
  env: Readonly<Record<string, string | undefined>>
  log: (line: string) => void
  store: Store
}): NonNullable<TickDeps["verify"]> {
  const shellHost = { env, log }
  // Host checks only, each with the time left before the dispatcher's kill; the tick has no journaled approval or write guard, so no human pass counts.
  return (state, contract, contractText, budget) =>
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
    })
}
