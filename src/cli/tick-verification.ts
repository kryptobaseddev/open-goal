// The verification the Stop tick runs (src/cli/tick.ts runTick): the host checks, each with the time left before the
// dispatcher's kill; a word routed through CLEO re-verified through the cleo CLI; and, where the declared harness runs one
// (Claude Code, Codex; T210), the independent verifier as a detached read-only round. It is built here, apart from runTick,
// so a test can drive this very wiring with a harness adapter and a stub CLI. No dispatched harness declares humanApproval,
// so runTick itself holds every Stop for a run whose contract has a kind:human criterion before any verification
// (src/engine/tick.ts, step 0), and the decision port below is otherwise never reached with a stored decision
// (test/unit/tick-decision-call-site.test.ts).
import { isAbsolute, relative, resolve } from "node:path"
import { coreLockProvider } from "../contract/provider"
import { capabilityReport, missingCapabilities, reportingAdapter } from "../engine/capabilities"
import { HUMAN_DECISION_TIMEOUT_MS, humanDecisionRequest, verifyHumanDecision } from "../engine/human-decision"
import { hasWriteGuard, tickAdapter } from "../engine/harness"
import { lockProviderOf } from "../engine/locked-contract"
import type { RunState } from "../engine/state"
import type { Store } from "../engine/store"
import type { TickBudget, TickDeps } from "../engine/tick"
import { boundedShell, runShell } from "../util/shell"
import { gitDigest } from "../util/git"
import { verifyClaim, type VerifierRun } from "../verify/pipeline"
import { awaitRound, cancelRound, forgetRound, outdated, promptOf, roundsDir, startRound } from "../verify/round"
import { parseFallbackVerdicts } from "../verify/verifier-transcript"
import { verifierPrompt } from "../verify/verifier-prompt"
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
  roundMs,
}: {
  root: string
  env: Readonly<Record<string, string | undefined>>
  log: (line: string) => void
  store: Store
  /** What a verifier round may take; for tests. */
  roundMs?: number
}): NonNullable<TickDeps["verify"]> {
  const shellHost = { env, log }
  const adapter = tickAdapter(env)
  /**
   * T210: the verifier port where the declared harness runs one detached and read-only (src/verify/runner.ts). T462: the round has a
   * process and a time limit of its own (src/verify/round.ts); the tick waits for it with what it has left after its host checks and
   * otherwise says it is pending. A harness without a runner gets no port: verifyClaim then fails the verifier criteria closed, here
   * with the report that names the harness.
   */
  const detachedVerifier = async (state: RunState, budget: TickBudget): Promise<VerifierRun | undefined> => {
    const surface = adapter.verification
    if (surface.kind !== "detached-read-only") return undefined
    // An answer that is there already is compared with the work now, before the host checks of this Stop write anything.
    const ready = state.round && (await awaitRound(roundsDir(env), state.round, 0))
    const staleBefore = ready?.done === "completed" ? outdated(root, roundsDir(env), state.round!, ready, env) : undefined
    return async ({ contract, criteria, host, blocked }) => {
      const dir = roundsDir(env)
      const claimAt = budget.claimAt ?? 0
      const asked = state.round
      let round = asked
      state.round = undefined
      // A round answers the claim and the contract it was started for, no other.
      if (round && (blocked || round.claimAt !== claimAt || round.lock !== state.lock)) {
        cancelRound(dir, round)
        round = undefined
      }
      // A review takes minutes and costs model use: none is started for a claim that fails anyway.
      if (blocked) return { verdicts: [], by: "verifier", unjudged: `the verifier was not asked, because ${blocked}; it is asked once the rest passes` }
      if (!round) {
        const at = Date.now()
        // The verifier cannot run git, so the host supplies a commit digest in the prompt and a quotable copy inside the project, as the in-process path does.
        const digest = await gitDigest(root)
        let digestRel: string | undefined
        try {
          digestRel = relative(root, store.evidence(state.slug, state.runId, `git-history-turn-${state.turn}-${at}`, { schema: "opencode-goal/git-history/v1", digest }))
        } catch {
          digestRel = undefined
        }
        const readRoots = contract.verification.read.map((p) => resolve(root, p))
        // There is no goal_verdict tool on this path, so the fenced JSON block is the only answer shape. The worker's claim was consumed before verification (src/engine/tick.ts), so the prompt carries none.
        const prompt = verifierPrompt({ contract, criteria, host, claim: state.claim, digest, digestRel, readRoots, verdictTool: false }).join("\n")
        // Every checkout the verifier reads in: the project, and what lies outside it.
        const outside = [...readRoots, ...(contract.workspace ? [resolve(root, contract.workspace)] : [])].filter((path) => { const rel = relative(root, path); return rel.startsWith("..") || isAbsolute(rel) })
        const started = startRound({ root, roots: [root, ...outside], dir, slug: state.slug, runId: state.runId, lock: state.lock, claimAt, env, request: { prompt, readRoots, criteria: criteria.map((c) => c.id) }, ...(roundMs ? { budgetMs: roundMs } : {}) })
        if ("error" in started) return { verdicts: [], by: "verifier", error: `the verifier round could not be started: ${started.error}` }
        round = started
      }
      // Named in the run while it is waited for, so a Stop that is stopped here leaves it to the next one.
      state.round = round
      const run = await awaitRound(dir, round, budget.remainingMs())
      if (!run) return { verdicts: [], by: "verifier", unjudged: "the verifier is still judging it", pending: true }
      state.round = undefined
      // The final text in the message shape the existing fallback reader takes: no second parser.
      const messages = [{ type: "assistant", role: "assistant", parts: [{ type: "text", text: run.text }] }]
      const stale = run.done !== "completed" ? undefined : ready && round === asked ? staleBefore : outdated(root, dir, round, run, env)
      const verdicts = run.done === "completed" && !stale ? parseFallbackVerdicts(messages, new Set(criteria.map((c) => c.id))) : []
      const unjudged = run.done === "timeout"
        ? `the verifier round did not finish: ${run.cause}. That is no failure of the criterion; claim again to have it judged`
        : stale
          ? `${stale}, so its verdict does not count. Claim again to have the present state judged, and change nothing until it is. Where others work in this checkout too, a goal with a verifier needs a git worktree of its own`
          : undefined
      // A round that failed, or answered with no verdict block, fails closed and says which.
      const error = verdicts.length || unjudged
        ? undefined
        : run.done === "failed"
          ? `the verifier round failed: ${run.cause}`
          : run.text.trim()
            ? "the verifier answered without a verdict block"
            : "the verifier returned no text"
      const prompt = promptOf(dir, round)
      forgetRound(dir, round)
      // Recorded as the in-process child's transcript is, so a silent or prose-answering verifier is diagnosable.
      const record = { runner: surface.runner, done: run.done, by: "verifier", model: run.model }
      const file = store.evidence(state.slug, state.runId, `verifier-transcript-turn-${state.turn}-${round.at}`, { ...record, round: round.id, budgetMs: round.until - round.at, prompt, ...(run.cause ? { cause: run.cause } : {}), messages })
      store.ledger(state.slug, { type: "verifier-transcript", turn: state.turn, by: "verifier", rounds: 1, retried: false, model: run.model, file, source: "tick", runner: surface.runner, done: run.done, ...(stale ? { stale } : {}), ...(run.cause ? { cause: run.cause } : {}) })
      return { verdicts, by: "verifier", ...(unjudged ? { unjudged, void: stale ?? `the verifier round did not finish: ${run.cause}` } : {}), ...(error ? { error } : {}) }
    }
  }
  // Host checks, each with the time left before the dispatcher's kill; the tick has no journaled approval or write guard, so no human pass counts.
  return async (state, contract, contractText, budget) => {
    // T210: on a harness with no verifier, each criterion the verifier was asked about carries the report that names the harness:
    // the run's recorded one when the dispatcher declared nothing recognizable, as the tick's own ledger event does.
    const verifierNeed = adapter.capabilities.verifier ? undefined : missingCapabilities(adapter, contract).find((need) => need.capability === "verifier")
    const verifier = await detachedVerifier(state, budget)
    return verifyClaim(contract, state, {
      root,
      contractText,
      shell: boundedShell((command, cwd, seconds, extraEnv) => runShell(command, cwd, seconds, extraEnv, shellHost), budget.remainingMs),
      ledger: () => store.all(state.slug),
      guarded: hasWriteGuard(adapter.identity()),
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
      ...(verifier ? { verifier } : {}),
      ...(verifierNeed ? { verifierUnavailable: capabilityReport(reportingAdapter(adapter, state.harness), verifierNeed).text } : {}),
    })
  }
}
