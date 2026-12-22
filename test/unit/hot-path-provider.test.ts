import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// T272 (owner decision D002): with @cleocode/core installed (the pinned
// devDependency), the Stop-hook tick and `status` never import it and use the
// bundled contract copy; every other subcommand, start included, still prefers core.
const bin = join(import.meta.dir, "../../dist/cli.js")
const trace = join(import.meta.dir, "../fixtures/trace-core-import.mjs")
const run = (args: string[], input = "") => {
  const cwd = mkdtempSync(join(tmpdir(), "ocg-hot-path-"))
  try {
    const out = spawnSync("node", ["--import", trace, bin, ...args], { cwd, input, encoding: "utf8", env: { PATH: process.env.PATH, HOME: cwd } })
    return { status: out.status, stdout: out.stdout, imported: out.stderr.includes("[trace] resolve @cleocode/core/goal") }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

test.skipIf(!Bun.which("node"))("tick and status use the bundled contract; start loads core when installed (T272)", () => {
  expect(() => import.meta.resolve("@cleocode/core/goal")).not.toThrow()
  const tick = run(["tick"], JSON.stringify({ session_id: "s1", hook_event_name: "Stop" }))
  expect(tick).toMatchObject({ status: 0, imported: false })
  expect(run(["status", "--json"])).toMatchObject({ status: 0, imported: false })
  expect(run(["status", "--json", "nope"]).imported).toBe(false)
  // start with no slug refuses, but only after the provider load: core is imported.
  expect(run(["start", "--json"]).imported).toBe(true)
})
