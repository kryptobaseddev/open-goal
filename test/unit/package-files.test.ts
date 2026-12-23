import { expect, test } from "bun:test"
import { join } from "node:path"

// T269: the dogfood record is a dev-only helper of scripts/, not runtime code,
// so the published package must not carry it.
test("npm pack ships the runtime, not scripts/ or the dogfood record", () => {
  const r = Bun.spawnSync(["npm", "pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: join(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe" })
  expect(r.exitCode).toBe(0)
  const [packed] = JSON.parse(r.stdout.toString()) as Array<{ files: Array<{ path: string }> }>
  const paths = packed!.files.map((f) => f.path)
  expect(paths).toContain("dist/cli.js")
  // T290: the in-process status reader CLEO imports as @cleocode/goal/status.
  expect(paths).toContain("dist/status.js")
  expect(paths).toContain("dist/status.d.ts")
  // T307: the in-process Stop tick CLEO's dispatcher imports as @cleocode/goal/tick.
  expect(paths).toContain("dist/tick.js")
  expect(paths).toContain("dist/tick.d.ts")
  expect(paths).toContain("src/engine/tick.ts")
  expect(paths.filter((p) => p.includes("dogfood-record") || p.startsWith("scripts/"))).toEqual([])
})
