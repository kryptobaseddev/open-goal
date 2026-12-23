// Pure dashboard models: a 12-line sidebar card, a tabbed panel, and keyboard-selectable rows the TUI renders as native Selects.
import type { GoalSummary, GoalView, StorePaths, TimelineEntry } from "../rpc"
import { bar, byLabel, endStateCopy, fit, goalFolder, statusOf, type Line, type Tone } from "./format"
import { tracerLines } from "./tracer"
import { fmtTokens } from "../util/tokens"
import { isTerminal } from "../engine/state"


export type DashboardTab = "now" | "progress" | "decisions" | "goals"
export const DASHBOARD_TABS: DashboardTab[] = ["now", "progress", "decisions", "goals"]

const provenCount = (view: GoalView) => view.criteria.filter((c) => c.status === "pass").length

/** The sidebar card, capped at 12 lines: truncated rows name the panel tab holding their full text; the last line is the expand affordance. */
export function cardCompactLines(view: GoalView, now: number, width = 40): Line[] {
  const st = statusOf(view.status)
  const lines: Line[] = []
  const head = "◎ Goal"
  const right = `${st.icon} ${st.label}`
  lines.push({ text: `${head}${" ".repeat(Math.max(1, width - head.length - right.length))}${right}`, tone: st.tone, bold: true })
  if (view.actionRequired) lines.push({ text: fit(`⚑ ${view.actionRequired}`, width), tone: "error", bold: true, tab: "decisions" })
  lines.push({ text: fit(view.title, width), tone: "base", bold: true, tab: "now" })
  const total = view.criteria.length
  lines.push({ text: `criteria ${bar(provenCount(view), total)} ${provenCount(view)}/${total}`, tone: provenCount(view) === total && total ? "success" : "muted" })
  // the three criteria that need eyes: failing first, then unproven, then proven
  const needsEyes = (s: string) => s === "fail" || s === "disputed" || s === "stale"
  const focus = [...view.criteria].sort((a, b) => (needsEyes(a.status) ? -1 : needsEyes(b.status) ? 1 : a.status === "pass" ? 1 : b.status === "pass" ? -1 : 0)).slice(0, 3)
  for (const c of focus) {
    const mark = c.status === "pass" ? "✓" : c.status === "fail" ? "✗" : c.status === "stale" ? "⚠" : c.status === "disputed" ? "⚖" : "·"
    const tone: Tone = c.status === "pass" ? "success" : c.status === "fail" || c.status === "disputed" ? "error" : c.status === "stale" ? "warning" : "muted"
    lines.push({ text: fit(`${mark} ${c.id} ${c.statement}`, width), tone, tab: "progress" })
  }
  if (view.steps.length) {
    const current = view.steps.find((s) => s.status === "active") ?? view.steps.find((s) => s.status !== "done")
    if (current) lines.push({ text: fit(`▸ ${current.id} ${current.title}`, width), tone: "base", tab: "now" })
  }
  const tokens = view.usage.tokens ? ` · ${fmtTokens(view.usage.tokens)} tok` : ""
  lines.push({ text: fit(`turn ${view.turn}${tokens}`, width), tone: view.budgetRatio >= 0.8 ? "warning" : "muted" })
  // At a terminal state the card says the loop stopped and where the follow-ups live, compact enough for the sidebar.
  const stopped = endStateCopy(view.status, view.slug, view.store)
  if (stopped) lines.push({ text: fit(`■ loop stopped — follow-ups: ${goalFolder(view.store, view.slug)}`, width), tone: stopped.tone })
  else if (view.progress) lines.push({ text: fit(`↻ ${view.progress.note}`, width), tone: "muted", tab: "now" })
  // The expand affordance always takes the card's last line (the cap stays 12), short enough for the narrowest sidebar.
  const tabs = [...new Set(lines.filter((l) => l.tab && l.text.includes("…")).map((l) => l.tab!))]
  const affordance = tabs.length
    ? `↳ F9 → ${TAB_LABEL[tabs[0] as DashboardTab]}${tabs.length > 1 ? ` (+${tabs.length - 1})` : ""}`
    : "↳ full card — F9"
  lines.push({ text: fit(affordance, width), tone: "info" })
  return lines.slice(0, 12)
}

