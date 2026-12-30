import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CLAUDE_RUNNER, CODEX_RUNNER, VERIFIER_CHILD_ENV, claudeVerifierArgv, claudeVerifierRun, codexVerifierArgv, codexVerifierRun } from "../../src/verify/runner"
import { LOOKS_UP_ON_THE_CHILDS_PATH, claudeJsonResult, codexJsonl, fencedVerdict, stubClis, stubEnv } from "./verifier-cli.fixture"

// T210 AC1 and the review of #164: the runners that make a `kind: verifier` criterion verifiable on Claude Code and Codex
// through the Stop tick. Each is proved against a stub CLI that speaks the tool's documented output shape, and what each
// argv must contain is pinned here, flag by flag. No live round is run: a stub sits on a PATH of its own, so nothing real
// can be reached, and nothing here is settled by asking a model.

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})
const keep = (dir: string) => void dirs.push(dir)

/** A prompt with words a command line would have to carry if the prompt ever went there. */
const PROMPT = "You are an independent completion verifier.\nJudge C1: does proof.txt prove the work?\n```json {\"verdicts\":[]}\n```"

/** True once no process has `pid` any more (it was reaped, not merely signalled). */
async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 150; i++) {
    if (!alive(pid)) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return false
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** An empty directory: a PATH from which nothing can be run. */
function emptyPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "ocgoal-empty-path-"))
  keep(dir)
  return dir
}

test("this runtime looks a bare command up on the PATH the child is given, so a stub on a PATH of its own is the only CLI a test can reach", () => {
  // The guard every other test here stands on. If this fails, none of them spawns a stub named like a real CLI.
  expect(LOOKS_UP_ON_THE_CHILDS_PATH).toBe(true)
})

