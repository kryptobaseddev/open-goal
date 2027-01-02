import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// T213 — a goal starts through the runtime, on a harness that is not OpenCode,
// and never by a run record written by hand. Everything here goes through the
// real process boundary, as the dispatcher and an agent would: the bin's start,
// its claim, and a Stop tick.

const BIN = join(import.meta.dir, "..", "..", "cli", "ocg.ts")
// The published bin is dist/cli.js on plain Node; drive the same goal through it.
const DIST = join(import.meta.dir, "..", "..", "dist", "cli.js")
const RUNNERS: Array<[string, string[]]> = [["bun source", ["bun", BIN]], ...(Bun.which("node") ? ([["node dist/cli.js", ["node", DIST]]] as Array<[string, string[]]>) : [])]
let runner: string[] = RUNNERS[0]![1]
const SLUG = "driven"
const GOAL = `schema: goal/v1
id: ${SLUG}
title: a goal driven by another harness
intent:
  verbatim: "make proof.txt exist"
outcome: proof.txt exists and states the status
non_goals: [Touching anything else]
criteria:
  - id: C1
    statement: proof.txt SHALL exist
    check: {kind: file, path: proof.txt}
  - id: C2
    statement: proof.txt SHALL contain the marker
    check: {kind: contains, path: proof.txt, text: "status: ok"}
verification: {mode: host}
`
// The same goal with one criterion only the owner can prove.
const GOAL_WITH_HUMAN = GOAL.replace('check: {kind: contains, path: proof.txt, text: "status: ok"}', 'check: {kind: human, ask: "Did the owner review proof.txt?"}')

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

/** T345: the harness session variables of the process running this test are not inherited by the goal under test (the
 * tick-killed test clears the same three): run from inside Claude Code, CLAUDE_CODE_SESSION_ID would otherwise name a
 * session the run is not bound to on its claim. */
