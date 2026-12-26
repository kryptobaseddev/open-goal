import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import type { Witnessed } from "../../src/engine/lineage-store"
import { initialRun, type RunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

// T398: `cleo-goal children` end to end, with OCGOAL_LINEAGE pointed at a temp file (never the user's real store).
const BIN = join(import.meta.dir, "../../cli/ocg.ts")
const CONTRACT = (slug: string) =>
  `schema: goal/v1\nid: ${slug}\ntitle: Goal ${slug}\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: f}\nbudget: {turns: 100}\n`
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLEO_|CLAUDE|CODEX_|KIMI_|OCGOAL_|OPENCODE_)/.test(k)))

function project() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "og-children-")))
  return { root, store: new Store(root) }
}
/** A goal run on disk, with a ledger that records its start and, when complete, its completion. */
function seed(store: Store, slug: string, runId: string, sessionID: string, status: RunState["status"], extra: Partial<RunState> = {}, completeEvent = status === "complete"): RunState {
  mkdirSync(store.dir(slug), { recursive: true })
  writeFileSync(store.contractPath(slug), CONTRACT(slug))
  const parsed = parseContract(CONTRACT(slug), { slug })
  const run = Object.assign(initialRun(parsed.contract!, { sessionID, runId, lock: parsed.lock, now: 1000 }), { status, ...extra })
  store.writeRun(run, { replace: true })
  store.ledger(slug, { type: "start", runId, sessionID })
  if (completeEvent) store.ledger(slug, { type: "complete", turn: 1 })
  return run
}
const row = (slug: string, runId: string, sessionID: string, over: Partial<Witnessed> = {}): Witnessed => ({ slug, runId, sessionID, witnessedAt: 2000, witnessedBy: 1, ...over })
function lineageFile(projects: Record<string, Witnessed[]>): string {
  const path = join(mkdtempSync(join(tmpdir(), "og-children-store-")), "goal-lineage.json")
  const byGoal = (rows: Witnessed[]) => {
    const runs: Record<string, Record<string, Witnessed>> = {}
    for (const w of rows) runs[w.slug] = { ...runs[w.slug], [w.runId]: w }
    return runs
  }
  const data = { version: 1, projects: Object.fromEntries(Object.entries(projects).map(([p, rows]) => [p, { updatedAt: 1, runs: byGoal(rows) }])) }
  writeFileSync(path, JSON.stringify(data))
  return path
}
const children = (root: string, lineage: string, args: string[]) => {
  const r = spawnSync("bun", [BIN, "children", ...args], { cwd: root, encoding: "utf8", env: { ...clean, OCGOAL_LINEAGE: lineage } })
  const lines = r.stdout.trim().split("\n").filter(Boolean)
  expect(lines).toHaveLength(1)
  return { code: r.status, body: JSON.parse(lines[0]!) as Record<string, any>, stderr: r.stderr }
}

test("T398: two complete workers in two projects pass; --min=5 does not silently become 1", () => {
  const a = project()
  const b = project()
  seed(a.store, "lead", "rL", "L", "running")
  seed(a.store, "w1", "r1", "S1", "complete", { parentSessionID: "L", parentRun: { id: "rL", source: "local" } })
  seed(b.store, "w2", "r2", "S2", "complete", { parentSessionID: "L", parentRun: { id: "rL", source: "local" } })
  const lineage = lineageFile({ [a.root]: [row("lead", "rL", "L"), row("w1", "r1", "S1", { parentSessionID: "L", parentRun: { id: "rL", source: "local" } })], [b.root]: [row("w2", "r2", "S2", { parentSessionID: "L", parentRun: { id: "rL", source: "local" } })] })
  const ok = children(a.root, lineage, ["lead", "--min", "2"])
  expect(ok.code).toBe(0)
  expect(ok.body).toMatchObject({ ok: true, lead: "lead", runId: "rL", total: 2, complete: 2 })
  expect(ok.body.children.map((c: any) => c.project.name)).toEqual([basename(a.root), basename(b.root)])
  expect(JSON.stringify(ok.body)).not.toContain(a.root)
  const five = children(a.root, lineage, ["lead", "--min=5"])
  expect(five.code).toBe(1)
  expect(five.body).toMatchObject({ ok: false, code: "E_CHILDREN_INCOMPLETE", min: 5 })
  const bad = children(a.root, lineage, ["lead", "--min", "0x2"])
  expect(bad.code).toBe(2)
  expect(bad.body).toMatchObject({ ok: false, code: "E_USAGE" })
  expect(children(a.root, lineage, ["lead", "extra"]).body.code).toBe("E_USAGE")
  expect(children(a.root, lineage, ["nosuch"]).body).toMatchObject({ ok: false, code: "E_LEAD_NOT_FOUND" })
})

