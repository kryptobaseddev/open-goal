// The contract provider: parse, render and lock come from @cleocode/core/goal when installed and API-compatible,
// else the bundled copy. Core is an optional peer loaded by dynamic import only, never bundled, so a process holds
// one core; until the load settles (and for good when core is absent or incompatible) the bundled copy serves, and
// test/unit/contract-parity-core.test.ts pins both to the same bytes. Every runtime read of a contract value goes
// through this module, and why the bundled copy serves is recorded (contractFallback).
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import pkg from "../../package.json"
import { formatIssues as bundledFormat, lockOf as bundledLock, type ParseOptions, type ParseResult, parseContract as bundledParse } from "./parse"
import { clipTailNote, decideLine, describeCheck, OCG_CLAIM_COMMAND, renderHasGoalTools, renderSystemBlock as bundledRender, renderTailNote, triggerText, waitsLine, type RenderHarness } from "./render"
import type { Contract, Issue } from "./types"
import { why } from "../util/why"

/** The `@cleocode/core/goal` seam version this runtime speaks (core's GOAL_API_VERSION). */
export const CORE_GOAL_API_VERSION = 1
// A non-literal specifier: neither tsc nor the bundler resolves or inlines it.
const CORE_GOAL: string = "@cleocode/core/goal"

export type ContractImpl = {
  parseContract: (text: string, options?: ParseOptions) => ParseResult
  lockOf: (text: string) => string
  formatIssues: (issues: Issue[]) => string
  renderSystemBlock: (contract: Contract, lock: string, goalsRel?: string) => string
}
export type ContractProvider = { name: string; impl: ContractImpl }

export const BUNDLED_PROVIDER: ContractProvider = {
  name: "bundled",
  impl: { parseContract: bundledParse, lockOf: bundledLock, formatIssues: bundledFormat, renderSystemBlock: bundledRender },
}

const REQUIRED = ["parseContract", "lockOf", "formatIssues", "renderSystemBlock"] as const

/** Contract reads core/goal does not export, so the bundled copy always serves them (name → reason); contract-imports.test.ts enforces the list. */
export const BUNDLED_ONLY: Readonly<Record<string, string>> = {
  renderTailNote: "the per-turn tail note is runtime prose, not part of the goal/v1 seam; core/goal exports no renderTailNote",
  triggerText: "the continuation trigger line is runtime prose; core/goal exports no triggerText",
  clipTailNote: "structural clipping of the tick reason is runtime prose; core/goal exports no clipTailNote (T359)",
  describeCheck: "the one-line text of a check in a take-over's criterion rows; core/goal exports no describeCheck (T435)",
}
export { clipTailNote, describeCheck, OCG_CLAIM_COMMAND, renderTailNote, triggerText }

/** Why the bundled copy serves although core was tried: not-installed is normal; load-error and api-mismatch mean a broken core, shown by goal_status. */
export type ContractFallback =
  | { reason: "not-installed" }
  | { reason: "load-error"; code: string; summary: string }
  | { reason: "api-mismatch"; foundVersion: number | string | null; missing: string[]; summary?: string }

/** Why the seam module is not a compatible `@cleocode/core/goal`, or undefined when it is. */
export function coreMismatch(mod: unknown): Extract<ContractFallback, { reason: "api-mismatch" }> | undefined {
  const seam = (mod && typeof mod === "object" ? mod : {}) as { GOAL_API_VERSION?: unknown; contract?: Record<string, unknown> }
  const contract = seam.contract && typeof seam.contract === "object" ? seam.contract : {}
  const missing = REQUIRED.filter((key) => typeof contract[key] !== "function").map((key) => `contract.${key}`)
  if (seam.GOAL_API_VERSION === CORE_GOAL_API_VERSION && !missing.length) return undefined
  const found = seam.GOAL_API_VERSION
  return { reason: "api-mismatch", foundVersion: typeof found === "number" ? found : found == null ? null : summarize(String(found), 40), missing }
}

