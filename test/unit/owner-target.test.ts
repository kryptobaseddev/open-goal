import { describe, expect, test } from "bun:test"
import { parseContract } from "../../src/contract/parse"
import { needsOwner, resolveOwnerTarget, type OwnerTarget, type OwnerTargetAction } from "../../src/engine/owner-target"
import { initialRun, type RunState, type Status } from "../../src/engine/state"
import { ownerTargetCommand, ownerTargetRefusal } from "../../src/server/messages"

// T194 — an owner command infers its goal from the session before demanding a
// slug. axiom-instrument-studio-lead's /goal rebase met nine live goals and was
// told "Several live goals … Name one"; the one goal it needed had been waiting
// on the owner for a month. The order is pinned here without a host:
// bound run (app.ts) → named slug → the unique goal this session owns that
// needs the owner → the project's unique live goal (T049) → a refusal naming
// only this session's candidates.

const contract = parseContract(
  `schema: goal/v1\nid: demo\ntitle: demo\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: s\n    check: {kind: file, path: f}\n`,
).contract!

function goal(slug: string, status: Status): RunState {
  return { ...initialRun(contract, { sessionID: `ses_${slug}`, runId: `run_${slug}`, lock: "a".repeat(64), now: 1_000 }), slug, status }
}

const mine = (...slugs: string[]) => new Set(slugs)
const known = (...slugs: string[]) => new Set(slugs)

/** Resolve with `known` defaulting to the live goals, as a project that has no other goal folders would. */
const resolve = (action: OwnerTargetAction, arg: string | undefined, live: RunState[], owned: ReadonlySet<string> = new Set(), all: ReadonlySet<string> = known(...live.map((r) => r.slug))) =>
  resolveOwnerTarget({ action, arg, live, owned, known: all })

function ambiguous(target: OwnerTarget) {
  if (!("refusal" in target) || target.refusal !== "ambiguous") throw new Error(`expected a refusal, got ${JSON.stringify(target)}`)
  return target
}

describe("owner target: the slug the owner names (T194)", () => {
  test("a named goal is the target and the slug leaves the argument: /goal rebase <slug> <commit>", () => {
    const [demo, second] = [goal("demo", "running"), goal("second", "needs_review")]
    expect(resolve("rebase", "second abc123", [demo, second])).toEqual({ state: second, arg: "abc123" })
    // "/goal rebase <slug>" alone rebases that goal to HEAD; before T194 the slug was read as the commit ref.
    expect(resolve("rebase", "second", [demo, second])).toEqual({ state: second, arg: undefined })
  })

  test("a verdict names its criterion first: the slug is the second token and never leaks into a reason", () => {
    const [demo, second] = [goal("demo", "running"), goal("second", "needs_review")]
    expect(resolve("approve", "C3 second", [demo, second])).toEqual({ state: second, arg: "C3" })
    expect(resolve("reject", "C3 second needs a real file", [demo, second])).toEqual({ state: second, arg: "C3 needs a real file" })
  })

  test("a leading token is a slug only when it names a known goal: /goal rebase <commit> and /goal bless <path> keep their argument", () => {
    const [demo, waiting] = [goal("demo", "running"), goal("prog", "needs_review")]
    // no known goal is named, so nothing is a slug: the token stays with the action
    expect(ambiguous(resolve("rebase", "abc1234", [demo, waiting], new Set(), known("demo", "prog"))).waiting).toEqual([waiting])
    expect(ambiguous(resolve("bless", "oracle.txt", [demo, waiting], new Set(), known("demo", "prog"))).waiting).toEqual([waiting])
    // once the goal is inferable, the same command acts on it with the argument intact
    expect(resolve("bless", "oracle.txt", [demo, waiting], mine("prog"))).toEqual({ state: waiting, arg: "oracle.txt" })
    // …and from a session with no stake the owner names the goal: /goal bless <slug> <path> <sha>
    expect(resolve("bless", "prog oracle.txt abc123", [demo, waiting], new Set())).toEqual({ state: waiting, arg: "oracle.txt abc123" })
  })

  test("a goal that is known but not live is named and refused, never re-pointed at another goal", () => {
    const demo = goal("demo", "running")
    expect(resolve("rebase", "old", [demo], new Set(), known("demo", "old"))).toEqual({ refusal: "not-live", slug: "old" })
  })
})

