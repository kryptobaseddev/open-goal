import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { adopt, currentRunOf, liveRunOf, mirrorDisk, runOf, stateFor, type RunReads } from "../../src/engine/run-reads"
import { initialRun, type RunState, type Status } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

// Pins which copy of a run the engine's reads see today: memory or the
// run.json on disk. Written from the code moved out of src/server/app.ts in
// T219 (slice 3 of docs/research/app-split-plan.md); a change here is a
// behavior change in goal_status, the injected contract and every write path
// that resolves a run before its guards.

const YAML = (id: string) => `schema: goal/v1
id: ${id}
title: ${id} demo
intent: {verbatim: pin the run reads}
outcome: the moved reads return what app.ts returned
non_goals: [other files]
criteria:
  - id: C1
    statement: marker.txt exists
    check: {kind: file, path: marker.txt}
plan:
  - {id: S1, title: Record it, proves: [C1]}
`

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ocgoal-run-reads-"))
  roots.push(root)
  const store = new Store(root, undefined, { log: () => {} })
  const reads: RunReads = { runs: new Map<string, RunState>(), store }
  const run = (slug: string, o: { sessionID?: string; runId?: string; lock?: string; status?: Status; at?: number } = {}) => {
    const contract = parseContract(YAML(slug), { slug }).contract!
    const state = initialRun(contract, { sessionID: o.sessionID ?? "ses_a", runId: o.runId ?? "run_1", lock: o.lock ?? "a".repeat(64), now: o.at ?? 1000 })
    if (o.status) state.status = o.status
    return state
  }
  /** goal.yaml makes the folder a slug; run.json is written raw so its bytes are exactly the fixture's. */
  const disk = (state: RunState) => {
    mkdirSync(store.dir(state.slug), { recursive: true })
    writeFileSync(join(store.dir(state.slug), "goal.yaml"), YAML(state.slug))
    writeFileSync(join(store.dir(state.slug), "run.json"), JSON.stringify(state, null, 2))
    return state
  }
  return { root, store, reads, run, disk }
}

describe("stateFor", () => {
  test("no session reads nothing", () => {
    const { reads } = fixture()
    expect(stateFor(reads, undefined)).toBeUndefined()
  })

  test("an empty memory falls back to the disk run naming the session, preferring a live one", () => {
    const { reads, run, disk } = fixture()
    disk(run("alpha", { status: "complete", at: 5000 }))
    disk(run("beta", { runId: "run_2", at: 1000 }))
    disk(run("gamma", { sessionID: "ses_other", runId: "run_3", at: 9000 }))
    expect(stateFor(reads, "ses_a")?.slug).toBe("beta")
    expect(reads.runs.size).toBe(0) // the read mutates nothing
  })

  test("between two runs of the same liveness the most recently touched wins", () => {
    const { reads, run, disk } = fixture()
    disk(run("alpha", { status: "complete", at: 1000 }))
    disk(run("beta", { runId: "run_2", status: "complete", at: 2000 }))
    expect(stateFor(reads, "ses_a")?.slug).toBe("beta")
  })

  test("a fresh memory copy is returned as the same object", () => {
    const { reads, run, disk } = fixture()
    disk(run("alpha"))
    const held = run("alpha")
    reads.runs.set("ses_a", held)
    expect(stateFor(reads, "ses_a")).toBe(held)
  })

  test("memory with no run.json on disk is stale, never a ghost goal (T406)", () => {
    const { reads, run } = fixture()
    const held = run("alpha", { status: "needs_review" })
    reads.runs.set("ses_a", held)
    expect(stateFor(reads, "ses_a")).toBeUndefined()
  })

  test("an archived run held in memory is never reported as this session's live goal (T406, canonical .cleo/goals)", () => {
    const { reads, run, disk, store } = fixture()
    const held = run("alpha", { status: "needs_review" })
    disk({ ...held, status: "aborted" })
    reads.runs.set("ses_a", held)
    store.archive("alpha")
    expect(stateFor(reads, "ses_a")).toBeUndefined()
    expect(liveRunOf(reads, "alpha")).toBeUndefined()
    expect(currentRunOf(reads, "alpha")?.status).toBe("aborted")
    expect(runOf(reads, "alpha", "run_1")?.status).toBe("aborted")
  })

  test("an archived run held in memory is never reported live in the legacy .opencode/goals layout either (T406)", () => {
    const { root, reads, run } = fixture()
    const held = run("alpha", { status: "running" })
    const legacyGoals = join(root, ".opencode", "goals", "alpha")
    mkdirSync(legacyGoals, { recursive: true })
    writeFileSync(join(legacyGoals, "goal.yaml"), YAML("alpha"))
    writeFileSync(join(legacyGoals, "run.json"), JSON.stringify({ ...held, status: "aborted" }, null, 2))
    reads.runs.set("ses_a", held)
    const legacyStore = new Store(root, undefined, { log: () => {} })
    legacyStore.archive("alpha")
    expect(existsSync(join(root, ".opencode", "goals-archive", "alpha", "run.json"))).toBe(true)
    expect(stateFor(reads, "ses_a")).toBeUndefined()
    expect(liveRunOf(reads, "alpha")).toBeUndefined()
    expect(currentRunOf(reads, "alpha")?.status).toBe("aborted")
    expect(runOf(reads, "alpha", "run_1")?.status).toBe("aborted")
  })

  test("a stale memory generation (changed lock) falls back to disk", () => {
    const { reads, run, disk } = fixture()
    disk(run("alpha", { lock: "b".repeat(64) }))
    reads.runs.set("ses_a", run("alpha"))
    const read = stateFor(reads, "ses_a")
    expect(read?.lock).toBe("b".repeat(64))
    expect(read).not.toBe(reads.runs.get("ses_a"))
  })

  test("a newer disk write of the same generation wins over memory", () => {
    const { reads, run, disk } = fixture()
    disk(run("alpha", { at: 2000, status: "paused" }))
    reads.runs.set("ses_a", run("alpha", { at: 1000 }))
    expect(stateFor(reads, "ses_a")?.status).toBe("paused")
  })

  test("a live memory copy is kept when the newer disk copy is terminal (T072 shadow rule)", () => {
    const { reads, run, disk } = fixture()
    disk(run("alpha", { at: 2000, status: "complete" }))
    const held = run("alpha", { at: 1000 })
    reads.runs.set("ses_a", held)
    expect(stateFor(reads, "ses_a")).toBe(held)
  })
})

