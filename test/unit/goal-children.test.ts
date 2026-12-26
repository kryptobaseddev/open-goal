import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CHILDREN_CAP, childrenOf, parseChildrenArgs, projectLabel, type LeadRun } from "../../src/cli/children"
import { LineageStore, type LineageData, type Witnessed } from "../../src/engine/lineage-store"
import { ledgerCompletes, leadSessions, resolveParentRun, runsDrivenInLineage, type FoundRun } from "../../src/engine/parent-run"
import type { RunState } from "../../src/engine/state"

const seen = (slug: string, runId: string, sessionID: string, over: Partial<Witnessed> = {}): Witnessed => ({ slug, runId, sessionID, witnessedAt: 10, witnessedBy: 1, ...over })
const byGoal = (rows: Witnessed[]) => {
  const runs: Record<string, Record<string, Witnessed>> = {}
  for (const w of rows) runs[w.slug] = { ...runs[w.slug], [w.runId]: w }
  return runs
}
const lineage = (projects: Record<string, Witnessed[]>): LineageData => ({ version: 1, projects: Object.fromEntries(Object.entries(projects).map(([p, rows]) => [p, { updatedAt: 1, runs: byGoal(rows) }])) })
const lead = (over: Partial<LeadRun> = {}): LeadRun => ({ project: "/a", slug: "lead", runId: "rL", sessionID: "L", createdAt: 5, ...over })
/** A reader over runs keyed project/slug/runId; complete runs get a ledger that records their completion unless told otherwise. */
const reader = (runs: Record<string, Partial<RunState> & { ledger?: Array<Record<string, unknown>> }>) => (project: string, slug: string, runId: string): FoundRun | undefined => {
  const r = runs[`${project}/${slug}/${runId}`]
  if (!r) return undefined
  const { ledger, ...run } = r
  return { run: { slug, runId, sessionID: `S-${slug}`, harness: { name: "codex" }, status: "complete", ...run } as RunState, ledger: ledger ?? [{ type: "start", runId }, { type: "complete", turn: 3 }], archived: false }
}

test("T398: workers matched by parentRun pass across projects; projects print as a hash and a folder name, never a path", () => {
  const data = lineage({ "/a": [seen("lead", "rL", "L"), seen("w1", "r1", "S-w1", { parentSessionID: "L", parentRun: { id: "rL", source: "local" } })], "/b/proj": [seen("w2", "r2", "S-w2", { parentSessionID: "L", parentRun: { id: "rL", source: "local" } })] })
  const r = childrenOf(lead(), data, reader({ "/a/w1/r1": {}, "/b/proj/w2/r2": {} }), 2)
  expect(r).toMatchObject({ ok: true, total: 2, complete: 2, missing: [] })
  expect(r.code).toBeUndefined()
  expect(r.children.map((c) => c.slug)).toEqual(["w1", "w2"])
  expect(r.children[1]!.project).toEqual(projectLabel("/b/proj"))
  expect(r.children[1]!.project.name).toBe("proj")
  expect(JSON.stringify(r)).not.toContain("/b/proj")
})

test("T398 H1: a session that ran lead A and then lead B: A's workers are not B's, and an old legacy worker does not block B", () => {
  const data = lineage({
    "/a": [
      seen("w1", "r1", "S-w1", { parentSessionID: "L", parentRun: { id: "rA", source: "local" } }),
      seen("w2", "r2", "S-w2", { parentSessionID: "L", parentRun: { id: "rA", source: "local" } }),
      seen("old", "r3", "S-old", { parentSessionID: "L", witnessedAt: 4 }), // legacy, before B started, and aborted
    ],
  })
  const runs = reader({ "/a/w1/r1": {}, "/a/w2/r2": {}, "/a/old/r3": { status: "aborted" } })
  const b = childrenOf(lead({ slug: "leadb", runId: "rB", createdAt: 5 }), data, runs, 2)
  expect(b.ok).toBe(false)
  expect(b.total).toBe(0)
  expect(b.missing[0]).toContain("at least 2 required")
  const a = childrenOf(lead({ slug: "leada", runId: "rA", createdAt: 1 }), data, runs, 2)
  expect(a.ok).toBe(false) // the legacy aborted worker, witnessed after A started, is A's
  expect(a.missing.join("\n")).toContain("old")
})

