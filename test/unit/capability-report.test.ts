import { describe, expect, test } from "bun:test"
import { parseContract } from "../../src/contract/parse"
import { adapterFor, type HarnessAdapter } from "../../src/engine/harness"
import { TOOLS_REMEDY, capabilityReport, missingCapabilities, reportingAdapter, unsupportedCapability } from "../../src/engine/capabilities"

// T210 AC2: an unsupported capability is reported to the owner with the harness's name, not failed silently. The report is
// one structured object, capabilityReport, whose `text` is the refusal unsupportedCapability has always returned; the ledger
// events on the tick (test/unit/tick-capability-report.test.ts) and in the engine (test/unit/harness-adapter.test.ts) carry it.
// This file imports the function itself, so on a tree without it, it fails to load: the function is the change.

const text = (criteria: string): string => `schema: goal/v1
id: t210
title: probe
intent:
  verbatim: v
outcome: o
non_goals: [x]
verification:
  mode: host
criteria:
${criteria}
`
const COMMAND = "  - id: C1\n    statement: a host check\n    check: {kind: command, run: \"exit 0\"}\n"
const HUMAN = "  - id: C2\n    statement: only the owner can prove this\n    check: {kind: human, ask: \"Did the owner review it?\"}\n"
const VERIFIER = "  - id: C3\n    statement: an independent judgement\n    check: {kind: verifier, ask: \"is it so?\"}\n"
const contract = (criteria: string) => parseContract(text(criteria), { slug: "t210" }).contract!

