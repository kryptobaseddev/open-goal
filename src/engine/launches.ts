import type { Contract } from "../contract/types"
import { issuerStart, OwnerReviewStore, processAlive, type ReviewRequest } from "./owner-reviews"
export { processAlive } from "./owner-reviews"

export type LaunchActivity = { phase: "starting" | "rehearsal" | "check"; since: number; detail: string; completed: number; total: number; checkId?: string }
/** T297 AC6: what a launch review carries when the owner's standing directive, proved and decided for this launch, authorized it: the CLEO decision the contract cites, and the decider's own. */
export type StandingDirectiveBinding = { decision: string; decider: string; decisionId: string; confidence: number }
export type LaunchRequest = ReviewRequest & { fresh: boolean; activity?: LaunchActivity; updatedAt?: number; chatAdmissionMessageID?: string; standingDirective?: StandingDirectiveBinding }
/** Admission is not a run: expose the host receipt without inventing running state. */
export type LaunchView = Pick<LaunchRequest, "slug" | "sessionID" | "lock" | "fresh" | "status" | "result" | "activity" | "updatedAt" | "expiresAt"> & { decisionId: string }
export function launchView(p: LaunchRequest): LaunchView {
  return { decisionId: p.id, slug: p.slug, sessionID: p.sessionID, lock: p.lock, fresh: p.fresh, status: p.status, expiresAt: p.expiresAt,
    ...(p.result ? { result: p.result } : {}), ...(p.activity ? { activity: p.activity } : {}), updatedAt: p.updatedAt ?? p.createdAt }
}
export const launchChoices = [
  { value: "launch", label: "Start goal now (Recommended)", description: "Launch exactly this validated contract in the displayed session mode." },
  { value: "revise", label: "Revise this goal", description: "Return to the interview with changes; nothing launches." },
  { value: "save", label: "Save for later", description: "Keep the validated draft; nothing launches." },
] as const

/** The question every launch review shows: the exact contract, its mode, and that only a chosen option starts it. */
export function launchQuestion(contract: Contract, slug: string, lock: string, fresh: boolean): string {
  return [
    `Review and launch: ${contract.title}`,
    `Goal: ${slug}. Contract SHA256: ${lock}.`,
    `Outcome: ${contract.outcome}`,
    `Mode: ${fresh ? "new root session; the original session and history are NOT cleared" : "this session"}.`,
    "Criteria:", ...contract.criteria.map((c) => `- ${c.id}: ${c.statement}`),
    `Non-goals: ${contract.non_goals.join("; ")}`,
    "Revise or save instead if anything should change. Only choosing the offered launch option starts this exact contract.",
  ].join("\n")
}

export class LaunchStore extends OwnerReviewStore<LaunchRequest> {
  constructor(file: string, fallback: readonly string[] = []) { super(file, launchChoices, fallback) }

  /** Non-consenting admission pointer; actual persisted chat is checked later. */
  noteChatAdmission(id: string, messageID?: string): LaunchRequest | undefined {
    return this.mutate((data) => {
      const request = data.requests[id]
      if (!request || !["pending", "interrupted", "expired"].includes(request.status) || request.ownerMessageID
        || request.issuerPID !== process.pid && processAlive(request.issuerPID)) return undefined
      if (messageID) request.chatAdmissionMessageID = messageID
      else delete request.chatAdmissionMessageID
      return request
    })
  }

  takeChatAdmission(id: string, messageID: string): boolean {
    return this.mutate((data) => {
      const request = data.requests[id]
      if (!request || !["pending", "interrupted", "expired"].includes(request.status) || request.chatAdmissionMessageID !== messageID || request.ownerMessageID
        || request.issuerPID !== process.pid && processAlive(request.issuerPID)) return false
      delete request.chatAdmissionMessageID
      return true
    })
  }

  override update(id: string, change: Partial<Pick<ReviewRequest, "status" | "result" | "comment">>): LaunchRequest {
    return this.mutate((data) => {
      const p = data.requests[id]
      if (!p) throw new Error("Unknown launch decision")
      Object.assign(p, change)
      p.updatedAt = Date.now()
      if (p.status !== "executing") delete p.activity
      return p
    })
  }

  override reserve(id: string): LaunchRequest | undefined {
    return this.mutate((data) => {
      const p = data.requests[id]
      if (!p || p.status !== "pending") return undefined
      if (p.ownerMessageID && Object.values(data.requests).some((other) => other.id !== id && other.ownerMessageID === p.ownerMessageID && ["executing", "succeeded", "failed"].includes(other.status))) return undefined
      if (p.expiresAt < Date.now()) { p.status = "expired"; return undefined }
      if (p.issuerPID !== process.pid && processAlive(p.issuerPID)) return undefined
      // Reserve the actual draft/session too: separate native reviews must
      // not both rehearse or create fresh sessions for one admission.
      if (Object.values(data.requests).some((other) => other.id !== id && other.status === "executing" && (other.slug === p.slug || other.sessionID === p.sessionID))) return undefined
      p.status = "executing"
      p.issuerPID = process.pid
      p.issuerStartedAt = issuerStart()
      p.updatedAt = Date.now()
      return p
    })
  }

  activity(id: string, activity?: LaunchActivity): LaunchRequest {
    return this.mutate((data) => {
      const p = data.requests[id]
      if (!p) throw new Error("Unknown launch decision")
      if (activity && p.status !== "executing") throw new Error("Launch admission is not executing")
      p.updatedAt = Date.now()
      if (activity) p.activity = activity
      else delete p.activity
      return p
    })
  }
}