const NOT_FOUND = new Set(["ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND"])
const SUMMARY_MAX = 200
// A path starts at a known root and runs to a terminator (matching quote, :<digits>, end of line), never split on a space; linear, so no start is rescanned.
const ROOT = String.raw`(?:file:\/\/|[A-Za-z]:[\\/]|\\\\|\/|~[\\/])(?=\S)`
const QUOTED = new RegExp(String.raw`(['"\`])(${ROOT}[^\r\n]*?)(\1(?!\w)|(?=[\r\n]|$))`, "g")
const PATH = new RegExp(String.raw`(?<![\w@.~-])${ROOT}[^\r\n]*?(?=:\d|[\r\n]|$)`, "g")
const ENV_MIN = 6
// The package after the LAST /node_modules/, via lastIndexOf: an unanchored /.*\/node_modules\// backtracks quadratically on a long line.
const PACKAGE = /^(?:@[^/\s]+\/)?[^/\s]+/
const owner = (path: string) => {
  const slashed = path.replace(/\\/g, "/")
  const at = slashed.lastIndexOf("/node_modules/")
  return (at < 0 ? undefined : PACKAGE.exec(slashed.slice(at + "/node_modules/".length))?.[0]) ?? "<path>"
}
const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64")
/** A value as it may appear in a message: raw, URL-encoded, base64 or base64url (padded or not). */
const forms = (value: string) => {
  const base = b64(value)
  const url = base.replace(/\+/g, "-").replace(/\//g, "_")
  return [value, encodeURIComponent(value), encodeURI(value), base, base.replace(/=+$/, ""), url, url.replace(/=+$/, "")]
}

/**
 * What a worker may see of a load failure. Every path becomes the package that owns it (the segment after its last
 * node_modules) or <path>, so no host directory leaks; then every environment value over six characters still present,
 * raw, URL-encoded or base64, becomes a plain <env> (naming the variable would tell a worker which host variables exist).
 * Capped; the full message goes only to the host log.
 */
export function summarize(text: string, max = SUMMARY_MAX, env: Record<string, string | undefined> = process.env): string {
  let clean = text.replace(QUOTED, (_, quote: string, path: string, close: string) => `${quote}${owner(path)}${close}`).replace(PATH, owner)
  const values = new Set<string>()
  for (const value of Object.values(env)) if (typeof value === "string" && value.length > ENV_MIN) for (const form of forms(value)) if (form.length > ENV_MIN) values.add(form)
  for (const value of [...values].sort((x, y) => y.length - x.length)) if (clean.includes(value)) clean = clean.split(value).join("<env>")
  clean = clean
    .replace(/\s+/g, " ")
    .trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

/** The fixed load-error reason with a bounded, sanitized summary of the error. */
export function loadError(error: unknown): Extract<ContractFallback, { reason: "load-error" }> {
  const code = (error as { code?: unknown } | undefined)?.code
  const name = error instanceof Error ? error.name : typeof error
  return { reason: "load-error", code: typeof code === "string" ? summarize(code, 40) : summarize(name, 40), summary: summarize(why(error)) }
}

// A core that passes coreMismatch but drops autonomy.delegate must fail this probe: the delegate must parse and its line render.
const DELEGATE_PROBE = `schema: goal/v1
id: delegate-probe
title: Delegate probe
intent: {verbatim: probe}
outcome: autonomy.delegate is parsed
non_goals: [none]
criteria:
  - id: C1
    statement: probe.txt exists
    check: {kind: file, path: probe.txt}
autonomy: {delegate: [bless]}
verification: {mode: host, max_rejections: 1}
`

/** Why a seam that passes coreMismatch still cannot serve (no autonomy.delegate parse or render); recorded as api-mismatch, nothing throws. */
export function delegateMismatch(mod: unknown): Extract<ContractFallback, { reason: "api-mismatch" }> | undefined {
  try {
    const impl = (mod as { contract: ContractImpl }).contract
    const parsed = impl.parseContract(DELEGATE_PROBE, { decisions: [], projectRoot: process.cwd() })
    const delegate = parsed.contract?.autonomy.delegate
    if (parsed.contract && delegate?.length === 1 && delegate[0] === "bless" && impl.renderSystemBlock(parsed.contract, parsed.lock).split("\n").some((l) => l.startsWith("Delegated owner acts (owner-set): bless.")))
      return undefined
  } catch {}
  return { reason: "api-mismatch", foundVersion: CORE_GOAL_API_VERSION, missing: [], summary: "core lacks autonomy.delegate" }
}

/** T299/T297: the autonomy fields core/goal (2026.12.18) does not parse: `decide` and `decide_threshold`. */
const DECIDE_PATHS = new Set(["autonomy.decide", "autonomy.decide_threshold"])
/** T278: a human check's `owner` error path, by criterion index (`criteria[3].check.owner`). */
const OWNER_PATH = /^criteria\[\d+\]\.check\.owner$/
/** T297 AC6: the launch directive's error paths: the block and each of its keys (`autonomy.launch`, `autonomy.launch.decision`, …). */
const LAUNCH_PATH = /^autonomy\.launch(?:\.[^.]+)?$/

/**
 * T278: `issues`, with the ones this result cannot hold because core drops
 * their field (`carried`: the decide errors, the owner warning) at the places
 * the bundled parse has them. A result that already holds one keeps its own,
 * so the bundled parser's own result comes back as the same object. When the
 * two lists disagree on everything else, the carried ones are appended and
 * what the serving parser said is never reordered.
 */
function carriedIssues(issues: Issue[], bundled: Issue[], carried: (issue: Issue) => boolean): Issue[] {
  if (!bundled.some(carried)) return issues
  const key = (issue: Issue) => `${issue.level}\u0000${issue.path}\u0000${issue.message}`
  const kept = new Map(issues.filter(carried).map((issue) => [key(issue), issue] as const))
  const own = issues.filter((issue) => !carried(issue))
  const pick = (issue: Issue): Issue => kept.get(key(issue)) ?? issue
  let next = 0
  const merged =
    own.length === bundled.filter((issue) => !carried(issue)).length
      ? bundled.map((issue) => (carried(issue) ? pick(issue) : own[next++]!))
      : [...own, ...bundled.filter(carried).map(pick)]
  return merged.length === issues.length && merged.every((issue, at) => issue === issues[at]) ? issues : merged
}

/** Takes `autonomy.decide` and `decide_threshold` (and their errors) from the bundled parse, since core/goal does not parse them yet; nothing else.
 *  T278: the same for a human check's `owner: true`, which core drops too (an owner-named criterion would read as routine wherever core serves), and for the
 *  owner warning (`criteria[N].check.owner`), so both providers report the same issues. T297 AC6: the same for `autonomy.launch`, the owner's standing launch directive, which core does not parse either. */
export function withDecide(result: ParseResult, text: string, options: ParseOptions): ParseResult {
  const parsed = result.contract?.autonomy
  const missingDecide = !!parsed && (parsed.decide === undefined || parsed.decide_threshold === undefined)
  const missingLaunch = !!parsed && parsed.launch === undefined
  // T278: the human checks core left without `owner`; the bundled parse may carry one as `owner: true`.
  const unnamed = result.contract?.criteria.filter((c) => c.check.kind === "human" && c.check.owner === undefined) ?? []
  if (!missingDecide && !missingLaunch && !unnamed.length) return result
  const bundled = bundledParse(text, options)
  // Each overlay brings its own issues only: a result that already carries the decide fields is not refused for them (T297).
  const carried = (issue: Issue) => (missingDecide && DECIDE_PATHS.has(issue.path)) || (unnamed.length > 0 && OWNER_PATH.test(issue.path)) || (missingLaunch && LAUNCH_PATH.test(issue.path))
  const issues = carriedIssues(result.issues, bundled.issues, carried)
  if (bundled.issues.some((issue) => issue.level === "error" && carried(issue))) return { ...result, contract: undefined, issues }
  const decide = !missingDecide || parsed!.decide !== undefined ? undefined : bundled.contract?.autonomy.decide
  const decideThreshold = !missingDecide || parsed!.decide_threshold !== undefined ? undefined : bundled.contract?.autonomy.decide_threshold
  const launch = missingLaunch ? bundled.contract?.autonomy.launch : undefined
  // Both parses keep the same criteria, so a criterion is matched by id, never by position.
  const named = new Set(bundled.contract?.criteria.filter((c) => c.check.kind === "human" && c.check.owner === true).map((c) => c.id))
  const owners = unnamed.filter((c) => named.has(c.id))
  if (decide === undefined && decideThreshold === undefined && launch === undefined && !owners.length) return issues === result.issues ? result : { ...result, issues }
  const criteria = owners.length ? result.contract!.criteria.map((c) => (owners.includes(c) && c.check.kind === "human" ? { ...c, check: { ...c.check, owner: true as const } } : c)) : result.contract!.criteria
  return { ...result, issues, contract: { ...result.contract!, criteria, autonomy: { ...parsed!, ...(decide !== undefined ? { decide } : {}), ...(decideThreshold !== undefined ? { decide_threshold: decideThreshold } : {}), ...(launch !== undefined ? { launch } : {}) } } }
}

/** T431: the fields that are lists of texts, and `unread`, from the bundled parse: an installed core older than cleocode PR 4034 drops an entry with a colon
 *  ("- No data loss: …"), and with it an owner's rule. A core that keeps them gives the same lists, and its result comes back as it is. */
export function withTexts(result: ParseResult, text: string, options: ParseOptions): ParseResult {
  const bundled = bundledParse(text, { ...options, onWarning: () => {} })
  if (!bundled.contract) return result
  // Core refuses a contract whose only non-goals have a colon as one that has none.
  if (!result.contract) return result.issues.some((issue) => issue.level === "error" && issue.path !== "non_goals") ? result : bundled
  const { contract } = result
  const { scope, non_goals, constraints, protect, stop } = bundled.contract
  const lists = (c: Contract) => JSON.stringify([c.scope, c.non_goals, c.constraints, c.protect, c.stop.escalate_when])
  const same = lists(contract) === lists(bundled.contract)
  if (same && JSON.stringify(result.unread) === JSON.stringify(bundled.unread)) return result
  return {
    contract: same ? contract : { ...contract, scope, non_goals, constraints, protect, stop: { ...contract.stop, escalate_when: stop.escalate_when } },
    issues: result.issues,
    lock: result.lock,
    ...(bundled.unread ? { unread: bundled.unread } : {}),
  }
}

/** T446: `waits_for` of a step, and its errors, from the bundled parse: a core that does not know the key drops it, and with it the order of steps over goals. */
export function withWaits(result: ParseResult, text: string, options: ParseOptions): ParseResult {
  if (!result.contract || !text.includes("waits_for") || result.contract.plan.some((s) => s.waits_for)) return result
  const bundled = bundledParse(text, { ...options, onWarning: () => {} })
  const errors = bundled.issues.filter((issue) => issue.level === "error" && /^plan\[\d+\]\.waits_for/.test(issue.path))
  if (errors.length) return { ...result, contract: undefined, issues: [...result.issues, ...errors] }
  const waits = new Map(bundled.contract?.plan.flatMap((s) => (s.waits_for ? [[s.id, s.waits_for] as const] : [])))
  return waits.size ? { ...result, contract: { ...result.contract, plan: result.contract.plan.map((s) => (waits.has(s.id) ? { ...s, waits_for: waits.get(s.id)! } : s)) } } : result
}

/** T431: one line that names what goal.yaml says and nobody will follow; "" when everything was read. */
export const unreadNote = (unread: readonly string[] | undefined): string =>
  unread?.length ? `goal.yaml has ${unread.length === 1 ? "a value" : `${unread.length} values`} that is not read and is not in force: ${unread.join(", ")}. Put a text with ": " in quotes, and check the spelling of the key.`.replace(/values that is not read and is/, "values that are not read and are") : ""

/** T299: core renders no decide line either; the bundled line goes where the bundled renderer puts it (before the contract-file line). */
export const withDecideLine = (block: string, contract: Contract): string =>
  block.includes("Decided inside the system (owner-set):") ? block : withLine(block, decideLine(contract))
/** T446: the same for the order of steps across goals. */
export const withWaitsLine = (block: string, contract: Contract): string => (block.includes("Order across goals: ") ? block : withLine(block, waitsLine(contract)))
function withLine(block: string, line: string | undefined): string {
  if (!line) return block
  const lines = block.split("\n")
  let at = lines.findIndex((l) => l.startsWith("Contract file: "))
  if (at < 0) at = lines.indexOf("</goal_contract>")
  if (at < 0) return `${block}\n${line}`
  lines.splice(at, 0, line)
  return lines.join("\n")
}

/** The core seam module as a provider, or undefined when it is not a compatible `@cleocode/core/goal`. */
export function coreProvider(mod: unknown, version: string | undefined): ContractProvider | undefined {
  if (coreMismatch(mod)) return undefined
  const impl = (mod as { contract: unknown }).contract as ContractImpl
  return {
    name: `cleocode-core@${version ?? "unknown"}`,
    impl: {
      // Core defaults the ADR projection root to CLEO's project root; the
      // runtime has always used the working directory. Keep that.
      parseContract: (text, options = {}) => withWaits(withTexts(withDecide(impl.parseContract(text, { ...options, projectRoot: options.projectRoot ?? process.cwd() }), text, options), text, options), text, options),
      lockOf: (text) => impl.lockOf(text),
      formatIssues: (issues) => impl.formatIssues(issues),
      renderSystemBlock: (contract, lock, goalsRel) => withWaitsLine(withDecideLine(impl.renderSystemBlock(contract, lock, goalsRel), contract), contract),
    },
  }
}

/** The version in the package.json that owns a resolved module file, if any. */
export function packageVersion(entry: string, name = "@cleocode/core"): string | undefined {
  let dir = dirname(entry.startsWith("file:") ? fileURLToPath(entry) : entry)
  for (;;) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: string; version?: string }
      if (pkg.name === name) return pkg.version
    } catch {}
    const up = dirname(dir)
    if (up === dir) return undefined
    dir = up
  }
}

