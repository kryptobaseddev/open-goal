// T278 — a kind:human criterion decided through CLEO, from the bin:
//
//   ocg pending --json                       every human criterion a live run still waits for
//   ocg approve <slug> --criterion --run --lock --decision
//   ocg reject <slug> (the same flags)       settle one, through a CLEO decision
//
// The bin can write the goal store (as `ocg claim` does), so the files alone
// prove nothing: `approve|reject` asks the cleo CLI to prove the decision
// first (src/engine/human-decision.ts) and writes the receipt only when it is
// proven. The bin has no host session list, so what it can show of the
// lineage is the run record's, and it never reports the lineage incomplete:
// the accepted-agent check (OCGOAL_DECIDER_AGENTS) is the only guard against
// a subagent of the worker whose session no run record names. The receipt is the one the in-process engine honours after it
// re-verifies the same decision itself (src/verify/pipeline.ts): run.json
// carries the criterion as decided by a human, and the ledger line names the
// run, the decision and who decided. Plain Node: no Bun, no OpenCode.
import { parseContract } from "../contract/provider"
import type { Contract } from "../contract/types"
import { ACCEPTED_DECISION_AGENTS_VAR, HUMAN_DECISION_TIMEOUT_MS, acceptedDecisionAgents, humanDecisionCriterion, humanLineage, humanSettled, isHumanCriterion, pendingHumanDecisions, verifyHumanDecision, type HumanAct, type HumanCriterion, type HumanAskRequest } from "../engine/human-decision"
import { SLUG_SHAPE } from "../engine/start"
import { account, isTerminal, type RunState } from "../engine/state"
import type { Store } from "../engine/store"
import { why } from "../util/why"
import { cleoRunner } from "./cleo-runner"
import { GoalStateError, readTier } from "./goal-state"

/** The codes `ocg pending|approve|reject` refuse with (the bin's `E_…` style); `E_STATE_CORRUPT` is goal-state's own (T275). */
export type DecisionCode = "E_CONTRACT" | "E_TARGET" | "E_CRITERION" | "E_DECISION_UNPROVEN" | "E_STALE_WRITE"

/** A refusal with its code; the bin prints it as `{ok:false, code, reason}` and writes nothing. */
export class DecisionError extends Error {
  constructor(readonly code: DecisionCode, reason: string) {
    super(reason)
  }
}

/** The decision flags of `ocg approve|reject`, and the key each reads. */
export const DECISION_FLAGS = { "--criterion": "criterion", "--run": "run", "--lock": "lock", "--decision": "decision" } as const
export type DecisionFlags = { [K in keyof typeof DECISION_FLAGS as (typeof DECISION_FLAGS)[K]]: string }

export const DECISION_USAGE = [
  "usage: cleo-goal approve <slug> --criterion <C-id> --run <runId> --lock <lock> --decision <cleo decision id>",
  "       cleo-goal reject <slug> --criterion <C-id> --run <runId> --lock <lock> --decision <cleo decision id>",
  `       env ${ACCEPTED_DECISION_AGENTS_VAR}=<id,id,…>   the CLEO agent ids whose stored decisions may settle a routine human criterion (owner configuration in this process's environment, never a contract; empty by default, so only the owner's own answer settles anything)`,
  "                                            list only agent ids that no worker in this project runs as: any process can set CLEO_AGENT_ID for its own cleo call.",
  "                                            the engine's own decider records carry no identity, and are refused as stored decisions until CLEO can attest the recorder",
  "                                            the engine and the tick refuse a record under their own CLEO_AGENT_ID or CLEO_SESSION_ID (every shell they spawned inherited",
  "                                            it); this bin is not subject to that rule, since it runs in the caller's shell. An OpenCode server or a tick started",
  "                                            from a shell that carries a listed CLEO_AGENT_ID refuses every record under it: start them without one",
].join("\n")

/**
 * T278: the slug and the four flags, in any order, as `--flag value` or
 * `--flag=value`; each exactly once and with a value, and nothing else.
 */
export function parseDecisionArgs(args: readonly string[]): { ok: true; slug: string; flags: DecisionFlags } | { ok: false; reason: string } {
  const flags: Partial<Record<keyof DecisionFlags, string>> = {}
  const slugs: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    const eq = arg.indexOf("=")
    const name = eq > 0 ? arg.slice(0, eq) : arg
    if (Object.hasOwn(DECISION_FLAGS, name)) {
      const key = DECISION_FLAGS[name as keyof typeof DECISION_FLAGS]
      const value = eq > 0 ? arg.slice(eq + 1) : args[++i]
      if (value === undefined || value.startsWith("--")) return { ok: false, reason: `${name} needs a value` }
      if (flags[key] !== undefined) return { ok: false, reason: `${name} is given more than once` }
      flags[key] = value
    } else if (arg.startsWith("-")) return { ok: false, reason: `unknown flag ${arg}` }
    else slugs.push(arg)
  }
  const missing = Object.entries(DECISION_FLAGS).filter(([, key]) => flags[key] === undefined).map(([name]) => name)
  if (missing.length) return { ok: false, reason: `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} missing` }
  if (slugs.length !== 1) return { ok: false, reason: slugs.length ? "name exactly one goal slug" : "name the goal slug" }
  return { ok: true, slug: slugs[0]!, flags: flags as DecisionFlags }
}

