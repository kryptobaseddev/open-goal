// T239 (ADR-097 A1 §1): parse, render and lock come from @cleocode/core/goal
// when it is installed and speaks this API version; otherwise from the bundled
// copy. Core is an optional peer, loaded by dynamic import only and never
// bundled, so a process holds one core. Until the load settles (and for good
// when core is absent or incompatible) the bundled copy serves; the parity test
// (test/unit/contract-parity-core.test.ts) pins both to the same bytes. T242:
// every runtime read of a contract value goes through this module, and the
// reason the bundled copy serves is recorded (contractFallback).
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import pkg from "../../package.json"
import { formatIssues as bundledFormat, lockOf as bundledLock, type ParseOptions, type ParseResult, parseContract as bundledParse } from "./parse"
import { decideLine, renderSystemBlock as bundledRender, renderTailNote, triggerText } from "./render"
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

/**
 * T242: contract reads @cleocode/core/goal does not export, so the bundled copy
 * always serves them (name → reason). Every other runtime read of a contract
 * value goes through this module; test/unit/contract-imports.test.ts fails on
 * a runtime import of contract/parse or contract/render outside src/contract
 * that is not named here.
 */
export const BUNDLED_ONLY: Readonly<Record<string, string>> = {
  renderTailNote: "the per-turn tail note is runtime prose, not part of the goal/v1 seam; core/goal exports no renderTailNote",
  triggerText: "the continuation trigger line is runtime prose; core/goal exports no triggerText",
}
export { renderTailNote, triggerText }

/**
 * T242: why the bundled copy serves although core was tried. A missing peer
 * (not-installed) is the normal case; load-error and api-mismatch mean an
 * installed core is broken or incompatible, and goal_status shows them.
 */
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
// T245: a path starts at a known root (POSIX /, home ~/, X:\ or X:/, UNC \\server
// or \\wsl.localhost, file://, file://host/share) and is redacted up to a terminator,
// never split on a space or a parenthesis: a quoted path ends at the closing
// quote of the same kind that no word character follows ("/Users/O'Brien/x.js",
// 'C:\Program Files (x86)\a b.js'); an unquoted one at a :<digits> line suffix
// or the end of the line. Both are linear: every attempt that matches a root
// succeeds, so no start is rescanned.
const ROOT = String.raw`(?:file:\/\/|[A-Za-z]:[\\/]|\\\\|\/|~[\\/])(?=\S)`
const QUOTED = new RegExp(String.raw`(['"\`])(${ROOT}[^\r\n]*?)(\1(?!\w)|(?=[\r\n]|$))`, "g")
const PATH = new RegExp(String.raw`(?<![\w@.~-])${ROOT}[^\r\n]*?(?=:\d|[\r\n]|$)`, "g")
const ENV_MIN = 6
// T245: the package after the LAST /node_modules/, found by lastIndexOf and an
// anchored pattern; an unanchored /.*\/node_modules\// backtracks quadratically
// on a long line, and paths now run to the end of the line.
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
 * T242: what a worker may see of a load failure. Every path is replaced by the
 * package that owns it (the segment after its last node_modules) or <path>,
 * so no host directory leaks; T245: then every environment value longer than
 * six characters that still appears, raw, URL-encoded or base64, is replaced
 * by a plain <env> (naming the variable would tell a worker which host
 * variables exist). The result is capped. The full message goes only to the
 * host log.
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

// T257: a goal/v1 core older than 2026.12.18 passes coreMismatch but drops
// autonomy.delegate, so a probe contract that delegates bless must come back
// with it parsed and with the delegate line rendered.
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

/**
 * T257: why a seam that passes coreMismatch still cannot serve: it does not
 * parse autonomy.delegate or render its line (core before 2026.12.18). The
 * bundled copy then serves, recorded as an api-mismatch; nothing throws.
 */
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

/**
 * T299: `autonomy.decide` is an open-goal contract field that core/goal
 * (2026.12.18) does not parse yet, so a core-served contract would silently
 * lose it. Until core carries it, the field (and its validation errors) come
 * from the bundled parse of the same text; nothing else is taken from it (the
 * T197 withDelegate pattern, dropped by T257 once core caught up). T297: the
 * same for `decide_threshold`, which rides beside it.
 */
export function withDecide(result: ParseResult, text: string, options: ParseOptions): ParseResult {
  const parsed = result.contract?.autonomy
  if (!parsed || (parsed.decide !== undefined && parsed.decide_threshold !== undefined)) return result
  const bundled = bundledParse(text, options)
  const errors = bundled.issues.filter((i) => DECIDE_PATHS.has(i.path) && i.level === "error")
  if (errors.length) return { ...result, contract: undefined, issues: [...result.issues, ...errors] }
  const decide = parsed.decide !== undefined ? undefined : bundled.contract?.autonomy.decide
  const decideThreshold = parsed.decide_threshold !== undefined ? undefined : bundled.contract?.autonomy.decide_threshold
  return decide === undefined && decideThreshold === undefined
    ? result
    : { ...result, contract: { ...result.contract!, autonomy: { ...parsed, ...(decide !== undefined ? { decide } : {}), ...(decideThreshold !== undefined ? { decide_threshold: decideThreshold } : {}) } } }
}

/** T299: core renders no decide line either; the bundled line goes where the bundled renderer puts it (before the contract-file line). */
export function withDecideLine(block: string, contract: Contract): string {
  const line = decideLine(contract)
  if (!line || block.includes("Decided inside the system (owner-set):")) return block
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
      parseContract: (text, options = {}) => withDecide(impl.parseContract(text, { ...options, projectRoot: options.projectRoot ?? process.cwd() }), text, options),
      lockOf: (text) => impl.lockOf(text),
      formatIssues: (issues) => impl.formatIssues(issues),
      renderSystemBlock: (contract, lock, goalsRel) => withDecideLine(impl.renderSystemBlock(contract, lock, goalsRel), contract),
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
 * T307: the provider a lock re-check (checkLock) needs, for the Stop tick. Only
 * lockOf is used there (core's is a sha256 of the text), so core is imported
 * and checked for the seam's shape but never asked to parse: no delegate probe,
 * and so no YAML parse inside core, whose own yaml package prints to stdout
 * under LOG_TOKENS or LOG_STREAM. It never becomes the serving provider either:
 * the tick keeps the bundled copy (T272). The bundled copy answers when core is
 * absent, the wrong shape, or fails to load (said to log).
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
export const renderSystemBlock = (contract: Contract, lock: string, goalsRel?: string) => current.impl.renderSystemBlock(contract, lock, goalsRel)

/** T276: a run lock only the other provider reproduces; both providers by name. */
export type LockSkew = { lock: string; bundled: string; core: string }

/**
 * T276: does the contract text still hash to the run's lock? The serving
 * provider answers first (the hot path loads nothing). On a mismatch the other
 * provider re-checks: core, loaded lazily when the bundled copy serves (the
 * tick), or the bundled copy when core serves. A lock only the other provider
 * reproduces is skew between lock algorithms, not a changed contract; only a
 * text neither reproduces is a real mismatch.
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

/**
 * T279: checkLock for a caller that has already awaited loadContractProvider
 * (the in-process engine at boot) and must stay synchronous. With the load
 * settled, a bundled copy that serves means core is unavailable, so the only
 * other provider there can be is the bundled copy behind a serving core.
 */
export function checkLockSettled(text: string, lock: string): LockCheck {
  const served = current
  if (served.impl.lockOf(text) === lock) return { ok: true }
  return recheck(text, lock, served, BUNDLED_PROVIDER)
}
