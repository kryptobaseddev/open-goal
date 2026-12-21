// T194 — which goal an owner command acts on when no run is bound to the
// session.
//
// Before this the only inference was the project's unique live goal (T049), so
// a session facing nine live goals — one of them waiting on the owner for a
// month — was told "Several live goals … Name one". The command it was told to
// run did not even work: "/goal approve <slug> <C#>" is parsed as
// "<C#> <slug>", and "/goal rebase <slug>" handed the slug to the handler as
// the commit ref.
//
// Order, pinned by test/unit/owner-target.test.ts:
//   1. the run bound to the session (stateFor, before this is called);
//   2. the slug the owner names, removed from the argument it leaves behind;
//   3. the unique goal this session has a recorded stake in that needs the
//      owner;
//   4. the project's unique live goal (T049, unchanged);
//   5. otherwise a refusal naming only this session's candidates — or, for a
//      session with no stake, the goals waiting on the owner. Nothing acts on
//      a goal nobody named.
import { ownerCan, type RunState } from "./state"

/** Every owner action that reaches the resolver. `attach`, `start`,
 *  `start-next`, `decompose` and `migrate` resolve their target earlier. */
export type OwnerTargetAction = "pause" | "resume" | "abort" | "verify" | "approve" | "reject" | "amend" | "archive" | "revert" | "rebase" | "bless"

/** A stopped run only the owner can move: the statuses `resume` accepts. */
export const needsOwner = (state: RunState) => !ownerCan(state, "resume")

export type OwnerTarget =
  /** The goal to act on, and the command's argument with the slug removed. */
  | { state: RunState; arg?: string }
  /** The owner named a goal that has no live run. */
  | { refusal: "not-live"; slug: string }
  /** Still no single target. `owned` are this session's live goals; when it
   *  has none, `waiting` are the live goals anywhere that need the owner. */
  | { refusal: "ambiguous"; owned: RunState[]; waiting: RunState[] }

export function resolveOwnerTarget(input: {
  action: OwnerTargetAction
  arg?: string
  /** The project's non-terminal runs. */
  live: RunState[]
  /** Slugs this session has a recorded stake in. Nothing is inferred. */
  owned: ReadonlySet<string>
  /** Every goal the project knows, live or not: only these count as a slug. */
  known: ReadonlySet<string>
}): OwnerTarget {
  const { action, live, owned, known } = input
  const tokens = (input.arg ?? "").trim().split(/\s+/).filter(Boolean)
  // Verdicts take the criterion first: /goal approve <C#> <slug>.
  const at = action === "approve" || action === "reject" ? 1 : 0
  const hint = tokens[at]
  // A token counts as a slug only when it names a known goal. Anything else
  // (/goal rebase <commit>, /goal amend confirm, /goal bless <path>) is the
  // action's own argument and stays with it.
  if (hint && known.has(hint)) {
    const named = live.find((r) => r.slug === hint)
    return named ? { state: named, arg: tokens.filter((_, i) => i !== at).join(" ") || undefined } : { refusal: "not-live", slug: hint }
  }
  const mine = live.filter((r) => owned.has(r.slug))
  const waiting = mine.filter(needsOwner)
  if (waiting.length === 1) return { state: waiting[0]!, arg: input.arg }
  if (live.length === 1) return { state: live[0]!, arg: input.arg }
  return { refusal: "ambiguous", owned: mine, waiting: mine.length ? [] : live.filter(needsOwner) }
}
