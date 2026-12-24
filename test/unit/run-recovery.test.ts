import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import type { EngineMessage } from "../../src/server/messages"
import { recoverRunState, recoverRuns, type RecoveryHost } from "../../src/engine/run-recovery"
import { initialRun, type RunState, type Status } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

// Pins startup recovery as it runs today: which run.json is trusted, repaired
// or refused, what each restart decision writes, and the startup ledger events
// (`recovered`, `recovery-shadow-avoided`, `run-state-corruption`,
// `run-state-repaired`, `run-state-unprovable`) with their fields and order.
// Written from the code moved out of src/server/app.ts in T219 (slice 3 of
// docs/research/app-split-plan.md).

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

function fixture(reviews: Array<{ slug: string; runId: string; status: string }> = []) {
  const root = mkdtempSync(join(tmpdir(), "ocgoal-run-recovery-"))
  roots.push(root)
  const store = new Store(root, undefined, { log: () => {} })
  const notices: Array<{ sessionID: string | undefined; message: EngineMessage }> = []
  let reviewReads = 0
  const host: RecoveryHost = {
    store,
    runs: new Map<string, RunState>(),
    amendmentReviews: { all: () => { reviewReads++; return reviews as any } },
    recoveredAmendmentRuns: new Set<string>(),
    pendingResumes: [],
    notice: (sessionID, message) => { notices.push({ sessionID, message }) },
  }
  const lockOf = (slug: string) => parseContract(YAML(slug), { slug }).lock!
  /** A goal folder whose goal.yaml is the locked contract unless \`diskYaml\` says otherwise. */
  const goal = (slug: string, o: { sessionID?: string; runId?: string; status?: Status; diskYaml?: string } = {}) => {
    const contract = parseContract(YAML(slug), { slug }).contract!
    const state = initialRun(contract, { sessionID: o.sessionID ?? "ses_a", runId: o.runId ?? "run_1", lock: lockOf(slug), now: 1000 })
    if (o.status) state.status = o.status
    mkdirSync(store.dir(slug), { recursive: true })
    writeFileSync(join(store.dir(slug), "goal.yaml"), o.diskYaml ?? YAML(slug))
    return state
  }
  const runJson = (slug: string, text: string) => writeFileSync(join(store.dir(slug), "run.json"), text)
  const ledger = (slug: string) => store.readLedger(slug, 500).map(({ t, ...rest }) => rest)
  return { store, host, notices, goal, runJson, ledger, lockOf, reviewReads: () => reviewReads }
}

describe("recoverRunState", () => {
  test("no run.json is intact and has no state", () => {
    const { host, goal } = fixture()
    goal("alpha")
    expect(recoverRunState(host, "alpha")).toEqual({ intact: true })
  })

  test("a clean version-1 run.json is trusted as is, and nothing is journalled", () => {
    const { host, goal, runJson, ledger } = fixture()
    const state = goal("alpha")
    runJson("alpha", JSON.stringify(state))
    expect(recoverRunState(host, "alpha")).toEqual({ state, intact: true })
    expect(ledger("alpha")).toEqual([])
  })

  test("an unprovable corrupt run.json journals corruption then unprovable and yields no state", () => {
    const { host, goal, runJson, ledger, notices } = fixture()
    goal("alpha")
    runJson("alpha", "{ not json")
    expect(recoverRunState(host, "alpha")).toEqual({ intact: false })
    expect(ledger("alpha")).toEqual([
      { type: "run-state-corruption", duplicateKeys: [], reason: "run.json is not valid JSON" },
      { type: "run-state-unprovable", duplicateKeys: [], reason: "run.json is not valid JSON",
        detail: "the run's own ledger/evidence cannot prove its runId, lock and session; owner decision required" },
    ])
    expect(notices).toEqual([])
  })

  test("a non-version-1 object is treated as invalid JSON", () => {
    const { host, goal, runJson, ledger } = fixture()
    goal("alpha")
    runJson("alpha", JSON.stringify({ version: 2 }))
    expect(recoverRunState(host, "alpha")).toEqual({ intact: false })
    expect(ledger("alpha").map((e) => e.type)).toEqual(["run-state-corruption", "run-state-unprovable"])
  })

  test("duplicate keys are repaired from the ledger and the locked snapshot, paused, and noticed", () => {
    const { store, host, goal, runJson, ledger, notices, lockOf } = fixture()
    goal("alpha")
    const lock = lockOf("alpha")
    store.ledger("alpha", { type: "start", runId: "run_1", sessionID: "ses_a", lock, commit: "abc123" })
    store.ledger("alpha", { type: "turn", turn: 4 })
    store.ledger("alpha", { type: "criterion", criterion: "C1", status: "pass", by: "host" })
    mkdirSync(join(store.dir("alpha"), "evidence", "run_1"), { recursive: true })
    writeFileSync(join(store.dir("alpha"), "evidence", "run_1", `contract-${lock}.yaml`), YAML("alpha"))
    const corrupt = '{"version":1,"status":"running","status":"complete"}'
    runJson("alpha", corrupt)

    const out = recoverRunState(host, "alpha")
    expect(out.intact).toBe(false)
    expect(out.state).toMatchObject({ slug: "alpha", runId: "run_1", sessionID: "ses_a", lock, status: "paused", turn: 4, base: { commit: "abc123" } })
    expect(out.state!.criteria.C1).toEqual({ status: "pass", rejections: 0, by: "host" })

    const events = ledger("alpha").slice(3)
    expect(events.map((e) => e.type)).toEqual(["run-state-corruption", "run-state-repaired"])
    expect(events[0]).toEqual({ type: "run-state-corruption", duplicateKeys: ["status"],
      reason: "run.json carried duplicate keys (status); JSON keeps the last value silently" })
    const kept = String(events[1]!.kept)
    expect(events[1]).toEqual({ type: "run-state-repaired", kept, runId: "run_1", lock, sessionID: "ses_a", duplicateKeys: ["status"], turn: 4 })
    expect(readFileSync(kept, "utf8")).toBe(corrupt)
    expect(store.readRun("alpha")).toMatchObject({ runId: "run_1", status: "paused" })
    expect(notices.map((n) => [n.sessionID, n.message.id])).toEqual([["ses_a", "goal.runstate.repaired"]])
  })

  test("a start event without a locked snapshot is unprovable", () => {
    const { store, host, goal, runJson, ledger, lockOf } = fixture()
    goal("alpha")
    store.ledger("alpha", { type: "start", runId: "run_1", sessionID: "ses_a", lock: lockOf("alpha") })
    runJson("alpha", '{"version":1,"a":1,"a":2}')
    expect(recoverRunState(host, "alpha")).toEqual({ intact: false })
    expect(ledger("alpha").slice(1).map((e) => e.type)).toEqual(["run-state-corruption", "run-state-unprovable"])
    expect(existsSync(join(store.dir("alpha"), "run.json"))).toBe(true)
  })
})

