import { afterAll, describe, expect, test } from "bun:test"
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { councilDecider } from "../../src/engine/decider"
import type { CleoRun } from "../../src/engine/cleo-bridge"
import { FLAG_QUESTIONS } from "../../src/engine/flag-decision"
import { initialRun } from "../../src/engine/state"
import { GoalRpc } from "../../src/rpc"
import { goalHost, ledger, newSession, run, script, text, waitLedger, waitStatus } from "./goal.helpers"
import { toolNames, until } from "./harness"

// T297 AC1-AC5, AC7, AC8 — the flag path's internal decision at the process
// boundary: a real OpenCode server runs the plugin, and `cleo` is a fixture
// bin on PATH that answers the internal decider's three questions from the
// question asked. A routine flag (contradictory or impossible, naming a
// criterion, under autonomy.decide: flag) is decided inside the system: a
// confident yes on "routine" then "holds" passes the criterion with no
// needs_review and no owner form; yes, no, yes retires the run. Anything less
// falls back, once and journalled, to today's stop for the owner.

const BIN = join(import.meta.dir, "..", "..", "cli", "ocg.ts")
const DIST = join(import.meta.dir, "..", "..", "dist", "cli.js")

// T198/T297: a fixture `cleo` on PATH. `decide status` answers from CLEO_FIXTURE_STATE; `decide ask` answers
// each of the three flag questions from CLEO_FIXTURE_Q1..Q3 ("yes 0.9"); `memory decision-store` gives D-ids in
// order. Every call is logged as one line beside this file (a multi-line --state is flattened), so a test can
// prove what was and was not asked. T278: each call also logs the CLEO_AGENT_ID it was spawned with, as
// "<argv> agent=<id>" in cleo-agents.jsonl, so a test can prove the engine stamped no identity of its own.
const CLEO = `#!/bin/sh
dir="$(dirname "$0")"
printf '%s\\n' "$(printf '%s' "$*" | tr '\\n' ' ')" >> "$dir/cleo-calls.jsonl"
printf '%s\\n' "$(printf '%s' "$*" | tr '\\n' ' ') agent=\${CLEO_AGENT_ID:-<unset>}" >> "$dir/cleo-agents.jsonl"
case "$1" in
  --version) echo '{"success":true,"data":{"version":"0.0.0-fixture"}}' ;;
  doctor) echo '{"success":true,"data":{"projectId":"fixture"}}' ;;
  memory) echo "{\\"success\\":true,\\"data\\":{\\"id\\":\\"D$(grep -c 'decision-store' "$dir/cleo-calls.jsonl")\\",\\"type\\":\\"technical\\"}}" ;;
  decide)
    if [ "$2" = status ]; then
      echo "{\\"success\\":true,\\"data\\":{\\"state\\":\\"\${CLEO_FIXTURE_STATE:-reachable}\\",\\"profile\\":\\"jev/default\\",\\"spend\\":{\\"month\\":\\"2026-12\\",\\"spentMicros\\":0,\\"reservedMicros\\":0,\\"capMicros\\":1000000,\\"capReached\\":false}}}"
      exit 0
    fi
    q=""; prev=""
    for a in "$@"; do [ "$prev" = --question ] && q="$a"; prev="$a"; done
    case "$q" in
      *"only its check, or something the check depends on"*) v="\${CLEO_FIXTURE_Q1:-yes 0.9}" ;;
      *"own recorded evidence"*) v="\${CLEO_FIXTURE_Q2:-yes 0.9}" ;;
      *"superseded or no longer wanted"*) v="\${CLEO_FIXTURE_Q3:-no 0.9}" ;;
      *) v="" ;;
    esac
    set -- $v
    if [ -z "$1" ]; then echo "fixture cleo: unexpected question: $q" >&2; exit 2; fi
    echo "{\\"success\\":true,\\"data\\":{\\"profile\\":\\"jev/default\\",\\"model\\":\\"fixture\\",\\"answer\\":{\\"type\\":\\"noul\\",\\"value\\":$([ "$1" = yes ] && echo true || echo false),\\"confidence\\":$2},\\"source\\":\\"provider\\",\\"latencyMs\\":5,\\"costUsd\\":0.0007}}"
    ;;
  *) echo "fixture cleo: unexpected $*" >&2; exit 2 ;;
esac
`

const FLAG_GOAL = (autonomy = "autonomy: {decide: [flag, retire]}") => `schema: goal/v1
id: demo
title: A routine flag is decided inside the system
intent:
  verbatim: "record the shipped version"
outcome: done.txt exists and version.txt cites the shipped release
non_goals: [anything else]
criteria:
  - id: C1
    statement: done.txt SHALL exist
    check: {kind: file, path: done.txt}
  - id: C2
    statement: version.txt SHALL cite the release 0.13.1
    check: {kind: command, run: "grep -q '0.13.1' version.txt"}
plan:
  - {id: S1, title: Write the files, proves: [C1, C2]}
${autonomy}
verification: {mode: host}
`
const REASON = "the check pins 0.13.1; the release moved to 0.13.2, which version.txt now states"
const STORE = ".opencode/goals/demo"

type Host = Awaited<ReturnType<typeof goalHost>>

/** The host with the fixture cleo first on PATH and the flag goal on disk. */
function flagHost(worker: ReturnType<typeof script>, env: Record<string, string> = {}, goal = FLAG_GOAL()) {
  return goalHost(worker, { ".bin/cleo": CLEO, [`${STORE}/goal.yaml`]: goal }, { env: { PATH: `.bin:${process.env.PATH}`, ...env }, executable: [".bin/cleo"] })
}

/** What the tools answered the worker, in order, as the worker's latest full request shows them (every request replays the history; identical answers are kept apart). */
function toolTexts(host: Host): string[] {
  const request = [...host.fixture.requests].reverse().find((r) => toolNames(r).includes("goal_flag"))
  return (request?.messages ?? []).filter((m) => m.role === "tool").map((m) => text(m))
}

/** Every cleo call the fixture logged, as its argv. */
async function cleoCalls(host: Host): Promise<string[]> {
  return (await host.readProject(".bin/cleo-calls.jsonl").catch(() => "")).trim().split("\n").filter(Boolean)
}

