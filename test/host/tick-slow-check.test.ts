import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { initialRun } from "../../src/engine/state"
import { parseContract } from "../../src/contract/parse"

// T212 — the real bin against the real clock. The dispatcher gives this tick
// 8 s. Its first check would run for 20 s. The tick must be back before the
// dispatcher would kill it, with a verdict that names the budget, and the run
// must not be left in `verifying`. It is also the proof at the process boundary
// that a timeout ends the whole command: `sleep 20` is a grandchild of the
// shell, and the first head of the fix waited the full 20 s for it to exit.

const BIN = join(import.meta.dir, "..", "..", "cli", "ocg.ts")
// The published bin is dist/cli.js on plain Node; drive the same goal through it.
const DIST = join(import.meta.dir, "..", "..", "dist", "cli.js")
const RUNNERS: Array<[string, string[]]> = [["bun source", ["bun", BIN]], ...(Bun.which("node") ? ([["node dist/cli.js", ["node", DIST]]] as Array<[string, string[]]>) : [])]
let runner: string[] = RUNNERS[0]![1]
const SLUG = "slow"
/** The deadline the dispatcher gives this tick, from the process's start. */
const DEADLINE_MS = 8000
const GOAL = `schema: goal/v1
id: ${SLUG}
title: a slow check
intent:
  verbatim: "prove proof.txt"
outcome: proof.txt exists
non_goals: [anything else]
criteria:
  - id: C1
    statement: a check that outlives the tick
    check: {kind: command, run: "sleep 20; echo done", timeout: 300}
  - id: C2
    statement: proof.txt SHALL exist
    check: {kind: file, path: proof.txt}
verification: {mode: host}
`

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})
const contract = parseContract(GOAL, { slug: SLUG }).contract!

const git = (cwd: string, ...args: string[]) =>
  Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...(process.env as Record<string, string>), GIT_AUTHOR_NAME: "harness", GIT_AUTHOR_EMAIL: "h@test.invalid", GIT_COMMITTER_NAME: "harness", GIT_COMMITTER_EMAIL: "h@test.invalid" },
  })

/** The bin under the dispatcher's deadline, exactly as the dispatcher launches it. */
async function ocg(root: string, args: string[], stdin = "") {
  const proc = Bun.spawn([...runner, ...args], { cwd: root, stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...(process.env as Record<string, string>), CLEO_GOAL_TICK_TIMEOUT_MS: String(DEADLINE_MS) } })
  proc.stdin.write(stdin)
  await proc.stdin.end()
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { stdout, stderr, code: Number(code) }
}

/** A real project with the goal and a live run, committed so the fingerprint has a base. */
function project() {
  const root = mkdtempSync(join(tmpdir(), "ocg-slow-"))
  dirs.push(root)
  const goalDir = join(root, ".opencode", "goals", SLUG)
  mkdirSync(goalDir, { recursive: true })
  writeFileSync(join(goalDir, "goal.yaml"), GOAL)
  writeFileSync(join(root, "README.md"), "# slow project\n")
  git(root, "init", "-q", "-b", "main")
  git(root, "add", ".")
  git(root, "commit", "-q", "-m", "chore: seed")
  // The lock is the REAL sha256 of goal.yaml: the host re-checks it at verification.
  const state = initialRun(contract, { sessionID: "ses_worker", runId: "run1", lock: parseContract(GOAL, { slug: SLUG }).lock, commit: git(root, "rev-parse", "HEAD").stdout.toString().trim(), now: 1_000 })
  writeFileSync(join(goalDir, "run.json"), JSON.stringify(state, null, 2))
  return { root, run: () => JSON.parse(readFileSync(join(goalDir, "run.json"), "utf8")) }
}

describe.each(RUNNERS)("a slow check cannot outlive the tick's deadline (T212, %s)", (_name, cmd) => {
  beforeAll(() => {
    runner = cmd
  })
  test("the tick is back before the dispatcher would kill it, with a verdict that names the budget", async () => {
    const p = project()
    const stop = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_worker", cwd: p.root })
    const first = await ocg(p.root, ["tick"], stop)
    expect(JSON.parse(first.stdout).decision).toBe("block")
    writeFileSync(join(p.root, "proof.txt"), "status: ok\n")
    const claim = await ocg(p.root, ["claim", "--summary", "ran the slow check and wrote proof.txt", "--evidence", "C1=it printed done", "--evidence", "C2=proof.txt exists", "--session", "ses_worker"])
    expect(JSON.parse(claim.stdout)).toMatchObject({ ok: true, slug: SLUG })

    const started = Date.now()
    const verdict = await ocg(p.root, ["tick"], stop)
    const elapsed = Date.now() - started
    expect(verdict.code).toBe(0)
    // The dispatcher would have killed this tick at 8 s and read it as "no goal".
    expect(elapsed).toBeLessThan(DEADLINE_MS)
    // The check itself had the budget that was left, not its own 300 s.
    expect(elapsed).toBeGreaterThan(DEADLINE_MS - 2000 - 500)

    const after = p.run()
    expect(after.status).toBe("running")
    expect(after.claim).toBeUndefined()
    expect(after.criteria.C2).toMatchObject({ status: "pass", by: "host" })
    expect(after.criteria.C1).toMatchObject({ status: "fail", by: "host" })
    expect(after.criteria.C1.detail).toContain("the goal tick's time budget ran out while this check was running")
    expect(after.criteria.C1.detail).not.toContain("timed out after 300s")
    const out = JSON.parse(verdict.stdout)
    expect(out.decision).toBe("block")
    expect(out.reason).toContain("time budget ran out")
    expect(verdict.stderr).toContain("did not pass verification")
  }, 45000)
})
