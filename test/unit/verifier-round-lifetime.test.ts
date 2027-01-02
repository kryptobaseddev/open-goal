import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun } from "../../src/engine/state"
import { Store } from "../../src/engine/store"
import { LOOKS_UP_ON_THE_CHILDS_PATH, stubClis, stubEnv } from "./verifier-cli.fixture"

// T210, review of #164: a verifier round must not run on with nobody to read it. T462: a round is meant to outlive the Stop that
// started it, so it lives on while the run names it, and ends when it does not. CLEO's dispatcher ends a tick that overruns its deadline
// with SIGTERM and then SIGKILL. A round runs detached, in its own process group, so that the budget kill can signal the whole
// group; that is also why it would outlive a killed tick, spending model credits with nobody to read it. Two guards, both
// proved here with real processes and real signals:
//   - a tick that is told to stop names its round in the run and keeps the claim open, then dies as the signal asked; the round's
//     own process (`cleo-goal judge`) ends the round once its tick is gone and the run does not name it;
//   - each round's watchdog, a POSIX shell that leads the group, watches for its parent and kills its own group
//     when that is gone, which is what holds when it was SIGKILLed and no handler could run.
// The tick is a real process: `bun cli/ocg.ts tick`, and the published bin `node dist/cli.js` on plain Node. The CLI is a
// stub that sleeps, on a PATH of its own, so nothing real can be reached. No `ps` flags: processes are probed with kill(pid, 0).

const BIN = join(import.meta.dir, "..", "..", "cli", "ocg.ts")
const DIST = join(import.meta.dir, "..", "..", "dist", "cli.js")
const BUN = Bun.which("bun")
/** The node binary itself. `which node` may answer a version-manager's shim, which cannot resolve once a child's PATH is only the stub directory, so node is asked where it really is. */
const NODE = (() => {
  const which = Bun.which("node")
  if (!which) return undefined
  const real = Bun.spawnSync(["node", "-p", "process.execPath"], { env: process.env as Record<string, string>, stdout: "pipe", stderr: "pipe" })
  return real.exitCode === 0 ? real.stdout.toString().trim() || which : which
})()
const RUNNERS: Array<[string, string[]]> = [
  ["bun source", [BUN!, BIN]],
  ...(NODE ? ([["node dist/cli.js", [NODE, DIST]]] as Array<[string, string[]]>) : []),
]
const RUNNER = join(import.meta.dir, "..", "..", "src", "verify", "runner.ts")

const SLUG = "alive"
const RUN = "run-1"
const PROOF_LINE = "status: the migration is explained for every behaviour change"
const TEXT = `schema: goal/v1
id: ${SLUG}
title: a round that must not outlive its tick
intent:
  verbatim: "end a verifier round with the tick that started it"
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

const dirs: string[] = []
const ticks: ChildProcess[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})
afterEach(() => {
  // Nothing a failing test started may outlive it.
  for (const tick of ticks) {
    try {
      process.kill(tick.pid!, "SIGKILL")
    } catch {
      // already gone
    }
  }
  ticks.length = 0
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

/** The first instant, within `withinMs`, at which none of `pids` is alive any more; null if one still is. */
async function allGone(pids: number[], withinMs: number): Promise<number | null> {
  const started = Date.now()
  while (Date.now() - started < withinMs) {
    if (pids.every((pid) => !alive(pid))) return Date.now() - started
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return null
}

/** Start a real tick on a project whose verifier criterion has a claim pending, and wait until its round is running. */
async function tickInARound(cmd: string[]) {
  const root = mkdtempSync(join(tmpdir(), "ocgoal-round-lifetime-"))
  dirs.push(root)
  const dir = join(root, ".opencode", "goals", SLUG)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "goal.yaml"), TEXT)
  writeFileSync(join(root, "proof.txt"), `${PROOF_LINE}\n`)
  const stub = stubClis((d) => dirs.push(d))
  const store = new Store(root)
  const state = { ...initialRun(parsed.contract!, { sessionID: "ses_worker", runId: RUN, lock: parsed.lock, now: 1 }), status: "running" as const, turn: 3, claim: { at: 2, turn: 3, summary: "wrote proof.txt", evidence: { C1: "proof.txt exists", C2: "it explains the migration" } } }
  expect(store.writeRun(state).written).toBe(true)
  store.ledger(SLUG, { type: "start", runId: RUN, lock: parsed.lock, sessionID: "ses_worker" })
  // The stub CLI is the only thing on the PATH the tick is given, and it hangs, as a verifier round that never answers.
  const tick = spawn(cmd[0]!, [...cmd.slice(1), "tick"], { cwd: root, env: { ...(process.env as Record<string, string>), ...stubEnv(stub.dir, { CLEO_HOOK_PROVIDER: "claude-code", mode: "hang" }) }, stdio: ["pipe", "pipe", "pipe"] })
  ticks.push(tick)
  let said = ""
  tick.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
    said += chunk
  })
  tick.stdout!.resume()
  tick.stdin!.end(STOP)
  // The round is running once the stub has written its own pid.
  const pidFile = join(stub.dir, "recorded", "pid")
  for (let i = 0; i < 900 && !existsSync(pidFile); i++) {
    if (tick.exitCode !== null || tick.signalCode !== null) throw new Error(`the tick ended before its round started (${tick.exitCode ?? tick.signalCode}):\n${said}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  expect(existsSync(pidFile)).toBe(true)
  for (let i = 0; i < 100 && !existsSync(join(stub.dir, "recorded", "sleep-pid")); i++) await new Promise((resolve) => setTimeout(resolve, 20))
  return { tick, stub, root, runFile: readFileSync(join(dir, "run.json"), "utf8"), said: () => said }
}