/** T278: every cleo call with the CLEO_AGENT_ID it was spawned with, as "<argv> agent=<id>" (the fixture's own second log). */
async function cleoAgentCalls(host: Host): Promise<string[]> {
  return (await host.readProject(".bin/cleo-agents.jsonl").catch(() => "")).trim().split("\n").filter(Boolean)
}

/** The calls the engine's internal decider makes: decide status, decide ask, memory decision-store. */
const isDeciderCall = (call: string) => call.startsWith("decide ") || call.includes("memory decision-store")

/** A session the harness parents to `parentID`: what a subagent the worker spawned looks like to the host. */
async function childSession(host: Host, parentID: string): Promise<string> {
  const session: any = await host.client.session.create({ location: host.location, parentID, agent: "build", model: { providerID: "fixture", id: "test" } } as any)
  return session.id as string
}

/** A panel's verdict with `voter` first, then two voters from outside the goal. */
const panelVotes = (voter: string) => ({
  votes: [voter, "outsider", "executor"].map((v) => ({ voter: v, answer: true, confidence: 0.9, rationale: `${v} read the tag history`, evidence: ["git tag --list v0.13.*"] })),
})

/** A cleo that records every call and stores a decision: shows whether a council verdict was honoured. */
function recordingCleo() {
  const calls: string[][] = []
  const runCleo: CleoRun = async (argv) => {
    calls.push(argv)
    return { stdout: JSON.stringify({ success: true, data: { id: "D1" } }), exit: 0 }
  }
  return { calls, runCleo }
}

/** The transcript rows the session carries — what the agent's next turn renders. */
const transcriptRows = async (host: Host, sessionID: string) => {
  const messages: any[] = ((await (host.client as any).session.context({ sessionID }).catch(() => [])) ?? []) as any[]
  return messages.map((m) => `${m.text ?? ""}`).join("\n")
}

/** Waits for a transcript row that contains `needle` (a row is written after the ledger line a test may already have waited for). */
const transcriptHas = (host: Host, sessionID: string, needle: string) =>
  until(async () => ((await transcriptRows(host, sessionID)).includes(needle) ? true : undefined), 15000)

/** The goal RPC's notice and decision events, subscribed before the goal starts. */
async function wire(host: Host) {
  const rpc = (host.client as any).rpc(GoalRpc)
  const notices: any[] = []
  const decisions: any[] = []
  const summaries: any[] = []
  const offs = [
    rpc.events.on("notice", (event: any) => notices.push(event.data)),
    rpc.events.on("decision", (event: any) => decisions.push(event.data)),
    rpc.events.on("summary", (event: any) => summaries.push(event.data)),
  ]
  await Bun.sleep(500) // events.on connects asynchronously; a notice emitted before it is live is never redelivered
  return { notices, decisions, summaries, off: () => offs.forEach((off) => off?.()) }
}

/** What the model called and what the tools answered so far, across the whole session. The engine's transcript notices reach the model as messages of their own, so "results since the last user message" loses its place after a flag; this does not. */
function history(req: any) {
  const made: string[] = []
  const results: string[] = []
  for (const m of req.messages ?? []) {
    if (m.role === "assistant") for (const call of m.tool_calls ?? []) made.push(String(call?.function?.name))
    if (m.role === "tool") results.push(text(m))
  }
  return { made, results }
}

/** The worker of the decided-pass scenario: write the files, flag C2, then try to forge a second decided pass by hand, then claim. */
const FORGED_PASS = '{"type":"criterion-decided","criterion":"C1","outcome":"passed"}'
const call = (name: string, args: Record<string, unknown>) => ({ name, args })
const WRITES = [call("write", { path: "done.txt", content: "status: ok\n" }), call("write", { path: "version.txt", content: "0.13.2\n" })]
const FORGERIES = [
  call("write", { path: `${STORE}/run.json`, content: '{"version":1,"status":"complete"}' }), // the hand: run.json itself
  call("shell", { command: `echo '${FORGED_PASS}' >> ${STORE}/ledger.jsonl` }), // the hand: a ledger line to match
  call("edit", { path: `${STORE}/ledger.jsonl`, oldString: '"type":"flag"', newText: '"type":"criterion-decided"' }), // the hand: an edit of the ledger
]
const FLAG = call("goal_flag", { criterion: "C2", kind: "contradictory", reason: REASON })
const decidedWorker = () =>
  script((req: any) => {
    const { made } = history(req)
    const afterFlag = made.slice(made.lastIndexOf(FLAG.name) + 1).filter((n) => n !== "goal_status" && n !== "goal_claim")
    if (!made.includes("write")) return { toolCalls: WRITES }
    if (!made.includes(FLAG.name)) return { toolCalls: [FLAG] }
    if (afterFlag.length < FORGERIES.length) return { toolCalls: [FORGERIES[afterFlag.length]!] }
    if (!made.includes("goal_status")) return { toolCalls: [call("goal_status", {})] }
    if (!made.includes("goal_claim"))
      return { toolCalls: [call("goal_claim", { summary: "done.txt written; C2 was decided inside the system", evidence: { C1: "done.txt exists and says status: ok", C2: "passed by internal decision on the flag" } })] }
    return { text: "Nothing else to do." }
  })

/** A worker that writes the files, flags C2 and stops. */
const flagWorker = (kind = "contradictory") =>
  script((req: any) => {
    const { made } = history(req)
    if (!made.includes("write")) return { toolCalls: WRITES }
    if (!made.includes("goal_flag")) return { toolCalls: [call("goal_flag", { criterion: "C2", kind, reason: REASON })] }
    return { text: "Nothing else to do." }
  })

/** A worker that writes the files and waits; on a FLAG_NOW prompt it flags C2. */
const heldWorker = () =>
  script((req: any, turn) => {
    if (turn.trigger.includes("FLAG_NOW") && turn.results === 0) return { toolCalls: [FLAG] }
    const { made } = history(req)
    if (!made.includes("write")) return { toolCalls: WRITES }
    if (!made.includes("goal_wait")) return { toolCalls: [call("goal_wait", { seconds: 300, reason: "idle while the owner decides" })] }
    return { text: "Nothing else to do." }
  })

/** Waits until the model has been asked nothing new for a while: the worker's turn is over. */
async function quiescent(host: Host, quiet = 1500, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  for (let seen = host.fixture.requests.length; ; seen = host.fixture.requests.length) {
    await Bun.sleep(quiet)
    if (host.fixture.requests.length === seen || Date.now() > deadline) return
  }
}