let current = BUNDLED_PROVIDER
let fallback: ContractFallback | undefined
let loading: Promise<ContractProvider> | undefined

/**
 * A core that cannot be resolved is not installed. One that resolves but fails
 * to import (a missing nested dependency included) throws, which
 * loadContractProvider records as a load-error. The specifier is a test seam.
 */
export const loadCore = async (specifier = CORE_GOAL): Promise<ContractProvider | ContractFallback> => {
  let entry: string
  try {
    entry = import.meta.resolve(specifier)
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code
    if ((typeof code === "string" && NOT_FOUND.has(code)) || /cannot find (module|package)/i.test(why(error))) return { reason: "not-installed" }
    throw error
  }
  const mod: unknown = await import(specifier)
  return coreMismatch(mod) ?? delegateMismatch(mod) ?? (coreProvider(mod, packageVersion(entry)) as ContractProvider)
}

/**
 * The lock-only provider for the Stop tick: core is shape-checked but never asked to parse (its yaml prints to stdout under LOG_TOKENS/LOG_STREAM);
 * the bundled copy answers when core is absent, misshapen or fails to load.
 */
export async function coreLockProvider(log: (line: string) => void = hostLog, specifier = CORE_GOAL): Promise<ContractProvider> {
  try {
    let entry: string
    try {
      entry = import.meta.resolve(specifier)
    } catch {
      return BUNDLED_PROVIDER
    }
    const mod: unknown = await import(specifier)
    return coreMismatch(mod) ? BUNDLED_PROVIDER : (coreProvider(mod, packageVersion(entry)) as ContractProvider)
  } catch (error) {
    log(`[cleo-goal] @cleocode/core/goal failed to load; the bundled contract copy serves: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
    return BUNDLED_PROVIDER
  }
}

const hostLog = (line: string) => {
  process.stderr.write(`${line}\n`)
}

/**
 * Select the provider: tries `@cleocode/core/goal` at most once per process
 * (later calls return the same promise) and falls back to the bundled copy
 * when it is absent, fails to load or does not speak this API version,
 * recording which (contractFallback). A loader that throws is a load-error;
 * its full message goes only to the host log (stderr), never to a worker.
 */
export function loadContractProvider(load: () => Promise<ContractProvider | ContractFallback> = () => loadCore(), log: (line: string) => void = hostLog): Promise<ContractProvider> {
  loading ??= load()
    .catch((error): ContractFallback => {
      log(`[cleo-goal] @cleocode/core/goal failed to load; the bundled contract copy serves: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
      return loadError(error)
    })
    .then((result) => {
      if ("reason" in result && result.reason === "api-mismatch")
        log(`[cleo-goal] @cleocode/core/goal does not speak goal API v${CORE_GOAL_API_VERSION} (found ${result.foundVersion}; missing ${result.missing.join(", ") || "nothing"}${result.summary ? `; ${result.summary}` : ""}); the bundled contract copy serves`)
      fallback = "reason" in result ? result : undefined
      current = "reason" in result ? BUNDLED_PROVIDER : result
      return current
    })
  return loading
}

