import { expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { receiptTokenPath } from "../../src/engine/goal-wait"
import { initialRun, type RunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

// T455: a goal waits until a mail is acknowledged, read with the message's receipt token (a process without the mailbox lease cannot
// read replies). agentmbx is a stub that answers from a file. The token is a capability: it is kept in a file of the goal's own only.
const BIN = join(import.meta.dir, "../../cli/ocg.ts")
const TOKEN = "rt_secretsecret12345"
const CONTRACT = "schema: goal/v1\nid: demo\ntitle: Demo\nintent:\n  verbatim: \"x\"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: f}\nbudget: {turns: 100}\n"
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLEO_|CLAUDE|CODEX_|KIMI_|OCGOAL_|ORCA_)/.test(k))) as Record<string, string>

function project() {
  const root = mkdtempSync(join(tmpdir(), "mbx-wait-"))
  const store = new Store(root)
  mkdirSync(store.dir("demo"), { recursive: true })
  writeFileSync(store.contractPath("demo"), CONTRACT)
  const parsed = parseContract(CONTRACT, { slug: "demo" })
  store.writeRun(initialRun(parsed.contract!, { sessionID: "s1", runId: "r1", lock: parsed.lock, harness: { name: "claude", version: null, capabilities: null } as unknown as RunState["harness"] }))
  const state = join(root, "receipts.json")
  const mbx = join(root, "mbx-stub")
  // receipts <id> --token <t> --json: the state file, only for the right token
  writeFileSync(mbx, `#!/bin/sh\n[ "$1" = receipts ] && [ "$4" = '${TOKEN}' ] && [ -f '${state}' ] && exec cat '${state}'\necho "agentmbx: no message $2 that this receipt token covers" >&2; exit 1\n`)
  chmodSync(mbx, 0o755)
  const env = { ...clean, CLEO_HOOK_PROVIDER: "claude", CLAUDE_CODE_SESSION_ID: "s1", OCGOAL_CLEO_BIN: join(root, "no-cleo"), OCGOAL_MBX_BIN: mbx }
  const receipts = (truth: string) => writeFileSync(state, JSON.stringify({ id: "M1", recipients: [{ address: "lead@host", state: truth, truth }], summary: { total: 1, acked: truth === "acked" ? 1 : 0 } }))
  return { root, store, env, receipts }
}
const descriptor = (waitId: string, generation: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ version: 1, kind: "mbx", waitId, generation, holder: { goalSlug: "demo", runId: "r1" }, ref: "M1", refKind: "message", awaits: "ack", receiptToken: TOKEN, cadence: { minIntervalMs: 1000, maxIntervalMs: 2000, factor: 2 }, evaluation: "host", wake: "poll", onIdentityChange: "fail", reason: "the lead acknowledges", ...extra })
const ocg = (root: string, env: Record<string, string>, args: string[]) => {
  const r = spawnSync("bun", [BIN, ...args], { cwd: root, encoding: "utf8", env })
  return { code: r.status, out: r.stdout, body: JSON.parse(r.stdout.trim().split("\n").at(-1) || "{}") as Record<string, any>, stderr: r.stderr }
}
const raw = (root: string, env: Record<string, string>, args: string[]) => spawnSync("bun", [BIN, ...args], { cwd: root, encoding: "utf8", env }).stdout
const awaitAsync = (root: string, env: Record<string, string>, waitId: string, generation: number) =>
  new Promise<Record<string, any>>((resolve) => {
    const child = spawn("bun", [BIN, "await", "demo", "--wait", waitId, "--generation", String(generation)], { cwd: root, env })
    let out = ""
    child.stdout.on("data", (chunk) => (out += chunk))
    child.on("close", (code) => resolve({ exit: code, ...JSON.parse(out.trim().split("\n").at(-1) || "{}") }))
  })
/** Every file under dir, as text. */
const everything = (dir: string): string => readdirSync(dir, { withFileTypes: true }).map((e) => (e.isDirectory() ? everything(join(dir, e.name)) : e.name.startsWith(".receipt-") ? "" : readFileSync(join(dir, e.name), "utf8"))).join("\n")

test("a reply cannot be awaited: the wait is refused and says what to do instead", () => {
  const { root, store, env } = project()
  const refused = ocg(root, env, ["wait", "demo", "--descriptor", descriptor("w1", 1, { refKind: "thread", awaits: "reply", receiptToken: undefined }), "--no-await"])
  expect(refused).toMatchObject({ code: 1, body: { ok: false, code: "E_WAIT_UNSUPPORTED", reason: expect.stringContaining("Ask for an acknowledgement instead (awaits: ack") } })
  // and an ack needs the receipt token
  expect(ocg(root, env, ["wait", "demo", "--descriptor", descriptor("w1", 1, { receiptToken: undefined }), "--no-await"]).body).toMatchObject({ ok: false, code: "E_WAIT_INVALID" })
  expect(store.readRun("demo")!.status).toBe("running")
})

