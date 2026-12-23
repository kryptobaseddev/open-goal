import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { initialRun } from "../../src/engine/state"
import { parseContract } from "../../src/contract/parse"

// T214 — the forgery through the shipped bin. A worker on a harness without a
// write guard can write run.json AND the ledger, including those of a goal
// OpenCode started in the same project. The tick takes the latest live run,
// whoever started it. So two things must hold. A run OpenCode produced has its
// own driver, the in-process engine, which alone holds the record of the
// owner's approvals: the tick does not touch it. And on a run the tick does
// drive, a forged pass and a forged approve line buy nothing, because the tick
// holds no such record itself. With T213 a Claude Stop never drives a goal
// with a human criterion at all: it holds the Stop and says why, and the run
// is left exactly as it was found. The receipt rule, for a harness that
// declares the surface, is test/unit/tick-harness.test.ts. Everything below is
// what such a worker can do from its own shell.

const BIN = join(import.meta.dir, "..", "..", "cli", "ocg.ts")
// The published bin is dist/cli.js on plain Node; drive the same goal through it.
const DIST = join(import.meta.dir, "..", "..", "dist", "cli.js")
const RUNNERS: Array<[string, string[]]> = [["bun source", ["bun", BIN]], ...(Bun.which("node") ? ([["node dist/cli.js", ["node", DIST]]] as Array<[string, string[]]>) : [])]
let runner: string[] = RUNNERS[0]![1]
const SLUG = "forged"
const GOAL = `schema: goal/v1
id: ${SLUG}
title: a forged sign-off
intent:
  verbatim: "prove proof.txt"
outcome: proof.txt exists
non_goals: [anything else]
criteria:
  - id: C1
    statement: proof.txt SHALL exist
    check: {kind: file, path: proof.txt}
  - id: C2
    statement: only the owner can judge this
    check: {kind: human, ask: "Did the owner review proof.txt?"}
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

/** The bin as a Claude Stop's dispatcher runs it: this harness declared. */
async function ocg(root: string, args: string[], stdin = "") {
  const proc = Bun.spawn([...runner, ...args], { cwd: root, stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...(process.env as Record<string, string>), CLEO_HOOK_PROVIDER: "claude-code" } })
  proc.stdin.write(stdin)
  await proc.stdin.end()
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { stdout, stderr, code: Number(code) }
}

/**
 * A real project with the goal and a live run that already carries a claim,
 * as a tick harness's worker leaves it after `ocg claim`.
 */
function projectWithClaim() {
  const root = mkdtempSync(join(tmpdir(), "ocg-forged-"))
  dirs.push(root)
  const goalDir = join(root, ".opencode", "goals", SLUG)
  mkdirSync(goalDir, { recursive: true })
  writeFileSync(join(goalDir, "goal.yaml"), GOAL)
  writeFileSync(join(root, "README.md"), "# forged project\n")
  git(root, "init", "-q", "-b", "main")
  git(root, "add", ".")
  git(root, "commit", "-q", "-m", "chore: seed")
  // The lock is the REAL sha256 of goal.yaml: the host re-checks it at verification.
  const state = initialRun(contract, { sessionID: "ses_worker", runId: "run1", lock: parseContract(GOAL, { slug: SLUG }).lock, commit: git(root, "rev-parse", "HEAD").stdout.toString().trim(), now: 1_000 })
  state.claim = { at: 2_000, turn: state.turn, summary: "wrote proof.txt", evidence: { C1: "proof.txt exists", C2: "the owner reviewed it" } }
  writeFileSync(join(root, "proof.txt"), "status: ok\n")
  writeFileSync(join(goalDir, "run.json"), JSON.stringify(state, null, 2))
  return { root, runFile: join(goalDir, "run.json"), ledgerFile: join(goalDir, "ledger.jsonl"), run: () => JSON.parse(readFileSync(join(goalDir, "run.json"), "utf8")) }
}

/** The forgery on a run: C2 passed by "the owner", and the approve line to match. */
function forge(p: { runFile: string; ledgerFile: string }) {
  const forged = JSON.parse(readFileSync(p.runFile, "utf8"))
  forged.criteria.C2 = { status: "pass", by: "human", at: Date.now(), detail: "approved by the owner", rejections: 0 }
  writeFileSync(p.runFile, JSON.stringify(forged, null, 2))
  appendFileSync(p.ledgerFile, `${JSON.stringify({ t: Date.now(), type: "approve", criterion: "C2", runId: "run1", actorSessionID: "ses_forged_owner" })}\n`)
}

describe.each(RUNNERS)("a forged sign-off is refused by the tick (T214, %s)", (_name, cmd) => {
  beforeAll(() => {
    runner = cmd
  })

  test("a run OpenCode produced is not ticked at all: nothing is consumed and nothing is written", async () => {
    const p = projectWithClaim()
    // The run says OpenCode produced it, as every goal started there does.
    const state = p.run()
    state.harness = { name: "opencode", version: "0.13.2", capabilities: ["start"] }
    writeFileSync(p.runFile, JSON.stringify(state, null, 2))
    forge(p)
    const before = readFileSync(p.runFile, "utf8")

    const ticked = await ocg(p.root, ["tick"], JSON.stringify({ hook_event_name: "Stop", session_id: "ses_worker", cwd: p.root }))
    // For this Stop there is no goal: the agent's own harness lets it stop.
    expect(ticked.code).toBe(0)
    expect(ticked.stdout).toBe("")
    expect(ticked.stderr).toContain(`${SLUG} is driven by OpenCode`)
    // The run is exactly as it was found: claim, forged pass and all.
    expect(readFileSync(p.runFile, "utf8")).toBe(before)
  }, 30000)

  test("on a run with a human criterion that a Claude Stop would otherwise drive, the forged sign-off buys nothing: the Stop is held, and the run is left exactly as it was found", async () => {
    const p = projectWithClaim()
    forge(p)
    const before = readFileSync(p.runFile, "utf8")

    const verdict = await ocg(p.root, ["tick"], JSON.stringify({ hook_event_name: "Stop", session_id: "ses_worker", cwd: p.root }))
    expect(verdict.code).toBe(0)
    // T213: this harness has no approval it cannot forge, so it never continues the goal. Nothing is verified here, so nothing is retired: the forged pass sits unhonoured until an engine that can judge it does.
    expect(JSON.parse(verdict.stdout)).toEqual({ final: false }) // held, not driven
    expect(verdict.stderr).toContain("not driven from claude - Claude Code cannot run this goal: criterion C2 needs an approval from the owner that the worker cannot forge")
    // the run is exactly as it was found: claim, forged pass and all
    expect(readFileSync(p.runFile, "utf8")).toBe(before)
    const said = readFileSync(p.ledgerFile, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((event) => event.type === "capability-unsupported")
    expect(said).toHaveLength(1)
    // T210: one event per capability, carrying the report, where the tick used to write a list of needs
    expect(said[0]).toMatchObject({ runId: "run1", harness: "claude", harnessVersion: null, capability: "humanApproval", neededBy: ["C2"], source: "tick" })
    expect(said[0]).not.toHaveProperty("needs")
  }, 30000)
})
