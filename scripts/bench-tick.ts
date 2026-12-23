// T330: tick (the in-process @cleocode/goal/tick export CLEO's Stop dispatcher calls) against the spawned
// `ocg tick` it replaces, on a git-repository fixture whose live goal has a `cleo:` block. Median of 20 runs each.
// The spawned bin gets a stub cleo CLI (OCGOAL_CLEO_BIN), the export a typed in-process CleoReader, as CLEO passes it.
// Before each timed tick the run, ledger and repository are reset outside the timing, so every run times the same tick:
//   no-op     every goal is terminal: the tick finds nothing to tick (prints nothing)
//   unchanged a live goal, nothing in the repository changed since the last tick: a turn with no progress
//   advance   a live goal, a file changed since the last tick: a turn with progress
//   bun run build:all && bun scripts/bench-tick.ts [--runs N] [--json]
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../src/contract/parse"
import { initialRun, type RunState } from "../src/engine/state"
import { Store } from "../src/engine/store"
import { measuredFingerprint } from "../src/util/git"

const ROOT = join(import.meta.dir, "..")
const { tick } = (await import(join(ROOT, "dist", "tick.js"))) as typeof import("../src/cli/tick")
const argv = process.argv.slice(2)
const runsAt = argv.indexOf("--runs")
const RUNS = runsAt === -1 ? 20 : Number(argv[runsAt + 1])

const SLUG = "demo"
const TASK = { id: "T171", title: "t", status: "pending" }
const CONTRACT = `schema: goal/v1\nid: ${SLUG}\ntitle: Goal ${SLUG}\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: f}\n  - id: C2\n    statement: the other file exists\n    check: {kind: file, path: g}\nbudget: {turns: 100}\ncleo:\n  tasks: [T171]\n`

const { OCGOAL_CLEO_BIN: _a, CLEO_GOAL_TICK_DEADLINE_MS: _b, CLEO_GOAL_TICK_TIMEOUT_MS: _c, GIT_DIR: _d, ...host } = process.env
const gitEnv = { ...host, GIT_AUTHOR_NAME: "b", GIT_AUTHOR_EMAIL: "b@b", GIT_COMMITTER_NAME: "b", GIT_COMMITTER_EMAIL: "b@b" }
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" })
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
}

type Case = "no-op" | "unchanged" | "advance"
/** A git repository with one committed source file and one goal; reset() puts the run back before each timed tick. */
async function fixture(scratch: string, name: Case) {
  const root = join(scratch, name)
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, "src.txt"), "0\n")
  git(root, "init", "-q")
  git(root, "add", ".")
  git(root, "commit", "-qm", "seed")
  const store = new Store(root)
  mkdirSync(store.dir(SLUG), { recursive: true })
  writeFileSync(store.contractPath(SLUG), CONTRACT)
  const parsed = parseContract(CONTRACT, { slug: SLUG })
  let edits = 0
  const reset = async () => {
    // advance: the repository moves between ticks, as an agent's edit would.
    if (name === "advance") writeFileSync(join(root, "src.txt"), `${++edits}\n`)
    const run: RunState = initialRun(parsed.contract!, { sessionID: "ses_bench", runId: "r1", lock: parsed.lock, now: 1000 })
    run.turn = 2
    run.harness = { name: "claude-code", version: null, capabilities: null } as unknown as RunState["harness"]
    run.fingerprint = name === "advance" ? "moved" : await measuredFingerprint(root, gitEnv)
    if (name === "no-op") run.status = "complete"
    rmSync(join(store.dir(SLUG), "run.json"), { force: true })
    rmSync(join(store.dir(SLUG), "ledger.jsonl"), { force: true })
    store.writeRun(run)
    store.ledger(SLUG, { type: "start", runId: run.runId })
  }
  await reset()
  return { root, reset }
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2
}
/** Median ms of fn over RUNS runs, each after an untimed reset; one warm-up run first. */
async function time(reset: () => Promise<void>, fn: () => unknown): Promise<number> {
  await reset()
  await fn()
  const ms: number[] = []
  for (let i = 0; i < RUNS; i++) {
    await reset()
    const t = performance.now()
    await fn()
    ms.push(performance.now() - t)
  }
  return median(ms)
}

const STOP = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_bench" })
const scratch = mkdtempSync(join(tmpdir(), "ocgoal-bench-tick-"))
try {
  const bin = join(scratch, "cleo")
  writeFileSync(bin, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(JSON.stringify(JSON.stringify({ success: true, data: { task: TASK } })))})\n`)
  chmodSync(bin, 0o755)
  const env = { ...gitEnv, CLEO_HOOK_PROVIDER: "claude-code" }
  const cleo = { task: () => TASK, children: () => [], sagaMembers: () => [], rollup: () => ({ total: 0, done: 0, active: 0, blocked: 0, pending: 0, completionPct: 0 }) }
  const expect = (name: Case, stdout: string) => {
    const live = name !== "no-op"
    if (live !== stdout.includes('"decision":"block"')) throw new Error(`${name}: unexpected tick output ${JSON.stringify(stdout)}`)
  }
  const medianMs: Record<string, number> = {}
  const speedup: Record<string, number> = {}
  for (const name of ["no-op", "unchanged", "advance"] as Case[]) {
    const { root, reset } = await fixture(scratch, name)
    const spawned = await time(reset, () => {
      const r = spawnSync("node", [join(ROOT, "dist", "cli.js"), "tick"], { cwd: root, input: STOP, env: { ...env, OCGOAL_CLEO_BIN: bin }, encoding: "utf8" })
      if (r.status !== 0) throw new Error(`ocg tick exited ${r.status}: ${r.stderr}`)
      expect(name, r.stdout)
    })
    const inProcess = await time(reset, async () => expect(name, await tick(STOP, { projectRoot: root, env, cleo })))
    medianMs[`${name} spawned`] = +spawned.toFixed(3)
    medianMs[`${name} in-process`] = +inProcess.toFixed(3)
    speedup[name] = +(spawned / inProcess).toFixed(1)
  }
  const result = { runs: RUNS, medianMs, speedup }
  if (argv.includes("--json")) console.log(JSON.stringify(result))
  else {
    console.log(`median of ${RUNS} runs (git repository, a goal with a cleo: block)`)
    for (const name of Object.keys(speedup))
      console.log(`  ${name.padEnd(10)} spawned dist/cli.js tick ${String(medianMs[`${name} spawned`]).padStart(9)} ms   tick() in-process ${String(medianMs[`${name} in-process`]).padStart(8)} ms  (${speedup[name]}x)`)
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
