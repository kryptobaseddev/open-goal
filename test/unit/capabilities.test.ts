import { describe, expect, test } from "bun:test"
import { parseContract } from "../../src/contract/parse"
import { adapterFor, type HarnessAdapter, type HarnessCapabilities } from "../../src/engine/harness"
import { HARNESS_LABEL, missingCapabilities, requiredCapabilities, unsupportedCapability } from "../../src/engine/capabilities"

// T213 — a contract says what it needs from the harness that runs it, and a
// start refuses what that harness cannot provide here, by name and with the way
// out, before any work is done. Until this the refusal came after the work.

const text = (criteria: string, mode = "host"): string => `schema: goal/v1
id: t213
title: probe
intent:
  verbatim: v
outcome: o
non_goals: [x]
verification:
  mode: ${mode}
criteria:
${criteria}
`
const COMMAND = "  - id: C1\n    statement: a host check\n    check: {kind: command, run: \"exit 0\"}\n"
const HUMAN = "  - id: C2\n    statement: only the owner can prove this\n    check: {kind: human, ask: \"Did the owner review it?\"}\n"
const VERIFIER = "  - id: C3\n    statement: an independent judgement\n    check: {kind: verifier, ask: \"is it so?\"}\n"
const contract = (criteria: string, mode?: string) => parseContract(text(criteria, mode), { slug: "t213" }).contract!

describe("what a contract needs from its harness (T213)", () => {
  test("a host-only goal needs only a way to keep working", () => {
    expect(requiredCapabilities(contract(COMMAND))).toEqual([{ capability: "continuation", neededBy: ["every goal"], remedy: "Run it on a harness that keeps an agent working turn after turn." }])
  })

  test("a human criterion needs an approval the worker cannot forge", () => {
    expect(requiredCapabilities(contract(COMMAND + HUMAN))).toContainEqual({ capability: "humanApproval", neededBy: ["C2"], remedy: "Run it where the owner's approval cannot be forged, or make C2 a host check." })
  })

  test("a verifier criterion, in any mode, needs the independent verifier", () => {
    expect(requiredCapabilities(contract(COMMAND + VERIFIER))[0]).toMatchObject({ capability: "verifier", neededBy: ["C3"] })
    for (const mode of ["host", "host+verifier", "strict"]) expect(requiredCapabilities(contract(COMMAND + VERIFIER, mode))[0], mode).toMatchObject({ capability: "verifier", neededBy: mode === "strict" ? ["C3", "verification mode strict"] : ["C3"] })
  })

  test("strict mode needs it for what the host passed; host+verifier alone does not, and neither does the default", () => {
    expect(requiredCapabilities(contract(COMMAND, "strict"))[0]).toMatchObject({ capability: "verifier", neededBy: ["verification mode strict"] })
    // T213: a regression guard. `host+verifier` is the default for a contract with no verification block, and in that mode the verifier is asked about nothing unless there is a verifier criterion. To claim it was needed refused every ordinary host-only goal on a harness without a verifier.
    const withDefault = parseContract(text(COMMAND, "host+verifier").replace("verification:\n  mode: host+verifier\n", ""), { slug: "t213" }).contract!
    expect(withDefault.verification.mode).toBe("host+verifier") // what a contract with no verification block gets
    for (const asking of [contract(COMMAND, "host+verifier"), withDefault]) expect(requiredCapabilities(asking).map((need) => need.capability)).toEqual(["continuation"])
  })
})

describe("the refusal is keyed on a declared capability, never on a harness name (T213)", () => {
  test("OpenCode meets every need; a tick harness without a runner meets none of the three for a goal that asks for all, and Claude Code and Codex miss only the owner's approval", () => {
    const asking = contract(COMMAND + HUMAN + VERIFIER, "strict")
    expect(missingCapabilities(adapterFor("opencode"), asking)).toEqual([])
    // T210: the verifier runs on Claude Code and Codex as a detached read-only round, so the two miss only the approval
    for (const name of ["claude", "codex"] as const) expect(missingCapabilities(adapterFor(name), asking).map((need) => need.capability), name).toEqual(["humanApproval"])
    // Hermes, and a harness the dispatcher did not name, have no runner: all three
    for (const name of ["hermes", "unknown"] as const) expect(missingCapabilities(adapterFor(name), asking).map((need) => need.capability), name).toEqual(["verifier", "humanApproval"])
    // Kimi cannot keep working either (T211)
    expect(missingCapabilities(adapterFor("kimi"), asking).map((need) => need.capability)).toEqual(["verifier", "humanApproval", "continuation"])
    // and a host-only goal is runnable where there is a loop
    expect(missingCapabilities(adapterFor("claude"), contract(COMMAND))).toEqual([])
    // a verifier criterion alone is runnable on Claude Code and Codex now, and still refused by name where there is no runner
    for (const name of ["claude", "codex"] as const) expect(missingCapabilities(adapterFor(name), contract(COMMAND + VERIFIER)), name).toEqual([])
    for (const name of ["hermes", "unknown"] as const) expect(missingCapabilities(adapterFor(name), contract(COMMAND + VERIFIER)).map((need) => need.capability), name).toEqual(["verifier"])
  })

  test("a harness named like a tick harness but declaring the surface is not refused", () => {
    // T246 turns a capability on for a tick harness; nothing else may change.
    const gains: HarnessAdapter = { ...adapterFor("claude"), capabilities: { ...adapterFor("claude").capabilities, humanApproval: true } as HarnessCapabilities }
    const before = missingCapabilities(adapterFor("claude"), contract(COMMAND + HUMAN)).map((need) => need.capability)
    expect(before).toEqual(["humanApproval"])
    expect(missingCapabilities(gains, contract(COMMAND + HUMAN))).toEqual([])
  })
})

