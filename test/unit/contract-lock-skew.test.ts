import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { contractProvider, lockOf, loadContractProvider, loadCore, resetContractProvider } from "../../src/contract/provider"
import { projectInventory } from "../../src/engine/inventory"
import { divergenceOf, lockedContract, lockProviderOf, type ContractStoreReader } from "../../src/engine/locked-contract"
import { recoverRuns } from "../../src/engine/run-recovery"
import { Store } from "../../src/engine/store"
import { initialRun, type RunState } from "../../src/engine/state"
import { tick, type TickStore } from "../../src/engine/tick"
import { verifyClaim } from "../../src/verify/pipeline"

// T276: the tick serves the bundled contract copy (T272), but a run's lock may
// have been written by a core whose lock algorithm differs. The tick re-checks
// with core before it rejects a claim, and names the skew once per run.
const SLUG = "skew"
const GOAL = `schema: goal/v1\nid: ${SLUG}\ntitle: skew goal\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: s\n    check: {kind: file, path: proof.txt}\n`
const contract = parseContract(GOAL, { slug: SLUG }).contract!
const STUB = join(import.meta.dir, "../fixtures/core-lock-skew/goal/api.ts")
const stubCore = () => loadContractProvider(() => loadCore(STUB))

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})
// T282: an earlier file in the same process (e.g. tick-deadline) may have
// memoised the installed core; start each test from no provider.
beforeEach(() => resetContractProvider())
afterEach(() => resetContractProvider())

/** The lock the stub core writes at start, then the tick's bundled copy again. */
async function stubLock(text: string) {
  const lock = (await stubCore()).impl.lockOf(text)
  resetContractProvider()
  return lock
}

function harness(lock: string) {
  const root = mkdtempSync(join(tmpdir(), "ocg-skew-"))
  dirs.push(root)
  mkdirSync(join(root, ".opencode", "goals", SLUG), { recursive: true })
  const runs = new Map<string, RunState>()
  const events: Array<Record<string, unknown> & { type: string }> = []
  runs.set(SLUG, { ...initialRun(contract, { sessionID: "ses_x", runId: "r1", lock, now: 1 }), turn: 3 })
  const store: TickStore = {
    slugs: () => [...runs.keys()],
    readRun: (slug) => runs.get(slug),
    writeRun: (s) => void runs.set(s.slug, { ...s }),
    readContract: () => ({ contract, text: GOAL }),
    ledger: (_slug, event) => void events.push(event),
    evidence: () => "evidence.json",
  }
  const claim = () => {
    const state = runs.get(SLUG)!
    runs.set(SLUG, { ...state, claim: { at: 1, turn: state.turn, summary: "s", evidence: {} } })
  }
  const once = (load: () => ReturnType<typeof stubCore>, lockProvider?: string) =>
    tick({ root, store, fingerprint: () => "fp", now: 10, verify: (s, c, text) => verifyClaim(c, s, { root, contractText: text, loadCore: load, lockProvider: () => lockProvider }) })
  return { root, runs, events, claim, once }
}

test("a claim on a goal started under a core whose lockOf differs still verifies through the bundled tick; the skew is journalled once (T276)", async () => {
  const lock = await stubLock(GOAL)
  expect(lock).not.toBe(lockOf(GOAL))
  expect(contractProvider()).toBe("bundled")
  const h = harness(lock)
  // A failing claim: the lock is accepted, so the verdict is about the check, not integrity.
  h.claim()
  await h.once(stubCore)
  expect(h.runs.get(SLUG)!.status).toBe("running")
  expect(h.runs.get(SLUG)!.verdict?.lines.join(" ")).not.toContain("goal.yaml changed")
  // The next claim, again from the bundled copy, passes and completes; no second skew event.
  resetContractProvider()
  writeFileSync(join(h.root, "proof.txt"), "ok\n")
  h.claim()
  const result = await h.once(stubCore)
  expect(result.stdout).toBe("")
  expect(h.runs.get(SLUG)!.status).toBe("complete")
  const skews = h.events.filter((e) => e.type === "contract-lock-skew")
  expect(skews).toEqual([{ type: "contract-lock-skew", runId: "r1", lock, bundled: expect.stringMatching(/^bundled@/), core: "cleocode-core@2099.1.1", source: "tick" }])
})