/** Test seam: forget the selection so the next load runs again. */
export function resetContractProvider() {
  current = BUNDLED_PROVIDER
  fallback = undefined
  loading = undefined
}

/** Which implementation serves: "cleocode-core@<version>" or "bundled". */
export const contractProvider = () => current.name

/** Why the bundled copy serves after core was tried; undefined while core serves or before the load settles. */
export const contractFallback = () => fallback

/** goal_status / snapshot fields: the serving provider and, when the bundled copy serves after a load, why. */
export const contractProviderStatus = (): { contractProvider: string; contractFallback?: ContractFallback } =>
  fallback ? { contractProvider: current.name, contractFallback: fallback } : { contractProvider: current.name }

export const parseContract = (text: string, options?: ParseOptions): ParseResult => current.impl.parseContract(text, options)
export const lockOf = (text: string) => current.impl.lockOf(text)
export const formatIssues = (issues: Issue[]) => current.impl.formatIssues(issues)
export const renderSystemBlock = (contract: Contract, lock: string, goalsRel?: string, harness?: RenderHarness) =>
  harness && !renderHasGoalTools(harness) ? bundledRender(contract, lock, goalsRel, harness) : current.impl.renderSystemBlock(contract, lock, goalsRel)

/** T276: a run lock only the other provider reproduces; both providers by name. */
export type LockSkew = { lock: string; bundled: string; core: string }

