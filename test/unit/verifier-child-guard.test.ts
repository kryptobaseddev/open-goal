import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runTick } from "../../src/cli/tick"
import { parseContract } from "../../src/contract/parse"
import { initialRun } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

// T210: a verifier round on the Stop tick is a headless run of the worker's own harness CLI (`claude -p`, `codex exec`). When
// that run's turn ends, the harness's Stop hook fires exactly as the worker's does, and reaches runTick with the round's
// environment, which carries OCGOAL_VERIFIER_CHILD=1. That Stop must start no nested tick: the outer tick still holds the run
// in `verifying`, and a second writer would turn the outer tick's completion into a refused stale write (src/engine/store.ts
// writeRun). So runTick answers with nothing, as for a project with no live goal, and says why once.
// The variable's name is written out here rather than imported from the runner, so this file runs on main 310a148 too, where
// it fails on the behaviour: there the Stop is driven like any other.

/** The marker the runner puts in a verifier round's environment (src/verify/runner.ts exports the same name). */
const VERIFIER_CHILD_ENV = "OCGOAL_VERIFIER_CHILD"

const SLUG = "guarded"
const TEXT = `schema: goal/v1
id: ${SLUG}
title: a live goal a nested Stop must not drive
intent:
  verbatim: "keep a verifier round from ticking twice"
outcome: proof.txt exists
non_goals: [anything else]
criteria:
  - id: C1
    statement: proof.txt SHALL exist
    check: {kind: file, path: proof.txt}
verification: {mode: host}
`
const parsed = parseContract(TEXT, { slug: SLUG })
const STOP = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_verifier_child" })

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

/** A live goal no claim is pending on, so an ordinary Stop would keep the agent working on it. */
function project() {
  const root = mkdtempSync(join(tmpdir(), "ocg-tick-child-guard-"))
  dirs.push(root)
  const dir = join(root, ".opencode", "goals", SLUG)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "goal.yaml"), TEXT)
  const store = new Store(root)
  const state = { ...initialRun(parsed.contract!, { sessionID: "ses_worker", runId: "run-1", lock: parsed.lock, now: 1 }), status: "running" as const }
  expect(store.writeRun(state).written).toBe(true)
  // A PATH from which nothing can be run: whatever this tick does, it reaches no CLI.
  const path = mkdtempSync(join(tmpdir(), "ocgoal-empty-path-"))
  dirs.push(path)
  const goal = join(root, ".opencode", "goals", SLUG)
  return { root, store, path, runFile: readFileSync(join(goal, "run.json"), "utf8"), ledger: () => (readdirSync(goal).includes("ledger.jsonl") ? readFileSync(join(goal, "ledger.jsonl"), "utf8") : "") }
}

describe("a Stop that fired inside a verifier round starts no tick (T210)", () => {
  test(`runTick answers an empty stdout and one log line when ${VERIFIER_CHILD_ENV}=1, and the run is left exactly as it was`, async () => {
    const p = project()
    const logs: string[] = []
    const out = await runTick(STOP, { projectRoot: p.root, env: { [VERIFIER_CHILD_ENV]: "1", CLEO_HOOK_PROVIDER: "claude-code", PATH: p.path }, log: (line) => logs.push(line) })
    // what the dispatcher reads as "no live goal": nothing on stdout
    expect(out).toEqual({ stdout: "", exit: 0 })
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain(`${VERIFIER_CHILD_ENV}=1`)
    // no turn was recorded and nothing was written: an ordinary Stop here would have blocked with a continuation
    expect(readFileSync(join(p.root, ".opencode", "goals", SLUG, "run.json"), "utf8")).toBe(p.runFile)
    expect(p.ledger()).toBe("")
  })

  test("only the exact marker counts, so a value like 0 or false in an owner's environment can never silence their tick", async () => {
    for (const value of ["0", "false", "true", "yes", " 1"]) {
      const p = project()
      const out = await runTick(STOP, { projectRoot: p.root, env: { [VERIFIER_CHILD_ENV]: value, CLEO_HOOK_PROVIDER: "claude-code", PATH: p.path } })
      // the ordinary tick: the live goal is driven, so the Stop is answered with a continuation
      expect(JSON.parse(out.stdout).decision, value).toBe("block")
      expect(readFileSync(join(p.root, ".opencode", "goals", SLUG, "run.json"), "utf8"), value).not.toBe(p.runFile)
    }
  })
})