test("T398 H2: a lead handed off (workers [L], handoff L->L2) still sees the worker its old session launched", () => {
  const data = lineage({ "/a": [seen("w1", "r1", "S-w1", { parentSessionID: "L" }), seen("w2", "r2", "S-w2", { parentSessionID: "L2" })] })
  const r = childrenOf(lead({ sessionID: "L2", workers: ["L"], handoff: { fromSessionID: "L", toSessionID: "L2" } }), data, reader({ "/a/w1/r1": { status: "running" }, "/a/w2/r2": {} }))
  expect(r.ok).toBe(false)
  expect(r.total).toBe(2)
  expect(r.missing).toContain(`w1 (a#${projectLabel("/a").id}) is running`)
})

test("T398 H3: complete needs the ledger's completion of that run, the witnessed goal and session, and counts a runId once", () => {
  const noEvent = childrenOf(lead(), lineage({ "/a": [seen("w1", "r1", "S-w1", { parentRun: { id: "rL", source: "local" } })] }), reader({ "/a/w1/r1": { ledger: [{ type: "start", runId: "r1" }] } }))
  expect(noEvent.ok).toBe(false)
  expect(noEvent.missing.join("\n")).toContain("ledger records no completion")
  // A completion of an earlier run of the goal is not this run's.
  const earlier = childrenOf(lead(), lineage({ "/a": [seen("w1", "r1", "S-w1", { parentRun: { id: "rL", source: "local" } })] }), reader({ "/a/w1/r1": { ledger: [{ type: "start", runId: "r0" }, { type: "complete" }, { type: "start", runId: "r1" }] } }))
  expect(earlier.ok).toBe(false)
  // A copied folder: w1's run.json under w3, witnessed with w1's runId.
  const copied = childrenOf(lead(), lineage({ "/a": [seen("w1", "r1", "S-w1", { parentRun: { id: "rL", source: "local" } }), seen("w3", "r1", "S-w1", { parentRun: { id: "rL", source: "local" } })] }), reader({ "/a/w1/r1": {}, "/a/w3/r1": { slug: "w1" } }), 2)
  expect(copied.ok).toBe(false)
  expect(copied.total).toBe(1)
  expect(copied.missing.join("\n")).toContain('names goal "w1"')
  const session = childrenOf(lead(), lineage({ "/a": [seen("w1", "r1", "S-w1", { parentRun: { id: "rL", source: "local" } })] }), reader({ "/a/w1/r1": { sessionID: "someone-else" } }))
  expect(session.ok).toBe(false)
  // A forged status with no ledger fails; a status string is sanitized.
  const forged = childrenOf(lead(), lineage({ "/a": [seen("w1", "r1", "S-w1", { parentRun: { id: "rL", source: "local" } })] }), reader({ "/a/w1/r1": { status: "done\u001b[2J" as never, ledger: [] } }))
  expect(forged.children[0]!.status).toBe("invalid")
  expect(forged.missing.join("")).not.toContain("\u001b")
})

test("T398 M3: a worker's fresh-start continuation is followed, and the run matching the lineage row is read", () => {
  const data = lineage({
    "/a": [
      seen("wz", "r1", "W1", { parentSessionID: "L", parentRun: { id: "rL", source: "local" }, witnessedAt: 10 }),
      seen("wz", "r2", "W2", { parentSessionID: "W1", handoff: { fromSessionID: "W1", toSessionID: "W2" }, witnessedAt: 20 }),
      seen("wz", "r9", "X", { parentSessionID: "OTHER", parentRun: { id: "rOther", source: "local" }, witnessedAt: 30 }), // a newer run of the slug, not this lead's
    ],
  })
  const r = childrenOf(lead(), data, reader({ "/a/wz/r2": { sessionID: "W2" } }))
  expect(r.ok).toBe(true)
  expect(r.children).toHaveLength(1)
  expect(r.children[0]!.runId).toBe("r2")
})

test("T398 M4: a worker that recorded the lead's CLEO session (ses_) as parent is the lead's", () => {
  const data = lineage({ "/a": [seen("w1", "r1", "S-w1", { parentSessionID: "ses_cleo1" })] })
  const r = childrenOf(lead({ provenance: { actor: "ses_cleo1" } }), data, reader({ "/a/w1/r1": {} }))
  expect(r.ok).toBe(true)
  expect(leadSessions({ slug: "x", runId: "r", sessionID: "S", provenance: { actor: "not-cleo" } }).has("not-cleo")).toBe(false)
})

