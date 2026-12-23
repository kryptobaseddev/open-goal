import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { BUNDLED_PROVIDER, type ContractFallback, type ContractProvider, coreProvider, loadCore, loadError, packageVersion } from "../../src/contract/provider"

// T239 AC2: every goal.yaml of the contract corpus (the repo's tracked
// goal.yaml files, plus cleocode's fixture corpus when a source checkout is
// given) parses, renders and locks byte-identically through the bundled copy
// and @cleocode/core/goal, loaded through the same provider adapter the runtime
// uses. T252: by default core is the exact-pinned devDependency, resolved from
// node_modules by the runtime loader, so this runs in the required unit job.
// CLEOCODE_CORE_DIR, a built cleocode packages/core, overrides it (the
// non-required core-parity.yml early warning against cleocode main).

const coreDir = process.env.CLEOCODE_CORE_DIR
const repo = join(import.meta.dir, "../..")
const pinned = (JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as { devDependencies: Record<string, string> }).devDependencies["@cleocode/core"]

let core: ContractProvider | undefined
let unavailable: ContractFallback | undefined
if (coreDir) core = coreProvider(await import(join(coreDir, "dist/goal/api.js")), packageVersion(join(coreDir, "package.json")))
else {
  const loaded = await loadCore().catch(loadError)
  if ("reason" in loaded) unavailable = loaded
  else core = loaded
}

// T255: "not installed" is the loader's reading; skip only when the package
// does not resolve from the repo root either (a hoisted copy counts) and no
// node_modules/@cleocode/core directory exists, outside CI, and say so on stderr
// as well as in the skipped test's name. A core that is on disk but does not
// load (no package.json, a broken hoisted install) fails below like any other
// load failure.
const coreResolves = (() => {
  try {
    Bun.resolveSync("@cleocode/core/package.json", repo)
    return true
  } catch {
    return false
  }
})()
const corePresent = coreResolves || existsSync(join(repo, "node_modules/@cleocode/core"))
const inCI = Boolean(process.env.CI || process.env.GITHUB_ACTIONS)
if (unavailable?.reason === "not-installed" && !corePresent && !inCI) {
  const why = `contract parity with @cleocode/core: SKIPPED, @cleocode/core@${pinned} is not installed (run bun install) and CLEOCODE_CORE_DIR is unset`
  console.warn(`[contract-parity-core] ${why}`)
  test.skip(why, () => {})
} else if (unavailable) {
  // T252: core is a devDependency; in CI, when core is on disk, or when an installed core is broken, a missing core fails the job, never skips it.
  test("contract parity with @cleocode/core: the pinned devDependency loads", () => {
    throw new Error(`@cleocode/core@${pinned} did not load, so goal/v1 parity was not checked: ${JSON.stringify(unavailable)}`)
  })
} else {
  const fixtures = coreDir ? join(coreDir, "src/goal/contract/__tests__/fixtures/corpus") : undefined
  const tracked = execFileSync("git", ["ls-files", "*goal.yaml"], { cwd: repo, encoding: "utf8" }).split("\n").filter(Boolean)
  const corpus: [string, string][] = [
    ...tracked.map((rel): [string, string] => [rel, join(repo, rel)]),
    ...(fixtures && existsSync(fixtures) ? readdirSync(fixtures).filter((f) => f.endsWith(".goal.yaml")).sort() : []).map((f): [string, string] => [`core-fixture:${f}`, join(fixtures!, f)]),
  ]
  const sides = [BUNDLED_PROVIDER.impl, core?.impl] as const

  describe(`goal/v1 parity: bundled vs ${core?.name ?? "an incompatible core"} (T239)`, () => {
    test("core is a compatible seam and the corpus is whole", () => {
      expect(core?.name).toStartWith("cleocode-core@")
      // T252: without a source checkout the installed core is the exact pin.
      if (!coreDir) expect(core?.name).toBe(`cleocode-core@${pinned}`)
      expect(tracked.length).toBeGreaterThanOrEqual(32)
      // T257: the corpus covers autonomy.delegate (core parses and renders it since 2026.12.18).
      expect(tracked).toContain("test/fixtures/delegate.goal.yaml")
      // T297 AC6: the corpus covers the autonomy fields core does not parse (decide, decide_threshold, launch), so the
      // provider overlay is held to byte parity with the real core on every run.
      expect(tracked).toContain("test/fixtures/launch-directive.goal.yaml")
      // The fixture corpus ships only in a cleocode source checkout.
      if (coreDir) expect(corpus.length).toBeGreaterThan(tracked.length)
    })

    for (const [label, path] of corpus) {
      test(`${label}: lock, issues, contract and renders are byte-identical`, () => {
        const text = readFileSync(path, "utf8")
        const [ours, theirs] = sides.map((impl) => {
          const parsed = impl!.parseContract(text, { decisions: [] })
          const withProjection = impl!.parseContract(text, { projectRoot: repo })
          return {
            lock: parsed.lock,
            lockOf: impl!.lockOf(text),
            issues: parsed.issues,
            formatted: impl!.formatIssues(parsed.issues),
            projectionIssues: withProjection.issues,
            contract: parsed.contract ? JSON.stringify(parsed.contract) : undefined,
            render: parsed.contract ? impl!.renderSystemBlock(parsed.contract, parsed.lock) : undefined,
            renderCleo: parsed.contract ? impl!.renderSystemBlock(parsed.contract, parsed.lock, ".cleo/goals") : undefined,
          }
        })
        expect(theirs!.lock).toBe(ours!.lock)
        expect(theirs!.lockOf).toBe(ours!.lock)
        expect(theirs).toEqual(ours!)
      })
    }
  })
}
