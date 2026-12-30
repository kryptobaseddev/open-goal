import { expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun, type RunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

// T408: cleo-goal wait / await / resume against a temporary project; gh is a stub script, never the real one.
const BIN = join(import.meta.dir, "../../cli/ocg.ts")
const CONTRACT = "schema: goal/v1\nid: demo\ntitle: Demo\nintent:\n  verbatim: \"x\"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: f}\nbudget: {turns: 100}\n"
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLEO_|CLAUDE|CODEX_|KIMI_|OCGOAL_|ORCA_)/.test(k))) as Record<string, string>

function project() {
  const root = mkdtempSync(join(tmpdir(), "goal-wait-cli-"))
  const store = new Store(root)
  mkdirSync(store.dir("demo"), { recursive: true })
  writeFileSync(store.contractPath("demo"), CONTRACT)
  const parsed = parseContract(CONTRACT, { slug: "demo" })
  const run = initialRun(parsed.contract!, { sessionID: "s1", runId: "r1", lock: parsed.lock, harness: { name: "claude", version: null, capabilities: null } as unknown as RunState["harness"] })
  store.writeRun(run)
  const gh = join(root, "gh-stub")
  writeFileSync(gh, "#!/bin/sh\necho '{\"state\":\"MERGED\",\"url\":\"https://example.invalid/pr/12\"}'\n")
  chmodSync(gh, 0o755)
  const env = { ...clean, CLEO_HOOK_PROVIDER: "claude", CLAUDE_CODE_SESSION_ID: "s1", OCGOAL_GH_BIN: gh, OCGOAL_CLEO_BIN: join(root, "no-cleo") }
  return { root, store, env }
}
const descriptor = (waitId: string, generation: number) =>
  JSON.stringify({ version: 1, kind: "pr", waitId, generation, holder: { goalSlug: "demo", runId: "r1" }, ref: "12", repository: "o/r", awaits: "merged", cadence: { minIntervalMs: 1000, maxIntervalMs: 4000, factor: 2 }, evaluation: "host", wake: "poll", onIdentityChange: "fail", reason: "PR 12 must merge" })
const ocg = (root: string, env: Record<string, string>, args: string[]) => {
  const r = spawnSync("bun", [BIN, ...args], { cwd: root, encoding: "utf8", env })
  return { code: r.status, body: JSON.parse(r.stdout.trim().split("\n").at(-1) || "{}") as Record<string, any>, stderr: r.stderr }
}
const ocgAsync = (root: string, env: Record<string, string>, args: string[]) =>
  new Promise<Record<string, any>>((resolve) => {
    const child = spawn("bun", [BIN, ...args], { cwd: root, env })
    let out = ""
    child.stdout.on("data", (chunk) => (out += chunk))
    child.on("close", (code) => resolve({ exit: code, ...JSON.parse(out.trim().split("\n").at(-1) || "{}") }))
  })