test("T398: the report is capped at CHILDREN_CAP children with truncated set", () => {
  const rows = Array.from({ length: CHILDREN_CAP + 50 }, (_, i) => seen(`w${i}`, `r${i}`, `S-w${i}`, { parentRun: { id: "rL", source: "local" } }))
  const runs = Object.fromEntries(rows.map((w) => [`/a/${w.slug}/${w.runId}`, {}]))
  const r = childrenOf(lead(), lineage({ "/a": rows }), reader(runs), 1)
  expect(r.ok).toBe(true)
  expect(r.total).toBe(CHILDREN_CAP + 50)
  expect(r.children).toHaveLength(CHILDREN_CAP)
  expect(r.truncated).toBe(true)
})

test("T398 H4: --min is a plain non-negative integer given once, in either form; extra positionals and unknown flags are refused", () => {
  expect(parseChildrenArgs(["lead", "--min=5"])).toEqual({ ok: true, slug: "lead", min: 5 })
  expect(parseChildrenArgs(["--min", "0", "lead"])).toEqual({ ok: true, slug: "lead", min: 0 })
  expect(parseChildrenArgs(["lead"])).toEqual({ ok: true, slug: "lead", min: 1 })
  expect(parseChildrenArgs(["123"])).toEqual({ ok: true, slug: "123", min: 1 })
  for (const bad of [["lead", "--min", ""], ["lead", "--min"], ["lead", "--min", "0x2"], ["lead", "--min=-1"], ["lead", "--min", "2", "--min", "3"], ["lead", "extra"], ["lead", "--max", "2"], [], ["Bad_Slug"], ["lead", "--min", "1.5"]])
    expect(parseChildrenArgs(bad).ok).toBe(false)
})

test("T398 M1/M2: inspect() reads without renaming or writing, and names why a store cannot be used", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-children-lineage-"))
  const path = join(dir, "goal-lineage.json")
  const store = new LineageStore(path, () => {})
  expect(store.inspect()).toMatchObject({ ok: false, reason: expect.stringContaining("does not exist") })
  for (const [text, why] of [
    ['{"version":1,"projects":{', "not JSON"],
    ["", "not JSON"],
    ['{"version":2,"projects":{}}', "version 2"],
    ['{"version":1,"projects":[]}', "no projects object"],
    ['{"version":1,"projects":{"/x":null}}', "project entry"],
  ] as const) {
    writeFileSync(path, text)
    expect(store.inspect()).toMatchObject({ ok: false, reason: expect.stringContaining(why) })
    expect(readFileSync(path, "utf8")).toBe(text)
    expect(readdirSync(dir)).toEqual(["goal-lineage.json"])
  }
  writeFileSync(path, JSON.stringify({ version: 1, projects: { "/x": { updatedAt: 1, runs: { w1: { r1: seen("w1", "r1", "S"), r2: { slug: "w1", runId: "r2" } } } } } }))
  const read = store.inspect()
  expect(read.ok).toBe(true)
  if (read.ok) {
    expect(read.torn).toBe(1)
    expect(Object.keys(read.data.projects["/x"]!.runs.w1!)).toEqual(["r1"])
  }
  expect(existsSync(`${path}.lock`)).toBe(false)
})

