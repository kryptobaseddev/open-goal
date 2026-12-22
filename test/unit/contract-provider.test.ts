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
    // T245: an unquoted path runs to the end of the line, so everything after it goes too.
    expect(fallback.summary).toBe("Cannot find package '@cleocode/contracts' imported from @cleocode/core")
    for (const leak of [home, "/srv/", "/opt/", "Users", "notes", "projects"]) expect(fallback.summary).not.toContain(leak)
    expect(fallback.summary.length).toBeLessThanOrEqual(200)
    expect(JSON.stringify(contractProviderStatus())).not.toContain(home)
    // The host log keeps the whole message for the owner.
    expect(logged.join("\n")).toContain(`${home}/projects/app/node_modules/@cleocode/core/dist/goal/api.js`)
    expect(summarize("x".repeat(500)).length).toBe(200)
    expect(loadError("plain").code).toBe("string")
  })

  test("summarize redacts UNC paths, paths with spaces and env values (T245)", () => {
    const none = {}
    // A path runs from its root to a :<digits> suffix or the end of the line, never stopping at a space or "(".
    for (const path of ["\\\\server\\share\\build\\x.js", "\\\\wsl.localhost\\Ubuntu\\home\\me\\y.js", "\\\\?\\C:\\Users\\me\\z.js", "//server/share/w.js", "file://host/share/dir/v.js", "C:\\Program Files (x86)\\My  Big   Dir\\a b.js", "/Users/Ann Lee/My Apps/spaced name.js"])
      expect(summarize(`load failed at ${path}:12:5\nnext line`, 200, none)).toBe("load failed at <path>:12:5 next line")
    // A quoted path ends only at the closing quote of the same kind that no word character follows.
    expect(summarize("Cannot find module '/Users/O'Brien/x.js' imported from \"/Users/O'Brien/My  Apps/y.js\" today", 200, none)).toBe(
      "Cannot find module '<path>' imported from \"<path>\" today",
    )
    expect(summarize('at "C:\\Program Files (x86)\\nodejs\\node_modules\\@cleocode\\core\\api.js" and (C:\\Program Files\\app\\z.js:3)', 200, none)).toBe('at "@cleocode/core" and (<path>:3)')
    const mixed = "x \\\\server\\share\\a\n/Users/Ann Lee/My Apps/b.js\nC:\\Program Files (x86)\\c.js\n\\\\wsl.localhost\\Ubuntu\\d\n'/Users/O'Brien/e f.js'\nfile://host/share/g"
    for (const leak of ["Ann", "Lee", "Apps", "Program", "Files", "x86", "server", "wsl", "Ubuntu", "Brien", "host", "share"]) expect(summarize(mixed, 200, none)).not.toContain(leak)
    // An env value longer than six characters is shown as a plain <env>, raw, URL-encoded or base64; its name is not shown.
    const secret = "s3cr3t/t0ken+value"
    const env = { T245_TOKEN: secret, T245_SHORT: "abcdef", T245_HOME: "/home/me" }
    for (const form of [secret, encodeURIComponent(secret), Buffer.from(secret).toString("base64"), Buffer.from(secret).toString("base64url")])
      expect(summarize(`auth failed with ${form} (abcdef) at /home/me/x.js`, 200, env)).toBe("auth failed with <env> (abcdef) at <path>")
    process.env.T245_PROBE_SECRET = "probe-secret-9f3a"
    try {
      expect(summarize("bad key probe-secret-9f3a")).toBe("bad key <env>")
      const summary = loadError(new Error("token probe-secret-9f3a rejected")).summary
      expect(summary).toBe("token <env> rejected")
      expect(summary).not.toContain("T245_PROBE_SECRET")
    } finally {
      delete process.env.T245_PROBE_SECRET
    }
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
