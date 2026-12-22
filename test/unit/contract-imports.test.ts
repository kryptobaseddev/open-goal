import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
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

const pkg = join(import.meta.dir, "../..")
const src = join(pkg, "src")
const SOURCE = /\.[cm]?tsx?$/

/**
 * T245: every TS/TSX file under dir, following symlinked directories and files.
 * A directory is entered once by its real path, so a symlink cycle ends.
 */
function walk(dir: string, seen = new Set<string>()): string[] {
  const real = realpathSync(dir)
  if (seen.has(real)) return []
  seen.add(real)
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name)
    const stat = statSync(full, { throwIfNoEntry: false })
    if (!stat || name === "node_modules") return []
    if (stat.isDirectory()) return walk(full, seen)
    return SOURCE.test(name) ? [full] : []
  })
}

/** T245: every TS/TSX entry the package ships or exports (server.ts, rpc.ts, tui.tsx, cli/, src/, …), not only src/. */
function packageSources(root = pkg): string[] {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { files?: string[]; exports?: Record<string, string | Record<string, string>> }
  const entries = [...(manifest.files ?? []), ...Object.values(manifest.exports ?? {}).flatMap((target) => (typeof target === "string" ? [target] : Object.values(target)))].filter((entry) => !entry.startsWith("!") && !/^(?:\.\/)?dist(?:\/|$)/.test(entry))
  const seen = new Set<string>()
  const out = new Set<string>()
  for (const entry of entries) {
    const full = join(root, entry)
    const stat = statSync(full, { throwIfNoEntry: false })
    if (stat?.isDirectory()) for (const file of walk(full, seen)) out.add(file)
    else if (stat && SOURCE.test(full)) out.add(full)
  }
  return [...out]
}

