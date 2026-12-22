import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import path, { join, win32 } from "node:path"

type PlatformPath = typeof path
import ts from "typescript"
import { BUNDLED_ONLY } from "../../src/contract/provider"
import * as render from "../../src/contract/render"

// T242: every runtime read of a contract value (parse, render, lock, issue
// format) goes through src/contract/provider.ts, so @cleocode/core/goal serves
// it when installed. A runtime import of contract/parse, contract/render or
// contract/lock anywhere in src but provider.ts itself (T245: a barrel inside
// src/contract included) fails here unless every name it binds is on
// provider.ts's BUNDLED_ONLY list (reads core/goal does not export). Relative
// specifiers are resolved against the importing file with the platform's path
// module, so neither "./parse" nor a Windows separator hides one.
// Type-only imports are fine. The files are parsed by the TypeScript parser,
// not matched by a regex, so comments, quotes, line breaks and neighbouring
// declarations cannot hide an import.

const src = join(import.meta.dir, "../../src")
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : /\.[cm]?tsx?$/.test(e.name) ? [join(dir, e.name)] : []))

// A bare or absolute specifier naming the module (after separators are normalized).
const TARGET = /(?:^|\/)contract\/(?:parse|render|lock)(?:\.[cm]?[jt]sx?)?$/
const allowed = (name: string) => Object.hasOwn(BUNDLED_ONLY, name)

/** Whether a module specifier in fileName names src/contract/parse|render|lock. */
function isTarget(specifier: string, fileName: string, p: PlatformPath, root: string): boolean {
  const spec = specifier.replace(/\\/g, "/")
  if (!/^\.\.?(?:\/|$)/.test(spec)) return TARGET.test(spec)
  const resolved = p.resolve(p.dirname(fileName), spec).replace(/\.[cm]?[jt]sx?$/, "")
  return ["parse", "render", "lock"].some((name) => resolved === p.join(root, "contract", name))
}

/** The provider is the one file that may read the bundled copy directly. */
const exempt = (fileName: string, p: PlatformPath = path, root = src) => p.relative(root, fileName) === p.join("contract", "provider.ts")

/**
 * Runtime bindings of contract/parse|render|lock in one source text that bypass
 * the provider. A probe defaults to a file one directory below src.
 */
