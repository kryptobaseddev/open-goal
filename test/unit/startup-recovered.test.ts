import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GoalApp } from "../../src/server/app"
import { OPENCODE_ADAPTER } from "../../src/engine/harness"
import { fakeHost } from "./fake-host"

// T236: the snapshot's engine.recovered is what reload waiters (reloadRecovered
// in test/host/goal.helpers.ts) treat as "the new engine finished its startup
// recovery". It flipped once the owner reviews settled while the clean
// restart's resumes were still queued, so a waiter could act before the
// resumed run's restart-resume. It must wait for both.

test("engine.recovered flips only after the clean-restart resumes settle, not on the owner reviews alone", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocg-startup-recovered-"))
  try {
    const app = new GoalApp(OPENCODE_ADAPTER, fakeHost({ location: { directory: root }, options: {} })) as any
    const state = { sessionID: "ses_a", runId: "run_a", slug: "demo", status: "running", lock: "lock_a", turn: 3 }
    app.runs.set(state.sessionID, state)
    app.pendingResumes.push(state)
    app.recoverOwnerReviews = async () => {}
    app.contractOf = () => ({})
    const ledger: string[] = []
    app.store.ledger = (_slug: string, event: { type: string }) => { ledger.push(event.type) }
    let release!: () => void
    const admitted = new Promise<void>((resolve) => { release = resolve })
    app.admit = () => admitted

    const done = app.deferredRecovery()
    await Bun.sleep(20)
    // The reviews settled and the resume reached its admission, which is held.
    expect(ledger).toEqual(["restart-resume"])
    expect(app.startupRecovered).toBe(false)
    release()
    await done
    expect(app.startupRecovered).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a resume whose verify() throws is ledgered as resume-recovery-error with its goal and a sanitized reason", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocg-startup-recovered-"))
  try {
    const app = new GoalApp(OPENCODE_ADAPTER, fakeHost({ location: { directory: root }, options: {} })) as any
    const state = { sessionID: "ses_v", runId: "run_v", slug: "verify-demo", status: "running", lock: "lock_v", turn: 2, claim: { summary: "done" } }
    app.runs.set(state.sessionID, state)
    app.pendingResumes.push(state)
    app.recoverOwnerReviews = async () => {}
    app.contractOf = () => ({})
    const ledger: Array<{ slug: string; event: Record<string, unknown> }> = []
    app.store.ledger = (slug: string, event: Record<string, unknown>) => { ledger.push({ slug, event }) }
    app.verify = async () => { throw new Error(`verifier\n  exploded\t${"x".repeat(400)}`) }

    await app.deferredRecovery()
    const failure = ledger.find((e) => e.event.type === "resume-recovery-error")
    expect(failure?.slug).toBe("verify-demo")
    expect(failure?.event).toMatchObject({ slug: "verify-demo", runId: "run_v" })
    const reason = String(failure?.event.reason)
    expect(reason.startsWith("verifier exploded x")).toBe(true)
    expect(reason).not.toMatch(/[\n\t]/)
    expect(reason.length).toBe(300)
    // The rejected job still settled: recovery is reported, not hung.
    expect(app.startupRecovered).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("engine.recovered waits for every restart resume job to settle, not only the first (T256)", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocg-startup-recovered-"))
  try {
    const app = new GoalApp(OPENCODE_ADAPTER, fakeHost({ location: { directory: root }, options: {} })) as any
    const a = { sessionID: "ses_a", runId: "run_a", slug: "alpha", status: "running", lock: "lock_a", turn: 1 }
    const b = { sessionID: "ses_b", runId: "run_b", slug: "beta", status: "running", lock: "lock_b", turn: 1 }
    app.runs.set(a.sessionID, a)
    app.runs.set(b.sessionID, b)
    app.pendingResumes.push(a, b)
    app.recoverOwnerReviews = async () => {}
    app.contractOf = () => ({})
    app.store.ledger = () => {}
    let releaseA!: () => void
    let releaseB!: () => void
    const settledA = new Promise<void>((resolve) => { releaseA = resolve })
    const settledB = new Promise<void>((resolve) => { releaseB = resolve })
    const admitted: string[] = []
    app.admit = (state: { slug: string }) => {
      admitted.push(state.slug)
      return state.slug === "alpha" ? settledA : settledB
    }

    const done = app.deferredRecovery()
    await Bun.sleep(20)
    expect(admitted).toEqual(["alpha"])
    releaseA()
    // the first job settled and the serial queue reached the second, which is still running
    for (let i = 0; i < 100 && admitted.length < 2; i++) await Bun.sleep(10)
    expect(admitted).toEqual(["alpha", "beta"])
    expect(app.startupRecovered).toBe(false)
    releaseB()
    await done
    expect(app.startupRecovered).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a stop() during recovery leaves startupRecovered false", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocg-startup-recovered-"))
  try {
    const app = new GoalApp(OPENCODE_ADAPTER, fakeHost({ location: { directory: root }, options: {} })) as any
    const state = { sessionID: "ses_s", runId: "run_s", slug: "demo", status: "running", lock: "lock_s", turn: 1 }
    app.runs.set(state.sessionID, state)
    app.pendingResumes.push(state)
    app.recoverOwnerReviews = async () => {}
    app.contractOf = () => ({})
    app.store.ledger = () => {}
    let release!: () => void
    app.admit = () => new Promise<void>((resolve) => { release = resolve })

    const done = app.deferredRecovery()
    await Bun.sleep(20)
    await app.stop()
    release()
    await done
    expect(app.disposed).toBe(true)
    expect(app.startupRecovered).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a disposed engine never reports a recovery it did not run", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocg-startup-recovered-"))
  try {
    const app = new GoalApp(OPENCODE_ADAPTER, fakeHost({ location: { directory: root }, options: {} })) as any
    app.disposed = true
    await app.deferredRecovery()
    expect(app.startupRecovered).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
