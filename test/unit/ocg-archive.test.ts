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

function seed(store: Store, slug: string, status: RunState["status"], extra: Partial<RunState> = {}): RunState {
  mkdirSync(store.dir(slug), { recursive: true })
  writeFileSync(store.contractPath(slug), CONTRACT(slug))
  const parsed = parseContract(CONTRACT(slug), { slug })
  const run = initialRun(parsed.contract!, { sessionID: `s-${slug}`, runId: `r-${slug}`, lock: parsed.lock, now: 1000 })
  Object.assign(run, { status, ...extra })
  store.writeRun(run)
  return run
}
function project() {
  const root = mkdtempSync(join(tmpdir(), "ocg-archive-"))
  return { root, store: new Store(root), registry: join(root, "registry.json") }
}
// No harness session variable of the test runner reaches the bin unless a test sets one.
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLEO_|CLAUDE|CODEX_|KIMI_|OCGOAL_)/.test(k)))
const archive = (root: string, registry: string, args: string[], env: Record<string, string> = {}) => {
  const r = spawnSync("bun", [BIN, "archive", ...args], { cwd: root, encoding: "utf8", env: { ...clean, OCGOAL_REGISTRY: registry, ...env } })
  return { code: r.status, body: JSON.parse(r.stdout || "{}") as Record<string, unknown>, stderr: r.stderr }
}

test("T396: a finished goal archives with its ledger, an archived receipt and the registry entry; a repeat is a no-op", () => {
  const { root, store, registry } = project()
  seed(store, "demo", "complete")
  const r = archive(root, registry, ["demo"])
  expect(r.code).toBe(0)
  expect(r.body).toMatchObject({ ok: true, slug: "demo", from: "complete", runId: "r-demo" })
  expect(existsSync(store.dir("demo"))).toBe(false)
  const archived = store.archivedPath("demo")
  expect(readFileSync(join(archived, "ledger.jsonl"), "utf8")).toContain('"type":"archived"')
  const projects = Object.values(JSON.parse(readFileSync(registry, "utf8")).projects) as Array<{ goals: Record<string, { archived?: boolean; status: string }> }>
  expect(projects[0]!.goals.demo).toMatchObject({ archived: true, status: "complete" })
  expect(archive(root, registry, ["demo"]).body).toMatchObject({ ok: true, already: true })
})

for (const status of ["needs_review", "paused", "blocked", "budget_limited"] as const)
  test(`T396: a ${status} goal is refused without --abort, and with it is aborted then archived as one audited transition`, () => {
    const { root, store, registry } = project()
    seed(store, "demo", status)
    const refused = archive(root, registry, ["demo"])
    expect(refused.code).toBe(1)
    expect(String(refused.body.reason)).toContain("--abort")
    expect(existsSync(join(store.dir("demo"), "run.json"))).toBe(true)
    const r = archive(root, registry, ["demo", "--abort"])
    expect(r.code).toBe(0)
    expect(r.body).toMatchObject({ ok: true, from: status, status: "aborted" })
    const ledger = readFileSync(join(store.archivedPath("demo"), "ledger.jsonl"), "utf8")
    expect(ledger).toContain('"type":"aborted"')
    expect(ledger).toContain('"type":"archived"')
    expect(store.readRun("demo", { archived: true })!.status).toBe("aborted")
  })

for (const status of ["running", "waiting", "verifying"] as const)
  test(`T396: a ${status} goal is refused even with --abort, and nothing changes`, () => {
    const { root, store, registry } = project()
    seed(store, "demo", status)
    const r = archive(root, registry, ["demo", "--abort"])
    expect(r.code).toBe(1)
    expect(store.readRun("demo")!.status).toBe(status)
    expect(existsSync(registry)).toBe(false)
  })

test("T396: the goal's own worker session cannot archive it", () => {
  const { root, store, registry } = project()
  seed(store, "demo", "needs_review")
  const r = archive(root, registry, ["demo", "--abort"], { CLEO_HOOK_PROVIDER: "claude", CLAUDE_CODE_SESSION_ID: "s-demo" })
  expect(r.code).toBe(1)
  expect(String(r.body.reason)).toContain("own session")
  expect(store.readRun("demo")!.status).toBe("needs_review")
})

test("T396: a goal with a live child goal is refused", () => {
  const { root, store, registry } = project()
  seed(store, "lead", "complete")
  seed(store, "child", "running", { parentSessionID: "s-lead" })
  const r = archive(root, registry, ["lead"])
  expect(r.code).toBe(1)
  expect(String(r.body.reason)).toContain("child")
})

test("T396: an existing archive of the same slug is refused before anything is written", () => {
  const { root, store, registry } = project()
  seed(store, "demo", "complete")
  mkdirSync(store.archivedPath("demo"), { recursive: true })
  const r = archive(root, registry, ["demo"])
  expect(r.code).toBe(1)
  expect(existsSync(join(store.dir("demo"), "run.json"))).toBe(true)
  const ledger = join(store.dir("demo"), "ledger.jsonl")
  expect(existsSync(ledger) ? readFileSync(ledger, "utf8") : "").not.toContain('"type":"archived"')
  expect(existsSync(registry)).toBe(false)
})

test("T396: an engine still holding an archived run cannot write it back into the live store", () => {
  const { root, store, registry } = project()
  const held = seed(store, "demo", "needs_review")
  expect(archive(root, registry, ["demo", "--abort"]).code).toBe(0)
  const outcome = new Store(root).writeRun({ ...held, status: "running" })
  expect(outcome).toMatchObject({ written: false, reason: "archived" })
  expect(existsSync(join(store.dir("demo"), "run.json"))).toBe(false)
})