describe.skipIf(!LOOKS_UP_ON_THE_CHILDS_PATH)("Claude Code's runner (T210)", () => {
  const stub = stubClis(keep)
  const run = (env: Record<string, string>, over: Partial<Parameters<typeof claudeVerifierRun>[0]> = {}) =>
    claudeVerifierRun({ prompt: PROMPT, cwd: tmpdir(), readRoots: [], budgetMs: 10_000, env, ...over })

  test("spawns `claude -p` with the tool list, every MCP tool denied, no configured MCP server loaded, prompts denied and hooks off: the prompt goes in on stdin and is on no command line", async () => {
    const env = stubEnv(stub.dir, { stdout: claudeJsonResult("C1 is proven: the file says so.") })
    const out = await run(env, { readRoots: ["/tmp/extra-a", "/tmp/extra-b"] })
    expect(out).toEqual({ done: "completed", text: "C1 is proven: the file says so.", model: null })
    // exactly this argv: read-only because the host restricts it, machine-readable, and each extra read root added
    expect(stub.recorded().argv).toEqual([
      "-p",
      "--output-format",
      "json",
      "--tools",
      "Read,Grep,Glob",
      "--disallowedTools",
      "mcp__*",
      "--strict-mcp-config",
      "--permission-prompts",
      "none",
      "--settings",
      '{"disableAllHooks":true}',
      "--add-dir",
      "/tmp/extra-a",
      "--add-dir",
      "/tmp/extra-b",
    ])
    expect(stub.recorded().argv).toEqual(claudeVerifierArgv(["/tmp/extra-a", "/tmp/extra-b"]))
    // the whole prompt on stdin; no word of it on the command line; no model named
    expect(stub.recorded().stdin).toBe(PROMPT)
    const line = stub.recorded().argv.join(" ")
    for (const word of ["verifier", "proof.txt", "verdicts", "--model"]) expect(line).not.toContain(word)
    expect(CLAUDE_RUNNER).toBe("claude -p")
  })

  test("the stub ran under the round's watchdog, a process of its own, not under this test process", async () => {
    await run(stubEnv(stub.dir, { stdout: claudeJsonResult("ok") }))
    const { watchdog } = stub.recorded()
    expect(watchdog).toBeGreaterThan(0)
    expect(watchdog).not.toBe(process.pid)
    expect(alive(watchdog)).toBe(false) // it left with the CLI it started
  })

  test("the child's environment is the tick's, passed through, with OCGOAL_VERIFIER_CHILD=1 added", async () => {
    const env = stubEnv(stub.dir, { stdout: claudeJsonResult("ok"), HOME: "/Users/someone", ANTHROPIC_API_KEY: "sk-test-not-real" })
    await run(env)
    expect(stub.recorded().childEnv).toBe("1")
    expect(VERIFIER_CHILD_ENV).toBe("OCGOAL_VERIFIER_CHILD")
    expect(env.PATH).toBe(stub.dir)
    // the marker is added by the runner, never asked of the caller
    expect(env[VERIFIER_CHILD_ENV]).toBeUndefined()
  })

  test("with no extra read root there is no --add-dir", async () => {
    await run(stubEnv(stub.dir, { stdout: claudeJsonResult("ok") }))
    expect(stub.recorded().argv).not.toContain("--add-dir")
    expect(stub.recorded().argv).toEqual(claudeVerifierArgv([]))
  })

  test("a result that reports an error is a failure carrying the error's text, never an answer", async () => {
    const out = await run(stubEnv(stub.dir, { stdout: claudeJsonResult("Invalid API key", true) }))
    expect(out.done).toBe("failed")
    expect(out.text).toBe("")
    expect(out.cause).toContain(`${CLAUDE_RUNNER} --output-format json`)
    expect(out.cause).toContain("Invalid API key")
    // a non-success subtype is an error too, whatever is_error says
    const subtype = `${JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: false, result: "Reached the turn limit" })}\n`
    const limited = await run(stubEnv(stub.dir, { stdout: subtype }))
    expect(limited).toMatchObject({ done: "failed" })
    expect(limited.cause).toContain("error_max_turns")
  })

  test("a failed process names the reason it printed on stdout, as claude does when nobody is logged in (T441)", async () => {
    for (const stdout of [claudeJsonResult("Not logged in · Please run /login", true), "Not logged in · Please run /login"]) {
      const out = await run(stubEnv(stub.dir, { mode: "quiet-fail", stdout }))
      expect(out).toMatchObject({ done: "failed", text: "" })
      expect(out.cause).toMatch(/exited with code 1; it said: Not logged in · Please run \/login$/)
    }
  })

  test("output that is not the documented result object is a failure", async () => {
    const several = await run(stubEnv(stub.dir, { mode: "quiet-fail", stdout: "line one\ntest-key" }))
    expect(several.cause).not.toContain("test-key")
    for (const stdout of ["", "not json at all", "[1,2]", '{"type":"result","subtype":"success","is_error":false}']) {
      const out = await run(stubEnv(stub.dir, { stdout }))
      expect(out.done, stdout).toBe("failed")
      expect(out.text, stdout).toBe("")
    }
  })

  test("a non-zero exit is a failure whose cause names the exit code, read back through the watchdog", async () => {
    const out = await run(stubEnv(stub.dir, { mode: "fail" }))
    expect(out).toEqual({ done: "failed", text: "", model: null, cause: expect.stringContaining("exited with code 3") })
    expect(out.cause).toContain(CLAUDE_RUNNER)
    expect(out.cause).toContain("the stub refuses") // the stderr tail rides along
  })

  test("a round that outlives its budget is killed, together with the watchdog and the process it spawned, and says what the budget was", async () => {
    const started = Date.now()
    const out = await run(stubEnv(stub.dir, { mode: "hang" }), { budgetMs: 700 })
    expect(Date.now() - started).toBeLessThan(5_000) // it did not wait for the 60 s child
    expect(out.done).toBe("timeout")
    expect(out.text).toBe("")
    expect(out.cause).toContain("was killed after 700 ms")
    expect(out.cause).toContain(CLAUDE_RUNNER)
    // the stub ignored TERM, so only a hard kill ends it; the watchdog, the stub and the stub's child are all gone
    const { watchdog, pid, sleepPid } = stub.recorded()
    expect(pid).toBeGreaterThan(0)
    expect(sleepPid).toBeGreaterThan(0)
    expect(await gone(watchdog)).toBe(true)
    expect(await gone(pid)).toBe(true)
    expect(await gone(sleepPid!)).toBe(true)
  }, 10_000)

  test("with no budget left, nothing is run: the round says so at once", async () => {
    const fresh = stubClis(keep) // its own directory, so "recorded nothing" is about this test alone
    for (const budgetMs of [0, -50]) {
      const out = await claudeVerifierRun({ prompt: PROMPT, cwd: tmpdir(), readRoots: [], budgetMs, env: stubEnv(fresh.dir, { stdout: claudeJsonResult("ok") }) })
      expect(out.done).toBe("timeout")
      expect(out.cause).toContain(`budget ${Math.floor(budgetMs)} ms`)
    }
    expect(existsSync(join(fresh.dir, "recorded", "argv"))).toBe(false)
  })

  test("a CLI that is not on the PATH is a failure naming the command, in one wording on every runtime", async () => {
    const out = await run({ PATH: emptyPath() })
    expect(out).toEqual({
      done: "failed",
      text: "",
      model: null,
      cause: `${CLAUDE_RUNNER} --output-format json --tools Read,Grep,Glob --disallowedTools mcp__* --strict-mcp-config --permission-prompts none --settings {"disableAllHooks":true} is not on the PATH`,
    })
  })
})