test("T408 CLI: wait registers a descriptor, await evaluates it through gh and resumes the run once, and refusals carry codes", async () => {
  const { root, store, env } = project()
  // Validation and session refusals write nothing.
  const badGeneration = ocg(root, env, ["wait", "demo", "--descriptor", descriptor("w1", 2), "--no-await"])
  expect(badGeneration).toMatchObject({ code: 1, body: { ok: false, code: "E_WAIT_INVALID", currentGeneration: 0 } })
  const mail = ocg(root, env, ["wait", "demo", "--descriptor", JSON.stringify({ ...JSON.parse(descriptor("w1", 1)), kind: "mbx", ref: "m1", refKind: "thread", awaits: "reply" }), "--no-await"])
  expect(mail).toMatchObject({ code: 1, body: { ok: false, code: "E_WAIT_UNSUPPORTED", reason: expect.stringContaining("kinds that work: timer, ci") } })
  const otherSession = ocg(root, { ...env, CLAUDE_CODE_SESSION_ID: "s2" }, ["wait", "demo", "--descriptor", descriptor("w1", 1), "--no-await"])
  expect(otherSession).toMatchObject({ code: 1, body: { ok: false, code: "E_WAIT_SESSION" } })
  expect(store.readRun("demo")!.status).toBe("running")

  const file = join(root, "d.json")
  writeFileSync(file, descriptor("w1", 1))
  const waited = ocg(root, env, ["wait", "demo", "--descriptor", `@${file}`, "--no-await"])
  expect(waited).toMatchObject({ code: 0, body: { ok: true, waitId: "w1", generation: 1, kind: "pr", evaluator: null } })
  expect(store.readRun("demo")).toMatchObject({ status: "waiting", waitGeneration: 1, wait: { waitId: "w1", kind: "pr" } })
  const status = JSON.parse(spawnSync("bun", [BIN, "status", "--json", "demo"], { cwd: root, encoding: "utf8", env }).stdout)
  expect(status.wait).toMatchObject({ kind: "pr", awaits: "merged", checks: 0 })

  // Resuming before any outcome is not terminal; a wrong generation is stale.
  expect(ocg(root, env, ["resume", "demo", "--wait", "w1", "--generation", "1"]).body).toMatchObject({ ok: false, code: "E_WAIT_NOT_TERMINAL" })
  expect(ocg(root, env, ["resume", "demo", "--wait", "w1", "--generation", "5"]).body).toMatchObject({ ok: false, code: "E_WAIT_STALE_GENERATION", currentGeneration: 1 })

  const awaited = ocg(root, env, ["await", "demo", "--wait", "w1", "--generation", "1"])
  expect(awaited).toMatchObject({ code: 0, body: { ok: true, result: "resolved", outcome: { outcome: "resolved" }, resumed: { ok: true, status: "running", continuation: { via: "none" } } } })
  expect(store.readRun("demo")).toMatchObject({ status: "running", waitGeneration: 2 })
  expect(ocg(root, env, ["resume", "demo", "--wait", "w1", "--generation", "1"]).body).toMatchObject({ ok: false, code: "E_WAIT_ALREADY_RESUMED" })

  // Two processes resume the next wait at once: exactly one wins.
  expect(ocg(root, env, ["wait", "demo", "--descriptor", descriptor("w2", 3), "--no-await"]).body).toMatchObject({ ok: true, generation: 3 })
  const outcome = JSON.stringify({ version: 1, waitId: "w2", generation: 3, observedAt: Date.now(), outcome: "resolved" })
  const both = await Promise.all([0, 1].map(() => ocgAsync(root, env, ["resume", "demo", "--wait", "w2", "--generation", "3", "--outcome", outcome])))
  expect(both.filter((r) => r.ok === true)).toHaveLength(1)
  expect(both.find((r) => r.ok !== true)).toMatchObject({ exit: 1, ok: false, code: "E_WAIT_ALREADY_RESUMED" })
  expect(store.all("demo").filter((e) => e.type === "wait-resumed" && e.waitId === "w2")).toHaveLength(1)
  expect(store.readRun("demo")).toMatchObject({ status: "running", waitGeneration: 4 })
}, 60_000)

test("T408 CLI: resume --outcome races a live await loop that writes wait-checked; the resume wins once and the loop stops", async () => {
  const { root, store, env } = project()
  writeFileSync(join(root, "gh-stub"), "#!/bin/sh\necho '{\"state\":\"OPEN\",\"url\":\"https://example.invalid/pr/12\"}'\n")
  const model = JSON.stringify({ ...JSON.parse(descriptor("w1", 1)), evaluation: "model" })
  expect(ocg(root, env, ["wait", "demo", "--descriptor", model, "--no-await"])).toMatchObject({ code: 1, body: { ok: false, code: "E_WAIT_UNSUPPORTED" } })
  expect(ocg(root, env, ["wait", "demo", "--descriptor", descriptor("w1", 1), "--no-await"]).body).toMatchObject({ ok: true })
  const loop = ocgAsync(root, env, ["await", "demo", "--wait", "w1", "--generation", "1"])
  const deadline = Date.now() + 20_000
  while (!store.all("demo").some((e) => e.type === "wait-checked") && Date.now() < deadline) await Bun.sleep(50)
  expect(store.all("demo").some((e) => e.type === "wait-checked")).toBe(true)
  const outcome = JSON.stringify({ version: 1, waitId: "w1", generation: 1, observedAt: Date.now(), outcome: "resolved" })
  expect(ocg(root, env, ["resume", "demo", "--wait", "w1", "--generation", "1", "--outcome", outcome]).body).toMatchObject({ ok: true })
  // The loop sees the run resumed underneath it and stops, refusing to evaluate a wait that is no longer current.
  expect(await loop).toMatchObject({ exit: 1, ok: false, code: "E_WAIT_STALE_GENERATION", reason: "the run is running" })
  expect(store.all("demo").filter((e) => e.type === "wait-resumed")).toHaveLength(1)
  expect(store.readRun("demo")).toMatchObject({ status: "running", waitGeneration: 2 })
}, 60_000)

