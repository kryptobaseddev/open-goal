// T430: `cleo-goal trace`: where a criterion, a goal or a CLEO task's criteria came from and what they became, over every split and combine. Read-only;
// it reads the two fields a move leaves: `meta.origin` of a contract (locked with it) and `became` of a run.
import { parseContract } from "../contract/provider"
import type { Contract } from "../contract/types"
import type { RunState } from "../engine/state"
import type { Store } from "../engine/store"
import type { Origin } from "./move"

export type Place = { goal: string; run: string; criterion: string }
export type TracedCriterion = {
  /** Where it stands now: exactly one place. */
  home: Place & { status: string; goalStatus: string; archived: boolean }
  statement: string
  /** Where it stood before, the first place first. */
  cameFrom: Place[]
  /** CLEO acceptance criteria it proves, e.g. T12#AC1. */
  tasks: string[]
}
export type TraceResult = { ok: true; criteria: TracedCriterion[]; goals: Array<{ goal: string; run: string; status: string; archived: boolean; from: string[]; became: string[] }> } | { ok: false; code: "E_TRACE_NOT_FOUND"; reason: string }

type Goal = { slug: string; run: RunState; contract: Contract; origin: Origin[]; archived: boolean }

function goals(store: Store): Goal[] {
  const read = (slug: string, archived: boolean): Goal[] => {
    try {
      const run = store.readRun(slug, { archived })
      if (!run) return []
      const disk = store.readContract(slug, { archived })
      const contract = disk?.contract && disk.lock === run.lock ? disk.contract : parseContract(store.lockedText(slug, run.runId, run.lock), { slug }).contract
      return contract ? [{ slug, run, contract, archived, origin: Array.isArray(contract.meta?.origin) ? (contract.meta.origin as Origin[]) : [] }] : []
    } catch {
      return [] // a goal that cannot be read is named by status and doctor, not here
    }
  }
  return [...store.slugs().flatMap((slug) => read(slug, false)), ...store.archivedSlugs().flatMap((slug) => read(slug, true))]
}

/** `what`: a goal ("g"), one criterion of it ("g#C2"), or a CLEO task ("T12"). */
export function trace(store: Store, what: { goal?: string; criterion?: string; task?: string }): TraceResult {
  const all = goals(store)
  const at = (goal: string, run: string) => all.find((g) => g.slug === goal && g.run.runId === run)
  /** Every criterion that stands in `g` now; a goal that was ended by a move holds none any more. */
  const standing = (g: Goal) => {
    const gone = new Set((g.run.became ?? []).flatMap((b) => Object.keys(b.criteria)))
    return g.contract.criteria.filter((c) => !gone.has(c.id))
  }
  const back = (place: Place): Place[] => {
    const origin = at(place.goal, place.run)?.origin.find((o) => o.as === place.criterion)
    if (!origin) return []
    const before = { goal: origin.goal, run: origin.run, criterion: origin.criterion }
    return [...back(before), before]
  }
  const rows = all.flatMap((g) => standing(g).map((c) => {
    const home = { goal: g.slug, run: g.run.runId, criterion: c.id }
    return { home: { ...home, status: g.run.criteria[c.id]?.status ?? "unknown", goalStatus: g.run.status, archived: g.archived }, statement: c.statement, cameFrom: back(home), tasks: c.proves ?? [] }
  }))
  const same = (p: Place) => p.goal === what.goal && (what.criterion === undefined || p.criterion === what.criterion)
  const criteria = rows.filter((row) => (what.task ? row.tasks.some((ref) => ref.split("#")[0] === what.task) : same(row.home) || row.cameFrom.some(same)))
  const linked = what.task ? all.filter((g) => g.contract.cleo?.tasks.some((t) => t.id === what.task)) : all.filter((g) => g.slug === what.goal)
  if (!criteria.length && (!linked.length || what.criterion)) return { ok: false, code: "E_TRACE_NOT_FOUND", reason: what.task ? `no goal here serves task ${what.task}` : `no goal here has or had ${what.criterion ? `${what.goal}#${what.criterion}` : `the id "${what.goal}"`}` }
  const named = new Set([...linked.map((g) => `${g.slug}/${g.run.runId}`), ...criteria.flatMap((c) => [c.home, ...c.cameFrom]).map((p) => `${p.goal}/${p.run}`)])
  return {
    ok: true,
    criteria,
    goals: all.filter((g) => named.has(`${g.slug}/${g.run.runId}`)).map((g) => ({ goal: g.slug, run: g.run.runId, status: g.run.status, archived: g.archived, from: [...new Set(g.origin.map((o) => o.goal))], became: [...new Set((g.run.became ?? []).map((b) => b.goal))] })),
  }
}
