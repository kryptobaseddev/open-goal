import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { parseContract as bundledParse } from "../../src/contract/parse"
import {
  BUNDLED_PROVIDER,
  CORE_GOAL_API_VERSION,
  type ContractImpl,
  type ContractProvider,
  contractFallback,
  contractProvider,
  contractProviderStatus,
  coreMismatch,
  coreProvider,
  loadContractProvider,
  lockOf,
  packageVersion,
  parseContract,
  resetContractProvider,
} from "../../src/contract/provider"

// T239: parse, render and lock resolve through @cleocode/core/goal when it is
// installed and compatible; otherwise the bundled copy serves and says so.

const fakeContract = (calls: unknown[][] = []): ContractImpl => ({
  parseContract: (text, options) => {
    calls.push([text, options])
    return { issues: [], lock: "core-lock" }
  },
  lockOf: () => "core-lock",
  formatIssues: () => "core-issues",
  renderSystemBlock: () => "core-block",
})

afterEach(() => resetContractProvider())

describe("contract provider (T239)", () => {
  test("without @cleocode/core installed the bundled copy serves", async () => {
    const provider = await loadContractProvider()
    expect(provider).toBe(BUNDLED_PROVIDER)
    expect(contractProvider()).toBe("bundled")
    expect(lockOf("x")).toBe(BUNDLED_PROVIDER.impl.lockOf("x"))
    // T242: a missing peer is the normal case, recorded but not an error.
    expect(contractFallback()).toEqual({ reason: "not-installed" })
    expect(contractProviderStatus()).toEqual({ contractProvider: "bundled", contractFallback: { reason: "not-installed" } })
  })

  test("before the load settles no fallback reason is claimed (T242)", () => {
    expect(contractProviderStatus()).toEqual({ contractProvider: "bundled" })
  })

  test("a broken core is a load-error carrying its message (T242)", async () => {
    await loadContractProvider(async () => {
      throw new SyntaxError("Unexpected token in dist/goal/api.js")
    })
    expect(contractProvider()).toBe("bundled")
    expect(contractFallback()).toEqual({ reason: "load-error", message: "Unexpected token in dist/goal/api.js" })
  })

  test("an incompatible core is an api-mismatch naming the found version or the missing functions (T242)", async () => {
    await loadContractProvider(async () => coreMismatch({ GOAL_API_VERSION: 2, contract: fakeContract() })!)
    expect(contractProvider()).toBe("bundled")
    expect(contractFallback()).toEqual({ reason: "api-mismatch", foundVersion: 2, missing: [] })
    const { lockOf: _, ...partial } = fakeContract()
    expect(coreMismatch({ GOAL_API_VERSION: CORE_GOAL_API_VERSION, contract: partial })).toEqual({ reason: "api-mismatch", foundVersion: 1, missing: ["contract.lockOf"] })
    expect(coreMismatch({})).toEqual({ reason: "api-mismatch", foundVersion: null, missing: ["contract.parseContract", "contract.lockOf", "contract.formatIssues", "contract.renderSystemBlock"] })
    expect(coreMismatch({ GOAL_API_VERSION: CORE_GOAL_API_VERSION, contract: fakeContract() })).toBeUndefined()
  })

  test("a compatible core seam is selected and named with its version", async () => {
    const calls: unknown[][] = []
    const core = coreProvider({ GOAL_API_VERSION: CORE_GOAL_API_VERSION, contract: fakeContract(calls) }, "2026.12.20")
    expect(core?.name).toBe("cleocode-core@2026.12.20")
    await loadContractProvider(async () => core as ContractProvider)
    expect(contractProvider()).toBe("cleocode-core@2026.12.20")
    expect(contractFallback()).toBeUndefined()
    expect(contractProviderStatus()).toEqual({ contractProvider: "cleocode-core@2026.12.20" })
    expect(parseContract("schema: goal/v1\n").lock).toBe("core-lock")
    // The runtime's ADR-projection default (the working directory) is kept.
    expect(calls[0]![1]).toEqual({ projectRoot: process.cwd() })
    parseContract("x", { projectRoot: "/elsewhere", slug: "s" })
    expect(calls[1]![1]).toEqual({ projectRoot: "/elsewhere", slug: "s" })
  })

  test("an older, newer or partial seam is refused", () => {
    expect(coreProvider(undefined, "1")).toBeUndefined()
    expect(coreProvider({ contract: fakeContract() }, "1")).toBeUndefined()
    expect(coreProvider({ GOAL_API_VERSION: 0, contract: fakeContract() }, "1")).toBeUndefined()
    expect(coreProvider({ GOAL_API_VERSION: CORE_GOAL_API_VERSION + 1, contract: fakeContract() }, "1")).toBeUndefined()
    const { renderSystemBlock: _, ...partial } = fakeContract()
    expect(coreProvider({ GOAL_API_VERSION: CORE_GOAL_API_VERSION, contract: partial }, "1")).toBeUndefined()
  })

  test("the import is attempted at most once, and a failed load falls back", async () => {
    let attempts = 0
    const failing = async () => {
      attempts++
      throw new Error("Cannot find package '@cleocode/core'")
    }
    const [a, b] = await Promise.all([loadContractProvider(failing), loadContractProvider(failing)])
    await loadContractProvider(failing)
    expect(attempts).toBe(1)
    expect(a).toBe(BUNDLED_PROVIDER)
    expect(b).toBe(BUNDLED_PROVIDER)
    expect(contractProvider()).toBe("bundled")
    expect(contractFallback()).toEqual({ reason: "load-error", message: "Cannot find package '@cleocode/core'" })
    expect(parseContract("schema: goal/v1\n", { decisions: [] })).toEqual(bundledParse("schema: goal/v1\n", { decisions: [] }))
  })

  test("the version is read from the package that owns the resolved module", () => {
    const pkg = require("../../package.json") as { name: string; version: string }
    expect(packageVersion(join(import.meta.dir, "../../src/contract/provider.ts"), pkg.name)).toBe(pkg.version)
    expect(packageVersion(`file://${join(import.meta.dir, "x.ts")}`, pkg.name)).toBe(pkg.version)
    expect(packageVersion(join(import.meta.dir, "x.ts"), "@cleocode/not-here")).toBeUndefined()
  })
})
