import { expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DecisionStore, type DecisionRequest } from "../../src/engine/decisions"

/** A store whose next write fails after its change was made in memory (a full disk, say). */
class FailingStore extends DecisionStore {
  failNext = false
  protected commit(data: any) {
    if (this.failNext) { this.failNext = false; throw new Error("ENOSPC: no space left on device") }
    super.commit(data)
  }
}

// T317: every decision this process settles is announced once, whatever settled
// it (close, create's supersede, withdraw), after the current synchronous step.

const store = () => new DecisionStore(join(mkdtempSync(join(tmpdir(), "settled-")), "decisions.json"))
const input = (sessionID: string) => ({ sessionID, slug: "demo", lock: "a".repeat(64), title: "t", question: "q", createdAt: Date.now(), expiresAt: 0, expiryPolicy: "target" as const,
  issuerPID: process.pid, kind: "needs_review" as const, message: { id: "m", level: "info", text: "x", choices: [] } as any, target: { slug: "demo", lock: "a".repeat(64), status: "waiting" }, candidates: {}, extra: {} })

test("create's supersede, close and withdraw each announce the settled decision once, after the synchronous step", async () => {
  const decisions = store()
  const seen: Array<{ id: string; status: string; via: string; message?: string }> = []
  decisions.onSettled = (p: DecisionRequest, close) => seen.push({ id: p.id, status: p.status, ...close })
  const a = decisions.create(input("s1"))
  const b = decisions.create(input("s1"))
  // (b): nothing is announced inside the step that created b, so b can be published first.
  expect(seen).toEqual([])
  await Promise.resolve()
  expect(seen).toEqual([{ id: a.id, status: "cancelled", via: "superseded" }])
  decisions.close(b.id, { status: "rejected", result: "no" }, "form-guidance", "declined")
  const c = decisions.create(input("s2"))
  decisions.expectClose(c.id, "withdrawn", "taken back")
  decisions.withdraw(c.id, "s2", "w")
  // Settling an already settled record announces nothing.
  decisions.close(b.id, { status: "cancelled" }, "superseded")
  await Promise.resolve()
  expect(seen.slice(1)).toEqual([
    { id: b.id, status: "rejected", via: "form-guidance", message: "declined" },
    { id: c.id, status: "withdrawn", via: "withdrawn", message: "taken back" },
  ])
})

test("a write that fails announces nothing: the record is still pending on disk", async () => {
  const decisions = new FailingStore(join(mkdtempSync(join(tmpdir(), "settled-")), "decisions.json"))
  const seen: string[] = []
  decisions.onSettled = (p) => seen.push(p.id)
  const a = decisions.create(input("s1"))
  decisions.failNext = true
  expect(() => decisions.close(a.id, { status: "rejected" }, "form-guidance")).toThrow("ENOSPC")
  decisions.failNext = true
  expect(() => decisions.create(input("s1"))).toThrow("ENOSPC")
  await Promise.resolve()
  expect(seen).toEqual([])
  expect(decisions.get(a.id)?.status).toBe("pending")
  // The same close, written, is announced once with its own via.
  const via: string[] = []
  decisions.onSettled = (p, close) => via.push(`${p.id} ${close.via}`)
  decisions.close(a.id, { status: "rejected" }, "form-guidance")
  await Promise.resolve()
  expect(via).toEqual([`${a.id} form-guidance`])
})

test("a decision kept beside a new one is not announced; reserve and its failure back to interrupted are not settlements", async () => {
  const decisions = store()
  const seen: string[] = []
  decisions.onSettled = (p) => seen.push(p.id)
  const a = decisions.create(input("s1"))
  decisions.create(input("s1"), { keep: (p) => p.id === a.id })
  decisions.reserve(a.id)
  decisions.update(a.id, { status: "interrupted" })
  await Promise.resolve()
  expect(seen).toEqual([])
})
