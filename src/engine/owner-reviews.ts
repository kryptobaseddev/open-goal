import { randomUUID } from "node:crypto"
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { breakStale, claim, processStart, removeIfSame, startedAfter } from "./lineage-store"

export type ReviewRequest = {
  id: string
  sessionID: string
  slug: string
  lock: string
  title: string
  question: string
  createdAt: number
  expiresAt: number
  /** Target-bound lifecycle decisions have no clock expiry; legacy records
   * and sealed launch approvals remain timed by default. */
  expiryPolicy?: "time" | "target"
  issuerPID: number
  /** T309: when the issuing process started (epoch ms), so a reused pid is not taken for it. */
  issuerStartedAt?: number
  status: "pending" | "interrupted" | "executing" | "succeeded" | "rejected" | "commented" | "cancelled" | "expired" | "failed" | "withdrawn"
  formID?: string
  fieldKey?: string
  choiceValues?: Record<string, string>
  result?: string
  comment?: string
  /** T313: the session that withdrew this review before the owner answered. */
  withdrawnBy?: string
  /** Authenticated owner-message identity, when this is a direct owner command. */
  ownerMessageID?: string
}
type ReviewData<T> = { version: 1; requests: Record<string, T> }
/** An unsettled review: still open to the owner, or executing an answer. */
const OPEN: readonly string[] = ["pending", "interrupted", "executing"]
export type ReviewChoice = { value: string; label: string; description: string }

/** Clock expiry is reserved for explicitly timed/legacy reviews. */
export function reviewExpired(request: Pick<ReviewRequest, "expiresAt" | "expiryPolicy">, now = Date.now()): boolean {
  return request.expiryPolicy !== "target" && request.expiresAt < now
}

/** Interpret only the values actually offered in the bound field. Internal
 * aliases typed as custom commentary are not selectable owner consent. */
export function selectedReviewChoice(request: ReviewRequest, choices: readonly ReviewChoice[], answer: Record<string, unknown>): ReviewChoice | undefined {
  const value = request.fieldKey ? answer[request.fieldKey] : undefined
  return typeof value === "string" ? choices.find((c) => request.choiceValues?.[c.value] === value) : undefined
}

export const processAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true } catch (error: any) { return error?.code === "EPERM" }
}

let ownStart: number | undefined
/** This process's start time, as ps reports it (read once). */
export const issuerStart = (): number => ownStart ??= processStart(process.pid) ?? Date.now()

/** T309: another live process, still the one that wrote the record (not a reused pid), owns it.
 * A record with no issuerStartedAt is judged by its pid alone, never as reused. */
export function ownedElsewhere(p: Pick<ReviewRequest, "issuerPID" | "issuerStartedAt">): boolean {
  return p.issuerPID !== process.pid && processAlive(p.issuerPID) && !(p.issuerStartedAt !== undefined && startedAfter(p.issuerPID, p.issuerStartedAt))
}

/** Lock contention is waited out, briefly, rather than failed (T309). */
const LOCK_WAIT_MS = 2000
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

/** The host-owned sidecar is outside individual runs, so authoring sessions
 * can recover approvals before any run exists. A short cross-process lock
 * makes reservation one-use even when two servers share a project folder.
 *
 * T185: `fallback` files are READ-ONLY sources for a record written before the
 * project's store moved (primary first, so the live file wins on conflicts).
 * Every mutation still writes exactly `file`; the fallback bytes are never
 * rewritten. */
export class OwnerReviewStore<T extends ReviewRequest> {
  constructor(readonly file: string, readonly choices: readonly ReviewChoice[], readonly fallback: readonly string[] = []) {}
  protected reviewChoices(_request: T): readonly ReviewChoice[] { return this.choices }

