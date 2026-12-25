import { expect, test } from "bun:test"
import { join } from "node:path"

// T374: scripts/bench-cleo-stop.ts --quick runs end to end (a small fixture, few runs) and prints the result shape CI reads.
// Only the shape is checked: timings depend on the machine, and the baseline, probe and cleo paths may be n/a (null).
test("bench-cleo-stop --quick --json prints every case and path", () => {
  const r = Bun.spawnSync(["bun", join(import.meta.dir, "..", "..", "scripts", "bench-cleo-stop.ts"), "--quick", "--json"], { stdout: "pipe", stderr: "pipe" })
  expect(r.exitCode, r.stderr.toString()).toBe(0)
  const out = JSON.parse(r.stdout.toString())
  expect(out).toMatchObject({ quick: true, goals: 4, worktrees: 4, runs: 3, baseline: { version: "0.13.1" } })
  expect(Object.keys(out.cases)).toEqual(["no-goal", "other-session", "active-turn", "active-probed", "budget-held", "would-pause"])
  for (const row of Object.values(out.cases) as Array<Record<string, Record<string, unknown>>>) {
    for (const key of ["medianMs", "speedup", "output"]) expect(Object.keys(row[key]!)).toEqual(["bin", "fresh", "warm", "probe", "cleo", "baseline"])
    for (const path of ["bin", "fresh", "warm"]) expect(typeof row.medianMs![path]).toBe("number")
    for (const value of Object.values(row.medianMs!)) expect(value === null || (typeof value === "number" && value >= 0)).toBe(true)
    for (const value of Object.values(row.speedup!)) expect(value === null || typeof value === "number").toBe(true)
  }
}, 600000)
