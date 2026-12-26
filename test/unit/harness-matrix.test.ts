import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { tick, type TickStore } from "../../src/engine/tick"
import { initialRun, type RunState } from "../../src/engine/state"
import { parseContract } from "../../src/contract/parse"
import { verifyClaim } from "../../src/verify/pipeline"
import {
  ANTIGRAVITY_CONVERSATION_ENV,
  CLEO_HOOK_PROVIDER,
  PI_AGENT_ENV,
  T3CODE_THREAD_ENV,
  HARNESS_NAMES,
  KIMI_STOP_RETRIGGER_LIMIT,
  TICK_CAPABILITIES,
  adapterFor,
  capabilityList,
  harnessFromHookProvider,
  tickAdapter,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessIdentity,
  type HarnessName,
} from "../../src/engine/harness"

// v0.10.0 C5 - the capability matrix and the dispatcher signal. The table below
// is the same table as docs/research/harness-adapter.md; if the note and the code
// ever disagree, this file fails. Codex/Hermes/Kimi are install-and-tick smoke
// cases (assumption A3): they get the tick's capabilities and no parity claim —
// except Kimi's continuation, which its Stop hook cannot deliver (T211), and the
// verifier on Claude Code and Codex (T210), which each runs as a detached read-only
// round of the harness's own CLI.

const MATRIX: Record<HarnessName, HarnessCapabilities> = {
  opencode: { start: true, continuation: true, events: true, tools: true, forms: true, verifier: true, tui: true, steering: true, transcript: false, version: true, humanApproval: true },
  claude: { start: false, continuation: true, events: false, tools: false, forms: false, verifier: true, tui: false, steering: false, transcript: true, version: false, humanApproval: false },
  codex: { start: false, continuation: true, events: false, tools: false, forms: false, verifier: true, tui: false, steering: false, transcript: true, version: false, humanApproval: false },
  hermes: { start: false, continuation: true, events: false, tools: false, forms: false, verifier: false, tui: false, steering: false, transcript: true, version: false, humanApproval: false },
  kimi: { start: false, continuation: false, events: false, tools: false, forms: false, verifier: false, tui: false, steering: false, transcript: true, version: false, humanApproval: false },
  antigravity: { start: false, continuation: true, events: false, tools: false, forms: false, verifier: false, tui: false, steering: false, transcript: false, version: false, humanApproval: false },
  pi: { start: false, continuation: true, events: false, tools: false, forms: false, verifier: false, tui: false, steering: false, transcript: true, version: false, humanApproval: false },
  t3code: { start: false, continuation: false, events: false, tools: false, forms: false, verifier: false, tui: false, steering: false, transcript: false, version: false, humanApproval: false },
  unknown: { start: false, continuation: true, events: false, tools: false, forms: false, verifier: false, tui: false, steering: false, transcript: true, version: false, humanApproval: false },
}

/** What a Kimi run records: the adapter's own declaration, with `continuation` absent. */
const KIMI_IDENTITY = { name: "kimi", version: null, capabilities: ["transcript"], continuationLimit: 1 } satisfies HarnessIdentity

