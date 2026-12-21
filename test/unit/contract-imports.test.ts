import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import ts from "typescript"
import { BUNDLED_ONLY } from "../../src/contract/provider"
import * as render from "../../src/contract/render"

// T242: every runtime read of a contract value (parse, render, lock, issue
// format) goes through src/contract/provider.ts, so @cleocode/core/goal serves
// it when installed. A runtime import of contract/parse, contract/render or
// contract/lock outside src/contract fails here unless every name it binds is
// on provider.ts's BUNDLED_ONLY list (reads core/goal does not export).
// Type-only imports are fine. The files are parsed by the TypeScript parser,
// not matched by a regex, so comments, quotes, line breaks and neighbouring
// declarations cannot hide an import.

const src = join(import.meta.dir, "../../src")
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : /\.[cm]?tsx?$/.test(e.name) ? [join(dir, e.name)] : []))

const TARGET = /(?:^|\/)contract\/(?:parse|render|lock)(?:\.[cm]?[jt]sx?)?$/
const allowed = (name: string) => Object.hasOwn(BUNDLED_ONLY, name)

/** Runtime bindings of contract/parse|render|lock in one source text that bypass the provider. */
function scan(text: string, fileName = "probe.ts"): string[] {
  const found: string[] = []
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, fileName.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const at = (node: ts.Node) => `line ${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && TARGET.test(node.moduleSpecifier.text)) {
      const from = node.moduleSpecifier.text
      const clause = node.importClause
      if (!clause) found.push(`${at(node)}: side-effect import of ${from}`)
      else if (!clause.isTypeOnly) {
        if (clause.name && !allowed("default")) found.push(`${at(node)}: default import from ${from}`)
        const bindings = clause.namedBindings
        if (bindings && ts.isNamespaceImport(bindings)) found.push(`${at(node)}: namespace import of ${from}`)
        if (bindings && ts.isNamedImports(bindings))
          for (const el of bindings.elements) {
            const name = (el.propertyName ?? el.name).text
            if (!el.isTypeOnly && !allowed(name)) found.push(`${at(node)}: ${name} from ${from}`)
          }
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) && TARGET.test(node.moduleSpecifier.text) && !node.isTypeOnly) {
      const from = node.moduleSpecifier.text
      const clause = node.exportClause
      if (!clause || !ts.isNamedExports(clause)) found.push(`${at(node)}: re-export of all of ${from}`)
      else for (const el of clause.elements) {
        const name = (el.propertyName ?? el.name).text
        if (!el.isTypeOnly && !allowed(name)) found.push(`${at(node)}: re-export ${name} from ${from}`)
      }
    } else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
      const expr = node.moduleReference.expression
      if (ts.isStringLiteral(expr) && TARGET.test(expr.text)) found.push(`${at(node)}: import = require(${expr.text})`)
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      const kind = node.expression.kind === ts.SyntaxKind.ImportKeyword ? "dynamic import" : "require"
      const arg = node.arguments[0]
      // A literal specifier is checked; any computed one cannot be proven not to bypass the provider.
      if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) {
        if (TARGET.test(arg.text)) found.push(`${at(node)}: ${kind} of ${arg.text}`)
      } else found.push(`${at(node)}: ${kind} with a computed specifier (${arg ? arg.getText(sf) : "none"})`)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

test("no runtime import of contract/parse|render|lock outside src/contract bypasses the provider (T242)", () => {
  const found = files(src)
    .filter((path) => !relative(src, path).startsWith("contract/"))
    .flatMap((path) => scan(readFileSync(path, "utf8"), path).map((hit) => `${relative(src, path)} ${hit}`))
  expect(found).toEqual([])
})

// Each of these was missed by the regex scanner at 3766acb.
const BYPASSES: Record<string, string> = {
  "a preceding export type": 'export type A = { x: 1 }\nimport { parseContract } from "../contract/parse"\n',
  "a multi-line import with a quote in a comment": 'import {\n  // the "parse" helper\n  parseContract,\n} from "../contract/parse"\n',
  "a multi-line import with a semicolon in a comment": 'import {\n  parseContract, // read; then render\n  renderSystemBlock,\n} from "../contract/render"\n',
  "a side-effect import": 'import "../contract/render"\n',
  "a dynamic import with a template literal": "const m = await import(`../contract/parse`)\n",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the probe is source text holding a template literal
  "a computed dynamic import": "const m = await import(`../contract/${which}`)\n",
  "a dynamic import with options": 'const m = await import("../contract/lock", { with: { type: "js" } })\n',
  "a require": 'const m = require("../contract/parse")\n',
}

for (const [label, text] of Object.entries(BYPASSES))
  test(`the scanner catches ${label}`, () => {
    expect(scan(text).length).toBeGreaterThan(0)
  })

test("type-only imports and BUNDLED_ONLY names pass", () => {
  expect(scan('import type { ParseResult } from "../contract/parse"\n')).toEqual([])
  expect(scan('import { type TailKind } from "../contract/render"\n')).toEqual([])
  expect(scan('import { renderTailNote, type TailKind } from "../contract/render"\n')).toEqual([])
  expect(scan('export type { ParseResult } from "../contract/parse"\n')).toEqual([])
  expect(scan('import { parseContract } from "../contract/provider"\nconst t: import("../contract/parse").ParseResult = x\n')).toEqual([])
  expect(scan('import { renderTailNote as r, parseContract } from "../contract/render"\n')).toEqual(["line 1: parseContract from ../contract/render"])
})

test("every bundled-only read exists in the bundled copy and has a reason", () => {
  for (const [name, reason] of Object.entries(BUNDLED_ONLY)) {
    expect(typeof (render as Record<string, unknown>)[name]).toBe("function")
    expect(reason.length).toBeGreaterThan(10)
  }
})
