import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { goalState } from "../../src/cli/goal-state"
import { goalStatus } from "../../src/cli/status"
import { stopHookOf } from "../../src/cli/stop-hook"
import { parseContract } from "../../src/contract/parse"
import { adapterFor, OPENCODE_ADAPTER } from "../../src/engine/harness"
import { initialRun } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

const scratch = mkdtempSync(join(tmpdir(), "ocg-t421-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const DISPATCH = (provider: string) => `/bin/sh -c 'out="$(cleo hook stop --provider ${provider} 2>/dev/null)"' # cleo-hook`
const OTHER = { hooks: [{ type: "command", command: "agentmbx hook stop --cli codex" }] }
const hooks = (...groups: unknown[]) => JSON.stringify({ hooks: { Stop: groups } })
const cleo = (provider: string) => ({ hooks: [{ type: "command", command: DISPATCH(provider) }] })

let n = 0
function machine() {
  const base = join(scratch, String(n++))
  const root = join(base, "project")
  const home = join(base, "home")
  mkdirSync(root, { recursive: true })
  mkdirSync(home, { recursive: true })
  const put = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
    return path
  }
  return { root, home, env: { HOME: home }, put, codexHooks: join(home, ".codex", "hooks.json"), codexConfig: join(home, ".codex", "config.toml") }
}

test("T421: Codex's dispatcher is installed, missing or unreadable, naming the file, which is not changed", () => {
  const m = machine()
  const read = () => stopHookOf("codex", m.root, m.env)
  expect(read()).toMatchObject({ state: "missing", file: m.codexHooks, fix: "cleo goal install --harness codex" })

  // The reported case: the file is there with other tools' hooks, and CLEO's entry is gone.
  m.put(m.codexHooks, hooks(OTHER))
  expect(read()).toMatchObject({ state: "missing", file: m.codexHooks })

  const text = hooks(OTHER, cleo("codex"))
  m.put(m.codexHooks, text)
  expect(read()).toMatchObject({ state: "installed", trust: "awaiting", file: m.codexHooks })
  expect(read()!.note).toContain("/hooks")
  // A trust record for another hook, or a disabled one, is not this hook's trust.
  const section = (group: number, body: string) => `[hooks.state]\n[hooks.state."${m.codexHooks}:stop:${group}:0"]\n${body}\n[other]\ntrusted_hash = "x"\n`
  m.put(m.codexConfig, section(0, 'trusted_hash = "sha256:a"'))
  expect(read()).toMatchObject({ trust: "awaiting" })
  m.put(m.codexConfig, section(1, 'enabled = false\ntrusted_hash = "sha256:a"'))
  expect(read()).toMatchObject({ trust: "awaiting" })
  m.put(m.codexConfig, section(1, 'enabled = true\ntrusted_hash = "sha256:a"'))
  expect(read()).toMatchObject({ state: "installed", trust: "recorded" })
  expect(readFileSync(m.codexHooks, "utf8")).toBe(text)

  for (const bad of ["{not json", "[]"]) {
    m.put(m.codexHooks, bad)
    const unknown = read()!
    expect(unknown).toMatchObject({ state: "unknown", file: m.codexHooks })
    expect(unknown.fix).toBeUndefined()
    expect(readFileSync(m.codexHooks, "utf8")).toBe(bad)
  }
  // CODEX_HOME moves the file.
  expect(stopHookOf("codex", m.root, { ...m.env, CODEX_HOME: join(m.home, "elsewhere") })).toMatchObject({ state: "missing", file: join(m.home, "elsewhere", "hooks.json") })
})

test("T421: every other tick harness answers from its own config, and one without a known config is unknown", () => {
  const m = machine()
  const state = (harness: Parameters<typeof stopHookOf>[0]) => stopHookOf(harness, m.root, m.env)
  for (const harness of ["claude", "kimi"] as const) expect(state(harness)).toMatchObject({ state: "missing", fix: `cleo goal install --harness ${harness}` })
  // Antigravity's proven setup is a wrapper script around the tick (docs/proofs/agy), so its absence here proves nothing.
  m.put(join(m.root, ".agents", "hooks.json"), hooks({ type: "command", command: "node agy-hook.mjs" }))
  expect(state("antigravity")).toMatchObject({ state: "unknown", file: join(m.root, ".agents", "hooks.json") })
  expect(state("antigravity")!.fix).toBeUndefined()
  const claude = m.put(join(m.root, ".claude", "settings.local.json"), hooks(cleo("claude-code")))
  const kimi = m.put(join(m.root, ".cleo-kimi", "config.toml"), '[[hooks]]\nevent = "Stop"\ncommand = "cleo hook stop --provider kimi"\n')
  const agy = m.put(join(m.root, ".agents", "hooks.json"), hooks({ type: "command", command: "cleo hook stop --provider antigravity" }))
  expect([state("claude"), state("kimi"), state("antigravity")].map((s) => [s!.state, s!.file])).toEqual([["installed", claude], ["installed", kimi], ["installed", agy]])
  for (const harness of ["pi", "t3code", "hermes", "unknown"] as const) expect(state(harness)).toMatchObject({ state: "unknown", file: null })
  expect(state("opencode")).toBeUndefined()
  expect(state(undefined)).toBeUndefined()
})

const CONTRACT = `schema: goal/v1\nid: demo\ntitle: Demo\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: f}\nbudget: {wall: 1h}\n`

test("T421: a run whose dispatcher is missing says so in both status shapes, also past its wall limit with no first Stop", () => {
  const m = machine()
  const store = new Store(m.root)
  mkdirSync(store.dir("demo"), { recursive: true })
  writeFileSync(store.contractPath("demo"), CONTRACT)
  const parsed = parseContract(CONTRACT, { slug: "demo" })
  const started = Date.now() - 7 * 3_600_000
  const run = initialRun(parsed.contract!, { sessionID: "ses_codex", runId: "r1", lock: parsed.lock, now: started, harness: adapterFor("codex").identity() })
  run.bound = { harness: "codex", sessionID: "ses_codex", at: started }
  store.writeRun(run)
  store.ledger("demo", { type: "start", runId: "r1" })

  const project = goalStatus(store, Date.now(), { env: m.env })
  const one = goalState(store, "demo", m.env)
  for (const status of [project, one]) {
    expect(status.stopHook).toMatchObject({ state: "missing", file: m.codexHooks, fix: "cleo goal install --harness codex" })
    expect(status.bound).toMatchObject({ stops: 0, seen: false })
    expect(status.bound!.note).toContain("the Stop dispatcher is missing")
    expect(status.bound!.note).toContain("cleo goal install --harness codex")
  }
  expect(project.budget!.ratio).toBeGreaterThan(1)
  expect(project.status).toBe("running")

  m.put(m.codexHooks, hooks(cleo("codex")))
  const fixed = goalState(store, "demo", m.env)
  expect(fixed.stopHook).toMatchObject({ state: "installed" })
  expect(fixed.bound!.note).toBe("bound to harness session ses_codex; no Stop from it has arrived")

  // OpenCode needs no dispatcher and a finished run needs none any more.
  store.writeRun({ ...store.readRun("demo")!, harness: OPENCODE_ADAPTER.identity() })
  expect(goalState(store, "demo", m.env).stopHook).toBeUndefined()
  store.writeRun({ ...store.readRun("demo")!, harness: adapterFor("codex").identity(), status: "aborted" })
  expect(goalState(store, "demo", m.env).stopHook).toBeUndefined()
  expect(goalStatus(store, Date.now(), { env: m.env }).stopHook).toBeUndefined()
})

test("T421: a Claude lead that starts a Codex worker's goal reads Codex's config, not its own", () => {
  const m = machine()
  const cli = join(import.meta.dir, "../../dist/cli.js")
  const claude = m.put(join(m.root, ".claude", "settings.local.json"), hooks(cleo("claude-code")))
  // The lead's own markers stay in the environment; only the provider names the target.
  const lead = { PATH: process.env.PATH, HOME: m.home, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "ses_lead", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@test.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@test.invalid" }
  const run = (command: string, args: string[], env: Record<string, string | undefined> = lead) => {
    const r = spawnSync(command, args, { cwd: m.root, env: env as Record<string, string>, encoding: "utf8", timeout: 60_000 })
    if (r.status !== 0) throw new Error(`${command} ${args.join(" ")}: ${r.stderr}${r.stdout}`)
    return r.stdout
  }
  m.put(join(m.root, ".cleo", "goals", "demo", "goal.yaml"), CONTRACT)
  for (const args of [["init", "-q", "-b", "main"], ["add", "."], ["commit", "-q", "-m", "chore: seed"]]) run("git", args)

  expect(JSON.parse(run("node", [cli, "start", "demo", "--session", "ses_worker"], { ...lead, CLEO_HOOK_PROVIDER: "codex" }))).toMatchObject({ ok: true, harness: "codex", sessionID: "ses_worker" })
  const status = () => JSON.parse(run("node", [cli, "status", "--json", "demo"]))
  expect(status()).toMatchObject({ harness: "codex", bound: { harness: "codex", sessionID: "ses_worker", stops: 0 }, stopHook: { state: "missing", file: m.codexHooks } })
  m.put(m.codexHooks, hooks(cleo("codex")))
  expect(status()).toMatchObject({ stopHook: { state: "installed", trust: "awaiting", file: m.codexHooks } })
  expect(readFileSync(claude, "utf8")).toBe(hooks(cleo("claude-code")))
}, 120_000)