  private read(): ReviewData<T> {
    const requests: Record<string, T> = {}
    // Oldest source first: a record in `file` overrides the same id elsewhere.
    for (const source of [...this.fallback].reverse().concat(this.file)) {
      if (!existsSync(source)) continue
      const data = JSON.parse(readFileSync(source, "utf8"))
      if (data?.version !== 1 || !data.requests || Array.isArray(data.requests)) throw new Error("Owner decision store is invalid; refusing consent")
      Object.assign(requests, data.requests)
    }
    return { version: 1, requests }
  }
  protected mutate<R>(fn: (data: ReviewData<T>) => R): R {
    mkdirSync(dirname(this.file), { recursive: true })
    const lock = `${this.file}.lock`
    // Do not steal an active lock. T311: the lock names its owner (pid, start
    // time, token), as the lineage lock does (T263); it is broken only when that
    // owner is gone or its pid was reused, by one breaker at a time (breakStale),
    // and released only while it is still this writer's (removeIfSame).
    // T309: a live holder is waited for, with backoff, for up to LOCK_WAIT_MS.
    const token = randomUUID()
    const started = Date.now()
    let raw: string | undefined
    for (let delay = 5; raw === undefined; delay = Math.min(delay * 2, 200)) {
      try {
        raw = claim(lock, token)
      } catch (error: any) {
        if (error?.code !== "EEXIST" || Date.now() - started >= LOCK_WAIT_MS) throw error
        breakStale(lock)
        if (existsSync(lock)) pause(delay)
      }
    }
    let closed: T[] = []
    try {
      const data = this.read()
      const open = new Set(Object.values(data.requests).filter((p) => OPEN.includes(p.status)).map((p) => p.id))
      const result = fn(data)
      // T317: every record this write took from open to settled, whichever path settled it,
      // announced only once the write is on disk (a failed write settled nothing).
      const settling = Object.values(data.requests).filter((p) => open.has(p.id) && !OPEN.includes(p.status))
      this.commit(data)
      closed = settling
      return result
    } finally {
      removeIfSame(lock, raw, token)
      for (const p of closed) this.settled(p)
    }
  }
  /** Write the whole store atomically (a temporary file renamed over it). */
  protected commit(data: ReviewData<T>): void {
    const tmp = `${this.file}.${randomUUID()}.tmp`
    const output = openSync(tmp, "wx", 0o600)
    try { writeFileSync(output, `${JSON.stringify(data, null, 2)}\n`); fsyncSync(output) } finally { closeSync(output) }
    renameSync(tmp, this.file)
  }
  /** T317: called once for each record a write of this store settled (it left pending, interrupted or executing). */
  protected settled(_request: T): void {}
  all(sessionID?: string): T[] {
    return Object.values(this.read().requests).filter((p) => !sessionID || p.sessionID === sessionID)
  }
  get(id: string): T | undefined { return this.read().requests[id] }
  /** Host-only source binding, never tool-supplied approval text. Failed
   * attempts spend the source too; cross-process duplicates cannot rebind. */
  bindOwnerMessage(id: string, ownerMessageID: string): T | undefined {
    return this.mutate((data) => {
      const p = data.requests[id]
      if (!p || !["pending", "interrupted"].includes(p.status) || p.ownerMessageID || reviewExpired(p)
        || p.issuerPID !== process.pid && processAlive(p.issuerPID)
        || Object.values(data.requests).some((r) => r.ownerMessageID === ownerMessageID)) return undefined
      p.ownerMessageID = ownerMessageID
      p.status = "pending"
      return p
    })
  }
  /** `keep` (T317) names open reviews of the session the new one stands beside instead of cancelling. */
  create(input: Omit<T, "id" | "status">, options: { keepOthers?: boolean; keep?: (p: T) => boolean } = {}): T {
    return this.mutate((data) => {
      if (!options.keepOthers) for (const p of Object.values(data.requests))
        if (p.sessionID === input.sessionID && ["pending", "interrupted"].includes(p.status) && !options.keep?.(p)) p.status = "cancelled"
      // T309: a record this process issues carries its start time beside its pid.
      const p = { ...input, ...(input.issuerPID === process.pid && input.issuerStartedAt === undefined ? { issuerStartedAt: issuerStart() } : {}), id: randomUUID(), status: "pending" } as T
      // The nonce is in the displayed question and must match the actual
      // question field. A matching label in an unrelated form is not enough.
      p.question += `\nDecision: ${p.id}`
      data.requests[p.id] = p
      return p
    })
  }
  bind(form: { id: string; sessionID: string; fields?: Array<{ key?: string; title?: string; description?: string; options?: Array<{ value: string; label: string }> }> }): T | undefined {
    const matches = (p: T) => {
      const choices = this.reviewChoices(p)
      return p.sessionID === form.sessionID && p.status === "pending" && !p.formID && !reviewExpired(p) && form.fields?.length === 1 && form.fields.some((f) => !!f.key && (f.title === p.question || f.description === p.question) && f.options?.length === choices.length && choices.every((c) => f.options?.some((o) => o.label === c.label && (o.value === c.value || o.value === c.label))))
    }
    // Most forms have nothing to do with this store. Do not fsync an empty
    // sidecar on every unrelated form; revalidate under the lock if matched.
    if (!this.all(form.sessionID).some(matches)) return undefined
    return this.mutate((data) => {
      const p = Object.values(data.requests).find(matches)
      if (!p) return undefined
      if (p.issuerPID !== process.pid && processAlive(p.issuerPID)) return undefined
      p.formID = form.id
      const field = form.fields?.find((f) => f.title === p.question || f.description === p.question)
      p.fieldKey = field?.key
      p.choiceValues = Object.fromEntries(this.reviewChoices(p).map((c) => [c.value, field!.options!.find((o) => o.label === c.label)!.value]))
      return p
    })
  }
  byForm(sessionID: string, formID: string): T | undefined {
    return this.all(sessionID).find((p) => p.formID === formID)
  }
  update(id: string, change: Partial<Pick<ReviewRequest, "status" | "result" | "comment">>): T {
    return this.mutate((data) => {
      const p = data.requests[id]
      if (!p) throw new Error("Unknown owner decision")
      Object.assign(p, change)
      return p
    })
  }
  reopenForm(id: string): T | undefined {
    return this.mutate((data) => {
      const p = data.requests[id]
      if (!p || !["pending", "interrupted"].includes(p.status)) return undefined
      p.status = "pending"
      delete p.formID
      delete p.fieldKey
      delete p.choiceValues
      return p
    })
  }
  interruptForm(id: string): T | undefined {
    return this.mutate((data) => {
      const p = data.requests[id]
      if (!p || p.status !== "pending") return undefined
      p.status = "interrupted"
      p.result = "The form was dismissed or interrupted by the host; no operation was authorized."
      delete p.formID
      delete p.fieldKey
      delete p.choiceValues
      return p
    })
  }
  /** T313: take back an unanswered review, one way and under the lock, so a
   * reservation racing it either wins (and this returns undefined) or loses. */
  withdraw(id: string, by: string, result: string): T | undefined {
    return this.mutate((data) => {
      const p = data.requests[id]
      if (!p || !["pending", "interrupted"].includes(p.status)) return undefined
      Object.assign(p, { status: "withdrawn", withdrawnBy: by, result })
      return p
    })
  }
  reserve(id: string): T | undefined {
    return this.mutate((data) => {
      const p = data.requests[id]
      if (!p || p.status !== "pending") return undefined
      // Different processes can create separate proposals for the same real
      // message. Enforce consumption under THIS cross-process lock, not only
      // with an earlier all() read in the caller.
      if (p.ownerMessageID && Object.values(data.requests).some((other) => other.id !== id
        && other.ownerMessageID === p.ownerMessageID && ["executing", "succeeded", "failed"].includes(other.status))) return undefined
      if (reviewExpired(p)) { p.status = "expired"; return undefined }
      if (p.issuerPID !== process.pid && processAlive(p.issuerPID)) return undefined
      p.status = "executing"
      p.issuerPID = process.pid
      p.issuerStartedAt = issuerStart()
      return p
    })
  }
}
