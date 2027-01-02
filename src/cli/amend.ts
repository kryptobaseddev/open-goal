// T409: `cleo-goal amend <slug>`: change the contract of a running goal from any harness, as /goal amend does in OpenCode. A change inside the policy
// the owner launched the goal with (`autonomy.amend`) is applied at once. Any other change needs the owner: the command answers with one exact
// question for `cleo ask`, and applies the change only when CLEO proves that the owner accepted that question. Nothing waits in between: the
// question names both contracts by their sha256, so an answer fits one change of one run and nothing else.
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { checkLockSettled, describeCheck, formatIssues, lockOf, parseContract, unreadNote } from "../contract/provider"
import type { Contract, Criterion } from "../contract/types"
import { amendedState, amendmentDiff, canonical } from "../engine/amendment"
import { stagedAmendmentRefusal, type AmendmentRequest } from "../engine/amendments"
import type { CleoRun } from "../engine/cleo-bridge"
import { verifyOwnerAnswer } from "../engine/human-decision"
import { classifyChange, policyAllows } from "../engine/policy"
import { budgetHoldRefusal, opencodeDriven, ownerCan, pausedByEngine, resumeRunState, type RunState } from "../engine/state"
import type { LedgerInput, Store } from "../engine/store"
import { writeAtomic } from "../util/atomic"
import { readTier } from "./goal-state"

export type AmendCode = "E_AMEND_NO_GOAL" | "E_AMEND_STATE" | "E_AMEND_OPENCODE" | "E_AMEND_REVIEW" | "E_AMEND_CONTRACT" | "E_AMEND_DISK" | "E_AMEND_SAME" | "E_AMEND_OWNER" | "E_AMEND_UNPROVEN" | "E_AMEND_STALE"
export type AmendRequest = { question: string; options: Array<{ label: string; description: string }>; recommended: string }
export type AmendResult =
  | { ok: false; code: AmendCode; reason: string; /** What `cleo ask <task> --request` takes. */ request?: AmendRequest; changes?: string[]; outsidePolicy?: string[] }
  | { ok: true; slug: string; runId: string; lock: string; nextLock: string; by: "owner" | "policy" | "recorded"; status: RunState["status"]; resumed: boolean; changes: string[]; /** Criteria whose proof starts anew. */ reset: string[]; notes: string[] }

export const ACCEPT = "Accept the change"
const KEEP = "Keep the contract"
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

/** Every difference, one line each: what was and what will be. */
export function changeLines(prior: Contract, next: Contract): string[] {
  const all = (contract: Contract) => new Map([...contract.criteria, ...contract.invariants].map((c) => [c.id, c]))
  const [before, after] = [all(prior), all(next)]
  const row = (c: Criterion) => `${c.essential ? "" : "(optional) "}${c.statement} [${describeCheck(c.check)}${"timeout" in c.check && c.check.timeout ? `, ${c.check.timeout} s` : ""}]`
  const { changed, added, removed, sections } = amendmentDiff(prior, next)
  return [
    ...changed.map((id) => `${id} changed: ${row(before.get(id)!)} -> ${row(after.get(id)!)}`),
    ...added.map((id) => `${id} added: ${row(after.get(id)!)}`),
    ...removed.map((id) => `${id} removed: ${row(before.get(id)!)}`),
    ...sections.filter((section) => section !== "criteria" && section !== "invariants").map((section) => `${section}: ${canonical(prior[section])} -> ${canonical(next[section])}`),
  ]
}

function lockedCopy(store: Store, run: RunState): string | undefined {
  try {
    return store.lockedText(run.slug, run.runId, run.lock)
  } catch {
    return undefined
  }
}

const SHOWN = 1200
/** The question the owner answers. It is made again from the same inputs when the answer is checked, so it must not depend on anything else. */
function questionOf(run: RunState, nextLock: string, rationale: string, changes: string[]): string {
  const lines: string[] = []
  for (const line of changes) {
    const short = clip(line, 300)
    if (lines.join("\n").length + short.length > SHOWN) break
    lines.push(short)
  }
  const more = changes.length - lines.length
  return [
    `Change the goal "${run.title}" (${run.slug}, run ${run.runId})?`,
    `Why: ${rationale}`,
    `${lines.join("\n")}${more ? `\n… and ${more} more change${more === 1 ? "" : "s"}` : ""}`,
    `Contract ${run.lock} -> ${nextLock}`,
  ].join("\n\n")
}