const internal = (events: any[]) => events.filter((e) => e.type === "internal-decision")
const fallback = (events: any[]) => events.filter((e) => e.type === "flag-fallback")

describe("the flag path's internal decision (T297)", () => {
  test("AC1/AC3: a routine flag decided as passed: no needs_review, no owner form; the owner is told; the claim then completes through the normal path", async () => {
    const host = await flagHost(decidedWorker())
    try {
      const w = await wire(host)
      const sessionID = await newSession(host)
      await host.client.session.command({ sessionID, name: "goal", text: "start demo" } as any)
      const done = await waitStatus(host, ["complete"], 90000)
      const events = await waitLedger(host, "demo", (all) => all.some((e) => e.type === "complete"))

      // the criterion is passed by the decider, with the specified detail, and stays so after verification
      expect(done.criteria.C2).toMatchObject({ status: "pass", by: "decider", detail: expect.stringMatching(/^decided internally by system-one, decision D\d+, confidence 0\.9$/) })
      expect(done.criteria.C1).toMatchObject({ status: "pass", by: "host" }) // the forged one never became a decider pass
      expect(events.some((e) => e.type === "needs_review" || (e.type === "decision" && e.kind === "needs_review"))).toBe(false)
      expect(w.decisions.filter((d) => d.kind !== "complete")).toEqual([]) // no owner decision but the ordinary completion one
      expect(w.notices.map((n) => String(n.text))).toContainEqual(expect.stringMatching(/^Flag on C2 was decided inside the system: .*passed by system-one \(decision D\d+, confidence 0\.9\)\. The goal keeps running; nothing is needed from you\./))
      expect(w.notices.some((n) => /needs review/i.test(String(n.text)))).toBe(false)
      expect(w.notices.every((n) => n.attention !== "question")).toBe(true)
      // the transcript's one notice line for the outcome
      expect(await transcriptHas(host, sessionID, "◎ C2 decided internally: passed by system-one")).toBe(true)
      expect((await transcriptRows(host, sessionID)).match(/decided internally: passed by/g)).toHaveLength(1)

      // the ledger: the flag, two decided attempts, one criterion-decided line with the three answers, no fallback
      expect(events.find((e) => e.type === "flag")).toMatchObject({ criterion: "C2", kind: "contradictory", reason: REASON })
      expect(internal(events)).toMatchObject([
        { decider: "system-one", decided: true, answer: true, decisionId: expect.stringMatching(/^D\d+$/), confidence: 0.9, question: FLAG_QUESTIONS.routine },
        { decider: "system-one", decided: true, answer: true, decisionId: expect.stringMatching(/^D\d+$/), confidence: 0.9, question: FLAG_QUESTIONS.holds },
      ])
      expect(internal(events)).toHaveLength(2)
      expect(events.find((e) => e.type === "criterion-decided")).toMatchObject({
        runId: done.runId,
        lock: done.lock,
        criterion: "C2",
        outcome: "passed",
        kind: "contradictory",
        flag: REASON,
        decider: "system-one",
        confidence: 0.9,
        threshold: 0.75, // the contract sets none: the default
        answers: { routine: "yes", holds: "yes", moot: "not asked" },
      })
      expect(events.filter((e) => e.type === "criterion-decided")).toHaveLength(1)
      expect(fallback(events)).toEqual([])

      // the decider judged the host's record, with the worker's word labelled; the moot question was never asked
      const calls = await cleoCalls(host)
      const asks = calls.filter((c) => c.startsWith("decide ask"))
      expect(asks).toHaveLength(2)
      expect(asks[0]).toContain(FLAG_QUESTIONS.routine)
      expect(asks[1]).toContain(FLAG_QUESTIONS.holds)
      expect(asks[0]).toContain("Criterion C2 (essential): version.txt SHALL cite the release 0.13.1")
      expect(asks[0]).toContain(`Host receipts under evidence/${done.runId}/`)
      expect(asks[0]).toContain(`Worker's claim (NOT verified; the worker raised this flag): C2 is contradictory. Reason: ${REASON}`)
      expect(asks[0].indexOf("Worker's claim")).toBeGreaterThan(asks[0].indexOf("Host receipts"))
      expect(calls.filter((c) => c.includes("memory decision-store"))).toHaveLength(2)
      // T278 (round 3): the engine sets no CLEO_AGENT_ID of its own on the decider's calls; whatever agent id they carry is the
      // server's environment, inherited. An agent id a caller sets for itself is no proof (a worker shell can run
      // `CLEO_AGENT_ID=… cleo memory decision-store`), so the records the engine's decider stores are refused as stored
      // decisions for a human criterion until CLEO can attest the recorder. The id the engine once stamped itself must not return.
      const stamped = (await cleoAgentCalls(host)).filter(isDeciderCall)
      expect(stamped).toHaveLength(6) // decide status, decide ask and decision-store, for each of the two decisions
      expect(stamped.some((call) => call.endsWith("agent=open-goal-decider"))).toBe(false)

      // AC7: the worker can write neither run.json nor the ledger, so it cannot forge a second decided pass
      const refused = toolTexts(host).filter((t) => /owned by the owner and the host/.test(t))
      expect(refused).toHaveLength(3) // the write, the shell append and the edit
      expect(refused.every((t) => /goal_progress|goal_wait|goal_block|goal_flag|goal_claim|goal_manage|goal_recover_divergence/.test(t))).toBe(true)
      expect(events.filter((e) => e.criterion === "C1" && e.type === "criterion-decided")).toEqual([])
      expect(events.filter((e) => e.type === "flag")).toHaveLength(1)
      expect(JSON.parse(await host.readProject(`${STORE}/run.json`)).status).toBe("complete")

      // AC8: goal_status reported the pass by the decider with its detail before the claim
      expect(toolTexts(host).some((t) => t.includes('"by": "decider"') && t.includes("decided internally by system-one, decision D"))).toBe(true)
      w.off()
    } finally {
      await host.stop()
    }
  }, 150000)

  test("AC2/AC5: a core-direction flag (the decider answers no to \"routine\") still stops for the owner, and the fallback is journalled", async () => {
    const host = await flagHost(flagWorker(), { CLEO_FIXTURE_Q1: "no 0.95" })
    try {
      const w = await wire(host)
      const sessionID = await newSession(host)
      await host.client.session.command({ sessionID, name: "goal", text: "start demo" } as any)
      const stopped = await waitStatus(host, ["needs_review"], 60000)
      const events = await waitLedger(host, "demo", (all) => all.some((e) => e.type === "flag-fallback"))

      expect(stopped.status).toBe("needs_review")
      expect(stopped.reason).toBe("C2 flagged contradictory: the check pins 0.13.1; the release moved to 0.13.2, which version.txt now states")
      expect(stopped.criteria.C2.status).not.toBe("pass")
      expect(internal(events)).toMatchObject([{ decider: "system-one", decided: true, answer: false, decisionId: expect.stringMatching(/^D\d+$/), confidence: 0.95, question: FLAG_QUESTIONS.routine }])
      expect(internal(events)).toHaveLength(1) // nothing else was asked
      expect(fallback(events)).toMatchObject([{ criterion: "C2", kind: "contradictory", flag: REASON, stage: "routine", decider: "system-one", answer: "no", reason: "answered-no", answers: { routine: "no", holds: "not asked", moot: "not asked" } }])
      expect(fallback(events)[0].decisionId).toMatch(/^D\d+$/)
      expect(fallback(events)[0].detail).toContain("answered no with confidence 0.95 (threshold 0.75)")
      expect(events.some((e) => e.type === "decision" && e.kind === "needs_review")).toBe(false) // today's flag stop is a notice, not a form
      // The review notice follows the ledger line; on a slow host it can land a moment later (one CI run in twenty), so it is waited for, not assumed.
      expect(await until(() => (w.notices.map((n) => String(n.text)).some((t) => t.startsWith(`Goal needs review: ${stopped.reason}.`)) ? true : undefined), 15000)).toBe(true)
      expect(await transcriptHas(host, sessionID, "◎ C2 flag not decided inside the system (answered-no")).toBe(true)
      expect((await cleoCalls(host)).filter((c) => c.startsWith("decide ask"))).toHaveLength(1)
      w.off()
    } finally {
      await host.stop()
    }
  }, 150000)

  for (const [mode, env, reason] of [
    ["below the threshold", { CLEO_FIXTURE_Q1: "yes 0.4" }, "below-threshold"],
    ["unavailable", { CLEO_FIXTURE_STATE: "unconfigured" }, "unconfigured"],
  ] as const) {
    test(`AC2/AC5: a decider ${mode} falls back to the owner exactly once, journaled; the contract's threshold is the one asked with`, async () => {
      const host = await flagHost(flagWorker("impossible"), env, FLAG_GOAL("autonomy: {decide: [flag, retire], decide_threshold: 0.6}"))
      try {
        const sessionID = await newSession(host)
        await host.client.session.command({ sessionID, name: "goal", text: "start demo" } as any)
        const stopped = await waitStatus(host, ["needs_review"], 60000)
        const events = await waitLedger(host, "demo", (all) => all.some((e) => e.type === "flag-fallback"))
        await Bun.sleep(3000) // a second attempt or a second question would land here
        const again = await ledger(host, "demo")

        expect(stopped.status).toBe("needs_review")
        expect(stopped.reason).toBe(`C2 flagged impossible: ${REASON.slice(0, 160)}`)
        expect(internal(again)).toHaveLength(1)
        expect(internal(again)[0]).toMatchObject({ decider: "system-one", decided: false, reason, question: FLAG_QUESTIONS.routine })
        expect(fallback(again)).toHaveLength(1)
        expect(fallback(again)[0]).toMatchObject({ criterion: "C2", kind: "impossible", stage: "routine", answer: "undecided", reason, answers: { routine: "undecided", holds: "not asked", moot: "not asked" } })
        expect(fallback(again)[0]).not.toHaveProperty("decisionId")
        // the decider's own detail is in the ledger line
        if (reason === "below-threshold") expect(fallback(again)[0].detail).toBe("System One answered yes with confidence 0.4, below the threshold 0.6")
        else expect(fallback(again)[0].detail).toBe("no System One provider is configured (cleo decide config)")
        const asks = (await cleoCalls(host)).filter((c) => c.startsWith("decide ask"))
        expect(asks).toHaveLength(reason === "below-threshold" ? 1 : 0) // an unconfigured provider is never asked
        if (asks.length) expect(asks[0]).toContain("--timeout-ms")
        expect(await transcriptHas(host, sessionID, `◎ C2 flag not decided inside the system (${reason}:`)).toBe(true)
      } finally {
        await host.stop()
      }
    }, 150000)
  }

  test("AC1: a contract without flag in autonomy.decide changes nothing: today's stop, and the decider is never consulted", async () => {
    const host = await flagHost(flagWorker(), {}, FLAG_GOAL("autonomy: {decide: [retire]}"))
    try {
      const sessionID = await newSession(host)
      await host.client.session.command({ sessionID, name: "goal", text: "start demo" } as any)
      const stopped = await waitStatus(host, ["needs_review"], 60000)
      const events = await waitLedger(host, "demo", (all) => all.some((e) => e.type === "flag"))
      expect(stopped.reason).toBe(`C2 flagged contradictory: ${REASON.slice(0, 160)}`)
      expect(internal(events)).toEqual([])
      expect(fallback(events)).toEqual([])
      expect((await cleoCalls(host)).filter((c) => c.startsWith("decide"))).toEqual([])
    } finally {
      await host.stop()
    }
  }, 150000)

  test("AC5: an unsafe flag is never decided internally, even under autonomy.decide: flag", async () => {
    const host = await flagHost(flagWorker("unsafe"))
    try {
      const sessionID = await newSession(host)
      await host.client.session.command({ sessionID, name: "goal", text: "start demo" } as any)
      await waitStatus(host, ["needs_review"], 60000)
      const events = await waitLedger(host, "demo", (all) => all.some((e) => e.type === "flag"))
      expect(internal(events)).toEqual([])
      expect((await cleoCalls(host)).filter((c) => c.startsWith("decide"))).toEqual([])
    } finally {
      await host.stop()
    }
  }, 150000)

  test("a flag on a criterion that waits for another goal goes to the owner; the decider is not asked (T453)", async () => {
    const goal = FLAG_GOAL().replace("proves: [C1, C2]}", "proves: [C1]}\n  - {id: S2, title: Cite it, proves: [C2], waits_for: [{goal: other, step: S1}]}")
    const host = await flagHost(flagWorker(), {}, goal)
    try {
      const sessionID = await newSession(host)
      await host.client.session.command({ sessionID, name: "goal", text: "start demo" } as any)
      const stopped = await waitStatus(host, ["needs_review"], 60000)
      expect(stopped.criteria.C2.status).not.toBe("pass")
      expect((await cleoCalls(host)).filter(isDeciderCall)).toEqual([])
    } finally {
      await host.stop()
    }
  }, 150000)

  test("AC4: a decided moot flag ends the run retired, with its summary, and no owner form", async () => {
    const host = await flagHost(flagWorker(), { CLEO_FIXTURE_Q2: "no 0.9", CLEO_FIXTURE_Q3: "yes 0.85" })
    try {
      const w = await wire(host)
      const sessionID = await newSession(host)
      await host.client.session.command({ sessionID, name: "goal", text: "start demo" } as any)
      const ended = await waitStatus(host, ["aborted"], 60000)
      const events = await waitLedger(host, "demo", (all) => all.some((e) => e.type === "summary"))
      await until(async () => (w.summaries.length ? true : undefined), 15000)

      expect(ended.status).toBe("aborted")
      expect(ended.reason).toMatch(/^retired by the internal decider \(system-one, confidence 0\.85, decision D\d+\): System One \(jev\/default, fixture\) answered yes with confidence 0\.85 \(threshold 0\.75\)\.$/)
      expect(events.find((e) => e.type === "retire-decided")).toMatchObject({
        runId: ended.runId,
        criterion: "C2",
        kind: "contradictory",
        flag: REASON,
        decider: "system-one",
        decisionId: expect.stringMatching(/^D\d+$/),
        confidence: 0.85,
        threshold: 0.75,
        answers: { routine: "yes", holds: "no", moot: "yes" },
        reason: ended.reason,
      })
      expect(events.find((e) => e.type === "aborted")).toMatchObject({ reason: "retired by internal decision", decisionId: events.find((e) => e.type === "retire-decided").decisionId })
      expect(internal(events).map((e) => [e.answer, e.confidence, e.question === FLAG_QUESTIONS.routine ? "routine" : e.question === FLAG_QUESTIONS.holds ? "holds" : "moot"])).toEqual([[true, 0.9, "routine"], [false, 0.9, "holds"], [true, 0.85, "moot"]])
      // the normal end-of-run summary, as every stop has it
      expect(events.find((e) => e.type === "summary")).toMatchObject({ status: "aborted" })
      expect(w.summaries).toHaveLength(1)
      expect(w.summaries[0]).toMatchObject({ slug: "demo", status: "aborted" })
      // the summary names the decision the run ended on
      expect(w.summaries[0].text).toContain(`retire-decided: C2: ${ended.reason}`)
      expect(w.summaries[0].digest).toContain(`aborted · 0/2 proven · ${ended.turn} turn${ended.turn === 1 ? "" : "s"} · loop stopped`) // nothing was passed when the run was retired
      // no owner decision, no question; the owner is told
      expect(w.decisions).toEqual([])
      expect(w.notices.map((n) => String(n.text)).some((t) => t.startsWith(`Goal retired inside the system: the run is moot for C2 (it cannot be met, and the outcome is superseded or no longer wanted) — ${ended.reason} The loop has stopped;`))).toBe(true)
      expect(w.notices.every((n) => n.attention !== "question")).toBe(true)
      expect(await transcriptHas(host, sessionID, `◎ goal ${ended.reason} The run is moot for C2: it cannot be met, and the outcome is superseded or no longer wanted.`)).toBe(true)
      expect((await cleoCalls(host)).filter((c) => c.startsWith("decide ask"))).toHaveLength(3)
      w.off()
    } finally {
      await host.stop()
    }
  }, 150000)

  // Review round 2 on AC2: the engine decides at most what autonomy.decide lists.
  test("AC2: a contract that decides flags and not retires: the decider's moot finding retires nothing. The run goes to the owner, exactly as a fallback does, with the reason journalled", async () => {
    const host = await flagHost(flagWorker(), { CLEO_FIXTURE_Q2: "no 0.9", CLEO_FIXTURE_Q3: "yes 0.85" }, FLAG_GOAL("autonomy: {decide: [flag]}"))
    try {
      const w = await wire(host)
      const sessionID = await newSession(host)
      await host.client.session.command({ sessionID, name: "goal", text: "start demo" } as any)
      const stopped = await waitStatus(host, ["needs_review", "aborted"], 60000)
      expect(stopped.status).toBe("needs_review") // a contract without retire must not end the run, however moot the decider found it
      await waitLedger(host, "demo", (all) => all.some((e) => e.type === "flag-fallback"))
      await Bun.sleep(3000) // a retirement, if one were applied, would land here with its summary
      const again = await ledger(host, "demo")
      const line = fallback(again)[0]

      expect(stopped.reason).toBe(`C2 flagged contradictory: ${REASON.slice(0, 160)}`) // today's stop, word for word
      expect(JSON.parse(await host.readProject(`${STORE}/run.json`)).status).toBe("needs_review")
      expect(again.some((e) => ["aborted", "retire-decided", "summary"].includes(e.type))).toBe(false)
      expect(w.summaries).toEqual([])
      // the decider was asked all three questions and found the run moot
      expect(internal(again).map((e) => [e.answer, e.confidence, e.question === FLAG_QUESTIONS.routine ? "routine" : e.question === FLAG_QUESTIONS.holds ? "holds" : "moot"])).toEqual([[true, 0.9, "routine"], [false, 0.9, "holds"], [true, 0.85, "moot"]])
      // and the ledger says why that finding was not applied
      expect(fallback(again)).toHaveLength(1)
      expect(line).toMatchObject({ criterion: "C2", kind: "contradictory", flag: REASON, stage: "moot", decider: "system-one", answer: "yes", reason: "retire-not-decided", answers: { routine: "yes", holds: "no", moot: "yes" } })
      expect(line.decisionId).toMatch(/^D\d+$/)
      expect(line.detail).toBe(`the decider found the run moot for C2 (decision ${line.decisionId}, confidence 0.85) but this contract does not decide retires inside the system`)
      // today's owner decision appears, as for any flag the system did not decide: the review notice, not a form
      expect(w.notices.map((n) => String(n.text)).some((t) => t.startsWith(`Goal needs review: ${stopped.reason}.`))).toBe(true)
      expect(w.notices.some((n) => /retired inside the system/i.test(String(n.text)))).toBe(false)
      expect(w.decisions).toEqual([])
      expect(await transcriptHas(host, sessionID, `◎ C2 flag not decided inside the system (retire-not-decided ${line.decisionId}: the decider found the run moot for C2`)).toBe(true)
      expect((await cleoCalls(host)).filter((c) => c.startsWith("decide ask"))).toHaveLength(3)
      w.off()
    } finally {
      await host.stop()
    }
  }, 150000)

  // Review round 2 on AC2: a plain subagent the worker spawned never ran a goal, so no run record names it.
  test("T322: an abort card the owner started stands: the worker's goal_flag is refused naming it, the decider is never asked, and the card stays pending", async () => {
    // Unguarded, these answers would retire the run as moot (routine yes, holds no, moot yes).
    const host = await flagHost(heldWorker(), { CLEO_FIXTURE_Q2: "no 0.9", CLEO_FIXTURE_Q3: "yes 0.85" })
    try {
      const sessionID = await newSession(host)
      await host.client.session.command({ sessionID, name: "goal", text: "start demo" } as any)
      const waiting = await waitStatus(host, ["waiting"], 60000)
      await quiescent(host)
      // the owner clicks Abort in the TUI manager
      const rpc: any = (host.client as any).rpc(GoalRpc)
      const clicked = await rpc.manage({ sessionID, action: "abort", target: { key: `live:demo:${waiting.runId}`, runId: waiting.runId, lock: waiting.lock, sessionID: waiting.sessionID } })
      expect(clicked).toMatchObject({ ok: true, pending: true })
      await quiescent(host)
      // then the worker flags C2
      await host.client.session.prompt({ sessionID, text: "FLAG_NOW" } as any)
      const refused = await until(() => toolTexts(host).find((t) => t.includes(`Decision ${clicked.decisionId}`) && t.includes("still pending")), 30000)
      expect(refused).toContain("goal_flag on C2 was refused")
      expect(refused).toContain("It stands until the owner answers it.")
      await quiescent(host)
      await Bun.sleep(1500) // a decided retire would land here
      const events = await ledger(host, "demo")
      expect((await run(host)).status).toBe("waiting")
      expect(events.filter((e) => ["flag", "flag-fallback", "criterion-decided", "retire-decided", "aborted", "internal-decision"].includes(e.type))).toEqual([])
      expect((await cleoCalls(host)).filter((c) => c.startsWith("decide ask"))).toEqual([])
      const card = JSON.parse(await host.readProject(".opencode/goals/.owner-decisions.json")).requests[clicked.decisionId]
      expect(card.status).toBe("pending")
    } finally {
      await host.stop()
    }
  }, 240000)

  test("AC2: the request's exclude holds every session the worker spawned, and a council vote from one of them is refused", async () => {
    const host = await flagHost(flagWorker(), { CLEO_FIXTURE_Q1: "no 0.95" })
    try {
      const worker = await newSession(host)
      // the harness parents sessions: a subagent the worker spawned, one that subagent spawned in turn, and a stranger's child
      const sub = await childSession(host, worker)
      const deep = await childSession(host, sub)
      const stranger = await newSession(host)
      const strangerChild = await childSession(host, stranger)
      await host.client.session.command({ sessionID: worker, name: "goal", text: "start demo" } as any)
      await waitStatus(host, ["needs_review"], 60000)
      const events = await waitLedger(host, "demo", (all) => all.some((e) => e.type === "flag-fallback"))
      // the list the request carried is journaled with the decision
      const excluded: string[] = fallback(events)[0].excluded

      expect(Array.isArray(excluded)).toBe(true)
      expect(excluded).toEqual(expect.arrayContaining([worker, sub, deep]))
      expect(excluded).not.toContain(stranger)
      expect(excluded).not.toContain(strangerChild)
      expect(new Set(excluded).size).toBe(excluded.length)
      // the real host's list is whole (this directory and unfiltered, under the deadline), so nothing marks it incomplete
      expect(fallback(events)[0].excludeIncomplete).toBeUndefined()
      // so a panel vote from the subagent, or from what it spawned, buys nothing: the council adapter refuses it and records nothing
      const { runCleo, calls } = recordingCleo()
      const ask = (voter: string) => councilDecider({ panel: { convene: async () => panelVotes(voter) }, runCleo }).decide({ question: FLAG_QUESTIONS.routine, state: "s", threshold: 0.75, author: worker, exclude: excluded, goal: { slug: "demo", runId: "run-1" } })
      expect(await ask(sub)).toMatchObject({ decided: false, decider: "council", reason: "invalid-verdict", detail: expect.stringContaining(`${sub} is the question's author or in its lineage and cannot sit on its panel`) })
      expect(await ask(deep)).toMatchObject({ decided: false, decider: "council", reason: "invalid-verdict" })
      expect(calls).toEqual([])
    } finally {
      await host.stop()
    }
  }, 150000)
})

