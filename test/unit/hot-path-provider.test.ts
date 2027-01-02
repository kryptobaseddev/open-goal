import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// T272 (owner decision D002): with @cleocode/core installed (the pinned
// devDependency), the Stop-hook tick and `status` never import it and use the
// bundled contract copy; every other subcommand, start included, still prefers core.
const bin = join(import.meta.dir, "../../dist/cli.js")
const trace = join(import.meta.dir, "../fixtures/trace-core-import.mjs")
const ocg = (cwd: string, args: string[], input = "") => {
  const env = { PATH: process.env.PATH, HOME: cwd, CLEO_HOOK_PROVIDER: "claude-code", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@test.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@test.invalid" }
  const out = spawnSync("node", ["--import", trace, bin, ...args], { cwd, input, encoding: "utf8", env })
  return { status: out.status, stdout: out.stdout, imported: out.stderr.includes("[trace] resolve @cleocode/core/goal") }
}
const run = (args: string[], input = "") => {
  const cwd = mkdtempSync(join(tmpdir(), "ocg-hot-path-"))
  try {
    return ocg(cwd, args, input)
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

// T276: a live goal started under core is ticked through claim verification
// by the bundled copy, and core is never loaded while the locks agree.
test.skipIf(!Bun.which("node"))("start is served by core; a live goal's claim is verified by the tick without loading core (T276)", () => {
  const cwd = mkdtempSync(join(tmpdir(), "ocg-hot-path-"))
  try {
    const goalDir = join(cwd, ".opencode", "goals", "hot")
    mkdirSync(goalDir, { recursive: true })
    writeFileSync(join(goalDir, "goal.yaml"), "schema: goal/v1\nid: hot\ntitle: hot path\nintent: {verbatim: x}\noutcome: proof.txt exists\nnon_goals: [none]\ncriteria:\n  - id: C1\n    statement: proof.txt exists\n    check: {kind: file, path: proof.txt}\nverification: {mode: host}\n")
    for (const args of [["init", "-q", "-b", "main"], ["add", "."], ["commit", "-q", "-m", "seed"]]) spawnSync("git", args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@test.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@test.invalid" } })
    const start = ocg(cwd, ["start", "hot", "--session", "s1", "--json"])
    expect(start).toMatchObject({ status: 0, imported: true })
    const ledger = () => readFileSync(join(goalDir, "ledger.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line))
    expect(ledger().find((e) => e.type === "start")?.contractProvider).toMatch(/^cleocode-core@/)
    const stop = JSON.stringify({ session_id: "s1", hook_event_name: "Stop", cwd })
    expect(ocg(cwd, ["tick"], stop)).toMatchObject({ status: 0, imported: false })
    writeFileSync(join(cwd, "proof.txt"), "ok\n")
    expect(ocg(cwd, ["claim", "--summary", "wrote proof.txt", "--session", "s1"]).status).toBe(0)
    const verified = ocg(cwd, ["tick"], stop)
    expect(verified).toMatchObject({ status: 0, stdout: "", imported: false })
    expect(JSON.parse(readFileSync(join(goalDir, "run.json"), "utf8")).status).toBe("complete")
    expect(ledger().some((e) => e.type === "contract-lock-skew")).toBe(false)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

// T467: the worker's every-turn commands never load core either, and a goal whose lock core wrote is still accepted (T276/T279).
test.skipIf(!Bun.which("node"))("progress, claim, block and unblock use the bundled contract on a goal core started (T467)", () => {
  const cwd = mkdtempSync(join(tmpdir(), "ocg-hot-path-"))
  try {
    const goalDir = join(cwd, ".cleo", "goals", "hot")
    mkdirSync(goalDir, { recursive: true })
    writeFileSync(join(goalDir, "goal.yaml"), "schema: goal/v1\nid: hot\ntitle: hot path\nintent: {verbatim: x}\noutcome: proof.txt exists\nnon_goals: [none]\ncriteria:\n  - id: C1\n    statement: proof.txt exists\n    check: {kind: file, path: proof.txt}\nplan:\n  - {id: S1, title: write it, proves: [C1]}\nverification: {mode: host}\n")
    for (const args of [["init", "-q", "-b", "main"], ["add", "."], ["commit", "-q", "-m", "seed"]]) spawnSync("git", args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@test.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@test.invalid" } })
    expect(ocg(cwd, ["start", "hot", "--session", "s1", "--json"])).toMatchObject({ status: 0, imported: true })
    const lines = () => readFileSync(join(goalDir, "ledger.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line))
    expect(lines().find((e) => e.type === "start")?.contractProvider).toMatch(/^cleocode-core@/)
    for (const args of [["progress", "--summary", "started", "--step", "S1", "--session", "s1"], ["block", "--key", "k", "--reason", "r", "--session", "s1"], ["unblock", "--session", "s1"]]) expect(ocg(cwd, args), args[0]).toMatchObject({ status: 0, imported: false })
    writeFileSync(join(cwd, "proof.txt"), "ok\n")
    expect(ocg(cwd, ["claim", "--summary", "wrote proof.txt", "--session", "s1"])).toMatchObject({ status: 0, imported: false })
    const stop = JSON.stringify({ session_id: "s1", hook_event_name: "Stop", cwd })
    expect(ocg(cwd, ["tick"], stop)).toMatchObject({ status: 0, imported: false })
    expect(JSON.parse(readFileSync(join(goalDir, "run.json"), "utf8")).status).toBe("complete")
    expect(lines().some((e) => e.type === "contract-lock-skew")).toBe(false)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
