import { expect, test } from "bun:test"
import { join } from "node:path"
import { goalHost, ledger, newSession, run, script, waitStatus } from "./goal.helpers"
import { until } from "./harness"

// T367: after a confirmed budget amendment of a budget_limited run, the amend resumes the run when the
// amended limit lifts the hold; an amendment that leaves the limit spent keeps it held. The next turn drives it.

const SLUG = "held-budget"
const goal = (turns: number, title = "held budget") => `schema: goal/v1
id: ${SLUG}
title: ${title}
intent: {verbatim: prove the marker}
outcome: marker.txt exists
non_goals: [other files]
criteria:
  - id: C1
    statement: marker.txt SHALL exist
    check: {kind: file, path: marker.txt}
plan:
  - {id: S1, title: write marker.txt, proves: [C1]}
budget: {turns: ${turns}}
`

test("a confirmed budget amendment resumes a budget_limited run and the next turn drives it (T367 AC1)", async () => {
  // The amend confirm may land while the wrap-up turn is still busy: the next turn after the budget stop is then a
  // normal continuation rather than a `resume` admission, so park on the first turn after the wrap-up turn either way.
  let wrapupSeen = false
  const host = await goalHost(
    script((_req, turn) => {
      if (turn.trigger.includes("goal budget reached")) wrapupSeen = true
      if (wrapupSeen && turn.trigger.startsWith("↻ goal turn") && turn.results === 0)
        return { toolCalls: [{ name: "goal_wait", args: { seconds: 60, reason: "parked after budget amend" } }] }
      return { text: "thinking" }
    }),
    { [`.opencode/goals/${SLUG}/goal.yaml`]: goal(2) },
  )
  try {
    const sessionID = await newSession(host)
    await host.client.session.command({ sessionID, name: "goal", text: `start ${SLUG}` } as any)
    const stopped = await waitStatus(host, ["budget_limited"], 90000, SLUG)
    expect(stopped.status).toBe("budget_limited")
    expect(stopped.turn).toBeGreaterThanOrEqual(2)

    // An amendment that changes the title but leaves the turn limit spent keeps the run held.
    await Bun.write(join(host.project, `.opencode/goals/${SLUG}/goal.yaml`), goal(2, "held budget, renamed"))
    await host.client.session.command({ sessionID, name: "goal", text: "amend confirm" } as any)
    const held = await until(async () => {
      const state = await run(host, SLUG)
      return state.lock !== stopped.lock ? state : undefined
    }, 20000)
    expect(held.status).toBe("budget_limited")
    expect(held.turn).toBe(stopped.turn)

    // Raising the budget and confirming resumes it in the same act, and the next turn is driven and parks on goal_wait.
    await Bun.write(join(host.project, `.opencode/goals/${SLUG}/goal.yaml`), goal(10, "held budget, raised"))
    await host.client.session.command({ sessionID, name: "goal", text: "amend confirm" } as any)
    const parked = await waitStatus(host, ["waiting"], 60000, SLUG)
    expect(parked.lock).not.toBe(held.lock)
    expect(parked.status).toBe("waiting")
    expect(parked.turn).toBeGreaterThan(held.turn)
    const events = await ledger(host, SLUG)
    const resumedAt = events.findIndex((e) => e.type === "resumed" && e.by === "owner amendment")
    expect(resumedAt).toBeGreaterThanOrEqual(0)
    expect(events[resumedAt]).toMatchObject({ type: "resumed", by: "owner amendment", lock: parked.lock })
    expect(events.slice(resumedAt + 1).some((e) => e.type === "admit" && ["resume", "continue", "recovery"].includes(String(e.kind)))).toBe(true)
  } finally {
    await host.stop()
  }
}, 180000)
