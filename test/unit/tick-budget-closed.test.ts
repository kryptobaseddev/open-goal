import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runHostCheck } from "../../src/verify/pipeline"
import { boundedShell, runShell, type ShellResult } from "../../src/util/shell"

// T212 — what a spent budget must never be mistaken for. The review of the
// first head (44da993) found that a stopped check came back as exit 1 with
// empty output: an `absent` search read that as "no matches" and passed, and a
// check expecting exit 1 passed without running. A worker could stall one check
// near the deadline and let every later invariant through. And a timeout killed
// only the shell, so a command's children kept the tick alive until they
// exited. Every test here fails on 44da993, and uses only what that head had.

const PKG = join(import.meta.dir, "../..")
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
  test("kills what the command started, not only the shell, so the caller is not left waiting on a grandchild", async () => {
    // The shell forks `sleep` and waits. Killing only the shell left `sleep`
    // holding the output pipe, and "close" waited the full six seconds.
    const result = await runShell("sleep 6; echo done", PKG, 1)
    expect(result.timedOut).toBe(true)
    expect(result.exit).toBe(124)
    expect(result.ms).toBeLessThan(4000)
    expect(result.stdout).not.toContain("done")
  }, 15000)
})
