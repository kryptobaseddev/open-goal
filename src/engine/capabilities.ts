// A start refuses, by name and with the way out, what the harness cannot provide; keyed on adapter capabilities, never a harness name.
// T210: the same facts are a structured report (capabilityReport) for the ledger and the log, on the tick and in the engine.
import { isHostCheck, type Contract } from "../contract/types"
import type { HarnessAdapter, HarnessIdentity, HarnessName } from "./harness"

/** What a contract can need from its harness. */
export type NeededCapability = "continuation" | "verifier" | "humanApproval"

/** One need: the capability, what in the contract asks for it, and the way out. */
export type CapabilityNeed = { capability: NeededCapability; neededBy: string[]; remedy: string }

/** A capability a report can name: the three a contract can ask for, and `tools`, which the in-process engine reports for itself. */
export type ReportedCapability = NeededCapability | "tools"

/** How a harness is named to the owner. `unknown` says what is true: that CLEO's Stop dispatcher declared none (a run that records its own producer is reported under that name; see reportingAdapter). */
export const HARNESS_LABEL: Record<HarnessName, string> = {
  opencode: "OpenCode",
  claude: "Claude Code",
  codex: "Codex",
  kimi: "Kimi Code",
  hermes: "Hermes",
  antigravity: "Antigravity",
  pi: "Pi",
  t3code: "T3 Code",
  unknown: "An unnamed harness (CLEO's Stop dispatcher declared none)",
}

const DESCRIBE: Record<ReportedCapability, string> = {
  continuation: "a way to keep the agent working after a turn ends",
  verifier: "the independent verifier",
  humanApproval: "an approval from the owner that the worker cannot forge",
  tools: "a way for the agent to call it by name",
}

/** The way out of a harness whose agent cannot call the goal tools, in the design note's words: harness-native tool registration stays OpenCode-only, and the catalogue over `cleo-goal mcp` is designed, not shipped (docs/research/multi-harness-surface.md, section 3.2). */
export const TOOLS_REMEDY = "Run the goal on OpenCode, where the agent calls the goal tools by name; on every other harness, tool registration stays OpenCode-only until the tool catalogue ships over cleo-goal mcp."

type ContractNeeds = Pick<Contract, "criteria" | "invariants" | "verification">

/** What `contract` needs from the harness that runs it, in the order a start checks it. */
export function requiredCapabilities(contract: ContractNeeds): CapabilityNeed[] {
  const all = [...contract.criteria, ...contract.invariants]
  const asking = (kind: "verifier" | "human") => all.filter((c) => c.check.kind === kind).map((c) => c.id)
  const needs: CapabilityNeed[] = []
  // The verifier is asked about exactly what the pipeline asks it about
  // (src/verify/pipeline.ts): the verifier criteria, in every mode, and what
  // the host passed in strict mode. A mode of `host+verifier` alone, which is
  // also the default for a contract with no `verification` block, asks it
  // about nothing when there is no verifier criterion; to claim otherwise
  // would refuse every ordinary host-only goal on a harness without one.
  const verifier = asking("verifier")
  const strict = contract.verification.mode === "strict" && all.some((c) => isHostCheck(c.check))
  if (verifier.length || strict)
    needs.push({
      capability: "verifier",
      neededBy: [...verifier, ...(strict ? ["verification mode strict"] : [])],
      remedy: verifier.length
        ? `Run it on a harness that provides the independent verifier, or make ${verifier.join(", ")} a host check with verification mode host.`
        : `Run it on a harness that provides the independent verifier, or use verification mode host.`,
    })
  const human = asking("human")
  if (human.length)
    needs.push({
      capability: "humanApproval",
      neededBy: human,
      remedy: `Run it where the owner's approval cannot be forged, or make ${human.join(", ")} a host check.`,
    })
  // Every goal is a loop.
  needs.push({ capability: "continuation", neededBy: ["every goal"], remedy: "Run it on a harness that keeps an agent working turn after turn." })
  return needs
}

/** The needs `adapter` cannot meet here. Empty when it can run the contract. */
export function missingCapabilities(adapter: Pick<HarnessAdapter, "capabilities" | "continuationError">, contract: ContractNeeds): CapabilityNeed[] {
  // T401: a declared driver that cannot be used says why, first, so the owner fixes the declaration rather than the harness.
  return requiredCapabilities(contract)
    .filter((need) => !adapter.capabilities[need.capability])
    .map((need) => (need.capability === "continuation" && adapter.continuationError ? { ...need, remedy: `${adapter.continuationError}. ${need.remedy}` } : need))
}

/** What asks for a need, as the owner reads it: criteria by their id, anything else as written; and whether it is more than one thing. */
function asksFor(neededBy: string[]): { text: string; several: boolean } {
  const isId = (id: string) => /^C\d+$/.test(id)
  const ids = neededBy.filter(isId)
  if (ids.length === neededBy.length) return ids.length === 1 ? { text: `criterion ${ids[0]}`, several: false } : { text: `criteria ${ids.join(", ")}`, several: true }
  return { text: neededBy.map((id) => (isId(id) ? `criterion ${id}` : id)).join("; "), several: neededBy.length > 1 }
}

/** T210: one unsupported capability as the ledger and the log carry it. `text` is the refusal, in one sentence: the harness by name, what asks for the capability, and the way out. */
export type CapabilityReport = {
  harness: HarnessName
  harnessVersion: string | null
  capability: ReportedCapability
  neededBy: string[]
  remedy: string
  text: string
}

/**
 * T210 (review of #164): the identity a report is made under. The dispatcher's, except when it declared nothing recognizable
 * (`unknown`) and the run records its own producer, as a goal started for Hermes or Antigravity does, since no dispatcher
 * value names either: then that recorded name, with the dispatcher's version and capabilities. The capabilities judged are
 * still the executing adapter's; only who is named changes. That matters, because the run record is a file a worker on an
 * unguarded harness can write: the recorded name may name a report and decides nothing. A run OpenCode produced is never
 * ticked, so its name is not borrowed, and a run recorded as `unknown` names nothing more than the dispatcher did.
 */
export function reportingAdapter(adapter: Pick<HarnessAdapter, "identity">, recorded: HarnessIdentity | undefined): Pick<HarnessAdapter, "identity"> {
  const identity = adapter.identity()
  const name = recorded?.name
  return identity.name === "unknown" && name && name !== "unknown" && name !== "opencode" ? { ...adapter, identity: () => ({ ...identity, name }) } : adapter
}

/** The structured report of one need `adapter` cannot meet here; never keyed on a harness name. */
export function capabilityReport(adapter: Pick<HarnessAdapter, "identity">, need: { capability: ReportedCapability; neededBy: string[]; remedy: string }): CapabilityReport {
  const identity = adapter.identity()
  const asks = asksFor(need.neededBy)
  const text = `${HARNESS_LABEL[identity.name]} cannot run this goal: ${asks.text} ${asks.several ? "need" : "needs"} ${DESCRIBE[need.capability]}, which this harness does not provide here. ${need.remedy}`
  return { harness: identity.name, harnessVersion: identity.version, capability: need.capability, neededBy: [...need.neededBy], remedy: need.remedy, text }
}

/** The refusal for one need: the harness by name, what asks for it, and the way out. */
export function unsupportedCapability(adapter: Pick<HarnessAdapter, "identity">, need: CapabilityNeed): string {
  return capabilityReport(adapter, need).text
}
