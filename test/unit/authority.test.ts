import { describe, expect, test } from "bun:test"
import { actRefusal, goalLineage, HOST_LIST_DEADLINE_MS, isParentAct, listHostSessions, parentOf, spawnedSessions, standingOf, workerSessions, type SessionLink, type Standing } from "../../src/engine/authority"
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

// T297 review round 3 — the host's session list fails closed: a list that is missing, throws, rejects on a later
// page, returns a malformed page or never settles is incomplete, and so is one that hides a cross-directory subagent.
describe("T297: listHostSessions says whether the host's list is whole", () => {
  const ROOT = "/repo"
  const WORKER = "ses_worker"
  /** A host list answering from `byDir` (directory -> sessions; "" is the unfiltered listing), `size` per page. */
  const pagedHost = (byDir: Record<string, SessionLink[]>, size = 2, calls: Record<string, unknown>[] = []) => ({
    calls,
    list: async (query: Record<string, unknown>) => {
      calls.push(query)
      const all = byDir[typeof query.directory === "string" ? query.directory : ""] ?? []
      const from = Number(query.cursor ?? 0)
      const page = all.slice(from, from + size)
      return { data: page, cursor: { next: from + size < all.length ? String(from + size) : undefined } }
    },
  })
  const TREE: SessionLink[] = [{ id: WORKER }, { id: "sub", parentID: WORKER }, { id: "deep", parentID: "sub" }, { id: "other" }]

  test("a whole list, paged to the end, in this directory and unfiltered, is complete", async () => {
    const host = pagedHost({ [ROOT]: TREE, "": TREE })
    const listed = await listHostSessions(host, ROOT, WORKER)
    expect(listed.complete).toBe(true)
    expect(listed.sessions.map((s) => s.id).sort()).toEqual(["deep", "other", "sub", WORKER].sort())
    expect(host.calls.filter((q) => q.directory === ROOT)).toHaveLength(2) // two pages of two
  })

  test("a host with no session.list is incomplete", async () => {
    for (const session of [undefined, null, {}, { list: "not a function" }]) expect(await listHostSessions(session, ROOT, WORKER)).toEqual({ sessions: [], complete: false, why: "the host's session surface has no list" })
  })

  test("a list that throws, or rejects, is incomplete", async () => {
    const throwing = { list: () => { throw new Error("boom") } }
    expect(await listHostSessions(throwing, ROOT, WORKER)).toMatchObject({ complete: false, why: expect.stringContaining("failed: boom") })
    const rejecting = { list: async () => { throw new Error("503") } }
    expect(await listHostSessions(rejecting, ROOT, WORKER)).toMatchObject({ complete: false, why: expect.stringContaining("failed: 503") })
  })

  test("a later page that rejects is incomplete: the pages before it are not trusted as the whole list", async () => {
    const host = pagedHost({ [ROOT]: TREE, "": TREE })
    const list = host.list
    const failing = { list: async (query: Record<string, unknown>) => (query.cursor ? Promise.reject(new Error("page 2 lost")) : list(query)) }
    const listed = await listHostSessions(failing, ROOT, WORKER)
    expect(listed).toMatchObject({ complete: false, sessions: [], why: expect.stringContaining("page 2 lost") })
  })

  test("a malformed page or entry is incomplete", async () => {
    for (const page of [{ data: "nope" }, null, { data: [{ parentID: WORKER }] }, { data: [{ id: WORKER }, { id: "sub", parentID: 7 }] }]) {
      expect(await listHostSessions({ list: async () => page }, ROOT, WORKER)).toMatchObject({ complete: false, why: expect.stringContaining("failed") })
    }
  })

  test("a list that never settles is cut at the deadline and incomplete (default 2 s)", async () => {
    expect(HOST_LIST_DEADLINE_MS).toBe(2000)
    const started = Date.now()
    const listed = await listHostSessions({ list: () => new Promise(() => {}) }, ROOT, WORKER, 50)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(listed).toEqual({ sessions: [], complete: false, why: "the host's session list did not settle within 50 ms" })
    // a later page that hangs is cut the same way
    const host = pagedHost({ [ROOT]: TREE, "": TREE })
    const list = host.list
    const hangsLater = { list: (query: Record<string, unknown>) => (query.cursor ? new Promise(() => {}) : list(query)) }
    expect(await listHostSessions(hangsLater, ROOT, WORKER, 50)).toMatchObject({ complete: false, why: expect.stringContaining("did not settle") })
  })

  test("T297 AC6: a list that settles only after its deadline is incomplete, even when a busy loop held the timer back", async () => {
    // Each page answers at once, but the loop is then blocked synchronously past the deadline: the timer cannot fire,
    // and the read's continuations run before the due timer does.
    const pages = pagedHost({ [ROOT]: TREE, "": TREE })
    const busy = { list: async (query: Record<string, unknown>) => { const page = await pages.list(query); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); return page } }
    expect(await listHostSessions(busy, ROOT, WORKER, 10)).toEqual({ sessions: [], complete: false, why: "the host's session list did not settle within 10 ms" })
    // So no deadline is too small to hold: 0 keeps the list incomplete on a host whose list always answers.
    expect(await listHostSessions(pages, ROOT, WORKER, 0)).toEqual({ sessions: [], complete: false, why: "the host's session list did not settle within 0 ms" })
    // The same pages under the deadline are whole.
    expect(await listHostSessions(pages, ROOT, WORKER, 5000)).toMatchObject({ complete: true })
  })

  test("cross-directory: the worker is in this directory's list, its subagent is filed under another; the unfiltered list finds it", async () => {
    const here: SessionLink[] = [{ id: WORKER }, { id: "other" }]
    const everywhere: SessionLink[] = [...here, { id: "sub", parentID: WORKER }, { id: "deep", parentID: "sub" }]
    const listed = await listHostSessions(pagedHost({ [ROOT]: here, "": everywhere }), ROOT, WORKER)
    expect(listed.complete).toBe(true)
    expect(spawnedSessions([WORKER], listed.sessions).sort()).toEqual(["deep", "sub", WORKER].sort())
    // and when the unfiltered listing fails the list is incomplete, never this directory's alone
    const here_only = pagedHost({ [ROOT]: here })
    const list = here_only.list
    const unfilteredFails = { list: async (query: Record<string, unknown>) => (query.directory === undefined ? Promise.reject(new Error("unfiltered refused")) : list(query)) }
    expect(await listHostSessions(unfilteredFails, ROOT, WORKER)).toMatchObject({ complete: false, why: expect.stringContaining("unfiltered refused") })
  })

  test("a list that does not name the worker's own session is incomplete", async () => {
    expect(await listHostSessions(pagedHost({ [ROOT]: [{ id: "other" }], "": [{ id: "other" }] }), ROOT, WORKER)).toMatchObject({ complete: false, why: `the host's list does not name the worker's own session ${WORKER}` })
  })
})
