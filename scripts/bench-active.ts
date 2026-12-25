// T355: activeGoalForSession (@cleocode/goal/status) on a 20-goal store, each sample a fresh Node process: in-process is the
// import of dist/status.js plus one call, timed inside that process; through the bin is the whole `node dist/cli.js active`.
//   bun run build:all && bun scripts/bench-active.ts [--runs N]
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../src/contract/parse"
import { initialRun } from "../src/engine/state"
import { Store } from "../src/engine/store"

const ROOT = join(import.meta.dir, "..")
const argv = process.argv.slice(2)
const runsAt = argv.indexOf("--runs")
const RUNS = runsAt === -1 ? 50 : Number(argv[runsAt + 1])
const GOALS = 20
const CONTRACT = (slug: string) =>
  `schema: goal/v1\nid: ${slug}\ntitle: Goal ${slug}\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: f}\nbudget: {turns: 10, wall: 60m}\n`

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2
}

const scratch = mkdtempSync(join(tmpdir(), "ocgoal-bench-active-"))
try {
  // 20 goals: a quarter finished, the rest live and bound each to its own session; the probe asks for the newest one's.
  const root = join(scratch, "project")
  const store = new Store(root)
  for (let i = 0; i < GOALS; i++) {
    const slug = `goal-${String(i).padStart(2, "0")}`
    mkdirSync(store.dir(slug), { recursive: true })
    writeFileSync(store.contractPath(slug), CONTRACT(slug))
    const parsed = parseContract(CONTRACT(slug), { slug })
    const run = initialRun(parsed.contract!, { sessionID: `ses_${i}`, runId: `r${i}`, lock: parsed.lock, now: 1000 + i })
    run.turn = 2
    run.activeSince = null
    run.activeMs = 30 * 60_000
    run.bound = { harness: "claude", sessionID: `ses_${i}`, at: 1000 + i }
    if (i % 4 === 0) run.status = "complete"
    store.writeRun(run)
  }
  const session = `ses_${GOALS - 1}`
  const probe = `const t = performance.now(); const m = await import(${JSON.stringify(join(ROOT, "dist", "status.js"))}); const a = m.activeGoalForSession({ sessionId: ${JSON.stringify(session)}, root: process.cwd() }); process.stdout.write(JSON.stringify({ ms: performance.now() - t, a }))`
  const inProcess: number[] = []
  const bin: number[] = []
  let answer: unknown
  for (let i = 0; i <= RUNS; i++) {
    const r = spawnSync("node", ["--input-type=module", "-e", probe], { cwd: root, encoding: "utf8" })
    if (r.status !== 0) throw new Error(`probe exited ${r.status}: ${r.stderr}`)
    const out = JSON.parse(r.stdout) as { ms: number; a: unknown }
    const t = performance.now()
    const b = spawnSync("node", [join(ROOT, "dist", "cli.js"), "active", "--session", session, "--json"], { cwd: root, encoding: "utf8" })
    const binMs = performance.now() - t
    if (b.status !== 0 || JSON.stringify(JSON.parse(b.stdout)) !== JSON.stringify(out.a)) throw new Error(`ocg active disagrees: ${b.stdout} ${b.stderr}`)
    answer = out.a
    if (i === 0) continue // warm-up, not counted
    inProcess.push(out.ms)
    bin.push(binMs)
  }
  console.log(JSON.stringify({ goals: GOALS, runs: RUNS, node: spawnSync("node", ["--version"], { encoding: "utf8" }).stdout.trim(), answer, inProcessImportPlusCallMs: +median(inProcess).toFixed(2), binWholeProcessMs: +median(bin).toFixed(2) }))
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