test("T398: a parent session resolves to its one running goal, here or machine-wide; several is ambiguous, none is none; a named run is checked", () => {
  const run = (slug: string, runId: string, sessionID: string, status: RunState["status"], over: Partial<RunState> = {}) => ({ slug, runId, sessionID, status, ...over }) as RunState
  const none = () => [] as RunState[]
  expect(resolveParentRun("L", [run("lead", "rL", "L", "running"), run("done", "rD", "L", "complete")], none, "w1")).toEqual({ ok: true, parentRun: { id: "rL", source: "local" } })
  expect(resolveParentRun("L2", [run("lead", "rL", "X", "running", { handoff: { fromSessionID: "X", toSessionID: "L2" } })], none, "w1")).toEqual({ ok: true, parentRun: { id: "rL", source: "local" } })
  expect(resolveParentRun("L", [run("lead", "rL", "X", "running", { workers: ["L"] })], none, "w1")).toEqual({ ok: true, parentRun: { id: "rL", source: "local" } })
  // H-A: two running goals the session drives: recorded as ambiguous with no id, never a guess
  expect(resolveParentRun("L", [run("lead1", "rL1", "L", "running"), run("lead2", "rL2", "X", "running", { workers: ["L"] })], none, "w1")).toEqual({ ok: true, parentRun: { id: null, source: "ambiguous" } })
  // R2: the lead's own running workers, started with the lead's ses_ id as parent and actor, are its children, not candidates
  const kids = [1, 2, 3].map((n) => run(`w${n}`, `r${n}`, `S${n}`, "running", { parentSessionID: "ses_L", provenance: { actor: "ses_L" } }))
  const ses = run("lead", "rL", "hL", "running", { provenance: { actor: "ses_L" } })
  expect(resolveParentRun("ses_L", [ses, ...kids], none, "w4")).toEqual({ ok: true, parentRun: { id: "rL", source: "local" } })
  // and a run pointing at a candidate by parentRun (or at its session) is a child, wherever its parentSessionID points
  expect(resolveParentRun("ses_L", [ses, run("n", "rN", "hN", "running", { parentRun: { id: "rL", source: "flag" }, provenance: { actor: "ses_L" } })], none, "w4")).toEqual({ ok: true, parentRun: { id: "rL", source: "local" } })
  expect(resolveParentRun("ses_L", [ses, run("n", "rN", "hN", "running", { parentSessionID: "hL", provenance: { actor: "ses_L" } })], none, "w4")).toEqual({ ok: true, parentRun: { id: "rL", source: "local" } })
  // R2: a worker's inherited ses_ actor never makes it a later worker's lead (lead H started in-process, no actor)
  const hostLead = run("lead", "rL", "H", "running")
  const earlier = run("w1", "rW", "C1", "running", { parentSessionID: "H", parentRun: { id: "rL", source: "local" }, provenance: { actor: "ses_X" } })
  expect(resolveParentRun("ses_X", [hostLead, earlier], none, "w2")).toEqual({ ok: true, parentRun: { id: null, source: "none" } })
  // recursion: a mid-level lead L1, itself a child of L0, still leads the workers its host session H1 starts
  const l0 = run("l0", "rL0", "H0", "running")
  const l1 = run("l1", "rL1", "H1", "running", { parentSessionID: "H0", parentRun: { id: "rL0", source: "local" }, provenance: { actor: "ses_X" } })
  expect(resolveParentRun("H1", [l0, l1], none, "w")).toEqual({ ok: true, parentRun: { id: "rL1", source: "local" } })
  const kids1 = lineage({ "/b": [seen("l1", "rL1", "H1", { parentSessionID: "H0", parentRun: { id: "rL0", source: "local" } })] })
  expect(runsDrivenInLineage("H1", kids1, () => l1).map((r) => r.runId)).toEqual(["rL1"])
  expect(runsDrivenInLineage("ses_X", kids1, () => l1).map((r) => r.runId)).toEqual([])
  expect(resolveParentRun("L", [], none, "w1")).toEqual({ ok: true, parentRun: { id: null, source: "none" } })
  expect(resolveParentRun("ses_c", [run("lead", "rL", "L", "running", { provenance: { actor: "ses_c" } })], none, "w1")).toMatchObject({ parentRun: { id: "rL" } })
  expect(resolveParentRun("L", [], () => [run("far", "rF", "L", "running")], "w1")).toEqual({ ok: true, parentRun: { id: "rF", source: "lineage" } })
  // N2: a local goal never shadows a lead elsewhere: judged together, two candidates are ambiguous
  expect(resolveParentRun("L", [run("side", "rS", "L", "running")], () => [run("lead", "rL", "L", "running")], "w")).toEqual({ ok: true, parentRun: { id: null, source: "ambiguous" } })
  // a local run seen again machine-wide is one candidate; the starting slug's own run is never one (named or not)
  expect(resolveParentRun("L", [run("lead", "rL", "L", "running")], () => [run("lead", "rL", "L", "running")], "w")).toEqual({ ok: true, parentRun: { id: "rL", source: "local" } })
  expect(resolveParentRun("S-w", [run("w", "r0", "S-w", "running")], () => [run("w", "r0", "S-w", "running")], "w", "r0").ok).toBe(false)
  // M-A: --parent-run must be a running goal the parent drives, here or on the machine
  expect(resolveParentRun("L", [run("lead", "rL", "L", "running")], none, "w1", "rL")).toEqual({ ok: true, parentRun: { id: "rL", source: "flag" } })
  expect(resolveParentRun("L", [], () => [run("far", "rF", "L", "running")], "w1", "rF")).toEqual({ ok: true, parentRun: { id: "rF", source: "flag" } })
  const refused: Array<[RunState[], string]> = [[[], "nope"], [[run("done", "rD", "L", "complete")], "rD"], [[run("other", "rO", "X", "running")], "rO"]]
  for (const [local, named] of refused) expect(resolveParentRun("L", local, none, "w1", named).ok).toBe(false)
  // Item 4: the machine-wide port honours the handoff's from-session and target and a CLEO ses_ actor, never S's own children
  const data = lineage({ "/b": [seen("lead", "rL", "L2", { handoff: { fromSessionID: "L", toSessionID: "L2" } }), seen("old", "rO", "L")] })
  const states: Record<string, RunState> = {
    lead: run("lead", "rL", "L2", "running", { handoff: { fromSessionID: "L", toSessionID: "L2" }, provenance: { actor: "ses_c" } }),
    old: run("old", "rO", "L", "complete"),
  }
  expect(runsDrivenInLineage("L2", data, (_p, slug) => states[slug]).map((r) => r.runId)).toEqual(["rL"])
  expect(runsDrivenInLineage("L", data, (_p, slug) => states[slug]).map((r) => r.runId)).toEqual(["rL"])
  const kidRow = lineage({ "/b": [seen("kid", "rK", "S1", { parentSessionID: "L", workers: ["L"] })] })
  expect(runsDrivenInLineage("L", kidRow, () => run("kid", "rK", "S1", "running", { parentSessionID: "L", workers: ["L"] })).map((r) => r.runId)).toEqual([])
  expect(runsDrivenInLineage("ses_c", data, (_p, slug) => states[slug]).map((r) => r.runId)).toEqual(["rL"])
  expect(ledgerCompletes([{ type: "start", runId: "r1" }, { type: "complete" }, { type: "start", runId: "r2" }], "r1")).toBe(true)
  expect(ledgerCompletes([{ type: "start", runId: "r1" }, { type: "complete", runId: "r0" }], "r1")).toBe(false)
})