function envWithoutSession(extra: Record<string, string> = {}): Record<string, string> {
  const env = { ...(process.env as Record<string, string>) }
  // The calling shell's CLEO session and agent would become the start's parent and provenance; a test names its own.
  for (const key of ["CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "CODEX_THREAD_ID", "CLEO_SESSION_ID", "CLEO_AGENT_ID"]) delete env[key]
  return { ...env, ...extra }
}

/** A real project holding only a contract: no run record, as a goal waits before its start. */
function project(goal: string, slug = SLUG) {
  const root = mkdtempSync(join(tmpdir(), "ocg-start-"))
  dirs.push(root)
  const goalDir = join(root, ".opencode", "goals", slug)
  mkdirSync(goalDir, { recursive: true })
  writeFileSync(join(goalDir, "goal.yaml"), goal)
  writeFileSync(join(root, "README.md"), "# start project\n")
  const git = (...args: string[]) =>
    Bun.spawnSync(["git", ...args], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
      env: envWithoutSession({ GIT_AUTHOR_NAME: "harness", GIT_AUTHOR_EMAIL: "h@test.invalid", GIT_COMMITTER_NAME: "harness", GIT_COMMITTER_EMAIL: "h@test.invalid" }),
    })
  git("init", "-q", "-b", "main")
  git("add", ".")
  git("commit", "-q", "-m", "chore: seed")
  const head = git("rev-parse", "HEAD").stdout.toString().trim()
  const lines = (name: string) => (existsSync(join(goalDir, name)) ? readFileSync(join(goalDir, name), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [])
  return {
    root,
    goalDir,
    head,
    runFile: join(goalDir, "run.json"),
    run: () => JSON.parse(readFileSync(join(goalDir, "run.json"), "utf8")),
    ledger: () => lines("ledger.jsonl"),
  }
}

/** The bin as the dispatcher and an agent run it: this harness declared, the Stop JSON on stdin. */
async function ocg(root: string, args: string[], stdin = "", extraEnv: Record<string, string> = {}) {
  const proc = Bun.spawn([...runner, ...args], { cwd: root, stdin: "pipe", stdout: "pipe", stderr: "pipe", env: envWithoutSession({ CLEO_HOOK_PROVIDER: "claude-code", ...extraEnv }) })
  proc.stdin.write(stdin)
  await proc.stdin.end()
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { stdout, stderr, code: Number(code) }
}

describe.each(RUNNERS)("ocg start: a goal starts through the runtime (T213, %s)", (_name, cmd) => {
  beforeAll(() => {
    runner = cmd
  })

  test("starts, is driven by its first Stop as the kickoff, is claimed, and completes, with no run record ever written by hand", async () => {
    const p = project(GOAL)
    expect(existsSync(p.runFile)).toBe(false)
    const started = await ocg(p.root, ["start", SLUG, "--session", "ses_worker", "--actor", "ses_owner"], "")
    expect(started.code).toBe(0)
    expect(JSON.parse(started.stdout)).toMatchObject({ ok: true, slug: SLUG, sessionID: "ses_worker", harness: "claude" })
    // the run is bound to the session that will do the work and produced by this harness
    const run = p.run()
    expect(run).toMatchObject({ status: "running", turn: 0, sessionID: "ses_worker", harness: { name: "claude" } })
    expect(run.base.commit).toBe(p.head)
    expect(typeof run.fingerprint).toBe("string")
    // and its ledger opens with the kickoff triage, the same gate as the in-process engine's, then its identity and who asked, through which surface
    expect(p.ledger().map((e) => e.type)).toEqual(["kickoff-triage", "start"])
    expect(p.ledger()[0]).toMatchObject({ type: "kickoff-triage", surface: "start:command", decision: "new", sessionID: "ses_worker" })
    expect(p.ledger()[1]).toMatchObject({ type: "start", runId: run.runId, sessionID: "ses_worker", source: "command", commit: p.head, actorSessionID: "ses_owner", authority: "guardrail", harness: { name: "claude" } })

    const stop = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_worker", cwd: p.root })
    const first = await ocg(p.root, ["tick"], stop)
    expect(first.code).toBe(0)
    expect(JSON.parse(first.stdout).decision).toBe("block") // the kickoff keeps the agent on the goal

    writeFileSync(join(p.root, "proof.txt"), "status: ok\n")
    const claim = await ocg(p.root, ["claim", "--summary", "wrote proof.txt", "--evidence", "C1=proof.txt exists", "--evidence", "C2=status: ok", "--session", "ses_worker"])
    expect(JSON.parse(claim.stdout)).toMatchObject({ ok: true, slug: SLUG })

    const last = await ocg(p.root, ["tick"], stop)
    expect(last.stdout).toBe("") // no live goal remains
    expect(p.run().status).toBe("complete")
  }, 30000)

  test("the run it starts is witnessed in the lineage store, as the in-process engine witnesses its own starts (T214)", async () => {
    const p = project(GOAL)
    const store = join(p.root, "lineage-store.json")
    const started = await ocg(p.root, ["start", SLUG, "--session", "ses_worker"], "", { OCGOAL_LINEAGE: store })
    expect(started.code).toBe(0)
    const run = p.run()
    const data = JSON.parse(readFileSync(store, "utf8")) as { projects: Record<string, { runs: Record<string, Record<string, Record<string, unknown>>> }> }
    const entries = Object.values(data.projects).flatMap((project) => Object.values(project.runs[SLUG] ?? {}))
    expect(entries).toEqual([{ slug: SLUG, runId: run.runId, sessionID: "ses_worker", lock: run.lock, witnessedAt: expect.any(Number), witnessedBy: expect.any(Number) }])
  }, 30000)

  test("who asked is taken from the environment when not given, and recorded: audited, not enforced", async () => {
    const p = project(GOAL)
    const started = await ocg(p.root, ["start", SLUG, "--session", "ses_worker"], "", { CLEO_SESSION_ID: "ses_from_env", CLEO_AGENT_ID: "an-agent" })
    expect(started.code).toBe(0)
    expect(p.ledger().map((e) => e.type)).toEqual(["kickoff-triage", "start"])
    expect(p.ledger()[1]).toMatchObject({ type: "start", actorSessionID: "ses_from_env", agent: "an-agent", source: "command" })
  }, 30000)

  test("refuses a goal this harness cannot run, by name and with the way out, and writes no run", async () => {
    const p = project(GOAL_WITH_HUMAN)
    const refused = await ocg(p.root, ["start", SLUG, "--session", "ses_worker"], "")
    expect(refused.code).toBe(1)
    expect(JSON.parse(refused.stdout)).toMatchObject({ ok: false, slug: SLUG })
    expect(JSON.parse(refused.stdout).reason).toBe(
      "Claude Code cannot run this goal: criterion C2 needs an approval from the owner that the worker cannot forge, which this harness does not provide here. Run it where the owner's approval cannot be forged, or make C2 a host check.",
    )
    expect(existsSync(p.runFile)).toBe(false)
    expect(p.ledger().filter((e) => e.type === "start")).toHaveLength(0)
    // the same event, in the same shape, as the in-process engine's start writes
    expect(p.ledger().find((e) => e.type === "capability-unsupported")).toMatchObject({ harness: "claude", capability: "humanApproval", neededBy: ["C2"] })
  }, 30000)

  test("refuses a second start while a run is live, and says which run", async () => {
    const p = project(GOAL)
    expect((await ocg(p.root, ["start", SLUG, "--session", "ses_worker"], "")).code).toBe(0)
    const again = await ocg(p.root, ["start", SLUG, "--session", "ses_other"], "")
    expect(again.code).toBe(1)
    // the in-process engine's own words for it: one admission, one wording
    expect(JSON.parse(again.stdout).reason).toBe(`Refused: goal "${SLUG}" is already running in another session (ses_worker).`)
    expect(p.ledger().filter((e) => e.type === "start")).toHaveLength(1)
    expect(p.run()).toMatchObject({ status: "running", sessionID: "ses_worker" })
  }, 30000)

  test("refuses a contract that is not valid, and a goal that is not there, and needs a session", async () => {
    const broken = project("schema: goal/v1\nid: broken\ntitle: no outcome\n", "broken")
    const refused = await ocg(broken.root, ["start", "broken", "--session", "ses_worker"], "")
    expect(refused.code).toBe(1)
    expect(JSON.parse(refused.stdout).reason).toContain('goal.yaml for "broken" is invalid:')
    expect(existsSync(broken.runFile)).toBe(false)

    const p = project(GOAL)
    const missing = await ocg(p.root, ["start", "nowhere", "--session", "ses_worker"], "")
    expect(missing.code).toBe(1)
    expect(JSON.parse(missing.stdout).reason).toContain('no goal named "nowhere"')

    const noSession = await ocg(p.root, ["start", SLUG], "")
    expect(noSession.code).toBe(2)
    expect(noSession.stderr).toContain("usage: cleo-goal start <slug> --session")
    expect(existsSync(p.runFile)).toBe(false)
  }, 30000)
  test("restarts a goal whose last run is finished: the row is replaced, and the ledger has one start per run", async () => {
    const p = project(GOAL)
    const first = JSON.parse((await ocg(p.root, ["start", SLUG, "--session", "ses_worker"], "")).stdout)
    expect(first.ok).toBe(true)
    // the first run finishes
    const done = p.run()
    done.status = "complete"
    writeFileSync(p.runFile, JSON.stringify(done))
    const second = await ocg(p.root, ["start", SLUG, "--session", "ses_worker2"], "")
    expect(second.code).toBe(0)
    expect(JSON.parse(second.stdout).runId).not.toBe(first.runId)
    expect(p.run()).toMatchObject({ status: "running", sessionID: "ses_worker2" })
    expect(p.ledger().filter((e) => e.type === "start")).toHaveLength(2)
  }, 30000)

  test("a slug that is a path is refused before the store is touched", async () => {
    const p = project(GOAL)
    // A goal placed where the path points, out of the goal store and back in:
    // a start that followed the path would run it from there.
    const outside = join(p.root, "outside")
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, "goal.yaml"), GOAL)
    const refused = await ocg(p.root, ["start", "../../outside", "--session", "ses_worker"], "")
    // First what matters: nothing was written where the path points, not even the refusal.
    expect(readdirSync(outside)).toEqual(["goal.yaml"])
    expect(refused.code).toBe(1)
    expect(JSON.parse(refused.stdout).reason).toContain("is not a goal id")
  }, 30000)

  test("refuses a check whose command cannot run, before any run exists, and says which", async () => {
    const p = project(GOAL.replace('check: {kind: contains, path: proof.txt, text: "status: ok"}', 'check: {kind: command, run: "nosuchcmd__ --flag"}'))
    const refused = await ocg(p.root, ["start", SLUG, "--session", "ses_worker"], "")
    expect(refused.code).toBe(1)
    expect(JSON.parse(refused.stdout).reason).toContain(`Refused to start "${SLUG}": the check command for C2 cannot run — `)
    expect(existsSync(p.runFile)).toBe(false)
    expect(p.ledger().filter((e) => e.type === "start")).toHaveLength(0)
    expect(p.ledger().find((e) => e.type === "rehearsal-refused")).toMatchObject({ id: "C2" })
  }, 30000)

  test("warns when the harness is not known, and the run then records none", async () => {
    const p = project(GOAL)
    const started = await ocg(p.root, ["start", SLUG, "--session", "ses_worker"], "", { CLEO_HOOK_PROVIDER: "" })
    expect(started.code).toBe(0)
    expect(started.stderr).toContain("warning: CLEO_HOOK_PROVIDER is not set or is not recognised")
    expect(JSON.parse(started.stdout).harness).toBe("unknown")
  }, 30000)
})
