import { existsSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import type { Contract } from "../contract/types"
import { checkLockSettled, parseContract } from "../contract/provider"
import type { GoalSummary } from "../rpc"
import { isActive, isTerminal, type RunState } from "./state"
import { Store } from "./store"
import { byPriorityThenRecency } from "./registry"
import { launchView, type LaunchRequest } from "./launches"

const readableRun = (value?: RunState): value is RunState => !!value && typeof value.slug === "string" && typeof value.runId === "string" && typeof value.lock === "string" && typeof value.sessionID === "string" && typeof value.status === "string" && !!value.criteria && typeof value.criteria === "object" && !Array.isArray(value.criteria) && !!value.steps && typeof value.steps === "object"

/** T173: memory is a cache of the run; run.json is the truth a reload must be
 * able to serve. An in-memory copy is stale when the disk generation (runId or
 * lock) differs, or when the disk wrote later within the same generation. A
 * terminal in-memory sibling never shadows a live disk run (the T072 rule). */
export function preferredRun(disk: RunState | undefined, memory: RunState | undefined): RunState | undefined {
  if (!disk) return memory
  if (!memory) return disk
  if (disk.runId === memory.runId && disk.lock === memory.lock) {
    // Same generation: a disk write newer than memory means memory is the
    // stale copy; equal or older keeps memory, which may be mid-turn.
    return Number(disk.updatedAt ?? 0) > Number(memory.updatedAt ?? 0) ? disk : memory
  }
  if (!isTerminal(memory.status) && isTerminal(disk.status)) return memory
  return disk
}

/** T191: `goal_inventory`'s default budget. A cold recovery once got 1091
 * lines for 10+ goals (6 terminal) when it needed one; the default answer now
 * lists only live goals as compact identity rows with a one-line summary and
 * collapses terminal/archived goals into a count. Each row is capped at
 * INVENTORY_SUMMARY_MAX summary chars (~120 tokens with its identity fields),
 * and at most INVENTORY_LIVE_LIMIT rows are listed, so the default output stays
 * under ~3.5k tokens however many goals the project holds. */
export const INVENTORY_LIVE_LIMIT = 25
export const INVENTORY_SUMMARY_MAX = 200

/** One compact inventory row: the exact goal_manage target plus one line. */
export type InventoryRow = Pick<GoalSummary, "key" | "slug" | "status" | "runId" | "lock" | "sessionID" | "sessionState"> & { summary: string }

const clip = (text: string, max: number) => (text = text.replace(/\s+/g, " ").trim()).length > max ? `${text.slice(0, max - 1)}…` : text

/** A goal reduced to one line: title, status, priority, proof, turn and next step. */
export function inventoryRow(goal: GoalSummary): InventoryRow {
  const next = goal.progress?.next ?? goal.progress?.note
  const parts = [`${goal.status}${goal.priority ? ` [${goal.priority}]` : ""}`, `${goal.proven}/${goal.total} proven`, ...(goal.turn !== undefined ? [`turn ${goal.turn}`] : []), ...(goal.issues?.length ? [`${goal.issues.length} issue(s)`] : []), clip(goal.title, 80), ...(next ? [`next: ${next}`] : [])]
  return {
    key: goal.key, slug: goal.slug, status: goal.status,
    ...(goal.runId ? { runId: goal.runId } : {}), ...(goal.lock ? { lock: goal.lock } : {}),
    ...(goal.sessionID ? { sessionID: goal.sessionID } : {}), ...(goal.sessionState ? { sessionState: goal.sessionState } : {}),
    summary: clip(parts.join(" · "), INVENTORY_SUMMARY_MAX),
  }
}

/** T191: live-first inventory. Live = not archived and not terminal (drafts,
 * running/waiting/verifying, paused, blocked, needs_review, limited). Terminal
 * and archived goals are only counted unless `includeTerminal` asks for them.
 * Both lists show at most INVENTORY_LIVE_LIMIT rows from `offset`; what is
 * left is counted (moreLive/moreTerminal) and the hint names the next offset. */
export function inventoryDigest(goals: readonly GoalSummary[], options: { includeTerminal?: boolean; offset?: number } = {}) {
  const offset = Math.max(0, Math.floor(options.offset ?? 0))
  const isDone = (g: GoalSummary) => !!g.archived || !!g.terminal
  const live = goals.filter((g) => !isDone(g)), terminal = goals.filter(isDone)
  const page = (rows: GoalSummary[]) => rows.slice(offset, offset + INVENTORY_LIVE_LIMIT).map(inventoryRow)
  const after = (rows: GoalSummary[]) => Math.max(0, rows.length - offset - INVENTORY_LIVE_LIMIT)
  const moreLive = after(live), moreTerminal = options.includeTerminal ? after(terminal) : 0
  const next = offset + INVENTORY_LIVE_LIMIT
  return {
    goals: page(live),
    ...(moreLive ? { moreLive } : {}),
    terminalCount: terminal.length,
    ...(options.includeTerminal ? { terminal: page(terminal), ...(moreTerminal ? { moreTerminal } : {}) } : {}),
    hint: [
      ...(moreLive || moreTerminal ? [`${moreLive ? `${moreLive} more live` : ""}${moreLive && moreTerminal ? " and " : ""}${moreTerminal ? `${moreTerminal} more terminal` : ""} goal(s) not shown: pass offset:${next} for the next page.`] : []),
      "Pass terminal:true to list terminal/archived goals, or key:<goal key> for one goal's full record.",
    ].join(" "),
  }
}

/** Project-local, source-of-truth inventory. Archives are READ ONLY. The
 * machine registry and CLEO task tree are not a substitute for goal folders. */
export function projectInventory(store: Store, live: Iterable<RunState> = [], options: { detailsForKey?: string; launches?: LaunchRequest[] } = {}): GoalSummary[] {
  const liveBySlug = new Map([...live].filter(readableRun).map((s) => [s.slug, s]))
  const rows: GoalSummary[] = []
  for (const archived of [false, true]) {
    for (const slug of archived ? store.archivedSlugs() : store.slugs()) {
      const dir = archived ? store.archivedPath(slug) : store.dir(slug)
      const issues: string[] = []
      let read: ReturnType<Store["readContract"]> = undefined
      try { read = store.readContract(slug, { archived }) } catch { issues.push("Contract could not be read") }
      for (const i of read?.issues ?? []) if (i.level === "error") issues.push(`${i.path}: ${i.message}`)
      const saved = !archived ? preferredRun(store.readRun(slug), liveBySlug.get(slug)) : store.readRun(slug, { archived: true })
      const run = readableRun(saved) ? saved : undefined
      if (existsSync(join(dir, "run.json")) && !run) issues.push("Run state is unreadable; status/progress/session cannot be inferred")
      let contract: Contract | undefined = read?.contract
      // The locked generation, not an unaccepted disk edit, defines the
      // started goal's title, oracle count, plan and relationship metadata.
      // T279: a lock only the other contract provider reproduces is skew, not a differing disk contract.
      if (run && !(read && checkLockSettled(read.text, run.lock).ok)) {
        contract = undefined
        for (const name of [`contract-${run.lock}.yaml`, "contract.yaml"]) {
          try {
            const locked = parseContract(readFileSync(join(dir, "evidence", run.runId, name), "utf8"), { slug })
            if (locked.contract && locked.lock === run.lock) { contract = locked.contract; break }
          } catch { /* Try the original snapshot; never mutate history. */ }
        }
        issues.push("Disk contract differs from the locked generation")
      }
      const states = run ? Object.values(run.criteria).filter((c) => c && typeof c === "object") : []
      const status = run?.status ?? (existsSync(join(dir, "run.json")) ? "unknown" : "draft")
      const terminal = run ? isTerminal(run.status) : false
      let updatedAt = run?.updatedAt ?? 0
      if (!run) try { updatedAt = statSync(join(dir, "goal.yaml")).mtimeMs } catch { /* Unknown remains 0. */ }
      const key = `${archived ? "archive" : "live"}:${slug}:${run?.runId ?? read?.lock ?? "invalid"}`
      const launch = !archived ? options.launches?.filter((p) => p.slug === slug).sort((a, b) => Number(b.status === "executing") - Number(a.status === "executing") || b.createdAt - a.createdAt)[0] : undefined
      rows.push({
        key,
        slug, title: run?.title ?? contract?.title ?? slug, status,
        archived, terminal, attachable: !archived && !!run && !terminal && !isActive(run.status),
        valid: !!contract && !issues.length, updatedAt,
        proven: states.filter((c) => c.status === "pass").length,
        total: run ? states.length : contract ? contract.criteria.length + contract.invariants.length : 0,
        ...(run ? { sessionID: run.sessionID, runId: run.runId, lock: run.lock, turn: run.turn, ...(run.progress ? { progress: { ...run.progress } } : {}) } : read?.lock ? { lock: read.lock } : {}),
        ...(run?.handoff ? { handoff: { ...run.handoff } } : {}),
        ...(launch ? { launch: launchView(launch) } : {}),
        ...(run?.priority ?? contract?.priority ? { priority: run?.priority ?? contract?.priority } : {}),
        ...(contract ? { intent: contract.intent.verbatim, outcome: contract.outcome, meta: contract.meta, ...(contract.supersedes ? { supersedes: contract.supersedes } : {}), ...(contract.execution.agent ? { configuredAgent: contract.execution.agent } : {}), steps: contract.plan.map((s) => ({ id: s.id, title: s.title, status: run?.steps[s.id] ?? "pending" })) } : {}),
        sessionState: run || existsSync(join(dir, "run.json")) ? "unknown" : "unassigned",
        ...(issues.length ? { issues } : {}),
        ...(options.detailsForKey === key && contract ? { details: { criteria: [...contract.criteria.map((c) => ({ ...c, invariant: false })), ...contract.invariants.map((c) => ({ ...c, invariant: true }))].map((c) => {
          const state = run?.criteria[c.id]
          return { id: c.id, statement: c.statement, essential: c.essential, invariant: c.invariant, kind: c.check.kind, status: state?.status ?? "unknown", ...(state?.by ? { by: state.by } : {}), ...(state?.detail ? { detail: state.detail } : {}) }
        }), constraints: contract.constraints, nonGoals: contract.non_goals } } : {}),
      })
    }
  }
  return rows.sort(byPriorityThenRecency)
}
