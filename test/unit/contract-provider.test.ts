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
  delegateMismatch,
  loadCore,
  loadError,
  loadContractProvider,
  lockOf,
  packageVersion,
  parseContract,
  resetContractProvider,
  summarize,
  renderSystemBlock,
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
    expect(pinned).toBe("2026.12.18")
    const provider = await loadContractProvider()
    expect(provider.name).toBe(`cleocode-core@${pinned}`)
    expect(contractProvider()).toBe("cleocode-core@2026.12.18")
    expect(contractFallback()).toBeUndefined()
    // The fields goal_status and the snapshot spread.
    expect(contractProviderStatus()).toEqual({ contractProvider: "cleocode-core@2026.12.18" })
    expect(lockOf("schema: goal/v1\n")).toBe(BUNDLED_PROVIDER.impl.lockOf("schema: goal/v1\n"))
  })

  test("T197/T257: a core-served contract keeps autonomy.delegate, parsed and rendered by core itself", async () => {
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
    // T257: core renders the delegate line itself, where the bundled renderer puts it.
    const parsed = parseContract(yaml("[rebase]"))
    const block = renderSystemBlock(parsed.contract!, parsed.lock)
    expect(block).toContain("Delegated owner acts (owner-set): rebase.")
    expect(block).toContain("You are never a delegate")
    expect(block).toBe(BUNDLED_PROVIDER.impl.renderSystemBlock(parsed.contract!, parsed.lock))
    const bad = parseContract(yaml("[merge]"))
    expect(bad.contract).toBeUndefined()
    expect(bad.issues.some((i) => i.path === "autonomy.delegate" && i.level === "error")).toBe(true)
  })

  test("T257: a core that passes the seam check but drops autonomy.delegate falls back to bundled, quietly", async () => {
    const logged: string[] = []
    const stub = join(import.meta.dir, "../fixtures/core-no-delegate/goal/api.ts")
    const provider = await loadContractProvider(() => loadCore(stub), (line) => logged.push(line))
    expect(provider).toBe(BUNDLED_PROVIDER)
    expect(contractProvider()).toBe("bundled")
    expect(contractFallback()).toEqual({ reason: "api-mismatch", foundVersion: 1, missing: [], summary: "core lacks autonomy.delegate" })
    expect(logged.join("\n")).toContain("core lacks autonomy.delegate")
    // The stub is a whole goal/v1 seam; only the delegate probe refuses it.
    const mod = await import(stub)
    expect(coreMismatch(mod)).toBeUndefined()
    expect(delegateMismatch(mod)?.summary).toBe("core lacks autonomy.delegate")
    // Delegation still parses and renders, through the bundled copy.
    const text = `${await Bun.file(join(import.meta.dir, "../fixtures/delegate.goal.yaml")).text()}`
    const parsed = parseContract(text)
    expect(parsed.contract?.autonomy.delegate).toEqual(["rebase", "bless"])
    expect(renderSystemBlock(parsed.contract!, parsed.lock)).toContain("Delegated owner acts (owner-set): rebase, bless.")
    // The pinned core passes the probe.
    expect(delegateMismatch(await import("@cleocode/core/goal"))).toBeUndefined()
  })

  test("T262: delegateMismatch of a module with no contract is a mismatch, never a throw", () => {
    for (const mod of [null, undefined, {}, { contract: null }])
      expect(delegateMismatch(mod)).toEqual({ reason: "api-mismatch", foundVersion: CORE_GOAL_API_VERSION, missing: [], summary: "core lacks autonomy.delegate" })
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
    // A standalone home-relative path and a file:/// URL.
    expect(summarize("read ~/notes/a b.md:4 failed", 200, none)).toBe("read <path>:4 failed")
    expect(summarize("at file:///opt/run/app dir/y.mjs:9:1", 200, none)).toBe("at <path>:9:1")
    expect(summarize("~/x.js", 200, none)).toBe("<path>")
    expect(summarize("file:///opt/z.mjs", 200, none)).toBe("<path>")
    // Base64 forms that need "=" padding (13 bytes: "==", 14 bytes: "="), padded and unpadded.
    for (const secret of ["pad-secret-1x", "pad-secret-1x2"]) {
      const encoded = Buffer.from(secret).toString("base64")
      expect(encoded).toMatch(/[^=]=$|==$/)
      for (const form of [encoded, encoded.replace(/=+$/, "")]) expect(summarize(`tok ${form} end`, 200, { T245_PADDED: secret })).toBe("tok <env> end")
    }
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

// T245: summarize() runs on host input of any size, so no regex in it may backtrack
// quadratically: each adversarial 1 MB line redacts in under 200 ms.
test("summarize stays linear on 1 MB adversarial lines (T245)", () => {
  const M = 1_000_000
  const inputs: Record<string, string> = {
    "a path with no node_modules": `/${"a".repeat(M)}`,
    "node_modules without a slash": `/${"node_modules".repeat(M / 12)}`,
    "many node_modules segments": `/x${"/node_modules/@a".repeat(M / 16)}`,
    "a scope without a slash": `/node_modules/@${"a".repeat(M)}`,
    "a quote never closed": `'/${"a'".repeat(M / 2)}`,
    "many quoted roots": "'/".repeat(M / 2),
    "only slashes": "/".repeat(M),
    "spaced roots": " /".repeat(M / 2),
    "line suffixes": ":1/".repeat(M / 3),
    "UNC roots": "\\\\".repeat(M / 2),
    "file: roots": "file://".repeat(M / 7),
    "home roots": "~/".repeat(M / 2),
    "drive roots": "C:\\".repeat(M / 3),
    "whitespace runs": " \n\t".repeat(M / 3),
    "lookbehind misses": "a/".repeat(M / 2),
    "one path per line": "/a\n".repeat(M / 3),
    "env hits": "probe-secret-9f3a ".repeat(M / 18),
  }
  const env = { T245_A: "probe-secret-9f3a", T245_B: "x".repeat(1000) }
  for (const [label, input] of Object.entries(inputs)) {
    const start = performance.now()
    summarize(input, 200, env)
    expect({ label, fast: performance.now() - start < 200 }).toEqual({ label, fast: true })
  }
})
