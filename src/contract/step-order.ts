// T446: the order of a goal's steps, also when a step it depends on stands in another goal. Pure: what other goals say comes in as `held`
// (src/engine/prerequisites.ts reads it), one text per step that must not start yet.
import type { Contract, Step } from "./types"
import type { RunState } from "../engine/state"

export type Held = ReadonlyMap<string, string>
const NONE: Held = new Map()
type Progress = Pick<RunState, "steps" | "criteria">

/** Marked done, or everything it proves is proven: a Stop harness proves criteria and marks no steps. */
export function stepDone(contract: Pick<Contract, "plan"> | undefined, run: Progress, id: string): boolean {
  if (run.steps[id] === "done") return true
  const proves = contract?.plan.find((s) => s.id === id)?.proves ?? []
  return proves.length > 0 && proves.every((c) => run.criteria[c]?.status === "pass")
}

/** The steps that wait for a step of another goal, themselves or through a step before them, each with what is missing. */
export function heldBy(contract: Pick<Contract, "plan">, run: Progress, open: (ref: NonNullable<Step["waits_for"]>[number]) => string | undefined): Held {
  if (!contract.plan.some((s) => s.waits_for?.length)) return NONE
  const steps = new Map(contract.plan.map((s) => [s.id, s]))
  const seen = new Map<string, string | undefined>()
  const visit = (id: string): string | undefined => {
    const step = steps.get(id)
    if (!step || stepDone(contract, run, id)) return undefined
    if (seen.has(id)) return seen.get(id)
    seen.set(id, undefined)
    let why: string | undefined
    for (const ref of step.waits_for ?? []) why ??= open(ref)
    for (const before of step.depends_on) why ??= visit(before)
    seen.set(id, why)
    return why
  }
  return new Map(contract.plan.flatMap((s) => { const why = visit(s.id); return why ? [[s.id, why] as const] : [] }))
}

/** The first step that may start now. */
export const nextStep = (contract: Pick<Contract, "plan">, run: Progress, held: Held = NONE): Step | undefined =>
  contract.plan.find((s) => run.steps[s.id] === "pending" && !held.has(s.id) && !stepDone(contract, run, s.id) && s.depends_on.every((d) => stepDone(contract, run, d)))

/** No step is active that must wait or is proven already, and one that may start is, when none is. */
export function settleSteps(contract: Pick<Contract, "plan">, run: Progress, held: Held = NONE): void {
  for (const { id } of contract.plan) if (run.steps[id] === "active") run.steps[id] = held.has(id) ? "pending" : stepDone(contract, run, id) ? "done" : "active"
  if (Object.values(run.steps).includes("active")) return
  const next = nextStep(contract, run, held)
  if (next) run.steps[next.id] = "active"
}

/** The same for a goal at work. A goal without a wait is left as it is, unless none of its steps is active: an amendment may have lifted its last wait (T453). */
export function settleWaits(contract: Pick<Contract, "plan">, run: Progress, held: Held): void {
  if (contract.plan.some((s) => s.waits_for) || !Object.values(run.steps).includes("active")) settleSteps(contract, run, held)
}

/** What a criterion waits for: every step that proves it stands behind a step of another goal. Undefined when one may start, or none proves it. */
export function criterionWaits(contract: Pick<Contract, "plan">, held: Held, id: string): string | undefined {
  const by = contract.plan.filter((s) => s.proves.includes(id))
  return by.length && by.every((s) => held.has(s.id)) ? held.get(by[0]!.id) : undefined
}

/** The first criterion still open that can be worked on now; when all of them come later in this goal, the first one open. Never one that
 *  waits for another goal (T453): undefined when only such are left. */
export function openCriterion(contract: Contract, run: Progress, held: Held = NONE) {
  const open = [...contract.criteria, ...contract.invariants].filter((c) => run.criteria[c.id]?.status !== "pass")
  const steps = new Map(contract.plan.map((s) => [s.id, s]))
  // A step that proves nothing is seldom marked done, so it alone keeps nothing back.
  const early = (id: string): boolean => held.has(id) || (steps.get(id)?.depends_on ?? []).some((d) => !stepDone(contract, run, d) && (!!steps.get(d)?.proves.length || early(d)))
  return open.find((c) => {
    if (contract.invariants.includes(c)) return false
    const by = contract.plan.filter((s) => s.proves.includes(c.id))
    return !by.length || by.some((s) => stepDone(contract, run, s.id) || !early(s.id))
  }) ?? open.find((c) => !contract.invariants.includes(c) && !criterionWaits(contract, held, c.id)) ?? (contract.invariants.includes(open[0]!) ? open[0] : undefined)
}

/** Every open criterion and every open step waits for another goal. */
export const nothingToStart = (contract: Contract, run: Progress, held: Held): boolean =>
  held.size > 0 &&
  contract.plan.every((s) => held.has(s.id) || stepDone(contract, run, s.id)) &&
  contract.criteria.every((c) => run.criteria[c.id]?.status === "pass" || contract.plan.some((s) => held.has(s.id) && s.proves.includes(c.id)))

/** T452: the held steps that prove a criterion the goal needs: until they may start, the goal cannot be claimed or completed. */
const heldProof = (contract: Contract, held: Held): Held =>
  new Map([...held].filter(([id]) => contract.plan.find((s) => s.id === id)?.proves.some((c) => contract.criteria.some((x) => x.id === c && x.essential))))

const REPORT = (step: string) => `cleo-goal progress --summary "<changes>" --step ${step} --done`
/** Why a claim is refused now, or undefined. `report` writes the call that reports a finished step where the agent runs. */
export function claimHeld(contract: Contract, run: Progress, held: Held, report = REPORT): string | undefined {
  const open = heldProof(contract, held)
  if (!open.size) return undefined
  // Another goal may wait for a step of this one, which cannot be shown by a claim now.
  const own = contract.plan.filter((s) => !held.has(s.id) && !stepDone(contract, run, s.id)).map((s) => s.id)
  return `the goal cannot be claimed yet: ${heldLine(open)}. ${own.length ? `Report a finished step of this goal (${own.join(", ")}) by itself: ${report(own[0]!)}. ` : ""}Claim again when nothing waits any more`
}

/** What waits for what, for the agent. */
export const heldLine = (held: Held): string => {
  const by = new Map<string, string[]>()
  for (const [step, why] of held) by.set(why, [...(by.get(why) ?? []), step])
  return [...by].map(([why, steps]) => `${steps.join(", ")} ${steps.length > 1 ? "wait" : "waits"} for ${why}`).join("; ")
}