test("T398 H-A: a worker whose start was ambiguous (or found none) belongs to no lead; only a legacy row falls back to sessions", () => {
  for (const source of ["ambiguous", "none"] as const) {
    const data = lineage({ "/a": [seen("w", "r1", "S-w", { parentSessionID: "L", parentRun: { id: null, source }, witnessedAt: 50 })] })
    const one = childrenOf(lead({ slug: "lead1", runId: "rL1" }), data, reader({ "/a/w/r1": {} }))
    const two = childrenOf(lead({ slug: "lead2", runId: "rL2", sessionID: "X", workers: ["L"], createdAt: 6 }), data, reader({ "/a/w/r1": {} }))
    expect([one.total, two.total]).toEqual([0, 0])
  }
})

test("T398 M-B: a lead continued by a fresh start (handoff L->L2) still sees workers of its earlier run", () => {
  const data = lineage({
    "/a": [
      seen("lead", "rL0", "L", { witnessedAt: 5 }),
      seen("lead", "rL1", "L2", { handoff: { fromSessionID: "L", toSessionID: "L2" }, parentSessionID: "L", parentRun: { id: null, source: "none" }, witnessedAt: 30 }),
      seen("w", "r1", "S-w", { parentSessionID: "L", parentRun: { id: "rL0", source: "local" }, witnessedAt: 20 }),
      seen("v", "r2", "S-v", { parentSessionID: "L2", parentRun: { id: "rL1", source: "local" }, witnessedAt: 40 }),
    ],
  })
  const r = childrenOf(lead({ runId: "rL1", sessionID: "L2", handoff: { fromSessionID: "L", toSessionID: "L2" }, createdAt: 25 }), data, reader({ "/a/w/r1": {}, "/a/v/r2": {} }), 2)
  expect(r).toMatchObject({ ok: true, total: 2, complete: 2 })
  // An unrelated earlier run of the lead's slug (another lead's, named by id elsewhere) is not part of the chain.
  const other = lineage({ "/a": [seen("lead", "rX", "X", { witnessedAt: 1 }), seen("w", "r1", "S-w", { parentRun: { id: "rX", source: "local" } })] })
  expect(childrenOf(lead(), other, reader({ "/a/w/r1": {} })).total).toBe(0)
})