/** Word-wrap text to width: the expanded view's "every row fully" guarantee —
 *  long statements become multiple lines, never `…`. */
export const wrap = (text: string, width: number): string[] => {
  const flat = text.replace(/\s+/g, " ").trim()
  if (!flat) return []
  if (flat.length <= width) return [flat]
  const out: string[] = []
  let line = ""
  for (const word of flat.split(" ")) {
    if (!line.length) line = word
    else if (line.length + 1 + word.length <= width) line += ` ${word}`
    else {
      out.push(line)
      line = word
    }
  }
  if (line.length) out.push(line)
  // a single word longer than the width still has to land somewhere
  return out.flatMap((l) => (l.length <= width ? [l] : (l.match(new RegExp(`.{1,${width}}`, "g")) ?? [l])))
}

const TAB_LABEL: Record<DashboardTab, string> = { now: "Now", progress: "Progress", decisions: "Decisions", goals: "Goals" }

/** The panel tab the card's expand affordance opens on: the highest-priority truncated section; undefined when nothing truncated. */
export function cardAffordanceTab(view: GoalView, now: number, width = 40): DashboardTab | undefined {
  const order: DashboardTab[] = ["decisions", "progress", "now"]
  const truncated = new Set(cardCompactLines(view, now, width).filter((l) => l.tab && l.text.includes("…")).map((l) => l.tab!))
  return order.find((t) => truncated.has(t))
}

const humanKinds = new Set(["verdict", "approve", "reject", "amend-proposed", "amended", "blocked", "complete", "summary", "flag", "attached", "paused", "resumed", "aborted", "budget_limited", "backstop_limited", "superseded-by", "approve ", "reject ", "criterion-decided", "retire-decided", "flag-fallback", "retire-fallback"])

/** Quick acts: owner actions that always fit the goal's state, so the Decisions tab stays interactive with no open decision. */
export function quickActRows(view: GoalView): ActionRow[] {
  const rows: ActionRow[] = []
  if (["running", "waiting", "verifying"].includes(view.status)) {
    rows.push({ label: "Pause the goal", description: "stop the loop; /goal resume picks it up", act: "pause" })
    rows.push({ label: "Verify now", description: "run the host checks + verifier immediately", act: "verify" })
  } else if (view.status === "paused") {
    rows.push({ label: "Resume the goal", description: view.reason ?? "continue the loop", act: "resume" })
    rows.push({ label: "Verify now", description: "run the host checks + verifier immediately", act: "verify" })
  } else if (view.status === "blocked") {
    rows.push({ label: "Resolved — resume", description: view.blocker?.reason ?? "the blocker is fixed", act: "resume" })
    rows.push({ label: "Abort the goal", description: "stop for good; history stays", act: "abort" })
  } else if (view.status === "needs_review") {
    const unproven = view.criteria.filter((c) => !c.invariant && c.status !== "pass")
    for (const c of unproven.slice(0, 3)) rows.push({ label: `Approve ${c.id} (final)`, description: c.statement, act: "approve", arg: c.id })
    rows.push({ label: "Verify now", description: "run the host checks + verifier immediately", act: "verify" })
  } else if (view.status === "budget_limited") {
    rows.push({ label: "Abort the goal", description: "stop at the budget", act: "abort" })
  } else if (view.status === "backstop_limited") {
    rows.push({ label: "Abort the goal", description: "stop at the turn backstop", act: "abort" })
  } else if (isTerminal(view.status)) {
    rows.push({ label: "Archive the goal", description: "demote to goals-archive/ (history intact)", act: "archive" })
    rows.push({ label: "Start the next goal", description: "open the write-goal interview", act: "start-next" })
  }
  rows.push({ label: "Pause/Resume/Verify are also one keystroke away", description: "/goal pause · /goal resume · /goal verify — or the palette (ctrl+p → Goal)" })
  return rows
}