describe("the refusal names the harness, what asks for it, and the way out (T213)", () => {
  test("one criterion", () => {
    // T210: Claude Code runs the verifier now, so the refusal is shown for a harness whose declaration withdraws it. The
    // text keys on the capability, never on the name.
    const withdrawn: HarnessAdapter = { ...adapterFor("claude"), capabilities: { ...adapterFor("claude").capabilities, verifier: false } }
    const need = missingCapabilities(withdrawn, contract(COMMAND + VERIFIER))[0]
    expect(unsupportedCapability(withdrawn, need)).toBe(
      "Claude Code cannot run this goal: criterion C3 needs the independent verifier, which this harness does not provide here. Run it on a harness that provides the independent verifier, or make C3 a host check with verification mode host.",
    )
  })

  test("several criteria, and the mode", () => {
    const asking = contract(COMMAND + HUMAN + VERIFIER, "strict")
    // Codex runs the verifier (T210), so for this goal it misses only the approval
    const [human] = missingCapabilities(adapterFor("codex"), asking)
    expect(unsupportedCapability(adapterFor("codex"), human!)).toBe(
      "Codex cannot run this goal: criterion C2 needs an approval from the owner that the worker cannot forge, which this harness does not provide here. Run it where the owner's approval cannot be forged, or make C2 a host check.",
    )
    // Hermes has no runner: the verifier criterion and the strict mode ask for it together
    const [verifier] = missingCapabilities(adapterFor("hermes"), asking)
    expect(unsupportedCapability(adapterFor("hermes"), verifier!)).toContain("Hermes cannot run this goal: criterion C3; verification mode strict need the independent verifier, which this harness does not provide here.")
  })

  test("two human criteria, named together", () => {
    const TWO = `${HUMAN}  - id: C4\n    statement: and this\n    check: {kind: human, ask: "And this?"}\n`
    const need = missingCapabilities(adapterFor("codex"), contract(COMMAND + TWO))[0]
    expect(need).toMatchObject({ capability: "humanApproval", neededBy: ["C2", "C4"] })
    expect(unsupportedCapability(adapterFor("codex"), need)).toBe(
      "Codex cannot run this goal: criteria C2, C4 need an approval from the owner that the worker cannot forge, which this harness does not provide here. Run it where the owner's approval cannot be forged, or make C2, C4 a host check.",
    )
  })

  test("a harness with no loop, and one that is not recognised", () => {
    const need = missingCapabilities(adapterFor("kimi"), contract(COMMAND))[0]
    expect(unsupportedCapability(adapterFor("kimi"), need)).toBe(
      "Kimi Code cannot run this goal: every goal needs a way to keep the agent working after a turn ends, which this harness does not provide here. Run it on a harness that keeps an agent working turn after turn.",
    )
    // Review of #164: Antigravity, by name, has no loop either
    expect(unsupportedCapability(adapterFor("antigravity"), missingCapabilities(adapterFor("antigravity"), contract(COMMAND))[0]!)).toBe(
      "Antigravity cannot run this goal: every goal needs a way to keep the agent working after a turn ends, which this harness does not provide here. Run it on a harness that keeps an agent working turn after turn.",
    )
    // and when nothing at all names the harness, the label says so rather than "this harness"
    const unknown = missingCapabilities(adapterFor("unknown"), contract(COMMAND + HUMAN)).find((n) => n.capability === "humanApproval")
    expect(unsupportedCapability(adapterFor("unknown"), unknown!)).toContain("An unnamed harness (CLEO's Stop dispatcher declared none) cannot run this goal: criterion C2 needs")
    expect(HARNESS_LABEL.unknown).not.toMatch(/\b[Tt]his harness\b/)
    expect(Object.keys(HARNESS_LABEL).sort()).toEqual(["antigravity", "claude", "codex", "hermes", "kimi", "opencode", "unknown"])
    expect(Object.keys(HARNESS_LABEL).every((name) => HARNESS_LABEL[name as keyof typeof HARNESS_LABEL].length > 0)).toBe(true)
  })
})
