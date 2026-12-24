import { afterAll, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun, setStatus, type RunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"
import { tick, type TickStore } from "../../src/engine/tick"
import { budgetCheckpoint } from "../../src/summary/build"

// T370: document the host checkpoint ledger line field by field (and done: false), and recover a crash between the
// budget-stop run write and the checkpoint/budget_limited/summary ledger appends on the next Stop, once.

const ROOT = join(import.meta.dir, "../..")
const SLUG = "demo"
const GOAL = `schema: goal/v1
id: ${SLUG}
title: budget stop recovery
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
  const root = mkdtempSync(join(tmpdir(), "ocg-t370-"))
  dirs.push(root)
  const store = new Store(root, undefined, { log: () => {} })
  mkdirSync(store.dir(SLUG), { recursive: true })
  writeFileSync(store.contractPath(SLUG), GOAL)
  const parsed = parseContract(GOAL, { slug: SLUG })
  const state = initialRun(parsed.contract!, { sessionID: "ses_A", runId: "run1", lock: parsed.lock, now: 999_000, harness: CLAUDE })
  state.turn = 6
  state.activeMs = 60_000
  state.activeSince = 999_000
  state.wrapup = true
  state.progress = { note: "wrote proof.txt", next: "verify it", at: 998_000, turn: 5 }
  return { root, store, state, parsed }
}

const ledgers = (store: Store) => store.all(SLUG)
const readRun = (store: Store) => JSON.parse(readFileSync(join(store.dir(SLUG), "run.json"), "utf8")) as RunState
const recent = (store: Store) => (slug: string, n: number) => store.recent(slug, n).map((e) => ({ ...e }))

describe("the host checkpoint ledger line is documented and carries done: false (T370 AC1)", () => {
  test("README documents the host checkpoint next to the goal_progress line field by field; the checkpoint carries done: false", () => {
    const readme = readFileSync(join(ROOT, "README.md"), "utf8")
    const start = readme.indexOf("- **Worker `goal_progress` line:**")
    const end = readme.indexOf("While a goal runs")
    expect(start).toBeGreaterThanOrEqual(0)
    expect(end).toBeGreaterThan(start)
    const section = readme.slice(start, end)
    expect(section).toContain("**Host budget-stop checkpoint line")
    for (const field of ["`type: \"progress\"`", "`source: \"host\"`", "`kind: \"budget_limited\"`", "`runId`", "`turn`", "`done: false`", "`note`", "`proven`", "`total`", "`open`", "`omitted`", "`next`", "`historical?`"])
      expect(section, `README checklist field ${field}`).toContain(field)

    const p = project()
    const checkpoint = budgetCheckpoint(p.parsed.contract!, p.state)
    expect(checkpoint).toMatchObject({ type: "progress", source: "host", kind: "budget_limited", done: false, runId: "run1", turn: 6 })
    // the worker goal_progress line carries the same done field; a real budget stop writes done: false
  })
})