/** (E) only human-relevant events surface in the UI — raw turn/admit noise stays in the ledger file. */
export const humanizedEvents = (view: GoalView, n: number): TimelineEntry[] => {
  const relevant = view.timeline.filter((e) => humanKinds.has(e.kind) || /^(owner|verdict|goal complete|summary|blocked|amended|flag)/i.test(e.text))
  return relevant.slice(-n).reverse()
}

/** (C) actionable rows: keyboard-selectable models dispatching rpc.act. */
export type ActionRow = { label: string; description: string; act?: string; arg?: string }

export function decisionRows(view: GoalView): ActionRow[] {
  const rows: ActionRow[] = []
  if (view.actionRequired) {
    if (view.status === "needs_review") {
      const unproven = view.criteria.filter((c) => !c.invariant && c.status !== "pass")
      for (const c of unproven) rows.push({ label: `Approve ${c.id} (final)`, description: c.statement, act: "approve", arg: c.id })
      rows.push({ label: "Reject a criterion", description: "/goal reject <C#> <why>", act: "reject" })
    } else if (view.status === "blocked") {
      rows.push({ label: "Resolved — resume", description: view.blocker?.reason ?? "the blocker is fixed", act: "resume" })
      rows.push({ label: "Abort the goal", description: "stop for good; history stays", act: "abort" })
    } else if (view.status === "budget_limited") {
      rows.push({ label: "Raise budget and amend", description: "Describe the budget change in the Composer; review the agent's staged diff" })
      rows.push({ label: "Abort the goal", description: "stop at the budget", act: "abort" })
    } else if (view.status === "backstop_limited") {
      rows.push({ label: "Set budget.turns and amend", description: "The run had no budget; name a turn limit in the Composer and review the staged diff" })
      rows.push({ label: "Abort the goal", description: "stop at the turn backstop", act: "abort" })
    }
  }
  if (view.status === "paused") rows.push({ label: "Resume the goal", description: view.reason ?? "", act: "resume" })
  if (view.status === "complete") rows.push({ label: "Archive the goal", description: "demote to goals-archive/ (history intact)", act: "archive" })
  if (view.amendments) rows.push({ label: "Confirm proposed amendment", description: "/goal amend confirm", act: "amend", arg: "confirm" })
  return rows
}

/** Screen-fit digest for everything in a dialog (TUI dialogs don't scroll): headline, first lines, and where the rest lives. */
export function dialogDigest(title: string, text: string, maxLines = 14, maxCols = 100, store?: StorePaths): string {
  const lines = text.split("\n").map((l) => (l.length > maxCols ? `${l.slice(0, maxCols - 1)}…` : l))
  const head = lines.slice(0, maxLines)
  const rest = lines.length - head.length
  return [title, ...head, ...(rest > 0 ? [`… +${rest} more lines — full text: the Goal panel (F9) or ${goalFolder(store)} evidence` ] : [])].join("\n")
}