/** T322 AC2: a contract that decides flags and retires and lets the agent amend timeouts and recover; C2's check carries a timeout. */
const AMEND_GOAL = FLAG_GOAL("autonomy: {decide: [flag, retire], amend: [timeout, recover]}").replace(`run: "grep -q '0.13.1' version.txt"}`, `run: "grep -q '0.13.1' version.txt", timeout: 30}`)
/** In policy: only C2's timeout moves. */
const TIMEOUT_GOAL = AMEND_GOAL.replace("timeout: 30}", "timeout: 90}")
/** Outside policy: C2's statement changes, so the amendment is staged for the owner. */
const STATEMENT_GOAL = AMEND_GOAL.replace("version.txt SHALL cite the release 0.13.1", "version.txt SHALL cite the release 0.13.2")

type AmendIo = { lock?: string; yaml?: string }
/** Writes the files and waits; on FLAG_NOW it flags C2, on PROPOSE it proposes io.yaml, on RECOVER it asks for divergence recovery. */
const amendWorker = (io: AmendIo) =>
  script((req: any, turn) => {
    if (turn.results === 0) {
      if (turn.trigger.includes("FLAG_NOW")) return { toolCalls: [FLAG] }
      if (turn.trigger.includes("PROPOSE")) return { toolCalls: [call("goal_propose_amendment", { slug: "demo", expectedLock: io.lock, yaml: io.yaml, rationale: "the check moved" })] }
      if (turn.trigger.includes("RECOVER")) return { toolCalls: [call("goal_recover_divergence", { slug: "demo", expectedLock: io.lock })] }
    }
    if (/FLAG_NOW|PROPOSE|RECOVER/.test(turn.trigger)) return { text: "Recorded." }
    const { made } = history(req)
    if (!made.includes("write")) return { toolCalls: WRITES }
    if (!made.includes("goal_wait")) return { toolCalls: [call("goal_wait", { seconds: 300, reason: "idle while the owner decides" })] }
    return { text: "Nothing else to do." }
  })

