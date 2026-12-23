import { describe, expect, test } from "bun:test"
import { actRefusal, goalLineage, isParentAct, parentOf, spawnedSessions, standingOf, workerSessions, type Standing } from "../../src/engine/authority"
import type { RunState } from "../../src/engine/state"

// T207 — separation of duties. Each owner rule is pinned here; the wiring on a
// real host is test/host/parent-acts.test.ts.

const run = (slug: string, sessionID: string, extra: Partial<RunState> = {}) => ({ slug, runId: `r-${slug}`, sessionID, ...extra }) as RunState

// L (a lead outside any goal) launches G1 fresh: worker W1, parent L.
// W1 launches G2 fresh: worker W2. W2 launches G3 fresh: worker W3.
const G1 = run("g1", "W1", { parentSessionID: "L", handoff: { fromSessionID: "L", toSessionID: "W1" } })
const G2 = run("g2", "W2", { parentSessionID: "W1", handoff: { fromSessionID: "W1", toSessionID: "W2" } })
const G3 = run("g3", "W3", { parentSessionID: "W2", handoff: { fromSessionID: "W2", toSessionID: "W3" } })
const RUNS = [G1, G2, G3]
const standing = (target: RunState, ...chain: string[]) => standingOf(goalLineage(target, RUNS), chain)
const refuse = (action: string, s: Standing, extra: Record<string, unknown> = {}) => actRefusal({ action, standing: s, slug: "g2", parent: "W1", ...extra })

describe("the parent is only what the host recorded (coordinator correction)", () => {
  test("a parent equal to the run's own session, or any of its workers, is no parent", () => {
    expect(parentOf(run("a", "S", { parentSessionID: "S" }))).toBeUndefined()
    expect(parentOf(run("a", "S", { parentSessionID: "OLD", workers: ["OLD"] }))).toBeUndefined()
    expect(parentOf(run("a", "S", { parentSessionID: "P", handoff: { fromSessionID: "P", toSessionID: "P" } }))).toBeUndefined()
    expect(parentOf(G2)).toBe("W1")
  })

  test("the acting session that runs the goal is the worker even when recorded as its parent", () => {
    const self = run("self", "S", { parentSessionID: "S" })
    expect(standingOf(goalLineage(self, [self]), ["S"])).toBe("worker")
  })

  test("every session that ran the goal stays its worker after an attach", () => {
    expect([...workerSessions(run("a", "NOW", { workers: ["BEFORE"] }))].sort()).toEqual(["BEFORE", "NOW"])
  })
})

describe("rule 1: lineage covers ancestors, descendants and the worker", () => {
  test("g2's lineage", () => {
    const l = goalLineage(G2, RUNS)
    expect([...l.workers]).toEqual(["W2"])
    expect([...l.descendants]).toEqual(["W3"])
    expect([...l.ancestors].sort()).toEqual(["L", "W1"])
    expect(l.parent).toBe("W1")
  })

  test("standing: worker, subagent of the worker, descendant, parent, ancestor, outside", () => {
    expect(standing(G2, "W2")).toBe("worker")
    expect(standing(G2, "sub", "W2")).toBe("worker")
    expect(standing(G2, "W3")).toBe("descendant")
    expect(standing(G2, "sub", "W3")).toBe("descendant")
    expect(standing(G2, "W1")).toBe("parent")
    expect(standing(G2, "sub", "W1")).toBe("ancestor")
    expect(standing(G2, "L")).toBe("ancestor")
    expect(standing(G2, "OWNER")).toBe("outside")
  })
})

describe("rule 2: no lineage session makes a protected change; outside sessions always may", () => {
  test("bless: the parent, ancestors, worker and descendants are all refused", () => {
    for (const s of ["parent", "ancestor", "worker", "descendant"] as const) expect(refuse("bless", s, { protectedChange: true })).toBeTruthy()
    expect(refuse("bless", "parent", { protectedChange: true })).toContain("covers a protected change")
  })

  test("rebase: only a range touching a protected path is refused to the parent", () => {
    expect(refuse("rebase", "parent", { protectedChange: false })).toBeUndefined()
    expect(refuse("rebase", "parent", { protectedChange: true })).toContain("covers a protected change")
    expect(refuse("rebase", "ancestor", { protectedChange: true })).toBeTruthy()
  })

  test("a session outside the lineage may always act, and every refusal names who can", () => {
    expect(refuse("bless", "outside", { protectedChange: true })).toBeUndefined()
    expect(refuse("rebase", "outside", { protectedChange: true })).toBeUndefined()
    expect(refuse("approve", "outside", { criterionKind: "file" })).toBeUndefined()
    for (const s of ["parent", "worker"] as const) expect(refuse("bless", s, { protectedChange: true })).toContain("The owner's session, or a lead outside this goal's lineage, can")
  })
})

