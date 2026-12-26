// T399: a real Pi, with this package loaded, runs a seeded goal to complete against a fake model in this process.
//
//   bun scripts/prove-pi-offline.ts [--pi <path to pi>]
//
// No spend and no network: Pi gets an empty HOME and agent dir, an environment built from nothing but PATH and the values
// below (no key can leak in), and one provider at 127.0.0.1. On macOS it also runs under a sandbox that denies every
// non-loopback connection, probed first; elsewhere `networkDenied` is false and only the first two hold. Everything lives
// in a temp folder that is removed at the end. This is not the live proof: no real model is involved.
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

const REPO = realpathSync(join(import.meta.dir, ".."))
const DIST = join(REPO, "dist", "cli.js")
const flag = process.argv.indexOf("--pi")
const PI = flag === -1 ? Bun.which("pi") : process.argv[flag + 1]
if (!PI) {
  console.error("prove-pi-offline: no pi on PATH; pass --pi <path>")
  process.exit(2)
}

const dir = realpathSync(mkdtempSync(join(tmpdir(), "ocg-pi-offline-")))
const at = (name: string) => join(dir, name)
const project = at("project")
const SESSION = "pi-offline-1"
const SANDBOX = '(version 1)(allow default)(deny network-outbound (remote ip))(allow network-outbound (remote ip "localhost:*"))'
const sandboxed = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")
const wrap = (cmd: string[]): string[] => (sandboxed ? ["/usr/bin/sandbox-exec", "-p", SANDBOX, ...cmd] : cmd)

type Message = { role?: string; content?: unknown }
const requests: Message[][] = []
/** The fake worker: idle on the first turn, write the file when the goal continues it, claim, then stop. */
function reply(messages: Message[]): { content: string } | { tool: string; args: Record<string, unknown> } {
  const results = messages.filter((m) => m.role === "tool").length
  if (requests.length === 1) return { content: "I will stop here." }
  if (results === 0) return { tool: "write", args: { path: "f", content: "proof\n" } }
  if (results === 1) return { tool: "bash", args: { command: `node '${DIST}' claim --summary 'wrote f' --evidence C1='f exists'` } }
  return { content: "Done." }
}
const server = createServer((req, res) => {
  let body = ""
  req.on("data", (c) => (body += c))
  req.on("end", () => {
    const messages = (JSON.parse(body) as { messages: Message[] }).messages
    requests.push(messages)
    const r = reply(messages)
    const send = (delta: unknown, finish: string | null) =>
      res.write(`data: ${JSON.stringify({ id: `c${requests.length}`, object: "chat.completion.chunk", created: 1, model: "fake-1", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
    res.setHeader("content-type", "text/event-stream")
    if ("tool" in r) send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${requests.length}`, type: "function", function: { name: r.tool, arguments: JSON.stringify(r.args) } }] }, null)
    else send({ role: "assistant", content: r.content }, null)
    send({}, "tool" in r ? "tool_calls" : "stop")
    res.end("data: [DONE]\n\n")
  })
})

const fail = (why: string, detail = ""): never => {
  throw new Error(detail ? `${why}\n${detail}` : why)
}

