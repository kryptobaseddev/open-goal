import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { worktreeReadDeadline } from "../../src/cli/tick"
import { runTick } from "../../src/cli/tick"
import { parseContract } from "../../src/contract/parse"
import { initialRun } from "../../src/engine/state"
import { TICK_WRITE_MARGIN_MS } from "../../src/engine/tick"
import { Store } from "../../src/engine/store"

// T352: a would-pause Stop (3/4 of the remaining deadline for worktree reads) must leave the write margin inside the
// Stop deadline, never starting worktree reads later than deadline - TICK_WRITE_MARGIN_MS, and never earlier than a
// quarter of the remaining time. With ~170 worktrees and slowed git a tick must not overrun a 3 s deadline.

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "ocgoal-tick-read-deadline-")))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))
const { OCGOAL_CLEO_BIN: _a, CLEO_GOAL_TICK_DEADLINE_MS: _b, CLEO_GOAL_TICK_TIMEOUT_MS: _c, GIT_DIR: _d, GIT_WORK_TREE: _e, ...host } = process.env
const env = { ...host, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", CLEO_HOOK_PROVIDER: "claude-code" }
const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" })
  if (r.exitCode) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`)
}

describe("T352: worktree read deadline", () => {
  test("the would-pause 3/4 share is capped at deadline minus the write margin, never below a quarter", () => {
    const now = 1_000_000
    expect(TICK_WRITE_MARGIN_MS).toBeGreaterThan(0)
    // 3 s remaining: the 3/4 share (2.25 s) exceeds the margin cap (1 s), so reads stop at deadline - margin.
    expect(worktreeReadDeadline(now, now + 3_000, 3 / 4)).toBe(now + 1_000)
    // Long deadline: 3/4 of remaining is earlier than the margin cap and wins.
    expect(worktreeReadDeadline(now, now + 10_000, 3 / 4)).toBe(now + 7_500)
    // Short deadline: never below a quarter of the remaining time (even when the margin cap is negative).
    expect(worktreeReadDeadline(now, now + 2_000, 3 / 4)).toBe(now + 500)
    expect(worktreeReadDeadline(now, now + 1_000, 3 / 4)).toBe(now + 250)
    // A non-pausing read is just its share.
    expect(worktreeReadDeadline(now, now + 3_000, 1 / 4)).toBe(now + 750)
    expect(worktreeReadDeadline(now, now + 2_000, 1 / 4)).toBe(now + 500)
    // A passed deadline starts no read later.
    expect(worktreeReadDeadline(now, now, 3 / 4)).toBe(now)
  })

  test("with ~170 worktrees and slowed git a would-pause tick stays inside a 3 s deadline (in-process)", async () => {
    const project = join(scratch, "repo")
    mkdirSync(project)
    writeFileSync(join(project, "a.txt"), "a\n")
    git(project, "init", "-q", "-b", "main")
    git(project, "add", ".")
    git(project, "commit", "-qm", "seed")
    const list = Bun.spawnSync(["git", "worktree", "list", "--porcelain"], { cwd: project, env, stdout: "pipe", stderr: "pipe" })
    expect(list.exitCode).toBe(0)
    const trees: string[] = []
    for (let i = 0; i < 170; i++) {
      const tree = join(scratch, "Worktrees.noindex", "r", `T${i}`)
      git(project, "worktree", "add", "-q", "--detach", tree)
      trees.push(tree)
    }
    const text = `schema: goal/v1\nid: demo\ntitle: Demo\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: "proof.txt"}\nplan:\n  - {id: S1, title: do it, proves: [C1]}\n`
    const store = new Store(project)
    mkdirSync(store.dir("demo"), { recursive: true })
    writeFileSync(store.contractPath("demo"), text)
    const parsed = parseContract(text, { slug: "demo" })
    const run = initialRun(parsed.contract!, { sessionID: "ses_x", runId: "r1", lock: parsed.lock, now: Date.now() })
    run.turn = 5
    run.counters.noProgress = 2 // the next Stop would pause as stalled: the 3/4 read path
    expect(store.writeRun(run).written).toBe(true)

    const bin = join(scratch, "slow-git")
    mkdirSync(bin)
    writeFileSync(join(bin, "git"), `#!/bin/sh\nsleep 0.6\nexec '${Bun.which("git")}' "$@"\n`, { mode: 0o755 })
    const deadlineAt = Date.now() + 3_000
    const started = Date.now()
    const logs: string[] = []
    await runTick("{}", {
      projectRoot: project,
      env: { ...env, PATH: `${bin}:${process.env.PATH}`, CLEO_GOAL_TICK_DEADLINE_MS: String(deadlineAt) },
      log: (line) => logs.push(line),
    })
    const elapsed = Date.now() - started
    expect(logs.join("\n")).toContain("recorded turn")
    expect(elapsed).toBeLessThan(3_000)
    // The would-pause Stop still reached its decision inside the deadline.
    expect(["paused", "running"]).toContain(store.readRun("demo")!.status)
  }, 240000)
})
