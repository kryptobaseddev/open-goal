import { afterAll, expect, test } from "bun:test"
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun } from "../../src/engine/state"
import { Store } from "../../src/engine/store"
import { LOOKS_UP_ON_THE_CHILDS_PATH, stubClis, stubEnv } from "./verifier-cli.fixture"

// T210 (review of #164 round 2): the in-process export (`@cleocode/goal/tick`, src/cli/tick.ts runTick) is a library call
// inside a host process (CLEO's dispatcher calls it in-process now). It must never touch the host's signal listeners and
// must never end the host: the bin `ocg tick` alone installs the stop handler that ends the rounds it started. Here a real
// host process with its own SIGTERM listener calls runTick with a verifier round hanging; a SIGTERM reaches the host: its
// own listener still runs and the host survives. A SIGKILL of the host still ends the round, through its watchdog.

const SLUG = "alive"
const RUN = "run-1"
const PROOF_LINE = "status: the migration is explained for every behaviour change"
const TEXT = `schema: goal/v1
id: ${SLUG}
title: a round that must not outlive its host
intent:
  verbatim: "keep the host's signals its own"
outcome: proof.txt exists and the work is independently confirmed
non_goals: [anything else]
criteria:
  - id: C1
    statement: proof.txt SHALL exist
    check: {kind: file, path: proof.txt}
  - id: C2
    statement: the work SHALL be independently confirmed
    check: {kind: verifier, ask: "Does proof.txt explain the migration?"}
`
const parsed = parseContract(TEXT, { slug: SLUG })
const STOP = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_worker" })
const REPO = join(import.meta.dir, "..", "..")

const dirs: string[] = []
const hosts: ChildProcess[] = []
afterAll(() => {
  for (const host of hosts) {
    try {
      process.kill(host.pid!, "SIGKILL")
    } catch {
      // already gone
    }
  }
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

function alive(pid: number | undefined): boolean {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function gone(pid: number, withinMs: number): Promise<boolean> {
  const started = Date.now()
  while (Date.now() - started < withinMs) {
    if (!alive(pid)) return true
    await new Promise((r) => setTimeout(r, 20))
  }
  return !alive(pid)
}

test.skipIf(!LOOKS_UP_ON_THE_CHILDS_PATH)("an in-process tick leaves a host's own SIGTERM listener alone and does not end the host; a SIGKILL of the host still ends the round", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocgoal-signals-host-"))
  dirs.push(root)
  const dir = join(root, ".opencode", "goals", SLUG)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "goal.yaml"), TEXT)
  writeFileSync(join(root, "proof.txt"), `${PROOF_LINE}\n`)
  const store = new Store(root)
  const state = { ...initialRun(parsed.contract!, { sessionID: "ses_worker", runId: RUN, lock: parsed.lock, now: 1 }), status: "running" as const, turn: 3, claim: { at: 2, turn: 3, summary: "wrote proof.txt", evidence: { C1: "proof.txt exists", C2: "it explains the migration" } } }
  expect(store.writeRun(state).written).toBe(true)
  store.ledger(SLUG, { type: "start", runId: RUN, lock: parsed.lock, sessionID: "ses_worker" })
  const stub = stubClis((d) => dirs.push(d))
  const sawFile = join(root, "host-saw")
  const script = join(root, "host.ts")
  writeFileSync(
    script,
    `// The host process: its own SIGTERM listener, then an in-process tick whose verifier round hangs.
import { writeFileSync } from "node:fs"
import { runTick } from ${JSON.stringify(join(REPO, "src", "cli", "tick.ts"))}
process.on("SIGTERM", () => {
  writeFileSync(process.env.HOST_SAW!, "host-handler-ran")
})
await runTick(process.env.STOP_PAYLOAD!, { projectRoot: process.env.HOST_ROOT!, env: process.env as Record<string, string>, log: () => {} })
`,
  )
  const host = spawn(Bun.which("bun")!, [script], {
    cwd: root,
    env: { ...(stubEnv(stub.dir, { mode: "hang", CLEO_HOOK_PROVIDER: "claude-code" }) as Record<string, string>), PATH: `${stub.dir}:${process.env.PATH}`, HOST_SAW: sawFile, HOST_ROOT: root, STOP_PAYLOAD: STOP },
    stdio: ["ignore", "ignore", "pipe"],
  })
  hosts.push(host)
  let said = ""
  host.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
    said += chunk
  })
  // the round is running once the stub has written its pid. T344: the stub creates the file before it holds its content, so
  // the wait is for a pid that parses (the round used to be read as started on an empty file, 2 runs in 5 failing).
  const pidFile = join(stub.dir, "recorded", "pid")
  let stubPid = 0
  for (let i = 0; i < 900 && !(stubPid > 0); i++) {
    if (host.exitCode !== null || host.signalCode !== null) throw new Error(`the host ended before its round started (${host.exitCode ?? host.signalCode}):\n${said}`)
    try {
      stubPid = Number(readFileSync(pidFile, "utf8").trim())
    } catch {
      stubPid = 0 // not there yet
    }
    if (!(stubPid > 0)) await new Promise((r) => setTimeout(r, 20))
  }
  expect(stubPid).toBeGreaterThan(0)
  expect(alive(stubPid)).toBe(true)

  // SIGTERM to the host: its own listener runs (the library installed none and removed none), and the host lives on
  process.kill(host.pid!, "SIGTERM")
  for (let i = 0; i < 100 && !existsSync(sawFile); i++) await new Promise((r) => setTimeout(r, 20))
  expect(existsSync(sawFile), `the host's own SIGTERM listener never ran (host ${host.signalCode ?? host.exitCode ?? "alive"}):\n${said}`).toBe(true)
  expect(readFileSync(sawFile, "utf8")).toBe("host-handler-ran")
  await new Promise((r) => setTimeout(r, 400))
  expect(host.exitCode).toBeNull()
  expect(host.signalCode).toBeNull()
  expect(alive(host.pid!)).toBe(true)

  // a SIGKILL of the host no handler can catch: the round's watchdog sees its parent gone and ends the round
  process.kill(host.pid!, "SIGKILL")
  await new Promise<void>((resolve) => host.on("exit", () => resolve()))
  expect(await gone(stubPid, 3_000), `the round outlived its host (stub ${alive(stubPid)})`).toBe(true)
}, 60_000)
