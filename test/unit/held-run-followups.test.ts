import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { applyOwnerAction, type OwnerActionHost } from "../../src/engine/owner-actions"
import { initialRun, resumeAfterBudgetAmend, setStatus, type RunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"
import { tick } from "../../src/engine/tick"
import { boundStatusOf } from "../../src/cli/goal-state"

// T367: held-run follow-ups from #191 — resume after a confirmed budget amend, unbound held binding,
// rebound held Stops without false bound-unseen lines, and paused/backstop Stops read-only.

const SLUG = "demo"
const BIN = join(import.meta.dir, "../../cli/ocg.ts")
const BUN = Bun.which("bun")
const CLAUDE = { name: "claude" as const, version: null, capabilities: null }
const STOP_A = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_A" })
const STOP_B = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_B" })
const STOP_C = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_C" })
const env = { CLEO_HOOK_PROVIDER: "claude-code" }

const goalText = (wall: string) => `schema: goal/v1
id: ${SLUG}
title: held-run follow-ups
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
budget: {wall: ${wall}}
`

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

function project(wall = "1m"): { root: string; store: Store; parsed: ReturnType<typeof parseContract> } {
  const root = mkdtempSync(join(tmpdir(), "ocg-t367-"))
  dirs.push(root)
  const store = new Store(root, undefined, { log: () => {} })
  mkdirSync(store.dir(SLUG), { recursive: true })
  writeFileSync(store.contractPath(SLUG), goalText(wall))
  return { root, store, parsed: parseContract(goalText(wall), { slug: SLUG }) }
}

const readRun = (store: Store) => JSON.parse(readFileSync(join(store.dir(SLUG), "run.json"), "utf8")) as RunState
const ledgerOf = (store: Store) => store.all(SLUG) as Array<Record<string, unknown> & { type: string }>

describe("after a confirmed budget amend, the run resumes and the next Stop drives it (T367 AC1)", () => {
  const oldGoal = goalText("1m")
  const newGoal = goalText("5m")
  const oldContract = parseContract(oldGoal, { slug: SLUG }).contract!
  const newParsed = parseContract(newGoal, { slug: SLUG })
  const newContract = newParsed.contract!

  function heldRun(): RunState {
    const state = initialRun(oldContract, { sessionID: "ses_A", runId: "run1", lock: parseContract(oldGoal, { slug: SLUG }).lock, harness: CLAUDE, now: 999_000 })
    state.turn = 5
    state.activeMs = 60_000
    state.activeSince = null
    state.wrapup = true
    state.counters = { noProgress: 2, failures: 1 }
    state.blocker = { key: "k", reason: "stuck", count: 1, lastTurn: 4 }
    setStatus(state, "budget_limited", "budget used", 1_000_000)
    return state
  }

  test("the pure amendment rule resumes only a budget/backstop hold whose limit the amended contract lifted", () => {
    const budget = heldRun()
    expect(resumeAfterBudgetAmend(budget, oldContract, 1_000_100)).toBe(false)
    expect(budget.status).toBe("budget_limited")
    expect(resumeAfterBudgetAmend(budget, newContract, 1_000_100)).toBe(true)
    expect(budget.status).toBe("running")
    expect(budget.wrapup).toBe(false)
    expect(budget.counters).toEqual({ noProgress: 0, failures: 0 })
    expect(budget.blocker).toBeUndefined()
    expect(budget.turn).toBe(5)

    const backstop = heldRun()
    backstop.status = "backstop_limited"
    expect(resumeAfterBudgetAmend(backstop, oldContract, 1_000_100)).toBe(false) // wall budget lifts nothing for a backstop
    expect(resumeAfterBudgetAmend(backstop, newContract, 1_000_100)).toBe(false) // still no turns
    const withTurns = parseContract(goalText("1m").replace("budget: {wall: 1m}", "budget: {turns: 10}"), { slug: SLUG }).contract!
    expect(resumeAfterBudgetAmend(backstop, withTurns, 1_000_100)).toBe(true)
    expect(backstop.status as string).toBe("running")

    const paused = heldRun()
    paused.status = "paused"
    expect(resumeAfterBudgetAmend(paused, oldContract, 1_000_100)).toBe(false)
    expect(paused.status).toBe("paused")
  })

  test("/goal resume refuses while the budget is still spent and resumes once the amended contract lifts it", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocg-t367-resume-"))
    dirs.push(root)
    const state = heldRun()
    const persisted: string[] = []
    const admitted: string[] = []
    const host = {
      timers: new Map(), runs: new Map([["ses_A", state]]), loaded: new Map(),
      persist: (s: RunState) => { persisted.push(s.status); return { written: true } },
      transcript: async () => {},
      factsOf: () => ({ busy: false }),
      executionRoot: () => root,
      admit: async (_s: RunState, kind: string) => { admitted.push(kind) },
    } as unknown as OwnerActionHost
    const refused = await applyOwnerAction(host, { sessionID: "ses_A", action: "resume", state, contract: oldContract })
    expect(refused.ok).toBe(false)
    expect(refused.message).toContain("Raise budget in goal.yaml and amend it, then resume")
    expect(state.status).toBe("budget_limited")
    expect(persisted).toEqual([])
    expect(admitted).toEqual([])

    const resumed = await applyOwnerAction(host, { sessionID: "ses_A", action: "resume", state, contract: newContract })
    expect(resumed).toMatchObject({ ok: true })
    expect(state.status).toBe("running")
    expect(state.wrapup).toBe(false)
    expect(state.counters).toEqual({ noProgress: 0, failures: 0 })
    expect(state.blocker).toBeUndefined()
    expect(persisted).toEqual(["running"])
    expect(admitted).toEqual(["resume"])
  })

  test("ocg resume refuses an unconfirmed budget edit, resumes the confirmed amended run, and the next Stop drives it", async () => {
    if (!BUN) return
    const p = project("1m")
    const oldLock = p.parsed.lock
    const newParsed = parseContract(goalText("5m"), { slug: SLUG })
    const state = initialRun(p.parsed.contract!, { sessionID: "ses_A", runId: "run1", lock: oldLock, harness: CLAUDE, now: 999_000 })
    state.turn = 5
    state.activeMs = 60_000
    state.activeSince = null
    state.wrapup = true
    setStatus(state, "budget_limited", "budget used", 1_000_000)
    expect(p.store.writeRun(state).written).toBe(true)
    p.store.ledger(SLUG, { type: "start", runId: "run1", sessionID: "ses_A", lock: oldLock, boundSessionID: "ses_A", boundHarness: "claude" })

    // The owner edited goal.yaml but has not confirmed the amendment: the locked contract is still the old one.
    writeFileSync(p.store.contractPath(SLUG), goalText("5m"))
    const cli = (args: string[]) => {
      const cleanup: Record<string, string> = {}
      const runEnv: Record<string, string> = { ...(process.env as Record<string, string>) }
      for (const key of ["CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "CODEX_THREAD_ID", "CLEO_SESSION_ID", "CLEO_AGENT_ID"]) { cleanup[key] = runEnv[key] ?? ""; delete runEnv[key] }
      const r = spawnSync(BUN, [BIN, ...args], { cwd: p.root, env: { ...runEnv, ...env }, encoding: "utf8", timeout: 30_000 })
      return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" }
    }
    const unconfirmed = cli(["resume", SLUG])
    expect(unconfirmed.code).toBe(1)
    expect(unconfirmed.stderr).toContain("Raise budget in goal.yaml and amend it")
    expect(readRun(p.store)).toMatchObject({ status: "budget_limited", wrapup: true, turn: 5, lock: oldLock })
    expect(p.store.all(SLUG).some((e) => e.type === "resumed")).toBe(false)

    // A confirmed amendment moves the run's lock and the snapshot to the raised budget.
    const confirmed = readRun(p.store)
    confirmed.lock = newParsed.lock
    p.store.writeContractSnapshot(SLUG, confirmed.runId, newParsed.lock, goalText("5m"))
    expect(p.store.writeRun(confirmed).written).toBe(true)
    const resumed = cli(["resume", SLUG])
    expect(resumed.code, resumed.stderr).toBe(0)
    expect(JSON.parse(resumed.stdout)).toMatchObject({ ok: true, slug: SLUG, runId: "run1", status: "running" })
    const after = readRun(p.store)
    expect(after).toMatchObject({ status: "running", wrapup: false, turn: 5 })
    expect(after.counters).toEqual({ noProgress: 0, failures: 0 })
    expect(ledgerOf(p.store).find((e) => e.type === "resumed")).toMatchObject({ type: "resumed", by: "owner", source: "ocg-resume", lock: newParsed.lock, turn: 5 })

    // The next Stop drives the resumed run: it records the turn and continues inside the amended budget.
    const fp = { calls: 0 }
    const stop = await tick({
      root: p.root,
      store: p.store,
      recentEvents: (slug, n) => p.store.recent(slug, n).map((e) => ({ ...e })),
      env,
      payload: STOP_A,
      fingerprint: () => { fp.calls++; return "fp-next" },
      now: 1_000_200,
    })
    expect(JSON.parse(stop.stdout)).toMatchObject({ decision: "block" })
    expect(fp.calls).toBe(1)
    expect(readRun(p.store)).toMatchObject({ status: "running", turn: 6 })
  }, 60_000)
})

describe("a held run binds to the first Stop of its session, and a rebound held run logs no false bound-unseen line (T367 AC2)", () => {
  test("an unbound budget_limited run binds to the session it records and no other session holds it", async () => {
    const p = project("1m")
    const state = initialRun(p.parsed.contract!, { sessionID: "ses_A", runId: "run1", lock: p.parsed.lock, harness: CLAUDE, now: 999_000 })
    delete state.bound
    state.turn = 5
    state.wrapup = true
    setStatus(state, "budget_limited", "budget used", 1_000_000)
    expect(p.store.writeRun(state).written).toBe(true)
    p.store.ledger(SLUG, { type: "start", runId: "run1", sessionID: "ses_A", lock: p.parsed.lock })

    let scans = 0
    const deps = {
      root: p.root, store: p.store,
      recentEvents: (slug: string, n: number) => p.store.recent(slug, n).map((e) => ({ ...e })),
      env, fingerprint: () => { scans++; return "fp" },
    }
    const first = await tick({ ...deps, payload: STOP_A, now: 1_000_100 })
    expect(JSON.parse(first.stdout)).toEqual({ final: false })
    expect(scans).toBe(0)
    const bound = readRun(p.store)
    expect(bound.bound).toMatchObject({ harness: "claude", sessionID: "ses_A" })
    expect(bound.turn).toBe(5)
    expect(ledgerOf(p.store).find((e) => e.type === "bound")).toMatchObject({ type: "bound", sessionID: "ses_A", runId: "run1" })
    expect(ledgerOf(p.store).find((e) => e.type === "held")).toMatchObject({ type: "held", boundSessionID: "ses_A", status: "budget_limited", turn: 5 })
    expect(boundStatusOf(readRun(p.store), p.store.all(SLUG))).toMatchObject({ sessionID: "ses_A", stops: 1, seen: true })

    // Another session's Stop is no live goal for it (stdout ""), never a hold, and leaves the run untouched.
    const eventsBefore = ledgerOf(p.store).length
    const other = await tick({ ...deps, payload: STOP_B, now: 1_000_200 })
    expect(other.stdout).toBe("")
    expect(other.log.join(" ")).toContain("bound to another session")
    expect(readRun(p.store)).toMatchObject({ status: "budget_limited", turn: 5, bound: { sessionID: "ses_A" } })
    expect(ledgerOf(p.store)).toHaveLength(eventsBefore)
    expect(ledgerOf(p.store).some((e) => e.type === "bound-unseen")).toBe(false)
    expect(scans).toBe(0)
  })

  test("T456: an unbound run of another session is left byte for byte the same by a Stop, running or held", async () => {
    for (const status of ["running", "needs_review", "budget_limited", "paused"] as const) {
      const p = project("1m")
      // As OpenCode wrote it before harnesses were recorded: no harness, no binding, its own session named.
      const state = initialRun(p.parsed.contract!, { sessionID: "ses_opencode", runId: "run1", lock: p.parsed.lock, now: 999_000 })
      state.turn = 22
      setStatus(state, status, "left there", 1_000_000)
      expect(p.store.writeRun(state).written).toBe(true)
      p.store.ledger(SLUG, { type: "start", runId: "run1", sessionID: "ses_opencode", lock: p.parsed.lock })
      const bytes = () => ["run.json", "ledger.jsonl"].map((name) => readFileSync(join(p.store.dir(SLUG), name), "utf8"))
      const before = bytes()
      const deps = { root: p.root, store: p.store, recentEvents: (slug: string, n: number) => p.store.recent(slug, n).map((e) => ({ ...e })), env, fingerprint: () => "fp" }
      const stop = await tick({ ...deps, payload: STOP_A, now: 1_000_100 })
      expect(stop.stdout, status).toBe("")
      expect(stop.log.join(" "), status).toContain("demo (ses_opencode). To go on with one of them here: cleo-goal takeover <slug>".replace("demo", SLUG))
      expect(bytes(), status).toEqual(before)
    }
  })

  test("a held run rebound to a new session records its one held Stop and logs no false bound-unseen line for another session", async () => {
    const p = project("1m")
    const state = initialRun(p.parsed.contract!, { sessionID: "ses_A", runId: "run1", lock: p.parsed.lock, harness: CLAUDE, now: 999_000 })
    state.turn = 5
    state.wrapup = true
    state.bound = { harness: "claude", sessionID: "ses_B", at: 2_000 }
    setStatus(state, "budget_limited", "budget used", 1_000_000)
    expect(p.store.writeRun(state).written).toBe(true)
    p.store.ledger(SLUG, { type: "start", runId: "run1", sessionID: "ses_A", lock: p.parsed.lock })
    p.store.ledger(SLUG, { type: "turn", kind: "tick", turn: 5, boundSessionID: "ses_A", runId: "run1" })
    p.store.ledger(SLUG, { type: "rebound", runId: "run1", fromSessionID: "ses_A", toSessionID: "ses_B", harness: "claude" })
    expect(boundStatusOf(readRun(p.store), p.store.all(SLUG))).toMatchObject({ sessionID: "ses_B", stops: 0, seen: false })

    let scans = 0
    const deps = {
      root: p.root, store: p.store,
      recentEvents: (slug: string, n: number) => p.store.recent(slug, n).map((e) => ({ ...e })),
      env, fingerprint: () => { scans++; return "fp" },
    }
    const newStop = await tick({ ...deps, payload: STOP_B, now: 1_000_100 })
    expect(JSON.parse(newStop.stdout)).toEqual({ final: false })
    expect(scans).toBe(0)
    expect(ledgerOf(p.store).filter((e) => e.type === "held")).toHaveLength(1)
    expect(ledgerOf(p.store).find((e) => e.type === "held")).toMatchObject({ type: "held", boundSessionID: "ses_B", boundAt: 2_000, status: "budget_limited" })
    expect(readRun(p.store).turn).toBe(5)
    expect(boundStatusOf(readRun(p.store), p.store.all(SLUG))).toMatchObject({ sessionID: "ses_B", stops: 1, seen: true })

    // A repeat Stop from the bound session writes nothing more.
    const eventsBefore = ledgerOf(p.store).length
    const again = await tick({ ...deps, payload: STOP_B, now: 1_000_150 })
    expect(JSON.parse(again.stdout)).toEqual({ final: false })
    expect(ledgerOf(p.store)).toHaveLength(eventsBefore)

    // Another session's Stop must not log a false "no Stop from it has arrived" line: ses_B did stop.
    const foreign = await tick({ ...deps, payload: STOP_C, now: 1_000_200 })
    expect(foreign.stdout).toBe("")
    expect(foreign.log.join(" ")).toContain("bound to another session")
    expect(ledgerOf(p.store).some((e) => e.type === "bound-unseen")).toBe(false)
    expect(ledgerOf(p.store)).toHaveLength(eventsBefore)
    expect(scans).toBe(0)
  })
})

describe("a paused or backstop_limited run holds a Stop read-only like budget_limited (T367 AC3)", () => {
  for (const status of ["paused", "backstop_limited", "budget_limited"] as const) {
    test(`${status}: no turn advance, no worktree scan, no git spawn, no ledger write`, async () => {
      const p = project("1m")
      const state = initialRun(p.parsed.contract!, { sessionID: "ses_A", runId: "run1", lock: p.parsed.lock, harness: CLAUDE, now: 999_000 })
      state.turn = 5
      setStatus(state, status, "held", 1_000_000)
      expect(p.store.writeRun(state).written).toBe(true)
      p.store.ledger(SLUG, { type: "start", runId: "run1", sessionID: "ses_A", lock: p.parsed.lock })
      p.store.ledger(SLUG, { type: "turn", kind: "tick", turn: 5, boundSessionID: "ses_A", runId: "run1" })
      // A normal budget stop already wrote its T365/T370 checkpoint, budget_limited and summary lines.
      if (status === "budget_limited") {
        p.store.ledger(SLUG, { type: "progress", source: "host", kind: "budget_limited", runId: "run1", turn: 5, done: false, note: "held", proven: 0, total: 1, open: ["C1"], omitted: 0, next: "resume" })
        p.store.ledger(SLUG, { type: "budget_limited" })
        p.store.ledger(SLUG, { type: "summary", turn: 5, status: "budget_limited", headline: "held", file: "summary.json" })
      }

      // A git on PATH that touches a marker would prove any git spawn; the held branch never runs git or the fingerprint.
      const fakeBin = join(p.root, "fake-bin")
      mkdirSync(fakeBin)
      const marker = join(p.root, "git-spawned")
      writeFileSync(join(fakeBin, "git"), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 })
      const pathBefore = process.env.PATH
      process.env.PATH = `${fakeBin}:${pathBefore ?? ""}`
      let scans = 0
      let verifies = 0
      try {
        const runBefore = readFileSync(join(p.store.dir(SLUG), "run.json"), "utf8")
        const ledgerBefore = readFileSync(join(p.store.dir(SLUG), "ledger.jsonl"), "utf8")
        const result = await tick({
          root: p.root,
          store: p.store,
          recentEvents: (slug, n) => p.store.recent(slug, n).map((e) => ({ ...e })),
          env,
          payload: STOP_A,
          fingerprint: () => { scans++; return "fp" },
          verify: async () => { verifies++; throw new Error("verify must not run") },
          now: 1_000_100,
        })
        expect(JSON.parse(result.stdout)).toEqual({ final: false })
        expect(result.log.join(" ")).toContain(`is ${status}; holding without recording a turn`)
        expect(scans).toBe(0)
        expect(verifies).toBe(0)
        expect(readRun(p.store)).toMatchObject({ status, turn: 5 })
        expect(readFileSync(join(p.store.dir(SLUG), "run.json"), "utf8")).toBe(runBefore)
        expect(readFileSync(join(p.store.dir(SLUG), "ledger.jsonl"), "utf8")).toBe(ledgerBefore)
      } finally {
        process.env.PATH = pathBefore
      }
      let spawned = false
      try {
        readFileSync(marker)
        spawned = true
      } catch {}
      expect(spawned).toBe(false)
    })
  }
})
