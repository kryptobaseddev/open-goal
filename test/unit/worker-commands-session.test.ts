import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { withRunSession } from "../../src/engine/worker-commands"

// T458: a harness with no session variable of its own gets worker commands that name the run's session, so the command the tick
// gives works as written in a shell that names no session; every other harness gets the text byte for byte as before.
const bin = join(import.meta.dir, "../../dist/cli.js")
const GOAL = "schema: goal/v1\nid: g\ntitle: g\nintent: {verbatim: x}\noutcome: proof.txt exists\nnon_goals: [none]\ncriteria:\n  - id: C1\n    statement: proof.txt exists\n    check: {kind: file, path: proof.txt}\nverification: {mode: host}\n"
const git = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@test.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@test.invalid" }

test("only a harness without a session variable of its own gets --session, and an unsafe id is quoted", () => {
  const text = 'Record: ocg progress --summary "<changes>" --next "<step>". Then ocg claim --summary "<what changed>". cleo-goal unblock. ocg status --json --summary'
  for (const name of ["claude", "codex", "kimi", "pi", "t3code", "antigravity", "opencode"]) expect(withRunSession(text, { harness: { name } as never, sessionID: "ses_x" })).toBe(text)
  const hermes = withRunSession(text, { harness: { name: "hermes" } as never, sessionID: "ses_x" })
  expect(hermes).toBe('Record: ocg progress --session ses_x --summary "<changes>" --next "<step>". Then ocg claim --session ses_x --summary "<what changed>". cleo-goal unblock --session ses_x. ocg status --json --summary')
  expect(withRunSession(hermes, { harness: { name: "hermes" } as never, sessionID: "ses_x" })).toBe(hermes)
  expect(withRunSession("ocg claim", { sessionID: "a b'c" })).toBe("ocg claim --session 'a b'\\''c'")
  expect(withRunSession("ocg claim", { sessionID: "" })).toBe("ocg claim")
})

test.skipIf(!Bun.which("node"))("for hermes and unknown the commands in the tick's text run as given in a shell with no session (T458)", () => {
  for (const harness of ["unknown", "hermes"]) {
    const cwd = mkdtempSync(join(tmpdir(), "ocg-worker-cmds-"))
    try {
      const dir = join(cwd, ".cleo", "goals", "g")
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "goal.yaml"), GOAL)
      for (const args of [["init", "-q", "-b", "main"], ["add", "."], ["commit", "-q", "-m", "seed"]]) spawnSync("git", args, { cwd, env: { ...process.env, ...git } })
      // A shell that names no session: no harness variable, no CLEO_HOOK_PROVIDER.
      const env = { PATH: process.env.PATH, HOME: cwd, ...git }
      expect(spawnSync("node", [bin, "start", "g", "--session", "ses_w"], { cwd, env, encoding: "utf8" }).status).toBe(0)
      if (harness === "hermes") {
        const run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"))
        run.harness = { ...run.harness, name: "hermes" }
        if (run.bound) run.bound.harness = "hermes"
        writeFileSync(join(dir, "run.json"), JSON.stringify(run))
      }
      const stop = spawnSync("node", [bin, "tick"], { cwd, env, encoding: "utf8", input: JSON.stringify({ hook_event_name: "Stop", session_id: "ses_w", cwd }) })
      const reason: string = JSON.parse(stop.stdout).reason
      const named = (text: string) => [...text.matchAll(/`((?:ocg|cleo-goal) (?:progress|claim|block|unblock)\b[^`]*)`|: ((?:ocg|cleo-goal) (?:claim|unblock)\b.*)$/gm)].map((m) => (m[1] ?? m[2])!.trim())
      const sh = (command: string) => spawnSync("sh", ["-c", command.replace(/<[^>]+>/g, "x")], { cwd, env: { ...env, PATH: `${join(cwd, "bin")}:${process.env.PATH}` }, encoding: "utf8" })
      mkdirSync(join(cwd, "bin"))
      for (const name of ["ocg", "cleo-goal"]) writeFileSync(join(cwd, "bin", name), `#!/bin/sh\nexec node ${bin} "$@"\n`, { mode: 0o755 })
      const run = (command: string) => {
        expect(command, harness).toContain("--session ")
        const out = sh(command)
        expect(out.status, `${harness}: ${command}: ${out.stderr}`).toBe(0)
      }
      // The tick's continuation names progress; the hand-over of a take-over names claim (to the session that took it over). A take-over
      // needs a named harness, so the second session is a Hermes one in both cases.
      const progress = named(reason).find((c) => c.startsWith("ocg progress"))
      expect(progress, reason).toBeDefined()
      run(progress!)
      const taken = spawnSync("node", [bin, "takeover", "g", "--session", "ses_w2", "--from", "ses_w", "--harness", "hermes"], { cwd, env, encoding: "utf8" })
      expect(taken.status, taken.stderr).toBe(0)
      const next: string = JSON.parse(taken.stdout).next
      const claim = named(next).find((c) => c.includes(" claim"))
      expect(claim, next).toContain("--session ses_w2")
      writeFileSync(join(cwd, "proof.txt"), "ok\n")
      run(claim!)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  }
}, 60_000)
