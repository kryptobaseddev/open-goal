import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { applyOwnerAction, type OwnerActionHost } from "../../src/engine/owner-actions"
import { resolveOwnerTarget } from "../../src/engine/owner-target"
import { ownerCan, type RunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"
import { directGoalCommand } from "../../src/server/intent"
import { boundStatusOf } from "../../src/cli/goal-state"

// T345 — session binding follow-ups from #167:
//   * `ocg claim` with both CLAUDE_CODE_SESSION_ID and CODEX_THREAD_ID set resolves the session of the harness actually
//     running (CLEO_HOOK_PROVIDER), or refuses as ambiguous with a named fix, and never replaces another run's claim;
//   * a run started with a --session that never stops is not silently goal-less: `ocg status` and the ledger name the
//     bound session and that no Stop from it has arrived, and the owner can rebind it with `ocg rebind`.

const BIN = join(import.meta.dir, "..", "..", "cli", "ocg.ts")
const BUN = Bun.which("bun")
const STOP_A = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_A" })
const STOP_B = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_B" })
const STOP_C = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_C" })

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const goalText = (id: string) =>
  `schema: goal/v1\nid: ${id}\ntitle: ${id} goal\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: s\n    check: {kind: file, path: "ok.txt"}\nplan:\n  - {id: S1, title: do it, proves: [C1]}\n`

function project(slugs: string[], entry: "source" | "built" = "source") {
  const runner = entry === "built" ? "node" : BUN!
  const cli = entry === "built" ? join(import.meta.dir, "../../dist/cli.js") : BIN
  const root = mkdtempSync(join(tmpdir(), "ocg-t345-"))
  const store = new Store(root)
  dirs.push(root)
  writeFileSync(join(root, "README.md"), "# t345\n")
  for (const id of slugs) {
    mkdirSync(store.dir(id), { recursive: true })
    writeFileSync(store.contractPath(id), goalText(id))
  }
  const env = { ...(process.env as Record<string, string | undefined>) }
  for (const key of ["CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "CODEX_THREAD_ID", "KIMI_CODE_SESSION_ID", "PI_CODING_AGENT", "PI_SESSION_ID", "T3CODE_THREAD_ID", "CLEO_GOAL_TICK_DEADLINE_MS", "CLEO_GOAL_TICK_TIMEOUT_MS"]) delete env[key]
  env.CLEO_HOOK_PROVIDER = "claude-code"
  env.CLAUDE_CONFIG_DIR = join(root, "no-claude-config") // T421: never the machine's own hooks
  env.GIT_AUTHOR_NAME = env.GIT_AUTHOR_NAME ?? "test"
  env.GIT_AUTHOR_EMAIL = env.GIT_AUTHOR_EMAIL ?? "test@test.invalid"
  env.GIT_COMMITTER_NAME = env.GIT_COMMITTER_NAME ?? "test"
  env.GIT_COMMITTER_EMAIL = env.GIT_COMMITTER_EMAIL ?? "test@test.invalid"
  for (const args of [["init", "-q", "-b", "main"], ["add", "."], ["commit", "-q", "-m", "chore: seed"]]) {
    const r = spawnSync("git", args, { cwd: root, env, encoding: "utf8" })
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
  }
  const run = (slug: string) => JSON.parse(readFileSync(join(store.dir(slug), "run.json"), "utf8")) as RunState
  const ledger = (slug: string) =>
    readFileSync(join(store.dir(slug), "ledger.jsonl"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
  const bin = (args: string[], over: Record<string, string> = {}, stdin?: string) => {
    const r = spawnSync(runner, [cli, ...args], { cwd: root, env: { ...env, ...over }, input: stdin, encoding: "utf8", timeout: 30_000 })
    return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" }
  }
  const start = (slug: string, session: string, over: Record<string, string> = {}) => {
    const r = spawnSync(runner, [cli, "start", slug, "--session", session], { cwd: root, env: { ...env, ...over }, encoding: "utf8", timeout: 60_000 })
    if (r.status !== 0) throw new Error(`ocg start ${slug}: ${r.stderr}${r.stdout}`)
    return JSON.parse(r.stdout) as { ok: boolean; slug: string; sessionID: string; harness: string }
  }
  return { root, store, env, run, ledger, bin, start }
}

describe("ocg claim picks the harness actually running, never another run's session (T345 AC2)", () => {
  test.skipIf(!BUN)("a Pi shell claims its own run by PI_SESSION_ID; beside another agent's session id it is refused, whichever launched the other (T399)", () => {
    const f = project(["parent", "child"])
    f.start("parent", "ses_PI")
    f.start("child", "ses_CLAUDE")
    const claims = (slug: string) => f.ledger(slug).filter((l) => l.type === "claim").length
    const pi = { CLEO_HOOK_PROVIDER: "", PI_CODING_AGENT: "true", PI_SESSION_ID: "ses_PI" }
    for (const over of [{ CLAUDE_CODE_SESSION_ID: "ses_CLAUDE" }, { CODEX_THREAD_ID: "ses_CLAUDE" }, { CLAUDE_CODE_SESSION_ID: "ses_CLAUDE", PI_SESSION_ID: "" }] as Record<string, string>[]) {
      const r = f.bin(["claim", "--summary", "nested", "--evidence", "C1=ok"], { ...pi, ...over })
      expect(r.code, JSON.stringify(over)).toBe(1)
      expect(r.stderr).toContain("ambiguous harness session")
      expect(r.stderr).toContain("--session")
      expect([claims("parent"), claims("child")]).toEqual([0, 0])
    }
    expect(f.bin(["claim", "--summary", "named", "--evidence", "C1=ok", "--session", "ses_CLAUDE"], { ...pi, CLAUDE_CODE_SESSION_ID: "ses_CLAUDE" }).code).toBe(0)
    expect([claims("parent"), claims("child")]).toEqual([0, 1])
    expect(f.bin(["claim", "--summary", "pi", "--evidence", "C1=ok"], pi).code).toBe(0)
    expect([claims("parent"), claims("child")]).toEqual([1, 1])
  })

  test.skipIf(!BUN)("an agent inside T3 Code starts and claims by its own session id, not the inherited thread id (T399)", () => {
    for (const key of ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"]) {
      const f = project(["mine", "threads"])
      const env = { CLEO_HOOK_PROVIDER: "", T3CODE_THREAD_ID: "thread_1", [key]: "ses_INNER" }
      expect(f.start("mine", "ses_INNER", env).harness).toBe("unknown") // its first Stop names it; t3code would refuse the start
      f.start("threads", "thread_1")
      const r = f.bin(["claim", "--summary", "inner", "--evidence", "C1=ok"], env)
      expect(r.code, r.stderr).toBe(0)
      expect(f.ledger("mine").some((l) => l.type === "claim")).toBe(true)
      expect(f.ledger("threads").some((l) => l.type === "claim")).toBe(false)
    }
  })

  test.skipIf(!BUN)("both CLAUDE_CODE_SESSION_ID and CODEX_THREAD_ID set: the declared Codex claim lands on its Codex run, the declared Claude claim on its Claude run, and an undeclared environment refuses with the fix", () => {
    const f = project(["alpha", "beta"])
    f.start("alpha", "ses_A")
    f.start("beta", "ses_B")
    const both = { CLAUDE_CODE_SESSION_ID: "ses_A", CODEX_THREAD_ID: "ses_B" }
    // both set, no harness declared: refuse as ambiguous, name the variables and the fix, and write nothing
    const ambiguous = f.bin(["claim", "--summary", "which?", "--evidence", "C1=ok"], { ...both, CLEO_HOOK_PROVIDER: "" })
    expect(ambiguous.code).toBe(1)
    expect(ambiguous.stderr).toContain("ambiguous harness session")
    expect(ambiguous.stderr).toContain("CLAUDE_CODE_SESSION_ID")
    expect(ambiguous.stderr).toContain("CODEX_THREAD_ID")
    expect(ambiguous.stderr).toContain("--session <harness session id>")
    expect(ambiguous.stderr).toContain("CLEO_HOOK_PROVIDER")
    expect(f.run("alpha").claim).toBeUndefined()
    expect(f.run("beta").claim).toBeUndefined()
    // declared Codex (a Codex launched from a Claude Code shell): CODEX_THREAD_ID wins, beta is claimed, alpha untouched
    const codex = f.bin(["claim", "--summary", "beta work", "--evidence", "C1=ok"], { ...both, CLEO_HOOK_PROVIDER: "codex" })
    expect(codex.code).toBe(0)
    expect(JSON.parse(codex.stdout)).toMatchObject({ ok: true, slug: "beta" })
    expect(f.run("beta").claim?.summary).toBe("beta work")
    expect(f.run("alpha").claim).toBeUndefined()
    // declared Claude Code with both set: CLAUDE_CODE_SESSION_ID wins; alpha is claimed and beta's claim is not replaced
    const claude = f.bin(["claim", "--summary", "alpha work", "--evidence", "C1=ok"], { ...both, CLEO_HOOK_PROVIDER: "claude-code" })
    expect(claude.code).toBe(0)
    expect(JSON.parse(claude.stdout)).toMatchObject({ ok: true, slug: "alpha" })
    expect(f.run("alpha").claim?.summary).toBe("alpha work")
    expect(f.run("beta").claim?.summary).toBe("beta work")
    // explicit --session still wins over the environment
    const explicit = f.bin(["claim", "--summary", "explicit beta", "--evidence", "C1=ok", "--session", "ses_B"], { ...both, CLEO_HOOK_PROVIDER: "claude-code" })
    expect(explicit.code).toBe(0)
    expect(JSON.parse(explicit.stdout)).toMatchObject({ ok: true, slug: "beta" })
    expect(f.run("beta").claim?.summary).toBe("explicit beta")
    expect(f.run("alpha").claim?.summary).toBe("alpha work")

    // a claim under CLEO_HOOK_PROVIDER=kimi (no harness session of its own) must not land on the only live run when
    // it is bound to another session; it refuses and names the fix
    const k = project(["alpha"])
    k.start("alpha", "ses_A")
    const kimi = k.bin(["claim", "--summary", "kimi claim", "--evidence", "C1=ok"], { CLEO_HOOK_PROVIDER: "kimi" })
    expect(kimi.code).toBe(1)
    expect(kimi.stderr).toContain("CLEO_HOOK_PROVIDER=kimi")
    expect(kimi.stderr).toContain("bound to another session (ses_A)")
    expect(kimi.stderr).toContain("--session <harness session id>")
    expect(k.run("alpha").claim).toBeUndefined()

    // T348: a declared harness whose own session variable is unset must not claim the only live run bound to another
    // session just because another harness's session variable is in the environment
    const c = project(["alpha"])
    c.start("alpha", "ses_A")
    const codexOnlyClaude = c.bin(["claim", "--summary", "codex claim", "--evidence", "C1=ok"], { CLEO_HOOK_PROVIDER: "codex", CLAUDE_CODE_SESSION_ID: "ses_outer" })
    expect(codexOnlyClaude.code).toBe(1)
    expect(codexOnlyClaude.stderr).toContain("CLEO_HOOK_PROVIDER=codex")
    expect(codexOnlyClaude.stderr).toContain("bound to another session (ses_A)")
    expect(codexOnlyClaude.stderr).toContain("CODEX_THREAD_ID")
    expect(codexOnlyClaude.stderr).toContain("--session <harness session id>")
    expect(c.run("alpha").claim).toBeUndefined()
    const claudeOnlyCodex = c.bin(["claim", "--summary", "claude claim", "--evidence", "C1=ok"], { CLEO_HOOK_PROVIDER: "claude-code", CODEX_THREAD_ID: "ses_outer" })
    expect(claudeOnlyCodex.code).toBe(1)
    expect(claudeOnlyCodex.stderr).toContain("CLEO_HOOK_PROVIDER=claude")
    expect(claudeOnlyCodex.stderr).toContain("bound to another session (ses_A)")
    expect(claudeOnlyCodex.stderr).toContain("CLAUDE_CODE_SESSION_ID")
    expect(claudeOnlyCodex.stderr).toContain("--session <harness session id>")
    expect(c.run("alpha").claim).toBeUndefined()
  }, 90_000)
})

describe("cleo-goal progress on the built CLI (T366)", () => {
  test("T449: the Stop command advances only the bound plan and preserves the checks", () => {
    const f = project(["alpha", "beta"], "built")
    writeFileSync(f.store.contractPath("alpha"), `${goalText("alpha")}  - {id: S2, title: review, proves: [C1], depends_on: [S1]}\n`)
    f.start("alpha", "ses_A")
    f.start("beta", "ses_B")
    const env = { CLAUDE_CODE_SESSION_ID: "ses_A" }
    const reason = JSON.parse(f.bin(["tick"], env, STOP_A).stdout).reason
    expect(reason).toContain("ocg progress --summary")
    expect(reason).toContain("--step <id> --done")
    const before = f.run("alpha")
    const other = f.run("beta")
    const report = (...flags: string[]) => f.bin(["progress", "--summary", "Wrote proof", ...flags], env)
    for (const bad of [["--done"], ["--step"], ["--step", "S1", "--step", "S2"], ["--step", "S1", "--done", "--done"]]) {
      expect(report(...bad).code).toBe(2)
    }
    const unknown = report("--step", "S99", "--done")
    expect(unknown.code).toBe(1)
    expect(unknown.stderr).toContain("unknown plan step S99")
    expect(report("--step", "S99").code).toBe(1)
    expect(f.run("alpha")).toEqual(before)
    expect(report("--done", "--step", "S1", "--next", "Review").code).toBe(0)
    const status = JSON.parse(f.bin(["status", "--json", "--full", "alpha"]).stdout)
    expect(status.steps).toMatchObject([{ id: "S1", status: "done" }, { id: "S2", status: "active" }])
    expect(status.progress).toMatchObject({ note: "Wrote proof", next: "Review" })
    expect(report("--step", "S2").code).toBe(0)
    expect(f.run("alpha").steps).toEqual({ S1: "done", S2: "active" })
    expect(f.run("alpha").criteria).toEqual(before.criteria)
    expect(f.run("beta")).toEqual(other)
  }, 60_000)

  test("T456: claim, progress and block of another session leave the only unbound run byte for byte the same, and name takeover", () => {
    const f = project(["alpha"], "built")
    f.start("alpha", "ses_A")
    const store = new Store(f.root)
    const { bound: _bound, ...unbound } = f.run("alpha")
    expect(store.writeRun(unbound).written).toBe(true)
    const bytes = () => ["run.json", "ledger.jsonl"].map((name) => readFileSync(join(store.dir("alpha"), name), "utf8"))
    const before = bytes()
    for (const args of [["claim", "--summary", "not mine", "--evidence", "C1=ok"], ["progress", "--summary", "not mine"], ["block", "--key", "k", "--reason", "not mine"]]) {
      const r = f.bin(args, { CLAUDE_CODE_SESSION_ID: "ses_B" })
      expect(r.code, args[0]).toBe(1)
      expect(r.stderr, args[0]).toContain("alpha (ses_A)")
      expect(r.stderr, args[0]).toContain("cleo-goal takeover <slug>")
      expect(bytes(), args[0]).toEqual(before)
    }
    // After a resume under a new id nobody drives the goal; status says whose it is and how to go on.
    for (const args of [["status", "--json", "--full", "alpha"], ["status", "--json", "alpha"]])
      expect(JSON.parse(f.bin(args).stdout).session, args.join(" ")).toEqual({ sessionID: "ses_A", note: expect.stringContaining("cleo-goal takeover alpha") })
    const own = f.bin(["progress", "--summary", "mine"], { CLAUDE_CODE_SESSION_ID: "ses_A" })
    expect(own.code, own.stderr).toBe(0)
  }, 60_000)

  test("uses the claim binding and leaves both runs untouched on ambiguous, foreign or held sessions", () => {
    const f = project(["alpha", "beta"], "built")
    f.start("alpha", "ses_A")
    f.start("beta", "ses_B")
    const both = { CLAUDE_CODE_SESSION_ID: "ses_A", CODEX_THREAD_ID: "ses_B" }
    const args = ["progress", "--summary", "Checked receipt 45"]
    const snapshot = () => ["alpha", "beta"].map((slug) => [f.run(slug), f.ledger(slug)])
    const before = snapshot()
    for (const bad of [["progress", "--summary", " "], [...args, "--session"], [...args, "--session=ses_A", "--session", "ses_B"]]) {
      expect(f.bin(bad, { CLAUDE_CODE_SESSION_ID: "ses_A" }).code).toBe(2)
    }
    const ambiguous = f.bin(args, { ...both, CLEO_HOOK_PROVIDER: "" })
    expect(ambiguous.code).toBe(1)
    expect(ambiguous.stderr).toContain("--session")
    expect(f.bin([...args, "--session", "ses_C"], both).code).toBe(1)
    expect(snapshot()).toEqual(before)

    const codex = f.bin(args, { ...both, CLEO_HOOK_PROVIDER: "codex" })
    expect(codex.code, codex.stderr).toBe(0)
    expect(f.run("beta").progress).toEqual({ note: "Checked receipt 45", at: expect.any(Number), turn: 0 })
    expect(snapshot()[0]).toEqual(before[0])
    // An explicit session overrides the declared provider's environment.
    const note = "x".repeat(400)
    const next = "y".repeat(400)
    const explicit = f.bin(["progress", "--summary", note + "tail", "--next", next + "end", "--session", "ses_A"], { ...both, CLEO_HOOK_PROVIDER: "codex" })
    expect(explicit.code, explicit.stderr).toBe(0)
    expect(f.run("alpha").progress).toMatchObject({ note, next })
    expect(f.ledger("alpha").at(-1)).toMatchObject({ type: "progress", note, next })
    expect(f.ledger("beta").filter((e) => e.type === "progress")).toHaveLength(1)

    const store = new Store(f.root)
    for (const status of ["budget_limited", "verifying"] as const) {
      const now = Date.now()
      const next = { ...f.run("alpha"), status, ...(status === "verifying" ? { verifyTick: { token: "tok-live", at: now, pid: process.pid, deadlineAt: now + 60_000 } } : {}) }
      expect(store.writeRun(next).written).toBe(true)
      const held = snapshot()
      const refused = f.bin(["progress", "--summary", "Resume it", "--session", "ses_A"])
      expect(refused.code).toBe(1)
      expect(refused.stderr).toContain(status)
      expect(snapshot()).toEqual(held)
      if (status === "verifying") {
        // T373: claim is refused while a live verifying tick exists, with the same reason, leaving the verdict in flight untouched.
        const refusedClaim = f.bin(["claim", "--summary", "late claim", "--evidence", "C1=ok", "--session", "ses_A"])
        expect(refusedClaim.code).toBe(1)
        expect(refusedClaim.stderr).toContain("the goal is verifying; wait for its verdict")
        expect(snapshot()).toEqual(held)
        expect(f.run("alpha").claim).toBeUndefined()
      }
    }
  }, 60_000)

  test("claim refuses an engine verifying run or an unproven verifying run, and allows only a tick marker that is provably gone (T373 round 3)", () => {
    const f = project(["alpha"], "built")
    f.start("alpha", "ses_A")
    const store = new Store(f.root)
    const snapshot = () => [f.run("alpha"), f.ledger("alpha")]
    // Engine verification: verify-start by "engine", no tick marker.
    const now = Date.now()
    expect(store.writeRun({ ...f.run("alpha"), status: "verifying", verifyTick: undefined }).written).toBe(true)
    store.ledger("alpha", { type: "verify-start", source: "owner", turn: 0, by: "engine" })
    const engineHeld = snapshot()
    const engineClaim = f.bin(["claim", "--summary", "late claim", "--evidence", "C1=ok", "--session", "ses_A"])
    expect(engineClaim.code).toBe(1)
    expect(engineClaim.stderr).toContain("the goal is verifying; wait for its verdict")
    expect(snapshot()).toEqual(engineHeld)
    expect(f.run("alpha").claim).toBeUndefined()

    // Unproven verifying: no marker and no verify-start at all.
    expect(store.writeRun({ ...f.run("alpha"), status: "verifying", verifyTick: undefined }).written).toBe(true)
    const bareHeld = snapshot()
    const bareClaim = f.bin(["claim", "--summary", "late claim", "--evidence", "C1=ok", "--session", "ses_A"])
    expect(bareClaim.code).toBe(1)
    expect(bareClaim.stderr).toContain("the goal is verifying; wait for its verdict")
    expect(snapshot()).toEqual(bareHeld)

    // A dead tick marker is the T249 recovery case: its claim is allowed.
    expect(store.writeRun({ ...f.run("alpha"), status: "verifying", verifyTick: { token: "tok-dead", at: now, pid: 2_147_483_647, deadlineAt: now + 60_000 } }).written).toBe(true)
    const deadClaim = f.bin(["claim", "--summary", "claimed after the kill", "--evidence", "C1=ok", "--session", "ses_A"])
    expect(deadClaim.code, deadClaim.stderr).toBe(0)
    expect(f.run("alpha").claim?.summary).toBe("claimed after the kill")
  }, 60_000)

  test("under an unset CLEO_HOOK_PROVIDER, KIMI_CODE_SESSION_ID beside an inherited Claude or Codex id is refused as ambiguous naming --session (T373)", () => {
    const f = project(["alpha", "beta"], "built")
    f.start("alpha", "ses_A")
    f.start("beta", "ses_B")
    const snapshot = () => ["alpha", "beta"].map((slug) => [f.run(slug), f.ledger(slug)])
    const before = snapshot()
    const combos = [
      { KIMI_CODE_SESSION_ID: "ses_kimi", CLAUDE_CODE_SESSION_ID: "ses_A", CODEX_THREAD_ID: "" },
      { KIMI_CODE_SESSION_ID: "ses_kimi", CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "ses_B" },
    ]
    for (const combo of combos) {
      for (const args of [["claim", "--summary", "wrong run", "--evidence", "C1=ok"], ["progress", "--summary", "wrong run"]]) {
        const r = f.bin(args, { CLEO_HOOK_PROVIDER: "", ...combo })
        expect(r.code, args.join(" ")).toBe(1)
        expect(r.stderr).toContain("ambiguous harness session")
        expect(r.stderr).toContain("KIMI_CODE_SESSION_ID")
        expect(r.stderr).toContain("--session")
        expect(r.stderr).toContain(combo.CLAUDE_CODE_SESSION_ID ? "CLAUDE_CODE_SESSION_ID" : "CODEX_THREAD_ID")
      }
    }
    expect(snapshot()).toEqual(before)
    expect(f.run("alpha").claim).toBeUndefined()
    expect(f.run("beta").claim).toBeUndefined()
  }, 60_000)

  for (const mode of ["bin", "in-process"]) test(`${mode} Stop counts a progress report exactly once without an edit or transcript`, async () => {
    const f = project(["alpha"], "built")
    f.start("alpha", "ses_A")
    const stop = async () => {
      if (mode === "in-process") {
        const { tick } = await import("../../dist/tick.js")
        return tick(STOP_A, { projectRoot: f.root, env: f.env })
      }
      const result = f.bin(["tick"], {}, STOP_A)
      expect(result.code, result.stderr).toBe(0)
      return result.stdout
    }
    // Establish the git fingerprint before measuring progress on an unchanged checkout.
    expect(JSON.parse(await stop()).decision).toBe("block")
    const { turn, steps, criteria } = f.run("alpha")
    const note = "STOP. Waiting for QA."
    const next = "Check receipt 45 before deployment."
    const result = f.bin(["progress", "--summary", note, "--next", next, "--session", "ses_A"], { CLEO_HOOK_PROVIDER: "kimi" })
    expect(result.code, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, slug: "alpha" })
    const saved = f.run("alpha")
    expect(saved.progress).toEqual({ turn, note, next, at: expect.any(Number) })
    expect(saved.turnFacts.progressRecorded).toBe(true)
    expect(saved.claim).toBeUndefined()
    expect(saved).toMatchObject({ turn, steps, criteria, status: "running" })
    expect(f.ledger("alpha").at(-1)).toMatchObject({ type: "progress", turn, note, next, done: false })

    for (const progress of [true, false]) {
      expect(JSON.parse(await stop()).decision).toBe("block")
      const after = f.run("alpha")
      expect(after.progress).toEqual(saved.progress)
      expect(after.counters.noProgress).toBe(progress ? 0 : 1)
      expect(f.ledger("alpha").filter((e) => e.type === "turn").at(-1)).toMatchObject({ changed: false, progress })
    }
    expect(f.ledger("alpha").filter((e) => e.type === "progress")).toHaveLength(1)
  }, 60_000)
})

describe("ocg progress while verifying and on held goals (T372 AC1)", () => {
  test("stays refused while verifying with the README reason and leaves run.json and the ledger byte-identical; needs_review records without reviving; held goals stay refused and unchanged", () => {
    const f = project(["alpha"], "built")
    f.start("alpha", "ses_A")
    const readme = readFileSync(join(import.meta.dir, "..", "..", "README.md"), "utf8")
    expect(readme).toContain("stays refused while a goal is `verifying`")
    expect(readme).toContain("bumps its revision")
    expect(readme).toContain("verdict write would be refused as stale")
    expect(readme).toContain("losing the verdict in flight")
    const store = new Store(f.root)
    const bytes = () => [readFileSync(join(f.store.dir("alpha"), "run.json"), "utf8"), f.ledger("alpha")]

    // Verifying: the verifying tick owns the verdict; a separate CLI write would bump the revision and lose it.
    expect(store.writeRun({ ...f.run("alpha"), status: "verifying", verifyTick: { token: "tick-token", at: Date.now(), pid: process.pid, deadlineAt: Date.now() + 60_000 } }).written).toBe(true)
    const verifying = bytes()
    const refused = f.bin(["progress", "--summary", "during verification", "--session", "ses_A"])
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain("verifying")
    expect(bytes()).toEqual(verifying)
    expect(f.run("alpha").claim).toBeUndefined()

    // Held goals are refused and not revived; a needs_review goal records a note exactly as goal_progress does and stays needs_review.
    for (const status of ["paused", "blocked", "budget_limited", "backstop_limited"] as const) {
      expect(store.writeRun({ ...f.run("alpha"), status }).written).toBe(true)
      const held = bytes()
      const refusedHeld = f.bin(["progress", "--summary", "resume it", "--session", "ses_A"])
      expect(refusedHeld.code, status).toBe(1)
      expect(refusedHeld.stderr).toContain(status)
      expect(bytes(), status).toEqual(held)
    }
    expect(store.writeRun({ ...f.run("alpha"), status: "needs_review", reason: "C1 flagged" }).written).toBe(true)
    const note = f.bin(["progress", "--summary", "still flagged, reviewed files", "--next", "owner answer", "--session", "ses_A"])
    expect(note.code, note.stderr).toBe(0)
    const saved = f.run("alpha")
    expect(saved.status).toBe("needs_review")
    expect(saved.progress).toMatchObject({ note: "still flagged, reviewed files", next: "owner answer" })
    expect(saved.claim).toBeUndefined()
    expect(f.ledger("alpha").at(-1)).toMatchObject({ type: "progress", note: "still flagged, reviewed files" })
  }, 60_000)
})

describe("ocg claim and progress under CLEO_HOOK_PROVIDER=kimi resolve KIMI_CODE_SESSION_ID (T372 AC2)", () => {
  test("a bare progress and claim land on the run bound to the Kimi Bash session; ambiguous ownership is refused naming --session and writes nothing", () => {
    const f = project(["alpha"], "built")
    // CLEO starts the goal for the session; the run is then driven on Kimi (Kimi cannot start a goal needing continuation itself).
    f.start("alpha", "ses_A")
    const store = new Store(f.root)
    const started = f.run("alpha")
    expect(store.writeRun({ ...started, harness: { name: "kimi", version: null, capabilities: ["transcript"] }, bound: { harness: "kimi", sessionID: "ses_A", at: started.bound?.at ?? Date.now() } }).written).toBe(true)
    expect(f.run("alpha").bound).toMatchObject({ harness: "kimi", sessionID: "ses_A" })

    const progress = f.bin(["progress", "--summary", "Kimi report", "--next", "Kimi next"], { CLEO_HOOK_PROVIDER: "kimi", KIMI_CODE_SESSION_ID: "ses_A" })
    expect(progress.code, progress.stderr).toBe(0)
    expect(JSON.parse(progress.stdout)).toMatchObject({ ok: true, slug: "alpha" })
    expect(f.run("alpha").progress).toMatchObject({ note: "Kimi report", next: "Kimi next" })
    expect(f.run("alpha").claim).toBeUndefined()
    expect(f.ledger("alpha").at(-1)).toMatchObject({ type: "progress", note: "Kimi report" })

    const claim = f.bin(["claim", "--summary", "Kimi claim", "--evidence", "C1=ok"], { CLEO_HOOK_PROVIDER: "kimi", KIMI_CODE_SESSION_ID: "ses_A" })
    expect(claim.code, claim.stderr).toBe(0)
    expect(JSON.parse(claim.stdout)).toMatchObject({ ok: true, slug: "alpha" })
    expect(f.run("alpha").claim?.summary).toBe("Kimi claim")

    // Without the Kimi env session the bare command still refuses a run bound elsewhere and names --session.
    const noEnv = f.bin(["progress", "--summary", "no session"], { CLEO_HOOK_PROVIDER: "kimi" })
    expect(noEnv.code).toBe(1)
    expect(noEnv.stderr).toContain("CLEO_HOOK_PROVIDER=kimi")
    expect(noEnv.stderr).toContain("--session <harness session id>")

    // Ambiguous ownership across two live goals: no Kimi env session, and a Kimi env session that names no live goal.
    const g = project(["alpha", "beta"], "built")
    g.start("alpha", "ses_A")
    g.start("beta", "ses_B")
    const snapshot = () => ["alpha", "beta"].map((slug) => [g.run(slug), g.ledger(slug)])
    const before = snapshot()
    const several = g.bin(["progress", "--summary", "which one"], { CLEO_HOOK_PROVIDER: "kimi" })
    expect(several.code).toBe(1)
    expect(several.stderr).toContain("several live goals here (alpha, beta)")
    expect(several.stderr).toContain("--session <harness session id>")
    const foreign = g.bin(["progress", "--summary", "which one"], { CLEO_HOOK_PROVIDER: "kimi", KIMI_CODE_SESSION_ID: "ses_C" })
    expect(foreign.code).toBe(1)
    expect(foreign.stderr).toContain("bound to another session")
    expect(foreign.stderr).toContain("--session <harness session id>")
    const ambiguousClaim = g.bin(["claim", "--summary", "which one", "--evidence", "C1=ok"], { CLEO_HOOK_PROVIDER: "kimi" })
    expect(ambiguousClaim.code).toBe(1)
    expect(ambiguousClaim.stderr).toContain("--session <harness session id>")
    expect(snapshot()).toEqual(before)

    // The Kimi session variable picks only its own run.
    const chosen = g.bin(["progress", "--summary", "beta only"], { CLEO_HOOK_PROVIDER: "kimi", KIMI_CODE_SESSION_ID: "ses_B" })
    expect(chosen.code, chosen.stderr).toBe(0)
    expect(g.run("beta").progress).toMatchObject({ note: "beta only" })
    expect(g.run("alpha").progress).toBeUndefined()
  }, 90_000)
})

describe("a bound run whose session never stops is visible in status and the ledger, and its owner can rebind it (T345 AC3)", () => {
  test.skipIf(!BUN)("ocg start --session ses_A with no Stop from ses_A: status and ledger name the bound session and the unseen Stop; the owner's /goal rebind to ses_B lets its Stop drive it; status then counts the Stop", async () => {
    const f = project(["alpha"])
    expect(f.start("alpha", "ses_A")).toMatchObject({ ok: true, slug: "alpha", sessionID: "ses_A", harness: "claude" })
    const started = f.ledger("alpha")
    expect(started.find((e) => e.type === "start")).toMatchObject({ sessionID: "ses_A", boundSessionID: "ses_A", boundHarness: "claude" })

    // ocg status (live and by slug) names the bound session and that no Stop from it has arrived
    for (const args of [["status", "--json"], ["status", "--json", "alpha"]]) {
      const s = f.bin(args)
      expect(s.code, args.join(" ")).toBe(0)
      const json = JSON.parse(s.stdout)
      expect(json.bound).toMatchObject({ harness: "claude", sessionID: "ses_A", stops: 0, seen: false })
      // T421: this project has no Stop dispatcher, so the note says that too.
      expect(json.bound.note).toStartWith("bound to harness session ses_A; no Stop from it has arrived; the Stop dispatcher is missing")
      expect(json.stopHook).toMatchObject({ state: "missing", fix: "cleo goal install --harness claude" })
    }

    // another session's Stop does not drive it (no goal), and the ledger records the unseen bound session once
    const foreign = f.bin(["tick"], {}, STOP_B)
    expect(foreign.code).toBe(0)
    expect(foreign.stdout).toBe("")
    expect(f.run("alpha").turn).toBe(0)
    expect(f.run("alpha").bound).toMatchObject({ sessionID: "ses_A" })
    const unseen = f.ledger("alpha").filter((e) => e.type === "bound-unseen")
    expect(unseen).toHaveLength(1)
    expect(unseen[0]).toMatchObject({ type: "bound-unseen", boundSessionID: "ses_A", boundAt: expect.any(Number), fromSessionID: "ses_B", turn: 0 })
    expect(String(unseen[0]!.text)).toContain("bound to harness session ses_A")
    expect(String(unseen[0]!.text)).toContain("no Stop from it has arrived")
    // a Stop from another foreign session is not logged again: one bound-unseen line per binding
    f.bin(["tick"], {}, STOP_C)
    expect(f.ledger("alpha").filter((e) => e.type === "bound-unseen")).toHaveLength(1)

    // the owner's typed command /goal rebind alpha ses_B resolves to this goal and the new session
    expect(directGoalCommand("rebind alpha ses_B", ["alpha"])).toBe(true)
    expect(directGoalCommand("rebind ses_B", ["alpha"])).toBe(false)
    const target = resolveOwnerTarget({ action: "rebind", arg: "alpha ses_B", live: [f.run("alpha")], owned: new Set(), known: new Set(["alpha"]) })
    expect(target).toMatchObject({ arg: "ses_B", state: { slug: "alpha" } })
    if (!("state" in target)) throw new Error("owner target not resolved")
    expect(ownerCan({ ...target.state, status: "verifying" }, "rebind")).toContain("wait for its verdict")
    expect(ownerCan({ ...target.state, status: "complete" }, "rebind")).toContain("finished run")
    // the owner action moves the binding and writes the rebound ledger line
    const store = new Store(f.root)
    const host = {
      persist(state: RunState, options?: { announce?: Array<Record<string, unknown>> }) {
        const w = store.writeRun(state)
        if (w.written) for (const e of options?.announce ?? []) store.ledger(state.slug, e as any)
        return w
      },
      async transcript() {},
    } as unknown as OwnerActionHost
    const state = store.readRun("alpha")!
    const noSession = await applyOwnerAction(host, { sessionID: "ses_owner", action: "rebind", arg: "", state, contract: undefined })
    expect(noSession.ok).toBe(false)
    expect(noSession.message).toContain("Usage: /goal rebind <slug> <harness session id>")
    const rebound = await applyOwnerAction(host, { sessionID: "ses_owner", action: "rebind", arg: target.arg, state, contract: undefined })
    expect(rebound.ok).toBe(true)
    expect(rebound.message).toContain("rebound to harness session ses_B (was ses_A)")
    expect(f.run("alpha").bound).toMatchObject({ sessionID: "ses_B", harness: "claude" })
    expect(f.ledger("alpha").findLast((e) => e.type === "rebound")).toMatchObject({ type: "rebound", fromSessionID: "ses_A", toSessionID: "ses_B", by: "owner", actorSessionID: "ses_owner", source: "owner-command" })
    const afterRebind = JSON.parse(f.bin(["status", "--json", "alpha"]).stdout)
    expect(afterRebind.bound).toMatchObject({ sessionID: "ses_B", stops: 0, seen: false })
    expect(afterRebind.bound.note).toStartWith("bound to harness session ses_B; no Stop from it has arrived; the Stop dispatcher is missing")

    // now ses_B's Stop drives it; the turn is attributed to the bound session and status counts it
    const driven = f.bin(["tick"], {}, STOP_B)
    expect(driven.code).toBe(0)
    expect(JSON.parse(driven.stdout.trim()).decision).toBe("block")
    expect(f.run("alpha").turn).toBe(1)
    expect(f.ledger("alpha").find((e) => e.type === "turn")).toMatchObject({ type: "turn", kind: "tick", boundSessionID: "ses_B" })
    const seenStatus = JSON.parse(f.bin(["status", "--json", "alpha"]).stdout)
    expect(seenStatus.bound).toMatchObject({ sessionID: "ses_B", stops: 1, seen: true })
    expect(seenStatus.bound.note).toBe("bound to harness session ses_B; 1 Stop arrived")

    // the old session's Stop is now no goal for it and leaves the run untouched
    const stale = f.bin(["tick"], {}, STOP_A)
    expect(stale.stdout).toBe("")
    expect(f.run("alpha").turn).toBe(1)

    // T345 review: rebind after turns: the new binding starts unseen (status counts only tagged turns since the rebind),
    // and a foreign Stop writes a new bound-unseen line for the new binding; untagged pre-T345 turns never count.
    const afterTurn = store.readRun("alpha")!
    const again = await applyOwnerAction(host, { sessionID: "ses_owner", action: "rebind", arg: "ses_C", state: afterTurn, contract: undefined })
    expect(again.ok).toBe(true)
    const statusC = JSON.parse(f.bin(["status", "--json", "alpha"]).stdout)
    expect(statusC.bound).toMatchObject({ sessionID: "ses_C", stops: 0, seen: false })
    expect(statusC.bound.note).toStartWith("bound to harness session ses_C; no Stop from it has arrived; the Stop dispatcher is missing")
    f.bin(["tick"], {}, STOP_A)
    const unseenAfter = f.ledger("alpha").filter((e) => e.type === "bound-unseen")
    expect(unseenAfter).toHaveLength(2)
    expect(unseenAfter[1]).toMatchObject({ boundSessionID: "ses_C", boundAt: expect.any(Number), fromSessionID: "ses_A" })
    // only turns tagged with ses_C count; a pre-T345 untagged turn is not a Stop of the new binding
    const untagged = [...(f.ledger("alpha") as unknown as Array<Record<string, unknown>>), { type: "turn", turn: 2, kind: "tick" }]
    expect(boundStatusOf(f.run("alpha"), untagged as any)).toMatchObject({ sessionID: "ses_C", stops: 0, seen: false })
  }, 90_000)

  test("rebind refuses an OpenCode-driven goal and changes nothing (T348)", async () => {
    const f = project(["alpha"])
    f.start("alpha", "ses_A")
    const state = { ...f.run("alpha"), harness: { name: "opencode" as const, version: "2.0.22", capabilities: null } }
    const host = {
      persist: () => {
        throw new Error("an OpenCode-driven goal must not be persisted by a rebind")
      },
      transcript: async () => {},
    } as unknown as OwnerActionHost
    const refused = await applyOwnerAction(host, { sessionID: "ses_owner", action: "rebind", arg: "ses_B", state, contract: undefined })
    expect(refused.ok).toBe(false)
    expect(refused.message).toContain("driven by OpenCode")
    expect(refused.message).toContain("tick")
    expect(refused.message).toContain("Nothing changed")
    expect(state.bound).toMatchObject({ sessionID: "ses_A" })
  })

  test("rebinding to a harness whose Stop cannot continue a goal (kimi) says so instead of claiming its Stops drive the run (T357)", async () => {
    const f = project(["alpha"])
    f.start("alpha", "ses_A")
    const store = new Store(f.root)
    const host = {
      persist(state: RunState, options?: { announce?: Array<Record<string, unknown>> }) {
        const w = store.writeRun(state)
        if (w.written) for (const e of options?.announce ?? []) store.ledger(state.slug, e as any)
        return w
      },
      async transcript() {},
    } as unknown as OwnerActionHost
    const state = store.readRun("alpha")!
    const rebound = await applyOwnerAction(host, { sessionID: "ses_owner", action: "rebind", arg: "ses_B kimi", state, contract: undefined })
    expect(rebound.ok).toBe(true)
    expect(rebound.message).toContain("rebound to harness session ses_B on kimi")
    expect(rebound.message).toContain("kimi cannot continue a goal")
    expect(rebound.message).toContain("Kimi Code's Stop hook can only re-trigger once")
    expect(rebound.message).toContain("its Stops will not drive the run")
    expect(rebound.message).not.toContain("its Stops now drive the run")
    expect(store.readRun("alpha")!.bound).toMatchObject({ sessionID: "ses_B", harness: "kimi" })
    expect(store.readRun("alpha")!.harness?.name).toBe("kimi")
  })

  test("a refused stale write during rebind is reported and leaves the binding unchanged (T345 review)", async () => {
    const f = project(["alpha"])
    f.start("alpha", "ses_A")
    const state = f.run("alpha")
    const host = {
      persist: () => ({ written: false, reason: "stale", mine: { revision: 1 }, disk: { revision: 2 } }),
      transcript: async () => {},
    } as unknown as OwnerActionHost
    const refused = await applyOwnerAction(host, { sessionID: "ses_owner", action: "rebind", arg: "ses_B", state, contract: undefined })
    expect(refused.ok).toBe(false)
    expect(refused.message).toContain("Could not rebind")
    expect(refused.message).toContain("generation 2 is on disk")
    expect(refused.message).toContain("Nothing was changed")
    expect(state.bound).toMatchObject({ sessionID: "ses_A" })
  })
})