test("an ack wait ends once the mail is acknowledged; the token is only in its own 0600 file, never in run, ledger, status, evidence or export", async () => {
  const { root, store, env, receipts } = project()
  receipts("read")
  expect(ocg(root, env, ["wait", "demo", "--descriptor", descriptor("w1", 1), "--no-await"]).body).toMatchObject({ ok: true, kind: "mbx" })
  const kept = receiptTokenPath(store.locate("demo"), "w1")
  expect([readFileSync(kept, "utf8"), (statSync(kept).mode & 0o777).toString(8)]).toEqual([TOKEN, "600"])
  expect(store.readRun("demo")!.wait).toMatchObject({ kind: "mbx", receiptTokenKept: true })
  const loop = awaitAsync(root, env, "w1", 1)
  const deadline = Date.now() + 20_000
  while (!store.all("demo").some((e) => e.type === "wait-checked") && Date.now() < deadline) await Bun.sleep(50)
  expect(store.readRun("demo")!.status).toBe("waiting")
  receipts("acked")
  const done = await loop
  expect(done).toMatchObject({ ok: true, result: "resolved", outcome: { outcome: "resolved", evidence: ["mbx M1 acknowledged by lead@host"] }, resumed: { ok: true, status: "running" } })
  expect(store.all("demo").filter((e) => e.type === "wait-resumed")).toHaveLength(1)
  const status = raw(root, env, ["status", "--json", "demo"])
  const exported = raw(root, env, ["export", "--json", "--slug", "demo"])
  expect(status.length).toBeGreaterThan(10)
  // export carries files as base64: decode every one, and no kept token file is listed
  const goal = JSON.parse(exported).goals[0]
  const files = [...Object.values(goal.primary).filter(Boolean), ...goal.files] as Array<{ base64: string; path?: string }>
  const decoded = files.map((f) => Buffer.from(f.base64, "base64").toString("utf8")).join("\n")
  expect(decoded).toContain("receiptTokenKept")
  expect(goal.files.some((f: { path: string }) => f.path.includes(".receipt-"))).toBe(false)
  for (const [where, text] of [["goal folder", everything(store.locate("demo"))], ["status", status], ["export", decoded + exported]] as const) expect(text.includes(TOKEN), where).toBe(false)
  // the wait is over: its token is gone
  expect(existsSync(kept)).toBe(false)
  expect(readdirSync(store.locate("demo")).filter((name) => name.startsWith(".receipt-"))).toEqual([])
}, 60_000)

test("a token AgentMBX does not know ends the wait with that reason instead of waiting for ever", async () => {
  const { root, store, env } = project()
  expect(ocg(root, env, ["wait", "demo", "--descriptor", descriptor("w1", 1, { receiptToken: "rt_notthetoken999" }), "--no-await"]).body).toMatchObject({ ok: true })
  const done = await awaitAsync(root, env, "w1", 1)
  expect(done).toMatchObject({ ok: true, outcome: { outcome: "error", error: expect.stringContaining("AgentMBX refused the receipt token") } })
  expect(store.readRun("demo")!.status).toBe("running")
  expect(readdirSync(store.locate("demo")).filter((name) => name.startsWith(".receipt-"))).toEqual([])
}, 60_000)

test("the token goes when the wait expires, when the wait is cleared, and when the goal is aborted and archived", async () => {
  const tokens = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((name) => name.startsWith(".receipt-")) : [])
  // expired
  const a = project()
  a.receipts("read")
  expect(ocg(a.root, a.env, ["wait", "demo", "--descriptor", descriptor("w1", 1, { expiresAt: Date.now() + 1500 }), "--no-await"]).body).toMatchObject({ ok: true })
  expect(tokens(a.store.locate("demo"))).toHaveLength(1)
  expect(await awaitAsync(a.root, a.env, "w1", 1)).toMatchObject({ ok: true, outcome: { outcome: "expired" } })
  expect(tokens(a.store.locate("demo"))).toEqual([])
  // cleared by a write that drops the wait (an owner's pause does that)
  const b = project()
  expect(ocg(b.root, b.env, ["wait", "demo", "--descriptor", descriptor("w1", 1), "--no-await"]).body).toMatchObject({ ok: true })
  const run = b.store.readRun("demo")!
  run.wait = undefined
  run.status = "paused"
  run.reason = "paused by you"
  expect(b.store.writeRun(run).written).toBe(true)
  expect(tokens(b.store.locate("demo"))).toEqual([])
  // aborted and archived
  const c = project()
  expect(ocg(c.root, c.env, ["wait", "demo", "--descriptor", descriptor("w1", 1), "--no-await"]).body).toMatchObject({ ok: true })
  const dir = c.store.locate("demo")
  // an abort ends the wait with the goal, even when the write leaves the wait in place
  const aborted = c.store.readRun("demo")!
  aborted.status = "aborted"
  aborted.reason = "aborted by you"
  expect(c.store.writeRun(aborted).written).toBe(true)
  expect(tokens(dir)).toEqual([])
  // and a token left behind by anything does not travel into the archive
  writeFileSync(join(dir, ".receipt-stray.token"), TOKEN)
  const archived = ocg(c.root, { ...c.env, CLAUDE_CODE_SESSION_ID: "owner" }, ["archive", "demo"])
  expect(archived.code, archived.stderr).toBe(0)
  expect(tokens(c.store.archivedPath("demo"))).toEqual([])
}, 60_000)

test("what AgentMBX prints is read with the token replaced, so no error line carries it", async () => {
  const { root, store, env } = project()
  const loud = join(root, "loud-mbx")
  writeFileSync(loud, `#!/bin/sh\necho "agentmbx: store busy while reading receipts for $2 with token $4" >&2; exit 5\n`)
  chmodSync(loud, 0o755)
  const e = { ...env, OCGOAL_MBX_BIN: loud }
  expect(ocg(root, e, ["wait", "demo", "--descriptor", descriptor("w1", 1, { maxChecks: 2 }), "--no-await"]).body).toMatchObject({ ok: true })
  await awaitAsync(root, e, "w1", 1)
  const ledger = readFileSync(join(store.locate("demo"), "ledger.jsonl"), "utf8")
  expect(ledger).toContain("with token rt_…")
  expect(ledger.includes(TOKEN)).toBe(false)
}, 60_000)
