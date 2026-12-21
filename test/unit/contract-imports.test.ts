import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { BUNDLED_ONLY } from "../../src/contract/provider"
import * as render from "../../src/contract/render"

// T242: every runtime read of a contract value (parse, render, lock, issue
// format) goes through src/contract/provider.ts, so @cleocode/core/goal serves
// it when installed. A runtime (non-type) import of contract/parse, contract/render
// or contract/lock outside src/contract fails here unless every name it imports
// is on provider.ts's BUNDLED_ONLY list (reads core/goal does not export).

const src = join(import.meta.dir, "../../src")
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []))

const IMPORT = /^\s*(import|export)\s+(type\s+)?([^"';]*?)\s+from\s+["']([^"']*\/contract\/(?:parse|render|lock)(?:\.[jt]s)?)["']/gms
const DYNAMIC = /import\(\s*["']([^"']*\/contract\/(?:parse|render|lock)(?:\.[jt]s)?)["']\s*\)/g

/** Runtime names a static import binds; type-only names and `import type` are skipped. */
const runtimeNames = (whole: string | undefined, clause: string) => {
  if (whole) return []
  const names = clause.match(/\{([^}]*)\}/)?.[1]?.split(",").map((s) => s.trim()).filter(Boolean) ?? []
  const runtime = names.filter((n) => !n.startsWith("type ")).map((n) => n.split(/\s+as\s+/)[0]!.trim())
  const rest = clause.replace(/\{[^}]*\}/, "").replace(/,/g, " ").trim()
  return rest ? [...runtime, rest] : runtime
}

function offenders(root = src) {
  const found: string[] = []
  for (const path of files(root)) {
    const rel = relative(root, path)
    if (rel.startsWith("contract/")) continue
    const text = readFileSync(path, "utf8")
    for (const m of text.matchAll(IMPORT))
      for (const name of runtimeNames(m[2], m[3]!)) if (!(name in BUNDLED_ONLY)) found.push(`${rel}: ${name} from ${m[4]}`)
    for (const m of text.matchAll(DYNAMIC)) found.push(`${rel}: dynamic import of ${m[1]}`)
  }
  return found
}

test("no runtime import of contract/parse|render|lock outside src/contract bypasses the provider (T242)", () => {
  expect(offenders()).toEqual([])
})

test("the scan sees a runtime import and lets type-only ones through", () => {
  const probe = (line: string) => [...line.matchAll(IMPORT)].flatMap((m) => runtimeNames(m[2], m[3]!))
  expect(probe('import { parseContract } from "../contract/parse"')).toEqual(["parseContract"])
  expect(probe('import { renderTailNote as r, type TailKind } from "../contract/render"')).toEqual(["renderTailNote"])
  expect(probe('import type { ParseResult } from "../contract/parse"')).toEqual([])
  expect(probe('import * as render from "../contract/render"')).toEqual(["* as render"])
})

test("every bundled-only read exists in the bundled copy and has a reason", () => {
  for (const [name, reason] of Object.entries(BUNDLED_ONLY)) {
    expect(typeof (render as Record<string, unknown>)[name]).toBe("function")
    expect(reason.length).toBeGreaterThan(10)
  }
})
