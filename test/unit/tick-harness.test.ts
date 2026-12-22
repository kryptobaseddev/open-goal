import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { CLEO_HOOK_PROVIDER, dispatcherIdentity, harnessFromHookProvider, opencodeIdentity, type HarnessIdentity } from "../../src/engine/harness-identity"
import type { LedgerEvent } from "../../src/engine/store"
import { initialRun, type RunState } from "../../src/engine/state"
import { adapterFor, type HarnessAdapter, type HarnessCapabilities } from "../../src/engine/harness"
import { tick, type TickStore } from "../../src/engine/tick"

// C3 — the Stop-dispatched tick records the harness CLEO declares in
// `CLEO_HOOK_PROVIDER`: claude-code -> claude, codex -> codex, kimi -> kimi, anything else
// (including absent) -> unknown. It never guesses from the transcript and never
// invents a version or a capability set the dispatcher did not supply.

const SLUG = "demo"
const GOAL = `schema: goal/v1\nid: ${SLUG}\ntitle: demo goal\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: s\n    check: {kind: file, path: proof.txt}\nplan:\n  - {id: S1, title: first, proves: [C1]}\n`
const contract = parseContract(GOAL, { slug: SLUG }).contract!

const dirs: string[] = []
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

function project(): string {
  const root = mkdtempSync(join(tmpdir(), "ocg-tick-harness-"))
  dirs.push(root)
  mkdirSync(join(root, ".opencode", "goals", SLUG), { recursive: true })
  return root
}

function run(over: Partial<RunState> = {}): RunState {
  const base = initialRun(contract, { sessionID: "ses_x", runId: "r1", lock: "a".repeat(64), now: 1 })
  return { ...base, turn: 3, status: "running", ...over, counters: { noProgress: 0, failures: 0, ...(over.counters ?? {}) } }
}

function storeOf(state: RunState) {
  const runs = new Map<string, RunState>([[state.slug, state]])
  const events: Array<Record<string, unknown> & { type: string }> = []
  const store: TickStore = {
    slugs: () => [...runs.keys()],
    readRun: (slug) => runs.get(slug),
    writeRun: (s) => void runs.set(s.slug, { ...s }),
    readContract: (slug) => (runs.has(slug) ? { contract, text: GOAL } : undefined),
    ledger: (_slug, event) => void events.push(event),
    evidence: () => "evidence.json",
  }
  return { store, runs, events }
}

const harnessEvent = (events: Array<Record<string, unknown> & { type: string }>) => events.find((e) => e.type === "harness")

describe("the dispatcher names the harness (C3)", () => {
  test("CLEO_HOOK_PROVIDER=claude-code records harness claude, name-only", async () => {
    const state = run()
    const h = storeOf(state)
    const result = await tick({ root: project(), store: h.store, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "claude-code" } })
    expect(h.runs.get(SLUG)!.harness).toEqual({ name: "claude", version: null, capabilities: null })
    expect(harnessEvent(h.events)).toEqual({ type: "harness", name: "claude", version: null, capabilities: null, source: "tick" })
    expect(result.log.join(" ")).toContain("recorded harness claude")
  })

  test("CLEO_HOOK_PROVIDER=codex records harness codex", async () => {
    const h = storeOf(run())
    await tick({ root: project(), store: h.store, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "codex" } })
    expect(h.runs.get(SLUG)!.harness).toEqual({ name: "codex", version: null, capabilities: null })
    expect(harnessEvent(h.events)).toMatchObject({ name: "codex", source: "tick" })
  })

  test("CLEO_HOOK_PROVIDER=kimi records harness kimi and refuses the continuation (T251, T211)", async () => {
    const h = storeOf(run())
    const result = await tick({ root: project(), store: h.store, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "kimi" } })
    expect(result.harness).toBe("kimi")
    expect(h.runs.get(SLUG)!.harness).toEqual({ name: "kimi", version: null, capabilities: ["transcript"], continuationLimit: 1 })
    expect(harnessEvent(h.events)).toMatchObject({ name: "kimi", source: "tick" })
    expect(result.log.join(" ")).toContain("recorded harness kimi")
    // T211: held, never a Stop block, and refused by name.
    expect(result.stdout).toBe(JSON.stringify({ final: false }))
    expect(result.refusal).toEqual({ harness: "kimi", goal: SLUG, limit: 1, remedy: "Run the goal on a harness that can continue it, or drive it with CLEO-issued prompts." })
    expect(h.events.filter((e) => e.type === "continuation-unsupported")).toHaveLength(1)
    expect(h.runs.get(SLUG)!.status).toBe("running")
  })

  test("no signal records unknown, and a transcript that says otherwise is not believed", async () => {
    const h = storeOf(run())
    // A Stop payload is harness-written data. It cannot rename the harness.
    const payload = JSON.stringify({ provider: "claude-code", harness: "claude", transcript_path: "/tmp/whatever.jsonl" })
    const result = await tick({ root: project(), store: h.store, payload, fingerprint: () => undefined, now: 10, env: {} })
    expect(h.runs.get(SLUG)!.harness).toEqual({ name: "unknown", version: null, capabilities: null })
    expect(result.log.join(" ")).toContain("no CLEO_HOOK_PROVIDER declared")
  })

  test("an unsupported provider is unknown, never the closest match", async () => {
    for (const value of ["gemini", "claude", "CLAUDE-CODE ", "cursor"]) {
      const h = storeOf(run())
      await tick({ root: project(), store: h.store, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: value } })
      expect({ value, name: h.runs.get(SLUG)!.harness?.name }).toEqual({ value, name: "unknown" })
    }
    // the mapping itself, stated once
    expect(harnessFromHookProvider("claude-code")).toBe("claude")
    expect(harnessFromHookProvider("codex")).toBe("codex")
    expect(harnessFromHookProvider("kimi")).toBe("kimi")
    expect(harnessFromHookProvider(undefined)).toBe("unknown")
    expect(harnessFromHookProvider("")).toBe("unknown")
    expect(harnessFromHookProvider("claude")).toBe("unknown")
  })

  test("a run that already carries its producer is never renamed by a later tick", async () => {
    const state = run({ harness: opencodeIdentity("0.9.5") })
    const h = storeOf(state)
    const result = await tick({ root: project(), store: h.store, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "codex" } })
    expect(h.runs.get(SLUG)!.harness).toEqual(opencodeIdentity("0.9.5"))
    expect(harnessEvent(h.events)).toBeUndefined()
    expect(result.log.join(" ")).toContain("keeping the producer")
  })

  test("the identity helpers describe the two paths, not a guess", () => {
    expect(dispatcherIdentity({})).toEqual({ name: "unknown", version: null, capabilities: null } satisfies HarnessIdentity)
    expect(dispatcherIdentity({ [CLEO_HOOK_PROVIDER]: "codex" })).toEqual({ name: "codex", version: null, capabilities: null })
    expect(opencodeIdentity("1.2.3")).toMatchObject({ name: "opencode", version: "1.2.3" })
  })
})

