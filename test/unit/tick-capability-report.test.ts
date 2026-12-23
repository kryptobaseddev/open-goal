import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { tickVerification } from "../../src/cli/tick-verification"
import { parseContract } from "../../src/contract/parse"
import { initialRun } from "../../src/engine/state"
import { Store } from "../../src/engine/store"
import { tick } from "../../src/engine/tick"

// T210 AC2, on the Stop tick: a capability the harness does not have is reported with the harness's name, never dropped. The
// case here is the one the old tick let through silently: a `kind: verifier` criterion on a harness with no verifier. The old
// tick wrote no ledger event for it (only an unmet owner approval was reported) and the criterion's detail was the bare
// "verifier unavailable; failing closed". Now one `capability-unsupported` event carries the structured report, once per run,
// lock and capability, and the detail is that report, which names the harness. The goal is not held: it goes on.
// Driven through runTick's own wiring (src/cli/tick-verification.ts), with the real store, so "once per run and lock" is the
// store's own answer across two Stops. This file imports nothing that main 310a148 lacks, so there it runs and fails on the
// behaviour itself: no event, and the bare text.

const SLUG = "unverified"
const RUN = "run-1"
const TEXT = `schema: goal/v1
id: ${SLUG}
title: a verifier criterion on a harness with no verifier
intent:
  verbatim: "see a harness say what it cannot do"
outcome: proof.txt exists and the work is independently confirmed
non_goals: [anything else]
criteria:
  - id: C1
    statement: proof.txt SHALL exist
    check: {kind: file, path: proof.txt}
  - id: C2
    statement: the work SHALL be independently confirmed
    check: {kind: verifier, ask: "Does proof.txt explain the migration?"}
`
const parsed = parseContract(TEXT, { slug: SLUG })
const STOP = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_worker" })

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

/** A PATH from which nothing can be run: this test must never reach a real CLI, whatever harness it names. */
function emptyPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "ocgoal-empty-path-"))
  dirs.push(dir)
  return dir
}

/** A tick harness whose verifier is false. "hermes" is no dispatcher value, so the dispatcher's own answer is `unknown`. */
const NO_VERIFIER = (path: string) => ({ CLEO_HOOK_PROVIDER: "hermes", PATH: path })