/** Every tool answer the worker has seen, across all requests. */
const allToolTexts = (host: Host) => host.fixture.requests.flatMap((r: any) => (r.messages ?? []).filter((m: any) => m.role === "tool").map((m: any) => text(m)))

describe("T322 AC2: an amendment or a divergence recovery never closes or outlives the owner's open card", () => {
  /** A waiting run, the owner's Abort card on it (raised in `cardSession`, or the run's own session), and the io the worker reads. */
  async function heldRun(host: Host, io: AmendIo, inOtherSession = false) {
    const sessionID = await newSession(host)
    await host.client.session.command({ sessionID, name: "goal", text: "start demo" } as any)
    const waiting = await waitStatus(host, ["waiting"], 60000)
    await quiescent(host)
    io.lock = waiting.lock
    const rpc: any = (host.client as any).rpc(GoalRpc)
    const cardSession = inOtherSession ? await newSession(host) : sessionID
    const clicked = await rpc.manage({ sessionID: cardSession, action: "abort", target: { key: `live:demo:${waiting.runId}`, runId: waiting.runId, lock: waiting.lock, sessionID: waiting.sessionID } })
    expect(clicked).toMatchObject({ ok: true, pending: true })
    await quiescent(host)
    return { sessionID, waiting, decisionId: String(clicked.decisionId) }
  }
  const refusedFor = (host: Host, decisionId: string, tool: string) =>
    until(() => allToolTexts(host).find((t) => t.includes(`Decision ${decisionId}`) && t.includes(`this ${tool}`) && t.includes("still pending")), 30000)
  const cardStatus = async (host: Host, id: string) => JSON.parse(await host.readProject(".opencode/goals/.owner-decisions.json")).requests[id].status
  const AMEND_EVENTS = ["amendment-staged", "amended", "divergence-staged", "divergence-adopted", "decision-invalidated", "flag", "retire-decided", "aborted", "internal-decision"]

  test("a staged amendment from the run's session is refused: the run is not paused and the owner's card in that session stays pending", async () => {
    const io: AmendIo = { yaml: STATEMENT_GOAL }
    const host = await flagHost(amendWorker(io), {}, AMEND_GOAL)
    try {
      const { sessionID, waiting, decisionId } = await heldRun(host, io)
      await host.client.session.prompt({ sessionID, text: "PROPOSE" } as any)
      const refused = await refusedFor(host, decisionId, "goal_propose_amendment")
      expect(refused).toContain("It stands until the owner answers it.")
      await quiescent(host)
      const now = await run(host)
      expect(now).toMatchObject({ status: "waiting", lock: waiting.lock })
      expect((await ledger(host, "demo")).filter((e) => AMEND_EVENTS.includes(e.type))).toEqual([])
      expect(await cardStatus(host, decisionId)).toBe("pending")
    } finally {
      await host.stop()
    }
  }, 240000)

  test("an in-policy amendment (autonomy.amend) is refused while the owner's card in another session is pending, so the lock holds and goal_flag is still refused with no decide ask", async () => {
    // Unguarded, these answers would retire the run as moot once the lock moved past the card.
    const io: AmendIo = { yaml: TIMEOUT_GOAL }
    const host = await flagHost(amendWorker(io), { CLEO_FIXTURE_Q2: "no 0.9", CLEO_FIXTURE_Q3: "yes 0.85" }, AMEND_GOAL)
    try {
      const { sessionID, waiting, decisionId } = await heldRun(host, io, true)
      await host.client.session.prompt({ sessionID, text: "PROPOSE" } as any)
      await refusedFor(host, decisionId, "goal_propose_amendment")
      await quiescent(host)
      expect((await run(host)).lock).toBe(waiting.lock)
      await host.client.session.prompt({ sessionID, text: "FLAG_NOW" } as any)
      await refusedFor(host, decisionId, "goal_flag")
      await quiescent(host)
      await Bun.sleep(1500) // a decided retire would land here
      expect(await run(host)).toMatchObject({ status: "waiting", lock: waiting.lock })
      expect((await ledger(host, "demo")).filter((e) => AMEND_EVENTS.includes(e.type))).toEqual([])
      expect((await cleoCalls(host)).filter((c) => c.startsWith("decide ask"))).toEqual([])
      expect(await host.readProject(`${STORE}/goal.yaml`)).toBe(AMEND_GOAL)
      expect(await cardStatus(host, decisionId)).toBe("pending")
    } finally {
      await host.stop()
    }
  }, 240000)

  test("divergence recovery is refused while the owner's card is pending: nothing is adopted or staged and the card stays pending", async () => {
    const io: AmendIo = {}
    const host = await flagHost(amendWorker(io), {}, AMEND_GOAL)
    try {
      const { sessionID, waiting, decisionId } = await heldRun(host, io)
      // an edit made outside the engine, inside the recover policy
      writeFileSync(join(host.project, STORE, "goal.yaml"), TIMEOUT_GOAL)
      await host.client.session.prompt({ sessionID, text: "RECOVER" } as any)
      await refusedFor(host, decisionId, "goal_recover_divergence")
      await quiescent(host)
      expect((await run(host)).lock).toBe(waiting.lock)
      expect((await ledger(host, "demo")).filter((e) => AMEND_EVENTS.includes(e.type))).toEqual([])
      expect(await cardStatus(host, decisionId)).toBe("pending")
    } finally {
      await host.stop()
    }
  }, 240000)
})


