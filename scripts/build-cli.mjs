// The published bin: cli/ocg.ts bundled for plain Node, so `npm i -g @cleocode/goal`
// works on a machine without Bun. Committed (like dist/tui.js) so git installs ship it.
import { readFile, mkdir, writeFile, chmod } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
// Bun's source labels follow cwd, even with root set; keep the bytes path-independent.
process.chdir(root)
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
})
if (!result.success) throw new AggregateError(result.logs, "CLI build failed")
if (result.outputs.length !== 1) throw new Error("Expected one self-contained CLI module")
const body = (await result.outputs[0].text()).replace(/^#!.*\n/, "")
const contents = `#!/usr/bin/env node\n${body}`
if (/\bfrom\s*["']@cleocode\/core|\brequire\(["']@cleocode\/core/.test(body)) throw new Error("dist/cli.js imports @cleocode/core statically; it must stay a dynamic, optional peer")
if (/\bBun\./.test(body)) throw new Error("dist/cli.js references the Bun global; the bin must run on plain Node")
// T290: the status reader CLEO imports in-process (@cleocode/goal/status), built the same way.
const reader = await Bun.build({
  entrypoints: [join(root, "src/cli/status.ts")],
  root,
  target: "node",
  format: "esm",
  minify: { whitespace: true, syntax: true, identifiers: false },
  external: ["@cleocode/core", "@cleocode/core/*"],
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
})
if (!ticker.success) throw new AggregateError(ticker.logs, "tick export build failed")
if (ticker.outputs.length !== 1) throw new Error("Expected one self-contained tick module")
const tick = await ticker.outputs[0].text()
if (/\bfrom\s*["']@cleocode\/core|\brequire\(["']@cleocode\/core/.test(tick)) throw new Error("dist/tick.js imports @cleocode/core statically")
if (/\bBun\.|\b(from\s*|import\(\s*)["'](bun:|bun["']|@opencode\/|@opentui\/)/.test(tick)) throw new Error("dist/tick.js references Bun or OpenCode; it must run on plain Node")
const outputs = {
  "cli.js": contents,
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
