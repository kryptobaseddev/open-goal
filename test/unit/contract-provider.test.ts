import { afterEach, describe, expect, test } from "bun:test"
import { homedir } from "node:os"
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
  loadCore,
  loadError,
  loadContractProvider,
  lockOf,
  packageVersion,
  parseContract,
  resetContractProvider,
  summarize,
  renderSystemBlock,
  withDelegateLine,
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
    // T252: core is now a devDependency, so absence goes through the real loader with a specifier nothing provides.
    const provider = await loadContractProvider(() => loadCore("@cleocode/t242-fixture-core-not-installed/goal"))
    expect(provider).toBe(BUNDLED_PROVIDER)
    expect(contractProvider()).toBe("bundled")
    expect(lockOf("x")).toBe(BUNDLED_PROVIDER.impl.lockOf("x"))
    // T242: a missing peer is the normal case, recorded but not an error.
    expect(contractFallback()).toEqual({ reason: "not-installed" })
    expect(contractProviderStatus()).toEqual({ contractProvider: "bundled", contractFallback: { reason: "not-installed" } })
  })

  test("with the pinned @cleocode/core installed, the real loader selects it and goal_status names it (T252)", async () => {
    const pkg = require("../../package.json") as { devDependencies: Record<string, string> }
    const pinned = pkg.devDependencies["@cleocode/core"]
    expect(pinned).toBe("2026.12.15")
    const provider = await loadContractProvider()
    expect(provider.name).toBe(`cleocode-core@${pinned}`)
    expect(contractProvider()).toBe("cleocode-core@2026.12.15")
    expect(contractFallback()).toBeUndefined()
    // The fields goal_status and the snapshot spread.
    expect(contractProviderStatus()).toEqual({ contractProvider: "cleocode-core@2026.12.15" })
    expect(lockOf("schema: goal/v1\n")).toBe(BUNDLED_PROVIDER.impl.lockOf("schema: goal/v1\n"))
  })

  test("T197: a core-served contract keeps autonomy.delegate, validated by the bundled parser", async () => {
    const provider = await loadContractProvider()
    expect(provider.name).toStartWith("cleocode-core@")
    const yaml = (delegate: string) => `schema: goal/v1
id: d
title: Delegation survives the core provider
intent: {verbatim: a lead may rebase}
outcome: the delegate list is read
non_goals: [none]
criteria:
  - id: C1
    statement: one.txt exists
    check: {kind: file, path: one.txt}
autonomy: {delegate: ${delegate}}
verification: {mode: host, max_rejections: 1}
`
    expect(parseContract(yaml("[rebase]")).contract?.autonomy.delegate).toEqual(["rebase"])
    // The worker's system block keeps the delegate line, where the bundled renderer puts it.
    const parsed = parseContract(yaml("[rebase]"))
    const block = renderSystemBlock(parsed.contract!, parsed.lock)
    expect(block).toContain("Delegated owner acts (owner-set): rebase.")
    expect(block).toContain("You are never a delegate")
    expect(block).toBe(BUNDLED_PROVIDER.impl.renderSystemBlock(parsed.contract!, parsed.lock))
    const bad = parseContract(yaml("[merge]"))
    expect(bad.contract).toBeUndefined()
    expect(bad.issues.some((i) => i.path === "autonomy.delegate" && i.level === "error")).toBe(true)
  })

  test("T197: withDelegateLine matches the exact rendered line, not its header", () => {
    const contract = { autonomy: { delegate: ["rebase"] } } as any
    const line = "Delegated owner acts (owner-set): rebase. A lead outside this run may run them through goal_manage, journaled, and over a protected path only when every protected-path commit in it merged on the default branch through a PR with a cleo review verdict from outside this goal's lineage. You are never a delegate: never edit protected paths to get them blessed."
    const partial = ["<goal_contract>", "Delegated owner acts (owner-set): rebase.", "Contract file: x", "</goal_contract>"].join("\n")
    const out = withDelegateLine(partial, contract)
    expect(out.split("\n")).toContain(line)
    expect(out.split("\n").indexOf(line)).toBe(2)
    expect(withDelegateLine(out, contract)).toBe(out)
    // The exact line embedded in a longer line is not a match either.
    expect(withDelegateLine(`<goal_contract>\nNote: ${line}\nContract file: x`, contract).split("\n")).toContain(line)
  })

  test("before the load settles no fallback reason is claimed (T242)", () => {
    expect(contractProviderStatus()).toEqual({ contractProvider: "bundled" })
  })

  test("a broken core is a load-error with a code and summary; the full message goes only to the host log (T242)", async () => {
    const logged: string[] = []
    await loadContractProvider(async () => {
      throw new SyntaxError("Unexpected token in dist/goal/api.js")
    }, (line) => logged.push(line))
    expect(contractProvider()).toBe("bundled")
    expect(contractFallback()).toEqual({ reason: "load-error", code: "SyntaxError", summary: "Unexpected token in dist/goal/api.js" })
    expect(logged.join("\n")).toContain("Unexpected token in dist/goal/api.js")
  })

  test("a path-bearing load error reaches the worker without host paths, bounded (T242)", async () => {
    const home = homedir()
    const error = Object.assign(
      new Error(`Cannot find package '@cleocode/contracts' imported from ${home}/projects/app/node_modules/@cleocode/core/dist/goal/api.js (also /srv/secret/build/x.js, file:///opt/run/y.mjs, C:\\Users\\me\\z.js, ~/notes/a.ts)${" pad".repeat(200)}`),
      { code: "ERR_MODULE_NOT_FOUND" },
    )
    const logged: string[] = []
    await loadContractProvider(async () => {
      throw error
    }, (line) => logged.push(line))
    const fallback = contractFallback() as { reason: string; code: string; summary: string }
    expect(fallback.reason).toBe("load-error")
    expect(fallback.code).toBe("ERR_MODULE_NOT_FOUND")
    expect(fallback.summary).toStartWith("Cannot find package '@cleocode/contracts' imported from @cleocode/core (also <path>, <path>, <path>, <path>)")
    for (const leak of [home, "/srv/", "/opt/", "Users", "notes", "projects"]) expect(fallback.summary).not.toContain(leak)
    expect(fallback.summary.length).toBeLessThanOrEqual(200)
    expect(JSON.stringify(contractProviderStatus())).not.toContain(home)
    // The host log keeps the whole message for the owner.
    expect(logged.join("\n")).toContain(`${home}/projects/app/node_modules/@cleocode/core/dist/goal/api.js`)
    expect(summarize("x".repeat(500)).length).toBe(200)
    expect(loadError("plain").code).toBe("string")
  })

  test("the real loader: a missing peer is not-installed; a missing nested dependency is a load-error (T242)", async () => {
    expect(await loadCore("@cleocode/t242-fixture-core-not-installed/goal")).toEqual({ reason: "not-installed" })
    const logged: string[] = []
    await loadContractProvider(() => loadCore(join(import.meta.dir, "../fixtures/core-nested-missing/goal/api.js")), (line) => logged.push(line))
    expect(contractProvider()).toBe("bundled")
    const fallback = contractFallback() as { reason: string; code: string; summary: string }
    expect(fallback.reason).toBe("load-error")
    expect(fallback.summary).toContain("@cleocode/t242-fixture-dependency-not-installed")
    expect(fallback.summary).not.toContain(import.meta.dir)
    expect(logged.join("\n")).toContain("t242-fixture-dependency-not-installed")
  })

  test("an incompatible core is an api-mismatch naming the found version or the missing functions (T242)", async () => {
    const logged: string[] = []
    await loadContractProvider(async () => coreMismatch({ GOAL_API_VERSION: 2, contract: fakeContract() })!, (line) => logged.push(line))
    expect(logged.join("\n")).toContain("found 2")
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
    const quiet = () => {}
    const [a, b] = await Promise.all([loadContractProvider(failing, quiet), loadContractProvider(failing, quiet)])
    await loadContractProvider(failing, quiet)
    expect(attempts).toBe(1)
    expect(a).toBe(BUNDLED_PROVIDER)
    expect(b).toBe(BUNDLED_PROVIDER)
    expect(contractProvider()).toBe("bundled")
    expect(contractFallback()).toEqual({ reason: "load-error", code: "Error", summary: "Cannot find package '@cleocode/core'" })
    expect(parseContract("schema: goal/v1\n", { decisions: [] })).toEqual(bundledParse("schema: goal/v1\n", { decisions: [] }))
  })

  test("the version is read from the package that owns the resolved module", () => {
    const pkg = require("../../package.json") as { name: string; version: string }
    expect(packageVersion(join(import.meta.dir, "../../src/contract/provider.ts"), pkg.name)).toBe(pkg.version)
    expect(packageVersion(`file://${join(import.meta.dir, "x.ts")}`, pkg.name)).toBe(pkg.version)
    expect(packageVersion(join(import.meta.dir, "x.ts"), "@cleocode/not-here")).toBeUndefined()
  })
})