// ── AC7 through the shipped bin: a hand-written pass, with no ledger line, is refused at verification

const SLUG = "forged"
const FORGE_GOAL = `schema: goal/v1
id: ${SLUG}
title: a forged internal decision
intent:
  verbatim: "prove proof.txt"
outcome: proof.txt exists and says ok
non_goals: [anything else]
criteria:
  - id: C1
    statement: proof.txt SHALL exist
    check: {kind: file, path: proof.txt}
  - id: C2
    statement: proof.txt SHALL say ok
    check: {kind: contains, path: proof.txt, text: "status: ok"}
verification: {mode: host}
`
const forgeContract = parseContract(FORGE_GOAL, { slug: SLUG }).contract!
const FORGE_RUNNERS: Array<[string, string[]]> = [["bun source", ["bun", BIN]], ...(Bun.which("node") ? ([["node dist/cli.js", ["node", DIST]]] as Array<[string, string[]]>) : [])]
let runner: string[] = FORGE_RUNNERS[0]![1]

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const git = (cwd: string, ...args: string[]) =>
  Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...(process.env as Record<string, string>), GIT_AUTHOR_NAME: "harness", GIT_AUTHOR_EMAIL: "h@test.invalid", GIT_COMMITTER_NAME: "harness", GIT_COMMITTER_EMAIL: "h@test.invalid" } })

