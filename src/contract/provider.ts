// T239 (ADR-097 A1 §1): parse, render and lock come from @cleocode/core/goal
// when it is installed and speaks this API version; otherwise from the bundled
// copy. Core is an optional peer, loaded by dynamic import only and never
// bundled, so a process holds one core. Until the load settles (and for good
// when core is absent or incompatible) the bundled copy serves; the parity test
// (test/unit/contract-parity-core.test.ts) pins both to the same bytes.
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { formatIssues as bundledFormat, lockOf as bundledLock, type ParseOptions, type ParseResult, parseContract as bundledParse } from "./parse"
import { renderSystemBlock as bundledRender } from "./render"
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

/** The core seam module as a provider, or undefined when it is not a compatible `@cleocode/core/goal`. */
export function coreProvider(mod: unknown, version: string | undefined): ContractProvider | undefined {
  if (!mod || typeof mod !== "object") return undefined
  const seam = mod as { GOAL_API_VERSION?: unknown; contract?: Record<string, unknown> }
  const contract = seam.contract
  if (seam.GOAL_API_VERSION !== CORE_GOAL_API_VERSION || !contract || REQUIRED.some((key) => typeof contract[key] !== "function")) return undefined
  const impl = contract as unknown as ContractImpl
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
let loading: Promise<ContractProvider> | undefined

const loadCore = async (): Promise<ContractProvider | undefined> => {
  const mod = await import(CORE_GOAL)
  let version: string | undefined
  try {
    version = packageVersion(import.meta.resolve(CORE_GOAL))
  } catch {}
  return coreProvider(mod, version)
}

/**
 * Select the provider: tries `@cleocode/core/goal` at most once per process
 * (later calls return the same promise) and falls back to the bundled copy
 * when it is absent, fails to load or does not speak this API version.
 */
export function loadContractProvider(load: () => Promise<ContractProvider | undefined> = loadCore): Promise<ContractProvider> {
  loading ??= load()
    .catch(() => undefined)
    .then((provider) => (current = provider ?? BUNDLED_PROVIDER))
  return loading
}

/** Test seam: forget the selection so the next load runs again. */
export function resetContractProvider() {
  current = BUNDLED_PROVIDER
  loading = undefined
}

/** Which implementation serves: "cleocode-core@<version>" or "bundled". */
export const contractProvider = () => current.name

export const parseContract = (text: string, options?: ParseOptions): ParseResult => current.impl.parseContract(text, options)
export const lockOf = (text: string) => current.impl.lockOf(text)
export const formatIssues = (issues: Issue[]) => current.impl.formatIssues(issues)
export const renderSystemBlock = (contract: Contract, lock: string, goalsRel?: string) => current.impl.renderSystemBlock(contract, lock, goalsRel)
