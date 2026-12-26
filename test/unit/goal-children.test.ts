import { expect, test } from "bun:test"
import { childrenOf } from "../../src/cli/children"
import type { LineageData, Witnessed } from "../../src/engine/lineage-store"
import type { RunState } from "../../src/engine/state"

const seen = (slug: string, runId: string, sessionID: string, parentSessionID?: string, witnessedAt = 1): Witnessed =>
  ({ slug, runId, sessionID, ...(parentSessionID ? { parentSessionID } : {}), witnessedAt, witnessedBy: 1 })
const lineage = (projects: Record<string, Witnessed[]>): LineageData => ({
  version: 1,
  projects: Object.fromEntries(Object.entries(projects).map(([p, runs]) => [p, { updatedAt: 1, runs: runs.reduce<Record<string, Record<string, Witnessed>>>((acc, w) => ((acc[w.slug] ??= {})[w.runId] = w, acc), {}) }])),
})
const runs = (states: Record<string, Partial<RunState>>) => (_project: string, slug: string, runId: string) => {
  const s = states[slug]
  return s && s.runId === runId ? ({ slug, harness: { name: "codex" }, sessionID: "w", ...s } as RunState) : undefined
}

test("T398: a lead with every worker goal complete passes, across projects", () => {
  const data = lineage({ "/a": [seen("lead", "r0", "L"), seen("w1", "r1", "S1", "L")], "/b": [seen("w2", "r2", "S2", "L")] })
  const r = childrenOf({ slug: "lead", sessionID: "L" }, data, runs({ w1: { runId: "r1", status: "complete" }, w2: { runId: "r2", status: "complete" } }), 2)
  expect(r.ok).toBe(true)
  expect(r.total).toBe(2)
  expect(r.children.map((c) => c.slug)).toEqual(["w1", "w2"])
})

test("T398: one worker not complete, a missing run, or too few workers fails with a reason each", () => {
  const data = lineage({ "/a": [seen("w1", "r1", "S1", "L"), seen("w2", "r2", "S2", "L"), seen("other", "r3", "S3", "X")] })
  const r = childrenOf({ slug: "lead", sessionID: "L" }, data, runs({ w1: { runId: "r1", status: "needs_review" } }), 3)
  expect(r.ok).toBe(false)
  expect(r.total).toBe(2)
  expect(r.missing.join("\n")).toContain("at least 3 required")
  expect(r.missing.join("\n")).toContain("w1 is needs_review")
  expect(r.missing.join("\n")).toContain("w2 (/a): its run r2 cannot be read")
})

test("T398: the newest run of a worker goal counts, and the lead's own session is never its own child", () => {
  const data = lineage({ "/a": [seen("w1", "old", "S1", "L", 1), seen("w1", "new", "S1", "L", 2), seen("self", "rs", "L", "L")] })
  const r = childrenOf({ slug: "lead", sessionID: "L" }, data, runs({ w1: { runId: "new", status: "complete" } }))
  expect(r.ok).toBe(true)
  expect(r.children).toHaveLength(1)
  expect(r.children[0]!.runId).toBe("new")
})

test("T398: no workers recorded with --min 0 passes; with the default min 1 it fails", () => {
  const data = lineage({})
  expect(childrenOf({ slug: "lead", sessionID: "L" }, data, runs({}), 0).ok).toBe(true)
  expect(childrenOf({ slug: "lead", sessionID: "L" }, data, runs({})).ok).toBe(false)
})