/**
 * Does the contract text still hash to the run's lock? The serving provider answers first; on a mismatch the other provider re-checks, so lock-algorithm
 * skew is not a changed contract and only a text neither reproduces is a mismatch.
 */
export async function checkLock(text: string, lock: string, load: () => Promise<ContractProvider> = () => loadContractProvider()): Promise<LockCheck> {
  const served = current
  if (served.impl.lockOf(text) === lock) return { ok: true }
  return recheck(text, lock, served, served === BUNDLED_PROVIDER ? await load() : BUNDLED_PROVIDER)
}

/** T276/T279: ok, or skew when only the other provider reproduces the lock; sole names the only provider installed when none other could re-check. */
export type LockCheck = { ok: boolean; skew?: LockSkew; sole?: string }

function recheck(text: string, lock: string, served: ContractProvider, other: ContractProvider): LockCheck {
  if (other === served) return { ok: false, sole: served.name }
  if (other.impl.lockOf(text) !== lock) return { ok: false }
  const core = other === BUNDLED_PROVIDER ? served : other
  return { ok: true, skew: { lock, bundled: `bundled@${pkg.version}`, core: core.name } }
}

/** checkLock for a caller that already awaited loadContractProvider and must stay synchronous. */
export function checkLockSettled(text: string, lock: string): LockCheck {
  const served = current
  if (served.impl.lockOf(text) === lock) return { ok: true }
  return recheck(text, lock, served, BUNDLED_PROVIDER)
}