describe("owner target: the goal this session owns (T194 AC2)", () => {
  const demo = goal("demo", "running")
  const other = goal("other", "running")

  test("with no bound run and exactly one owned goal that needs the owner, it acts on that goal while others are live", () => {
    const prog = goal("prog", "needs_review")
    expect(resolve("rebase", undefined, [demo, other, prog], mine("prog"))).toEqual({ state: prog, arg: undefined })
  })

  test("every stopped status only the owner can move counts as needing the owner", () => {
    for (const status of ["paused", "blocked", "needs_review", "budget_limited", "backstop_limited"] as const) expect(needsOwner(goal("prog", status))).toBe(true)
    for (const status of ["running", "waiting", "verifying", "complete", "aborted", "failed", "superseded"] as const) expect(needsOwner(goal("prog", status))).toBe(false)
  })

  test("an owned goal that is still working is not picked while the owner's silence is unresolved", () => {
    const prog = goal("prog", "running")
    expect(resolve("pause", undefined, [demo, other, prog], mine("prog"))).toMatchObject({ refusal: "ambiguous", owned: [prog], waiting: [] })
  })

  test("two owned goals needing the owner stay ambiguous and name exactly those two", () => {
    const [a, b] = [goal("a", "needs_review"), goal("b", "blocked")]
    expect(resolve("rebase", undefined, [demo, other, a, b], mine("a", "b"))).toMatchObject({ refusal: "ambiguous", owned: [a, b], waiting: [] })
  })

  test("the T049 fallback is unchanged: a project with one live goal is acted on from any session", () => {
    expect(resolve("pause", undefined, [demo], new Set())).toEqual({ state: demo, arg: undefined })
  })
})

describe("owner target: the refusal when it is still ambiguous (T194 AC3)", () => {
  const demo = goal("demo", "running")
  const [prog, stuck] = [goal("prog", "needs_review"), goal("stuck", "blocked")]

  test("a session with no recorded stake is shown only the goals waiting on the owner, each with its exact command, and why none was picked", () => {
    const target = ambiguous(resolve("rebase", undefined, [demo, prog, stuck], new Set()))
    expect(target.waiting).toEqual([prog, stuck])
    const text = ownerTargetRefusal("rebase", target.owned, target.waiting, 3)
    expect(text).toContain("this session has no recorded stake in these goals")
    expect(text).toContain("prog (needs_review)")
    expect(text).toContain("stuck (blocked)")
    expect(text).not.toContain("demo")
    expect(text).toContain("/goal rebase prog · /goal rebase stuck")
  })

  test("a session with a stake is shown only its own candidates, never goals it has no record for", () => {
    const target = ambiguous(resolve("approve", undefined, [demo, prog, stuck], mine("prog", "stuck")))
    expect(target.owned).toEqual([prog, stuck])
    const text = ownerTargetRefusal("approve", target.owned, target.waiting, 3)
    expect(text).toContain("recorded stake in 2 live goals")
    expect(text).toContain("/goal approve <C#> prog · /goal approve <C#> stuck")
    expect(text).not.toContain("demo")
  })

  test("with nothing waiting on the owner the refusal lists no goals at all", () => {
    const target = ambiguous(resolve("pause", undefined, [demo, goal("other", "running")], new Set()))
    const text = ownerTargetRefusal("pause", target.owned, target.waiting, 2)
    expect(text).toContain("no recorded stake in the 2 live goals")
    expect(text).toContain("/goal pause <slug>")
    expect(text).not.toContain("demo")
  })

  test("every exact command is in the form the parser reads", () => {
    // the old advice "/goal approve <slug> <C#>" read the slug as the criterion
    expect(ownerTargetCommand("approve", "demo")).toBe("/goal approve <C#> demo")
    expect(ownerTargetCommand("reject", "demo")).toBe("/goal reject <C#> demo")
    expect(ownerTargetCommand("rebase", "demo")).toBe("/goal rebase demo")
    expect(ownerTargetCommand("bless", "demo")).toBe("/goal bless demo <protected path> [commit]")
  })
})