test("a true contract change is still rejected, by both providers (T276)", async () => {
  const h = harness(await stubLock(`${GOAL}# before the edit\n`))
  writeFileSync(join(h.root, "proof.txt"), "ok\n")
  h.claim()
  await h.once(stubCore)
  const state = h.runs.get(SLUG)!
  expect(state.status).toBe("running")
  expect(state.verdict?.passed).toBe(false)
  expect(state.verdict?.lines.join(" ")).toContain("goal.yaml changed")
  expect(h.events.some((e) => e.type === "contract-lock-skew")).toBe(false)
})

test("when the locks agree the tick never loads core (T276)", async () => {
  const h = harness(lockOf(GOAL))
  writeFileSync(join(h.root, "proof.txt"), "ok\n")
  h.claim()
  await h.once(() => {
    throw new Error("core must not load when the bundled lock matches")
  })
  expect(h.runs.get(SLUG)!.status).toBe("complete")
  expect(contractProvider()).toBe("bundled")
})

test("the in-process engine, served by a core whose lockOf differs, reads a run locked by the bundled copy with a cold cache: no divergence, the skew journalled once (T279)", async () => {
  const lock = lockOf(GOAL)
  await stubCore()
  expect(contractProvider()).toBe("cleocode-core@2099.1.1")
  const events: Array<Record<string, unknown>> = []
  const store = {
    readContract: () => ({ contract, lock: lockOf(GOAL), text: GOAL, issues: [] }),
    locate: () => tmpdir(),
    roots: { goalsRel: ".opencode/goals" },
    ledger: (_slug: string, event: Record<string, unknown>) => void events.push(event),
    recent: () => events,
  } as unknown as ContractStoreReader
  const state: RunState = initialRun(contract, { sessionID: "ses_x", runId: "r1", lock, now: 1 })
  // Three cold reads, the run row never saved in between: one skew event.
  for (let i = 0; i < 3; i++) expect(lockedContract(store, new Map(), { ...state })).toEqual(contract)
  expect(divergenceOf(store, state)).toBeUndefined()
  expect(events).toEqual([{ type: "contract-lock-skew", runId: "r1", lock, bundled: expect.stringMatching(/^bundled@/), core: "cleocode-core@2099.1.1", source: "engine" }])
  // A text neither provider reproduces is still a divergence.
  const edited = `${GOAL}# edited\n`
  const changed = { ...store, readContract: () => ({ contract, lock: lockOf(edited), text: edited, issues: [] }) } as ContractStoreReader
  expect(lockedContract(changed, new Map(), state)).toBeUndefined()
  expect(divergenceOf(changed, state)).toBeDefined()
})

test("with core missing after a start under a skewed core, the tick says the installed provider could not reproduce the lock, not that goal.yaml changed (T279)", async () => {
  const h = harness(await stubLock(GOAL))
  writeFileSync(join(h.root, "proof.txt"), "ok\n")
  h.claim()
  await h.once(() => loadContractProvider(async () => ({ reason: "not-installed" })), "cleocode-core@2099.1.1")
  const state = h.runs.get(SLUG)!
  expect(state.status).toBe("running")
  const said = state.verdict?.lines.join(" ") ?? ""
  expect(said).toContain("could not be reproduced by the installed contract provider (bundled")
  expect(said).toContain("written under cleocode-core@2099.1.1")
  expect(said).not.toContain("goal.yaml changed")
})

test("with core missing and a run the bundled copy started, a mismatch is a changed goal.yaml, with no advice to install core (T279)", async () => {
  const h = harness(lockOf(`${GOAL}# before the edit\n`))
  h.claim()
  await h.once(() => loadContractProvider(async () => ({ reason: "not-installed" })), "bundled")
  const said = h.runs.get(SLUG)!.verdict?.lines.join(" ") ?? ""
  expect(said).toContain("goal.yaml changed")
  expect(said).not.toContain("@cleocode/core")
})

test("restart recovery and the inventory, served by a skewed core, resume and list an unedited goal the bundled copy locked (T279)", async () => {
  const lock = lockOf(GOAL)
  await stubCore()
  const root = mkdtempSync(join(tmpdir(), "ocg-skew-recover-"))
  dirs.push(root)
  const store = new Store(root, undefined, { log: () => {} })
  mkdirSync(store.dir(SLUG), { recursive: true })
  writeFileSync(store.contractPath(SLUG), GOAL)
  const state = initialRun(contract, { sessionID: "ses_x", runId: "r1", lock, now: 1 })
  expect(state.status).toBe("running")
  store.writeRun(state)
  const host = { store, runs: new Map<string, RunState>(), amendmentReviews: { all: () => [] }, recoveredAmendmentRuns: new Set<string>(), pendingResumes: [] as RunState[], notice: () => {} }
  recoverRuns(host)
  expect(host.pendingResumes.map((s) => s.runId)).toEqual(["r1"])
  expect(store.readRun(SLUG)!.status).toBe("running")
  const row = projectInventory(store, host.runs.values())[0]!
  expect(row.valid).toBe(true)
})

