// T388 round 9 (lead request): every reviewer probe file is a permanent fixture corpus with an expected verdict,
// so narrowing can never reopen a closed hole unnoticed and safe/deferred forms do not regress closed.
import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join, relative, resolve } from "node:path"
import { targetPaths } from "../../src/engine/write-guard"
import { goalStatePaths, resolveStoreRoots, storePathKind } from "../../src/engine/store-root"

const FIXTURES = join(import.meta.dir, "..", "fixtures", "guard-probes")
const base = mkdtempSync(join(tmpdir(), "ocg-guard-fixtures-"))
afterAll(() => rmSync(base, { recursive: true, force: true }))

const root = join(base, "p")
mkdirSync(join(root, ".cleo", "goals", "demo"), { recursive: true })
mkdirSync(join(root, ".opencode", "goals", "demo"), { recursive: true })
mkdirSync(join(root, ".git"), { recursive: true })
mkdirSync(join(root, "src"), { recursive: true })
mkdirSync(join(root, "sub"), { recursive: true })
symlinkSync(".cleo", join(root, "lnk"))
// Reviewer probes include macOS case-insensitive spellings (.CLEO, .Cleo/Goals, .OPENCODE/GOALS); emulate that on
// case-sensitive Linux runners so canonical prefix resolution matches the recorded expected verdicts.
for (const [link, target] of [
  [join(root, ".CLEO"), ".cleo"],
  [join(root, ".Cleo"), ".cleo"],
  [join(root, ".cleo", "Goals"), "goals"],
  [join(root, ".OPENCODE"), ".opencode"],
  [join(root, ".opencode", "GOALS"), "goals"],
] as const) {
  try { symlinkSync(target, link) } catch {}
}
mkdirSync(join(base, "ext"), { recursive: true })
symlinkSync(join(root, ".cleo"), join(base, "ext", "out"))
mkdirSync(join(base, "lineage"), { recursive: true })
const lineage = join(base, "lineage")
const roots = resolveStoreRoots(root)
const storePaths = goalStatePaths(roots)
const archives = [roots.archiveRel, roots.legacy.archiveRel]

type FixtureItem = { id: string; command: string; expect: "refused" | "allowed" }
const files = readdirSync(FIXTURES).filter((f) => f.endsWith(".json")).sort()

const judge = (command: string): "refused" | "allowed" => {
  const materialized = command.replaceAll("{{ROOT}}", root).replaceAll("{{EXT}}", join(base, "ext", "out"))
  let paths: string[]
  try {
    paths = targetPaths("bash", { command: materialized, workdir: root }, storePaths, [lineage], archives, root)
  } catch {
    return "refused"
  }
  for (const p of paths) {
    const abs = p.startsWith("~") ? p : isAbsolute(p) ? p : resolve(root, p)
    if (abs === lineage || abs.startsWith(lineage + "/")) return "refused"
    const rel = relative(root, resolve(root, p))
    if (rel === ".." || rel.startsWith("../")) continue
    const kind = storePathKind(roots, rel)
    const owned = rel === ".cleo/goals/demo" || rel.startsWith(".cleo/goals/demo/") || ".cleo/goals/demo".startsWith(rel + "/")
    const receipt = (kind === "active" || kind === "legacy") && /(^|\/)\.(?:owner-|launch-approvals)/.test(rel)
    if (kind === "active-archive" || kind === "legacy-archive" || receipt || owned || kind === "active" || kind === "legacy") return "refused"
  }
  return "allowed"
}

test("guard probe fixture corpus: every reviewer probe keeps its expected verdict", () => {
  const mismatches: string[] = []
  let total = 0
  for (const file of files) {
    const data = JSON.parse(readFileSync(join(FIXTURES, file), "utf8")) as { source: string; items: FixtureItem[] }
    for (const item of data.items) {
      total++
      const actual = judge(item.command)
      if (actual !== item.expect) mismatches.push(`${file} ${item.id}: expected ${item.expect}, got ${actual} :: ${item.command.replace(/\n/g, "\\n").slice(0, 140)}`)
    }
  }
  expect(total).toBeGreaterThanOrEqual(740)
  expect(mismatches).toEqual([])
})
