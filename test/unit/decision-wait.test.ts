import { expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun, type RunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

// T455: a goal waits for the owner's answer to a CLEO decision (cleo ask show), through the CLI; cleo is a stub that answers from files.
const BIN = join(import.meta.dir, "../../cli/ocg.ts")
const CONTRACT = "schema: goal/v1\nid: demo\ntitle: Demo\nintent:\n  verbatim: \"x\"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: f}\nbudget: {turns: 100}\n"
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLEO_|CLAUDE|CODEX_|KIMI_|OCGOAL_|ORCA_)/.test(k))) as Record<string, string>

function project() {
  const root = mkdtempSync(join(tmpdir(), "decision-wait-"))
  const store = new Store(root)
  mkdirSync(store.dir("demo"), { recursive: true })
  writeFileSync(store.contractPath("demo"), CONTRACT)
  const parsed = parseContract(CONTRACT, { slug: "demo" })
  store.writeRun(initialRun(parsed.contract!, { sessionID: "s1", runId: "r1", lock: parsed.lock, harness: { name: "claude", version: null, capabilities: null } as unknown as RunState["harness"] }))
  const answers = join(root, "answers")
  mkdirSync(answers)
  const cleo = join(root, "cleo-stub")
  writeFileSync(cleo, `#!/bin/sh\n[ "$1 $2" = "ask show" ] && [ -f '${answers}'/"$3" ] && exec cat '${answers}'/"$3"\necho '{"success":false,"error":{"codeName":"E_NOT_FOUND"}}'; exit 4\n`)
  chmodSync(cleo, 0o755)
  const env = { ...clean, CLEO_HOOK_PROVIDER: "claude", CLAUDE_CODE_SESSION_ID: "s1", OCGOAL_CLEO_BIN: cleo }
  const answer = (id: string, option: string | null, over: Record<string, unknown> = {}) =>
    writeFileSync(join(answers, id), JSON.stringify({ success: true, data: { id, question: "go on?", answer: option === null ? null : { option, ...(over.note ? { note: over.note } : {}) }, answeredBy: "owner", via: "ask-tool", ...over } }))
  return { root, store, env, answer }
}
const descriptor = (waitId: string, generation: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ version: 1, kind: "decision", waitId, generation, holder: { goalSlug: "demo", runId: "r1" }, decisionId: "D1", cadence: { minIntervalMs: 1000, maxIntervalMs: 2000, factor: 2 }, evaluation: "host", wake: "poll", onIdentityChange: "fail", reason: "the owner decides", ...extra })
const ocg = (root: string, env: Record<string, string>, args: string[]) => {
  const r = spawnSync("bun", [BIN, ...args], { cwd: root, encoding: "utf8", env })
  return { code: r.status, body: JSON.parse(r.stdout.trim().split("\n").at(-1) || "{}") as Record<string, any>, stderr: r.stderr }
}
const awaitAsync = (root: string, env: Record<string, string>, waitId: string, generation: number) =>
  new Promise<Record<string, any>>((resolve) => {
    const child = spawn("bun", [BIN, "await", "demo", "--wait", waitId, "--generation", String(generation)], { cwd: root, env })
    let out = ""
    child.stdout.on("data", (chunk) => (out += chunk))
    child.on("close", (code) => resolve({ exit: code, ...JSON.parse(out.trim().split("\n").at(-1) || "{}") }))
  })
const until = async (ready: () => boolean) => {
  const deadline = Date.now() + 20_000
  while (!ready() && Date.now() < deadline) await Bun.sleep(50)
  expect(ready()).toBe(true)
}

test("a decision wait ends with the owner's answer, once, and the answer and its note are in what the agent reads", async () => {
  const { root, store, env, answer } = project()
  expect(ocg(root, env, ["wait", "demo", "--descriptor", descriptor("w1", 1), "--no-await"]).body).toMatchObject({ ok: true, kind: "decision" })
  const loop = awaitAsync(root, env, "w1", 1)
  await until(() => store.all("demo").some((e) => e.type === "wait-checked"))
  // no answer yet, and an agent's answer is not the owner's: the goal keeps waiting
  answer("D1", null)
  answer("D1", "Accept", { answeredBy: "agent" })
  await Bun.sleep(1500)
  expect(store.readRun("demo")!.status).toBe("waiting")
  answer("D1", "Accept", { note: "go ahead, but keep the old API" })
  const done = await loop
  expect(done).toMatchObject({ ok: true, result: "resolved", outcome: { outcome: "resolved", evidence: ['decision D1 answered "Accept" by the owner', "note: go ahead, but keep the old API"] }, resumed: { ok: true, status: "running" } })
  expect(store.all("demo").filter((e) => e.type === "wait-resumed")).toHaveLength(1)
  expect(ocg(root, env, ["resume", "demo", "--wait", "w1", "--generation", "1"]).body).toMatchObject({ ok: false, code: "E_WAIT_ALREADY_RESUMED" })
}, 60_000)

test("a listed postponing answer keeps the goal open and idle, and nothing runs it again", async () => {
  const { root, store, env, answer } = project()
  const listed = { onOption: { resolve: ["Now"], postpone: ["Later"] } }
  expect(ocg(root, env, ["wait", "demo", "--descriptor", descriptor("w1", 1, listed), "--no-await"]).body).toMatchObject({ ok: true })
  answer("D1", "Later", { note: "after the release" })
  const done = await awaitAsync(root, env, "w1", 1)
  expect(done).toMatchObject({ ok: true, outcome: { outcome: "cancelled", evidence: ['postponed by the owner: decision D1 answered "Later" by the owner', "note: after the release"] }, resumed: { ok: true, status: "paused", continuation: { via: "none" } } })
  const run = store.readRun("demo")!
  expect([run.status, run.reason?.startsWith('postponed by the owner: decision D1 answered "Later"')]).toEqual(["paused", true])
  expect(store.all("demo").filter((e) => e.type === "wait-resumed")).toHaveLength(1)
  // an agent cannot lift it: it is the owner's
  expect(ocg(root, env, ["resume", "demo"]).code).toBe(1)
  expect(store.readRun("demo")!.status).toBe("paused")
}, 60_000)

test("an answer in neither list resolves and says it was not listed; a malformed list is refused", async () => {
  const { root, store, env, answer } = project()
  expect(ocg(root, env, ["wait", "demo", "--descriptor", descriptor("w1", 1, { onOption: { resolve: "Now" } }), "--no-await"]).body).toMatchObject({ ok: false, code: "E_WAIT_INVALID" })
  expect(ocg(root, env, ["wait", "demo", "--descriptor", descriptor("w1", 1, { onOption: { resolve: ["Now"], postpone: ["Later"] } }), "--no-await"]).body).toMatchObject({ ok: true })
  answer("D1", "Maybe")
  const done = await awaitAsync(root, env, "w1", 1)
  expect(done).toMatchObject({ ok: true, outcome: { outcome: "resolved", evidence: ['decision D1 answered "Maybe" by the owner', '"Maybe" is in neither onOption list; taken as resolve'] }, resumed: { status: "running" } })
  expect(store.readRun("demo")!.status).toBe("running")
}, 60_000)