/**
 * T278: the contract generation a run locked: the disk copy while its lock is
 * the run's, else the locked snapshot under evidence/. Undefined when neither
 * can be read, so a receipt is never bound to a contract the run is not on.
 */
function lockedContract(store: Store, run: RunState): Contract | undefined {
  const disk = store.readContract(run.slug)
  if (disk?.contract && disk.lock === run.lock) return disk.contract
  try {
    return parseContract(store.lockedText(run.slug, run.runId, run.lock), { slug: run.slug }).contract
  } catch {
    return undefined
  }
}

/** One row of `ocg pending --json`. */
export type PendingDecisionRow = {
  slug: string
  runId: string
  lock: string
  sessionID: string
  status: RunState["status"]
  criterion: { id: string; statement: string; ask: string; essential: boolean; owner: boolean }
  question: string
  request: HumanAskRequest
}

/**
 * T278: every unsettled human criterion of every live run in the store, the
 * oldest run first and each run's criteria in contract order. Read-only. A
 * goal folder that cannot be read (a run.json that is not a run, T275; a
 * locked contract that cannot be read) throws, so a pending decision is never
 * hidden by a broken neighbour.
 */
export function pendingDecisions(store: Store): PendingDecisionRow[] {
  const rows: Array<{ at: number; row: PendingDecisionRow }> = []
  for (const slug of store.slugs()) {
    const run = readTier(store, slug, false)
    if (!run || isTerminal(run.status)) continue
    const contract = lockedContract(store, run)
    if (!contract) throw new DecisionError("E_CONTRACT", `the locked contract of run ${run.runId} (${slug}) cannot be read, so its human criteria cannot be listed`)
    for (const { criterion, question, request } of pendingHumanDecisions(contract, run))
      rows.push({
        at: run.createdAt,
        row: { slug, runId: run.runId, lock: run.lock, sessionID: run.sessionID, status: run.status, criterion: { id: criterion.id, statement: criterion.statement, ask: criterion.check.ask, essential: criterion.essential, owner: criterion.check.owner === true }, question, request },
      })
  }
  return rows.sort((a, b) => a.at - b.at || a.row.slug.localeCompare(b.row.slug)).map((entry) => entry.row)
}

/** T278: the live run named by slug, run id and lock, and its unsettled kind:human criterion. Refused by code before CLEO is asked anything. */
function target(store: Store, slug: string, flags: DecisionFlags): { run: RunState; criterion: HumanCriterion } {
  if (!SLUG_SHAPE.test(slug)) throw new DecisionError("E_TARGET", `"${slug}" is not a goal id. Use lower-case letters, digits and dashes, starting with a letter or a digit.`)
  // T275: a run.json that is there but is not a readable run is refused as E_STATE_CORRUPT, never read as no run.
  const run = readTier(store, slug, false)
  if (!run) throw new DecisionError("E_TARGET", `"${slug}" has no run in this project's goal store. Nothing was written.`)
  if (run.runId !== flags.run.trim() || run.lock !== flags.lock.trim())
    throw new DecisionError("E_TARGET", `run ${flags.run} (lock ${flags.lock.slice(0, 12)}) is not the current run of "${slug}": that is run ${run.runId}, lock ${run.lock.slice(0, 12)}. Nothing was written.`)
  if (isTerminal(run.status)) throw new DecisionError("E_TARGET", `"${slug}" is ${run.status}: a finished run cannot be decided. Nothing was written.`)
  const contract = lockedContract(store, run)
  if (!contract) throw new DecisionError("E_CONTRACT", `the locked contract of run ${run.runId} (${slug}) cannot be read, so its criteria cannot be judged. Nothing was written.`)
  const id = flags.criterion.trim().toUpperCase()
  const criterion = contract.criteria.find((c) => c.id === id)
  if (!criterion) throw new DecisionError("E_CRITERION", `"${slug}" has no criterion "${id}". Nothing was written.`)
  if (!isHumanCriterion(criterion)) throw new DecisionError("E_CRITERION", `${id} is a ${criterion.check.kind} check: only a kind:human criterion is decided through CLEO, and nothing else can be settled by a decision. Nothing was written.`)
  if (humanSettled(run, id)) throw new DecisionError("E_CRITERION", `${id} is already settled (recorded ${run.criteria[id]?.status} by a human). Nothing was written.`)
  return { run, criterion }
}

