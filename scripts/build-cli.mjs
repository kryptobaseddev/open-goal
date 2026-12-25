// The published bin: cli/ocg.ts bundled for plain Node, so `npm i -g @cleocode/goal`
// works on a machine without Bun. Committed (like dist/tui.js) so git installs ship it.
import { readFile, mkdir, writeFile, chmod } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
// Bun's source labels follow cwd, even with root set; keep the bytes path-independent.
process.chdir(root)
// T307: the yaml package prints its lexer tokens and parse stream to stdout when
// LOG_TOKENS or LOG_STREAM is set in the environment; stdout here is JSON only
// (the bin) or the host's own (the in-process exports). Each debug read is cut
// at build time, exactly once per file, or the build fails.
const YAML_DEBUG = /node_modules[\\/]yaml[\\/]dist[\\/](parse[\\/]parser|compose[\\/]composer)\.js$/
const yamlQuiet = {
  name: "yaml-no-debug-env",
  setup(build) {
    build.onLoad({ filter: YAML_DEBUG }, async (args) => {
      const source = await readFile(args.path, "utf8")
      const reads = source.match(/node_process\.env\.LOG_(TOKENS|STREAM)/g) ?? []
      if (reads.length !== 1) throw new Error(`${args.path}: expected one LOG_TOKENS/LOG_STREAM read, found ${reads.length}; review the yaml upgrade`)
      return { contents: source.replace(reads[0], "false"), loader: "js" }
    })
  },
}
const result = await Bun.build({
  entrypoints: [join(root, "cli/ocg.ts")],
  root,
  target: "node",
  format: "esm",
  // T267: whitespace and syntax minified for a smaller bin (size only; cold start
  // is Node's own startup). Identifiers are kept: Bun 1.4 ignores keepNames, and
  // an uncaught error must still name its class (StoreRootError, not "H").
  minify: { whitespace: true, syntax: true, identifiers: false },
  // T239: the optional @cleocode/core peer is loaded at runtime, never inlined.
  external: ["@cleocode/core", "@cleocode/core/*"],
  plugins: [yamlQuiet],
})
if (!result.success) throw new AggregateError(result.logs, "CLI build failed")
if (result.outputs.length !== 1) throw new Error("Expected one self-contained CLI module")
// T385: the CLI itself is dist/cli-main.js; the bin, dist/cli.js, is a small launcher that turns on the per-user V8
// compile cache (src/cli/compile-cache.ts) and then imports it, so the cache covers the whole CLI bundle.
const contents = (await result.outputs[0].text()).replace(/^#!.*\n/, "")
const launcher = await Bun.build({
  entrypoints: [join(root, "cli/bin.ts")],
  root,
  target: "node",
  format: "esm",
  minify: { whitespace: true, syntax: true, identifiers: false },
  // Kept as written and resolved at runtime next to the launcher: dist/cli-main.js (Bun's external skips relative paths).
  plugins: [{ name: "cli-main-external", setup: (build) => build.onResolve({ filter: /^\.\/cli-main\.js$/ }, (args) => ({ path: args.path, external: true })) }],
})
if (!launcher.success) throw new AggregateError(launcher.logs, "bin launcher build failed")
if (launcher.outputs.length !== 1) throw new Error("Expected one self-contained bin launcher")
const bin = `#!/usr/bin/env node\n${(await launcher.outputs[0].text()).replace(/^#!.*\n/, "")}`
if (!bin.includes('"./cli-main.js"')) throw new Error("dist/cli.js must load ./cli-main.js")
if (bin.length > 4096) throw new Error(`dist/cli.js is ${bin.length} bytes; the launcher must stay small (it is compiled before the cache is on)`)
if (/\bBun\./.test(bin)) throw new Error("dist/cli.js references the Bun global; the bin must run on plain Node")
if (/\bfrom\s*["']@cleocode\/core|\brequire\(["']@cleocode\/core/.test(contents)) throw new Error("dist/cli-main.js imports @cleocode/core statically; it must stay a dynamic, optional peer")
if (/\bBun\./.test(contents)) throw new Error("dist/cli-main.js references the Bun global; the bin must run on plain Node")
// T290: the status reader CLEO imports in-process (@cleocode/goal/status), built the same way.
const reader = await Bun.build({
  entrypoints: [join(root, "src/cli/status.ts")],
  root,
  target: "node",
  format: "esm",
  minify: { whitespace: true, syntax: true, identifiers: false },
  external: ["@cleocode/core", "@cleocode/core/*"],
  plugins: [yamlQuiet],
})
if (!reader.success) throw new AggregateError(reader.logs, "status reader build failed")
if (reader.outputs.length !== 1) throw new Error("Expected one self-contained status module")
const status = await reader.outputs[0].text()
if (/\bfrom\s*["']@cleocode\/core|\brequire\(["']@cleocode\/core/.test(status)) throw new Error("dist/status.js imports @cleocode/core statically")
if (/\bBun\.|\b(from\s*|import\(\s*)["'](bun:|bun["']|@opencode\/|@opentui\/)/.test(status)) throw new Error("dist/status.js references Bun or OpenCode; it must run on plain Node")
// T307: the Stop tick CLEO's dispatcher calls in-process (@cleocode/goal/tick), built the same way.
const ticker = await Bun.build({
  entrypoints: [join(root, "src/cli/tick.ts")],
  root,
  target: "node",
  format: "esm",
  minify: { whitespace: true, syntax: true, identifiers: false },
  external: ["@cleocode/core", "@cleocode/core/*"],
  plugins: [yamlQuiet],
})
if (!ticker.success) throw new AggregateError(ticker.logs, "tick export build failed")
if (ticker.outputs.length !== 1) throw new Error("Expected one self-contained tick module")
const tick = await ticker.outputs[0].text()
if (/\bfrom\s*["']@cleocode\/core|\brequire\(["']@cleocode\/core/.test(tick)) throw new Error("dist/tick.js imports @cleocode/core statically")
if (/\bBun\.|\b(from\s*|import\(\s*)["'](bun:|bun["']|@opencode\/|@opentui\/)/.test(tick)) throw new Error("dist/tick.js references Bun or OpenCode; it must run on plain Node")
for (const [name, text] of [["cli-main.js", contents], ["status.js", status], ["tick.js", tick]])
  if (/LOG_TOKENS|LOG_STREAM/.test(text)) throw new Error(`dist/${name} still reads the yaml debug variables`)
const outputs = {
  "cli.js": bin,
  "cli-main.js": contents,
  "status.js": status,
  "tick.js": tick,
  // Hand-kept; its one import is ./status.js (dist/status.d.ts). test/unit/tick-export.test.ts pins it to the source.
  "tick.d.ts": await readFile(join(root, "src/cli/tick-api.d.ts"), "utf8"),
  // Hand-kept and self-contained (no imports), so NodeNext consumers resolve it: test/unit/status-api-types.test.ts pins it to the source.
  "status.d.ts": await readFile(join(root, "src/cli/status-api.d.ts"), "utf8"),
}
if (process.argv.includes("--check")) {
  for (const [name, text] of Object.entries(outputs))
    if (await readFile(join(root, "dist", name), "utf8").catch(() => "") !== text) throw new Error(`Stale generated CLI: dist/${name}; run bun run build:cli`)
} else {
  await mkdir(join(root, "dist"), { recursive: true })
  for (const [name, text] of Object.entries(outputs)) await writeFile(join(root, "dist", name), text)
  await chmod(join(root, "dist", "cli.js"), 0o755)
}
