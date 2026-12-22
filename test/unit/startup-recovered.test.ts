import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GoalApp } from "../../src/server/app"

// T236: the snapshot's engine.recovered is what reload waiters (reloadRecovered
// in test/host/goal.helpers.ts) treat as "the new engine finished its startup
// recovery". It flipped once the owner reviews settled while the clean
// restart's resumes were still queued, so a waiter could act before the
// resumed run's restart-resume. It must wait for both.

test("engine.recovered flips only after the clean-restart resumes settle, not on the owner reviews alone", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocg-startup-recovered-"))
  try {
    const app = new GoalApp({ location: { directory: root }, options: {} } as any) as any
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

test("a disposed engine never reports a recovery it did not run", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocg-startup-recovered-"))
  try {
    const app = new GoalApp({ location: { directory: root }, options: {} } as any) as any
    app.disposed = true
    await app.deferredRecovery()
    expect(app.startupRecovered).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
