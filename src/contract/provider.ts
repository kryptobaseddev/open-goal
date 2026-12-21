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
import { formatIssues as bundledFormat, lockOf as bundledLock, type ParseOptions, type ParseResult, parseContract as bundledParse } from "./parse"
import { renderSystemBlock as bundledRender, renderTailNote, triggerText } from "./render"
import type { Contract, Issue } from "./types"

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
  | { reason: "load-error"; message: string }
  | { reason: "api-mismatch"; foundVersion: unknown; missing: string[] }

/** Why the seam module is not a compatible `@cleocode/core/goal`, or undefined when it is. */
export function coreMismatch(mod: unknown): Extract<ContractFallback, { reason: "api-mismatch" }> | undefined {
  const seam = (mod && typeof mod === "object" ? mod : {}) as { GOAL_API_VERSION?: unknown; contract?: Record<string, unknown> }
  const contract = seam.contract && typeof seam.contract === "object" ? seam.contract : {}
  const missing = REQUIRED.filter((key) => typeof contract[key] !== "function").map((key) => `contract.${key}`)
  if (seam.GOAL_API_VERSION === CORE_GOAL_API_VERSION && !missing.length) return undefined
  return { reason: "api-mismatch", foundVersion: seam.GOAL_API_VERSION ?? null, missing }
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
const NOT_FOUND = new Set(["ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND"])

/** The core seam module as a provider, or undefined when it is not a compatible `@cleocode/core/goal`. */
export function coreProvider(mod: unknown, version: string | undefined): ContractProvider | undefined {
  if (coreMismatch(mod)) return undefined
  const impl = (mod as { contract: unknown }).contract as ContractImpl
  return {
    name: `cleocode-core@${version ?? "unknown"}`,
    impl: {
      // Core defaults the ADR projection root to CLEO's project root; the
      // runtime has always used the working directory. Keep that.
      parseContract: (text, options = {}) => impl.parseContract(text, { ...options, projectRoot: options.projectRoot ?? process.cwd() }),
      lockOf: (text) => impl.lockOf(text),
      formatIssues: (issues) => impl.formatIssues(issues),
      renderSystemBlock: (contract, lock, goalsRel) => impl.renderSystemBlock(contract, lock, goalsRel),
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

/** A core that cannot be resolved is not installed; one that resolves but fails to import is broken. */
const loadCore = async (): Promise<ContractProvider | ContractFallback> => {
  let entry: string
  try {
    entry = import.meta.resolve(CORE_GOAL)
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code
    if ((typeof code === "string" && NOT_FOUND.has(code)) || /cannot find (module|package)/i.test(message(error))) return { reason: "not-installed" }
    return { reason: "load-error", message: message(error) }
  }
  let mod: unknown
  try {
    mod = await import(CORE_GOAL)
  } catch (error) {
    return { reason: "load-error", message: message(error) }
  }
  return coreMismatch(mod) ?? (coreProvider(mod, packageVersion(entry)) as ContractProvider)
}

/**
 * Select the provider: tries `@cleocode/core/goal` at most once per process
 * (later calls return the same promise) and falls back to the bundled copy
 * when it is absent, fails to load or does not speak this API version,
 * recording which (contractFallback). A loader that throws is a load-error.
 */
export function loadContractProvider(load: () => Promise<ContractProvider | ContractFallback> = loadCore): Promise<ContractProvider> {
  loading ??= load()
    .catch((error): ContractFallback => ({ reason: "load-error", message: message(error) }))
    .then((result) => {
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
