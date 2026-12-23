// Every CLEO process spawn the server makes, in one module: the cleo runner,
// git, the scoped `bun test` report, the goal→CLEO evidence bridge, the
// per-task link and the read-only rollup. Bun-only (`Bun.spawn`), so it lives
// in src/server/, never src/engine/. `root` replaces `this.root`. Moved out of
// app.ts unchanged (T220, slice 4 of docs/research/app-split-plan.md).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { constants as osConstants } from "node:os"
import { join, relative, resolve } from "node:path"
import type { CleoTaskLink, Contract } from "../contract/types"
import { CLEO_INSTALL_COMMAND, type Runner } from "../engine/cleo-link"
import { acsByGateFromProves, readJunit, runBridge, sha256Hex, type BridgeReport, type CleoRun, type JunitRead, type TaskOutcome, type VitestReport } from "../engine/cleo-bridge"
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

/**
 * T329 — the verdict of a scoped run from its JUnit text and bun's exit: the
 * vitest-shaped report, and why it is red in words when it is. A report that is
 * not well-formed XML, or has no test case for the files selected, is red; a run
 * red only by its exit says so (bun exited N, or K files did not report: bun leaves
 * a file that fails to load out of the XML, T327). Pure.
 */
export function judgeJunit(root: string, testFiles: string[], xml: string | undefined, run: { exit: number; timedOut?: boolean; stopped?: string; signal?: string }): { report: VitestReport; reason?: string } {
  const startTime = Date.now()
  let read: JunitRead = { report: { numTotalTests: 0, numPassedTests: 0, numFailedTests: 0, numPendingTests: 0, success: false, startTime, testResults: [] }, files: [] }
  let fault: string | undefined
  if (xml === undefined) fault = "bun wrote no JUnit report"
  else
    try {
      read = readJunit(xml, startTime)
    } catch (error) {
      fault = `bun's JUnit report is ${why(error)}`
    }
  const { report } = read
  const key = (f: string) => relative(root, resolve(root, f))
  const inReport = new Set(read.files.map(key))
  const unloaded = testFiles.filter((f) => !inReport.has(key(f)))
  // bun killed by a signal: named by runShell, or by the shell as exit 128+N.
  const signal = run.signal ?? (run.exit > 128 ? Object.entries(osConstants.signals).find(([, n]) => n === run.exit - 128)?.[0] : undefined)
  const exitText = run.stopped
    ? `bun test was stopped (${run.stopped})`
    : run.timedOut
      ? "bun test timed out"
      : signal
        ? `bun test was killed by ${signal}${run.signal ? "" : ` (exit ${run.exit})`}`
        : `bun test exited ${run.exit}`
  const red = run.exit !== 0 || run.timedOut || run.stopped
  const list = unloaded.join(", ")
  const notLoaded = unloaded.length ? `${unloaded.length} of ${testFiles.length} selected files did not report (${list.length > 120 ? `${list.slice(0, 117)}...` : list})` : ""
  const killed = Boolean(run.stopped || run.timedOut || signal)
  // With no XML bun names no file. A red exit that was no kill means none loaded.
  const parts = fault
    ? [fault, ...(red || xml === undefined ? [exitText] : []), ...(xml === undefined && red && !killed && notLoaded ? [notLoaded] : [])]
    : report.numFailedTests
      ? [`${report.numFailedTests}/${report.numTotalTests} failed`, ...(notLoaded ? [notLoaded] : [])]
      : red
        ? [notLoaded ? exitText : `${exitText} with no failing test in its report`, ...(notLoaded ? [notLoaded] : [])]
        : report.numTotalTests
          ? []
          : [`bun's JUnit report has no test cases for the ${testFiles.length} selected file(s)`]
  const reason = parts.join("; ") || undefined
  if (reason) report.success = false
  return { report, ...(reason ? { reason } : {}) }
}

/** Run a task's changed test files and emit the vitest-shaped JSON `test-run:` parses. */
export async function scopedCleoReport(root: string, changedTestFiles: string[]): Promise<BridgeReport | undefined> {
  // T329: a test file the change deleted has nothing to run. With none left there
  // is no report, so CLEO's own testsPassed proof can still be reused.
  const testFiles = changedTestFiles.filter((f) => existsSync(resolve(root, f)))
  if (!testFiles.length) return undefined
  const dir = join(root, ".opencode", "cleo-reports")
  try { mkdirSync(dir, { recursive: true }) } catch { return undefined }
  const stamp = String(Date.now())
  const xml = join(dir, `bun-${stamp}.xml`)
  const json = join(dir, `report-${stamp}.json`)
  const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`
  const command = `bun test ${testFiles.map(quote).join(" ")} --reporter=junit --reporter-outfile=${quote(xml)}`
  const run = await runShell(command, root, 1800)
  // T329: bun writes no XML when no selected file loads or it is killed mid-run;
  // that is a red report with a reason, not a missing one.
  let text: string | undefined
  try { text = readFileSync(xml, "utf8") } catch { text = undefined }
  const { report, reason } = judgeJunit(root, testFiles, text, run)
  const bytes = JSON.stringify(report, null, 2)
  try { writeFileSync(json, bytes) } catch { return undefined }
  return { reportPath: relative(root, json), reportSha256: sha256Hex(bytes), passed: report.success, total: report.numTotalTests, failed: report.numFailedTests, ...(reason ? { reason } : {}) }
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