describe("runOf", () => {
  test("memory when it is that fresh generation", () => {
    const { reads, run, disk } = fixture()
    disk(run("alpha"))
    const held = run("alpha")
    reads.runs.set("ses_a", held)
    expect(runOf(reads, "alpha", "run_1")).toBe(held)
  })

  test("the disk copy when memory lacks the generation", () => {
    const { reads, run, disk } = fixture()
    disk(run("alpha", { runId: "run_2" }))
    expect(runOf(reads, "alpha", "run_2")?.runId).toBe("run_2")
    expect(runOf(reads, "alpha", "run_9")).toBeUndefined()
  })

  test("a stale memory copy is still returned when disk holds another generation", () => {
    const { reads, run, disk } = fixture()
    disk(run("alpha", { runId: "run_2" }))
    const held = run("alpha")
    reads.runs.set("ses_a", held)
    expect(runOf(reads, "alpha", "run_1")).toBe(held)
  })

  test("a newer disk write of the same generation replaces memory", () => {
    const { reads, run, disk } = fixture()
    disk(run("alpha", { at: 2000, status: "paused" }))
    const held = run("alpha", { at: 1000 })
    reads.runs.set("ses_a", held)
    const read = runOf(reads, "alpha", "run_1")
    expect(read).not.toBe(held)
    expect(read?.status).toBe("paused")
  })
})

describe("liveRunOf (T249 round 3)", () => {
  test("a newer disk write of the same run wins over an older memory snapshot; an older disk copy and a terminal disk copy do not", () => {
    const { reads, run, disk, store } = fixture()
    const held = run("alpha", { at: 1000 })
    reads.runs.set("ses_a", held)
    // disk moved the same generation on (e.g. a Claude tick stranded it in verifying)
    disk(run("alpha", { at: 2000, status: "verifying" }))
    expect(liveRunOf(reads, "alpha")?.status).toBe("verifying")
    expect(liveRunOf(reads, "alpha")).not.toBe(held)
    // equal recency: the newer revision on disk wins
    const sameTime = run("alpha", { at: 2000, status: "needs_review" })
    disk(sameTime)
    writeFileSync(join(store.dir("alpha"), "run.json"), JSON.stringify({ ...sameTime, revision: 3 }, null, 2))
    const heldAt2000 = run("alpha", { at: 2000 })
    reads.runs.set("ses_a", heldAt2000)
    expect(liveRunOf(reads, "alpha")?.status).toBe("needs_review")
    // an older disk copy leaves memory in place
    disk(run("alpha", { at: 500, status: "running" }))
    expect(liveRunOf(reads, "alpha")).toBe(heldAt2000)
    // a live memory run is not shadowed by a newer terminal disk copy
    disk(run("alpha", { at: 9000, status: "complete" }))
    expect(liveRunOf(reads, "alpha")).toBe(heldAt2000)
  })

  test("a different disk generation wins; a missing memory copy reads disk", () => {
    const { reads, run, disk } = fixture()
    disk(run("alpha", { runId: "run_2", lock: "b".repeat(64), at: 1000 }))
    expect(liveRunOf(reads, "alpha")?.runId).toBe("run_2")
    reads.runs.set("ses_a", run("alpha", { at: 5000 }))
    expect(liveRunOf(reads, "alpha")?.runId).toBe("run_2")
    expect(liveRunOf(reads, "missing")).toBeUndefined()
  })
})

