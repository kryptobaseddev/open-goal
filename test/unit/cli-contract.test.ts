import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { identity, InstallError, installProject } from "../../src/cli/install"
import { goalStatus, statusSummary } from "../../src/cli/status"
import { parseContract } from "../../src/contract/parse"
import { initialRun } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

// The CLI contract CLEO parses (`cleo-goal status --json`, `install --project
// --json`, schemaVersion 1) and the published bin running on plain Node.

const scratch = mkdtempSync(join(tmpdir(), "ocgoal-cli-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))
const project = (name: string) => {
  const dir = join(scratch, name)
  mkdirSync(dir, { recursive: true })
  return dir
}
const CONTRACT = `schema: goal/v1\nid: demo\ntitle: Demo goal\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: f}\nbudget: {turns: 10}\n`

describe("cleo-goal status --json", () => {
  test("no goal: status none with every field present", () => {
    const status = goalStatus(new Store(project("empty")))
    expect(status).toMatchObject({ schemaVersion: 1, goal: null, runId: null, status: "none", criteria: [], proven: 0, total: 0, verdict: null, blocker: null })
  })

  test("status --summary active step title comes from the locked snapshot when goal.yaml diverged, never the unlocked plan (T373)", () => {
    const root = project("diverged-summary")
    const store = new Store(root)
    mkdirSync(store.dir("demo"), { recursive: true })
    const locked = `${CONTRACT}plan:\n  - {id: S1, title: "Locked plan step", proves: [C1]}\n`
    writeFileSync(store.contractPath("demo"), locked)
    const parsed = parseContract(locked, { slug: "demo" })
    const run = initialRun(parsed.contract!, { sessionID: "ses_x", runId: "r1", lock: parsed.lock, now: 1000 })
    run.steps = { S1: "active" }
    store.writeRun(run)
    store.writeContractSnapshot("demo", "r1", parsed.lock, locked)
    const unlocked = locked.replace("Locked plan step", "Unlocked plan step")
    writeFileSync(store.contractPath("demo"), unlocked)
    const summary = statusSummary(store, 2000)
    expect(summary.activeStep).toEqual({ id: "S1", title: "Locked plan step" })
    expect(JSON.stringify(summary)).not.toContain("Unlocked plan step")
    // Without a snapshot, the unlocked plan still never answers.
    const bare = project("diverged-missing")
    const store2 = new Store(bare)
    mkdirSync(store2.dir("demo"), { recursive: true })
    writeFileSync(store2.contractPath("demo"), locked)
    const parsed2 = parseContract(locked, { slug: "demo" })
    const run2 = initialRun(parsed2.contract!, { sessionID: "ses_x", runId: "r1", lock: parsed2.lock, now: 1000 })
    run2.steps = { S1: "active" }
    store2.writeRun(run2)
    writeFileSync(store2.contractPath("demo"), unlocked)
    expect(statusSummary(store2, 2000).activeStep).toEqual({ id: "S1", title: "" })
    expect(JSON.stringify(statusSummary(store2, 2000))).not.toContain("Unlocked plan step")
  })

  test("a live run reports its criteria, budget and progress from the locked contract", () => {
    const root = project("live")
    const store = new Store(root)
    mkdirSync(store.dir("demo"), { recursive: true })
    writeFileSync(store.contractPath("demo"), CONTRACT)
    const parsed = parseContract(CONTRACT, { slug: "demo" })
    const run = initialRun(parsed.contract!, { sessionID: "ses_x", runId: "r1", lock: parsed.lock, now: 1000 })
    run.turn = 3
    run.criteria.C1 = { status: "pass", by: "host", detail: "exists", rejections: 0 }
    run.blocker = { key: "k", count: 2, reason: "stuck", lastTurn: 3 }
    store.writeRun(run)
    const status = goalStatus(store, 2000)
    expect(status).toMatchObject({
      schemaVersion: 1,
      goal: "demo",
      runId: "r1",
      title: "Demo goal",
      status: "running",
      turn: 3,
      reason: null,
      criteria: [{ id: "C1", statement: "the file exists", status: "pass", essential: true, invariant: false, by: "host", detail: "exists" }],
      proven: 1,
      total: 1,
      budget: { ratio: 0.3, parts: [{ name: "turns", used: 3, limit: 10 }] },
      verdict: null,
      blocker: { key: "k", count: 2, reason: "stuck" },
    })
  })
})

describe("cleo-goal install --project", () => {
  const read = (root: string) => JSON.parse(readFileSync(join(root, ".opencode/opencode.json"), "utf8"))

  test("installs, then is idempotent, and a dry run writes nothing", () => {
    const root = project("install")
    expect(installProject(root, "@cleocode/goal@0.9.0", { dryRun: true, home: scratch + "-home" }).action).toBe("dry-run")
    expect(existsSync(join(root, ".opencode"))).toBe(false)
    expect(installProject(root, "@cleocode/goal@0.9.0", { home: scratch + "-home" })).toMatchObject({ schemaVersion: 1, action: "installed", file: ".opencode/opencode.json", plugins: ["@cleocode/goal@0.9.0"] })
    expect(installProject(root, "@cleocode/goal@0.9.0", { home: scratch + "-home" }).action).toBe("already-present")
    expect(read(root)).toEqual({ plugins: ["@cleocode/goal@0.9.0"] })
  })

  test("replaces a git or older spec of this plugin in place, keeping its options and other keys", () => {
    const root = project("update")
    mkdirSync(join(root, ".opencode"))
    writeFileSync(join(root, ".opencode/opencode.json"), JSON.stringify({ theme: "x", plugins: ["other", ["github:kryptobaseddev/open-goal#v0.8.0", { a: 1 }], "@cleocode/goal@0.8.0"] }))
    expect(installProject(root, "@cleocode/goal@0.9.0", { home: scratch + "-home" }).action).toBe("updated")
    expect(read(root)).toEqual({ theme: "x", plugins: ["other", ["@cleocode/goal@0.9.0", { a: 1 }]] })
  })

  test("replaces the pre-rename opencode-goal spec, so the old name cannot linger beside the new one", () => {
    const root = project("update-legacy")
    mkdirSync(join(root, ".opencode"))
    writeFileSync(join(root, ".opencode/opencode.json"), JSON.stringify({ plugins: ["github:kryptobaseddev/opencode-goal#v0.9.2"] }))
    expect(installProject(root, "@cleocode/goal@0.9.3", { home: scratch + "-home" }).action).toBe("updated")
    expect(read(root)).toEqual({ plugins: ["@cleocode/goal@0.9.3"] })
  })

  test("refuses the home directory, invalid JSON and a JSONC config, writing nothing", () => {
    const home = project("home")
    expect(() => installProject(home, "@cleocode/goal@0.9.0", { home })).toThrow(InstallError)
    expect(existsSync(join(home, ".opencode"))).toBe(false)
    const bad = project("bad")
    mkdirSync(join(bad, ".opencode"))
    writeFileSync(join(bad, ".opencode/opencode.json"), "{bad")
    expect(() => installProject(bad, "@cleocode/goal@0.9.0", { home })).toThrow(/not valid JSON/)
    expect(readFileSync(join(bad, ".opencode/opencode.json"), "utf8")).toBe("{bad")
    const jsonc = project("jsonc")
    mkdirSync(join(jsonc, ".opencode"))
    writeFileSync(join(jsonc, ".opencode/opencode.jsonc"), "{}")
    expect(() => installProject(jsonc, "@cleocode/goal@0.9.0", { home })).toThrow(/by hand/)
  })

  test("refuses a .opencode or opencode.json symlinked into user-global config or outside the project (T13871)", () => {
    const home = project("t13871-home")
    const globalCfg = join(home, ".config", "opencode")
    const globalOc = join(home, ".opencode")
    const outside = project("t13871-outside")
    for (const dir of [globalCfg, globalOc, outside]) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "opencode.json"), JSON.stringify({ theme: "keep" }))
    }
    const cases: Array<[string, (root: string) => void, string]> = [
      ["dir -> ~/.config/opencode", (root) => symlinkSync(globalCfg, join(root, ".opencode")), globalCfg],
      ["dir -> ~/.opencode", (root) => symlinkSync(globalOc, join(root, ".opencode")), globalOc],
      ["dir -> outside the project", (root) => symlinkSync(outside, join(root, ".opencode")), outside],
      ["file -> ~/.config/opencode/opencode.json", (root) => {
        mkdirSync(join(root, ".opencode"))
        symlinkSync(join(globalCfg, "opencode.json"), join(root, ".opencode", "opencode.json"))
      }, globalCfg],
    ]
    for (const [name, link, target] of cases) {
      const root = project(`t13871-${name.replace(/\W+/g, "-")}`)
      link(root)
      expect(() => installProject(root, "@cleocode/goal@0.9.0", { home }), name).toThrow(/refusing to write/)
      expect(JSON.parse(readFileSync(join(target, "opencode.json"), "utf8")), name).toEqual({ theme: "keep" })
    }
  })

  test("writes through a symlinked opencode.json that stays inside the project", () => {
    const root = project("t13871-inside")
    mkdirSync(join(root, "cfg"))
    writeFileSync(join(root, "cfg", "oc.json"), "{}")
    mkdirSync(join(root, ".opencode"))
    symlinkSync(join(root, "cfg", "oc.json"), join(root, ".opencode", "opencode.json"))
    expect(installProject(root, "@cleocode/goal@0.9.0", { home: scratch + "-home" }).action).toBe("installed")
    expect(lstatSync(join(root, ".opencode", "opencode.json")).isSymbolicLink()).toBe(true)
    expect(JSON.parse(readFileSync(join(root, "cfg", "oc.json"), "utf8"))).toEqual({ plugins: ["@cleocode/goal@0.9.0"] })
  })

  test("identity drops the version or ref", () => {
    expect(identity("@cleocode/goal@0.9.0")).toBe("@cleocode/goal")
    expect(identity("@cleocode/goal")).toBe("@cleocode/goal")
    expect(identity("github:kryptobaseddev/open-goal#v0.8.0")).toBe("github:kryptobaseddev/open-goal")
  })
})