/** What the tick did when it was signalled: it must end, and not hang on the round's pipes. */
function ended(tick: ChildProcess, withinMs: number): Promise<{ code: number | null; signal: NodeJS.Signals | null } | null> {
  return new Promise((resolve) => {
    if (tick.exitCode !== null || tick.signalCode !== null) return resolve({ code: tick.exitCode, signal: tick.signalCode })
    const timer = setTimeout(() => resolve(null), withinMs)
    tick.once("close", (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal })
    })
  })
}

/** How the signal asked the tick to end: by the signal itself, or, on a runtime with a default handler, by its 128 + n. */
const ASKED: Record<string, number | null> = { SIGTERM: 143, SIGINT: 130, SIGHUP: 129 }
const endedAsAsked = (signal: NodeJS.Signals | null, code: number | null, asked: string) => signal === asked || (signal === null && code === ASKED[asked])

describe.each(RUNNERS)("a verifier round and the end of its tick (%s)", (_name, cmd) => {
  test.skipIf(!LOOKS_UP_ON_THE_CHILDS_PATH)("SIGTERM to the tick: it ends as the signal asked, the round goes on for the next Stop with the claim open, and ends once the run no longer names it", async () => {
    const { tick, stub, runFile, root, said } = await tickInARound(cmd)
    const { pid, watchdog, sleepPid } = stub.recorded()
    expect(alive(pid)).toBe(true)
    expect(alive(watchdog)).toBe(true)
    // The tick is in its round, holding the run in `verifying`.
    expect(JSON.parse(runFile).status).toBe("verifying")

    process.kill(tick.pid!, "SIGTERM")
    const end = await ended(tick, 10_000)
    expect(end, `the tick did not end:\n${said()}`).not.toBeNull()
    expect(endedAsAsked(end!.signal, end!.code, "SIGTERM")).toBe(true)
    // T212: the signal handler wrote the interruption before the tick ended, so the run is not left verifying; T462: nor is its claim lost
    const file = join(root, ".opencode", "goals", SLUG, "run.json")
    const after = JSON.parse(readFileSync(file, "utf8"))
    expect(after).toMatchObject({ status: "running", claim: { at: 2, summary: "wrote proof.txt" }, round: { claimAt: 2 } })
    expect(after.verdict).toBeUndefined()
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    expect([alive(pid), alive(watchdog), alive(after.round.pid)]).toEqual([true, true, true])
    const { round, ...without } = after
    writeFileSync(file, JSON.stringify(without))
    const gone = await allGone([pid, sleepPid!, watchdog, round.pid], 3_000)
    expect(gone, `the round goes on with nobody to read it (stub ${alive(pid)}, watchdog ${alive(watchdog)})`).not.toBeNull()
    expect(readFileSync(join(root, ".opencode", "goals", SLUG, "ledger.jsonl"), "utf8")).toContain('"type":"verify-interrupted"')
  }, 60_000)

  test.skipIf(!LOOKS_UP_ON_THE_CHILDS_PATH)("SIGKILL to the tick, so no handler can run and the run does not name the round: it ends within three seconds", async () => {
    const { tick, stub } = await tickInARound(cmd)
    const { pid, watchdog, sleepPid } = stub.recorded()
    expect(alive(pid)).toBe(true)

    process.kill(tick.pid!, "SIGKILL")
    const end = await ended(tick, 10_000)
    expect(end).toEqual({ code: null, signal: "SIGKILL" })
    const gone = await allGone([pid, sleepPid!, watchdog], 3_000)
    expect(gone, `the round outlived its tick (stub ${alive(pid)}, watchdog ${alive(watchdog)})`).not.toBeNull()
  }, 60_000)
})