let code = 1
try {
  for (const name of ["home", "agent", "sessions", "project"]) mkdirSync(at(name))
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()))
  const base = { PATH: process.env.PATH ?? "", HOME: at("home"), TMPDIR: dir, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" }
  const run = (cmd: string[]) => {
    const r = spawnSync(cmd[0]!, cmd.slice(1), { cwd: project, env: base, encoding: "utf8", timeout: 60_000 })
    return { status: r.status, text: `${r.stdout ?? ""}${r.stderr ?? ""}` }
  }
  if (sandboxed) {
    // TEST-NET-1 is never routed: only a refusal by the sandbox answers at once, with EPERM.
    const probe = run(wrap(["node", "-e", 'require("net").connect(9,"192.0.2.1").on("error",e=>{console.log(e.code);process.exit()});setTimeout(()=>{console.log("OPEN");process.exit()},3000)']))
    if (probe.text.trim() !== "EPERM") fail("the sandbox did not deny a non-loopback connection", probe.text)
  }

  mkdirSync(join(project, ".cleo", "goals", "demo"), { recursive: true })
  writeFileSync(
    join(project, ".cleo", "goals", "demo", "goal.yaml"),
    'schema: goal/v1\nid: demo\ntitle: Pi offline proof\nintent:\n  verbatim: "write the file f"\noutcome: f exists\nnon_goals: [anything else]\ncriteria:\n  - id: C1\n    statement: the file f exists\n    check: {kind: file, path: f}\nverification:\n  mode: host\n',
  )
  for (const git of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "seed"]]) {
    const r = run(["git", ...git])
    if (r.status !== 0) fail(`git ${git[0]} failed`, r.text)
  }
  const started = run(["node", DIST, "start", "demo", "--session", SESSION])
  if (started.status !== 0) fail("cleo-goal start failed", started.text)

  writeFileSync(
    at("provider.mjs"),
    `export default (pi) => pi.registerProvider("fakeprov", { name: "Fake", baseUrl: "http://127.0.0.1:${(server.address() as AddressInfo).port}/v1", apiKey: "none", api: "openai-completions", models: [{ id: "fake-1", name: "fake-1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 1000 }] })\n`,
  )
  // -e loads this package through its `pi` manifest, as an installed package is loaded.
  const [bin, ...args] = wrap([PI, "-p", "begin", "--session-id", SESSION, "--provider", "fakeprov", "--model", "fake-1", "-e", at("provider.mjs"), "-e", REPO])
  const child = spawn(bin!, args, { cwd: project, env: { ...base, PI_CODING_AGENT_DIR: at("agent"), PI_CODING_AGENT_SESSION_DIR: at("sessions"), PI_OFFLINE: "1" }, stdio: ["ignore", "pipe", "pipe"] })
  let output = ""
  child.stdout.on("data", (c) => (output += c))
  child.stderr.on("data", (c) => (output += c))
  const timer = setTimeout(() => child.kill("SIGKILL"), 120_000)
  const exit = await new Promise<number | null>((done) => child.on("close", done).on("error", () => done(null)))
  clearTimeout(timer)
  if (exit !== 0) fail(`pi exited ${exit}`, output)

  const store = join(project, ".cleo", "goals", "demo")
  const state = JSON.parse(readFileSync(join(store, "run.json"), "utf8"))
  const ledger = readFileSync(join(store, "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>)
  const has = (type: string, more: Record<string, unknown> = {}) => ledger.some((l) => l.type === type && Object.entries(more).every(([k, v]) => l[k] === v))
  const checks = {
    complete: state.status === "complete" && has("complete"),
    harnessUpgraded: state.harness?.name === "pi" && has("harness", { name: "pi", previous: "unknown", source: "tick" }),
    boundToPiSession: state.bound?.sessionID === SESSION,
    continuedByTheGoal: JSON.stringify(requests[1]?.at(-1) ?? "").includes("goal_status"),
    claimedFromPiShell: has("claim", { source: "ocg-claim" }),
    hostVerified: state.criteria?.C1?.status === "pass" && state.criteria?.C1?.by === "host",
  }
  const ok = Object.values(checks).every(Boolean)
  console.log(JSON.stringify({ ok, pi: run([PI, "--version"]).text.trim(), networkDenied: sandboxed, modelRequests: requests.length, checks }, null, 2))
  if (!ok) console.error(output, "\n", ledger.map((l) => JSON.stringify(l)).join("\n"))
  code = ok ? 0 : 1
} catch (error) {
  console.error(`prove-pi-offline: ${error instanceof Error ? error.message : error}`)
} finally {
  server.close()
  rmSync(dir, { recursive: true, force: true })
}
process.exit(code)