describe.skipIf(!Bun.which("node"))("the published bin on plain Node", () => {
  const bin = join(import.meta.dir, "../../dist/cli.js")
  const node = (args: string[], cwd: string) => spawnSync("node", [bin, ...args], { cwd, encoding: "utf8", env: { PATH: process.env.PATH, HOME: scratch } })

  test("--version, status --json, install --project --json --dry-run and a usage error", () => {
    const root = project("bin")
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "../../package.json"), "utf8"))
    expect(node(["--version"], root)).toMatchObject({ status: 0, stdout: `cleo-goal ${pkg.version}\n` })
    const status = node(["status", "--json"], root)
    expect(status.status).toBe(0)
    expect(JSON.parse(status.stdout)).toMatchObject({ schemaVersion: 1, status: "none" })
    const install = node(["install", "--project", "--json", "--dry-run"], root)
    expect(install.status).toBe(0)
    expect(JSON.parse(install.stdout)).toMatchObject({ schemaVersion: 1, action: "dry-run", spec: `@cleocode/goal@${pkg.version}` })
    expect(node(["install"], root).status).toBe(2)
  })

  test("T346: a status over 64 KiB arrives whole through a slow pipe, unchanged, and --summary is bounded", () => {
    const root = project("bin-large")
    const store = new Store(root)
    mkdirSync(store.dir("big"), { recursive: true })
    const criteria = Array.from({ length: 150 }, (_, i) => `  - id: C${i + 1}\n    statement: ${"a long criterion statement ".repeat(20)}${i + 1}\n    check: {kind: file, path: f${i + 1}}\n`).join("")
    const text = `schema: goal/v1\nid: big\ntitle: Big goal\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n${criteria}plan:\n  - id: S1\n    title: the first step\n    proves: [C1]\nbudget: {turns: 10}\n`
    writeFileSync(store.contractPath("big"), text)
    const parsed = parseContract(text, { slug: "big" })
    const run = initialRun(parsed.contract!, { sessionID: "ses_x", runId: "r1", lock: parsed.lock, now: 1000 })
    run.turn = 3
    run.criteria.C1 = { status: "pass", by: "host", detail: "exists", rejections: 0 }
    run.blocker = { key: "k", count: 2, reason: "stuck", lastTurn: 3 }
    store.writeRun(run)
    // The reader sleeps before it reads, so the bin's exit races a full 64 KiB pipe (process.exit used to cut it there on macOS).
    const piped = (args: string) => spawnSync("sh", ["-c", `node "${bin}" ${args} | (sleep 1; cat)`], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, HOME: scratch }, maxBuffer: 1 << 24 })
    const full = piped("status --json")
    expect(full.status).toBe(0)
    expect(Buffer.byteLength(full.stdout)).toBeGreaterThan(64 * 1024)
    // The default output is byte for byte what the reader returns, as before.
    expect(full.stdout).toBe(`${JSON.stringify(goalStatus(store))}\n`)
    expect(JSON.parse(full.stdout).criteria).toHaveLength(150)
    const summary = piped("status --json --summary")
    expect(summary.status).toBe(0)
    expect(Buffer.byteLength(summary.stdout)).toBeLessThan(2048)
    expect(JSON.parse(summary.stdout)).toEqual({
      schemaVersion: 1,
      summary: true,
      goal: "big",
      runId: "r1",
      title: "Big goal",
      status: "running",
      turn: 3,
      reason: null,
      proven: 1,
      total: 150,
      activeStep: { id: "S1", title: "the first step" },
      blocker: { key: "k", count: 2, reason: "stuck" },
      updatedAt: store.readRun("big")!.updatedAt,
    })
    const slug = node(["status", "--json", "big", "--summary"], root)
    expect(slug.status).toBe(1)
    expect(JSON.parse(slug.stdout)).toMatchObject({ ok: false, code: "E_STATUS" })
  })

  test("T267: an uncaught error in the built bin names its class and the throwing function", () => {
    const root = project("bin-bad-store")
    mkdirSync(join(root, ".cleo"))
    writeFileSync(join(root, ".cleo", "goal-store.json"), "{bad")
    const run = node(["status"], root)
    expect(run.status).not.toBe(0)
    expect(run.stderr).toContain("StoreRootError: .cleo/goal-store.json is not valid JSON")
    expect(run.stderr).toMatch(/at readStoreConfig \(/)
  })

  test("T208: export --json, --out, --slug and --verify on the goal-export corpus", () => {
    const corpus = join(import.meta.dir, "../fixtures/goal-export/project")
    const golden = readFileSync(join(import.meta.dir, "../fixtures/goal-export/bundle.golden.json"), "utf8")
    expect(node(["export", "--json"], corpus)).toMatchObject({ status: 0, stdout: golden })
    const out = join(scratch, "bin-bundle.json")
    const written = node(["export", "--json", "--out", out], corpus)
    expect(written.status).toBe(0)
    expect(JSON.parse(written.stdout)).toMatchObject({ ok: true, out, goals: 5 })
    expect(readFileSync(out, "utf8")).toBe(golden)
    expect(node(["export", "--verify", out], corpus)).toMatchObject({ status: 0, stdout: `${JSON.stringify({ ok: true, goals: 5, mismatches: [] })}\n` })
    const slug = node(["export", "--json", "--slug", "alpha"], corpus)
    expect(JSON.parse(slug.stdout).goals.map((g: { rootKind: string }) => g.rootKind)).toEqual(["canonical", "legacy"])
    // A bundle that no longer matches the disk exits non-zero with the mismatches.
    const stale = join(scratch, "bin-stale.json")
    writeFileSync(stale, slug.stdout.replace('"slug": "alpha"', '"slug": "delta"'))
    const verify = node(["export", "--verify", stale], corpus)
    expect(verify.status).toBe(1)
    expect(JSON.parse(verify.stdout).ok).toBe(false)
    expect(node(["export", "--json", "--out", ".cleo/goals/alpha/x.json"], corpus).status).toBe(1)
    expect(node(["export"], corpus).status).toBe(2)
  })
})