describe("the harness capability matrix (C5)", () => {
  test("every named harness matches the documented table exactly", () => {
    for (const name of HARNESS_NAMES) expect({ name, capabilities: adapterFor(name).capabilities }).toEqual({ name, capabilities: MATRIX[name] })
  })

  test("only OpenCode gets tools, forms, steering and the TUI; the verifier is OpenCode's child session, or Claude Code's and Codex's detached read-only run, and nobody else's", () => {
    for (const name of HARNESS_NAMES) {
      const caps = adapterFor(name).capabilities
      expect(caps.forms).toBe(name === "opencode")
      expect(caps.tui).toBe(name === "opencode")
      expect(caps.tools).toBe(name === "opencode")
      expect(caps.steering).toBe(name === "opencode")
      // T210: the verifier where a surface backs it, and nowhere else
      expect(caps.verifier).toBe(name === "opencode" || name === "claude" || name === "codex")
    }
  })

  test("Claude Code and Codex declare the verifier with a detached read-only surface; Kimi, Hermes, Antigravity and unknown stay host-only (T210)", () => {
    for (const [name, runner] of [
      ["claude", "claude -p"],
      ["codex", "codex exec"],
    ] as const) {
      const adapter = adapterFor(name)
      const surface = adapter.verification
      expect(surface.kind).toBe("detached-read-only")
      if (surface.kind !== "detached-read-only") throw new Error("unreachable")
      expect(surface.runner).toBe(runner)
      expect(typeof surface.run).toBe("function")
      // the shared profile plus the verifier, and nothing else moved
      expect({ ...adapter.capabilities, verifier: false }).toEqual(TICK_CAPABILITIES)
      expect(adapter.capabilities.verifier).toBe(true)
      // read through the dispatcher's own signal, which is how the tick gets it
      expect(tickAdapter({ [CLEO_HOOK_PROVIDER]: name === "claude" ? "claude-code" : "codex" }).verification.kind).toBe("detached-read-only")
    }
    // no runner, no capability: Kimi, Hermes, Antigravity and anything the dispatcher did not name
    for (const name of ["kimi", "hermes", "antigravity", "unknown"] as const) {
      const adapter = adapterFor(name)
      expect(adapter.capabilities.verifier).toBe(false)
      expect(adapter.verification.kind).toBe("host-only")
    }
    expect(tickAdapter({}).verification.kind).toBe("host-only")
  })

  test("Antigravity is detected from its hook environment marker, continues with its native continue decision, and keeps no verifier or transcript (T397, T210 review of #164)", () => {
    expect(HARNESS_NAMES).toContain("antigravity")
    const antigravity = adapterFor("antigravity")
    expect(antigravity.name).toBe("antigravity")
    expect(antigravity.capabilities).toEqual(MATRIX.antigravity)
    // its Stop hook answers {"decision":"continue","reason":…}; the adapter emits exactly that from the tick
    const continuation = antigravity.continuation("continue", "keep going")
    expect(continuation).toEqual({
      kind: "stop-block",
      tail: "continue",
      reason: "keep going",
      payload: JSON.stringify({ decision: "continue", reason: "keep going" }),
    })
    expect(antigravity.verification).toEqual({ kind: "host-only", reason: expect.stringContaining("no headless agy -p runner is built for the independent verifier") })
    expect(antigravity.forms).toBeNull()
    expect(antigravity.identity()).toEqual({ name: "antigravity", version: null, capabilities: null })
    expect(antigravity.admission().kind).toBe("cleo-start")
    // CLEO's STOP_DISPATCH_PROVIDERS is still ['claude-code', 'codex', 'kimi']: no dispatcher value names Antigravity, but the
    // hook process the real AGY CLI runs carries ANTIGRAVITY_CONVERSATION_ID (observed in `.agents/hooks.json`).
    for (const value of ["antigravity", "agy", "google-antigravity", "Antigravity"]) expect(harnessFromHookProvider(value), value).toBe("unknown")
    expect(tickAdapter({ CLEO_HOOK_PROVIDER: "antigravity" }).name).toBe("unknown")
    for (const [env, name] of [
      [{ [ANTIGRAVITY_CONVERSATION_ENV]: "conv-1" }, "antigravity"],
      [{ [ANTIGRAVITY_CONVERSATION_ENV]: "  " }, "unknown"],
      [{ [CLEO_HOOK_PROVIDER]: "claude-code", [ANTIGRAVITY_CONVERSATION_ENV]: "conv-1" }, "claude"],
    ] as const) {
      const adapter = tickAdapter(env)
      expect(adapter.name, JSON.stringify(env)).toBe(name)
      expect(adapter.identity().name, JSON.stringify(env)).toBe(name)
    }
  })

  test("Pi and T3 Code are detected from their own process markers; the dispatcher's name and the agent's marker win over the host's (T399)", () => {
    expect(HARNESS_NAMES).toContain("pi")
    expect(HARNESS_NAMES).toContain("t3code")
    for (const value of ["pi", "t3code", "t3", "pi-coding-agent"]) expect(harnessFromHookProvider(value), value).toBe("unknown")
    for (const [env, name] of [
      [{ [PI_AGENT_ENV]: "true" }, "pi"],
      [{ [PI_AGENT_ENV]: "1" }, "unknown"],
      [{ [PI_AGENT_ENV]: "" }, "unknown"],
      [{ [T3CODE_THREAD_ENV]: "thread-1" }, "t3code"],
      [{ [T3CODE_THREAD_ENV]: "  " }, "unknown"],
      // Pi inside T3 Code is Pi: its extension continues it
      [{ [T3CODE_THREAD_ENV]: "thread-1", [PI_AGENT_ENV]: "true" }, "pi"],
      // Claude Code or Codex inside T3 Code: their own Stop hook, named by CLEO's dispatcher, continues it
      [{ [T3CODE_THREAD_ENV]: "thread-1", [CLEO_HOOK_PROVIDER]: "claude-code" }, "claude"],
      [{ [T3CODE_THREAD_ENV]: "thread-1", [CLEO_HOOK_PROVIDER]: "codex" }, "codex"],
      [{ [PI_AGENT_ENV]: "true", [CLEO_HOOK_PROVIDER]: "kimi" }, "kimi"],
      [{ [ANTIGRAVITY_CONVERSATION_ENV]: "conv-1", [PI_AGENT_ENV]: "true" }, "antigravity"],
      // another agent's own session variable: the marker is inherited, so it names nothing
      [{ [T3CODE_THREAD_ENV]: "thread-1", CLAUDE_CODE_SESSION_ID: "s" }, "unknown"],
      [{ [T3CODE_THREAD_ENV]: "thread-1", CODEX_THREAD_ID: "s" }, "unknown"],
      [{ [PI_AGENT_ENV]: "true", PI_SESSION_ID: "p", CLAUDE_CODE_SESSION_ID: "s" }, "unknown"],
    ] as const) {
      const adapter = tickAdapter(env)
      expect(adapter.name, JSON.stringify(env)).toBe(name)
      expect(adapter.capabilities, JSON.stringify(env)).toEqual(MATRIX[name])
    }
    // T3 Code with no continuation of its own still takes a declared external driver (T401)
    const driven = tickAdapter({ [T3CODE_THREAD_ENV]: "thread-1", OCGOAL_CONTINUATION_DRIVER: "orca:term_abc" })
    expect(driven.name).toBe("t3code")
    expect(driven.capabilities.continuation).toBe(true)
    expect(driven.continuation("continue", "go").kind).toBe("driver")
  })

  test("CLEO_HOOK_PROVIDER is the only signal, and an unknown value stays unknown", () => {
    expect(harnessFromHookProvider("claude-code")).toBe("claude")
    expect(harnessFromHookProvider("codex")).toBe("codex")
    expect(harnessFromHookProvider(undefined)).toBe("unknown")
    expect(harnessFromHookProvider("")).toBe("unknown")
    // CLEO T15415 adds kimi to STOP_DISPATCH_PROVIDERS (T251).
    expect(harnessFromHookProvider("kimi")).toBe("kimi")
    // Hermes has no dispatcher value today. Naming it here would be a guess, so it stays unknown.
    expect(harnessFromHookProvider("hermes")).toBe("unknown")
    expect(harnessFromHookProvider("Kimi")).toBe("unknown")
    expect(harnessFromHookProvider("claude")).toBe("unknown")
    expect(harnessFromHookProvider("some-harness")).toBe("unknown")
  })

  test("the tick records the declared harness, name-only; the shared profile with no runner declares neither forms nor a verifier", async () => {
    const seen: Array<{ provider: string | undefined; name: HarnessName }> = []
    for (const [provider, expected] of [
      [undefined, "unknown"],
      ["claude-code", "claude"],
      ["codex", "codex"],
      ["other", "unknown"],
    ] as const) {
      if (provider === undefined) delete process.env[CLEO_HOOK_PROVIDER]
      else process.env[CLEO_HOOK_PROVIDER] = provider
      try {
        const { store, runs } = storeOf(liveRun())
        const run = await tick({ root: project(), store, payload: JSON.stringify({ hook_event_name: "Stop", session_id: "ses_x" }) })
        expect(run.harness).toBe(expected)
        expect(run.log.join(" ")).toContain(`harness ${expected}`)
        // The run SHALL record it: the identity on run.json is the declaration,
        // name-only (CLEO tells the dispatcher nothing else) — never inferred.
        expect(runs.get(SLUG)!.harness).toEqual({ name: expected, version: null, capabilities: null })
        seen.push({ provider, name: run.harness })
      } finally {
        delete process.env[CLEO_HOOK_PROVIDER]
      }
    }
    expect(seen).toEqual([
      { provider: undefined, name: "unknown" },
      { provider: "claude-code", name: "claude" },
      { provider: "codex", name: "codex" },
      { provider: "other", name: "unknown" },
    ])
    // The capability set the profile with no runner declares (T210: Claude Code and Codex add the verifier on top of it).
    expect(TICK_CAPABILITIES.forms).toBe(false)
    expect(TICK_CAPABILITIES.verifier).toBe(false)
  })

  test("T397: an Antigravity hook environment is recorded as antigravity and continued with its native continue decision", async () => {
    const saved = process.env[ANTIGRAVITY_CONVERSATION_ENV]
    process.env[ANTIGRAVITY_CONVERSATION_ENV] = "conv-1"
    delete process.env[CLEO_HOOK_PROVIDER]
    try {
      const h = storeOf(liveRun())
      const result = await tick({ root: project(), store: h.store, payload: JSON.stringify({ hook_event_name: "Stop", session_id: "ses_x" }) })
      expect(result.harness).toBe("antigravity")
      expect(JSON.parse(result.stdout)).toMatchObject({ decision: "continue", reason: expect.any(String) })
      expect(h.runs.get(SLUG)!.harness).toEqual({ name: "antigravity", version: null, capabilities: null })
    } finally {
      if (saved === undefined) delete process.env[ANTIGRAVITY_CONVERSATION_ENV]
      else process.env[ANTIGRAVITY_CONVERSATION_ENV] = saved
    }
  })

  test("T397: a run started without a hook producer is named by the first Stop hook that declares one, only for its own session, and only once", async () => {
    const state: RunState = {
      ...liveRun(),
      harness: { name: "unknown", version: null, capabilities: null },
      bound: { harness: "unknown", sessionID: "ses_x", at: 1 },
    }
    const stopFor = (sessionID: string) => JSON.stringify({ hook_event_name: "Stop", session_id: sessionID })
    // A sessionless Stop never renames a run bound to a session.
    const sessionless = storeOf({ ...state })
    await tick({ root: project(), store: sessionless.store, harness: tickAdapter({ [CLEO_HOOK_PROVIDER]: "codex" }) })
    expect(sessionless.runs.get(SLUG)!.harness).toEqual({ name: "unknown", version: null, capabilities: null })
    expect(sessionless.runs.get(SLUG)!.bound).toMatchObject({ harness: "unknown", sessionID: "ses_x" })
    expect(sessionless.events.some((e) => e.type === "harness")).toBe(false)
    // A Stop from another session is not this run's goal and changes nothing.
    const foreign = storeOf({ ...state })
    const foreignResult = await tick({ root: project(), store: foreign.store, harness: tickAdapter({ [CLEO_HOOK_PROVIDER]: "codex" }), payload: stopFor("ses_y") })
    expect(foreign.runs.get(SLUG)!.harness).toEqual({ name: "unknown", version: null, capabilities: null })
    expect(foreign.runs.get(SLUG)!.bound).toMatchObject({ harness: "unknown", sessionID: "ses_x" })
    expect(foreign.events.some((e) => e.type === "harness" || e.type === "turn" || e.type === "bound")).toBe(false)
    expect(foreignResult.log.join(" ")).toContain("bound to another session")
    // The first Stop from the run's own session upgrades it once.
    const h = storeOf({ ...state })
    await tick({ root: project(), store: h.store, harness: tickAdapter({ [CLEO_HOOK_PROVIDER]: "claude-code" }), payload: stopFor("ses_x") })
    expect(h.runs.get(SLUG)!.harness).toEqual({ name: "claude", version: null, capabilities: null })
    expect(h.runs.get(SLUG)!.bound).toMatchObject({ harness: "claude", sessionID: "ses_x" })
    expect(h.events.find((e) => e.type === "harness")).toMatchObject({ name: "claude", version: null, capabilities: null, source: "tick", previous: "unknown" })
    // A later tick declaring another provider never re-upgrades it.
    const again = await tick({ root: project(), store: h.store, harness: tickAdapter({ [CLEO_HOOK_PROVIDER]: "codex" }), payload: stopFor("ses_x") })
    expect(h.runs.get(SLUG)!.harness).toEqual({ name: "claude", version: null, capabilities: null })
    expect(h.events.filter((e) => e.type === "harness")).toHaveLength(1)
    expect(again.log.join(" ")).toContain("keeping the producer")
    // An unbound unknown run binds to the payload's session now and is named by the same first hook.
    const unbound = storeOf({ ...state, bound: undefined })
    await tick({ root: project(), store: unbound.store, harness: tickAdapter({ [CLEO_HOOK_PROVIDER]: "codex" }), payload: stopFor("ses_x") })
    expect(unbound.runs.get(SLUG)!.harness).toEqual({ name: "codex", version: null, capabilities: null })
    expect(unbound.runs.get(SLUG)!.bound).toMatchObject({ harness: "codex", sessionID: "ses_x" })
  })

  test("a verify that supplies no verifier port still fails a verifier criterion closed instead of pretending to verify (T147)", async () => {
    // T210: through the tick's own wiring, Claude Code and Codex now run the verifier (test/unit/tick-verifier.test.ts).
    // This is the other kind of caller: a verify that hands verifyClaim no verifier port at all. The pipeline must then fail
    // the criterion closed with its bare, stated reason: never a pass invented from the host checks, never a skipped criterion.
    const root = project()
    writeFileSync(join(root, "proof.txt"), "status: ok\n")
    const parsed = parseContract(VERIFIER_GOAL, { slug: VERIFIER_SLUG })
    const state: RunState = {
      ...initialRun(parsed.contract!, { sessionID: "ses_x", runId: "r1", lock: parsed.lock, now: 1 }),
      turn: 1,
      status: "running",
      claim: { at: 1, turn: 1, summary: "wrote proof.txt", evidence: { C1: "proof.txt exists" } },
    }
    const { store, runs } = storeOf(state, parsed.contract!, VERIFIER_GOAL)
    const result = await tick({
      root,
      store,
      harness: tickAdapter({ [CLEO_HOOK_PROVIDER]: "claude-code" }),
      verify: (run, contract, text) => verifyClaim(contract, run, { root, contractText: text }),
      now: 2,
    })
    // A host verdict, not a completion: the session continues so the agent can fix it.
    expect(JSON.parse(result.stdout).decision).toBe("block")
    const live = runs.get(VERIFIER_SLUG)!
    expect(live.status).toBe("running")
    expect(live.criteria.C1?.status).toBe("pass")
    expect(live.criteria.C2?.status).toBe("fail")
    expect(live.criteria.C2?.detail).toContain("verifier unavailable")
    expect(live.verdict?.passed).toBe(false)
  })

  // ── T211: Kimi Code's Stop hook "can only re-trigger once to prevent infinite
  // loops" (Kimi Code CLI docs, Hooks (Beta), "Stop Hook Anti-Loop"), so one
  // re-trigger is not a loop and `continuation` is a capability Kimi lacks.

  test("Kimi declares the real limit: no continuation, one Stop re-trigger, and a Kimi run does not record continuation (T211)", async () => {
    const kimi = adapterFor("kimi")
    expect(kimi.capabilities.continuation).toBe(false)
    expect(KIMI_STOP_RETRIGGER_LIMIT).toBe(1)
    expect(kimi.identity()).toEqual(KIMI_IDENTITY)
    expect(capabilityList(kimi.capabilities)).not.toContain("continuation")
    // The identity a Kimi run records is the adapter's own: `continuation` is not in it.
    const { store, runs } = storeOf(liveRun())
    await tick({ root: project(), store, harness: kimi, payload: JSON.stringify({ hook_event_name: "Stop", session_id: "ses_x" }) })
    expect(runs.get(SLUG)!.harness).toEqual(KIMI_IDENTITY)
    expect(runs.get(SLUG)!.harness?.capabilities).not.toContain("continuation")
    // Hermes and unknown keep the shared profile and their name-only identity; Claude Code and Codex keep the identity and add the verifier (T210).
    for (const name of ["hermes", "unknown"] as const) {
      expect(adapterFor(name).capabilities).toBe(TICK_CAPABILITIES)
      expect(adapterFor(name).identity()).toEqual({ name, version: null, capabilities: null })
    }
    for (const name of ["claude", "codex"] as const) {
      // T210: the shared profile plus the verifier, and the name-only identity kept
      expect({ ...adapterFor(name).capabilities, verifier: false }).toEqual(TICK_CAPABILITIES)
      expect(adapterFor(name).capabilities.verifier).toBe(true)
      expect(adapterFor(name).identity()).toEqual({ name, version: null, capabilities: null })
    }
    // CLEO's dispatcher names Kimi (CLEO T15415, T251), and gets the Kimi profile.
    expect(tickAdapter({ [CLEO_HOOK_PROVIDER]: "kimi" }).name).toBe("kimi")
    expect(tickAdapter({ [CLEO_HOOK_PROVIDER]: "kimi" }).capabilities).toBe(adapterFor("kimi").capabilities)
  })

  test("under a harness without continuation the tick refuses the goal by name and never sends a Stop block (T211)", async () => {
    const { store, runs, events } = storeOf(liveRun())
    const result = await tick({ root: project(), store, harness: adapterFor("kimi"), payload: JSON.stringify({ hook_event_name: "Stop", session_id: "ses_x" }) })
    // Held, never blocked: a block is the one thing Kimi cannot honour turn after turn.
    expect(result.stdout).toBe(JSON.stringify({ final: false }))
    expect(result.stdout).not.toContain("block")
    expect(result.refusal).toEqual({ harness: "kimi", goal: SLUG, limit: 1, remedy: "Run the goal on a harness that can continue it, or launch the worker in an Orca terminal with OCGOAL_CONTINUATION_DRIVER=orca (or orca:<terminal handle>) so Orca re-prompts it." })
    const log = result.log.join("\n")
    expect(log).toContain(`goal ${SLUG}: decision continue; not continuing - kimi cannot keep an agent working turn after turn (its Stop hook re-triggers the agent only once).`)
    expect(log).toContain("Run the goal on a harness that can continue it, or launch the worker in an Orca terminal with OCGOAL_CONTINUATION_DRIVER=orca (or orca:<terminal handle>) so Orca re-prompts it.")
    // One ledger event carries the same facts; the run itself is left as it was.
    expect(events.filter((e) => e.type === "continuation-unsupported")).toEqual([
      { type: "continuation-unsupported", harness: "kimi", goal: SLUG, kind: "continue", limit: 1, remedy: "Run the goal on a harness that can continue it, or launch the worker in an Orca terminal with OCGOAL_CONTINUATION_DRIVER=orca (or orca:<terminal handle>) so Orca re-prompts it.", source: "tick" },
    ])
    expect(runs.get(SLUG)!.status).toBe("running")
    expect(runs.get(SLUG)!.harness).toEqual(KIMI_IDENTITY)
  })

  test("the same run under Claude still gets its continuation (T211)", async () => {
    const h = storeOf(liveRun())
    const result = await tick({ root: project(), store: h.store, harness: adapterFor("claude"), payload: JSON.stringify({ hook_event_name: "Stop", session_id: "ses_x" }) })
    expect(JSON.parse(result.stdout).decision).toBe("block")
    expect(result.refusal).toBeUndefined()
    expect(h.events.map((e) => e.type)).not.toContain("continuation-unsupported")
    expect(h.runs.get(SLUG)!.harness).toEqual({ name: "claude", version: null, capabilities: null })
  })

  test("the refusal keys on the declared capability, not on a harness name (T211)", async () => {
    // Any adapter that withdraws continuation gets the same honest answer, whatever its name.
    const claude = adapterFor("claude")
    const withdrawn: HarnessAdapter = { ...claude, capabilities: { ...claude.capabilities, continuation: false } }
    const h = storeOf(liveRun())
    const result = await tick({ root: project(), store: h.store, harness: withdrawn })
    expect(result.stdout).toBe(JSON.stringify({ final: false }))
    expect(result.refusal).toEqual({ harness: "claude", goal: SLUG, limit: null, remedy: "Run the goal on a harness that can continue it, or launch the worker in an Orca terminal with OCGOAL_CONTINUATION_DRIVER=orca (or orca:<terminal handle>) so Orca re-prompts it." })
    expect(result.log.join("\n")).toContain("claude cannot keep an agent working turn after turn (it declares no continuation).")
  })

  test("under Kimi a claim is still verified: a pass completes the goal, a fail is refused instead of handed back as a block (T211)", async () => {
    // The host checks verify against the run's real lock (the INTEGRITY check reads it).
    const lock = parseContract(GOAL, { slug: SLUG }).lock
    const claimed = (): RunState => ({ ...initialRun(contract, { sessionID: "ses_x", runId: "r1", lock, now: 1 }), turn: 3, status: "running", claim: { at: 1, turn: 3, summary: "wrote proof.txt", evidence: { C1: "proof.txt exists" } } })
    const passed = project()
    writeFileSync(join(passed, "proof.txt"), "status: ok\n")
    const ok = storeOf(claimed())
    const complete = await tick({ root: passed, store: ok.store, harness: adapterFor("kimi"), verify: (run, c, text) => verifyClaim(c, run, { root: passed, contractText: text }) })
    // No continuation was ever needed, so nothing is refused.
    expect(complete.stdout).toBe("")
    expect(complete.refusal).toBeUndefined()
    expect(ok.runs.get(SLUG)!.status).toBe("complete")
    expect(ok.events.map((e) => e.type)).not.toContain("continuation-unsupported")

    const missing = project()
    const failed = storeOf(claimed())
    const refused = await tick({ root: missing, store: failed.store, harness: adapterFor("kimi"), verify: (run, c, text) => verifyClaim(c, run, { root: missing, contractText: text }) })
    expect(refused.stdout).toBe(JSON.stringify({ final: false }))
    expect(refused.refusal).toEqual({ harness: "kimi", goal: SLUG, limit: 1, remedy: "Run the goal on a harness that can continue it, or launch the worker in an Orca terminal with OCGOAL_CONTINUATION_DRIVER=orca (or orca:<terminal handle>) so Orca re-prompts it." })
    expect(failed.events.find((e) => e.type === "continuation-unsupported")).toMatchObject({ harness: "kimi", goal: SLUG, kind: "verdict" })
    expect(failed.runs.get(SLUG)!.status).toBe("running")
  })
})

