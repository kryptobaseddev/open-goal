import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CHILDREN_CAP, childrenOf, parseChildrenArgs, projectLabel, type LeadRun } from "../../src/cli/children"
import { LineageStore, type LineageData, type Witnessed } from "../../src/engine/lineage-store"
import { ledgerCompletes, leadSessions, parentRunAmong, parentRunInLineage, type FoundRun } from "../../src/engine/parent-run"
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

test("T398: workers matched by parentRunId pass across projects; projects print as a hash and a folder name, never a path", () => {
  const data = lineage({ "/a": [seen("lead", "rL", "L"), seen("w1", "r1", "S-w1", { parentSessionID: "L", parentRunId: "rL" })], "/b/proj": [seen("w2", "r2", "S-w2", { parentSessionID: "L", parentRunId: "rL" })] })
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
      seen("w1", "r1", "S-w1", { parentSessionID: "L", parentRunId: "rA" }),
      seen("w2", "r2", "S-w2", { parentSessionID: "L", parentRunId: "rA" }),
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
  const noEvent = childrenOf(lead(), lineage({ "/a": [seen("w1", "r1", "S-w1", { parentRunId: "rL" })] }), reader({ "/a/w1/r1": { ledger: [{ type: "start", runId: "r1" }] } }))
  expect(noEvent.ok).toBe(false)
  expect(noEvent.missing.join("\n")).toContain("ledger records no completion")
  // A completion of an earlier run of the goal is not this run's.
  const earlier = childrenOf(lead(), lineage({ "/a": [seen("w1", "r1", "S-w1", { parentRunId: "rL" })] }), reader({ "/a/w1/r1": { ledger: [{ type: "start", runId: "r0" }, { type: "complete" }, { type: "start", runId: "r1" }] } }))
  expect(earlier.ok).toBe(false)
  // A copied folder: w1's run.json under w3, witnessed with w1's runId.
  const copied = childrenOf(lead(), lineage({ "/a": [seen("w1", "r1", "S-w1", { parentRunId: "rL" }), seen("w3", "r1", "S-w1", { parentRunId: "rL" })] }), reader({ "/a/w1/r1": {}, "/a/w3/r1": { slug: "w1" } }), 2)
  expect(copied.ok).toBe(false)
  expect(copied.total).toBe(1)
  expect(copied.missing.join("\n")).toContain('names goal "w1"')
  const session = childrenOf(lead(), lineage({ "/a": [seen("w1", "r1", "S-w1", { parentRunId: "rL" })] }), reader({ "/a/w1/r1": { sessionID: "someone-else" } }))
  expect(session.ok).toBe(false)
  // A forged status with no ledger fails; a status string is sanitized.
  const forged = childrenOf(lead(), lineage({ "/a": [seen("w1", "r1", "S-w1", { parentRunId: "rL" })] }), reader({ "/a/w1/r1": { status: "done\u001b[2J" as never, ledger: [] } }))
  expect(forged.children[0]!.status).toBe("invalid")
  expect(forged.missing.join("")).not.toContain("\u001b")
})

test("T398 M3: a worker's fresh-start continuation is followed, and the run matching the lineage row is read", () => {
  const data = lineage({
    "/a": [
      seen("wz", "r1", "W1", { parentSessionID: "L", parentRunId: "rL", witnessedAt: 10 }),
      seen("wz", "r2", "W2", { parentSessionID: "W1", handoff: { fromSessionID: "W1", toSessionID: "W2" }, witnessedAt: 20 }),
      seen("wz", "r9", "X", { parentSessionID: "OTHER", parentRunId: "rOther", witnessedAt: 30 }), // a newer run of the slug, not this lead's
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
  const rows = Array.from({ length: CHILDREN_CAP + 50 }, (_, i) => seen(`w${i}`, `r${i}`, `S-w${i}`, { parentRunId: "rL" }))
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

test("T398: a parent session resolves to its one running goal, here or machine-wide; a terminal or ambiguous one resolves to none", () => {
  const run = (slug: string, runId: string, sessionID: string, status: RunState["status"], over: Partial<RunState> = {}) => ({ slug, runId, sessionID, status, ...over }) as RunState
  expect(parentRunAmong("L", [run("lead", "rL", "L", "running"), run("done", "rD", "L", "complete")], "w1")).toBe("rL")
  expect(parentRunAmong("L", [run("lead", "rL", "X", "running", { workers: ["L"] })], "w1")).toBe("rL")
  expect(parentRunAmong("L", [run("a", "rA", "L", "running"), run("b", "rB", "L", "running")], "w1")).toBeUndefined()
  expect(parentRunAmong("ses_c", [run("lead", "rL", "L", "running", { provenance: { actor: "ses_c" } })], "w1")).toBe("rL")
  const data = lineage({ "/b": [seen("lead", "rL", "L"), seen("old", "rO", "L")] })
  const states: Record<string, RunState> = { lead: run("lead", "rL", "L", "running"), old: run("old", "rO", "L", "complete") }
  expect(parentRunInLineage("L", data, (_p, slug) => states[slug])).toBe("rL")
  expect(ledgerCompletes([{ type: "start", runId: "r1" }, { type: "complete" }, { type: "start", runId: "r2" }], "r1")).toBe(true)
  expect(ledgerCompletes([{ type: "start", runId: "r1" }, { type: "complete", runId: "r0" }], "r1")).toBe(false)
})
