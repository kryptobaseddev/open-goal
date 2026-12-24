import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
// Store.dir and contractPath place the goal in the resolved store; run.json is read back from there.
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun, type RunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"
import { tick } from "../../src/engine/tick"

// T351: a Stop-tick run whose wall budget has run out enters wrap-up once (run.json wrapup: true and a ledger
// wrapup line) and the next Stop stops it on its budget, instead of logging "admit ... wrapup" every Stop while
// run.json keeps wrapup: false and status running (the T346 bench copy).

const SLUG = "demo"
const GOAL = `schema: goal/v1
id: ${SLUG}
title: wall budget wrap-up
intent:
  verbatim: "make proof.txt exist"
outcome: proof.txt exists
non_goals: [other edits]
criteria:
  - id: C1
    statement: proof.txt SHALL exist
    check: {kind: file, path: proof.txt}
plan:
  - {id: S1, title: Write proof.txt, proves: [C1]}
budget: {wall: 1m}
`
const CLAUDE = { name: "claude" as const, version: null, capabilities: null }
const STOP = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_A" })
const env = { CLEO_HOOK_PROVIDER: "claude-code" }

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

function project(): { root: string; store: Store; state: RunState; parsed: ReturnType<typeof parseContract> } {
  const root = mkdtempSync(join(tmpdir(), "ocg-t351-"))
  dirs.push(root)
  const store = new Store(root, undefined, { log: () => {} })
  mkdirSync(store.dir(SLUG), { recursive: true })
  writeFileSync(store.contractPath(SLUG), GOAL)
  const parsed = parseContract(GOAL, { slug: SLUG })
  const state = initialRun(parsed.contract!, { sessionID: "ses_A", runId: "run1", lock: parsed.lock, now: 999_000, harness: CLAUDE })
  state.turn = 6
  state.activeMs = 60_000 // the 1m wall budget is already spent
  state.activeSince = 999_000
  return { root, store, state, parsed }
}

const readRun = (store: Store) => JSON.parse(readFileSync(join(store.dir(SLUG), "run.json"), "utf8")) as RunState

describe("a Stop-tick run past its wall budget wraps up once and then stops (T351)", () => {
  test("the first Stop sets run.json wrapup true and journals one wrapup line; the next Stop stops it on its budget", async () => {
    const p = project()
    expect(p.store.writeRun(p.state).written).toBe(true)
    p.store.ledger(SLUG, { type: "start", runId: "run1", sessionID: "ses_A", lock: p.parsed.lock })
    const deps = { root: p.root, store: p.store, recentEvents: (slug: string, n: number) => p.store.recent(slug, n), env, payload: STOP, fingerprint: () => undefined }

    const first = await tick({ ...deps, now: 1_000_000 })
    expect(JSON.parse(first.stdout)).toMatchObject({ decision: "block" })
    expect(first.log.join(" ")).toContain("continuing with the wrapup continuation")
    const afterFirst = readRun(p.store)
    expect(afterFirst.status).toBe("running")
    expect(afterFirst.wrapup).toBe(true)
    const events = p.store.recent(SLUG, 100)
    const wrapups = events.filter((e) => e.type === "wrapup")
    expect(wrapups).toHaveLength(1)
    expect(wrapups[0]).toMatchObject({ type: "wrapup", backstop: false })
    expect((wrapups[0] as any).ratio).toBeGreaterThanOrEqual(1)

    // the next Stop sees wrapup true and the spent budget, and stops the run on its budget instead of admitting again
    const second = await tick({ ...deps, now: 1_000_100 })
    expect(JSON.parse(second.stdout)).toEqual({ final: false })
    expect(second.log.join(" ")).not.toContain("continuing with the wrapup continuation")
    const afterSecond = readRun(p.store)
    expect(afterSecond.status).toBe("budget_limited")
    expect(afterSecond.wrapup).toBe(true)
    expect(p.store.recent(SLUG, 100).filter((e) => e.type === "wrapup")).toHaveLength(1)
  })

  test("a run whose wall budget is spent but whose wrap-up already happened stops immediately (no second admit)", async () => {
    const p = project()
    p.state.wrapup = true
    expect(p.store.writeRun(p.state).written).toBe(true)
    p.store.ledger(SLUG, { type: "start", runId: "run1", sessionID: "ses_A", lock: p.parsed.lock })
    const result = await tick({ root: p.root, store: p.store, recentEvents: (slug: string, n: number) => p.store.recent(slug, n), env, payload: STOP, fingerprint: () => undefined, now: 1_000_000 })
    expect(JSON.parse(result.stdout)).toEqual({ final: false })
    expect(result.log.join(" ")).not.toContain("continuing with the wrapup continuation")
    expect(readRun(p.store).status).toBe("budget_limited")
    expect(p.store.recent(SLUG, 100).filter((e) => e.type === "wrapup")).toHaveLength(0)
  })
})