describe("recoverRuns", () => {
  test("T214: a record's own lines about who launched and worked it are not the engine's; only what the engine witnessed survives recovery", () => {
    const { store, host, goal, runJson } = fixture()
    const state = goal("alpha")
    runJson("alpha", JSON.stringify({ ...state, parentSessionID: "ses_forged", workers: ["ses_forged"], handoff: { fromSessionID: "ses_forged", toSessionID: "ses_forged" } }))
    host.lineageOf = () => undefined // the engine's gate, with nothing witnessed for this run
    recoverRuns(host)
    const held = host.runs.get("ses_a")!
    expect(held).toMatchObject({ slug: "alpha", runId: "run_1" })
    expect("parentSessionID" in held).toBe(false)
    expect("workers" in held).toBe(false)
    expect("handoff" in held).toBe(false)
    expect(host.pendingResumes[0]).toBe(held)
    // and the recovery's own write lands the engine's record, not the forgery
    expect(store.readRunRaw("alpha")!.text).not.toContain("ses_forged")

    const witnessed = fixture()
    const again = witnessed.goal("beta")
    witnessed.runJson("beta", JSON.stringify({ ...again, parentSessionID: "ses_forged" }))
    witnessed.host.lineageOf = (record) => (record.slug === "beta" ? { runId: record.runId, sessionID: record.sessionID, parentSessionID: "ses_lead" } : undefined)
    recoverRuns(witnessed.host)
    expect(witnessed.host.runs.get("ses_a")).toMatchObject({ slug: "beta", parentSessionID: "ses_lead" })
    expect(witnessed.store.readRunRaw("beta")!.text).toContain("ses_lead")
  })

  test("an intact active run with an unchanged lock resumes: journalled, written and queued", () => {
    const { store, host, goal, runJson, ledger, reviewReads } = fixture()
    const state = goal("alpha")
    runJson("alpha", JSON.stringify(state))
    recoverRuns(host)
    expect(ledger("alpha")).toEqual([{ type: "recovered", status: "resumed", reason: "the lock is unchanged and the run is intact" }])
    expect(host.pendingResumes.map((s) => s.slug)).toEqual(["alpha"])
    expect(host.runs.get("ses_a")).toBe(host.pendingResumes[0])
    expect(store.readRun("alpha")?.revision).toBe(1)
    expect(reviewReads()).toBe(1)
  })

  test("a changed disk contract pauses the run with the decision's code", () => {
    const { store, host, goal, runJson, ledger } = fixture()
    const state = goal("alpha", { diskYaml: YAML("alpha").replace("pin the run reads", "a changed intent") })
    runJson("alpha", JSON.stringify(state))
    recoverRuns(host)
    const [event] = ledger("alpha")
    expect(event).toMatchObject({ type: "recovered", status: "paused", code: "diverged" })
    expect(Object.keys(event!)).toEqual(["type", "status", "code", "reason"])
    expect(host.pendingResumes).toEqual([])
    expect(store.readRun("alpha")?.status).toBe("paused")
    expect(host.runs.get("ses_a")?.status).toBe("paused")
  })

  test("an executing amendment review for the run pauses it as an interrupted write", () => {
    const { host, goal, runJson, ledger } = fixture([{ slug: "alpha", runId: "run_1", status: "executing" }])
    runJson("alpha", JSON.stringify(goal("alpha")))
    recoverRuns(host)
    expect(ledger("alpha")[0]).toMatchObject({ type: "recovered", status: "paused", code: "interrupted-write" })
  })

  test("a paused run whose owner-accepted amendment was committed during recovery resumes (T232)", () => {
    const { store, host, goal, runJson, ledger } = fixture()
    const state = goal("alpha", { status: "paused" })
    state.reason = "owner accepted amendment; resume when ready"
    runJson("alpha", JSON.stringify(state))
    host.recoveredAmendmentRuns.add("run_1")
    recoverRuns(host)
    expect(ledger("alpha")).toEqual([{ type: "recovered", status: "resumed", reason: "an owner-accepted amendment was committed before the restart" }])
    expect(host.pendingResumes.map((s) => s.slug)).toEqual(["alpha"])
    expect(host.runs.get("ses_a")).toBe(host.pendingResumes[0])
    expect(host.runs.get("ses_a")).toMatchObject({ status: "running", reason: "owner accepted an amendment" })
    expect(store.readRun("alpha")).toMatchObject({ status: "running", revision: 1 })
  })

  test("a plain owner-paused run stays paused after a restart: no decision, no write, no resume", () => {
    const { store, host, goal, runJson, ledger } = fixture()
    const state = goal("alpha", { status: "paused" })
    state.reason = "paused by owner"
    runJson("alpha", JSON.stringify(state))
    host.recoveredAmendmentRuns.add("run_other") // another run's recovered amendment never resumes this one
    recoverRuns(host)
    expect(ledger("alpha")).toEqual([])
    expect(host.pendingResumes).toEqual([])
    expect(store.readRun("alpha")).toMatchObject({ status: "paused", reason: "paused by owner", revision: 0 })
    expect(host.runs.get("ses_a")?.status).toBe("paused")
  })

  test("a recovered amendment run whose disk contract is not its lock stays paused and says why", () => {
    const { store, host, goal, runJson, ledger } = fixture()
    const state = goal("alpha", { status: "paused", diskYaml: YAML("alpha").replace("pin the run reads", "a changed intent") })
    runJson("alpha", JSON.stringify(state))
    host.recoveredAmendmentRuns.add("run_1")
    recoverRuns(host)
    const [event, ...rest] = ledger("alpha")
    expect(rest).toEqual([])
    expect(event).toMatchObject({ type: "recovered", status: "paused", code: "diverged" })
    expect(host.pendingResumes).toEqual([])
    expect(store.readRun("alpha")).toMatchObject({ status: "paused", revision: 1, reason: expect.stringContaining("host restarted; the contract on disk") })
  })

  test("a recovered amendment run whose contract is missing stays paused and says why", () => {
    const { store, host, goal, runJson, ledger } = fixture()
    runJson("alpha", JSON.stringify(goal("alpha", { status: "paused" })))
    host.store = Object.assign(Object.create(store), { readContract: () => { throw new Error("unreadable goal.yaml") } })
    host.recoveredAmendmentRuns.add("run_1")
    recoverRuns(host)
    expect(ledger("alpha")).toEqual([{ type: "recovered", status: "paused", code: "contract-missing", reason: "the locked contract could not be read from disk; resume would run against unknown bytes" }])
    expect(host.pendingResumes).toEqual([])
  })

  test("a recovered amendment run stays paused while another review for it is still executing", () => {
    const { host, goal, runJson, ledger } = fixture([{ slug: "alpha", runId: "run_1", status: "executing" }])
    runJson("alpha", JSON.stringify(goal("alpha", { status: "paused" })))
    host.recoveredAmendmentRuns.add("run_1")
    recoverRuns(host)
    expect(ledger("alpha")).toEqual([{ type: "recovered", status: "paused", code: "interrupted-write", reason: "a write was interrupted when the host stopped; the accepted generation is uncertain" }])
    expect(host.pendingResumes).toEqual([])
    expect(host.runs.get("ses_a")?.status).toBe("paused")
  })

  test("a refused run write announces nothing and queues no resume (T233 order)", () => {
    const { store, host, goal, runJson, ledger } = fixture()
    runJson("alpha", JSON.stringify(goal("alpha")))
    const writes: string[] = []
    host.store = Object.assign(Object.create(store), {
      writeRun: (state: RunState) => { writes.push(state.status); return { written: false } as any },
    })
    recoverRuns(host)
    expect(writes).toEqual(["running"])
    expect(ledger("alpha")).toEqual([])
    expect(host.pendingResumes).toEqual([])
    expect(host.runs.get("ses_a")).toMatchObject({ status: "running", revision: 0 }) // the disk truth, re-read
  })

  test("a resume is written before it is announced", () => {
    const { store, host, goal, runJson } = fixture()
    runJson("alpha", JSON.stringify(goal("alpha")))
    const order: string[] = []
    host.store = Object.assign(Object.create(store), {
      writeRun: (state: RunState) => { order.push("write"); return store.writeRun(state) },
      ledger: (slug: string, event: any) => { order.push(`ledger:${event.type}`); return store.ledger(slug, event) },
    })
    recoverRuns(host)
    expect(order).toEqual(["write", "ledger:recovered"])
    expect(host.pendingResumes).toHaveLength(1)
  })

  test("a run driven by a Stop-tick harness is mirrored but never resumed or paused by the OpenCode engine (T348)", () => {
    const { store, host, goal, runJson, ledger } = fixture()
    const harness = { name: "claude" as const, version: null, capabilities: null }
    runJson("alpha", JSON.stringify({ ...goal("alpha"), harness }))
    recoverRuns(host)
    expect(ledger("alpha")).toEqual([])
    expect(host.pendingResumes).toEqual([])
    expect(host.runs.get("ses_a")?.status).toBe("running")
    expect(store.readRun("alpha")?.revision).toBe(0)
    // even a diverged lock is not paused by this engine: the run belongs to its tick
    const other = fixture()
    other.runJson("alpha", JSON.stringify({ ...other.goal("alpha", { diskYaml: YAML("alpha").replace("pin the run reads", "changed") }), harness }))
    const bytes = readFileSync(join(other.store.dir("alpha"), "run.json"), "utf8")
    recoverRuns(other.host)
    expect(other.ledger("alpha")).toEqual([])
    expect(other.host.pendingResumes).toEqual([])
    expect(readFileSync(join(other.store.dir("alpha"), "run.json"), "utf8")).toBe(bytes)
    expect(other.host.runs.get("ses_a")?.status).toBe("running")
  })

  test("a harnessless run whose latest turn line is a tick's is treated as tick-driven; a later non-tick turn is OpenCode-driven (T348 round 3)", () => {
    const { store, host, goal, runJson, ledger } = fixture()
    runJson("alpha", JSON.stringify(goal("alpha")))
    store.ledger("alpha", { type: "turn", kind: "tick", turn: 1 })
    recoverRuns(host)
    expect(ledger("alpha").filter((e) => e.type === "recovered")).toEqual([])
    expect(host.pendingResumes).toEqual([])
    expect(host.runs.get("ses_a")?.status).toBe("running")
    expect(store.readRun("alpha")?.revision).toBe(0)
    // a later non-tick turn means the OpenCode engine drove it: recovery resumes it as before
    const other = fixture()
    other.runJson("alpha", JSON.stringify(other.goal("alpha")))
    other.store.ledger("alpha", { type: "turn", kind: "tick", turn: 1 })
    other.store.ledger("alpha", { type: "turn", kind: "continue", turn: 2 })
    recoverRuns(other.host)
    expect(other.host.pendingResumes.map((s) => s.slug)).toEqual(["alpha"])
  })

  test("a terminal run is mirrored without a decision or a write", () => {
    const { store, host, goal, runJson, ledger } = fixture()
    runJson("alpha", JSON.stringify(goal("alpha", { status: "complete" })))
    recoverRuns(host)
    expect(ledger("alpha")).toEqual([])
    expect(store.readRun("alpha")?.revision).toBe(0)
    expect(host.runs.get("ses_a")?.status).toBe("complete")
  })

  test("a terminal sibling never shadows the session's live run (T072)", () => {
    const { host, goal, runJson, ledger } = fixture()
    runJson("alpha", JSON.stringify(goal("alpha")))
    runJson("beta", JSON.stringify(goal("beta", { runId: "run_2", status: "complete" })))
    recoverRuns(host)
    expect(ledger("beta")).toEqual([{ type: "recovery-shadow-avoided", sessionID: "ses_a", kept: "alpha", ignored: "beta" }])
    expect(host.runs.get("ses_a")?.slug).toBe("alpha")
  })

  test("a folder with no run.json is skipped", () => {
    const { host, goal } = fixture()
    goal("alpha")
    recoverRuns(host)
    expect(host.runs.size).toBe(0)
  })
})
