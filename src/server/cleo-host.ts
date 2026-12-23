// Every CLEO process spawn the server makes (cleo, git, scoped bun test, evidence bridge, task link, rollup); Bun-only, so it lives in src/server/.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { constants as osConstants, tmpdir } from "node:os"
import { basename, isAbsolute, join, relative, resolve } from "node:path"
import type { CleoTaskLink, Contract } from "../contract/types"
import { CLEO_INSTALL_COMMAND, type Runner } from "../engine/cleo-link"
import { acsByGateFromProves, readJunit, runBridge, sha256Hex, type BridgeReport, type CleoRun, type JunitRead, type TaskOutcome, type VitestReport } from "../engine/cleo-bridge"
import { cleoReader, readRollup, rollupInput, type CleoRollup } from "../engine/cleo-rollup"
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
  // No cleo CLI on PATH rejects the spawn: report it as a refusal shown as the task's blocker, not a raw host error that fails the command.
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
export function judgeJunit(root: string, testFiles: string[], xml: string | undefined, run: { exit: number; timedOut?: boolean; stopped?: string; signal?: string }, sentinel?: string): { report: VitestReport; reason?: string } {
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
  if (sentinel) read = withoutSentinel(read, basename(sentinel))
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
export async function scopedCleoReport(root: string, changedTestFiles: string[], batchChars = 64 * 1024): Promise<BridgeReport | undefined> {
  // T329: a test file the change deleted has nothing to run. With none left there
  // is no report, so CLEO's own testsPassed proof can still be reused.
  const testFiles = changedTestFiles.filter((f) => existsSync(resolve(root, f)))
  if (!testFiles.length) return undefined
  const dir = join(root, ".opencode", "cleo-reports")
  try { mkdirSync(dir, { recursive: true }) } catch { return undefined }
  const stamp = String(Date.now())
  const json = join(dir, `report-${stamp}.json`)
  const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`
  // T333: one bun command line holding every file throws E2BIG past the OS
  // argument limit (Linux caps one argument at 128 KiB), so run in batches.
  // T333: an explicit ./ path, so bun's suffix matching cannot pick up a file in
  // another batch whose path ends with this one's name (x.test.ts, sub/x.test.ts).
  const quoted = testFiles.map((f) => quote(isAbsolute(f) ? f : `./${f}`))
  const batches = testBatches(quoted, batchChars)
  const judged: Judged[] = []
  // The sentinel lives outside the repo and is removed afterwards.
  let sentinelDir: string
  try { sentinelDir = mkdtempSync(join(tmpdir(), "ocgoal-sentinel-")) } catch { return undefined }
  const sentinel = join(sentinelDir, `ocgoal-sentinel-${stamp}.test.ts`)
  try {
    writeFileSync(sentinel, `import { test } from "bun:test"\ntest("ocgoal sentinel", () => {})\n`)
    for (const [n, batch] of batches.entries()) {
      const xml = join(dir, `bun-${stamp}-${n}.xml`)
      const files = batch.map((i) => testFiles[i]!)
      const command = `bun test ${batch.map((i) => quoted[i]!).join(" ")} ${quote(sentinel)} --reporter=junit --reporter-outfile=${quote(xml)}`
      let run: Awaited<ReturnType<typeof runShell>>
      try {
        run = await runShell(command, root, 1800)
      } catch (error) {
        judged.push({ report: judgeJunit(root, files, undefined, { exit: 127 }).report, reason: `bun test could not start: ${why(error)}` })
        continue
      }
      // T329: bun writes no XML when no selected file loads or it is killed mid-run;
      // that is a red report with a reason, not a missing one.
      let text: string | undefined
      try { text = readFileSync(xml, "utf8") } catch { text = undefined }
      const one = judgeJunit(root, files, text, run, sentinel)
      // T333: every batch also runs a generated sentinel test that always passes, so
      // bun writes XML for a batch whose files hold no test (its case is subtracted
      // in judgeJunit), and a batch with no XML is red whatever bun printed: a test
      // can print anything, and process.exit(0) stops bun before it writes one.
      const empty = text !== undefined && run.exit === 0 && !run.timedOut && one.report.numTotalTests === 0 && /^bun's JUnit report has no test cases/.test(one.reason ?? "")
      judged.push({ ...one, ...(empty ? { empty } : {}) })
    }
  } finally {
    rmSync(sentinelDir, { recursive: true, force: true })
  }
  const { report, reason } = mergeJudged(judged)
  const bytes = JSON.stringify(report, null, 2)
  try { writeFileSync(json, bytes) } catch { return undefined }
  return { reportPath: relative(root, json), reportSha256: sha256Hex(bytes), passed: report.success, total: report.numTotalTests, failed: report.numFailedTests, ...(reason ? { reason } : {}) }
}

/** Indexes of `args` in order, cut into runs whose joined length stays within `maxChars` (one arg longer than that runs alone). Pure. */
export function testBatches(args: string[], maxChars: number): number[][] {
  const batches: number[][] = []
  let size = Infinity
  for (const [i, arg] of args.entries()) {
    if (size + arg.length + 1 > maxChars) {
      batches.push([])
      size = 0
    }
    batches.at(-1)!.push(i)
    size += arg.length + 1
  }
  return batches
}

/** The read with the sentinel test file's cases taken out of its counts and files (matched by its unique file name, as bun may print its real path). Pure. */
function withoutSentinel(read: JunitRead, name: string): JunitRead {
  const mine = (f: string) => basename(f) === name
  const { report } = read
  const gone = report.testResults.filter((r) => mine(r.name)).flatMap((r) => r.assertionResults)
  const passed = gone.filter((a) => a.status === "passed").length
  const failed = gone.length - passed
  return {
    files: read.files.filter((f) => !mine(f)),
    report: { ...report, numTotalTests: report.numTotalTests - gone.length, numPassedTests: report.numPassedTests - passed, numFailedTests: report.numFailedTests - failed, testResults: report.testResults.filter((r) => !mine(r.name)) },
  }
}

type Judged = { report: VitestReport; reason?: string; empty?: boolean }

/**
 * One report from per-batch judgements: counts summed, red when any batch is,
 * each red batch's reason named. A batch with no test cases (`empty`) adds
 * nothing, as it would in one run; when every batch is empty the report is red
 * the way one run with no test cases is. Pure.
 */
export function mergeJudged(all: Judged[]): { report: VitestReport; reason?: string } {
  if (all.length === 1) return { report: all[0]!.report, ...(all[0]!.reason ? { reason: all[0]!.reason } : {}) }
  const judged = all.filter((j) => !j.empty)
  if (!judged.length) {
    const report = { ...all[0]!.report, success: false, testResults: [] }
    return { report, reason: `bun's JUnit report has no test cases for the selected file(s) in any of ${all.length} batches` }
  }
  const sum = (k: "numTotalTests" | "numPassedTests" | "numFailedTests" | "numPendingTests") => judged.reduce((n, j) => n + j.report[k], 0)
  const report: VitestReport = {
    numTotalTests: sum("numTotalTests"),
    numPassedTests: sum("numPassedTests"),
    numFailedTests: sum("numFailedTests"),
    numPendingTests: sum("numPendingTests"),
    success: judged.every((j) => j.report.success),
    startTime: judged[0]?.report.startTime ?? Date.now(),
    testResults: judged.flatMap((j) => j.report.testResults),
  }
  const red = all.flatMap((j, i) => (j.reason && !j.empty ? [`batch ${i + 1} of ${all.length}: ${j.reason}`] : []))
  const reason = red.length > 3 ? [...red.slice(0, 3), `${red.length - 3} more red batches`].join("; ") : red.join("; ")
  return { report, ...(reason ? { reason } : {}) }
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

/** The read-only rollup for a live goal; undefined when the contract names no CLEO scope. Failed reads go to `unread`; never throws, never writes. */
export async function cleoRollupFor(contract: Contract | undefined, state: RunState): Promise<CleoRollup | undefined> {
  const input = rollupInput(contract, state)
  if (!input) return undefined
  try {
    return await readRollup(input.targets, cleoReader((argv) => cleoRun(argv)), input.goal)
  } catch {
    return undefined
  }
}