describe("rule 3: kind:human sign-off belongs to the parent side, never the worker side", () => {
  test("the parent may approve and reject a kind:human criterion", () => {
    expect(refuse("approve", "parent", { criterionKind: "human" })).toBeUndefined()
    expect(refuse("reject", "parent", { criterionKind: "human" })).toBeUndefined()
  })

  test("no lineage session decides a host or verifier criterion (AC3)", () => {
    expect(refuse("approve", "parent", { criterionKind: "file" })).toContain("only the host or the independent verifier")
    expect(refuse("approve", "ancestor", { criterionKind: "verifier" })).toContain("only the host or the independent verifier")
    expect(refuse("reject", "parent", { criterionKind: "command" })).toContain("only the host or the independent verifier")
  })

  test("the worker and its descendants are refused all four acts, whatever the facts", () => {
    for (const s of ["worker", "descendant"] as const)
      for (const action of ["bless", "approve", "reject", "rebase"])
        expect(refuse(action, s, { criterionKind: "human", protectedChange: false })).toContain("separation of duties")
  })

  test("non-judging acts are never refused here", () => {
    for (const action of ["pause", "resume", "verify", "abort"]) expect(refuse(action, "worker")).toBeUndefined()
  })
})

describe("Q2: the parent and leads above it execute lifecycle acts directly", () => {
  test("abort and archive are parent acts; attach is not", () => {
    for (const a of ["pause", "resume", "verify", "abort", "archive", "rebase", "bless", "approve", "reject"]) expect(isParentAct(a)).toBe(true)
    expect(isParentAct("attach")).toBe(false)
  })
})

describe("rule 4: the facts decide for every tool and RPC act (typed composer commands stay the owner's, see the host tests)", () => {
  test("the refusal depends only on the facts, so typed, RPC and tool calls agree", () => {
    const facts = { action: "bless", standing: "worker" as const, slug: "g2", parent: "W1", protectedChange: true }
    expect(actRefusal(facts)).toBe(actRefusal({ ...facts }))
    expect(actRefusal(facts)).toContain("/goal bless … g2")
  })
})

describe("rule 5: a worker-spawned child cannot be used to bless the worker's own goal", () => {
  test("W2 is g3's parent, but g3's worker W3 stands below g2 and is refused", () => {
    expect(standing(G3, "W2")).toBe("parent")
    const s = standing(G2, "W3")
    expect(s).toBe("descendant")
    expect(refuse("bless", s, { protectedChange: true })).toContain("was spawned below")
    expect(refuse("approve", s, { criterionKind: "human" })).toContain("was spawned below")
    expect(refuse("bless", standing(G2, "W2"), { protectedChange: true })).toContain("runs")
  })

  test("as g3's parent, W2 signs off only g3's kind:human criteria and never blesses", () => {
    const s = standing(G3, "W2")
    expect(actRefusal({ action: "approve", standing: s, slug: "g3", criterionKind: "human" })).toBeUndefined()
    expect(actRefusal({ action: "approve", standing: s, slug: "g3", criterionKind: "file" })).toBeTruthy()
    expect(actRefusal({ action: "bless", standing: s, slug: "g3", protectedChange: true })).toBeTruthy()
  })
})

// T297 review round 2 — a plain subagent the worker spawned never ran a goal, so no run record names it and the
// lineage above cannot see it. The host's session list can: every session whose parentID chain reaches the lineage.
describe("T297: every session spawned below the lineage is found from the host's session list", () => {
  const SESSIONS = [
    { id: "W2" },
    { id: "L" },
    { id: "W1", parentID: "L" },
    { id: "sub-a", parentID: "W2" }, // a subagent of the worker that never ran a goal
    { id: "sub-a-1", parentID: "sub-a" },
    { id: "sub-a-1-x", parentID: "sub-a-1" }, // three levels below the worker
    { id: "sub-b", parentID: "W2" },
    { id: "verifier", parentID: "sub-b" },
    { id: "STRANGER" },
    { id: "stranger-child", parentID: "STRANGER" },
    { id: "cycle-1", parentID: "cycle-2" },
    { id: "cycle-2", parentID: "cycle-1" },
    { id: "cycle-child", parentID: "cycle-1" },
    { id: "", parentID: "W2" },
    { id: "null-parent", parentID: null },
  ]
  const sorted = (ids: string[]) => [...ids].sort()
  const BELOW_W2 = ["W2", "sub-a", "sub-a-1", "sub-a-1-x", "sub-b", "verifier"]

  test("the worker, its subagents and everything they spawned, however deep", () => {
    expect(sorted(spawnedSessions(["W2"], SESSIONS))).toEqual(BELOW_W2)
    expect(sorted(spawnedSessions(["W2", "L", "W1"], SESSIONS))).toEqual(["L", "W1", ...BELOW_W2].sort())
    expect(sorted(spawnedSessions(["L"], SESSIONS))).toEqual(["L", "W1"]) // down from an ancestor too
  })

  test("a session outside the lineage's spawn tree stays out, even as a child of a stranger", () => {
    const barred = spawnedSessions(["W2"], SESSIONS)
    expect(barred).not.toContain("STRANGER")
    expect(barred).not.toContain("stranger-child")
    expect(barred).not.toContain("cycle-1")
  })

  test("no roots, a blank root, an empty list, an unknown root, a parent cycle, and a root already inside the tree", () => {
    expect(spawnedSessions([], SESSIONS)).toEqual([])
    expect(spawnedSessions([""], SESSIONS)).toEqual([])
    expect(spawnedSessions(["W2"], [])).toEqual(["W2"])
    expect(spawnedSessions(["nobody"], SESSIONS)).toEqual(["nobody"])
    expect(sorted(spawnedSessions(["cycle-1"], SESSIONS))).toEqual(["cycle-1", "cycle-2", "cycle-child"])
    expect(sorted(spawnedSessions(["W2", "sub-a"], SESSIONS))).toEqual(BELOW_W2)
  })
})