test("the watchdog script behaves the same under every POSIX shell on this machine, not only the one the runner starts", async () => {
  // The product starts the watchdog with /bin/sh, which is bash here and dash on a Linux CI runner. The script is taken from
  // the runner's source, so this holds the text that ships.
  const source = readFileSync(RUNNER, "utf8")
  const watchdog = /const WATCHDOG = `([\s\S]*?)`\n/.exec(source)?.[1]
  expect(watchdog).toContain('-s KILL -- -$$')
  const shells = ["/bin/sh", "/bin/dash", "/bin/zsh", "/bin/bash", "/usr/bin/sh"].filter((shell) => existsSync(shell))
  expect(shells.length).toBeGreaterThan(0)
  for (const shell of shells) {
    // A CLI that exits by itself: the watchdog exits with its status.
    expect(spawnSync(shell, ["-c", watchdog!, shell, "/bin/sh", "-c", "exit 3"]).status, shell).toBe(3)
    // A CLI that is not on the PATH: 127.
    expect(spawnSync(shell, ["-c", watchdog!, shell, join(tmpdir(), "ocgoal-no-such-cli")]).status, shell).toBe(127)
    // The prompt on stdin reaches the CLI, and its argv is passed as arguments, untouched.
    const seen = spawnSync(shell, ["-c", watchdog!, shell, "/bin/sh", "-c", 'cat; printf "%s\\n" "$@"', "zero", "a b", "--json", "--settings", "{ }"], { encoding: "utf8", input: "THE PROMPT ON STDIN\n" })
    expect(seen.stdout, shell).toBe('THE PROMPT ON STDIN\na b\n--json\n--settings\n{ }\n')
    // A CLI that exits at once is noticed without a long wait.
    const t0 = Date.now()
    expect(spawnSync(shell, ["-c", watchdog!, shell, "/bin/sh", "-c", "exit 0"]).status, shell).toBe(0)
    expect(Date.now() - t0, shell).toBeLessThan(1_500)
  }
})

test.skipIf(!NODE)("the watchdog kills its own group when the process that started the round dies, under every POSIX shell on this machine", async () => {
  const source = readFileSync(RUNNER, "utf8")
  const watchdog = /const WATCHDOG = `([\s\S]*?)`\n/.exec(source)?.[1]
  const scratch = mkdtempSync(join(tmpdir(), "ocgoal-watchdog-"))
  dirs.push(scratch)
  const shells = ["/bin/sh", "/bin/dash", "/bin/zsh", "/bin/bash"].filter((shell) => existsSync(shell))
  expect(shells.length).toBeGreaterThan(0)
  for (const shell of shells) {
    // A "tick" of our own, since the test process must stay alive: it starts the watchdog detached, exactly as the runner does.
    const pidFile = join(scratch, `${shell.replace(/\W/g, "_")}.pid`)
    rmSync(pidFile, { force: true })
    const tick = spawn(
      NODE!,
      [
        "-e",
        `const { spawn } = require("node:child_process");
         spawn(${JSON.stringify(shell)}, ["-c", ${JSON.stringify(watchdog)}, ${JSON.stringify(shell)}, "/bin/sh", "-c", ${JSON.stringify(`echo $$ > "${pidFile}"; exec /bin/sleep 30`)}], { detached: true, stdio: ["pipe", "pipe", "pipe"] }).stdin.end("");
         setInterval(() => {}, 1000);`,
      ],
      { stdio: "ignore" },
    )
    ticks.push(tick)
    for (let i = 0; i < 500 && !existsSync(pidFile); i++) await new Promise((resolve) => setTimeout(resolve, 20))
    expect(existsSync(pidFile), shell).toBe(true)
    const cli = Number(readFileSync(pidFile, "utf8"))
    expect(alive(cli), shell).toBe(true)
    process.kill(tick.pid!, "SIGKILL")
    // About 200 ms is the watchdog's own pause; two seconds is the bound the review asked for.
    const gone = await allGone([cli], 2_000)
    expect(gone, `${shell}: the round outlived the tick that started it`).not.toBeNull()
  }
}, 60_000)
