import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun, type RunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"
import { tick, TICK_WRITE_MARGIN_MS } from "../../src/engine/tick"
import { budgetCheckpoint, buildPostGoalSummary, findingsFromLedger } from "../../src/summary/build"
import { completionAudit } from "../../src/summary/audit"

// T354: a Stop-tick run that stops budget_limited after its wrap-up turn writes the same budget_limited ledger line and
// post-goal summary finding as the OpenCode engine (same builder, same finding "the run hit its budget").

const SLUG = "demo"
const GOAL = `schema: goal/v1
id: ${SLUG}
title: budget stop parity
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
  const root = mkdtempSync(join(tmpdir(), "ocg-t354-"))
  dirs.push(root)
  const store = new Store(root, undefined, { log: () => {} })
  mkdirSync(store.dir(SLUG), { recursive: true })
  writeFileSync(store.contractPath(SLUG), GOAL)
  const parsed = parseContract(GOAL, { slug: SLUG })
  const state = initialRun(parsed.contract!, { sessionID: "ses_A", runId: "run1", lock: parsed.lock, now: 999_000, harness: CLAUDE })
  state.turn = 6
  state.activeMs = 60_000
  state.activeSince = 999_000
  return { root, store, state, parsed }
}

const readRun = (store: Store) => JSON.parse(readFileSync(join(store.dir(SLUG), "run.json"), "utf8")) as RunState

describe("a Stop-tick budget stop writes the budget_limited ledger line and summary finding (T354)", () => {
  test("after the wrap-up turn the tick writes budget_limited, then a summary line whose evidence carries the same finding as the OpenCode builder", async () => {
    const p = project()
    expect(p.store.writeRun(p.state).written).toBe(true)
    p.store.ledger(SLUG, { type: "start", runId: "run1", sessionID: "ses_A", lock: p.parsed.lock })
    const deps = { root: p.root, store: p.store, recentEvents: (slug: string, n: number) => p.store.recent(slug, n).map((e) => ({ ...e })), env, payload: STOP, fingerprint: () => undefined }

    // wrap-up turn, then the budget stop
    await tick({ ...deps, now: 1_000_000 })
    const second = await tick({ ...deps, now: 1_000_100 })
    expect(JSON.parse(second.stdout)).toEqual({ final: false })
    const after = readRun(p.store)
    expect(after.status).toBe("budget_limited")

    const events = p.store.recent(SLUG, 200)
    const budgetAt = events.findIndex((e) => e.type === "budget_limited")
    const summaryAt = events.findIndex((e) => e.type === "summary")
    expect(budgetAt).toBeGreaterThanOrEqual(0)
    expect(summaryAt).toBeGreaterThan(budgetAt)
    expect(events[budgetAt]).toMatchObject({ type: "budget_limited" })
    const summaryEvent = events[summaryAt] as unknown as { turn: number; status: string; headline: string; file: string }
    expect(summaryEvent).toMatchObject({ type: "summary", status: "budget_limited", turn: after.turn })
    expect(typeof summaryEvent.headline).toBe("string")
    expect(summaryEvent.headline.length).toBeGreaterThan(0)

    const summary = JSON.parse(readFileSync(summaryEvent.file, "utf8")) as ReturnType<typeof buildPostGoalSummary>
    expect(summary.status).toBe("budget_limited")
    expect(summary.findings).toContainEqual({ kind: "budget_limited", text: "the run hit its budget", at: undefined })
    // the OpenCode engine builds its summary with the same builder over the same run + ledger: the finding and headline agree
    const opencode = buildPostGoalSummary({
      goalsRel: ".cleo/goals",
      contract: p.parsed.contract!,
      state: after,
      ledgerEvents: events as unknown as Array<Record<string, unknown>>,
      scopeAudit: completionAudit(p.parsed.contract!, after),
    })
    expect(summary.findings).toEqual(opencode.findings)
    expect(summary.headline).toBe(opencode.headline)
    expect(findingsFromLedger(events as unknown as Array<Record<string, unknown>>)).toContainEqual({ kind: "budget_limited", text: "the run hit its budget", at: undefined })
  })

  const prior = { turn: 69, at: 998_000, note: "STOP. Wait for QA.", next: "Check receipt 45 before deployment." }
  test("an optional report during wrap-up becomes the worker source for the host checkpoint (T366)", async () => {
    const { root, store, state } = project()
    expect(store.writeRun(state).written).toBe(true)
    const deps = { root, store, env, payload: STOP, fingerprint: () => undefined }
    const wrap = await tick({ ...deps, now: 1_000_000 })
    expect(JSON.parse(wrap.stdout).reason).toContain("ocg progress --summary")
    const turn = readRun(store).turn
    const command = spawnSync("node", [join(import.meta.dir, "../../dist/cli.js"), "progress", "--summary", prior.note, "--next", prior.next, "--session", "ses_A"], {
      cwd: root, env: { ...env, HOME: root, PATH: process.env.PATH }, encoding: "utf8", timeout: 10_000,
    })
    expect(command.status, command.stderr).toBe(0)
    expect(JSON.parse((await tick({ ...deps, now: 1_000_100 })).stdout)).toEqual({ final: false })
    expect(readRun(store).status).toBe("budget_limited")
    const events = store.all(SLUG).filter((e) => e.type === "progress")
    expect(events).toHaveLength(2)
    expect(events[1]).toMatchObject({ source: "host", turn: turn + 1, historical: { turn, note: prior.note, next: prior.next } })
  }, 30_000)

  for (const progress of [undefined, prior]) test(`CLI budget checkpoint ${progress ? "with a historical STOP" : "without a progress call"} survives later Stops without another fingerprint (T364, T365)`, async () => {
    const { root, store, state, parsed } = project()
    state.turn = 103
    if (progress) state.progress = progress
    expect(store.writeRun(state).written).toBe(true)
    store.ledger(SLUG, { type: "start", runId: state.runId, sessionID: state.sessionID, lock: parsed.lock })
    const stop = () => {
      const result = spawnSync("node", [join(import.meta.dir, "../../dist/cli.js"), "tick"], {
        cwd: root,
        env: { ...env, HOME: root, PATH: process.env.PATH },
        input: STOP,
        encoding: "utf8",
        timeout: 10_000,
      })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stderr).not.toContain("ocg tick: failed")
      return JSON.parse(result.stdout)
    }
    expect(stop()).toMatchObject({ decision: "block" })
    expect(store.all(SLUG).some((e) => e.type === "progress")).toBe(false)
    expect(stop()).toEqual({ final: false })
    const stopped = readRun(store)
    expect(stopped).toMatchObject({ status: "budget_limited", wrapup: true, turn: 105, steps: state.steps, criteria: state.criteria })
    expect(stopped.progress).toEqual(progress)
    expect(stopped.turnFacts.progressRecorded).toBe(false)
    const events = store.all(SLUG)
    expect(events.slice(-3).map((e) => e.type)).toEqual(["progress", "budget_limited", "summary"])
    const checkpoints = events.filter((e) => e.type === "progress")
    expect(checkpoints).toHaveLength(1)
    const file = events.at(-1)?.file
    if (typeof file !== "string") throw new Error("Missing budget summary file")
    const summary: ReturnType<typeof buildPostGoalSummary> = JSON.parse(readFileSync(file, "utf8"))
    const checkpoint = summary.checkpoint
    if (!checkpoint) throw new Error("Missing host checkpoint")
    expect(checkpoints[0]).toMatchObject(checkpoint)
    expect(checkpoint).toMatchObject({
      runId: state.runId, turn: 105, type: "progress", source: "host", kind: "budget_limited",
      proven: 0, total: 1, open: ["C1"], omitted: 0,
    })
    expect(checkpoint.historical).toEqual(progress)
    expect(checkpoint.next).toContain("owner authorization")
    expect(summary.nextSteps[0]).toBe(checkpoint.next)
    expect(summary.followUps[0]).toBe(checkpoint.next)
    expect(summary.digest).toContain(checkpoint.next)
    if (progress) {
      expect(summary.text).toContain("Historical worker report from turn 69")
      expect(summary.text).toContain(progress.note)
      expect(summary.text).toContain(progress.next)
      expect(summary.nextSteps.join(" ")).not.toContain(progress.next)
    } else {
      expect(checkpoint.next).toContain("S1")
      expect(checkpoint.next).toContain("Write proof.txt")
    }
    const receipts = () => [join(store.dir(SLUG), "run.json"), join(store.dir(SLUG), "ledger.jsonl"), file].map((path) => readFileSync(path, "utf8"))
    const before = receipts()
    expect(stop()).toEqual({ final: false })
    expect(receipts()).toEqual(before)

    let scans = 0
    const held = await tick({
      root, store, env, payload: STOP,
      fingerprint: () => {
        scans++
        return undefined
      },
    })
    expect(JSON.parse(held.stdout)).toEqual({ final: false })
    expect(scans).toBe(0)
    expect(receipts()).toEqual(before)
  }, 30_000)

  test("the host checks blockers before pending work, then names unproven criteria and counts overflow (T365)", () => {
    const { state, parsed } = project()
    const contract = parsed.contract!
    state.blocker = { key: "qa", reason: "Waiting for sign-off", count: 1, lastTurn: 5 }
    expect(budgetCheckpoint(contract, state).next).toContain("Waiting for sign-off")
    state.blocker = undefined
    state.steps.S1 = "pending"
    expect(budgetCheckpoint(contract, state).next).toContain("S1")
    state.steps.S1 = "done"
    state.criteria.C1 = { status: "claimed", rejections: 0 }
    contract.invariants = Array.from({ length: 10 }, (_, i) => ({ ...contract.criteria[0]!, id: `I${i + 1}` }))
    state.criteria.I1 = { status: "pass", by: "host", rejections: 0 }
    const checkpoint = budgetCheckpoint(contract, state)
    expect(checkpoint).toMatchObject({ proven: 1, total: 11, omitted: 2 })
    expect(checkpoint.open).toHaveLength(8)
    expect(checkpoint.open).not.toContain("I1")
    expect(checkpoint.next).toContain("C1")
    expect(state.criteria.C1.status).toBe("claimed")
  })

  test("the tick budget-stop summary receives CLEO linkage like the engine, not 'no .cleo workspace' (T354 round 2)", async () => {
    const p = project()
    // the store is .cleo/goals, so the project has a .cleo workspace; give it a context file and no cleo on PATH
    mkdirSync(join(p.root, ".cleo"), { recursive: true })
    writeFileSync(join(p.root, ".cleo", "project-context.json"), JSON.stringify({ projectTypes: ["cli"] }))
    const emptyBin = join(p.root, "empty-bin")
    mkdirSync(emptyBin)
    p.state.wrapup = true
    expect(p.store.writeRun(p.state).written).toBe(true)
    p.store.ledger(SLUG, { type: "start", runId: "run1", sessionID: "ses_A", lock: p.parsed.lock })
    const result = await tick({
      root: p.root,
      store: p.store,
      recentEvents: (slug: string, n: number) => p.store.recent(slug, n).map((e) => ({ ...e })),
      env: { ...env, PATH: emptyBin },
      payload: STOP,
      fingerprint: () => undefined,
      now: 1_000_000,
    })
    expect(JSON.parse(result.stdout)).toEqual({ final: false })
    const summaryEvent = p.store.recent(SLUG, 100).find((e) => e.type === "summary") as unknown as { file: string }
    expect(summaryEvent?.file).toBeDefined()
    const summary = JSON.parse(readFileSync(summaryEvent.file, "utf8")) as ReturnType<typeof buildPostGoalSummary>
    expect(summary.text).toContain("already linked")
    expect(summary.text).not.toContain("no .cleo workspace")
  })

  test("the budget-stop CLEO probe is bounded by the remaining Stop deadline minus the 2 s write reserve (T361)", async () => {
    for (const deadlineMs of [5_000, 8_000]) {
      const p = project()
      mkdirSync(join(p.root, ".cleo"), { recursive: true })
      writeFileSync(join(p.root, ".cleo", "project-context.json"), JSON.stringify({ projectTypes: ["cli"] }))
      // a probe that would block for 10 s if not bounded
      const bin = join(p.root, "slow-bin")
      mkdirSync(bin)
      writeFileSync(join(bin, "cleo"), "#!/bin/sh\nsleep 10\n", { mode: 0o755 })
      // a login shell resets PATH ahead of the fake bin, so run the command through a non-login wrapper with our PATH
      const shell = join(p.root, "shell.sh")
      writeFileSync(shell, '#!/bin/sh\nexec /bin/sh -c "$2"\n', { mode: 0o755 })
      p.state.wrapup = true
      expect(p.store.writeRun(p.state).written).toBe(true)
      p.store.ledger(SLUG, { type: "start", runId: "run1", sessionID: "ses_A", lock: p.parsed.lock })
      const now = 1_000_000
      const deadlineAt = now + deadlineMs
      // 1.8 s of the Stop's time is spent before the budget stop: 3.2 s remain, leaving 1.2 s after the 2 s reserve
      // (above runShell's 1 s floor) so the slow probe is spawned and then cut off
      const clock = () => deadlineAt - 3_200
      const started = Date.now()
      const result = await tick({
        root: p.root,
        store: p.store,
        recentEvents: (slug: string, n: number) => p.store.recent(slug, n).map((e) => ({ ...e })),
        env: { ...env, PATH: `${bin}:/bin:/usr/bin:/usr/sbin:/sbin`, SHELL: shell },
        payload: STOP,
        fingerprint: () => undefined,
        now,
        deadlineAt,
        clock,
      })
      const elapsed = Date.now() - started
      expect(JSON.parse(result.stdout)).toEqual({ final: false })
      expect(elapsed, `${deadlineMs}ms deadline probe bound`).toBeLessThan(2_000)
      const events = p.store.recent(SLUG, 100)
      const budgetAt = events.findIndex((e) => e.type === "budget_limited")
      const summaryAt = events.findIndex((e) => e.type === "summary")
      expect(budgetAt).toBeGreaterThanOrEqual(0)
      expect(summaryAt).toBeGreaterThan(budgetAt)
      const summaryEvent = events[summaryAt] as unknown as { file: string }
      expect(JSON.parse(readFileSync(summaryEvent.file, "utf8")).status).toBe("budget_limited")
      expect(readRun(p.store).status).toBe("budget_limited")
    }
  }, 30_000)

  test("with 10, 500 or 900 ms left after the reserve the probe is skipped, keeping the 2 s write reserve intact (T361 round 2)", async () => {
    for (const bound of [10, 500, 900]) {
      const p = project()
      mkdirSync(join(p.root, ".cleo"), { recursive: true })
      writeFileSync(join(p.root, ".cleo", "project-context.json"), JSON.stringify({ projectTypes: ["cli"] }))
      const bin = join(p.root, "slow-bin")
      mkdirSync(bin)
      const marker = join(p.root, "probe-ran")
      writeFileSync(join(bin, "cleo"), `#!/bin/sh\ntouch '${marker}'\nsleep 10\n`, { mode: 0o755 })
      const shell = join(p.root, "shell.sh")
      writeFileSync(shell, '#!/bin/sh\nexec /bin/sh -c "$2"\n', { mode: 0o755 })
      p.state.wrapup = true
      expect(p.store.writeRun(p.state).written).toBe(true)
      p.store.ledger(SLUG, { type: "start", runId: "run1", sessionID: "ses_A", lock: p.parsed.lock })
      const now = Date.now()
      const deadlineAt = now + TICK_WRITE_MARGIN_MS + bound
      const probes: Array<{ remainingMs: number; probeMs: number; reserveMs: number; spawned: boolean }> = []
      const result = await tick({
        root: p.root,
        store: p.store,
        recentEvents: (slug: string, n: number) => p.store.recent(slug, n).map((e) => ({ ...e })),
        env: { ...env, PATH: `${bin}:/bin:/usr/bin:/usr/sbin:/sbin`, SHELL: shell },
        payload: STOP,
        fingerprint: () => undefined,
        now,
        deadlineAt,
        clock: () => Date.now(),
        onBudgetProbe: (probe) => probes.push(probe),
      })
      expect(JSON.parse(result.stdout)).toEqual({ final: false })
      // the probe was skipped rather than spawned into runShell's 1 s floor
      expect(existsSync(marker), `${bound}ms bound must not spawn the probe`).toBe(false)
      // T369: assert the reserve the tick itself measured at its probe decision, never a wall-clock window around
      // the whole process: the probe budget never takes the write reserve (it is skipped below 1 s), and when the
      // tick had at least the reserve left at decision it kept the full 2 s reserve after budgeting the probe.
      expect(probes).toHaveLength(1)
      const probe = probes[0]!
      expect(probe.spawned, `${bound}ms bound skips the probe`).toBe(false)
      expect(probe.probeMs, `${bound}ms probe budget below runShell's 1 s floor`).toBeLessThan(1_000)
      expect(probe.probeMs).toBeLessThanOrEqual(bound)
      expect(probe.reserveMs).toBeGreaterThanOrEqual(Math.min(probe.remainingMs, TICK_WRITE_MARGIN_MS))
      if (probe.remainingMs >= TICK_WRITE_MARGIN_MS) expect(probe.reserveMs).toBe(TICK_WRITE_MARGIN_MS)
      const events = p.store.recent(SLUG, 100)
      const budgetAt = events.findIndex((e) => e.type === "budget_limited")
      const summaryAt = events.findIndex((e) => e.type === "summary")
      expect(budgetAt).toBeGreaterThanOrEqual(0)
      expect(summaryAt).toBeGreaterThan(budgetAt)
      const summaryEvent = events[summaryAt] as unknown as { file: string }
      expect(JSON.parse(readFileSync(summaryEvent.file, "utf8")).status).toBe("budget_limited")
      expect(readRun(p.store).status).toBe("budget_limited")
    }
  }, 30_000)
})
