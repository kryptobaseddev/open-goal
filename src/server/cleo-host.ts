// Every CLEO process spawn the server makes (cleo, git, scoped bun test, evidence bridge, task link, rollup); Bun-only, so it lives in src/server/.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import type { CleoTaskLink, Contract } from "../contract/types"
import { CLEO_INSTALL_COMMAND, type Runner } from "../engine/cleo-link"
import { acsByGateFromProves, junitToVitestJson, runBridge, sha256Hex, type BridgeReport, type CleoRun, type TaskOutcome } from "../engine/cleo-bridge"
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
