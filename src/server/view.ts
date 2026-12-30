// The server→TUI view (`GoalView`) and the `/goal status`, `/goal list` and Timeline text, built from run state. Pure: no host effect, no Bun.
import type { Contract } from "../contract/types"
import type { GoalSummary, GoalTarget, GoalView } from "../rpc"
import { budgetUse, decidedNote, sinceActive, type RunState } from "../engine/state"
import { isExternalWait, waitUntil } from "../engine/goal-wait"
import type { Store } from "../engine/store"
import { cleoRollupSummary, type CleoRollup } from "../engine/cleo-rollup"
import { aggregate, workstreamRows } from "../engine/workstreams"

/** The run's live target in the shape goal_manage accepts. */
export function targetOf(state: RunState): GoalTarget {
  return { key: `live:${state.slug}:${state.runId}`, lock: state.lock, runId: state.runId, sessionID: state.sessionID }
}

/** Recent ledger events for the dashboard's Timeline section, oldest first. */
export function timelineOf(store: Store, state: RunState) {
  return store
    .recent(state.slug, 30)
    .slice(-18)
    .map((e) => ({ t: e.t, kind: e.type, text: timelineText(e) }))
}

export function buildGoalView({ state, contract, timeline, awaitingUser, store }: { state: RunState; contract: Contract; timeline: GoalView["timeline"]; awaitingUser: boolean; store: Store }): GoalView {
  const now = Date.now()
  const use = budgetUse(state, contract, now)
  const workstreams = workstreamRows(contract, state.workstreams)
  const all = [...contract.criteria.map((c) => ({ c, invariant: false })), ...contract.invariants.map((c) => ({ c, invariant: true }))]
  return {
    slug: state.slug,
    title: contract.title,
    outcome: contract.outcome,
    status: state.status,
    ...(state.reason ? { reason: state.reason } : {}),
    runId: state.runId,
    sessionID: state.sessionID,
    lock: state.lock,
    ...(state.harness ? { harness: state.harness } : {}),
    ...(state.parentSessionID ? { parentSessionID: state.parentSessionID } : {}),
    target: targetOf(state),
    turn: state.turn,
    timeline,
    activeMs: state.activeMs,
    // T440: what the panel counts from, with the time the computer was off left out.
    activeSince: state.activeSince === null ? null : now - sinceActive(state, now),
    usage: { tokens: state.usage.tokens, cost: state.usage.cost },
    budget: use.parts,
    budgetRatio: use.ratio,
    criteria: all.map(({ c, invariant }) => {
      const s = state.criteria[c.id] ?? { status: "unknown" as const, rejections: 0 }
      return { id: c.id, statement: c.statement, essential: c.essential, invariant, kind: c.check.kind, status: s.status, ...(s.by ? { by: s.by } : {}), ...(s.detail ? { detail: s.detail.slice(0, 400) } : {}), ...(s.at ? { at: s.at } : {}) }
    }),
    steps: contract.plan.map((s) => ({ id: s.id, title: s.title, status: state.steps[s.id] ?? "pending" })),
    ...(workstreams.length ? { workstreams, workstreamsProven: aggregate(Object.values(state.workstreams ?? {})) } : {}),
    ...(state.progress ? { progress: state.progress } : {}),
    ...(state.verdict ? { verdict: { passed: state.verdict.passed, lines: state.verdict.lines.slice(0, 6), at: state.verdict.at, turn: state.verdict.turn } } : {}),
    ...(state.blocker ? { blocker: { key: state.blocker.key, count: state.blocker.count, reason: state.blocker.reason, ...(state.blocker.needs ? { needs: state.blocker.needs } : {}) } } : {}),
    ...(state.wait ? { wait: { until: waitUntil(state.wait) ?? (state.wait as { nextCheckAt: number }).nextCheckAt, reason: state.wait.reason, ...(isExternalWait(state.wait) ? { kind: state.wait.kind } : {}) } } : {}),
    ...(state.activity ? { activity: state.activity } : {}),
    awaitingUser,
    // Derived from the persisted status, so the sidebar shows it until the owner resolves the decision, never a transient toast.
    ...(state.status === "needs_review"
      ? { actionRequired: `sign-off needed: ${state.reason?.replace("owner sign-off needed: ", "") ?? "criteria await your decision"} (/goal approve <C#>)` }
      : state.status === "blocked"
        ? { actionRequired: `blocked on ${state.blocker?.key ?? "owner decision"}: ${state.blocker?.reason ?? state.reason ?? ""}${state.blocker?.needs ? ` — needs ${state.blocker.needs}` : ""}` }
        : state.status === "budget_limited"
          ? { actionRequired: `budget used: raise the budget and amend, or abort (${state.reason ?? ""})` }
          : state.status === "backstop_limited"
            ? { actionRequired: `turn backstop: no contract budget set — set budget.turns and amend, or abort (${state.reason ?? ""})` }
            : {}),
    amendments: state.amendments.filter((a) => a.status === "proposed").length,
    flags: state.flags.length,
    updatedAt: state.updatedAt,
    // The resolved store travels with the view, so every TUI surface names the real folder instead of a layout guess.
    store: { goalsRel: store.roots.goalsRel, archiveRel: store.roots.archiveRel },
  }
}

