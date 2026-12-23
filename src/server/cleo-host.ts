// Every CLEO process spawn the server makes, in one module: the cleo runner,
// git, the scoped `bun test` report, the goal→CLEO evidence bridge, the
// per-task link and the read-only rollup. Bun-only (`Bun.spawn`), so it lives
// in src/server/, never src/engine/. `root` replaces `this.root`. Moved out of
// app.ts unchanged (T220, slice 4 of docs/research/app-split-plan.md).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import type { CleoTaskLink, Contract } from "../contract/types"
import { CLEO_INSTALL_COMMAND, type Runner } from "../engine/cleo-link"
import { acsByGateFromProves, junitToVitestJson, runBridge, sha256Hex, type BridgeReport, type CleoRun, type TaskOutcome } from "../engine/cleo-bridge"
import { cleoReader, readRollup, type CleoRollup } from "../engine/cleo-rollup"
import type { RunState } from "../engine/state"
import { runShell } from "../util/shell"
import { why } from "../util/why"

/** Spawn the cleo CLI with a hard timeout; all failures resolve safely. */
export const defaultRunner: Runner = (command, args, timeoutMs = 2500) =>
  new Promise((resolve) => {
    const child = Bun.spawn([command, ...args], { stdout: "pipe", stderr: "ignore" })
    const timer = setTimeout(() => child.kill(), timeoutMs)
    Promise.all([new Response(child.stdout).text(), child.exited])
      .then(([stdout, exit]) => resolve({ stdout, exit: Number(exit) }))
      .catch(() => resolve({ stdout: "", exit: 1 }))
      .finally(() => clearTimeout(timer))
  })

/** Run git and return stdout; never throws (empty string on failure). */
export async function gitText(root: string, args: string[]): Promise<string> {
  try {
    const child = Bun.spawn(["git", "-c", "core.quotePath=false", ...args], { cwd: root, stdout: "pipe", stderr: "ignore" })
    const [out] = await Promise.all([new Response(child.stdout).text(), child.exited])
    return out
  } catch {
    return ""
  }
}

/** The cleo CLI as a subprocess — the engine NEVER opens .cleo or its database. */
export const cleoRun: CleoRun = async (argv) => {
  // T198: with no cleo CLI on PATH the spawn itself rejects. Report that as
  // a refusal the bridge and rollup render as the task's blocker, instead of
  // failing the whole /goal command with a raw host error.
  try {
    const { stdout, exit } = await defaultRunner("cleo", argv, 120_000)
    return { stdout, exit }
  } catch (error) {
    return { stdout: `the cleo CLI could not be run (${why(error)}); ${CLEO_INSTALL_COMMAND} installs it`, exit: 127 }
  }
}

/** Run a task's changed test files and emit the vitest-shaped JSON `test-run:` parses. */
export async function scopedCleoReport(root: string, testFiles: string[]): Promise<BridgeReport | undefined> {
  if (!testFiles.length) return undefined
  const dir = join(root, ".opencode", "cleo-reports")
  try { mkdirSync(dir, { recursive: true }) } catch { return undefined }
  const stamp = String(Date.now())
  const xml = join(dir, `bun-${stamp}.xml`)
  const json = join(dir, `report-${stamp}.json`)
  const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`
  const command = `bun test ${testFiles.map(quote).join(" ")} --reporter=junit --reporter-outfile=${quote(xml)}`
  const run = await runShell(command, root, 1800)
  let report
  try { report = junitToVitestJson(readFileSync(xml, "utf8"), Date.now()) } catch { return undefined }
  // T327: bun leaves a file that fails to load out of the XML, so a red exit stays red.
  if (run.exit !== 0 || run.timedOut || run.stopped) report.success = false
  const bytes = JSON.stringify(report, null, 2)
  try { writeFileSync(json, bytes) } catch { return undefined }
  return { reportPath: relative(root, json), reportSha256: sha256Hex(bytes), passed: report.success, total: report.numTotalTests, failed: report.numFailedTests }
}

/**
 * The goal→CLEO evidence bridge. The orchestration lives in the shipped
 * `runBridge` so the engine, the `/goal cleo sync` command and the CLI all
 * share one code path. The engine supplies the runners; the bridge stays
 * CLI-only and never opens `.cleo`.
 */
export async function runCleoBridge({ root, tasks, links, commitByTask = {} }: { root: string; tasks: string[]; links: Map<string, CleoTaskLink>; commitByTask?: Record<string, string> }): Promise<TaskOutcome[]> {
  return runBridge({ tasks, links, runCleo: cleoRun, git: (args: string[]) => gitText(root, args), report: (testFiles: string[]) => scopedCleoReport(root, testFiles), commitByTask })
}

/**
 * The link for a task: prefer the PRECISE per-criterion `proves` binding over
 * the older per-gate `acs` map. Nothing is inferred from position.
 */
export function cleoLinkFor(contract: Contract | undefined, task: CleoTaskLink): CleoTaskLink {
  const fromProves = acsByGateFromProves([...(contract?.criteria ?? []), ...(contract?.invariants ?? [])], task.id)
  const acs = Object.keys(fromProves).length ? fromProves : task.acs
  return { id: task.id, ...(acs ? { acs } : {}) }
}

/**
 * T171 — the read-only rollup for a live goal. Returns undefined when the
 * contract names no CLEO scope (so /goal status pays nothing and stays the
 * same view for a goal that never touched CLEO). Every failed read is carried
 * in `unread`; this never throws and never writes.
 */
export async function cleoRollupFor(contract: Contract | undefined, state: RunState): Promise<CleoRollup | undefined> {
  const cleo = contract?.cleo
  if (!cleo) return undefined
  const targets = { ...(cleo.saga ? { saga: cleo.saga } : {}), epics: cleo.epics ?? [], tasks: cleo.tasks.map((t) => t.id) }
  if (!targets.saga && !targets.epics.length && !targets.tasks.length) return undefined
  const goal = [...(contract?.criteria ?? []), ...(contract?.invariants ?? [])].map((c) => ({
    id: c.id,
    statement: c.statement,
    status: state.criteria[c.id]?.status ?? ("unknown" as const),
    essential: c.essential,
    proves: c.proves ?? [],
  }))
  try {
    return await readRollup(targets, cleoReader((argv) => cleoRun(argv)), goal)
  } catch {
    return undefined
  }
}
