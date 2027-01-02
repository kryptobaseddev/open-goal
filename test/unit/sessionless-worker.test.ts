import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// T458: claim, progress, block and unblock with no --session and no harness session variable never write the only live run when it
// records another session, as the MCP server refuses it (resolveWorkerRun, T405). With --session naming that session they do.
const bin = join(import.meta.dir, "../../dist/cli.js")
const GOAL = "schema: goal/v1\nid: g\ntitle: g\nintent: {verbatim: x}\noutcome: proof.txt exists\nnon_goals: [none]\ncriteria:\n  - id: C1\n    statement: proof.txt exists\n    check: {kind: file, path: proof.txt}\nverification: {mode: host}\n"

test.skipIf(!Bun.which("node"))("a worker command naming no session refuses a run that records one, and writes nothing (T458)", () => {
  const cwd = mkdtempSync(join(tmpdir(), "ocg-sessionless-"))
  try {
    mkdirSync(join(cwd, ".cleo", "goals", "g"), { recursive: true })
    writeFileSync(join(cwd, ".cleo", "goals", "g", "goal.yaml"), GOAL)
    const git = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@test.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@test.invalid" }
    for (const args of [["init", "-q", "-b", "main"], ["add", "."], ["commit", "-q", "-m", "seed"]]) spawnSync("git", args, { cwd, env: { ...process.env, ...git } })
    for (const provider of ["", "claude-code", "codex"]) {
      const env = { PATH: process.env.PATH, HOME: cwd, CLEO_HOOK_PROVIDER: provider, ...git }
      const ocg = (args: string[]) => spawnSync("node", [bin, ...args], { cwd, encoding: "utf8", env })
      if (provider === "") expect(ocg(["start", "g", "--session", "ses_owner"]).status).toBe(0)
      const run = () => readFileSync(join(cwd, ".cleo", "goals", "g", "run.json"), "utf8")
      const before = run()
      for (const args of [["progress", "--summary", "n"], ["block", "--key", "k", "--reason", "r"], ["unblock"], ["claim", "--summary", "c"]]) {
        const out = ocg(args)
        expect(out.status, `${provider} ${args[0]}`).toBe(1)
        expect(out.stderr).toContain("belongs to session ses_owner")
      }
      expect(run()).toBe(before)
      if (provider === "codex") expect(ocg(["progress", "--summary", "n", "--session", "ses_owner"]).status).toBe(0)
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