// T213: the start refuses a goal this harness cannot run. That closes one way
// round; this closes the other. A goal started where it could run (OpenCode)
// and continued by a Stop here would have its human criterion "passed" by a
// worker on a harness that has no approval it cannot forge.
describe("a Stop on a harness that cannot run the goal never drives it (T213)", () => {
  const NEEDING = parseContract(GOAL.replace("check: {kind: file, path: proof.txt}", 'check: {kind: human, ask: "Did the owner review it?"}'), { slug: SLUG }).contract!
  const stop = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_x" })
  function storeWith(contract: typeof NEEDING, state: RunState) {
    const h = storeOf(state)
    h.store.readContract = (slug) => (h.runs.has(slug) ? { contract, text: GOAL } : undefined)
    return h
  }

  test("a goal with a human criterion, produced on OpenCode, is left exactly as it is by a Claude Stop, and the reason is said", async () => {
    const h = storeWith(NEEDING, run({ harness: opencodeIdentity("0.13.2") }))
    const before = JSON.stringify(h.runs.get(SLUG))
    const result = await tick({ root: project(), store: h.store, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "claude-code" }, payload: stop })
    expect(JSON.parse(result.stdout)).toEqual({ final: false }) // held, not driven
    expect(result.log.join(" ")).toContain("not driven from claude - Claude Code cannot run this goal: criterion C1 needs an approval from the owner that the worker cannot forge, which this harness does not provide here.")
    expect(h.events).toMatchObject([{ type: "capability-unsupported", runId: "r1", harness: "claude", needs: [{ capability: "humanApproval", neededBy: ["C1"] }], source: "tick" }])
    expect(h.events).toHaveLength(1) // the turn was not recorded
    expect(JSON.stringify(h.runs.get(SLUG))).toBe(before)
  })

  test("the reason is said once per run and lock, however many Stops arrive; the log says it every time", async () => {
    const h = storeWith(NEEDING, run({ harness: opencodeIdentity("0.13.2") }))
    h.store.recent = () => h.events as LedgerEvent[]
    const arrive = async () => tick({ root: project(), store: h.store, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "claude-code" }, payload: stop })
    await arrive()
    await arrive()
    await arrive()
    expect(h.events).toHaveLength(1)
    expect(h.events[0]).toMatchObject({ type: "capability-unsupported", runId: "r1" })
  })

  test("the same goal is driven by a harness that declares the surface: the rule reads the capability, not the name", async () => {
    const gains: HarnessAdapter = { ...adapterFor("claude"), capabilities: { ...adapterFor("claude").capabilities, humanApproval: true } as HarnessCapabilities }
    const h = storeWith(NEEDING, run({ harness: opencodeIdentity("0.13.2") }))
    const result = await tick({ root: project(), store: h.store, harness: gains, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "claude-code" }, payload: stop })
    expect(h.events.some((e) => e.type === "capability-unsupported")).toBe(false)
    expect(result.log.join(" ")).not.toContain("not driven")
  })

  test("the other needs are left to the refusals that already handle them: a verifier criterion is not held here", async () => {
    // T147 fails such a criterion closed at verification, with a reason the agent sees; holding it here would replace that with an unexplained hold. test/unit/harness-matrix.test.ts holds that behaviour.
    const withVerifier = parseContract(GOAL.replace("check: {kind: file, path: proof.txt}", 'check: {kind: verifier, ask: "is it so?"}'), { slug: SLUG }).contract!
    const h = storeWith(withVerifier, run({ harness: opencodeIdentity("0.13.2") }))
    const result = await tick({ root: project(), store: h.store, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "claude-code" }, payload: stop })
    expect(h.events.some((e) => e.type === "capability-unsupported")).toBe(false)
    expect(result.log.join(" ")).not.toContain("not driven")
  })

  test("a goal this harness can run is driven as before", async () => {
    const h = storeOf(run({ harness: opencodeIdentity("0.13.2") }))
    const result = await tick({ root: project(), store: h.store, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "claude-code" }, payload: stop })
    expect(h.events.some((e) => e.type === "capability-unsupported")).toBe(false)
    expect(result.log.join(" ")).not.toContain("not driven")
  })
})
