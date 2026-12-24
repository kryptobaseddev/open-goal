import { issuerStart, ownedElsewhere, OwnerReviewStore, processAlive, reviewExpired, type ReviewRequest } from "./owner-reviews"
import type { RunState } from "./state"
import type { amendmentDiff } from "./amendment"

export type AmendmentRequest = ReviewRequest & {
  targetSessionID: string
  runId: string
  nextLock: string
  nextText: string
  rationale: string
  /** Non-consenting admission pointer: lets chat reach the agent when its
   * matching native question arrives later. Never authorizes a commit. */
  chatAdmissionMessageID?: string
  diff: ReturnType<typeof amendmentDiff>
  /** Host write-ahead record: populated ONLY after authenticated acceptance. */
  commit?: {
    state: RunState
    acceptedAt: number
    /** This commit resumes the run (an owner acceptance); restart recovery resumes a recovered commit's paused run only when this is true. */
    resumes?: boolean
  }
  /** Who authorised application: the owner (default), the owner-set autonomy
   * policy for an in-policy agent change, or the owner's revert. */
  appliedBy?: "owner" | "agent-policy" | "owner-revert"
  policyClasses?: string[]
  /** Divergence recovery: the disk contract is ahead of the lock. lock is the
   * locked generation, nextLock/nextText the disk bytes under review. */
  recovery?: { provenance: string[]; diskMtime?: number }
  /** Set when cancelled for another accepted generation (its lock, the accepting review, prior status); startup restores it if that generation was never adopted. */
  cancelledFor?: { lock: string; by: string; status: "pending" | "interrupted"; result?: string }
}

export const amendmentChoices = [
  { value: "accept", label: "Accept amendment", description: "Re-lock this exact reviewed diff. Changed oracle evidence resets; unchanged evidence remains. The goal stays stopped." },
  { value: "reject", label: "Reject amendment", description: "Discard this proposal, keeping the current contract and all its evidence. The goal stays stopped." },
  { value: "comment", label: "Comment or revise", description: "Return feedback to the agent for a revised proposal. No contract change or resume is authorized." },
] as const

export const recoveryChoices = [
  { value: "adopt", label: "Adopt disk version", description: "Make the disk bytes a new journalled generation. Changed criteria reset; unchanged proof remains. The goal stays stopped." },
  { value: "restore", label: "Restore locked version", description: "Write the locked contract back to goal.yaml and keep the disk bytes as evidence. The goal stays stopped." },
  { value: "leave", label: "Leave unchanged", description: "Change nothing. The goal stays stopped until the divergence is resolved." },
] as const

function restoreCancelled(p: AmendmentRequest): AmendmentRequest | undefined {
  const mark = p.cancelledFor
  if (!mark || p.status !== "cancelled") return undefined
  p.status = mark.status
  if (mark.result === undefined) delete p.result
  else p.result = mark.result
  delete p.cancelledFor
  return structuredClone(p)
}

/** T367 round 2: why a staged amendment blocks an owner resume for `slug`, or undefined when none does; the same
 *  wording `/goal resume` uses in ownerActionGuard, shared by `ocg resume`. */
export function stagedAmendmentRefusal(reviews: readonly Pick<AmendmentRequest, "slug" | "status">[], slug: string): string | undefined {
  if (reviews.some((p) => p.slug === slug && p.status === "executing")) return "An accepted amendment is committing. Reload to recover its recorded acceptance before managing this goal."
  if (reviews.some((p) => p.slug === slug && (p.status === "pending" || p.status === "interrupted"))) return "This goal has an unresolved staged amendment. Resolve that exact review in Composer chat with goal_resolve_amendment before resuming or verifying; there is no sidebar Accept."
  return undefined
}

export class AmendmentStore extends OwnerReviewStore<AmendmentRequest> {
  constructor(file: string, fallback: readonly string[] = []) { super(file, amendmentChoices, fallback) }
  protected override reviewChoices(request: AmendmentRequest) { return request.recovery ? recoveryChoices : amendmentChoices }
  choicesFor(request: AmendmentRequest) { return this.reviewChoices(request) }

