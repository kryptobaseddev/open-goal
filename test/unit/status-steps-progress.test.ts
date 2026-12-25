import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun, setStatus, type RunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"
import { goalState } from "../../src/cli/goal-state"
import { goalStatus, readStatus } from "../../src/cli/status"

// T368: both status --json shapes carry the locked plan steps (id, title, status) and the run.json
// progress note/next action, so a reader sent there by the clipped tick reason restores Plan/Last progress.

const ROOT = join(import.meta.dir, "../..")
const SLUG = "demo"
const planOf = (steps: Array<{ id: string; title: string }>) => steps.map((s) => `  - {id: ${s.id}, title: "${s.title}", proves: []}`).join("\n")
const goalText = (steps: Array<{ id: string; title: string }>, extra = "") => `schema: goal/v1
id: ${SLUG}
title: Demo goal
intent: {verbatim: "x"}
outcome: y
non_goals: [z]
criteria:
  - id: C1
    statement: the file exists
    check: {kind: file, path: f}
plan:
${planOf(steps)}
budget: {turns: 10}
${extra}`

const scratch = mkdtempSync(join(tmpdir(), "ocg-t368-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

function project(name: string, steps: Array<{ id: string; title: string }>, edit?: (run: RunState) => void): { root: string; store: Store; parsed: ReturnType<typeof parseContract>; run: RunState } {
  const root = join(scratch, name)
  const store = new Store(root)
  mkdirSync(store.dir(SLUG), { recursive: true })
  const text = goalText(steps)
  writeFileSync(store.contractPath(SLUG), text)
  const parsed = parseContract(text, { slug: SLUG })
  const run = initialRun(parsed.contract!, { sessionID: "ses_x", runId: "r1", lock: parsed.lock, now: 1000 })
  edit?.(run)
  expect(store.writeRun(run).written).toBe(true)
  return { root, store, parsed, run }
}

describe("status carries plan steps and the last progress note (T368)", () => {
  test("the live status and the slug status both report steps (id, title, status) and progress (note, next) from run.json", async () => {
    const p = project("both", [{ id: "S1", title: "write the file" }, { id: "S2", title: "prove the file" }], (run) => {
      run.turn = 3
      run.steps = { S1: "done", S2: "active" }
      run.progress = { note: "wrote f", next: "run the check", at: 1234, turn: 3 }
    })
    const expectedSteps: Array<{ id: string; title: string; status: "pending" | "active" | "done" }> = [
      { id: "S1", title: "write the file", status: "done" },
      { id: "S2", title: "prove the file", status: "active" },
    ]
    const expectedProgress = { note: "wrote f", next: "run the check", at: 1234, turn: 3 }
    const live = goalStatus(p.store, 2000)
    expect(live.steps).toEqual(expectedSteps)
    expect(live.progress).toEqual(expectedProgress)
    const one = goalState(p.store, SLUG)
    expect(one.steps).toEqual(expectedSteps)
    expect(one.progress).toEqual(expectedProgress)
    // readStatus is the same read in-process, for both shapes
    expect(JSON.parse(JSON.stringify(await readStatus(p.root, { slug: SLUG })))).toEqual(JSON.parse(JSON.stringify(one)))
    expect(JSON.parse(JSON.stringify(await readStatus(p.root)))).toEqual(JSON.parse(JSON.stringify(live)))
    // steps remain the contract plan order even when run.steps came back in another order
    const reordered = project("reordered", [{ id: "S1", title: "first" }, { id: "S2", title: "second" }], (run) => {
      run.steps = { S2: "done", S1: "pending" }
    })
    expect(goalStatus(reordered.store).steps).toEqual([
      { id: "S1", title: "first", status: "pending" },
      { id: "S2", title: "second", status: "done" },
    ])
    expect(goalState(reordered.store, SLUG).steps).toEqual(goalStatus(reordered.store).steps)
  })

  test("an unreadable or invalid goal.yaml answers from run.json with steps null and a reason, never E_INTERNAL", () => {
    const p = project("unreadable", [{ id: "S1", title: "read it" }], (run) => {
      run.progress = { note: "still working", next: "fix the contract", at: 55, turn: 2 }
    })
    const goalPath = p.store.contractPath(SLUG)
    rmSync(goalPath)
    mkdirSync(goalPath)
    const unreadable = goalState(p.store, SLUG)
    expect(unreadable).toMatchObject({ state: "live", steps: null, progress: { note: "still working", next: "fix the contract", at: 55, turn: 2 } })
    expect(unreadable.stepsReason).toMatch(/goal\.yaml could not be read/)
    const live = goalStatus(p.store)
    expect(live.steps).toBeNull()
    expect(live.stepsReason).toMatch(/goal\.yaml could not be read/)
    // The CLI answers 0 from run.json, never exit 1 E_INTERNAL as the regression did.
    if (Bun.which("node")) {
      const r = spawnSync("node", [join(ROOT, "dist", "cli.js"), "status", "--json", SLUG], { cwd: p.root, encoding: "utf8", env: { PATH: process.env.PATH, HOME: scratch } })
      expect(r.status, r.stderr).toBe(0)
      expect(JSON.parse(r.stdout)).toMatchObject({ state: "live", steps: null, progress: { note: "still working", next: "fix the contract", at: 55, turn: 2 } })
      expect(JSON.parse(r.stdout).stepsReason).toMatch(/goal\.yaml could not be read/)
    }

    const bad = project("invalid", [{ id: "S1", title: "locked step" }], (run) => {
      run.steps = { S1: "done" }
    })
    writeFileSync(bad.store.contractPath(SLUG), "schema: goal/v1\nid: demo\ntitle: no outcome\n")
    const invalid = goalState(bad.store, SLUG)
    expect(invalid.state).toBe("live")
    expect(invalid.steps).toBeNull()
    expect(invalid.stepsReason).toMatch(/goal\.yaml could not be parsed/)
    expect(invalid.progress).toBeNull()
    expect(goalStatus(bad.store).steps).toBeNull()
  })

  test("a diverged goal.yaml never supplies steps: null with a reason without a snapshot, and the recorded locked snapshot's steps with one", () => {
    const p = project("diverged", [{ id: "S1", title: "locked step" }], (run) => {
      run.steps = { S1: "done" }
    })
    writeFileSync(p.store.contractPath(SLUG), goalText([{ id: "S1", title: "unlocked step" }]))
    const diverged = goalState(p.store, SLUG)
    expect(diverged.steps).toBeNull()
    expect(diverged.stepsReason).toMatch(/changed since the run's contract was locked/)
    expect(JSON.stringify(diverged)).not.toContain("unlocked step")
    const live = goalStatus(p.store)
    expect(live.steps).toBeNull()
    expect(live.stepsReason).toMatch(/changed since the run's contract was locked/)
    expect(JSON.stringify(live)).not.toContain("unlocked step")

    const lockedText = goalText([{ id: "S1", title: "recorded locked step" }])
    const q = project("snapshot", [{ id: "S1", title: "recorded locked step" }], (run) => {
      run.steps = { S1: "active" }
    })
    q.store.writeContractSnapshot(SLUG, q.run.runId, q.run.lock, lockedText)
    writeFileSync(q.store.contractPath(SLUG), goalText([{ id: "S1", title: "later unlocked step" }]))
    const fromSnapshot = goalState(q.store, SLUG)
    expect(fromSnapshot.steps).toEqual([{ id: "S1", title: "recorded locked step", status: "active" }])
    expect(fromSnapshot.stepsReason).toBeUndefined()
    expect(goalStatus(q.store).steps).toEqual([{ id: "S1", title: "recorded locked step", status: "active" }])
  })

  test("T373 round 3: diverged criteria text comes from the locked snapshot, never the edited file; without a snapshot it is omitted with a reason", () => {
    const p = project("diverged-criteria", [{ id: "S1", title: "locked step" }])
    writeFileSync(p.store.contractPath(SLUG), goalText([{ id: "S1", title: "locked step" }]).replace("statement: the file exists", "statement: unlocked criterion text"))
    const without = goalStatus(p.store)
    expect(without.criteria).toEqual([])
    expect(without.criteriaReason).toMatch(/changed since the run's contract was locked/)
    expect(JSON.stringify(without)).not.toContain("unlocked criterion text")

    const q = project("snapshot-criteria", [{ id: "S1", title: "locked step" }])
    const lockedText = goalText([{ id: "S1", title: "locked step" }])
    q.store.writeContractSnapshot(SLUG, q.run.runId, q.run.lock, lockedText)
    writeFileSync(q.store.contractPath(SLUG), lockedText.replace("statement: the file exists", "statement: later unlocked criterion text"))
    const withSnapshot = goalStatus(q.store)
    expect(withSnapshot.criteria).toEqual([
      { id: "C1", statement: "the file exists", status: "unknown", essential: true, invariant: false, by: null, detail: null },
    ])
    expect(withSnapshot.criteriaReason).toBeUndefined()
    expect(JSON.stringify(withSnapshot)).not.toContain("later unlocked criterion text")
  })

  test("T377: diverged budget limits come from the locked snapshot, never the edited file; without a snapshot budget limits are omitted with a reason", () => {
    const lockedText = goalText([{ id: "S1", title: "locked step" }])
    const editedText = lockedText.replace("budget: {turns: 10}", "budget: {turns: 999}")
    const p = project("diverged-budget", [{ id: "S1", title: "locked step" }], (run) => {
      run.turn = 3
    })
    p.store.writeContractSnapshot(SLUG, p.run.runId, p.run.lock, lockedText)
    writeFileSync(p.store.contractPath(SLUG), editedText)
    const fromSnapshot = goalStatus(p.store, 2000)
    expect(fromSnapshot.budget).toEqual({ ratio: 0.3, parts: [{ name: "turns", used: 3, limit: 10 }] })
    expect(fromSnapshot.budgetReason).toBeUndefined()
    expect(JSON.stringify(fromSnapshot)).not.toContain("999")

    const q = project("diverged-budget-none", [{ id: "S1", title: "locked step" }], (run) => {
      run.turn = 3
    })
    writeFileSync(q.store.contractPath(SLUG), editedText)
    const without = goalStatus(q.store, 2000)
    expect(without.budget).toEqual({ ratio: 0, parts: [] })
    expect(without.budgetReason).toMatch(/changed since the run's contract was locked/)
    expect(JSON.stringify(without)).not.toContain("999")
  })

  test("progress without a next action keeps next absent; missing steps and no progress are empty and null", () => {
    const p = project("nonext", [{ id: "S1", title: "only step" }], (run) => {
      run.steps = { S1: "pending" }
      run.progress = { note: "still working", at: 77, turn: 4 }
    })
    expect(goalStatus(p.store).progress).toEqual({ note: "still working", at: 77, turn: 4 })
    expect(goalState(p.store, SLUG).progress).toEqual({ note: "still working", at: 77, turn: 4 })

    const bare = project("bare", [{ id: "S1", title: "only step" }])
    expect(goalStatus(bare.store).steps).toEqual([{ id: "S1", title: "only step", status: "active" }])
    expect(goalStatus(bare.store).progress).toBeNull()
    expect(goalState(bare.store, SLUG).progress).toBeNull()
    expect(goalState(bare.store, "nowhere")).toMatchObject({ state: "missing", steps: [], progress: null })
    expect(goalStatus(bare.store).goal).toBe(SLUG)
    // no goal at all keeps the fields present and empty
    const empty = new Store(join(scratch, "empty"))
    expect(goalStatus(empty)).toMatchObject({ status: "none", steps: [], progress: null })
  })

  test("an archived run keeps its plan steps and progress, read from the archived goal folder", () => {
    const p = project("archived", [{ id: "S1", title: "done step" }], (run) => {
      run.steps = { S1: "done" }
      run.progress = { note: "finished work", next: "owner reviews", at: 9, turn: 2 }
    })
    const run = p.store.readRun(SLUG)!
    setStatus(run, "complete", "all required criteria verified")
    expect(p.store.writeRun(run).written).toBe(true)
    p.store.archive(SLUG)
    const archived = goalState(p.store, SLUG)
    expect(archived).toMatchObject({
      state: "finished",
      steps: [{ id: "S1", title: "done step", status: "done" }],
      progress: { note: "finished work", next: "owner reviews", at: 9, turn: 2 },
    })
  })

  test.skipIf(!Bun.which("node"))("the published bin carries both fields in both shapes while --summary stays under its 2 KiB bound", () => {
    const bin = join(ROOT, "dist", "cli.js")
    const steps = Array.from({ length: 60 }, (_, i) => ({ id: `S${i + 1}`, title: `step ${i + 1} ${"title ".repeat(40)}` }))
    const p = project("bin", steps, (run) => {
      run.turn = 7
      run.steps = Object.fromEntries(steps.map((s, i) => [s.id, i === 0 ? "done" : i === 1 ? "active" : "pending"]))
      run.progress = { note: `note ${"x".repeat(10_000)}`, next: `next ${"y".repeat(500)}`, at: 4242, turn: 7 }
    })
    const run = (args: string[]) => {
      const r = spawnSync("node", [bin, "status", "--json", ...args], { cwd: p.root, encoding: "utf8", env: { PATH: process.env.PATH, HOME: scratch } })
      expect(r.status, r.stderr).toBe(0)
      return r.stdout
    }
    for (const args of [[], [SLUG]]) {
      const out = run(args)
      const json = JSON.parse(out)
      expect(json.steps).toHaveLength(60)
      expect(json.steps.slice(0, 3)).toEqual([
        { id: "S1", title: expect.stringContaining("step 1 title"), status: "done" },
        { id: "S2", title: expect.stringContaining("step 2 title"), status: "active" },
        { id: "S3", title: expect.stringContaining("step 3 title"), status: "pending" },
      ])
      expect(json.progress).toEqual({ note: `note ${"x".repeat(10_000)}`, next: `next ${"y".repeat(500)}`, at: 4242, turn: 7 })
    }
    const summary = run(["--summary"])
    expect(Buffer.byteLength(summary)).toBeLessThan(2048)
    const parsed = JSON.parse(summary)
    expect(parsed.summary).toBe(true)
    expect(parsed).not.toHaveProperty("steps")
    expect(parsed).not.toHaveProperty("progress")
    expect(parsed.activeStep).toEqual({ id: "S2", title: expect.stringContaining("step 2 title") })
  })
})