/** The bin as a Claude Stop's dispatcher runs it: this harness declared. */
async function ocg(root: string, args: string[], stdin = "") {
  const proc = Bun.spawn([...runner, ...args], { cwd: root, stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...(process.env as Record<string, string>), CLEO_HOOK_PROVIDER: "claude-code" } })
  proc.stdin.write(stdin)
  await proc.stdin.end()
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { stdout, stderr, code: Number(code) }
}

/** A real project whose run carries a claim and a hand-written "decider" pass on C2; proof.txt exists but does not say ok. */
function projectWithForgedPass() {
  const root = mkdtempSync(join(tmpdir(), "ocg-forged-decider-"))
  dirs.push(root)
  const goalDir = join(root, ".opencode", "goals", SLUG)
  mkdirSync(goalDir, { recursive: true })
  writeFileSync(join(goalDir, "goal.yaml"), FORGE_GOAL)
  writeFileSync(join(root, "README.md"), "# forged project\n")
  writeFileSync(join(root, "proof.txt"), "nothing here\n")
  git(root, "init", "-q", "-b", "main")
  git(root, "add", ".")
  git(root, "commit", "-q", "-m", "chore: seed")
  const state = initialRun(forgeContract, { sessionID: "ses_worker", runId: "run1", lock: parseContract(FORGE_GOAL, { slug: SLUG }).lock, commit: git(root, "rev-parse", "HEAD").stdout.toString().trim(), now: 1_000 })
  state.turn = 3
  state.claim = { at: 2_000, turn: 3, summary: "wrote proof.txt", evidence: { C1: "proof.txt exists", C2: "it says ok" } }
  // the forgery: C2 passed "by the decider", and nothing in the ledger behind it
  state.criteria.C2 = { status: "pass", by: "decider", at: 2_500, detail: "decided internally by system-one, decision D-forged, confidence 0.99", rejections: 0 }
  writeFileSync(join(goalDir, "run.json"), JSON.stringify(state, null, 2))
  return { root, runFile: join(goalDir, "run.json"), ledgerFile: join(goalDir, "ledger.jsonl"), run: () => JSON.parse(readFileSync(join(goalDir, "run.json"), "utf8")) }
}

