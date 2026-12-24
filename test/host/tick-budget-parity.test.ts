import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun } from "../../src/engine/state"
import { Store } from "../../src/engine/store"
import { tick } from "../../src/engine/tick"
import { goalHost, ledger, newSession, script, waitLedger, waitStatus } from "./goal.helpers"

// T354 round 2: drive BOTH the OpenCode engine and the Stop tick to a budget stop and compare their budget_limited
// ledger line and post-goal summary finding.

const BUDGET_GOAL = `schema: goal/v1
id: onabudget
title: Runs out of budget
intent:
  verbatim: v
outcome: done.txt exists
non_goals: [x]
budget:
  turns: 2
criteria:
  - id: C1
    statement: done.txt SHALL exist
    check: {kind: file, path: done.txt}
plan:
  - {id: S1, title: Write done.txt, proves: [C1]}
`
const CLAUDE = { name: "claude" as const, version: null, capabilities: null }
const STOP = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_A" })
const env = { ...process.env, CLEO_HOOK_PROVIDER: "claude-code" }

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const withoutT = ({ t: _t, ...rest }: Record<string, unknown>) => rest

test("a budget stop's budget_limited ledger line and summary finding match between the OpenCode engine and the tick (T354 round 2)", async () => {
  // ── the OpenCode engine path ──
  const host = await goalHost(script(() => ({ text: "Working on it." })), { ".opencode/goals/onabudget/goal.yaml": BUDGET_GOAL })
  let engineEvents: Array<Record<string, unknown>>
  let engineSummary: Record<string, unknown>
  try {
    const session = await newSession(host)
    await host.client.session.command({ sessionID: session, name: "goal", text: "start onabudget" } as any)
    await waitStatus(host, ["budget_limited"], 90000, "onabudget")
    // run.json reaches budget_limited before summarize() writes its summary ledger line; wait for the line.
    engineEvents = (await waitLedger(host, "onabudget", (all) => all.some((e) => e.type === "summary" && e.status === "budget_limited"), 20000)) as unknown as Array<Record<string, unknown>>
    const summaryEvent = engineEvents.find((e) => e.type === "summary" && e.status === "budget_limited")!
    engineSummary = JSON.parse(await host.readProject(relative(host.project, String(summaryEvent.file))))
  } finally {
    await host.stop()
  }

  // ── the Stop-tick path, same contract and same two-turn budget ──
  const root = mkdtempSync(join(tmpdir(), "ocg-t354-parity-"))
  dirs.push(root)
  const store = new Store(root, undefined, { log: () => {} })
  mkdirSync(store.dir("onabudget"), { recursive: true })
  writeFileSync(store.contractPath("onabudget"), BUDGET_GOAL)
  const parsed = parseContract(BUDGET_GOAL, { slug: "onabudget" })
  const state = initialRun(parsed.contract!, { sessionID: "ses_A", runId: "run1", lock: parsed.lock, now: 1_000, harness: CLAUDE })
  state.turn = 1
  expect(store.writeRun(state).written).toBe(true)
  store.ledger("onabudget", { type: "start", runId: "run1", sessionID: "ses_A", lock: parsed.lock })
  const deps = { root, store, recentEvents: (slug: string, n: number) => store.recent(slug, n).map((e) => ({ ...e })), env, payload: STOP, fingerprint: () => undefined }
  // first Stop: the wrap-up continuation; second Stop: the budget stop
  await tick({ ...deps, now: 2_000 })
  const second = await tick({ ...deps, now: 2_100 })
  expect(JSON.parse(second.stdout)).toEqual({ final: false })
  expect(store.readRun("onabudget")!.status).toBe("budget_limited")
  const tickEvents = store.recent("onabudget", 200) as unknown as Array<Record<string, unknown>>
  const tickSummaryEvent = tickEvents.find((e) => e.type === "summary" && e.status === "budget_limited")!
  const tickSummary = JSON.parse(readFileSync(String(tickSummaryEvent.file), "utf8")) as Record<string, any>

  const engineBudget = engineEvents.find((e) => e.type === "budget_limited")!
  const tickBudget = tickEvents.find((e) => e.type === "budget_limited")!
  expect(engineBudget).toBeDefined()
  expect(tickBudget).toBeDefined()
  expect(withoutT(tickBudget)).toEqual(withoutT(engineBudget))
  expect(tickSummary.status).toBe(engineSummary.status)
  expect(tickSummary.headline).toBe(engineSummary.headline)
  expect(tickSummary.findings).toEqual(engineSummary.findings)
  expect(tickSummary.findings).toContainEqual({ kind: "budget_limited", text: "the run hit its budget" })
  expect((engineSummary.findings as any[]).some((f) => f.kind === "budget_limited" && f.text === "the run hit its budget")).toBe(true)
}, 150000)