describe.skipIf(!LOOKS_UP_ON_THE_CHILDS_PATH)("Codex's runner (T210)", () => {
  const stub = stubClis(keep)
  const run = (env: Record<string, string>, over: Partial<Parameters<typeof codexVerifierRun>[0]> = {}) =>
    codexVerifierRun({ prompt: PROMPT, cwd: tmpdir(), readRoots: [], budgetMs: 10_000, env, ...over })

  test("spawns `codex exec` in the read-only sandbox with rules off, hooks off, apps and plugins off and JSON events: the prompt goes in on stdin and is on no command line", async () => {
    const answer = fencedVerdict([{ id: "C1", verdict: "proven", reason: "the file says so", evidence: [{ path: "proof.txt", quote: "status: ok" }] }])
    const out = await run(stubEnv(stub.dir, { stdout: codexJsonl(answer) }), { readRoots: ["/tmp/extra-a"] })
    // the answer is the LAST agent_message, as the documentation's event stream carries it
    expect(out).toEqual({ done: "completed", text: answer, model: null })
    expect(stub.recorded().argv).toEqual(["exec", "--sandbox", "read-only", "--ignore-rules", "--disable", "hooks", "-c", 'approval_policy="never"', "--json", "--skip-git-repo-check", "--disable", "apps", "--disable", "plugins"])
    expect(stub.recorded().argv).toEqual(codexVerifierArgv())
    // the listing call disabled apps and plugins too, so no plugin-bundled server was named
    expect(stub.recorded().listArgv).toEqual(["mcp", "list", "--json", "--disable", "apps", "--disable", "plugins"])
    expect(stub.recorded().stdin).toBe(PROMPT)
    const line = stub.recorded().argv.join(" ")
    for (const word of ["verifier", "proof.txt", "verdicts", "--model", "--add-dir", "--ignore-user-config"]) expect(line).not.toContain(word)
    expect(CODEX_RUNNER).toBe("codex exec")
  })

  test("every MCP server Codex reports configured is disabled by name in the round's argv", async () => {
    const listed = JSON.stringify([
      { name: "docs", enabled: true, transport: { kind: "streamable_http", url: "https://docs.example.invalid/mcp" } },
      { name: "github", enabled: true, transport: { kind: "stdio", command: "npx" } },
    ])
    await run(stubEnv(stub.dir, { stdout: codexJsonl("ok"), STUB_MCP_LIST: listed }))
    expect(stub.recorded().argv).toEqual([
      "exec",
      "--sandbox",
      "read-only",
      "--ignore-rules",
      "--disable",
      "hooks",
      "-c",
      'approval_policy="never"',
      "--json",
      "--skip-git-repo-check",
      "--disable",
      "apps",
      "--disable",
      "plugins",
      "-c",
      "mcp_servers.docs.enabled=false",
      "-c",
      "mcp_servers.github.enabled=false",
    ])
    expect(stub.recorded().argv).toEqual(codexVerifierArgv(["docs", "github"]))
    // the list call is not the round: it is not what the stub recorded
    expect(stub.recorded().argv[0]).toBe("exec")
    expect(stub.recorded().stdin).toBe(PROMPT)
  })

  test("a plugin-bundled server (a temp CODEX_HOME): the list call disables apps and plugins so only configured servers are named, and the round never disables a plugin server by name (codex 0.179.0 would reject its config as an invalid transport)", async () => {
    const codexHome = mkdtempSync(join(tmpdir(), "ocgoal-codex-home-"))
    keep(codexHome)
    writeFileSync(join(codexHome, "config.toml"), '[mcp_servers.docs]\ncommand = "docs-mcp"\n')
    const configured = [{ name: "docs", enabled: true, transport: { kind: "stdio", command: "docs-mcp" } }]
    const withPlugin = [...configured, { name: "stub_plugin", enabled: true, transport: { kind: "stdio", command: "plugin-mcp" } }]
    const fresh = stubClis(keep)
    const out = await codexVerifierRun({
      prompt: PROMPT,
      cwd: tmpdir(),
      readRoots: [],
      budgetMs: 10_000,
      env: stubEnv(fresh.dir, {
        stdout: codexJsonl("ok"),
        CODEX_HOME: codexHome,
        STUB_MCP_LIST_MODE: "plugin",
        STUB_MCP_LIST: JSON.stringify(configured),
        STUB_MCP_LIST_WITH_PLUGIN: JSON.stringify(withPlugin),
      }),
    })
    expect(out.done).toBe("completed")
    expect(fresh.recorded().listArgv).toEqual(["mcp", "list", "--json", "--disable", "apps", "--disable", "plugins"])
    expect(fresh.recorded().argv).toContain("mcp_servers.docs.enabled=false")
    expect(fresh.recorded().argv.join(" ")).not.toContain("stub_plugin")
  })

  test("the list is also accepted under a `servers` key", async () => {
    await run(stubEnv(stub.dir, { stdout: codexJsonl("ok"), STUB_MCP_LIST: `{"servers":[{"name":"docs"}]}` }))
    expect(stub.recorded().argv).toContain("mcp_servers.docs.enabled=false")
  })

  test("a list Codex cannot answer refuses the round: nothing starts, and the cause says why", async () => {
    const fresh = stubClis(keep)
    const out = await codexVerifierRun({ prompt: PROMPT, cwd: tmpdir(), readRoots: [], budgetMs: 10_000, env: stubEnv(fresh.dir, { stdout: codexJsonl("ok"), STUB_MCP_LIST_MODE: "fail" }) })
    expect(out.done).toBe("failed")
    expect(out.cause).toMatch(/^codex mcp list --json --disable apps --disable plugins failed \(codex mcp list --json --disable apps --disable plugins exited with code 3/)
    expect(out.cause).toContain("so the round did not start: a configured MCP server could write")
    expect(existsSync(join(fresh.dir, "recorded", "argv"))).toBe(false)
  })

  test("a list that is not a list of named servers refuses the round the same way", async () => {
    for (const listed of ["", "not json", '{"model":"keep"}', '[{"enabled":true}]', '[["docs"]]']) {
      const fresh = stubClis(keep)
      const out = await codexVerifierRun({ prompt: PROMPT, cwd: tmpdir(), readRoots: [], budgetMs: 10_000, env: stubEnv(fresh.dir, { stdout: codexJsonl("ok"), STUB_MCP_LIST: listed }) })
      expect(out.done, listed).toBe("failed")
      expect(out.cause, listed).toMatch(/^codex mcp list --json --disable apps --disable plugins /)
      expect(out.cause, listed).toContain("so the round did not start")
      expect(existsSync(join(fresh.dir, "recorded", "argv")), listed).toBe(false)
    }
  })

  test("a server whose name cannot be written as one override key refuses the round, and is named", async () => {
    for (const name of ["my.server", 'a"b', "two words", ""]) {
      const fresh = stubClis(keep)
      const out = await codexVerifierRun({ prompt: PROMPT, cwd: tmpdir(), readRoots: [], budgetMs: 10_000, env: stubEnv(fresh.dir, { stdout: codexJsonl("ok"), STUB_MCP_LIST: JSON.stringify([{ name }]) }) })
      expect(out.done, name).toBe("failed")
      expect(out.cause, name).toContain(`codex mcp list --json --disable apps --disable plugins reported a server whose name cannot be disabled one by one (${JSON.stringify(name)})`)
      expect(existsSync(join(fresh.dir, "recorded", "argv")), name).toBe(false)
    }
  })

  test("the time the list takes comes out of the round's budget", async () => {
    // The stub takes 300 ms to answer the list; of 800 ms for the whole run, the round gets what is left, less the time the
    // watchdog took to notice each exit.
    const out = await run(stubEnv(stub.dir, { mode: "hang", STUB_MCP_LIST_MODE: "slow" }), { budgetMs: 800 })
    expect(out.done).toBe("timeout")
    const budget = Number(/was killed after (\d+) ms/.exec(out.cause ?? "")?.[1])
    expect(budget).toBeGreaterThanOrEqual(200)
    expect(budget).toBeLessThanOrEqual(520)
    expect(await gone(stub.recorded().pid)).toBe(true)
  }, 10_000)

  test("the child's environment is the tick's, passed through, with OCGOAL_VERIFIER_CHILD=1 added", async () => {
    await run(stubEnv(stub.dir, { stdout: codexJsonl("ok"), OPENAI_API_KEY: "sk-test-not-real" }))
    expect(stub.recorded().childEnv).toBe("1")
  })

  test("a failed codex names its own error event, never what a file or a command said (T441)", async () => {
    const event = (value: object) => JSON.stringify(value)
    const noise = [
      event({ type: "item.completed", item: { id: "item_1", type: "command_execution", aggregated_output: "API_KEY=test-key-1" } }),
      event({ type: "item.completed", item: { id: "item_2", type: "agent_message", text: "the file holds test-key-2" } }),
      "a stray line with test-key-3",
    ]
    for (const [last, says] of [
      [event({ type: "turn.failed", error: { message: "You've hit your usage limit." } }), "it said: You've hit your usage limit."],
      [event({ type: "error", message: "401 Unauthorized" }), "it said: 401 Unauthorized"],
      [event({ type: "turn.completed" }), "exited with code 1"],
    ] as const) {
      const out = await run(stubEnv(stub.dir, { mode: "quiet-fail", stdout: [...noise, last].join("\n") }))
      expect(out).toMatchObject({ done: "failed", text: "" })
      expect(out.cause).toContain(says)
      expect(out.cause).not.toContain("test-key")
    }
  })

  test("an empty stream is a completed round with no text: the caller fails it closed as an answer with no verdict", async () => {
    const out = await run(stubEnv(stub.dir, { stdout: "" }))
    expect(out).toEqual({ done: "completed", text: "", model: null })
  })

  test("a non-zero exit is a failure whose cause names the exit code, read back through the watchdog", async () => {
    const out = await run(stubEnv(stub.dir, { mode: "fail" }))
    expect(out.done).toBe("failed")
    expect(out.cause).toContain(`${CODEX_RUNNER} --sandbox read-only --ignore-rules --disable hooks -c approval_policy="never" --json --skip-git-repo-check --disable apps --disable plugins exited with code 3`)
  })

  test("a round that outlives its budget is killed, together with the watchdog and the process it spawned, and says what the budget was", async () => {
    // The whole run had 700 ms; the list came out of it first, so the round itself had somewhat less.
    const out = await run(stubEnv(stub.dir, { mode: "hang" }), { budgetMs: 700 })
    expect(out.done).toBe("timeout")
    expect(out.cause).toMatch(/was killed after \d+ ms, the whole budget the tick had for the round$/)
    const budget = Number(/was killed after (\d+) ms/.exec(out.cause ?? "")?.[1])
    expect(budget).toBeGreaterThanOrEqual(400)
    expect(budget).toBeLessThanOrEqual(700)
    expect(out.cause).toContain(CODEX_RUNNER)
    const { watchdog, pid, sleepPid } = stub.recorded()
    expect(await gone(watchdog)).toBe(true)
    expect(await gone(pid)).toBe(true)
    expect(await gone(sleepPid!)).toBe(true)
  }, 10_000)
})