describe("a crash between the budget-stop run write and a ledger append is recovered once on the next Stop (T370 AC2)", () => {
  for (const crashOn of ["progress", "budget_limited", "summary"] as const) {
    test(`crash before the ${crashOn} ledger append: the next Stop writes exactly the missing lines once`, async () => {
      const p = project()
      expect(p.store.writeRun(p.state).written).toBe(true)
      p.store.ledger(SLUG, { type: "start", runId: "run1", sessionID: "ses_A", lock: p.parsed.lock })
      const crashingStore: TickStore = {
        slugs: () => p.store.slugs(),
        readRun: (slug) => p.store.readRun(slug),
        writeRun: (state, options) => p.store.writeRun(state, options),
        readContract: (slug) => p.store.readContract(slug),
        evidence: (slug, runId, name, data) => p.store.evidence(slug, runId, name, data),
        ledger: (slug, event) => {
          if (event.type === crashOn) throw new Error(`simulated crash before ${crashOn} append`)
          p.store.ledger(slug, event)
        },
      }
      // Simulate the process dying right after the run write, at the named ledger append.
      await expect(
        tick({
          root: p.root,
          store: crashingStore,
          recentEvents: recent(p.store),
          env,
          payload: STOP,
          fingerprint: () => undefined,
          now: 1_000_000,
        }),
      ).rejects.toThrow(`simulated crash before ${crashOn} append`)
      const crashed = readRun(p.store)
      expect(crashed).toMatchObject({ status: "budget_limited", wrapup: true })
      const crashedTurn = crashed.turn
      const beforeRecovery = ledgers(p.store)
      expect(beforeRecovery.filter((e) => e.type === "budget_limited")).toHaveLength(crashOn === "summary" ? 1 : 0)
      if (crashOn !== "progress") expect(beforeRecovery.filter((e) => e.type === "progress" && e.source === "host")).toHaveLength(1)
      else expect(beforeRecovery.filter((e) => e.type === "progress" && e.source === "host")).toHaveLength(0)
      expect(beforeRecovery.filter((e) => e.type === "summary")).toHaveLength(0)

      // The crash is not a turn: the next Stop repairs the missing lines once, with no turn, scan or git.
      let scans = 0
      const recoveredRun = readFileSync(join(p.store.dir(SLUG), "run.json"), "utf8")
      const recovered = await tick({
        root: p.root,
        store: p.store,
        recentEvents: recent(p.store),
        env,
        payload: STOP,
        fingerprint: () => {
          scans++
          return "fp"
        },
        now: 1_000_100,
      })
      expect(JSON.parse(recovered.stdout)).toEqual({ final: false })
      expect(scans).toBe(0)
      expect(readFileSync(join(p.store.dir(SLUG), "run.json"), "utf8")).toBe(recoveredRun)
      expect(readRun(p.store).turn).toBe(crashedTurn)
      const log = recovered.log.join("\n")
      expect(log).toContain("holding without recording a turn")
      if (crashOn === "progress") {
        expect(log).toContain("recovered the missing host checkpoint line")
        expect(log).toContain("recovered the missing budget_limited line")
        expect(log).toContain("recovered the missing budget-stop summary line")
      } else if (crashOn === "budget_limited") {
        expect(log).toContain("recovered the missing budget_limited line")
        expect(log).toContain("recovered the missing budget-stop summary line")
        expect(log).not.toContain("recovered the missing host checkpoint line")
      } else {
        expect(log).toContain("recovered the missing budget-stop summary line")
        expect(log).not.toContain("recovered the missing host checkpoint line")
        expect(log).not.toContain("recovered the missing budget_limited line")
      }

      const events = ledgers(p.store)
      const startAt = events.findLastIndex((e) => e.type === "start" && e.runId === "run1")
      const since = events.slice(startAt + 1)
      const checkpoints = since.filter((e) => e.type === "progress" && e.source === "host" && e.kind === "budget_limited")
      const budgetLines = since.filter((e) => e.type === "budget_limited")
      const summaries = since.filter((e) => e.type === "summary" && e.status === "budget_limited")
      expect(checkpoints).toHaveLength(1)
      expect(checkpoints[0]).toMatchObject({ type: "progress", source: "host", kind: "budget_limited", done: false, runId: "run1", turn: crashedTurn, proven: 0, total: 1, open: ["C1"], omitted: 0 })
      expect(checkpoints[0]!.done).toBe(false)
      expect(budgetLines).toHaveLength(1)
      expect(summaries).toHaveLength(1)
      expect(summaries[0]).toMatchObject({ type: "summary", turn: crashedTurn, status: "budget_limited" })
      const file = summaries[0]!.file
      if (typeof file !== "string") throw new Error("missing recovered summary file")
      const summary = JSON.parse(readFileSync(file, "utf8")) as { status: string; checkpoint?: { done?: boolean }; findings: Array<{ kind: string; text?: string; at?: number }> }
      expect(summary.status).toBe("budget_limited")
      expect(summary.checkpoint).toMatchObject({ done: false })
      expect(summary.findings).toContainEqual({ kind: "budget_limited", text: "the run hit its budget", at: undefined })

      // A further Stop finds every line present and writes nothing: never twice.
      const ledgerBefore = readFileSync(join(p.store.dir(SLUG), "ledger.jsonl"), "utf8")
      const again = await tick({
        root: p.root,
        store: p.store,
        recentEvents: recent(p.store),
        env,
        payload: STOP,
        fingerprint: () => {
          scans++
          return "fp"
        },
        now: 1_000_200,
      })
      expect(JSON.parse(again.stdout)).toEqual({ final: false })
      expect(again.log.join("\n")).not.toContain("recovered the missing")
      expect(scans).toBe(0)
      expect(readFileSync(join(p.store.dir(SLUG), "ledger.jsonl"), "utf8")).toBe(ledgerBefore)
      expect(readFileSync(join(p.store.dir(SLUG), "run.json"), "utf8")).toBe(recoveredRun)
      expect(ledgers(p.store).filter((e) => e.type === "progress" && e.source === "host")).toHaveLength(1)
      expect(ledgers(p.store).filter((e) => e.type === "summary")).toHaveLength(1)
    })
  }

  test("a second Stop while the tick that wrote run.json is still alive skips recovery; once it is gone, the next Stop recovers once (T370 round 2)", async () => {
    const p = project()
    setStatus(p.state, "budget_limited", "budget used", 1_000_000)
    p.state.wrapup = true
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" })
    try {
      if (!child.pid) throw new Error("no child pid")
      const now = Date.now()
      const runJson = { ...p.state, writtenAt: now, writtenBy: { pid: child.pid, startedAt: now - 1000, sessionID: "ses_A" } }
      writeFileSync(join(p.store.dir(SLUG), "run.json"), `${JSON.stringify(runJson, null, 2)}\n`)
      p.store.ledger(SLUG, { type: "start", runId: "run1", sessionID: "ses_A", lock: p.parsed.lock })
      const ledgerBefore = readFileSync(join(p.store.dir(SLUG), "ledger.jsonl"), "utf8")

      // The writing tick is alive: this Stop holds and writes nothing (its own probe may still append the summary).
      const held = await tick({
        root: p.root,
        store: p.store,
        recentEvents: recent(p.store),
        env,
        payload: STOP,
        fingerprint: () => undefined,
        now: Date.now(),
      })
      expect(JSON.parse(held.stdout)).toEqual({ final: false })
      expect(held.log.join("\n")).toContain("still alive")
      expect(readFileSync(join(p.store.dir(SLUG), "ledger.jsonl"), "utf8")).toBe(ledgerBefore)
      expect(ledgers(p.store).filter((e) => e.type === "progress" || e.type === "budget_limited" || e.type === "summary")).toHaveLength(0)

      // The writing process is gone (the crash the recovery is for): the next Stop repairs the missing lines once.
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
      child.kill("SIGKILL")
      await exited
      const recovered = await tick({
        root: p.root,
        store: p.store,
        recentEvents: recent(p.store),
        env,
        payload: STOP,
        fingerprint: () => undefined,
        now: Date.now(),
      })
      expect(JSON.parse(recovered.stdout)).toEqual({ final: false })
      expect(recovered.log.join("\n")).toContain("recovered the missing host checkpoint line")
      expect(recovered.log.join("\n")).toContain("recovered the missing budget-stop summary line")
      const events = ledgers(p.store)
      expect(events.filter((e) => e.type === "progress" && e.source === "host")).toHaveLength(1)
      expect(events.filter((e) => e.type === "budget_limited")).toHaveLength(1)
      expect(events.filter((e) => e.type === "summary" && e.status === "budget_limited")).toHaveLength(1)
      const after = readFileSync(join(p.store.dir(SLUG), "ledger.jsonl"), "utf8")
      const again = await tick({
        root: p.root,
        store: p.store,
        recentEvents: recent(p.store),
        env,
        payload: STOP,
        fingerprint: () => undefined,
        now: Date.now(),
      })
      expect(JSON.parse(again.stdout)).toEqual({ final: false })
      expect(readFileSync(join(p.store.dir(SLUG), "ledger.jsonl"), "utf8")).toBe(after)
    } finally {
      try { child.kill("SIGKILL") } catch {}
    }
  })

  test("two concurrent Stops after a crash repair the missing lines exactly once (T370 round 3)", async () => {
    const p = project()
    expect(p.store.writeRun(p.state).written).toBe(true)
    p.store.ledger(SLUG, { type: "start", runId: "run1", sessionID: "ses_A", lock: p.parsed.lock })
    const crashingStore: TickStore = {
      slugs: () => p.store.slugs(),
      readRun: (slug) => p.store.readRun(slug),
      writeRun: (state, options) => p.store.writeRun(state, options),
      readContract: (slug) => p.store.readContract(slug),
      evidence: (slug, runId, name, data) => p.store.evidence(slug, runId, name, data),
      ledger: (slug, event) => {
        if (event.type === "progress") throw new Error("simulated crash before progress append")
        p.store.ledger(slug, event)
      },
    }
    await expect(
      tick({ root: p.root, store: crashingStore, recentEvents: recent(p.store), env, payload: STOP, fingerprint: () => undefined, now: 1_000_000 }),
    ).rejects.toThrow("simulated crash before progress append")
    expect(readRun(p.store)).toMatchObject({ status: "budget_limited", wrapup: true })

    // Both Stops see the missing lines before either writes; the recovery lock plus re-read inside it lets one repair
    // and makes the other find every line present.
    const [a, b] = await Promise.all([
      tick({ root: p.root, store: p.store, recentEvents: recent(p.store), env, payload: STOP, fingerprint: () => undefined, now: 1_000_100 }),
      tick({ root: p.root, store: p.store, recentEvents: recent(p.store), env, payload: STOP, fingerprint: () => undefined, now: 1_000_100 }),
    ])
    expect(JSON.parse(a.stdout)).toEqual({ final: false })
    expect(JSON.parse(b.stdout)).toEqual({ final: false })
    const repairLogs = [a.log.join("\n"), b.log.join("\n")].filter((l) => l.includes("recovered the missing"))
    expect(repairLogs).toHaveLength(1)
    const events = ledgers(p.store)
    expect(events.filter((e) => e.type === "progress" && e.source === "host")).toHaveLength(1)
    expect(events.filter((e) => e.type === "budget_limited")).toHaveLength(1)
    expect(events.filter((e) => e.type === "summary" && e.status === "budget_limited")).toHaveLength(1)

    const ledgerBefore = readFileSync(join(p.store.dir(SLUG), "ledger.jsonl"), "utf8")
    const again = await tick({ root: p.root, store: p.store, recentEvents: recent(p.store), env, payload: STOP, fingerprint: () => undefined, now: 1_000_200 })
    expect(JSON.parse(again.stdout)).toEqual({ final: false })
    expect(readFileSync(join(p.store.dir(SLUG), "ledger.jsonl"), "utf8")).toBe(ledgerBefore)
  })

  test("a half-written final ledger line does not swallow the repaired line; the next Stop does not rewrite it out of order (T370 round 2)", async () => {
    const p = project()
    expect(p.store.writeRun(p.state).written).toBe(true)
    p.store.ledger(SLUG, { type: "start", runId: "run1", sessionID: "ses_A", lock: p.parsed.lock })
    const crashingStore: TickStore = {
      slugs: () => p.store.slugs(),
      readRun: (slug) => p.store.readRun(slug),
      writeRun: (state, options) => p.store.writeRun(state, options),
      readContract: (slug) => p.store.readContract(slug),
      evidence: (slug, runId, name, data) => p.store.evidence(slug, runId, name, data),
      ledger: (slug, event) => {
        if (event.type === "progress") throw new Error("simulated crash before progress append")
        p.store.ledger(slug, event)
      },
    }
    await expect(
      tick({ root: p.root, store: crashingStore, recentEvents: recent(p.store), env, payload: STOP, fingerprint: () => undefined, now: 1_000_000 }),
    ).rejects.toThrow("simulated crash before progress append")
    const ledgerPath = join(p.store.dir(SLUG), "ledger.jsonl")
    // A crash mid-append leaves a half-written final line with no newline; readers skip it.
    appendFileSync(ledgerPath, '{"t":1,"type":"progress","turn":')
    const torn = readFileSync(ledgerPath, "utf8")
    expect(torn.endsWith("\n")).toBe(false)
    expect(p.store.recent(SLUG, 100).some((e) => e.type === "progress")).toBe(false)

    const recovered = await tick({ root: p.root, store: p.store, recentEvents: recent(p.store), env, payload: STOP, fingerprint: () => undefined, now: 1_000_100 })
    expect(JSON.parse(recovered.stdout)).toEqual({ final: false })
    expect(recovered.log.join("\n")).toContain("recovered the missing host checkpoint line")
    const raw = readFileSync(ledgerPath, "utf8")
    expect(raw.endsWith("\n")).toBe(true)
    // The torn line stayed its own (skipped) line; the repaired lines are separate valid JSON lines in original order.
    expect(raw).toContain('{"t":1,"type":"progress","turn":\n')
    const parsed = raw.split("\n").filter(Boolean).flatMap((line) => {
      try {
        return [JSON.parse(line) as { type: string; source?: string; status?: string }]
      } catch {
        return []
      }
    })
    const repaired = parsed.filter((e) => e.type === "progress" || e.type === "budget_limited" || e.type === "summary")
    expect(repaired.map((e) => e.type)).toEqual(["progress", "budget_limited", "summary"])
    expect(repaired[0]).toMatchObject({ type: "progress", source: "host" })
    expect(repaired[1]).toMatchObject({ type: "budget_limited" })
    expect(repaired[2]).toMatchObject({ type: "summary", status: "budget_limited" })
    expect(ledgers(p.store).filter((e) => e.type === "summary")).toHaveLength(1)

    // A later Stop sees every repaired line (the torn line is skipped, not swallowing the next one) and writes nothing.
    const rawBefore = readFileSync(ledgerPath, "utf8")
    const again = await tick({ root: p.root, store: p.store, recentEvents: recent(p.store), env, payload: STOP, fingerprint: () => undefined, now: 1_000_200 })
    expect(JSON.parse(again.stdout)).toEqual({ final: false })
    expect(again.log.join("\n")).not.toContain("recovered the missing")
    expect(readFileSync(ledgerPath, "utf8")).toBe(rawBefore)
    expect(ledgers(p.store).filter((e) => e.type === "progress" && e.source === "host")).toHaveLength(1)
    expect(ledgers(p.store).filter((e) => e.type === "budget_limited")).toHaveLength(1)
    expect(ledgers(p.store).filter((e) => e.type === "summary")).toHaveLength(1)
  })
})