test("T398 N3: a later witness without parentRun keeps the stored one and the first sighting; a legacy row defers to its start line", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-children-n3-"))
  const store = new LineageStore(join(dir, "goal-lineage.json"), () => {})
  expect(store.witness("/a", seen("w", "r1", "S-w", { parentSessionID: "L", parentRun: { id: null, source: "ambiguous" }, witnessedAt: 100 }))).toBe(true)
  expect(store.witness("/a", seen("w", "r1", "S-w", { parentSessionID: "L", workers: ["S-w2"], witnessedAt: 200 }))).toBe(true)
  const read = store.inspect()
  if (!read.ok) throw new Error(read.reason)
  const row = read.data.projects["/a"]!.runs.w!.r1!
  expect(row).toMatchObject({ parentRun: { id: null, source: "ambiguous" }, firstWitnessedAt: 100, witnessedAt: 200, workers: ["S-w2"] })
  expect(childrenOf(lead({ createdAt: 150 }), read.data, reader({ "/a/w/r1": {} })).total).toBe(0)
  // a row stripped by an older writer (no parentRun, fresh witnessedAt): the run's own start line still names its lead run
  const stripped = lineage({ "/a": [seen("w", "r1", "S-w", { parentSessionID: "L", witnessedAt: 500 })] })
  const startSays = (id: string | null) => reader({ "/a/w/r1": { ledger: [{ type: "start", runId: "r1", parentRun: { id, source: id ? "local" : "ambiguous" } }, { type: "complete" }] } })
  expect(childrenOf(lead(), stripped, startSays(null)).total).toBe(0)
  expect(childrenOf(lead(), stripped, startSays("rOther")).total).toBe(0)
  expect(childrenOf(lead(), stripped, startSays("rL")).total).toBe(1)
  // the legacy window reads the first sighting, not the last write
  const late = lineage({ "/a": [seen("w", "r1", "S-w", { parentSessionID: "L", firstWitnessedAt: 1, witnessedAt: 500 })] })
  expect(childrenOf(lead({ createdAt: 5 }), late, reader({ "/a/w/r1": {} })).total).toBe(0)
})

test("T398 N1: a lead's fresh start inherits its previous run's lead run; another lead the session works gets no child, and the lead keeps its workers", () => {
  const rows = [
    seen("lead1", "rL0", "L", { witnessedAt: 5 }),
    seen("lead1", "rL1", "L2", { parentSessionID: "L", handoff: { fromSessionID: "L", toSessionID: "L2" }, parentRun: { id: null, source: "none" }, witnessedAt: 30 }),
    seen("lead2", "rB", "X", { workers: ["L"], witnessedAt: 4 }),
    seen("w", "r1", "S-w", { parentSessionID: "L", parentRun: { id: "rL0", source: "flag" }, witnessedAt: 10 }),
  ]
  const rd = reader({ "/a/lead1/rL1": { sessionID: "L2" }, "/a/w/r1": {} })
  expect(childrenOf(lead({ slug: "lead2", runId: "rB", sessionID: "X", workers: ["L"], createdAt: 4 }), lineage({ "/a": rows }), rd).total).toBe(0)
  const a = childrenOf(lead({ slug: "lead1", runId: "rL1", sessionID: "L2", parentSessionID: "L", handoff: { fromSessionID: "L", toSessionID: "L2" }, createdAt: 30 }), lineage({ "/a": rows }), rd)
  expect(a).toMatchObject({ ok: true, total: 1 })
  // a worker of rL0 that inherited a lead run of its own (lead1 is itself a worker of rRoot) still chains through the handoff
  const nested = rows.map((r) => (r.slug === "lead1" ? { ...r, parentRun: { id: "rRoot", source: "local" as const } } : r))
  expect(childrenOf(lead({ slug: "lead1", runId: "rL1", sessionID: "L2", handoff: { fromSessionID: "L", toSessionID: "L2" }, createdAt: 30 }), lineage({ "/a": nested }), rd).total).toBe(1)
})