export function statusText(v: GoalView, rollup?: CleoRollup): string {
  const proven = v.criteria.filter((c) => c.status === "pass").length
  return [`◎ ${v.title} — ${v.status}${v.reason ? ` (${v.reason})` : ""}`, `criteria ${proven}/${v.criteria.length} · turn ${v.turn}`, ...v.criteria.map((c) => `${c.status === "pass" ? "✓" : c.status === "fail" ? "✗" : c.status === "stale" ? "⚠" : c.status === "disputed" ? "⚖" : "·"} ${c.id} ${c.statement}${decidedNote(c) ? ` (${decidedNote(c)})` : ""}`), ...(rollup ? ["", cleoRollupSummary(rollup)] : [])].join("\n")
}

export function listText(goals: GoalSummary[]): string {
  return goals
    .map((g) => `${g.slug} — ${g.status}${g.priority ? ` [${g.priority}]` : ""}${g.total ? ` (${g.proven}/${g.total})` : ""}`)
    .join("\n")
}

/** One-line summary of a ledger event for the dashboard's Timeline section. */
export function timelineText(e: Record<string, unknown>): string {
  const str = (v: unknown, max = 70) => String(v ?? "").slice(0, max)
  switch (e.type) {
    case "start":
      return `run started via ${str(e.source, 20)}`
    case "admit":
      return `turn ${e.turn} admitted (${str(e.kind, 30)})`
    case "admit-failed":
      return `turn ${e.turn} admission failed: ${str(e.error)}`
    case "claim":
      return `completion claimed at turn ${e.turn}`
    case "verdict":
      return `verdict ${e.passed ? "passed" : "failed"}${Array.isArray(e.lines) && e.lines[0] ? ` — ${str(e.lines[0], 90)}` : ""}`
    case "complete":
      return "goal complete"
    case "paused":
      return `paused: ${str(e.reason, 60)}`
    case "resumed":
      return `resumed (${str(e.by, 40)})`
    case "blocked":
      return `blocked: ${str(e.reason, 60)}`
    case "steer":
      return `owner steered: ${str(e.text, 60)}`
    case "attached":
      return `goal attached to another session by the owner (from ${str(e.from, 24)})`
    case "verifier-model":
      return `verifier model resolved: ${str(e.model, 40)}`
    case "verifier-empty":
      return `verifier round ${str(e.round, 4)} was empty — retrying`
    case "verifier-fallback":
      return `verifier answered in prose; ${str(e.count, 4)} verdict(s) parsed from it`
    // T297: the internal decider's outcomes, said so the owner reads them without being asked.
    case "criterion-decided":
      return `${str(e.criterion, 8)} passed by internal decision (${str(e.decider, 20)}, ${str(e.decisionId, 24)})`
    case "retire-decided":
      return e.reason ? str(e.reason, 80) : "retired by internal decision"
    case "flag-fallback":
      return `flag on ${str(e.criterion, 8)} goes to the owner: ${str(e.reason, 40)} at ${str(e.stage, 12)}`
    // T297 AC5: an abort or archive the decider did not decide.
    case "retire-fallback":
      return `${str(e.action, 8)} goes to the owner: ${str(e.reason, 40)} (${str(e.answer, 12)})`
    default: {
      const extra = e.reason ?? e.error ?? e.note ?? e.text ?? ""
      return `${str(e.type, 24)}${extra ? `: ${str(extra, 60)}` : ""}`
    }
  }
}
