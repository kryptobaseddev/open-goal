import type { EngineMessage } from "../server/messages"
import { OwnerReviewStore, type ReviewChoice, type ReviewRequest } from "./owner-reviews"

export type DecisionKind = "needs_review" | "paused-after-verdict" | "blocked" | "budget_limited" | "backstop_limited" | "amend-proposed" | "supersede-ack" | "complete" | "start-picker" | "owner-operation" | "protected-change" | "owner-acts"
export type DecisionTarget = { slug: string; runId?: string; sessionID?: string; lock: string; status: string }
export type DecisionRequest = ReviewRequest & {
  kind: DecisionKind
  message: EngineMessage
  target: DecisionTarget
  /** Draft choices (start-picker) bind each candidate's bytes, too. */
  candidates: Record<string, DecisionTarget>
  extra: Record<string, unknown>
}

/** T316: where an owner-operation confirmation was raised, as its ledger `decision` line records it. */
export type DecisionOrigin = "tool" | "tui" | "migrate"

/** T316: whether the owner raised an owner-operation confirmation, so no session
 *  withdraws or supersedes it. raisedBy decides when the record has it. A record
 *  written before raisedBy existed is judged from its ledger origin: a goal_manage
 *  tool call is the session's own request; the TUI manager, migrate, or an
 *  unknown origin is the owner's (fail closed). */
export function ownerRaised(request: Pick<DecisionRequest, "extra">, ledgerOrigin: unknown): boolean {
  if (request.extra.raisedBy !== undefined) return request.extra.raisedBy === "owner"
  return ledgerOrigin !== "tool"
}

/** T197: kinds the host presents as its own native form where the server has
 *  one (OpenCode 2.6 ctx.session.form), so no model turn has to ask. */
export const NATIVE_DECISION_KINDS: ReadonlySet<DecisionKind> = new Set(["protected-change", "owner-acts"])
/** T197: kinds whose choices stay valid while the run moves between running,
 *  waiting and stopped states; each act checks its own status (ownerCan). */
export const STATUS_FREE_KINDS: ReadonlySet<DecisionKind> = new Set(["protected-change", "owner-acts"])

export function decisionChoices(request: DecisionRequest): ReviewChoice[] {
  return request.message.choices.map((c, i) => ({ value: String(i), label: c.label, description: `${c.act ? "" : "Guidance only; no operation: "}${c.run}` }))
}

/**
 * Should the native form be re-offered when a turn ends?
 *
 * An unanswered decision is not stale, but re-asking it on every turn end is
 * noise (the owner sees the same question forever). The policy is: ask once
 * per process; after that, silence until an explicit `goal_review` (which
 * calls the form directly) or a reload (a new process, so `alreadyAsked` is
 * false again). Dismissed reviews (`interrupted`) and open forms never re-ask.
 */
export function shouldReaskDecision(input: {
  alreadyAsked: boolean
  status: string
  stale: boolean
  formOpen: boolean
}): { ask: boolean; reason?: "already-asked" | "interrupted" | "stale" | "form-open" } {
  if (input.stale) return { ask: false, reason: "stale" }
  if (input.formOpen) return { ask: false, reason: "form-open" }
  if (input.status === "interrupted") return { ask: false, reason: "interrupted" }
  if (input.alreadyAsked) return { ask: false, reason: "already-asked" }
  return { ask: true }
}

export class DecisionStore extends OwnerReviewStore<DecisionRequest> {
  constructor(file: string, fallback: readonly string[] = []) { super(file, [], fallback) }
  protected reviewChoices(request: DecisionRequest) { return decisionChoices(request) }
  /** T313: the owner asked for this confirmation too, so no session may withdraw it. */
  markOwnerRaised(id: string): DecisionRequest | undefined {
    return this.mutate((data) => {
      const p = data.requests[id]
      if (p) p.extra = { ...p.extra, raisedBy: "owner" }
      return p
    })
  }
}