/** What `ocg approve|reject` prints: exactly these keys, in this order. */
export type DecisionReceipt = { ok: true; criterion: string; act: HumanAct; decision: string; decider: "owner" | "decider" }

/**
 * T278: settle one kind:human criterion of one live run through a CLEO
 * decision. The decision is proven through the cleo CLI first
 * (verifyHumanDecision, against the lineage the run record states and the
 * accepted recorder agents); a decision that does not prove the act for this
 * criterion of this run writes nothing. Proven, the receipt is the one the
 * engine honours: run.json carries the criterion as `pass` or `fail` by a
 * human (its rejections count kept) and the ledger gets the line that names
 * the decision and who decided, written as the tick writes (the store's
 * generation guard and atomic rename, the ledger line only once run.json
 * holds the receipt).
 */
export async function decideThroughCleo(options: { root: string; slug: string; act: HumanAct; flags: DecisionFlags; store: Store; env?: Readonly<Record<string, string | undefined>> }): Promise<DecisionReceipt> {
  const { store, act } = options
  const { run, criterion } = target(store, options.slug, options.flags)
  const decisionId = options.flags.decision.trim()
  // The bin has no host session list, so it names no incomplete lineage: the run record's lineage is all it
  // can show. The accepted-agent check is therefore the ONLY guard here against a subagent the worker spawned,
  // whose session no run record names: a stored decision must be recorded by an agent the owner's environment
  // accepts (OCGOAL_DECIDER_AGENTS, read from this process's environment, never from a contract or a record).
  // T335: the rule that refuses a record under the verifier's own CLEO identity is the engine's and the tick's,
  // not this bin's, so it verifies with no identity of its own. The bin runs in the caller's shell and its
  // environment is the caller's own (a lead records a decision, then approves it in that shell), so a match
  // here says nothing about a worker; and every receipt the bin writes is re-verified by the engine under the
  // engine's own environment before it is honoured.
  const request = { decisionId, act, goal: { slug: run.slug, runId: run.runId }, criterion: humanDecisionCriterion(criterion), lineage: humanLineage(run), acceptedAgents: acceptedDecisionAgents(options.env ?? process.env), ownIdentity: {} }
  const proof = await verifyHumanDecision(cleoRunner(options.env?.OCGOAL_CLEO_BIN ?? "cleo", HUMAN_DECISION_TIMEOUT_MS, options.root), request, HUMAN_DECISION_TIMEOUT_MS)
  if (!proof.proven)
    throw new DecisionError("E_DECISION_UNPROVEN", `CLEO decision ${decisionId} does not prove ${act} for ${criterion.id} of run ${run.runId}: ${proof.why}. Nothing was written; the criterion stays with the owner.`)
  // The run may have moved while CLEO answered (a status change, another decision on the criterion): the target is read again before anything is written.
  const { run: current } = target(store, options.slug, options.flags)
  const now = Date.now()
  current.criteria[criterion.id] = {
    status: act === "approve" ? "pass" : "fail",
    by: "human",
    at: now,
    detail: `${act === "approve" ? "approved" : "rejected"} through CLEO decision ${decisionId} by ${proof.decider}`,
    rejections: current.criteria[criterion.id]?.rejections ?? 0,
  }
  // T173: a read takes the disk copy as newer than what a running engine holds, so its next act on the goal resolves this receipt.
  account(current, now)
  const written = store.writeRun(current)
  if (!written.written)
    throw new DecisionError("E_STALE_WRITE", `run.json of "${options.slug}" moved to a newer generation while the decision was being verified (disk generation ${written.disk.revision}, this receipt ${written.mine.revision}); the disk was left untouched and nothing was written.`)
  store.ledger(current.slug, { type: act, criterion: criterion.id, runId: current.runId, lock: current.lock, source: "ocg", decision: decisionId, decider: proof.decider, recorder: proof.recorder })
  return { ok: true, criterion: criterion.id, act, decision: decisionId, decider: proof.decider }
}

/** T278: any refusal as the bin's one JSON line: a code of its kind and the reason. */
export function decisionRefusal(error: unknown): { ok: false; code: DecisionCode | "E_STATE_CORRUPT" | "E_INTERNAL"; reason: string } {
  if (error instanceof DecisionError) return { ok: false, code: error.code, reason: error.message }
  if (error instanceof GoalStateError && error.code === "E_STATE_CORRUPT") return { ok: false, code: error.code, reason: error.message }
  return { ok: false, code: "E_INTERNAL", reason: why(error) }
}
