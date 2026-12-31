// T407: durable, autonomous unblocking. A blocked goal is never stopped for the owner: the loop schedules an unblock
// turn (with exponential backoff), the host asks the project lead / peer agents for help over AgentMBX when an identity
// is configured, and the agent keeps working around the blocker. Pure: no host, no filesystem, no network.
import type { Contract } from "../contract/types"
import type { RunState } from "./state"

/** The longest wait between unblock turns: one hour. */
export const UNBLOCK_MAX_DELAY_MS = 60 * 60_000

/** Exponential backoff from the loop's cooldown: attempt 0 → cooldown, then 2x, 4x, … capped at one hour. */
export function unblockDelay(cooldownMs: number, attempts: number): number {
  return Math.min(Math.max(0, cooldownMs) * 2 ** Math.min(Math.max(0, attempts), 16), UNBLOCK_MAX_DELAY_MS)
}

/** T441: unblock turns in a row a Stop harness gets before a turn that changed nothing makes the goal rest. */
export const UNBLOCK_TRIES = 3

/** T441: how long the goal rests after `tries` unblock turns: 5 minutes, doubled each time, at most one hour. */
export const restDelay = (tries: number): number => unblockDelay(5 * 60_000, tries - UNBLOCK_TRIES)

/** T441: whether the run rests because of its blocker, and not for a wait the worker asked for. */
export const restsOnBlocker = (run: Pick<RunState, "blocker" | "wait">): boolean => !!run.blocker?.rest && (run.wait as { waitId?: string } | undefined)?.waitId === run.blocker.rest

/** T453: whether the run rests because nothing of it may start before a step of another goal is done. */
export const restsOnOrder = (run: Pick<RunState, "orderRest" | "wait">): boolean => !!run.orderRest && (run.wait as { waitId?: string } | undefined)?.waitId === run.orderRest.waitId

/** Whether a blocker has crossed the repeat threshold and the run should schedule an unblock turn. */
export function blockerEscalated(state: Pick<RunState, "blocker">, blockerRepeats: number): boolean {
  return !!state.blocker && state.blocker.count >= blockerRepeats
}

/** The AgentMBX target the unblock path may ask: the lead (default) or an explicit peer, never the owner, a role owner,
 *  or a broadcast. A blocked goal never messages the owner or decides an owner-reserved item. Pure. */
export function unblockPeerTarget(raw: string | undefined): { ok: true; to: string } | { ok: false; reason: string } {
  const to = (raw ?? "").trim() || "lead"
  // T407 review must-fix: AgentMBX send accepts comma/whitespace lists, so check EVERY token, not the whole string.
  const tokens = to.split(/[,\s]+/).filter(Boolean)
  const forbidden = (token: string): boolean => {
    const t = token.trim().toLowerCase()
    if (!t) return true
    if (t === "*" || t === "all") return true
    if (/^role:owner(?:@|$)/.test(t) || t.startsWith("role:*")) return true
    if (/^owner(?:@|$)/.test(t)) return true
    return false
  }
  if (!tokens.length || tokens.some(forbidden)) {
    return { ok: false, reason: "the unblock path never messages the owner or a broadcast; owner verbs stay on the owner surfaces" }
  }
  return { ok: true, to }
}

/** The bounded AgentMBX brief asking another agent (the lead or a peer) to help unblock the goal. No secrets, no task invention. */
export function unblockRequestText(input: { state: RunState; contract: Contract; blocker: NonNullable<RunState["blocker"]> }): string {
  const { state, contract, blocker } = input
  const needs = blocker.needs ? ` Needs: ${blocker.needs}.` : ""
  return [
    `BLOCKED goal "${state.slug}": ${contract.title}`,
    `Outcome: ${contract.outcome}`,
    `Blocker "${blocker.key}" (reported ${blocker.count} times): ${blocker.reason}.${needs}`,
    `Run ${state.runId}, turn ${state.turn}. The goal stays live: I keep working on independent parts and trying workarounds.`,
    "Please help: reply with a concrete way around it (path, credential holder, tool, or decision), or take a bounded task that removes it. Do not ask me for owner consent you do not hold.",
  ].join("\n").slice(0, 1_200)
}