  noteChatAdmission(id: string, messageID?: string): AmendmentRequest | undefined {
    return this.mutate((data) => {
      const request = data.requests[id]
      if (!request || !["pending", "interrupted"].includes(request.status) || reviewExpired(request) || request.ownerMessageID
        || request.issuerPID !== process.pid && processAlive(request.issuerPID)) return undefined
      if (messageID) request.chatAdmissionMessageID = messageID
      else delete request.chatAdmissionMessageID
      return request
    })
  }

  takeChatAdmission(id: string, messageID: string): boolean {
    return this.mutate((data) => {
      const request = data.requests[id]
      if (!request || request.status !== "pending" || request.chatAdmissionMessageID !== messageID || request.ownerMessageID || reviewExpired(request)
        || request.issuerPID !== process.pid && processAlive(request.issuerPID)) return false
      delete request.chatAdmissionMessageID
      return true
    })
  }
  /** Cancel an unanswered review for an accepted generation, stamped with what it was (T309). */
  supersede(id: string, accepted: Pick<AmendmentRequest, "id" | "nextLock">, result: string): AmendmentRequest | undefined {
    return this.mutate((data) => {
      const p = data.requests[id]
      if (!p || (p.status !== "pending" && p.status !== "interrupted")) return undefined
      p.cancelledFor = { lock: accepted.nextLock, by: accepted.id, status: p.status, ...(p.result === undefined ? {} : { result: p.result }) }
      p.status = "cancelled"
      p.result = result
      return structuredClone(p)
    })
  }

  /** Undo supersede: the review gets its previous status and result back,
   * unless `adopted` (re-read under the store lock) says its generation holds. */
  unsupersede(id: string, adopted: (p: AmendmentRequest) => boolean): AmendmentRequest | undefined {
    return this.mutate((data) => {
      const p = data.requests[id]
      return p && !adopted(p) ? restoreCancelled(p) : undefined
    })
  }

  /** Startup recovery: in one locked update, restore reviews cancelled for a generation never accepted, with no live owner, that run.json does not hold. */
  restoreUnadopted(adopted: (p: AmendmentRequest) => boolean): Array<{ request: AmendmentRequest; by: string; lock: string }> {
    // Stamps stay after a normal adoption: read unlocked first, and lock only when a stamp's acceptance has not succeeded.
    const all = this.all()
    if (!all.some((p) => p.status === "cancelled" && p.cancelledFor && all.find((by) => by.id === p.cancelledFor!.by)?.status !== "succeeded")) return []
    return this.mutate((data) => {
      const restored: Array<{ request: AmendmentRequest; by: string; lock: string }> = []
      for (const p of Object.values(data.requests)) {
        if (p.status !== "cancelled" || !p.cancelledFor) continue
        const by = data.requests[p.cancelledFor.by]
        if (by?.status === "succeeded" || by?.status === "executing" && ownedElsewhere(by) || adopted(p)) continue
        const { by: id, lock } = p.cancelledFor
        const back = restoreCancelled(p)
        if (back) restored.push({ request: back, by: id, lock })
      }
      return restored
    })
  }

  /** Take over a dead issuer's accepted receipt before recovering it, so a peer's owner check sees a live owner; undefined when another live process owns it. */
  claimRecovery(id: string): AmendmentRequest | undefined {
    return this.mutate((data) => {
      const p = data.requests[id]
      if (!p || p.status !== "executing" || ownedElsewhere(p)) return undefined
      p.issuerPID = process.pid
      p.issuerStartedAt = issuerStart()
      return structuredClone(p)
    })
  }

  writeAhead(id: string, commit: NonNullable<AmendmentRequest["commit"]>): AmendmentRequest {
    return this.mutate((data) => {
      const p = data.requests[id]
      if (!p || p.status !== "executing" || p.issuerPID !== process.pid) throw new Error("No reserved owner acceptance for amendment")
      if (p.commit) throw new Error("Amendment acceptance is already recorded")
      p.commit = commit
      return p
    })
  }
}
