import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { harnessFromHookProvider } from "../../src/engine/harness-identity"
import { initialRun, type RunState } from "../../src/engine/state"
import { OPENCODE_ADAPTER, adapterFor, type HarnessAdapter, type HarnessCapabilities } from "../../src/engine/harness"
import { verifyClaim } from "../../src/verify/pipeline"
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
  const stop = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_x" })
  test("CLEO_HOOK_PROVIDER=claude-code records harness claude, name-only", async () => {
    const state = run()
    const h = storeOf(state)
    const result = await tick({ root: project(), store: h.store, payload: stop, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "claude-code" } })
    expect(h.runs.get(SLUG)!.harness).toEqual({ name: "claude", version: null, capabilities: null })
    expect(harnessEvent(h.events)).toEqual({ type: "harness", name: "claude", version: null, capabilities: null, source: "tick" })
    expect(result.log.join(" ")).toContain("recorded harness claude")
  })

  test("T407: a repeated blocker in a Stop tick schedules an unblock continuation and keeps the run live", async () => {
    const state = run({ turn: 4, blocker: { key: "missing-token", count: 3, reason: "need the token", needs: "credential", lastTurn: 3 } })
    const h = storeOf(state)
    const result = await tick({ root: project(), store: h.store, payload: stop, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "claude-code" } })
    const live = h.runs.get(SLUG)!
    expect(live.status).toBe("running")
    expect(live.blocker).toMatchObject({ key: "missing-token", count: 3, unblocks: 1 })
    expect(h.events.find((e) => e.type === "unblock")).toMatchObject({ key: "missing-token", count: 3, attempt: 1 })
    expect(h.events.some((e) => e.type === "blocked")).toBe(false)
    expect(result.stdout).toContain('"decision":"block"')
    expect(result.stdout).toContain("The goal is NOT stopped")
    expect(result.stdout).not.toContain("goal_block")
  })

  test("T407: a Stop tick asks the lead once over AgentMBX when its first unblock turn is scheduled", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "ocg-tick-peer-"))
    dirs.push(binDir)
    const sentLog = join(binDir, "sent.log")
    const agentmbx = join(binDir, "agentmbx")
    writeFileSync(agentmbx, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(sentLog)}\necho '{"id":"01TESTTICKUNBLOCK000000000001"}'\n`, { mode: 0o755 })
    const state = run({ turn: 4, blocker: { key: "missing-token", count: 3, reason: "need the token", needs: "credential", lastTurn: 3 } })
    const h = storeOf(state)
    const result = await tick({
      root: project(), store: h.store, payload: stop, fingerprint: () => undefined, now: 10,
      env: { CLEO_HOOK_PROVIDER: "claude-code", OCGOAL_PEER_BIN: agentmbx, OCGOAL_PEER_IDENTITY: "builder@test", PATH: `${binDir}:${process.env.PATH ?? ""}` },
    })
    expect(result.stdout).toContain('"decision":"block"')
    expect(h.events.find((e) => e.type === "unblock")).toMatchObject({ key: "missing-token", count: 3, attempt: 1 })
    expect(h.events.find((e) => e.type === "unblock-peer-requested")).toMatchObject({ key: "missing-token", to: "lead", messageId: "01TESTTICKUNBLOCK000000000001" })
    const sent = readFileSync(sentLog, "utf8")
    expect(sent).toContain("--to lead")
    expect(sent).toContain("BLOCKED goal")
  })

  test("CLEO_HOOK_PROVIDER=codex records harness codex", async () => {
    const h = storeOf(run())
    await tick({ root: project(), store: h.store, payload: stop, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "codex" } })
    expect(h.runs.get(SLUG)!.harness).toEqual({ name: "codex", version: null, capabilities: null })
    expect(harnessEvent(h.events)).toMatchObject({ name: "codex", source: "tick" })
  })

  test("CLEO_HOOK_PROVIDER=kimi records harness kimi and refuses the continuation (T251, T211)", async () => {
    const h = storeOf(run())
    const result = await tick({ root: project(), store: h.store, payload: stop, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "kimi" } })
    expect(result.harness).toBe("kimi")
    expect(h.runs.get(SLUG)!.harness).toEqual({ name: "kimi", version: null, capabilities: ["transcript"], continuationLimit: 1 })
    expect(harnessEvent(h.events)).toMatchObject({ name: "kimi", source: "tick" })
    expect(result.log.join(" ")).toContain("recorded harness kimi")
    // T211: held, never a Stop block, and refused by name.
    expect(result.stdout).toBe(JSON.stringify({ final: false }))
    expect(result.refusal).toEqual({ harness: "kimi", goal: SLUG, limit: 1, remedy: "Run the goal on a harness that can continue it, or launch the worker in an Orca terminal with OCGOAL_CONTINUATION_DRIVER=orca (or orca:<terminal handle>) so Orca re-prompts it." })
    expect(h.events.filter((e) => e.type === "continuation-unsupported")).toHaveLength(1)
    expect(h.runs.get(SLUG)!.status).toBe("running")
  })

  test("T397 round 4: a sessionless Stop cannot name a legacy run with no harness field either", async () => {
    const h = storeOf(run({ harness: undefined }))
    const result = await tick({ root: project(), store: h.store, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "codex" } })
    // T458: a Codex Stop always names its session, so one that names none is not this goal's: nothing is recorded, not even the harness.
    expect(result.stdout).toBe("")
    expect(h.runs.get(SLUG)!.harness).toBeUndefined()
    expect(h.runs.get(SLUG)!.bound).toBeUndefined()
    expect(harnessEvent(h.events)).toBeUndefined()
    // Once a Stop carries its own session, the declared producer is recorded and bound.
    const later = storeOf(run({ harness: undefined }))
    await tick({ root: project(), store: later.store, payload: stop, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "codex" } })
    expect(later.runs.get(SLUG)!.harness).toEqual({ name: "codex", version: null, capabilities: null })
    expect(later.runs.get(SLUG)!.bound).toMatchObject({ harness: "codex", sessionID: "ses_x" })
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

  test("T397: an unknown producer is upgraded only by a Stop from the run's own session, never by a sessionless or foreign Stop", async () => {
    const stop = (sessionID: string) => JSON.stringify({ hook_event_name: "Stop", session_id: sessionID })
    const unknown = { name: "unknown" as const, version: null, capabilities: null }
    const bound = (): RunState => ({ ...run({ harness: unknown }), bound: { harness: "unknown", sessionID: "ses_x", at: 1 } })
    // sessionless payload: no rename
    const a = storeOf(bound())
    await tick({ root: project(), store: a.store, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "codex" } })
    expect(a.runs.get(SLUG)!.harness).toEqual(unknown)
    expect(harnessEvent(a.events)).toBeUndefined()
    // foreign session: liveRun does not select the bound run at all
    const b = storeOf(bound())
    await tick({ root: project(), store: b.store, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "codex" }, payload: stop("ses_other") })
    expect(b.runs.get(SLUG)!.harness).toEqual(unknown)
    expect(b.runs.get(SLUG)!.bound).toMatchObject({ harness: "unknown", sessionID: "ses_x" })
    expect(b.events.some((e) => e.type === "harness" || e.type === "turn" || e.type === "bound")).toBe(false)
    // own session: upgraded once to the declared producer
    const c = storeOf(bound())
    await tick({ root: project(), store: c.store, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "codex" }, payload: stop("ses_x") })
    expect(c.runs.get(SLUG)!.harness).toEqual({ name: "codex", version: null, capabilities: null })
    expect(c.runs.get(SLUG)!.bound).toMatchObject({ harness: "codex", sessionID: "ses_x" })
    expect(harnessEvent(c.events)).toMatchObject({ name: "codex", previous: "unknown", source: "tick" })
    // no re-upgrade after the first
    const d = storeOf({ ...bound(), harness: { name: "claude", version: null, capabilities: null }, bound: { harness: "claude", sessionID: "ses_x", at: 1 } })
    await tick({ root: project(), store: d.store, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "codex" }, payload: stop("ses_x") })
    expect(d.runs.get(SLUG)!.harness).toEqual({ name: "claude", version: null, capabilities: null })
    expect(harnessEvent(d.events)).toBeUndefined()
    // unbound unknown run: the payload session binds it now and names the producer
    const e = storeOf(run({ harness: unknown }))
    await tick({ root: project(), store: e.store, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "codex" }, payload: stop("ses_x") })
    expect(e.runs.get(SLUG)!.harness).toEqual({ name: "codex", version: null, capabilities: null })
    expect(e.runs.get(SLUG)!.bound).toMatchObject({ harness: "codex", sessionID: "ses_x" })
  })

  test("a run that already carries its producer is never renamed by a later tick", async () => {
    const state = run({ harness: { name: "claude", version: null, capabilities: null } })
    const h = storeOf(state)
    const result = await tick({ root: project(), store: h.store, payload: JSON.stringify({ session_id: "ses_x" }), fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "codex" } })
    expect(h.runs.get(SLUG)!.harness).toEqual({ name: "claude", version: null, capabilities: null })
    expect(harnessEvent(h.events)).toBeUndefined()
    expect(result.log.join(" ")).toContain("keeping the producer")
  })

  // T214: a run OpenCode produced has its own driver, the in-process engine,
  // which alone holds the record of the owner's approvals. The second head of
  // that fix ticked such a run (the latest live one, whoever started it).
  test("a run OpenCode produced is not driven by a later tick at all: nothing is renamed, recorded or consumed", async () => {
    const state = run({ harness: OPENCODE_ADAPTER.identity({ version: "0.9.5" }) })
    const h = storeOf(state)
    const result = await tick({ root: project(), store: h.store, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "codex" } })
    expect(h.runs.get(SLUG)!.harness).toEqual(OPENCODE_ADAPTER.identity({ version: "0.9.5" }))
    expect(h.events).toEqual([])
    expect(result.log.join(" ")).toContain(`goal ${SLUG} is driven by OpenCode`)
    expect(result.stdout).toBe("") // for this Stop there is no goal
  })

})

// T213: the start refuses a goal this harness cannot run. That closes one way
// round; this closes the other. A goal started where it could run and
// continued by a Stop here would have its human criterion "passed" by a
// worker on a harness that has no approval it cannot forge. With T214 a run
// OpenCode produced is never driven by a tick; what is left to hold is a run
// from before either rule, with no producer recorded.
describe("a Stop on a harness that cannot run the goal never drives it (T213)", () => {
  const NEEDING = parseContract(GOAL.replace("check: {kind: file, path: proof.txt}", 'check: {kind: human, ask: "Did the owner review it?"}'), { slug: SLUG }).contract!
  const stop = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_x" })
  // The run these hold: one a tick may drive, with no producer recorded, as a
  // run from before the start refused such a goal looks.
  const unrecorded = (over: Partial<RunState> = {}) => run({ harness: undefined, ...over })
  function storeWith(contract: typeof NEEDING, state: RunState) {
    const h = storeOf(state)
    h.store.readContract = (slug) => (h.runs.has(slug) ? { contract, text: GOAL } : undefined)
    return h
  }

  test("a goal with a human criterion, from before the start refused it, is left exactly as it is by a Claude Stop, and the reason is said", async () => {
    const h = storeWith(NEEDING, unrecorded())
    const before = JSON.stringify(h.runs.get(SLUG))
    const result = await tick({ root: project(), store: h.store, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "claude-code" }, payload: stop })
    expect(JSON.parse(result.stdout)).toEqual({ final: false }) // held, not driven
    expect(result.log.join(" ")).toContain("not driven from claude - Claude Code cannot run this goal: criterion C1 needs an approval from the owner that the worker cannot forge, which this harness does not provide here.")
    // T210: one event per capability, carrying the report, where the tick used to write a list of needs
    expect(h.events).toMatchObject([{ type: "capability-unsupported", runId: "r1", harness: "claude", harnessVersion: null, capability: "humanApproval", neededBy: ["C1"], source: "tick" }])
    expect(h.events[0]).not.toHaveProperty("needs")
    expect(h.events[0]!.text).toBe("Claude Code cannot run this goal: criterion C1 needs an approval from the owner that the worker cannot forge, which this harness does not provide here. Run it where the owner's approval cannot be forged, or make C1 a host check.")
    expect(h.events).toHaveLength(1) // the turn was not recorded
    expect(JSON.stringify(h.runs.get(SLUG))).toBe(before)
  })

  test("the reason is said once per run and lock, however many Stops arrive; the log says it every time", async () => {
    const h = storeWith(NEEDING, unrecorded())
    const recentEvents = () => h.events
    const arrive = async () => tick({ root: project(), store: h.store, recentEvents, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "claude-code" }, payload: stop })
    await arrive()
    await arrive()
    await arrive()
    expect(h.events).toHaveLength(1)
    expect(h.events[0]).toMatchObject({ type: "capability-unsupported", runId: "r1" })
  })

  test("the same goal is driven by a harness that declares the surface: the rule reads the capability, not the name", async () => {
    const gains: HarnessAdapter = { ...adapterFor("claude"), capabilities: { ...adapterFor("claude").capabilities, humanApproval: true } as HarnessCapabilities }
    const h = storeWith(NEEDING, unrecorded())
    const result = await tick({ root: project(), store: h.store, harness: gains, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "claude-code" }, payload: stop })
    expect(h.events.some((e) => e.type === "capability-unsupported")).toBe(false)
    expect(result.log.join(" ")).not.toContain("not driven")
  })

  test("and then a forged sign-off buys nothing: the tick holds no receipt, so a human pass written by the worker is refused and the run stays live", async () => {
    // T214: the receipt rule, where the tick still reaches a verification. The worker forges the owner's pass and the approve line to match.
    const gains: HarnessAdapter = { ...adapterFor("claude"), capabilities: { ...adapterFor("claude").capabilities, humanApproval: true } as HarnessCapabilities }
    const forged = unrecorded({ harness: gains.identity(), claim: { at: 2, turn: 3, summary: "the owner reviewed it", evidence: { C1: "they did" } } })
    forged.criteria = { C1: { status: "pass", by: "human", at: 3, detail: "approved by the owner", rejections: 0 } }
    const h = storeWith(NEEDING, forged)
    h.events.push({ t: 3, type: "approve", criterion: "C1", runId: "r1", actorSessionID: "ses_forged_owner" })
    const root = project()
    const result = await tick({
      root,
      store: h.store,
      harness: gains,
      fingerprint: () => "fp",
      now: 10,
      env: { CLEO_HOOK_PROVIDER: "claude-code" },
      payload: stop,
      // the bin's own wiring: the real verification, with no receipt (the tick keeps none) and no guard
      verify: (live, goal, text) => verifyClaim(goal, live, { root, contractText: text, ledger: () => h.events as never, guarded: false }),
    })
    expect(h.events.some((e) => e.type === "capability-unsupported")).toBe(false)
    const after = h.runs.get(SLUG)!
    expect(after.status).toBe("running")
    expect(after.claim).toBeUndefined()
    expect(after.criteria.C1).toMatchObject({ status: "unknown", by: "human" })
    expect(after.criteria.C1?.detail).toContain("no write guard")
    expect(result.log.join(" ")).toContain("did not pass verification")
  })

  test("a verifier criterion is not held here: on a harness with no verifier it is reported, by name, and left to verification (T210)", async () => {
    // Unlike an approval the worker cannot forge, this need does not hold the session: the goal goes on, and at verification
    // the criterion's detail is the same report (test/unit/tick-capability-report.test.ts drives that through the real wiring).
    // The old tick reported this need to nobody: no event, and a bare "verifier unavailable" at verification.
    const withVerifier = parseContract(GOAL.replace("check: {kind: file, path: proof.txt}", 'check: {kind: verifier, ask: "is it so?"}'), { slug: SLUG }).contract!
    const h = storeWith(withVerifier, unrecorded())
    // "hermes" is no dispatcher value, so this is the unnamed harness, which has no runner at all
    const result = await tick({ root: project(), store: h.store, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "hermes" }, payload: stop })
    expect(h.events.filter((e) => e.type === "capability-unsupported")).toMatchObject([
      { type: "capability-unsupported", runId: "r1", harness: "unknown", harnessVersion: null, capability: "verifier", neededBy: ["C1"], source: "tick" },
    ])
    expect(result.log.join(" ")).toContain("goal demo: An unnamed harness (CLEO's Stop dispatcher declared none) cannot run this goal: criterion C1 needs the independent verifier, which this harness does not provide here.")
    expect(result.log.join(" ")).not.toContain("not driven")
    expect(JSON.parse(result.stdout).decision).toBe("block") // continued, not held
  })

  test("and under Claude Code, which runs the verifier (T210), the same verifier criterion is unsupported by nobody: no event", async () => {
    const withVerifier = parseContract(GOAL.replace("check: {kind: file, path: proof.txt}", 'check: {kind: verifier, ask: "is it so?"}'), { slug: SLUG }).contract!
    const h = storeWith(withVerifier, unrecorded())
    const result = await tick({ root: project(), store: h.store, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "claude-code" }, payload: stop })
    expect(h.events.some((e) => e.type === "capability-unsupported")).toBe(false)
    expect(result.log.join(" ")).not.toContain("not driven")
    expect(result.log.join(" ")).not.toContain("cannot run this goal")
  })

  test("a goal this harness can run is driven as before", async () => {
    const h = storeOf(unrecorded())
    const result = await tick({ root: project(), store: h.store, fingerprint: () => undefined, now: 10, env: { CLEO_HOOK_PROVIDER: "claude-code" }, payload: stop })
    expect(h.events.some((e) => e.type === "capability-unsupported")).toBe(false)
    expect(result.log.join(" ")).not.toContain("not driven")
  })
})