describe("currentRunOf (T249 round 4)", () => {
  test("a newer disk write of the same generation wins even when it finished the run; an older or equal disk copy does not", () => {
    const { reads, run, disk, store } = fixture()
    const held = run("alpha", { at: 1000 })
    reads.runs.set("ses_a", held)
    const done = run("alpha", { at: 2000, status: "complete" })
    disk(done)
    writeFileSync(join(store.dir("alpha"), "run.json"), JSON.stringify({ ...done, revision: 2 }, null, 2))
    const current = currentRunOf(reads, "alpha")
    expect(current?.status).toBe("complete")
    expect(current).not.toBe(held)
    // an older finished disk copy does not replace the live memory copy
    disk(run("alpha", { at: 500, status: "complete" }))
    expect(currentRunOf(reads, "alpha")).toBe(held)
  })
})

describe("adopt", () => {
  test("mirrors a run into an empty session slot", () => {
    const { reads, run } = fixture()
    const state = run("alpha")
    expect(adopt(reads.runs, state)).toBe(true)
    expect(reads.runs.get("ses_a")).toBe(state)
  })

  test("the same object or the same generation is a no-op", () => {
    const { reads, run } = fixture()
    const held = run("alpha")
    reads.runs.set("ses_a", held)
    expect(adopt(reads.runs, held)).toBe(true)
    const twin = run("alpha")
    expect(adopt(reads.runs, twin)).toBe(true)
    expect(reads.runs.get("ses_a")).toBe(held)
  })

  test("a same-run lock change replaces the stale object", () => {
    const { reads, run } = fixture()
    reads.runs.set("ses_a", run("alpha"))
    const amended = run("alpha", { lock: "b".repeat(64) })
    expect(adopt(reads.runs, amended)).toBe(true)
    expect(reads.runs.get("ses_a")).toBe(amended)
  })

  test("another generation replaces only a terminal sibling", () => {
    const { reads, run } = fixture()
    const live = run("alpha")
    reads.runs.set("ses_a", live)
    expect(adopt(reads.runs, run("beta", { runId: "run_2" }))).toBe(false)
    expect(reads.runs.get("ses_a")).toBe(live)
    live.status = "complete"
    const next = run("beta", { runId: "run_2" })
    expect(adopt(reads.runs, next)).toBe(true)
    expect(reads.runs.get("ses_a")).toBe(next)
  })
})

describe("mirrorDisk", () => {
  test("mirrors absent runs, keeps current and newer memory, and reports which changed", () => {
    const { reads, run, disk } = fixture()
    disk(run("alpha"))
    disk(run("beta", { sessionID: "ses_b", runId: "run_2", at: 1000 }))
    disk(run("gamma", { sessionID: "ses_c", runId: "run_3", at: 2000, status: "paused" }))
    disk(run("delta", { sessionID: "ses_d", runId: "run_4", at: 1000 }))
    const current = run("beta", { sessionID: "ses_b", runId: "run_2", at: 1000 })
    const behind = run("gamma", { sessionID: "ses_c", runId: "run_3", at: 1000 })
    const ahead = run("delta", { sessionID: "ses_d", runId: "run_4", at: 3000, status: "waiting" })
    reads.runs.set("ses_b", current)
    reads.runs.set("ses_c", behind)
    reads.runs.set("ses_d", ahead)
    const out = mirrorDisk(reads)
    expect(out).toEqual([
      { slug: "alpha", sessionID: "ses_a", runId: "run_1", status: "running", changed: true },
      { slug: "beta", sessionID: "ses_b", runId: "run_2", status: "running", changed: false },
      { slug: "delta", sessionID: "ses_d", runId: "run_4", status: "waiting", changed: false },
      { slug: "gamma", sessionID: "ses_c", runId: "run_3", status: "paused", changed: true },
    ])
    expect(reads.runs.get("ses_b")).toBe(current)
    expect(reads.runs.get("ses_d")).toBe(ahead)
    expect(reads.runs.get("ses_c")?.status).toBe("paused")
    expect(reads.runs.get("ses_a")?.slug).toBe("alpha")
  })

  test("a live memory run is never shadowed by a terminal disk copy", () => {
    const { reads, run, disk } = fixture()
    disk(run("alpha", { at: 5000, status: "complete" }))
    const held = run("alpha", { runId: "run_1", lock: "b".repeat(64), at: 1000 })
    reads.runs.set("ses_a", held)
    expect(mirrorDisk(reads)).toEqual([{ slug: "alpha", sessionID: "ses_a", runId: "run_1", status: "running", changed: false }])
    expect(reads.runs.get("ses_a")).toBe(held)
  })
})
