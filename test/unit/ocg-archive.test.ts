import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun, type RunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

const BIN = join(import.meta.dir, "../../cli/ocg.ts")
const CONTRACT = (slug: string) =>
  `schema: goal/v1\nid: ${slug}\ntitle: Goal ${slug}\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: f}\nbudget: {turns: 100}\n`

function project(status: RunState["status"]) {
  const root = mkdtempSync(join(tmpdir(), "ocg-archive-"))
  const store = new Store(root)
  mkdirSync(store.dir("demo"), { recursive: true })
  writeFileSync(store.contractPath("demo"), CONTRACT("demo"))
  const parsed = parseContract(CONTRACT("demo"), { slug: "demo" })
  const run = initialRun(parsed.contract!, { sessionID: "s1", runId: "r1", lock: parsed.lock, now: 1000 })
  run.status = status
  store.writeRun(run)
  return { root, store, registry: join(root, "registry.json") }
}
const archive = (root: string, registry: string, slug = "demo") =>
  spawnSync("bun", [BIN, "archive", slug], { cwd: root, encoding: "utf8", env: { ...process.env, OCGOAL_REGISTRY: registry } })

test("T396: cleo-goal archive moves a stopped goal into the archive with its ledger, receipt and registry entry", () => {
  const { root, store, registry } = project("needs_review")
  const before = store.dir("demo")
  const r = archive(root, registry)
  expect(r.status).toBe(0)
  expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, slug: "demo", from: "needs_review", runId: "r1" })
  expect(existsSync(before)).toBe(false)
  const archived = store.locate("demo", { archived: true })
  expect(existsSync(join(archived, "run.json"))).toBe(true)
  expect(readFileSync(join(archived, "ledger.jsonl"), "utf8")).toContain('"type":"archived"')
  const entries = Object.values(JSON.parse(readFileSync(registry, "utf8")).projects) as Array<{ goals: Record<string, { archived?: boolean }> }>
  expect(entries[0]!.goals.demo!.archived).toBe(true)
  expect(new Store(root).slugs()).not.toContain("demo")
})

for (const status of ["running", "verifying"] as const)
  test(`T396: cleo-goal archive refuses a ${status} run and changes nothing`, () => {
    const { root, store, registry } = project(status)
    const r = archive(root, registry)
    expect(r.status).toBe(1)
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, slug: "demo" })
    expect(existsSync(join(store.dir("demo"), "run.json"))).toBe(true)
    expect(existsSync(registry)).toBe(false)
  })

test("T396: cleo-goal archive refuses an unknown goal", () => {
  const { root, registry } = project("complete")
  const r = archive(root, registry, "nope")
  expect(r.status).toBe(1)
  expect(JSON.parse(r.stdout).ok).toBe(false)
})