// ── fixtures: a real temp goal project, driven through the injected store

const SLUG = "demo"
const GOAL = `schema: goal/v1\nid: ${SLUG}\ntitle: demo goal\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: s\n    check: {kind: file, path: proof.txt}\nplan:\n  - {id: S1, title: first, proves: [C1]}\n`
const contract = parseContract(GOAL, { slug: SLUG }).contract!
// A goal whose second criterion needs the independent verifier, which a verify with no verifier port cannot run.
const VERIFIER_SLUG = "tick-verifier"
const VERIFIER_GOAL = `schema: goal/v1\nid: ${VERIFIER_SLUG}\ntitle: a goal that asks for the verifier\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: proof.txt SHALL exist\n    check: {kind: file, path: proof.txt}\n  - id: C2\n    statement: the work SHALL be independently confirmed\n    check: {kind: verifier, ask: "Does proof.txt prove the work?"}\n`
const dirs: string[] = []
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })))

function project(): string {
  const root = mkdtempSync(join(tmpdir(), "ocg-harness-matrix-"))
  dirs.push(root)
  mkdirSync(join(root, ".opencode", "goals", SLUG), { recursive: true })
  return root
}

function liveRun(): RunState {
  return { ...initialRun(contract, { sessionID: "ses_x", runId: "r1", lock: "a".repeat(64), now: 1 }), turn: 3, status: "running" }
}

function storeOf(state: RunState, runContract = contract, text = GOAL) {
  const runs = new Map([[state.slug, state]])
  const events: Array<Record<string, unknown> & { type: string }> = []
  const store: TickStore = {
    slugs: () => [...runs.keys()],
    readRun: (slug) => runs.get(slug),
    writeRun: (next) => void runs.set(next.slug, { ...next }),
    readContract: () => ({ contract: runContract, text }),
    ledger: (_slug, event) => void events.push(event),
    evidence: () => "evidence.json",
  }
  return { store, runs, events }
}
