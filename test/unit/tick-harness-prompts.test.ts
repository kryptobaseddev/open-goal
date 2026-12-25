import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun, type RunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"
import { tick } from "../../src/engine/tick"
import { verifyClaim } from "../../src/verify/pipeline"

// T356 round 2: the strings a live Stop tick sends a tick harness (continuation, recovery/blocker, wrap-up, verification
// feedback) are the harness-aware ones and name only commands that run; the lock-mismatch verdict says re-locking needs
// OpenCode on a tick harness.

const SLUG = "demo"
const BASE = `schema: goal/v1
id: demo
title: tick prompt demo
intent:
  verbatim: "x"
outcome: proof.txt exists
non_goals: [z]
criteria:
  - id: C1
    statement: proof.txt SHALL exist
    check: {kind: file, path: proof.txt}
plan:
  - {id: S1, title: Write proof.txt, proves: [C1]}
`
const NO_BUDGET = BASE
const BUDGETED = `${BASE}budget: {wall: 1m}\n`
const CLAUDE = { name: "claude" as const, version: null, capabilities: null }
const env = { CLEO_HOOK_PROVIDER: "claude-code" }
const FORBIDDEN = /\bgoal_(?:progress|claim|block|flag|wait|manage|validate|verdict)\b/
const OGC_CLAIM_COMMAND = 'ocg claim --summary "<what changed>" --evidence C1="<note>"'
const STOP = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_A" })

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

function project(goal: string, run: (parsed: ReturnType<typeof parseContract>) => RunState = (parsed) => initialRun(parsed.contract!, { sessionID: "ses_A", runId: "run1", lock: parsed.lock, now: 999_000, harness: CLAUDE })) {
  const root = mkdtempSync(join(tmpdir(), "ocg-t356-prompt-"))
  dirs.push(root)
  const store = new Store(root, undefined, { log: () => {} })
  mkdirSync(store.dir(SLUG), { recursive: true })
  writeFileSync(store.contractPath(SLUG), goal)
  const parsed = parseContract(goal, { slug: SLUG })
  const state = run(parsed)
  expect(store.writeRun(state).written).toBe(true)
  store.ledger(SLUG, { type: "start", runId: state.runId, sessionID: state.sessionID, lock: state.lock })
  const deps = { root, store, recentEvents: (slug: string, n: number) => store.recent(slug, n), env, payload: STOP, fingerprint: () => undefined }
  return { root, store, parsed, state, deps }
}

describe("a live tick sends a tick harness only harness-aware prompts (T356 round 2)", () => {
  test("continuation and recovery (blocker) reasons name no goal_* tool and keep the blocker wording", async () => {
    const p = project(NO_BUDGET, (parsed) => {
      const s = initialRun(parsed.contract!, { sessionID: "ses_A", runId: "run1", lock: parsed.lock, now: 999_000, harness: CLAUDE })
      s.turn = 1
      s.blocker = { key: "await-owner", count: 1, reason: "needs an API key", lastTurn: 1 }
      return s
    })
    const first = await tick({ ...p.deps, now: 10_000 })
    const reason1 = String((JSON.parse(first.stdout) as { reason?: string }).reason)
    expect(first.stdout).toContain('"decision":"block"')
    expect(reason1).not.toMatch(FORBIDDEN)
    expect(reason1).toContain("Continue the goal from its current state")
    expect(reason1).toContain("ocg progress --summary")
    expect(reason1).toContain('Reported blocker "await-owner"')
    expect(reason1).not.toContain("goal_progress")

    const second = await tick({ ...p.deps, now: 10_100 })
    const reason2 = String((JSON.parse(second.stdout) as { reason?: string }).reason)
    expect(second.stdout).toContain('"decision":"block"')
    expect(reason2).not.toMatch(FORBIDDEN)
    expect(reason2).toContain("stop and state the blocker")
    expect(reason2).not.toContain("goal_block")
  })

  test("the wrap-up continuation explains the automatic checkpoint without requiring a commit or file edit", async () => {
    const p = project(BUDGETED, (parsed) => {
      const s = initialRun(parsed.contract!, { sessionID: "ses_A", runId: "run1", lock: parsed.lock, now: 999_000, harness: CLAUDE })
      s.turn = 6
      s.activeMs = 60_000
      s.activeSince = 999_000
      return s
    })
    const first = await tick({ ...p.deps, now: 1_000_000 })
    const reason = String((JSON.parse(first.stdout) as { reason?: string }).reason)
    expect(first.stdout).toContain('"decision":"block"')
    expect(reason).not.toMatch(FORBIDDEN)
    expect(reason).toContain("automatically saves a checkpoint using the last recorded next action or a fallback based on open work")
    expect(reason).toContain("No commit or file edit is required")
    expect(reason).toContain("ocg progress --summary")
    expect(reason).toContain("the tick counts commits and edits as progress")
    expect(reason).not.toContain("goal_progress")
  })

  test("a diverged goal.yaml renders the locked snapshot plan, never the unlocked file (T373)", async () => {
    const p = project(NO_BUDGET, (parsed) => {
      const s = initialRun(parsed.contract!, { sessionID: "ses_A", runId: "run1", lock: parsed.lock, now: 999_000, harness: CLAUDE })
      s.turn = 1
      return s
    })
    p.store.writeContractSnapshot(SLUG, p.state.runId, p.state.lock, NO_BUDGET)
    const unlocked = NO_BUDGET.replace(
      "  - {id: S1, title: Write proof.txt, proves: [C1]}",
      "  - {id: S1, title: Write proof.txt, proves: [C1]}\n  - {id: S2, title: Unlocked plan step, proves: []}",
    )
    writeFileSync(p.store.contractPath(SLUG), unlocked)
    const result = await tick({ ...p.deps, now: 10_000 })
    const reason = String((JSON.parse(result.stdout) as { reason?: string }).reason)
    expect(result.stdout).toContain('"decision":"block"')
    expect(reason).toContain("Plan: S1 active")
    expect(reason).not.toContain("S2")
    expect(reason).not.toContain("Unlocked plan step")
  })

  test("verification feedback through the tick names the claim command that runs and says re-locking a changed contract needs OpenCode", async () => {
    const original = NO_BUDGET
    const changed = NO_BUDGET.replace("title: tick prompt demo", "title: tick prompt demo (edited)")
    const p = project(original, (parsed) => {
      const s = initialRun(parsed.contract!, { sessionID: "ses_A", runId: "run1", lock: parsed.lock, now: 999_000, harness: CLAUDE })
      s.turn = 4
      s.claim = { at: 1, turn: 4, summary: "proof.txt written", evidence: { C1: "proof.txt exists" } }
      return s
    })
    // the contract is edited after the run started, so the lock no longer matches
    writeFileSync(p.store.contractPath(SLUG), changed)
    const result = await tick({
      ...p.deps,
      now: 11_000,
      verify: (run, contract, contractText) => verifyClaim(contract, run, { root: p.root, contractText }),
    })
    const reason = String((JSON.parse(result.stdout) as { reason?: string }).reason)
    expect(result.stdout).toContain('"decision":"block"')
    expect(reason).not.toMatch(FORBIDDEN)
    expect(reason).toContain("goal.yaml changed since the run started")
    expect(reason).toContain("from OpenCode")
    expect(reason).toContain("/goal amend confirm")
    expect(reason).toContain(OGC_CLAIM_COMMAND)
    expect(reason).not.toContain("goal_progress")
  })
})
