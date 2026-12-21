import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { parseContract as bundledParse } from "../../src/contract/parse"
import {
  BUNDLED_PROVIDER,
  CORE_GOAL_API_VERSION,
  type ContractImpl,
  contractProvider,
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
  })

  test("a compatible core seam is selected and named with its version", async () => {
    const calls: unknown[][] = []
    const core = coreProvider({ GOAL_API_VERSION: CORE_GOAL_API_VERSION, contract: fakeContract(calls) }, "2026.12.20")
    expect(core?.name).toBe("cleocode-core@2026.12.20")
    await loadContractProvider(async () => core)
    expect(contractProvider()).toBe("cleocode-core@2026.12.20")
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
    expect(parseContract("schema: goal/v1\n", { decisions: [] })).toEqual(bundledParse("schema: goal/v1\n", { decisions: [] }))
  })

  test("the version is read from the package that owns the resolved module", () => {
    const pkg = require("../../package.json") as { name: string; version: string }
    expect(packageVersion(join(import.meta.dir, "../../src/contract/provider.ts"), pkg.name)).toBe(pkg.version)
    expect(packageVersion(`file://${join(import.meta.dir, "x.ts")}`, pkg.name)).toBe(pkg.version)
    expect(packageVersion(join(import.meta.dir, "x.ts"), "@cleocode/not-here")).toBeUndefined()
  })
})