test("T398 M-A: ocg start refuses --parent-run without --parent, or naming a run the parent does not drive; a real one passes the check", () => {
  const a = project()
  seed(a.store, "lead", "rL", "L", "running")
  seed(a.store, "done", "rD", "L", "complete")
  const lineage = lineageFile({ [a.root]: [row("lead", "rL", "L"), row("done", "rD", "L")] })
  const start = (args: string[]) => {
    const r = spawnSync("bun", [BIN, "start", "w", "--session", "S-w", "--json", ...args], { cwd: a.root, encoding: "utf8", env: { ...clean, OCGOAL_LINEAGE: lineage, CLEO_HOOK_PROVIDER: "claude" } })
    return { code: r.status, body: JSON.parse(r.stdout.trim().split("\n").at(-1) || "{}") as Record<string, any> }
  }
  for (const args of [["--parent-run", "rL"], ["--parent", "L", "--parent-run", "nope"], ["--parent", "L", "--parent-run", "rD"], ["--parent", "X", "--parent-run=rL"]]) {
    const r = start(args)
    expect(r.code).toBe(2)
    expect(r.body).toMatchObject({ ok: false, code: "E_USAGE" })
  }
  // A running goal the parent drives passes the check; this start then stops at admission (w has no contract).
  expect(start(["--parent", "L", "--parent-run", "rL"]).body.code).toBe("E_CONTRACT")
})

test("T398 M1/M2: a corrupt, missing or unknown-version store answers E_LINEAGE_UNREADABLE even with --min 0, and is never moved aside", () => {
  const a = project()
  seed(a.store, "lead", "rL", "L", "running")
  const dir = mkdtempSync(join(tmpdir(), "og-children-store-"))
  const path = join(dir, "goal-lineage.json")
  for (const text of ['{"version":1,"projects":{"', "", '{"version":2,"projects":{}}', '{"version":1,"projects":[]}', '{"version":1,"projects":{"/x":null}}']) {
    writeFileSync(path, text)
    const r = children(a.root, path, ["lead", "--min", "0"])
    expect(r.code).toBe(1)
    expect(r.body).toMatchObject({ ok: false, code: "E_LINEAGE_UNREADABLE" })
    expect(readFileSync(path, "utf8")).toBe(text)
    expect(readdirSync(dir)).toEqual(["goal-lineage.json"])
  }
  expect(children(a.root, join(dir, "absent.json"), ["lead", "--min", "0"]).body).toMatchObject({ ok: false, code: "E_LINEAGE_UNREADABLE" })
})

test("T398 H1: one session that ran lead A then lead B: B does not inherit A's workers", () => {
  const a = project()
  seed(a.store, "leada", "rA", "L", "complete")
  seed(a.store, "leadb", "rB", "L", "running", { createdAt: 3000 })
  seed(a.store, "w1", "r1", "S1", "complete", { parentSessionID: "L", parentRun: { id: "rA", source: "local" } })
  seed(a.store, "w2", "r2", "S2", "complete", { parentSessionID: "L", parentRun: { id: "rA", source: "local" } })
  const lineage = lineageFile({ [a.root]: [row("leada", "rA", "L"), row("leadb", "rB", "L"), row("w1", "r1", "S1", { parentSessionID: "L", parentRun: { id: "rA", source: "local" } }), row("w2", "r2", "S2", { parentSessionID: "L", parentRun: { id: "rA", source: "local" } })] })
  expect(children(a.root, lineage, ["leada", "--min", "2"]).code).toBe(0)
  const b = children(a.root, lineage, ["leadb", "--min", "2"])
  expect(b.code).toBe(1)
  expect(b.body).toMatchObject({ ok: false, total: 0 })
})

