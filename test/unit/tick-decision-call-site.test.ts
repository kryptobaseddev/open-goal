import { afterAll, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { tickVerification } from "../../src/cli/tick-verification"
import { parseContract } from "../../src/contract/parse"
import { adapterFor, type HarnessAdapter } from "../../src/engine/harness"
import { initialRun } from "../../src/engine/state"
import { Store } from "../../src/engine/store"
import { tick } from "../../src/engine/tick"

// T335 AC2, at the tick's own call site (the review of #159): runTick wires the verification through
// tickVerification (src/cli/tick-verification.ts), whose decision port builds its request with the tick's own
// environment. That is the code executed here, end to end: the engine tick, the real store, the real wiring, and a
// stub cleo reached through OCGOAL_CLEO_BIN that answers in CLEO's shape. runTick itself cannot be driven to a stored
// decision: it takes no harness, so src/engine/tick.ts step 0 holds every Stop for a run whose contract has a
// kind:human criterion (no dispatched harness declares humanApproval). The adapter that declares it is therefore
// injected one level down, where the engine tick accepts it (`deps.harness`), with runTick's own wiring as the verify.

const SLUG = "demo"
const RUN = "run-1"
const QUESTION = `[goal ${SLUG} run ${RUN}] C1: Did the reviewer approve the marker?`
const TEXT = `schema: goal/v1
id: ${SLUG}
title: a sign-off routed through CLEO
intent:
  verbatim: "settle a sign-off through a recorded CLEO decision"
outcome: a reviewer approved the marker
non_goals: [anything else]
criteria:
  - id: C1
    statement: a reviewer approved the marker
    check: {kind: human, ask: "Did the reviewer approve the marker?"}
verification: {mode: host}
`
const parsed = parseContract(TEXT, { slug: SLUG })
const STOP = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_worker" })

const CLAUDE = adapterFor("claude")
/** A harness adapter that declares humanApproval, as no dispatched harness does: the one way a tick reaches the verification of a contract with a human criterion. */
const GAINS: HarnessAdapter = { ...CLAUDE, capabilities: { ...CLAUDE.capabilities, humanApproval: true } }

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

/**
 * One Stop on a project whose goal has one human criterion, claimed, with the criterion recorded as a routed human pass
 * (what `ocg approve` leaves: the pass by a human, and the ledger line that names the decision). Verified through
 * runTick's own wiring, with `identity` in the tick's environment. Returns the run as the tick left it, the tick's
 * log and stdout, and the calls the stub cleo answered.
 */
async function stop(identity: Record<string, string | undefined>) {
  const root = mkdtempSync(join(tmpdir(), "ocg-tick-call-site-"))
  dirs.push(root)
  const dir = join(root, ".opencode", "goals", SLUG)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "goal.yaml"), TEXT)
  // The stub cleo, reached only through OCGOAL_CLEO_BIN: no owner's answer, and the record in CLEO's shape (T15597).
  const record = {
    id: "D1",
    decision: `${QUESTION} → yes`,
    rationale: "the reviewer approved it",
    decidedBy: "agent",
    confirmationState: "accepted",
    linkedTask: null,
    scope: "project",
    createdAt: "2026-12-23T00:00:00.000Z",
    recorder: { sessionId: "ses_lead", agentId: "open-goal-lead" },
  }
  const cleo = join(root, "cleo")
  writeFileSync(
    cleo,
    `#!/bin/sh
echo "$*" >> "${root}/cleo-calls.log"
case "$1 $2" in
  "ask show") echo '{"success":false,"error":{"code":"E_NOT_FOUND","message":"decision D1 not found"}}'; exit 4 ;;
  "memory decision-get") echo '${JSON.stringify({ success: true, data: record })}' ;;
  *) echo "stub cleo: unexpected $*" >&2; exit 2 ;;
esac
`,
  )
  chmodSync(cleo, 0o755)
  const store = new Store(root)
  const state = { ...initialRun(parsed.contract!, { sessionID: "ses_worker", runId: RUN, lock: parsed.lock, now: 1 }), status: "running" as const, turn: 3, claim: { at: 2, turn: 3, summary: "the reviewer approved it", evidence: { C1: "CLEO decision D1" } } }
  state.criteria.C1 = { status: "pass", by: "human", at: 2, detail: "approved by the owner", rejections: 0 }
  expect(store.writeRun(state).written).toBe(true)
  store.ledger(SLUG, { type: "start", runId: RUN, lock: parsed.lock, sessionID: "ses_worker" })
  store.ledger(SLUG, { type: "approve", criterion: "C1", runId: RUN, source: "ocg", decision: "D1" })
  const logs: string[] = []
  const env = { CLEO_HOOK_PROVIDER: "claude-code", OCGOAL_DECIDER_AGENTS: "open-goal-lead", OCGOAL_CLEO_BIN: cleo, ...identity }
  const result = await tick({
    root,
    store,
    harness: GAINS,
    env,
    fingerprint: () => "fp",
    now: 10,
    payload: STOP,
    verify: tickVerification({ root, env, log: (line) => logs.push(line), store }),
  })
  const calls = readFileSync(join(root, "cleo-calls.log"), "utf8").trim().split("\n")
  return { after: store.readRun(SLUG)!, result, logs, calls }
}

const BOTH_READS = ["ask show D1 --json", "memory decision-get D1 --json"]
const BY_SESSION = `its recorder session "ses_lead" is the CLEO_SESSION_ID of the process verifying it, which every shell it spawned inherited, so the record may be a worker's`

test("T335 AC2: at the tick's call site, a routed pass recorded under the tick's own CLEO_AGENT_ID and CLEO_SESSION_ID is not honoured, the verdict naming CLEO_SESSION_ID; with neither in the tick's environment it is honoured", async () => {
  // the tick's environment names exactly the record's agent and session: every shell the tick spawned inherited them
  const barred = await stop({ CLEO_AGENT_ID: "open-goal-lead", CLEO_SESSION_ID: "ses_lead" })
  // both reads reached the stub cleo through the tick's own OCGOAL_CLEO_BIN
  expect(barred.calls).toEqual(BOTH_READS)
  // the recorded pass is retired to unknown and the run stays live
  expect(barred.after.criteria.C1).toMatchObject({ status: "unknown", by: "human" })
  expect(barred.after.status).toBe("running")
  expect(barred.result.log.join("\n")).toContain("did not pass verification")
  // the verdict names the session: it is compared before the agent, so a tick carrying both is refused by its session
  const lines = barred.after.verdict!.lines.join("\n")
  expect(lines).toContain("A human pass routed through CLEO decision D1 is not honoured")
  expect(lines).toContain(BY_SESSION)
  expect(lines).not.toContain("CLEO_AGENT_ID")
  // the control: with neither variable in the tick's environment, the same routed pass is honoured and the run completes
  const clean = await stop({})
  expect(clean.calls).toEqual(BOTH_READS)
  expect(clean.after.criteria.C1).toMatchObject({ status: "pass", by: "human", detail: "approved through CLEO decision D1 by decider (agent ses_lead (open-goal-lead))" })
  expect(clean.after.status).toBe("complete")
  expect(clean.result.stdout).toBe("") // no live goal remains
}, 30000)
