import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { tick, type TickStore } from "../../src/engine/tick"
import { initialRun, type RunState } from "../../src/engine/state"
import { parseContract } from "../../src/contract/parse"
import { verifyClaim } from "../../src/verify/pipeline"
import {
  CLEO_HOOK_PROVIDER,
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
// except Kimi's continuation, which its Stop hook cannot deliver (T211).

const MATRIX: Record<HarnessName, HarnessCapabilities> = {
  opencode: { start: true, continuation: true, events: true, tools: true, forms: true, verifier: true, tui: true, steering: true, transcript: false, version: true, humanApproval: true },
  claude: { start: false, continuation: true, events: false, tools: false, forms: false, verifier: false, tui: false, steering: false, transcript: true, version: false, humanApproval: false },
  codex: { start: false, continuation: true, events: false, tools: false, forms: false, verifier: false, tui: false, steering: false, transcript: true, version: false, humanApproval: false },
  hermes: { start: false, continuation: true, events: false, tools: false, forms: false, verifier: false, tui: false, steering: false, transcript: true, version: false, humanApproval: false },
  kimi: { start: false, continuation: false, events: false, tools: false, forms: false, verifier: false, tui: false, steering: false, transcript: true, version: false, humanApproval: false },
  unknown: { start: false, continuation: true, events: false, tools: false, forms: false, verifier: false, tui: false, steering: false, transcript: true, version: false, humanApproval: false },
}

/** What a Kimi run records: the adapter's own declaration, with `continuation` absent. */
const KIMI_IDENTITY = { name: "kimi", version: null, capabilities: ["transcript"], continuationLimit: 1 } satisfies HarnessIdentity

describe("the harness capability matrix (C5)", () => {
  test("every named harness matches the documented table exactly", () => {
    for (const name of HARNESS_NAMES) expect({ name, capabilities: adapterFor(name).capabilities }).toEqual({ name, capabilities: MATRIX[name] })
  })

  test("only OpenCode gets tools, forms, the verifier child, steering and the TUI", () => {
    for (const name of HARNESS_NAMES) {
      const caps = adapterFor(name).capabilities
      expect(caps.forms).toBe(name === "opencode")
      expect(caps.verifier).toBe(name === "opencode")
      expect(caps.tui).toBe(name === "opencode")
      expect(caps.tools).toBe(name === "opencode")
      expect(caps.steering).toBe(name === "opencode")
    }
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

  test("the tick records the declared harness and marks forms/verifier absent", async () => {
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
        const run = await tick({ root: project(), store })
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
    // The capability set the tick declares alongside that identity.
    expect(TICK_CAPABILITIES.forms).toBe(false)
    expect(TICK_CAPABILITIES.verifier).toBe(false)
  })

  test("the tick fails a verifier criterion closed instead of pretending to verify (T147)", async () => {
    // The matrix says the tick has no verifier child. A goal that asks for one
    // must therefore fail closed with a stated reason — never a pass invented
    // from the host checks, and never a silently skipped criterion.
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
    await tick({ root: project(), store, harness: kimi })
    expect(runs.get(SLUG)!.harness).toEqual(KIMI_IDENTITY)
    expect(runs.get(SLUG)!.harness?.capabilities).not.toContain("continuation")
    // The four other tick harnesses keep their profile and their name-only identity.
    for (const name of ["claude", "codex", "hermes", "unknown"] as const) {
      expect(adapterFor(name).capabilities).toBe(TICK_CAPABILITIES)
      expect(adapterFor(name).identity()).toEqual({ name, version: null, capabilities: null })
    }
    // CLEO's dispatcher names Kimi (CLEO T15415, T251), and gets the Kimi profile.
    expect(tickAdapter({ [CLEO_HOOK_PROVIDER]: "kimi" }).name).toBe("kimi")
    expect(tickAdapter({ [CLEO_HOOK_PROVIDER]: "kimi" }).capabilities).toBe(adapterFor("kimi").capabilities)
  })

  test("under a harness without continuation the tick refuses the goal by name and never sends a Stop block (T211)", async () => {
    const { store, runs, events } = storeOf(liveRun())
    const result = await tick({ root: project(), store, harness: adapterFor("kimi") })
    // Held, never blocked: a block is the one thing Kimi cannot honour turn after turn.
    expect(result.stdout).toBe(JSON.stringify({ final: false }))
    expect(result.stdout).not.toContain("block")
    expect(result.refusal).toEqual({ harness: "kimi", goal: SLUG, limit: 1, remedy: "Run the goal on a harness that can continue it, or drive it with CLEO-issued prompts." })
    const log = result.log.join("\n")
    expect(log).toContain(`goal ${SLUG}: decision continue; not continuing - kimi cannot keep an agent working turn after turn (its Stop hook re-triggers the agent only once).`)
    expect(log).toContain("Run the goal on a harness that can continue it, or drive it with CLEO-issued prompts.")
    // One ledger event carries the same facts; the run itself is left as it was.
    expect(events.filter((e) => e.type === "continuation-unsupported")).toEqual([
      { type: "continuation-unsupported", harness: "kimi", goal: SLUG, kind: "continue", limit: 1, remedy: "Run the goal on a harness that can continue it, or drive it with CLEO-issued prompts.", source: "tick" },
    ])
    expect(runs.get(SLUG)!.status).toBe("running")
    expect(runs.get(SLUG)!.harness).toEqual(KIMI_IDENTITY)
  })

  test("the same run under Claude still gets its continuation (T211)", async () => {
    const h = storeOf(liveRun())
    const result = await tick({ root: project(), store: h.store, harness: adapterFor("claude") })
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
    expect(result.refusal).toEqual({ harness: "claude", goal: SLUG, limit: null, remedy: "Run the goal on a harness that can continue it, or drive it with CLEO-issued prompts." })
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
    expect(refused.refusal).toEqual({ harness: "kimi", goal: SLUG, limit: 1, remedy: "Run the goal on a harness that can continue it, or drive it with CLEO-issued prompts." })
    expect(failed.events.find((e) => e.type === "continuation-unsupported")).toMatchObject({ harness: "kimi", goal: SLUG, kind: "verdict" })
    expect(failed.runs.get(SLUG)!.status).toBe("running")
  })
})

// ── fixtures: a real temp goal project, driven through the injected store

const SLUG = "demo"
const GOAL = `schema: goal/v1\nid: ${SLUG}\ntitle: demo goal\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: s\n    check: {kind: file, path: proof.txt}\nplan:\n  - {id: S1, title: first, proves: [C1]}\n`
const contract = parseContract(GOAL, { slug: SLUG }).contract!
// A goal whose second criterion needs the independent verifier child the tick
// does not have.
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
