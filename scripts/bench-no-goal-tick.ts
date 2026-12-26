#!/usr/bin/env bun
// T389: the warm no-goal Stop tick on a settled store. Twenty finished goals, run.json files older than the run-read memo's
// settle window (2 s), and the tick imported once, as a host keeps it between Stops seconds apart. Prints the median, p10
// and p90 of --runs ticks (default 400) and exits 1 when the median is above --max-ms (default 0.4). The T374 bench rewrites
// every run.json right before its warm samples, so its no-goal column measures fresh files, which this memo never answers.
//   bun run build:all && bun scripts/bench-no-goal-tick.ts [--runs N] [--max-ms X]
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../src/contract/parse"
import { initialRun } from "../src/engine/state"
import { Store } from "../src/engine/store"

const argv = process.argv.slice(2)
const flag = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined)
const RUNS = Number(flag("--runs") ?? 400)
const MAX_MS = Number(flag("--max-ms") ?? 0.4)
const CONTRACT = (slug: string) =>
  `schema: goal/v1\nid: ${slug}\ntitle: Goal ${slug}\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: f}\nbudget: {turns: 100}\n`

const root = mkdtempSync(join(tmpdir(), "bench-no-goal-"))
try {
  spawnSync("git", ["init", "-q", root])
  const store = new Store(root)
  for (let i = 0; i < 20; i++) {
    const slug = `goal-${String(i).padStart(2, "0")}`
    mkdirSync(store.dir(slug), { recursive: true })
    writeFileSync(store.contractPath(slug), CONTRACT(slug))
    const parsed = parseContract(CONTRACT(slug), { slug })
    const run = initialRun(parsed.contract!, { sessionID: `ses_${i}`, runId: `r${i}`, lock: parsed.lock, now: 1000 + i })
    run.turn = 2
    run.status = "complete"
    store.writeRun(run)
  }
  await Bun.sleep(2500)
  const { tick } = (await import(join(import.meta.dir, "..", "dist", "tick.js"))) as typeof import("../src/cli/tick")
  const STOP = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_bench", cwd: root })
  for (let i = 0; i < 50; i++) if ((await tick(STOP, { projectRoot: root })) !== "") throw new Error("a no-goal tick answered")
  const times: number[] = []
  for (let i = 0; i < RUNS; i++) {
    const t = performance.now()
    const out = await tick(STOP, { projectRoot: root })
    times.push(performance.now() - t)
    if (out !== "") throw new Error("a no-goal tick answered")
  }
  times.sort((a, b) => a - b)
  const at = (q: number) => times[Math.min(times.length - 1, Math.floor(times.length * q))]!.toFixed(3)
  const median = Number(at(0.5))
  console.log(`warm no-goal tick, 20 finished goals, settled store: median ${median} ms, p10 ${at(0.1)} ms, p90 ${at(0.9)} ms (${RUNS} runs; limit ${MAX_MS} ms)`)
  if (median > MAX_MS) process.exitCode = 1
} finally {
  rmSync(root, { recursive: true, force: true })
}
