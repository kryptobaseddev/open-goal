import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runHostCheck } from "../../src/verify/pipeline"
import { boundedShell, runShell, type ShellResult } from "../../src/util/shell"

// T212 — what a spent budget must never be mistaken for, and what a timeout must
// end. The review of the first head (44da993) found that a stopped check came
// back as exit 1 with empty output: an `absent` search read that as "no matches"
// and passed, and a check expecting exit 1 passed without running. A worker
// could stall one check near the deadline and let every later invariant through.
// And a timeout killed only the shell, so a command's children kept the tick
// alive until they exited.
//
// This file uses only what 44da993 had, so it can be run against that head:
// ten of its fourteen tests fail there, each at the behaviour. And each later
// head failed some of them too: on the second (f46539a) a child that starts its
// own session still held the tick, and the command, started in a group of its
// own, outlived the kill of its parent's group; on the third (7f79b48) a
// command that forks in a loop won the race against a kill that read the
// process table once, and what it forked in between survived; on the fifth
// (e9dd61e) each process was killed the moment it was stopped, and a child
// that was itself forking left what it forked behind, one level down.

const PKG = join(import.meta.dir, "../..")
const PARENT = join(import.meta.dir, "../fixtures/shell-timeout-parent.ts")
const BUDGET_RAN_OUT = "the goal tick's time budget ran out"
const ok = (ms = 0): ShellResult => ({ exit: 0, stdout: "", stderr: "", timedOut: false, ms })
/** A runner that uses all the time it is given and then times out. */
const usesAllItsTime: typeof runShell = async (_command, _cwd, timeout) => ({ exit: 124, stdout: "", stderr: "", timedOut: true, ms: (timeout ?? 0) * 1000 })

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

/** A temp project that is a git repository with one commit, for checks that read git. */
function gitProject(): { root: string; base: string } {
  const root = mkdtempSync(join(tmpdir(), "ocg-tick-closed-"))
  dirs.push(root)
  const git = (...args: string[]) =>
    Bun.spawnSync(["git", ...args], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...(process.env as Record<string, string>), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t.invalid" },
    })
  writeFileSync(join(root, "proof.txt"), "ok\n")
  mkdirSync(join(root, ".opencode", "goals", "x"), { recursive: true })
  git("init", "-q", "-b", "main")
  git("add", ".")
  git("commit", "-q", "-m", "seed")
  return { root, base: git("rev-parse", "HEAD").stdout.toString().trim() }
}

describe("a spent budget fails every kind of check closed (T212)", () => {
  test("an absent search that never ran is not \"no matches\"", async () => {
    let ran = 0
    const spent = boundedShell(
      async () => {
        ran++
        return ok()
      },
      () => 0,
    )
    const result = await runHostCheck({ kind: "absent", pattern: "LEAK-ME", paths: ["."] }, PKG, undefined, spent)
    expect(result.pass).toBe(false)
    expect(result.detail).toContain(`${BUDGET_RAN_OUT} before this check could start`)
    expect(result.detail).not.toContain("no matches")
    expect(ran).toBe(0)
  })

  test("a command that never ran does not satisfy expect.exit: 1", async () => {
    const spent = boundedShell(async () => ok(), () => 0)
    const result = await runHostCheck({ kind: "command", run: "exit 7", expect: { exit: 1 } }, PKG, undefined, spent)
    expect(result.pass).toBe(false)
    expect(result.detail).toContain(`${BUDGET_RAN_OUT} before this check could start`)
  })

  test("a command cut by the budget does not satisfy expect.exit: 1 either", async () => {
    const cut = boundedShell(usesAllItsTime, () => 4000)
    const result = await runHostCheck({ kind: "command", run: "exit 0", expect: { exit: 1 } }, PKG, undefined, cut)
    expect(result.pass).toBe(false)
    expect(result.detail).toContain(`${BUDGET_RAN_OUT} while this check was running`)
  })

  test("a stopped command satisfies no expectation about its output", async () => {
    const spent = boundedShell(async () => ok(), () => 0)
    for (const expected of [{ stdout_contains: "built" }, { stdout_regex: "built.*ok" }]) {
      const result = await runHostCheck({ kind: "command", run: "build", expect: expected }, PKG, undefined, spent)
      expect(result.pass, JSON.stringify(expected)).toBe(false)
      expect(result.detail, JSON.stringify(expected)).toContain(BUDGET_RAN_OUT)
    }
  })

  test("in a command that must pass several times, a later run that is stopped fails the check", async () => {
    // The first run passes and spends the budget; the second has none.
    let left = 5000
    const shell = boundedShell(
      async () => {
        const result = ok(100)
        left = 0
        return result
      },
      () => left,
    )
    const result = await runHostCheck({ kind: "command", run: "twice", runs: 2 }, PKG, undefined, shell)
    expect(result.pass).toBe(false)
    expect(result.detail).toMatch(/^run 2\/2: /)
    expect(result.detail).toContain(BUDGET_RAN_OUT)
  })

  test("a stopped result is marked as no verdict: a negative status, no output, and the reason", async () => {
    const spent = boundedShell(async () => ok(), () => 0)
    const result = await spent("check", ".", 300)
    expect(result.exit).toBeLessThan(0)
    expect(result.stdout).toBe("")
    expect(result.timedOut).toBe(false)
    expect(result.stderr).toContain("stopped:")
  })

  test("checks that read the tree and not a shell are judged on what they find, budget or no budget", async () => {
    const { root, base } = gitProject()
    const never = boundedShell(
      async () => {
        throw new Error("these checks run no command")
      },
      () => 0,
    )
    expect(await runHostCheck({ kind: "diff", paths: ["**"] }, root, base, never)).toEqual({ pass: true, detail: "unchanged since start" })
    expect(await runHostCheck({ kind: "file", path: "proof.txt" }, root, base, never)).toMatchObject({ pass: true })
    expect(await runHostCheck({ kind: "file", path: "missing.txt", exists: false }, root, base, never)).toMatchObject({ pass: true })
    expect(await runHostCheck({ kind: "contains", path: "proof.txt", text: "ok" }, root, base, never)).toMatchObject({ pass: true })
    expect(await runHostCheck({ kind: "contains", path: "proof.txt", text: "no" }, root, base, never)).toMatchObject({ pass: false })
  })
})