test("with core missing, the message names the provider that wrote the current lock: the latest amendment of the run, else the start (T283)", async () => {
  const ledger: Array<Record<string, unknown> & { type: string }> = [
    { type: "start", runId: "r0", lock: "old", contractProvider: "cleocode-core@1.0.0" },
    { type: "amended", newLock: "L2", contractProvider: "cleocode-core@1.0.0" },
    { type: "start", runId: "r1", lock: "L1", contractProvider: "bundled" },
  ]
  const store = { recent: () => ledger } as unknown as Pick<Store, "recent">
  const run = { slug: SLUG, runId: "r1", lock: "L2" }
  // An amendment of an earlier run never names this run's lock.
  expect(lockProviderOf(store, run)).toBe("bundled")
  ledger.push({ type: "amended", newLock: "L2", contractProvider: "cleocode-core@2099.1.1" })
  expect(lockProviderOf(store, run)).toBe("cleocode-core@2099.1.1")
  // An amendment that did not record its provider falls back to the start.
  ledger.push({ type: "amended", newLock: "L3" })
  expect(lockProviderOf(store, { ...run, lock: "L3" })).toBe("bundled")
  // A bundled start amended under the skewed core: the tick, with core missing, says so.
  const h = harness(await stubLock(GOAL))
  writeFileSync(join(h.root, "proof.txt"), "ok\n")
  h.claim()
  await h.once(() => loadContractProvider(async () => ({ reason: "not-installed" })), lockProviderOf(store, run))
  const said = h.runs.get(SLUG)!.verdict?.lines.join(" ") ?? ""
  expect(said).toContain("written under cleocode-core@2099.1.1")
  expect(said).not.toContain("goal.yaml changed")
})

test("lockProviderOf stops at the next start row: a later run's amendment to the same lock never names an older run's provider (T287)", () => {
  const ledger: Array<Record<string, unknown> & { type: string }> = [
    { type: "start", runId: "r1", lock: "L1", contractProvider: "bundled" },
    { type: "amended", newLock: "L2", contractProvider: "bundled" },
    { type: "start", runId: "r2", lock: "L2", contractProvider: "bundled" },
    { type: "amended", newLock: "L2", contractProvider: "cleocode-core@2099.1.1" },
  ]
  const store = { recent: () => ledger } as unknown as Pick<Store, "recent">
  // r1's own amendment wrote L2; r2's later amendment row is not r1's.
  expect(lockProviderOf(store, { slug: SLUG, runId: "r1", lock: "L2" })).toBe("bundled")
  // r2 still finds its own amendment after its start.
  expect(lockProviderOf(store, { slug: SLUG, runId: "r2", lock: "L2" })).toBe("cleocode-core@2099.1.1")
  // An r1 lock no r1 amendment wrote falls back to r1's start, never to r2's rows.
  ledger.splice(1, 1)
  expect(lockProviderOf(store, { slug: SLUG, runId: "r1", lock: "L2" })).toBe("bundled")
})

test("restart recovery, served by a skewed core, repairs a corrupt run.json the bundled copy locked instead of reporting it unprovable (T283)", async () => {
  const lock = lockOf(GOAL)
  await stubCore()
  const root = mkdtempSync(join(tmpdir(), "ocg-skew-repair-"))
  dirs.push(root)
  const store = new Store(root, undefined, { log: () => {} })
  mkdirSync(store.dir(SLUG), { recursive: true })
  writeFileSync(store.contractPath(SLUG), GOAL)
  store.writeContractSnapshot(SLUG, "r1", lock, GOAL)
  store.ledger(SLUG, { type: "start", runId: "r1", sessionID: "ses_x", lock })
  writeFileSync(join(store.dir(SLUG), "run.json"), "{ not json")
  const host = { store, runs: new Map<string, RunState>(), amendmentReviews: { all: () => [] }, recoveredAmendmentRuns: new Set<string>(), pendingResumes: [] as RunState[], notice: () => {} }
  recoverRuns(host)
  const types = store.recent(SLUG, 100).map((e) => e.type)
  expect(types).toContain("run-state-repaired")
  expect(types).not.toContain("run-state-unprovable")
  expect(store.readRun(SLUG)).toMatchObject({ runId: "r1", lock, status: "paused" })
})
