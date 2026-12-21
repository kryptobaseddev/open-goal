import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { BUNDLED_PROVIDER, type ContractProvider, coreProvider, packageVersion } from "../../src/contract/provider"

// T239 AC2: every goal.yaml of the contract corpus (the repo's tracked
// goal.yaml files plus cleocode's fixture corpus) parses, renders and locks
// byte-identically through the bundled copy and @cleocode/core/goal. Core is
// loaded from CLEOCODE_CORE_DIR, a built cleocode packages/core, through the
// same provider adapter the runtime uses.
//
// TODO(T239 follow-up, separate PR): once @cleocode/core 2026.12.15 is on npm,
// add it as an exact-pinned devDependency and run this test in the required
// unit job against the installed package. The source-built core-parity.yml
// workflow stays as the cleocode-main early warning.

const coreDir = process.env.CLEOCODE_CORE_DIR
const repo = join(import.meta.dir, "../..")

if (!coreDir) {
  test.skip("contract parity with @cleocode/core: SKIPPED, set CLEOCODE_CORE_DIR to a built cleocode packages/core to run it", () => {})
} else {
  const fixtures = join(coreDir, "src/goal/contract/__tests__/fixtures/corpus")
  const tracked = execFileSync("git", ["ls-files", "*goal.yaml"], { cwd: repo, encoding: "utf8" }).split("\n").filter(Boolean)
  const corpus: [string, string][] = [
    ...tracked.map((rel): [string, string] => [rel, join(repo, rel)]),
    ...(existsSync(fixtures) ? readdirSync(fixtures).filter((f) => f.endsWith(".goal.yaml")).sort() : []).map((f): [string, string] => [`core-fixture:${f}`, join(fixtures, f)]),
  ]
  const mod = await import(join(coreDir, "dist/goal/api.js"))
  const core = coreProvider(mod, packageVersion(join(coreDir, "package.json"))) as ContractProvider
  const sides = [BUNDLED_PROVIDER.impl, core?.impl] as const

  describe(`goal/v1 parity: bundled vs ${core?.name ?? "an incompatible core"} (T239)`, () => {
    test("core is a compatible seam and the corpus is whole", () => {
      expect(core?.name).toStartWith("cleocode-core@")
      expect(tracked.length).toBeGreaterThanOrEqual(31)
      expect(corpus.length).toBeGreaterThan(tracked.length)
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