function scan(text: string, fileName = join(src, "probe", "probe.ts"), p: PlatformPath = path, root = src): string[] {
  const found: string[] = []
  const TARGET = { test: (spec: string) => isTarget(spec, fileName, p, root) }
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, fileName.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const at = (node: ts.Node) => `line ${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`
  // T245: createRequire(...) makes a require the plain `require` check never sees.
  // Its local names (an aliased import included) and every const bound to its
  // result are tracked; a result used any other way cannot be checked.
  const creators = new Set(["createRequire"])
  const requires = new Set(["require"])
  const isCreator = (expr: ts.Expression) => (ts.isIdentifier(expr) && creators.has(expr.text)) || (ts.isPropertyAccessExpression(expr) && expr.name.text === "createRequire")
  const collect = (node: ts.Node) => {
    if (ts.isImportSpecifier(node) && (node.propertyName ?? node.name).text === "createRequire") creators.add(node.name.text)
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isCallExpression(node.initializer) && isCreator(node.initializer.expression)) requires.add(node.name.text)
    ts.forEachChild(node, collect)
  }
  collect(sf)
  const isRequire = (expr: ts.Expression) => (ts.isIdentifier(expr) && requires.has(expr.text)) || (ts.isCallExpression(expr) && isCreator(expr.expression))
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
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || isRequire(node.expression))) {
      const kind = node.expression.kind === ts.SyntaxKind.ImportKeyword ? "dynamic import" : "require"
      const arg = node.arguments[0]
      // A literal specifier is checked; any computed one cannot be proven not to bypass the provider.
      if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) {
        if (TARGET.test(arg.text)) found.push(`${at(node)}: ${kind} of ${arg.text}`)
      } else found.push(`${at(node)}: ${kind} with a computed specifier (${arg ? arg.getText(sf) : "none"})`)
    } else if (ts.isCallExpression(node) && isCreator(node.expression)) {
      const parent = node.parent
      const bound = ts.isVariableDeclaration(parent) && parent.initializer === node && ts.isIdentifier(parent.name)
      const called = ts.isCallExpression(parent) && parent.expression === node
      if (!bound && !called) found.push(`${at(node)}: createRequire result used where it cannot be checked`)
    } else if (ts.isIdentifier(node) && requires.has(node.text) && node.text !== "require") {
      const parent = node.parent
      const declared = ts.isVariableDeclaration(parent) && parent.name === node
      const called = ts.isCallExpression(parent) && parent.expression === node
      if (!declared && !called) found.push(`${at(node)}: createRequire result ${node.text} used where it cannot be checked`)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

test("no runtime import of contract/parse|render|lock outside provider.ts bypasses the provider (T242, T245)", () => {
  const found = files(src)
    .filter((file) => !exempt(file))
    .flatMap((file) => scan(readFileSync(file, "utf8"), file).map((hit) => `${path.relative(src, file)} ${hit}`))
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
  // T245
  "a createRequire bound to a const": 'import { createRequire } from "node:module"\nconst req = createRequire(import.meta.url)\nconst m = req("../contract/parse")\n',
  "a createRequire called at once": 'import { createRequire } from "node:module"\nconst m = createRequire(import.meta.url)("../contract/render")\n',
  "an aliased createRequire": 'import { createRequire as cr } from "node:module"\nconst r = cr(import.meta.url)\nr("../contract/lock")\n',
  "a module.createRequire passed on": 'import * as mod from "node:module"\nload(mod.createRequire(import.meta.url))\n',
  "a createRequire result passed on": 'import { createRequire } from "node:module"\nconst r = createRequire(import.meta.url)\nload(r)\n',
  "a Windows-separator specifier": 'import { parseContract } from "..\\\\contract\\\\parse"\n',
}

for (const [label, text] of Object.entries(BYPASSES))
  test(`the scanner catches ${label}`, () => {
    expect(scan(text).length).toBeGreaterThan(0)
  })

// T245: a barrel inside src/contract under a non-provider name.
const barrel = join(src, "contract", "index.ts")
const BARRELS: Record<string, string> = {
  "a named re-export": 'export { parseContract as parse, lockOf } from "./parse"\n',
  "a star re-export": 'export * from "./render"\n',
  "an import then export": 'import { renderSystemBlock } from "./render"\nexport const render = renderSystemBlock\n',
  "a require of a sibling": 'export const p = require("./parse.ts")\n',
}
for (const [label, text] of Object.entries(BARRELS))
  test(`a src/contract barrel probe fails: ${label} (T245)`, () => {
    expect(scan(text, barrel).length).toBeGreaterThan(0)
  })

test("specifier and exemption matching do not depend on the separator (T245)", () => {
  const root = "C:\\repo\\src"
  expect(scan('import { parseContract } from "../contract/parse"\n', "C:\\repo\\src\\engine\\x.ts", win32, root)).toHaveLength(1)
  expect(scan('export { lockOf as l } from "./parse"\n', "C:\\repo\\src\\contract\\index.ts", win32, root)).toHaveLength(1)
  expect(scan('import { parseContract } from "./provider"\nimport type { Contract } from "./types"\n', "C:\\repo\\src\\contract\\index.ts", win32, root)).toEqual([])
  expect(exempt("C:\\repo\\src\\contract\\provider.ts", win32, root)).toBe(true)
  expect(exempt("C:\\repo\\src\\contract\\index.ts", win32, root)).toBe(false)
  expect(exempt(join(src, "contract", "provider.ts"))).toBe(true)
  expect(exempt(join(src, "contract", "render.ts"))).toBe(false)
  // Imports of the provider and of unrelated modules pass.
  expect(scan('import { createRequire } from "node:module"\nconst r = createRequire(import.meta.url)\nr("yaml")\n')).toEqual([])
  expect(scan('import { adrIssues } from "./adr-guard"\n', join(src, "contract", "parse.ts"))).toEqual([])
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