describe("an unsupported capability is reported with the harness's name (T210 AC2)", () => {
  test("a Stop writes one capability-unsupported event for the verifier need, naming the harness, once per run and lock across two Stops; the goal is not held, and the criterion's detail is the report", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocg-tick-capability-"))
    dirs.push(root)
    const dir = join(root, ".opencode", "goals", SLUG)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "goal.yaml"), TEXT)
    writeFileSync(join(root, "proof.txt"), "status: the migration is explained\n")
    const store = new Store(root)
    const state = { ...initialRun(parsed.contract!, { sessionID: "ses_worker", runId: RUN, lock: parsed.lock, now: 1 }), status: "running" as const, turn: 3 }
    expect(store.writeRun(state).written).toBe(true)
    store.ledger(SLUG, { type: "start", runId: RUN, lock: parsed.lock, sessionID: "ses_worker" })
    const env = NO_VERIFIER(emptyPath())
    const logs: string[] = []
    const arrive = () => tick({ root, store, env, fingerprint: () => "fp", now: 10, payload: STOP, recentEvents: (slug, n) => store.recent(slug, n), verify: tickVerification({ root, env, log: (line) => logs.push(line), store }) })
    const reported = () => store.all(SLUG).filter((e) => e.type === "capability-unsupported")
    const TEXT_OF_THE_REPORT = "An unnamed harness (CLEO's Stop dispatcher declared none) cannot run this goal: criterion C2 needs the independent verifier, which this harness does not provide here. Run it on a harness that provides the independent verifier, or make C2 a host check with verification mode host."

    // Stop 1: nothing is claimed, so nothing is verified. The need is reported and the goal goes on.
    const first = await arrive()
    expect(JSON.parse(first.stdout).decision).toBe("block") // continued, not held
    expect(first.log.join("\n")).not.toContain("not driven")
    expect(first.log.join("\n")).toContain(`goal ${SLUG}: ${TEXT_OF_THE_REPORT}`)
    expect(reported()).toEqual([
      {
        t: expect.any(Number),
        type: "capability-unsupported",
        runId: RUN,
        lock: parsed.lock,
        harness: "unknown",
        harnessVersion: null,
        capability: "verifier",
        neededBy: ["C2"],
        remedy: "Run it on a harness that provides the independent verifier, or make C2 a host check with verification mode host.",
        text: TEXT_OF_THE_REPORT,
        source: "tick",
      },
    ])

    // Stop 2: a claim is pending, so the host checks run and the verifier criterion is asked about.
    const claimed = store.readRun(SLUG)!
    claimed.claim = { at: 11, turn: claimed.turn, summary: "wrote proof.txt", evidence: { C1: "proof.txt exists", C2: "it explains the migration" } }
    expect(store.writeRun(claimed).written).toBe(true)
    const second = await arrive()
    expect(second.log.join("\n")).not.toContain("not driven")
    // still the one event: the same run, the same lock, the same capability
    expect(reported()).toHaveLength(1)
    // the criterion fails closed, and its detail is the report, which names the harness
    const after = store.readRun(SLUG)!
    expect(after.status).toBe("running")
    expect(after.claim).toBeUndefined()
    expect(after.criteria.C1).toMatchObject({ status: "pass", by: "host" })
    expect(after.criteria.C2!.status).toBe("fail")
    expect(after.criteria.C2!.by).toBe("verifier")
    expect(after.criteria.C2!.detail).toBe(TEXT_OF_THE_REPORT)
    expect(after.criteria.C2!.detail).not.toContain("verifier unavailable")
    expect(after.verdict!.lines.join("\n")).toContain("An unnamed harness (CLEO's Stop dispatcher declared none) cannot run this goal")
    // the label is no longer "This harness": the sentence's subject is the truth (its own "which this harness does not provide" clause stays)
    expect(after.verdict!.lines.join("\n")).not.toContain("This harness cannot run this goal")
    expect(JSON.parse(second.stdout).decision).toBe("block") // the verdict goes back to the agent
  }, 30_000)

  // Review of #164: Hermes and Antigravity have no dispatcher value (CLEO's STOP_DISPATCH_PROVIDERS is ['claude-code', 'codex',
  // 'kimi']), so a Stop on a goal started for one of them declares nothing recognizable. The report then names the harness the
  // run was recorded for, which is the one the owner can act on. Before, both read "unknown" and "This harness cannot run…".
  for (const [recorded, label] of [
    ["hermes", "Hermes"],
    ["antigravity", "Antigravity"],
  ] as const)
    test(`a run recorded for ${recorded}, with no dispatcher value, is reported under that recorded name, in the ledger and at verification`, async () => {
      const root = mkdtempSync(join(tmpdir(), "ocg-tick-capability-"))
      dirs.push(root)
      const dir = join(root, ".opencode", "goals", SLUG)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "goal.yaml"), TEXT)
      writeFileSync(join(root, "proof.txt"), "status: the migration is explained\n")
      const store = new Store(root)
      const state = { ...initialRun(parsed.contract!, { sessionID: "ses_worker", runId: RUN, lock: parsed.lock, now: 1 }), status: "running" as const, turn: 3, harness: { name: recorded, version: null, capabilities: null } }
      expect(store.writeRun(state).written).toBe(true)
      store.ledger(SLUG, { type: "start", runId: RUN, lock: parsed.lock, sessionID: "ses_worker" })
      // No CLEO_HOOK_PROVIDER at all, as a Stop arrives for a harness the dispatcher has no value for. The PATH holds nothing, so no CLI can be reached.
      const env = { PATH: emptyPath() }
      const logs: string[] = []
      const arrive = () => tick({ root, store, env, fingerprint: () => "fp", now: 10, payload: STOP, recentEvents: (slug, n) => store.recent(slug, n), verify: tickVerification({ root, env, log: (line) => logs.push(line), store }) })
      const text = `${label} cannot run this goal: criterion C2 needs the independent verifier, which this harness does not provide here. Run it on a harness that provides the independent verifier, or make C2 a host check with verification mode host.`

      // Stop 1: the need is reported under the recorded name, and the goal goes on.
      const first = await arrive()
      expect(first.harness).toBe("unknown") // the executing adapter is still the one the dispatcher declared: nothing
      expect(JSON.parse(first.stdout).decision).toBe("block")
      expect(first.log.join("\n")).toContain(`goal ${SLUG}: ${text}`)
      expect(first.log.join("\n")).not.toContain("not driven")
      expect(store.all(SLUG).filter((e) => e.type === "capability-unsupported")).toEqual([
        { t: expect.any(Number), type: "capability-unsupported", runId: RUN, lock: parsed.lock, harness: recorded, harnessVersion: null, capability: "verifier", neededBy: ["C2"], remedy: "Run it on a harness that provides the independent verifier, or make C2 a host check with verification mode host.", text, source: "tick" },
      ])

      // Stop 2: a claim is pending, so the criterion is asked about, and its detail is the same report under the same name.
      const claimed = store.readRun(SLUG)!
      claimed.claim = { at: 11, turn: claimed.turn, summary: "wrote proof.txt", evidence: { C1: "proof.txt exists", C2: "it explains the migration" } }
      expect(store.writeRun(claimed).written).toBe(true)
      await arrive()
      const after = store.readRun(SLUG)!
      expect(after.criteria.C2!.status).toBe("fail")
      expect(after.criteria.C2!.detail).toBe(text)
      // the subject is the recorded harness, never the old "This harness" label
      expect(after.criteria.C2!.detail).not.toContain("This harness cannot run this goal")
      expect(after.criteria.C2!.detail).not.toContain("An unnamed harness")
      // the run keeps the harness it was recorded for: the dispatcher's empty answer is never written over it
      expect(after.harness).toEqual({ name: recorded, version: null, capabilities: null })
    }, 30_000)

  test("a harness that has the verifier reports nothing for the same contract", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocg-tick-capability-"))
    dirs.push(root)
    const dir = join(root, ".opencode", "goals", SLUG)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "goal.yaml"), TEXT)
    const store = new Store(root)
    expect(store.writeRun({ ...initialRun(parsed.contract!, { sessionID: "ses_worker", runId: RUN, lock: parsed.lock, now: 1 }), status: "running", turn: 3 }).written).toBe(true)
    // No claim, so no verification: the round is never reached, and no CLI of any kind is spawned. A PATH with nothing on it keeps that a fact.
    const result = await tick({ root, store, env: { CLEO_HOOK_PROVIDER: "claude-code", PATH: emptyPath() }, fingerprint: () => "fp", now: 10, payload: STOP })
    expect(result.log.join("\n")).not.toContain("cannot run this goal")
    expect(store.all(SLUG).filter((e) => e.type === "capability-unsupported")).toEqual([])
  })
})
