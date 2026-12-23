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

/**
 * Whether the owner raised an owner-operation confirmation, so no session withdraws or supersedes it. raisedBy decides when
 * present; otherwise the ledger origin: a goal_manage call is the session's, anything else is the owner's (fail closed).
 */
export function ownerRaised(request: Pick<DecisionRequest, "extra">, ledgerOrigin: unknown): boolean {
  if (request.extra.raisedBy !== undefined) return request.extra.raisedBy === "owner"
  return ledgerOrigin !== "tool"
}

/** Kinds the host presents as its own native form where the server has one, so no model turn has to ask. */
export const NATIVE_DECISION_KINDS: ReadonlySet<DecisionKind> = new Set(["protected-change", "owner-acts"])
/** Kinds whose choices stay valid while the run moves between running, waiting and stopped; each act checks its own status (ownerCan). */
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

/** T317: how a settled decision is announced (`decision.resolved`). */
export type DecisionClose = { via: string; message?: string }
const DEFAULT_VIA: Record<string, string> = { withdrawn: "withdrawn", rejected: "form-guidance", commented: "form-guidance", succeeded: "dialog", cancelled: "superseded", expired: "expired", failed: "failed" }

export class DecisionStore extends OwnerReviewStore<DecisionRequest> {
  constructor(file: string, fallback: readonly string[] = []) { super(file, [], fallback) }
  /** Told of every decision this process settles, after the current synchronous step, so a new decision is announced before those it replaced close. */
  onSettled?: (request: DecisionRequest, close: DecisionClose) => void
  private readonly closing = new Map<string, DecisionClose>()
  /** T317: the one way to close a decision: settles it and announces it with `via`. */
  close(id: string, change: { status: DecisionRequest["status"]; result?: string }, via: string, message?: string): DecisionRequest {
    this.expectClose(id, via, message)
    try { return this.update(id, change) } finally { this.closing.delete(id) }
  }
  /** Names how the next settlement of `id` is announced (for withdraw and reserve paths). */
  expectClose(id: string, via: string, message?: string) { this.closing.set(id, { via, ...(message ? { message } : {}) }) }
  forgetClose(id: string) { this.closing.delete(id) }
  protected settled(request: DecisionRequest) {
    const close = this.closing.get(request.id) ?? { via: DEFAULT_VIA[request.status] ?? "superseded" }
    this.closing.delete(request.id)
    queueMicrotask(() => this.onSettled?.(request, close))
  }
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
