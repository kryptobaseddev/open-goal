// T213 — a contract says what it needs from the harness that runs it, and a
// start refuses, by name and with the way out, what that harness cannot provide
// here. Until this the refusal came after the work: a goal that needed the
// independent verifier ran on a harness without one and stopped at its first
// claim. The rule is keyed on declared adapter capabilities and never on a
// harness name, so a harness that gains a surface (T246: an owner's approval on
// a tick harness) turns its refusal off without touching the start.
import { isHostCheck, type Contract } from "../contract/types"
import type { HarnessAdapter, HarnessName } from "./harness"

/** What a contract can need from its harness. */
export type NeededCapability = "continuation" | "verifier" | "humanApproval"

/** One need: the capability, what in the contract asks for it, and the way out. */
export type CapabilityNeed = { capability: NeededCapability; neededBy: string[]; remedy: string }

/** How a harness is named to the owner. */
export const HARNESS_LABEL: Record<HarnessName, string> = {
  opencode: "OpenCode",
  claude: "Claude Code",
  codex: "Codex",
  kimi: "Kimi Code",
  hermes: "Hermes",
  unknown: "This harness",
}

const DESCRIBE: Record<NeededCapability, string> = {
  continuation: "a way to keep the agent working after a turn ends",
  verifier: "the independent verifier",
  humanApproval: "an approval from the owner that the worker cannot forge",
}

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
export function missingCapabilities(adapter: Pick<HarnessAdapter, "capabilities">, contract: ContractNeeds): CapabilityNeed[] {
  return requiredCapabilities(contract).filter((need) => !adapter.capabilities[need.capability])
}

/** What asks for a need, as the owner reads it: criteria by their id, anything else as written; and whether it is more than one thing. */
function asksFor(neededBy: string[]): { text: string; several: boolean } {
  const isId = (id: string) => /^C\d+$/.test(id)
  const ids = neededBy.filter(isId)
  if (ids.length === neededBy.length) return ids.length === 1 ? { text: `criterion ${ids[0]}`, several: false } : { text: `criteria ${ids.join(", ")}`, several: true }
  return { text: neededBy.map((id) => (isId(id) ? `criterion ${id}` : id)).join("; "), several: neededBy.length > 1 }
}

/** The refusal for one need: the harness by name, what asks for it, and the way out. */
export function unsupportedCapability(adapter: Pick<HarnessAdapter, "identity">, need: CapabilityNeed): string {
  const identity = adapter.identity()
  const asks = asksFor(need.neededBy)
  return `${HARNESS_LABEL[identity.name]} cannot run this goal: ${asks.text} ${asks.several ? "need" : "needs"} ${DESCRIBE[need.capability]}, which this harness does not provide here. ${need.remedy}`
}