// A bare or absolute specifier naming the module (after separators are normalized).
const TARGET = /(?:^|\/)contract\/(?:parse|render|lock)(?:\.[cm]?[jt]sx?)?$/
const NODE_MODULE = /^(?:node:)?module$/
// T245: any reference to these but a direct require("literal") call is a failure.
const LOADERS = new Set(["require", "createRequire"])
const allowed = (name: string) => Object.hasOwn(BUNDLED_ONLY, name)
// T245: a ?query or #hash does not change the module a specifier names.
const bare = (specifier: string) => specifier.replace(/[?#].*$/s, "")

/** Whether a module specifier in fileName names src/contract/parse|render|lock. */
function isTarget(specifier: string, fileName: string, p: PlatformPath, root: string): boolean {
  const spec = bare(specifier).replace(/\\/g, "/")
  if (!/^\.\.?(?:\/|$)/.test(spec)) return TARGET.test(spec)
  const resolved = p.resolve(p.dirname(fileName), spec).replace(/\.[cm]?[jt]sx?$/, "")
  return ["parse", "render", "lock"].some((name) => resolved === p.join(root, "src", "contract", name))
}

/** The provider is the one file that may read the bundled copy directly. */
const exempt = (fileName: string, p: PlatformPath = path, root = pkg) => p.relative(root, fileName) === p.join("src", "contract", "provider.ts")

/**
 * Runtime bindings of contract/parse|render|lock in one source text that bypass
 * the provider. A probe defaults to a file one directory below src.
 */
function scan(text: string, fileName = join(src, "probe", "probe.ts"), p: PlatformPath = path, root = pkg): string[] {
  const found: string[] = []
  const TARGET = { test: (spec: string) => isTarget(spec, fileName, p, root) }
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, fileName.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const at = (node: ts.Node) => `line ${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`
  const literal = (node: ts.Node | undefined): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral => !!node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
  // T245: the one loader use that can be checked: require("literal") called by its bare name.
  const directRequire = (node: ts.Identifier) => node.text === "require" && ts.isCallExpression(node.parent) && node.parent.expression === node && literal(node.parent.arguments[0])
  const visit = (node: ts.Node) => {
    // T245: node:module (createRequire's home) may not be imported, re-exported or import-required at all.
    const moduleSpecifier = ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly
      ? node.moduleSpecifier
      : ts.isExportDeclaration(node) && !node.isTypeOnly
        ? node.moduleSpecifier
        : ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)
          ? node.moduleReference.expression
          : undefined
    if (moduleSpecifier && ts.isStringLiteral(moduleSpecifier) && NODE_MODULE.test(bare(moduleSpecifier.text)))
      found.push(`${at(node)}: import or re-export of ${moduleSpecifier.text} (createRequire cannot be checked)`)
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && TARGET.test(node.moduleSpecifier.text)) {      const from = node.moduleSpecifier.text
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
      if (literal(arg)) {
        if (TARGET.test(arg.text)) found.push(`${at(node)}: ${kind} of ${arg.text}`)
        else if (NODE_MODULE.test(bare(arg.text))) found.push(`${at(node)}: ${kind} of ${arg.text} (createRequire cannot be checked)`)
      } else found.push(`${at(node)}: ${kind} with a computed specifier (${arg ? arg.getText(sf) : "none"})`)
    } else if (ts.isIdentifier(node) && LOADERS.has(node.text) && !directRequire(node)) {
      // globalThis.require, module.require, import.meta.require, const r = require, createRequire in any form, …
      found.push(`${at(node)}: ${node.text} used where it cannot be checked`)
    } else if (literal(node) && LOADERS.has(node.text) && !(ts.isCallExpression(node.parent) && node.parent.expression.kind === ts.SyntaxKind.ImportKeyword)) {
      // mod["createRequire"], { "require": r } = globalThis, …
      found.push(`${at(node)}: "${node.text}" used where it cannot be checked`)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

test("no runtime import of contract/parse|render|lock outside provider.ts bypasses the provider (T242, T245)", () => {
  const sources = packageSources()
  for (const entry of ["server.ts", "rpc.ts", "tui.tsx", join("cli", "ocg.ts"), join("src", "contract", "parse.ts")]) expect(sources).toContain(join(pkg, entry))
  const found = sources
    .filter((file) => !exempt(file))
    .flatMap((file) => scan(readFileSync(file, "utf8"), file).map((hit) => `${path.relative(pkg, file)} ${hit}`))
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
  // T245 round 2: the conservative loader rule (no node:module import in these probes).
  "a globalThis.require": 'const m = globalThis.require("../contract/parse")\n',
  "a module.require": 'const m = module.require("../contract/parse")\n',
  "an import.meta.require": 'const m = import.meta.require("../contract/render")\n',
  "a require alias": 'const r = require\nr("../contract/parse")\n',
  "a createRequire alias": 'const cr = createRequire\ncr(import.meta.url)("../contract/parse")\n',
  "a destructured createRequire": 'const { createRequire: cr } = process.getBuiltinModule("module")\ncr(import.meta.url)("../contract/lock")\n',
  "a bracket createRequire": 'const m = mod["createRequire"](import.meta.url)("../contract/parse")\n',
  "a bracket require": 'const m = globalThis["require"]("../contract/parse")\n',
  "a parenthesized createRequire": '(createRequire)(import.meta.url)("../contract/render")\n',
  "a parenthesized require": 'const m = (require)("../contract/parse")\n',
  "a require with a computed specifier": 'const m = require(which)\n',
  "a dynamic import of node:module": 'const { createRequire } = await import("node:module")\n',
  "a require of module": 'const m = require("module")\n',
  "a star re-export of node:module": 'export * from "node:module"\n',
  "a named re-export of module": 'export { createRequire as cr } from "module"\n',
  "an import = require of node:module": 'import m = require("node:module")\n',
  "a specifier with a ?query": 'import { parseContract } from "../contract/parse?fresh=1"\n',
  "a specifier with an extension and #hash": 'const m = await import("../contract/render.ts#x")\n',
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
  const root = "C:\\repo"
  expect(scan('import { parseContract } from "../contract/parse"\n', "C:\\repo\\src\\engine\\x.ts", win32, root)).toHaveLength(1)
  expect(scan('export { lockOf as l } from "./parse"\n', "C:\\repo\\src\\contract\\index.ts", win32, root)).toHaveLength(1)
  expect(scan('import { parseContract } from "./provider"\nimport type { Contract } from "./types"\n', "C:\\repo\\src\\contract\\index.ts", win32, root)).toEqual([])
  expect(exempt("C:\\repo\\src\\contract\\provider.ts", win32, root)).toBe(true)
  expect(exempt("C:\\repo\\contract\\provider.ts", win32, root)).toBe(false)
  expect(exempt("C:\\repo\\src\\contract\\index.ts", win32, root)).toBe(false)
  expect(exempt(join(src, "contract", "provider.ts"))).toBe(true)
  expect(exempt(join(src, "contract", "render.ts"))).toBe(false)
  // Imports of the provider and of unrelated modules pass; a direct require("literal") of one too.
  expect(scan('const y = require("yaml")\nimport { lockOf } from "../contract/provider?x=1"\n')).toEqual([])
  expect(scan('import { adrIssues } from "./adr-guard"\n', join(src, "contract", "parse.ts"))).toEqual([])
})

test("the source walk follows symlinked directories and ends on a cycle (T245)", () => {
  const dir = mkdtempSync(join(tmpdir(), "t245-walk-"))
  try {
    mkdirSync(join(dir, "outside"))
    writeFileSync(join(dir, "outside", "barrel.ts"), 'export * from "../src/contract/parse"\n')
    mkdirSync(join(dir, "tree"))
    symlinkSync(join(dir, "outside"), join(dir, "tree", "linked"), "dir")
    symlinkSync(join(dir, "tree"), join(dir, "tree", "loop"), "dir")
    expect(walk(join(dir, "tree")).map((file) => path.relative(dir, file))).toEqual([join("tree", "linked", "barrel.ts")])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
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
