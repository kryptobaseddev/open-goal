// T324: readStatus (the in-process @cleocode/goal/status reader CLEO calls) against
// the spawned `ocg status --json` it replaces, on a 20-goal fixture built the way
// test/unit/status-reader.test.ts builds its own. Median of 20 runs each.
// The rollup case gives the newest live goal a `cleo:` block: readStatus gets a typed
// in-process CleoReader (as CLEO passes it), the spawned bin a stub cleo CLI.
//   bun run build:all && bun scripts/bench-status.ts [--runs N] [--json]
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../src/contract/parse"
import { initialRun } from "../src/engine/state"
import { Store } from "../src/engine/store"

const ROOT = join(import.meta.dir, "..")
const { readStatus } = (await import(join(ROOT, "dist", "status.js"))) as typeof import("../src/cli/status")
const argv = process.argv.slice(2)
const runsAt = argv.indexOf("--runs")
const RUNS = runsAt === -1 ? 20 : Number(argv[runsAt + 1])
const GOALS = 20

const CLEO_BLOCK = "cleo:\n  tasks: [T171]\n"
const TASK = { id: "T171", title: "t", status: "pending" }
const CONTRACT = (slug: string, rollup = false) =>
  `schema: goal/v1\nid: ${slug}\ntitle: Goal ${slug}\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: f}\n  - id: C2\n    statement: the other file exists\n    check: {kind: file, path: g}\nbudget: {turns: 10}\n${rollup ? CLEO_BLOCK : ""}`

/** GOALS goals, each with a contract, a run and a ledger; one of them is the newest live run. */
function fixture(scratch: string, rollup = false): string {
  const root = join(scratch, rollup ? "rollup" : "project")
  const store = new Store(root)
  for (let i = 0; i < GOALS; i++) {
    const slug = `goal-${String(i).padStart(2, "0")}`
    mkdirSync(store.dir(slug), { recursive: true })
    const text = CONTRACT(slug, rollup && i === GOALS - 1)
    writeFileSync(store.contractPath(slug), text)
    const parsed = parseContract(text, { slug })
    const run = initialRun(parsed.contract!, { sessionID: "ses_bench", runId: `r${i}`, lock: parsed.lock, now: 1000 + i })
    run.turn = 2
    run.criteria.C1 = { status: "pass", by: "host", detail: "exists", rejections: 0 }
    if (i % 4 === 0) run.status = "complete"
    store.writeRun(run)
    store.ledger(slug, { type: "start", runId: run.runId })
    store.ledger(slug, { type: "turn", kind: "tick", turn: 1 })
  }
  return root
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2
}
async function time(fn: () => unknown): Promise<number> {
  await fn() // warm-up, not counted
  const ms: number[] = []
  for (let i = 0; i < RUNS; i++) {
    const t = performance.now()
    await fn()
    ms.push(performance.now() - t)
  }
  return median(ms)
}

const scratch = mkdtempSync(join(tmpdir(), "ocgoal-bench-status-"))
try {
  const root = fixture(scratch)
  const { OCGOAL_CLEO_BIN: _, ...env } = process.env
  const spawned = await time(() => {
    const r = spawnSync("node", [join(ROOT, "dist", "cli.js"), "status", "--json"], { cwd: root, env, encoding: "utf8" })
    if (r.status !== 0) throw new Error(`ocg status exited ${r.status}: ${r.stderr}`)
  })
  const all = await time(() => readStatus(root, { env }))
  const one = await time(() => readStatus(root, { slug: "goal-01", env }))
  const rollupRoot = fixture(scratch, true)
  const bin = join(scratch, "cleo")
  writeFileSync(bin, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(JSON.stringify(JSON.stringify({ success: true, data: { task: TASK } })))})\n`)
  chmodSync(bin, 0o755)
  const spawnedRollup = await time(() => {
    const r = spawnSync("node", [join(ROOT, "dist", "cli.js"), "status", "--json"], { cwd: rollupRoot, env: { ...env, OCGOAL_CLEO_BIN: bin }, encoding: "utf8" })
    if (r.status !== 0 || !JSON.parse(r.stdout).cleo) throw new Error(`ocg status (rollup) exited ${r.status}: ${r.stderr}`)
  })
  const cleo = { task: () => TASK, children: () => [], sagaMembers: () => [], rollup: () => ({ total: 0, done: 0, active: 0, blocked: 0, pending: 0, completionPct: 0 }) }
  const rollup = await time(async () => {
    if (!(await readStatus(rollupRoot, { env, cleo })).cleo) throw new Error("no rollup")
  })
  const result = {
    goals: GOALS,
    runs: RUNS,
    medianMs: { spawned: +spawned.toFixed(3), allGoals: +all.toFixed(3), oneGoal: +one.toFixed(3), spawnedRollup: +spawnedRollup.toFixed(3), rollup: +rollup.toFixed(3) },
    speedup: { allGoals: +(spawned / all).toFixed(1), oneGoal: +(spawned / one).toFixed(1), rollup: +(spawnedRollup / rollup).toFixed(1) },
  }
  if (argv.includes("--json")) console.log(JSON.stringify(result))
  else {
    console.log(`${GOALS} goals, median of ${RUNS} runs`)
    console.log(`  spawned dist/cli.js status --json  ${result.medianMs.spawned} ms`)
    console.log(`  readStatus all goals               ${result.medianMs.allGoals} ms  (${result.speedup.allGoals}x)`)
    console.log(`  readStatus one goal                ${result.medianMs.oneGoal} ms  (${result.speedup.oneGoal}x)`)
    console.log(`  with a cleo: block (rollup):`)
    console.log(`  spawned, stub cleo CLI             ${result.medianMs.spawnedRollup} ms`)
    console.log(`  readStatus, typed CleoReader       ${result.medianMs.rollup} ms  (${result.speedup.rollup}x)`)
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