/** The tabbed panel body (pure): rows wrap instead of truncating, the active tab is bracketed, and Decisions always lists selectable acts. */
export function dashboardLines(view: GoalView, tab: DashboardTab, now: number, width = 46, goals: GoalSummary[] = []): Line[] {
  const st = statusOf(view.status)
  const lines: Line[] = []
  const emit = (text: string, tone: Tone, bold = false) => {
    for (const part of wrap(text, width)) lines.push({ text: part, tone, ...(bold ? { bold: true } : {}) })
  }
  const rule = () => lines.push({ text: "─".repeat(Math.max(8, Math.min(width, 40))), tone: "muted" })
  const tabsHeader = DASHBOARD_TABS.map((t) => (t === tab ? `[${TAB_LABEL[t]}]` : ` ${TAB_LABEL[t]} `)).join("")
  lines.push({ text: fit(`◎ GOAL ${st.icon} ${st.label}`, width), tone: st.tone, bold: true })
  lines.push({ text: fit(tabsHeader, width), tone: "base", bold: true })
  rule()
  lines.push({ text: "", tone: "base" })

  if (tab === "now") {
    emit(view.title, "base", true)
    emit(view.outcome, "muted")
    lines.push(...tracerLines(view, now, width))
    const current = view.steps.find((s) => s.status === "active") ?? view.steps.find((s) => s.status !== "done")
    if (current) emit(`▸ step ${current.id} ${current.title}`, "base")
    if (view.progress?.next) emit(`next: ${view.progress.next}`, "muted")
    if (view.actionRequired) emit(`⚑ ${view.actionRequired}`, "error", true)
    else if (["running", "waiting", "verifying"].includes(view.status)) emit("✓ nothing needed from you — the loop is working", "success")
    const events = humanizedEvents(view, 3)
    if (events.length) {
      lines.push({ text: "recent", tone: "base", bold: true })
      rule()
      for (const e of events) emit(`· ${e.text}`, "muted")
    }
  } else if (tab === "progress") {
    const groups: Array<[string, typeof view.criteria, Tone]> = [
      ["Failed", view.criteria.filter((c) => c.status === "fail" || c.status === "disputed"), "error"],
      ["In progress", view.criteria.filter((c) => c.status !== "pass" && c.status !== "fail"), "muted"],
      ["Proven", view.criteria.filter((c) => c.status === "pass"), "success"],
    ]
    emit(`criteria ${bar(provenCount(view), view.criteria.length)} ${provenCount(view)}/${view.criteria.length}`, "base", true)
    for (const [label, items, tone] of groups) {
      if (!items.length) continue
      lines.push({ text: label, tone, bold: true })
      rule()
      for (const c of items) emit(`${c.invariant ? "I" : "C"} ${c.id} — ${c.statement}${c.by ? ` (${byLabel(c)})` : ""}`, tone)
    }
    if (view.steps.length) {
      lines.push({ text: "plan", tone: "base", bold: true })
      rule()
      for (const s of view.steps) emit(`S ${s.id} ${s.status === "done" ? "✓" : s.status === "active" ? "▸" : "·"} ${s.title}`, s.status === "active" ? "info" : s.status === "done" ? "success" : "muted")
    }
    if (view.verdict) {
      lines.push({ text: `last verdict — ${view.verdict.passed ? "passed" : "failed"}`, tone: view.verdict.passed ? "success" : "warning", bold: true })
      for (const l of view.verdict.lines.slice(0, 3)) emit(l.split("\n")[0]!, view.verdict.passed ? "success" : "warning")
    }
  } else if (tab === "decisions") {
    lines.push({ text: "act on a row (↑↓ · enter)", tone: "base", bold: true })
    lines.push({ text: "", tone: "base" })
    // the interactive rows render as the Select component in the TUI —
    // these lines are the readable mirror of the same list
    const history = humanizedEvents(view, 6)
    if (history.length) {
      lines.push({ text: "history", tone: "base", bold: true })
      rule()
      for (const e of history) emit(`· ${e.text}`, "muted")
    }
  } else {
    const others = goals.filter((g) => g.slug !== view.slug)
    emit(`this goal: ${view.title} (${st.label})`, "base", true)
    if (others.length) {
      lines.push({ text: "other goals", tone: "base", bold: true })
      rule()
      for (const g of others) emit(`· ${g.slug} — ${g.title} (${g.status})${g.attachable ? " · attachable" : ""}`, g.terminal ? "muted" : "info")
    } else lines.push({ text: "no other goals in this project", tone: "muted" })
    if (view.steps.length) {
      lines.push({ text: "upcoming steps", tone: "base", bold: true })
      rule()
      for (const s of view.steps.filter((s) => s.status !== "done")) emit(`S ${s.id} · ${s.title}`, "muted")
    }
  }

  lines.push({ text: "", tone: "base" })
  // The legend wraps to two short lines so it never truncates at the panel's narrowest width.
  lines.push({ text: fit("C criterion · I invariant · S plan step", width), tone: "muted" })
  lines.push({ text: fit("↑↓/tab/enter to act", width), tone: "muted" })
  return lines
}