describe("the report of an unsupported capability is structured, and its text is the refusal (T210)", () => {
  test("the harness, its version when it reports one, the capability, what needs it, the way out, and the text", () => {
    const kimi = adapterFor("kimi")
    const need = missingCapabilities(kimi, contract(COMMAND))[0]!
    const report = capabilityReport(kimi, need)
    expect(report).toEqual({
      harness: "kimi",
      harnessVersion: null,
      capability: "continuation",
      neededBy: ["every goal"],
      remedy: "Run it on a harness that keeps an agent working turn after turn.",
      text: unsupportedCapability(kimi, need),
    })
    // the text is the same sentence, and the report holds its own copy of what needs the capability
    expect(report.text).toBe("Kimi Code cannot run this goal: every goal needs a way to keep the agent working after a turn ends, which this harness does not provide here. Run it on a harness that keeps an agent working turn after turn.")
    expect(report.neededBy).not.toBe(need.neededBy)
  })

  test("the verifier need, on a harness with no runner, is reported the way the tick writes it", () => {
    const unknown = adapterFor("unknown")
    expect(unknown.capabilities.verifier).toBe(false)
    const [need] = missingCapabilities(unknown, contract(COMMAND + VERIFIER))
    expect(need).toMatchObject({ capability: "verifier", neededBy: ["C3"] })
    expect(capabilityReport(unknown, need!)).toEqual({
      harness: "unknown",
      harnessVersion: null,
      capability: "verifier",
      neededBy: ["C3"],
      remedy: "Run it on a harness that provides the independent verifier, or make C3 a host check with verification mode host.",
      text: "An unnamed harness (CLEO's Stop dispatcher declared none) cannot run this goal: criterion C3 needs the independent verifier, which this harness does not provide here. Run it on a harness that provides the independent verifier, or make C3 a host check with verification mode host.",
    })
  })

  test("when the dispatcher declared nothing recognizable, the report is made under the run's recorded producer: the recorded name, the dispatcher's version and capabilities (review of #164)", () => {
    const unnamed = adapterFor("unknown")
    // a run recorded for Hermes, Antigravity or Kimi, ticked with no dispatcher value: none of the three has one
    for (const [name, label] of [
      ["hermes", "Hermes"],
      ["antigravity", "Antigravity"],
      ["kimi", "Kimi Code"],
    ] as const) {
      const reporting = reportingAdapter(unnamed, { name, version: "9.9.9", capabilities: ["whatever", "the", "record", "said"] })
      expect(reporting.identity()).toEqual({ name, version: null, capabilities: null })
      const [need] = missingCapabilities(unnamed, contract(COMMAND + VERIFIER))
      expect(capabilityReport(reporting, need!)).toMatchObject({ harness: name, harnessVersion: null, capability: "verifier" })
      expect(capabilityReport(reporting, need!).text).toContain(`${label} cannot run this goal: criterion C3 needs the independent verifier`)
    }
    // the capabilities judged stay the executing adapter's (the tick asks `adapter`, and makes the report under `reporting`):
    // `unknown` and Antigravity (T397: native continue decision) have a loop, so a host-only goal lacks nothing, whatever the record says
    expect(missingCapabilities(unnamed, contract(COMMAND))).toEqual([])
    expect(missingCapabilities(adapterFor("antigravity"), contract(COMMAND))).toEqual([])
    // a dispatcher that named a harness is the one named, whatever the run recorded
    const claude = adapterFor("claude")
    expect(reportingAdapter(claude, { name: "hermes", version: null, capabilities: null })).toBe(claude)
    // a record that names nothing more than the dispatcher did, or none at all, changes nothing
    expect(reportingAdapter(unnamed, { name: "unknown", version: null, capabilities: null })).toBe(unnamed)
    expect(reportingAdapter(unnamed, undefined)).toBe(unnamed)    // a run OpenCode produced is never ticked, so its name is not borrowed
    expect(reportingAdapter(unnamed, { name: "opencode", version: "1.0.0", capabilities: ["tools"] })).toBe(unnamed)
  })

  test("a harness that reports a version carries it into the report; a tick harness reports none", () => {
    expect(adapterFor("claude").identity().version).toBeNull()
    const versioned: HarnessAdapter = { ...adapterFor("claude"), identity: () => ({ name: "claude", version: "2.1.357", capabilities: null }) }
    expect(capabilityReport(versioned, missingCapabilities(versioned, contract(COMMAND + HUMAN))[0]!)).toMatchObject({ harness: "claude", harnessVersion: "2.1.357", capability: "humanApproval", neededBy: ["C2"] })
    expect(capabilityReport(adapterFor("opencode"), { capability: "tools", neededBy: ["x"], remedy: "y" }).harnessVersion).toBeNull() // the identity was asked for none
  })

  test("the engine's own need, tools, is reported the same way, with the way out in the design note's words", () => {
    const report = capabilityReport(adapterFor("claude"), { capability: "tools", neededBy: ["every goal tool"], remedy: TOOLS_REMEDY })
    expect(report).toEqual({
      harness: "claude",
      harnessVersion: null,
      capability: "tools",
      neededBy: ["every goal tool"],
      remedy: TOOLS_REMEDY,
      text: `Claude Code cannot run this goal: every goal tool needs a way for the agent to call it by name, which this harness does not provide here. ${TOOLS_REMEDY}`,
    })
    expect(TOOLS_REMEDY).toContain("stays OpenCode-only")
    expect(TOOLS_REMEDY).toContain("cleo-goal mcp")
  })

  test("the report's shape holds for every harness and every need, and each text names its harness", () => {
    const asking = contract(COMMAND + HUMAN + VERIFIER)
    const label = { opencode: "OpenCode", claude: "Claude Code", codex: "Codex", hermes: "Hermes", kimi: "Kimi Code", antigravity: "Antigravity", pi: "Pi", t3code: "T3 Code" } as const
    for (const name of ["opencode", "claude", "codex", "hermes", "kimi", "antigravity", "pi", "t3code", "unknown"] as const) {
      const adapter = adapterFor(name)
      for (const need of missingCapabilities(adapter, asking)) {
        const report = capabilityReport(adapter, need)
        expect(Object.keys(report).sort(), name).toEqual(["capability", "harness", "harnessVersion", "neededBy", "remedy", "text"])
        expect(report.harness, name).toBe(name)
        expect(report.capability, name).toBe(need.capability)
        expect(report.text, name).toBe(unsupportedCapability(adapter, need))
        // the harness is in the text: by its label, or, when nothing named it, as the truth that nothing did
        expect(report.text, name).toContain(name === "unknown" ? "An unnamed harness (CLEO's Stop dispatcher declared none)" : label[name])
      }
    }
  })
})