test("T398 H2: a lead handed off from L to L2 still sees the running worker L launched", () => {
  const a = project()
  seed(a.store, "lead", "rL", "L2", "running", { workers: ["L"], handoff: { fromSessionID: "L", toSessionID: "L2" } })
  seed(a.store, "w1", "r1", "S1", "running", { parentSessionID: "L" })
  seed(a.store, "w2", "r2", "S2", "complete", { parentSessionID: "L2" })
  const lineage = lineageFile({ [a.root]: [row("lead", "rL", "L2", { workers: ["L"], handoff: { fromSessionID: "L", toSessionID: "L2" } }), row("w1", "r1", "S1", { parentSessionID: "L" }), row("w2", "r2", "S2", { parentSessionID: "L2" })] })
  const r = children(a.root, lineage, ["lead"])
  expect(r.code).toBe(1)
  expect(r.body.total).toBe(2)
  expect(r.body.missing.join("\n")).toContain("w1")
})

test("T398 H3: a copied run folder and a complete status with no completion in the ledger both fail", () => {
  const a = project()
  seed(a.store, "lead", "rL", "L", "running")
  seed(a.store, "w1", "r1", "S1", "complete", { parentRun: { id: "rL", source: "local" }, parentSessionID: "L" })
  mkdirSync(a.store.dir("w3"), { recursive: true })
  cpSync(a.store.dir("w1"), a.store.dir("w3"), { recursive: true })
  const copied = lineageFile({ [a.root]: [row("w1", "r1", "S1", { parentSessionID: "L", parentRun: { id: "rL", source: "local" } }), row("w3", "r1", "S1", { parentSessionID: "L", parentRun: { id: "rL", source: "local" } })] })
  const r = children(a.root, copied, ["lead", "--min", "2"])
  expect(r.code).toBe(1)
  expect(r.body.total).toBe(1)
  seed(a.store, "w4", "r4", "S4", "complete", { parentRun: { id: "rL", source: "local" }, parentSessionID: "L" }, false)
  const noEvent = children(a.root, lineageFile({ [a.root]: [row("w4", "r4", "S4", { parentSessionID: "L", parentRun: { id: "rL", source: "local" } })] }), ["lead"])
  expect(noEvent.code).toBe(1)
  expect(noEvent.body.missing.join("\n")).toContain("ledger records no completion")
})

test("T398 M3: a worker's fresh-start continuation counts, read where its run lives while a newer run of the slug is live", () => {
  const a = project()
  seed(a.store, "lead", "rL", "L", "running")
  seed(a.store, "wz", "r2", "W2", "complete", { parentSessionID: "W1", handoff: { fromSessionID: "W1", toSessionID: "W2" } })
  a.store.archive("wz")
  seed(a.store, "wz", "r9", "X", "running", { parentSessionID: "OTHER" })
  const lineage = lineageFile({
    [a.root]: [
      row("wz", "r1", "W1", { parentSessionID: "L", parentRun: { id: "rL", source: "local" }, witnessedAt: 2000 }),
      row("wz", "r2", "W2", { parentSessionID: "W1", handoff: { fromSessionID: "W1", toSessionID: "W2" }, witnessedAt: 2100 }),
      row("wz", "r9", "X", { parentSessionID: "OTHER", witnessedAt: 2200 }),
    ],
  })
  const r = children(a.root, lineage, ["lead"])
  expect(r.code).toBe(0)
  expect(r.body.children[0]).toMatchObject({ slug: "wz", runId: "r2", status: "complete", complete: true })
})
