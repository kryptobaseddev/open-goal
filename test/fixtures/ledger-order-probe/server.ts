import type { Plugin } from "@opencode/plugin"
import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { GoalApp } from "../../../src/server/app"
import { opencodeHost } from "../../../src/server/host"
import { OPENCODE_ADAPTER } from "../../../src/engine/harness"
import { Store } from "../../../src/engine/store"

// TEST ONLY (T233): read run.json synchronously at the instant a ledger event
// is appended and record what it held, so a host test can prove the engine
// persists a transition before it announces it.
const probe = process.env.OCGOAL_LEDGER_PROBE
const original = Store.prototype.ledger
Store.prototype.ledger = function (this: Store, slug, event, options) {
  if (probe && !slug.startsWith("_")) {
    const path = join(this.locate(slug), "run.json")
    const row = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined
    appendFileSync(probe, `${JSON.stringify({ event, run: row ? { status: row.status, progress: row.progress, flags: row.flags, turn: row.turn, runId: row.runId, revision: row.revision } : null })}\n`)
  }
  return original.call(this, slug, event, options)
}

export default {
  id: "opencode-goal-ledger-order-probe",
  async setup(ctx: Plugin.Context) {
    const app = new GoalApp(OPENCODE_ADAPTER, opencodeHost(ctx))
    await app.start()
    return () => app.stop()
  },
}