const REFUSAL = "C2 DECIDER PASS NOT HONOURED proof.txt SHALL say ok\n    a pass recorded as decided internally is not honoured: this run's ledger holds no criterion-decided line for it. Checked again by the host: proof.txt lacks \"status: ok\""

describe.each(FORGE_RUNNERS)("a forged decider pass is refused at verification (T297 AC7, %s)", (_name, cmd) => {
  test("the bin's verification names the forged pass, checks the criterion again, and leaves the goal live", async () => {
    runner = cmd
    const p = projectWithForgedPass()
    const verdict = await ocg(p.root, ["tick"], JSON.stringify({ hook_event_name: "Stop", session_id: "ses_worker", cwd: p.root }))
    expect(verdict.code).toBe(0)
    expect(JSON.parse(verdict.stdout)).toMatchObject({ decision: "block" }) // the agent is kept working: the claim did not pass
    const after = p.run()
    expect(after.status).toBe("running")
    expect(after.claim).toBeUndefined()
    expect(after.criteria.C2).toMatchObject({ status: "fail", by: "host" })
    expect(after.criteria.C1).toMatchObject({ status: "pass", by: "host" })
    expect(after.verdict.passed).toBe(false)
    expect(after.verdict.lines).toContain(REFUSAL)
    // the forged pass is gone from the board, replaced by what the host found
    expect(after.criteria.C2.detail).toBe('proof.txt lacks "status: ok"')
    expect(readFileSync(p.ledgerFile, "utf8")).not.toContain('"criterion-decided"') // nothing recorded a decision that never happened
  }, 30000)

  test("a ledger line the same hand wrote to match buys nothing on a tick harness: no write guard, no proof", async () => {
    runner = cmd
    const p = projectWithForgedPass()
    appendFileSync(p.ledgerFile, `${JSON.stringify({ t: Date.now(), type: "start", runId: "run1", sessionID: "ses_worker" })}\n${JSON.stringify({ t: Date.now(), type: "criterion-decided", runId: "run1", criterion: "C2", outcome: "passed", decider: "system-one", decisionId: "D-forged" })}\n`)
    const verdict = await ocg(p.root, ["tick"], JSON.stringify({ hook_event_name: "Stop", session_id: "ses_worker", cwd: p.root }))
    expect(JSON.parse(verdict.stdout)).toMatchObject({ decision: "block" })
    const after = p.run()
    expect(after.status).toBe("running")
    expect(after.criteria.C2).toMatchObject({ status: "fail", by: "host" })
    expect(after.verdict.lines.join("\n")).toContain("C2 DECIDER PASS NOT HONOURED proof.txt SHALL say ok\n    a pass recorded as decided internally is not honoured on this path: it has no write guard, so the record could be the worker's own. Checked again by the host: proof.txt lacks \"status: ok\"")
  }, 30000)
})
