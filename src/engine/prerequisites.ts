// T446: a step whose prerequisite stands in another goal (`waits_for` in goal.yaml, written by a split). The other goal may itself have been
// split, combined or archived since; what became of the step is followed through the `became` of each run.
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { parseContract } from "../contract/provider"
import { type Held, heldBy, stepDone } from "../contract/step-order"
import type { Contract, StepRef } from "../contract/types"
import { why } from "../util/why"
import { isTerminal, type RunState } from "./state"
import type { Store } from "./store"

type Reader = Pick<Store, "readRun" | "locate">
export type StepHome = { goal: string; run: RunState; step: string; archived: boolean }

/** Where a step stands today: one home, or several when a split shared what it proves. `missing` says why one cannot be found. */
export function stepHomes(store: Reader, ref: StepRef, seen = new Set<string>()): { homes: StepHome[]; missing?: string } {
  const key = `${ref.goal}/${ref.run ?? ""}#${ref.step}`
  if (seen.has(key)) return { homes: [] }
  seen.add(key)
  let found: { run: RunState; archived: boolean } | undefined
  for (const archived of [false, true]) {
    const run = found ? undefined : store.readRun(ref.goal, archived ? { archived } : {})
    if (run && (!ref.run || run.runId === ref.run)) found = { run, archived }
  }
  if (!found) return { homes: [], missing: `${ref.step} of goal "${ref.goal}", which has no such run here` }
  const { run, archived } = found
  const moved = (run.became ?? []).flatMap((b) => (b.steps?.[ref.step] ? [stepHomes(store, { goal: b.goal, run: b.run, step: b.steps[ref.step]! }, seen)] : []))
  const here = Object.hasOwn(run.steps, ref.step) && !(run.status === "superseded" && run.became?.length)
  const missing = moved.find((m) => m.missing)?.missing ?? (!here && !moved.length ? `${ref.step} of goal "${ref.goal}", which no longer has that step` : undefined)
  return { homes: [...(here ? [{ goal: ref.goal, run, step: ref.step, archived }] : []), ...moved.flatMap((m) => m.homes)], ...(missing ? { missing } : {}) }
}

/** The contract a run is locked to; undefined when it cannot be read, and then only a step marked done counts. */
function lockedPlan(store: Reader, { goal, run, archived }: StepHome): Contract | undefined {
  const dir = store.locate(goal, { archived })
  const path = [join(dir, "evidence", run.runId, `contract-${run.lock}.yaml`), join(dir, "evidence", run.runId, "contract.yaml")].find((file) => existsSync(file))
  return path ? parseContract(readFileSync(path, "utf8"), { slug: goal, tolerateUnknownBudgetKeys: true }).contract : undefined
}

/** The way out when the other goal will never finish the step as it stands. */
const WAY_OUT = "it will not get done like this: point this step's waits_for in goal.yaml to the goal that does it now (without run: its current run), or remove it, with cleo-goal amend --file; this needs the owner's decision unless autonomy.amend allows plan"

/** Why a step of another goal does not count as done yet, or undefined when it is. What cannot be read is not done. */
export function openPrerequisite(store: Reader, ref: StepRef): string | undefined {
  try {
    const { homes, missing } = stepHomes(store, ref)
    if (missing) return `${missing} (${WAY_OUT})`
    const open = homes.find((home) => home.run.status !== "complete" && !stepDone(undefined, home.run, home.step) && !stepDone(lockedPlan(store, home), home.run, home.step))
    return open && `${open.step} of goal "${open.goal}" (${open.run.status}${isTerminal(open.run.status) ? `; ${WAY_OUT}` : ""})`
  } catch (error) {
    return `${ref.step} of goal "${ref.goal}", which cannot be read (${why(error)})`
  }
}

/** Every step that is still open and has to come before `ref` is done, `ref` itself included, over all goals (T453). */
export function openBefore(store: Reader, ref: StepRef): StepHome[] {
  const found = new Map<string, StepHome>()
  const visit = (home: StepHome) => {
    const key = `${home.run.runId}#${home.step}`
    if (found.has(key) || home.run.status === "complete") return
    const plan = lockedPlan(store, home)
    if (stepDone(plan, home.run, home.step)) return
    found.set(key, home)
    const step = plan?.plan.find((s) => s.id === home.step)
    for (const id of step?.depends_on ?? []) visit({ ...home, step: id })
    for (const next of step?.waits_for ?? []) stepHomes(store, next).homes.forEach(visit)
  }
  stepHomes(store, ref).homes.forEach(visit)
  return [...found.values()]
}

/** The steps of this goal that must not start yet because of another goal. */
export const heldSteps = (store: Reader, contract: Pick<Contract, "plan">, run: Pick<RunState, "steps" | "criteria">): Held => heldBy(contract, run, (ref) => openPrerequisite(store, ref))
