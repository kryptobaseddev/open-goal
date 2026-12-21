import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

// T204 — the engine names the store the project resolved
// (`this.store.roots.goalsRel`, `this.store.contractPath(slug)`), never the
// legacy folder. Since the canonical default became `.cleo/goals`, a literal
// `.opencode/goals/` in app.ts is a path this project may not have: it sent a
// stat() to a missing file, an agent to the wrong folder and an owner to the
// wrong place. Comments may still name the legacy folder; code may not. The
// legacy root itself is declared once, in src/engine/store-root.ts
// (LEGACY_GOALS_REL), and the write guard covers it explicitly.

const LEGACY = ".opencode/goals"
const source = readFileSync(join(import.meta.dir, "..", "..", "src", "server", "app.ts"), "utf8")

const commentLine = (line: string) => /^\s*(?:\/\/|\/\*|\*)/.test(line)

/** Code lines that hard-code the legacy store: the joined path, or the same
 *  path split across join() arguments (`".opencode", "goals"`). */
function hardCodedLegacy(line: string): boolean {
  if (commentLine(line)) return false
  return line.includes(`${LEGACY}/`) || /["']\.opencode["']\s*,\s*["']goals["']/.test(line)
}

const offenders = source
  .split("\n")
  .flatMap((line, index) => (hardCodedLegacy(line) ? [{ line: index + 1, text: line.trim() }] : []))

describe("src/server/app.ts names no fixed goals folder (T204)", () => {
  test("no code line contains the legacy `.opencode/goals/` path", () => {
    expect(offenders).toEqual([])
  })

  test("the guard sees the shapes it exists for, and ignores comments (it is not vacuous)", () => {
    expect(hardCodedLegacy('  updatedAt = statSync(join(this.root, ".opencode", "goals", slug, "goal.yaml")).mtimeMs')).toBe(true)
    expect(hardCodedLegacy("  await say(`read .opencode/goals/demo/ and report`)")).toBe(true)
    expect(hardCodedLegacy("  // T100: `.opencode/goals/**` always resolves at the project root.")).toBe(false)
    expect(hardCodedLegacy("   * this is the project root (today's behaviour). `.opencode/goals/**` always")).toBe(false)
    expect(hardCodedLegacy("  const rel = this.store.roots.goalsRel")).toBe(false)
    expect(hardCodedLegacy(`  return \`No live goals in \${this.store.roots.goalsRel}/.\``)).toBe(false)
  })
})