test("T417 CLI: an await process killed before the outcome is replaced by a fresh one: one resume, one continuation, the duplicate refused", async () => {
  const { root, store, env } = project()
  store.writeRun({ ...store.readRun("demo")!, driver: { kind: "orca", terminal: "term_abc", at: 1 } })
  const answer = (state: string) => writeFileSync(join(root, "gh-stub"), `#!/bin/sh\necho '{"state":"${state}","url":"https://example.invalid/pr/12"}'\n`)
  const orca = join(root, "orca-stub")
  const typed = join(root, "typed.log")
  writeFileSync(orca, `#!/bin/sh
case "$2" in
  wait) echo '{"id":"1","ok":true,"result":{"wait":{"handle":"term_abc","condition":"tui-idle","satisfied":true,"status":"running","exitCode":null}}}';;
  send) echo "$4" >> '${typed}'; echo '{"id":"2","ok":true,"result":{"send":{"accepted":true,"handle":"term_abc","prompt":{"requestId":"r","stages":["input_accepted","turn_started"]}}}}';;
esac
`)
  chmodSync(orca, 0o755)
  const driven = { ...env, ORCA_CLI_COMMAND: orca }
  const lines = (type: string) => store.all("demo").filter((e) => e.type === type)
  const until = async (ready: () => boolean) => {
    const deadline = Date.now() + 30_000
    while (!ready() && Date.now() < deadline) await Bun.sleep(50)
    expect(ready()).toBe(true)
  }
  answer("OPEN")
  expect(ocg(root, driven, ["wait", "demo", "--descriptor", descriptor("w1", 1), "--no-await"]).body).toMatchObject({ ok: true })
  const first = spawn("bun", [BIN, "await", "demo", "--wait", "w1", "--generation", "1"], { cwd: root, env: driven, stdio: "ignore" })
  const gone = new Promise<NodeJS.Signals | null>((resolve) => first.on("close", (_code, signal) => resolve(signal)))
  await until(() => lines("wait-checked").length > 0)
  // While the first holds the wait, another evaluator is turned away.
  expect(ocg(root, driven, ["await", "demo", "--wait", "w1", "--generation", "1"]).body.result).not.toBe("resolved")
  first.kill("SIGKILL")
  expect(await gone).toBe("SIGKILL")
  expect(store.readRun("demo", { fresh: true })).toMatchObject({ status: "waiting", waitGeneration: 1 })
  expect(lines("wait-resumed")).toHaveLength(0)

  // The outcome arrives with nobody watching. A fresh process finds the wait in status alone.
  answer("MERGED")
  const found = JSON.parse(spawnSync("bun", [BIN, "status", "--json", "demo"], { cwd: root, encoding: "utf8", env: driven }).stdout).wait
  expect(found).toMatchObject({ waitId: "w1", generation: 1 })
  const fresh = ["--wait", found.waitId, "--generation", String(found.generation)]
  expect(ocg(root, driven, ["await", "demo", ...fresh])).toMatchObject({ code: 0, body: { ok: true, result: "resolved", resumed: { ok: true, continuation: { via: "drive" } } } })
  expect(ocg(root, driven, ["resume", "demo", ...fresh])).toMatchObject({ code: 1, body: { ok: false, code: "E_WAIT_ALREADY_RESUMED" } })
  await until(() => lines("drive-result").length > 0)
  expect(lines("wait-resumed")).toHaveLength(1)
  expect(lines("driving").filter((e) => e.source === "wait-resume")).toHaveLength(1)
  expect(lines("drive-result")).toMatchObject([{ ok: true }])
  expect(readFileSync(typed, "utf8")).toBe("term_abc\n")
  expect(store.readRun("demo", { fresh: true })).toMatchObject({ status: "running", waitGeneration: 2 })
}, 120_000)