export type AmendInput = {
  store: Store
  slug: string
  /** The new goal.yaml; absent: the one on disk, which was edited in place. */
  text?: string
  rationale: string
  decision?: string
  /** T445: the session that asks, recorded with the change. */
  session?: string
  cleo: CleoRun
  reviews: () => readonly Pick<AmendmentRequest, "slug" | "status">[]
  now?: number
}

export async function amendGoal(input: AmendInput): Promise<AmendResult> {
  const { store, slug } = input
  const rationale = input.rationale.trim()
  const refuse = (code: AmendCode, reason: string, more: object = {}): AmendResult => ({ ok: false, code, reason, ...more })

  /** The run as it is now, or why it cannot be amended; read again before the write. */
  const target = (): RunState | AmendResult => {
    const run = readTier(store, slug, false)
    if (!run) return refuse("E_AMEND_NO_GOAL", `no run of goal "${slug}" here; before a start, edit goal.yaml itself`)
    if (opencodeDriven(run, run.harness ? [] : store.recent(slug, 500))) return refuse("E_AMEND_OPENCODE", `goal "${slug}" is driven by OpenCode, which holds it in memory; use /goal amend there`)
    const unable = ownerCan(run, "amend")
    if (unable) return refuse("E_AMEND_STATE", `${unable}; it cannot be amended`)
    if (run.status === "verifying") return refuse("E_AMEND_STATE", `goal "${slug}" is being verified; try again when the verdict is written`)
    const staged = stagedAmendmentRefusal(input.reviews(), slug)
    return staged ? refuse("E_AMEND_REVIEW", staged) : run
  }
  const run = target()
  if ("ok" in run) return run

  const path = store.contractPath(slug)
  const disk = existsSync(path) ? readFileSync(path, "utf8") : undefined
  // goal.yaml may still be an earlier contract of this run: a kill between the run's write and the file's. That is no edit.
  const evidence = join(store.locate(slug), "evidence", run.runId)
  const earlier = disk !== undefined && !checkLockSettled(disk, run.lock).ok && [`contract-${lockOf(disk)}.yaml`, "contract.yaml"].some((name) => existsSync(join(evidence, name)) && readFileSync(join(evidence, name), "utf8") === disk)
  const text = input.text ?? (earlier ? lockedCopy(store, run) : disk)
  if (text === undefined) return refuse("E_AMEND_CONTRACT", `goal "${slug}" has no goal.yaml, and no new one was given (--file)`)
  const parsed = parseContract(text, { slug })
  if (!parsed.contract) return refuse("E_AMEND_CONTRACT", `the new contract is not valid; nothing was changed:\n${formatIssues(parsed.issues)}`)
  const next = parsed.contract, nextLock = parsed.lock
  const notes = parsed.unread ? [unreadNote(parsed.unread)] : []

  if (checkLockSettled(text, run.lock).ok) {
    // A kill between the run's write and goal.yaml's leaves the run on the new contract and the old file on disk: the same command ends it.
    if (!earlier) return refuse("E_AMEND_SAME", "the new contract is the one the goal runs on; nothing to change")
    writeAtomic(path, text)
    store.ledger(slug, { type: "amended", runId: run.runId, newLock: run.lock, source: "ocg-amend", recovered: true, turn: run.turn })
    return { ok: true, slug, runId: run.runId, lock: run.lock, nextLock: run.lock, by: "recorded", status: run.status, resumed: false, changes: [], reset: [], notes: ["The change was accepted before and is complete now."] }
  }
  const locked = lockedCopy(store, run)
  const prior = locked === undefined ? undefined : parseContract(locked, { slug, tolerateUnknownBudgetKeys: true }).contract
  if (!prior) return refuse("E_AMEND_CONTRACT", `the contract goal "${slug}" was locked with cannot be read here; restore the goal from its export first`)
  const edited = disk !== undefined && !earlier && !checkLockSettled(disk, run.lock).ok
  if (edited && disk !== text) return refuse("E_AMEND_DISK", `goal.yaml of "${slug}" was edited and is neither the running contract nor the new one; amend from it (without --file), or put the running contract back first`)

  const changes = changeLines(prior, next)
  if (!changes.length) changes.push("only the text of the file changed (comments, order or spacing)")
  const change = classifyChange(prior, next)
  const allowed = policyAllows(prior.autonomy.amend, change, edited)
  let by: "owner" | "policy" = "policy"
  if (!allowed.ok || input.decision) {
    const question = questionOf(run, nextLock, rationale, changes)
    if (!input.decision)
      return refuse("E_AMEND_OWNER", `this change needs the owner; nothing was changed. Ask with the request in this answer (cleo ask <taskId> --request '<request>'), then run the same command again with --decision <decision id>`, {
        request: { question, options: [{ label: ACCEPT, description: "The goal goes on with the new contract; changed criteria are proven anew." }, { label: KEEP, description: "Nothing changes." }], recommended: ACCEPT },
        changes,
        ...(allowed.reasons.length ? { outsidePolicy: allowed.reasons } : {}),
      })
    const proof = await verifyOwnerAnswer(input.cleo, { decisionId: input.decision, question, option: ACCEPT, questionWhy: "its question is not about exactly this change (another contract, run or --reason)" })
    if (!proof.proven) return refuse("E_AMEND_UNPROVEN", `CLEO decision ${input.decision} does not show that the owner accepted this change: ${proof.why}. Nothing was changed`)
    by = "owner"
  }

  // CLEO took a while: the change is made on the run as it is now, and only if it still runs on the contract that was compared.
  const current = target()
  if ("ok" in current) return current
  if (current.runId !== run.runId || current.lock !== run.lock) return refuse("E_AMEND_STALE", `goal "${slug}" moved to another run or contract meanwhile; nothing was changed`)
  const at = input.now ?? Date.now()
  const said = by === "owner" ? `owner accepted CLEO decision ${input.decision}: ${rationale}` : `agent policy (${change.classes.join(", ")}): ${rationale}`
  const state = amendedState(store, current, prior, next, nextLock, said, at)
  // The owner has just looked at the goal and changed what stopped it. A pause the owner made themselves stays.
  const held = budgetHoldRefusal(state, next, at)
  const budget = state.status === "budget_limited" || state.status === "backstop_limited"
  const resumed = budget ? held === undefined : by === "owner" && (state.status === "needs_review" || pausedByEngine(state))
  if (resumed) resumeRunState(state, at)
  else if (budget) notes.push(held!)

  // The new contract is kept beside the old one first, then the run moves to it in one step, then goal.yaml follows.
  const { changed, added, summary } = amendmentDiff(prior, next)
  const generation = state.amendments.filter((a) => a.status === "accepted").length
  store.writeContractSnapshot(slug, run.runId, nextLock, text)
  const written = store.writeRun(state)
  if (!written.written) return refuse("E_AMEND_STALE", `the run changed while it was being amended (${written.reason}); nothing was changed, try again`)
  writeAtomic(path, text)
  store.evidence(slug, run.runId, `amendment-${generation}-${at}`, { generation, oldLock: run.lock, newLock: nextLock, at, by, rationale, ...(input.decision ? { decision: input.decision } : {}), ...(input.session ? { actorSessionID: input.session } : {}), summary, changes, contract: text })
  const events: LedgerInput[] = [{ type: "amended", runId: run.runId, turn: state.turn, generation, oldLock: run.lock, newLock: nextLock, summary, by, source: "ocg-amend", ...(input.session ? { actorSessionID: input.session } : {}), ...(input.decision ? { decision: input.decision } : { policyClasses: change.classes }) }]
  if (resumed) events.push({ type: "resumed", by: by === "owner" ? "owner amendment" : "agent", source: "ocg-amend", lock: nextLock, turn: state.turn })
  for (const event of events) store.ledger(slug, event)
  return { ok: true, slug, runId: run.runId, lock: run.lock, nextLock, by, status: state.status, resumed, changes, reset: [...changed, ...added], notes }
}