test("T396: a live copy an engine wrote back after the archive moves into the archive beside the run, with a receipt", () => {
  const { root, store, registry } = project()
  const held = seed(store, "demo", "complete")
  expect(archive(root, registry, ["demo"]).code).toBe(0)
  // An engine on an older version (no tombstone) writes the run straight back.
  mkdirSync(store.dir("demo"), { recursive: true })
  writeFileSync(join(store.dir("demo"), "run.json"), JSON.stringify({ ...held, status: "needs_review" }))
  const r = archive(root, registry, ["demo", "--abort"])
  expect(r.code).toBe(0)
  expect(r.body).toMatchObject({ ok: true, recovered: true, from: "needs_review", runId: "r-demo" })
  expect(existsSync(join(store.dir("demo"), "run.json"))).toBe(false)
  expect(readFileSync(join(store.archivedPath("demo"), "ledger.jsonl"), "utf8")).toContain('"type":"resurrected-copy-archived"')
})

test("T396: a repeat after a crash completes the archived receipt and the registry entry", () => {
  const { root, store, registry } = project()
  seed(store, "demo", "complete")
  // A crash right after the move: no receipt, no registry entry.
  store.archive("demo")
  const r = archive(root, registry, ["demo"])
  expect(r.body).toMatchObject({ ok: true, already: true })
  expect(readFileSync(join(store.archivedPath("demo"), "ledger.jsonl"), "utf8")).toContain('"type":"archived"')
  const projects = Object.values(JSON.parse(readFileSync(registry, "utf8")).projects) as Array<{ goals: Record<string, { archived?: boolean }> }>
  expect(projects[0]!.goals.demo!.archived).toBe(true)
})

test("T396: an ambiguous harness environment is refused, and an unidentified caller is journaled as unknown", () => {
  const { root, store, registry } = project()
  seed(store, "demo", "complete")
  const ambiguous = archive(root, registry, ["demo"], { CLAUDE_CODE_SESSION_ID: "s-demo", CODEX_THREAD_ID: "other" })
  expect(ambiguous.code).toBe(1)
  expect(String(ambiguous.body.reason)).toContain("ambiguous")
  expect(archive(root, registry, ["demo"]).code).toBe(0)
  expect(readFileSync(join(store.archivedPath("demo"), "ledger.jsonl"), "utf8")).toContain('"by":"unknown"')
})

test("T396: an OpenCode worker's own session cannot archive its goal", () => {
  const { root, store, registry } = project()
  seed(store, "demo", "needs_review")
  const r = archive(root, registry, ["demo", "--abort"], { OPENCODE_SESSION_ID: "s-demo" })
  expect(r.code).toBe(1)
  expect(store.readRun("demo")!.status).toBe("needs_review")
})

test("T396: a held engine's late ledger line and evidence land in the archive, never in a stray live folder", () => {
  const { root, store, registry } = project()
  seed(store, "demo", "complete")
  expect(archive(root, registry, ["demo"]).code).toBe(0)
  const held = new Store(root)
  held.ledger("demo", { type: "late" })
  held.evidence("demo", "r-demo", "late", { x: 1 })
  expect(existsSync(store.dir("demo"))).toBe(false)
  expect(readFileSync(join(store.archivedPath("demo"), "ledger.jsonl"), "utf8")).toContain('"type":"late"')
})

test("T396: a goal an earlier version archived without aborting is aborted in the archive with --abort", () => {
  const { root, store, registry } = project()
  seed(store, "demo", "needs_review")
  store.archive("demo")
  const refused = archive(root, registry, ["demo"])
  expect(refused.code).toBe(1)
  expect(String(refused.body.reason)).toContain("--abort")
  const r = archive(root, registry, ["demo", "--abort"])
  expect(r.body).toMatchObject({ ok: true, already: true, from: "aborted" })
  expect(store.readRun("demo", { archived: true })!.status).toBe("aborted")
  expect(readFileSync(join(store.archivedPath("demo"), "ledger.jsonl"), "utf8")).toContain('"type":"aborted"')
})

test("T396: a kill between the abort write and its receipt is completed by the repeat, with the pre-abort status", () => {
  const { root, store, registry } = project()
  const run = seed(store, "demo", "needs_review")
  // The first call wrote the aborted run and died before its receipt.
  store.writeRun({ ...run, status: "aborted", reason: "aborted by the owner before archiving (was needs_review)" })
  expect(archive(root, registry, ["demo"]).code).toBe(0)
  const ledger = readFileSync(join(store.archivedPath("demo"), "ledger.jsonl"), "utf8")
  expect(ledger).toContain('"type":"aborted"')
  expect(ledger).toContain("was needs_review")
  expect(ledger).toContain('"recovered":true')
})

test("T396: the own-session guard reads every harness session variable, whatever harness is declared", () => {
  const { root, store, registry } = project()
  seed(store, "demo", "needs_review")
  const r = archive(root, registry, ["demo", "--abort"], { CLEO_HOOK_PROVIDER: "claude-code", CODEX_THREAD_ID: "s-demo" })
  expect(r.code).toBe(1)
  expect(store.readRun("demo")!.status).toBe("needs_review")
})

test("T396: an unknown goal is refused", () => {
  const { root, registry } = project()
  expect(archive(root, registry, ["nope"]).code).toBe(1)
})