describe("runShell: a timeout ends the whole command (T212)", () => {
  /** The pids of processes whose command is exactly `command` (not those that merely mention it). */
  function pidsOf(command: string): number[] {
    const table = Bun.spawnSync(["ps", "-axo", "pid=,command="]).stdout.toString()
    const escaped = command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    return table
      .split("\n")
      .map((line) => new RegExp(`^\\s*(\\d+)\\s+${escaped}\\s*$`).exec(line))
      .filter((row): row is RegExpExecArray => row !== null)
      .map((row) => Number(row[1]))
  }
  async function until(ready: () => boolean, timeoutMs: number, what: string): Promise<void> {
    const end = Date.now() + timeoutMs
    while (!ready()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
      await Bun.sleep(50)
    }
  }

  test("kills what the command started, not only the shell, so the caller is not left waiting on a grandchild", async () => {
    // The shell forks `sleep` and waits. Killing only the shell left `sleep`
    // holding the output pipe, and "close" waited the full six seconds.
    const result = await runShell("sleep 6; echo done", PKG, 1)
    expect(result.timedOut).toBe(true)
    expect(result.exit).toBe(124)
    expect(result.ms).toBeLessThan(4000)
    expect(result.stdout).not.toContain("done")
  }, 15000)

  // A child that starts its own session or group leaves the shell's group. The
  // second head killed by group, so such a child held the tick for its full
  // length. The login shell runs a LONE command in its own place (exec), which
  // made the interpreter the session leader there, so setsid was refused and
  // the probe proved nothing; a second command after it makes the shell fork
  // the interpreter, as any check with more than one step does.
  for (const [interpreter, command, sleeper] of [
    ["python3", `python3 -c 'import os; os.setsid(); os.execvp("sleep", ["sleep", "6.6"])'; :`, "sleep 6.6"],
    ["perl", `perl -e 'setpgrp(0,0); exec "sleep", "7.7"'; :`, "sleep 7.7"],
  ] as const) {
    test.skipIf(!Bun.which(interpreter))(`ends a child that starts its own session (${interpreter}), and is not held by it`, async () => {
      const result = await runShell(command, PKG, 1)
      expect(result.timedOut).toBe(true)
      expect(result.ms).toBeLessThan(2500)
      // It was ended, not merely stopped being waited on.
      await until(() => pidsOf(sleeper).length === 0, 3000, `the ${sleeper} it started to be gone`)
    }, 15000)
  }

  // A child that is itself a fork loop, as a build tool that spawns a watcher
  // can be. Killing it the moment it was stopped re-parented whatever it had
  // forked after the last table read, one level down, where no later pass
  // could find it; so nothing is killed until the whole set is frozen. The
  // trailing ":" is what makes this nesting real: the login shell runs a lone
  // command in its own place (exec), so without it the "inner" loop is the
  // shell itself, which stays stopped, and the test proves nothing.
  test("ends a fork loop one level down: a child that is itself forking leaves nothing behind", async () => {
    const sleeper = "sleep 41.8"
    const leftovers = () => {
      for (const pid of pidsOf(sleeper)) {
        try {
          process.kill(pid, "SIGKILL")
        } catch {
          // already gone
        }
      }
    }
    try {
      const result = await runShell(`sh -c 'while :; do ${sleeper} & sleep 0.005; done'; :`, PKG, 1)
      expect(result.timedOut).toBe(true)
      expect(result.ms).toBeLessThan(2500)
      await until(() => pidsOf(sleeper).length === 0, 10000, `every ${sleeper} the nested loop started to be gone`)
    } finally {
      leftovers()
    }
  }, 30000)

  test("a check dies with the process that ran it: it is in that process's group, so the group kill that ends a tick ends the check", async () => {
    // The second head started the command in a group of its own, so it outlived
    // the dispatcher's kill and went on running against the worktree.
    const sleeper = "sleep 61.5"
    const parent = Bun.spawn(["bun", PARENT, `${sleeper}; echo done`], { cwd: PKG, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true })
    const leftovers = () => {
      for (const pid of pidsOf(sleeper)) {
        try {
          process.kill(pid, "SIGKILL")
        } catch {
          // already gone
        }
      }
    }
    try {
      await until(() => pidsOf(sleeper).length > 0, 15000, "the check to be running")
      // What the dispatcher's runTickKillable does to a tick, and Ctrl-C does to a server.
      process.kill(-parent.pid, "SIGKILL")
      await parent.exited
      await until(() => pidsOf(sleeper).length === 0, 5000, "the check to have died with its parent")
    } finally {
      try {
        process.kill(-parent.pid, "SIGKILL")
      } catch {
        // already gone
      }
      leftovers()
    }
  }, 45000)

  // T253: a shell that exits early leaves what it started adopted by PID 1,
  // where no walk down from the shell finds it, still holding the pipes. The
  // timeout sweeps this group's processes that PID 1 adopted, and never signals
  // the shell's own pid once it was reaped: that pid may name another process.
  test("a shell that exits early (sleep 77 & exit 0) leaves no survivors at a 1 s timeout", async () => {
    const sleeper = "sleep 77.3"
    try {
      const result = await runShell(`${sleeper} & exit 0`, PKG, 1)
      expect(result.timedOut).toBe(true)
      expect(result.ms).toBeLessThan(2500)
      await until(() => pidsOf(sleeper).length === 0, 3000, `the ${sleeper} the shell left behind to be gone`)
    } finally {
      for (const pid of pidsOf(sleeper)) process.kill(pid, "SIGKILL")
    }
  }, 15000)

  test("a reaped shell's pid is never signalled; what it left behind is", async () => {
    const sleeper = "sleep 77.4"
    const sent: number[] = []
    const kill = process.kill
    process.kill = ((pid: number, how?: NodeJS.Signals | number) => {
      sent.push(pid)
      return kill.call(process, pid, how)
    }) as typeof process.kill
    try {
      const result = await runShell(`echo $$; ${sleeper} & echo $!; exit 0`, PKG, 1)
      const [shell, left] = result.stdout.trim().split("\n").map(Number)
      expect(result.timedOut).toBe(true)
      expect(shell).toBeGreaterThan(1)
      expect(sent).not.toContain(shell)
      expect(sent).toContain(left)
    } finally {
      process.kill = kill
      for (const pid of pidsOf(sleeper)) process.kill(pid, "SIGKILL")
    }
  }, 15000)

  // A command that forks in a loop, as a build script or a test runner can,
  // forked between the table read and the kill on the third head; those
  // children were reparented and survived (43 of them in the review's probe).
  // The loop is paced so that the shell is still forking, and still alive, when
  // the timeout fires: a bare loop makes zsh fill its job table within the
  // second and exit, which orphans everything before there is a chain to walk
  // (the early-exit case stated in the limits, not this race).
  for (const [name, body, sleeper, needs] of [
    ["a fork loop", "sleep 41.5", "sleep 41.5", undefined],
    ["a fork loop that starts a new session each time", `python3 -c 'import os; os.setsid(); os.execvp("sleep", ["sleep", "41.6"])'`, "sleep 41.6", "python3"],
  ] as const) {
    test.skipIf(needs !== undefined && !Bun.which(needs))(`ends ${name}: nothing it started is left behind`, async () => {
      const leftovers = () => {
        for (const pid of pidsOf(sleeper)) {
          try {
            process.kill(pid, "SIGKILL")
          } catch {
            // already gone
          }
        }
      }
      try {
        const result = await runShell(`while :; do ${body} & sleep 0.005; done`, PKG, 1)
        expect(result.timedOut).toBe(true)
        // the second, plus the freeze, plus slack: never near the tick's deadline
        expect(result.ms).toBeLessThan(2500)
        await until(() => pidsOf(sleeper).length === 0, 10000, `every ${sleeper} it started to be gone`)
        // and none is left merely stopped: a process frozen and never killed would never end.
        const stopped = Bun.spawnSync(["ps", "-axo", "stat=,command="]).stdout.toString().split("\n").filter((line) => /^T[N+]*\s+/.test(line) && line.includes(sleeper))
        expect(stopped).toEqual([])
      } finally {
        leftovers()
      }
    }, 30000)
  }
})
