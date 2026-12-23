import { describe, expect, test } from "bun:test"
import { RETIRE_QUESTION } from "../../src/engine/retire-decision"
import { GoalRpc } from "../../src/rpc"
import { goalHost, ledger, newSession, run, script, text, waitLedger, waitStatus } from "./goal.helpers"
import { until, type ChatRequest, type Reply } from "./harness"

// T297 AC5 — a routine retire at the process boundary: a real OpenCode server
// runs the plugin, and `cleo` is a fixture bin on PATH that answers the
// internal decider's one question from CLEO_FIXTURE_RETIRE ("yes 0.9"). Under
// autonomy.decide: [retire] an abort or archive that goal_manage would confirm
// with the owner goes to the decider first. A confident yes retires the run on
// the owner-act path with no owner form — from the goal's own worker too; a no,
// an undecided answer, a contract without retire, or a waiting kind:human
// criterion is today's native confirmation. The decider's word authorizes an
// abort or an archive and nothing else: the same worker's approve and bless
// stay refused.

const RETIRE_GOAL = (autonomy: string, extra = "") => `schema: goal/v1
id: demo
title: A moot run is retired inside the system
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
${extra}plan:
  - {id: S1, title: Write the files, proves: [C1, C2]}
${autonomy}
verification: {mode: host}
`
const RETIRE = "autonomy: {decide: [retire]}"
const HUMAN = `  - id: C3
    statement: the owner signed the release
    essential: false
    check: {kind: human, ask: "Did the owner sign the release?"}
`
const REASON = "the check pins 0.13.1; the release moved to 0.13.2, which version.txt now states"
const CLAIM = "the release moved on; this run's outcome is superseded"
const STORE = ".opencode/goals/demo"
const YES = "yes 0.9" // clearly above the default threshold 0.75
const NO = "no 0.9"
const LOW = "yes 0.4" // clearly below it

// A fixture `cleo` on PATH (T198). `decide status` answers reachable; `decide ask` answers the retire question
// from CLEO_FIXTURE_RETIRE and fails on any other question; `memory decision-store` gives D-ids in order. Every
// call is logged as one line beside this file (a multi-line --state is flattened), so a test can prove what was
// and was not asked.
const CLEO = `#!/bin/sh
dir="$(dirname "$0")"
printf '%s\\n' "$(printf '%s' "$*" | tr '\\n' ' ')" >> "$dir/cleo-calls.jsonl"
case "$1" in
  --version) echo '{"success":true,"data":{"version":"0.0.0-fixture"}}' ;;
  doctor) echo '{"success":true,"data":{"projectId":"fixture"}}' ;;
  memory) echo "{\\"success\\":true,\\"data\\":{\\"id\\":\\"D$(grep -c 'decision-store' "$dir/cleo-calls.jsonl")\\",\\"type\\":\\"technical\\"}}" ;;
  decide)
    if [ "$2" = status ]; then
      echo "{\\"success\\":true,\\"data\\":{\\"state\\":\\"\${CLEO_FIXTURE_STATE:-reachable}\\",\\"profile\\":\\"jev/default\\",\\"spend\\":{\\"month\\":\\"2026-12\\",\\"spentMicros\\":0,\\"reservedMicros\\":0,\\"capMicros\\":1000000,\\"capReached\\":false}}}"
      exit 0
    fi
    # T325: a test can stand in for another process that moves the run while the decider is asked.
    [ -f "$dir/on-ask.js" ] && bun "$dir/on-ask.js"
    q=""; prev=""
    for a in "$@"; do [ "$prev" = --question ] && q="$a"; prev="$a"; done
    case "$q" in
      *"retiring it changes no core direction"*) v="$(cat "$dir/retire-answer" 2>/dev/null)"; [ -n "$v" ] || v="\${CLEO_FIXTURE_RETIRE:?the test names the retire answer}" ;;
      *) v="" ;;
    esac
    set -- $v
    if [ -z "$1" ]; then echo "fixture cleo: unexpected question: $q" >&2; exit 2; fi
    echo "{\\"success\\":true,\\"data\\":{\\"profile\\":\\"jev/default\\",\\"model\\":\\"fixture\\",\\"answer\\":{\\"type\\":\\"noul\\",\\"value\\":$([ "$1" = yes ] && echo true || echo false),\\"confidence\\":$2},\\"source\\":\\"provider\\",\\"latencyMs\\":5,\\"costUsd\\":0.0007}}"
    ;;
  *) echo "fixture cleo: unexpected $*" >&2; exit 2 ;;
esac
`

type Host = Awaited<ReturnType<typeof goalHost>>

/** The host with the fixture cleo first on PATH and the goal on disk. */
function retireHost(worker: ReturnType<typeof script>, env: Record<string, string>, goal = RETIRE_GOAL(RETIRE)) {
  return goalHost(worker, { ".bin/cleo": CLEO, [`${STORE}/goal.yaml`]: goal }, { env: { PATH: `.bin:${process.env.PATH}`, ...env }, executable: [".bin/cleo"] })
}

const call = (name: string, args: Record<string, unknown>) => ({ name, args })

/** What the model called and what the tools answered so far, across the whole session (a transcript notice of the engine's is a message of its own, so "results since the last user message" loses its place). */
function history(req: ChatRequest) {
  const made: string[] = []
  const results: string[] = []
  for (const m of req.messages ?? []) {
    if (m.role === "assistant") for (const c of (m.tool_calls ?? []) as any[]) made.push(String(c?.function?.name))
    if (m.role === "tool") results.push(text(m))
  }
  return { made, results }
}

/** Every cleo call the fixture logged, as its argv. */
async function cleoCalls(host: Host): Promise<string[]> {
  return (await host.readProject(".bin/cleo-calls.jsonl").catch(() => "")).trim().split("\n").filter(Boolean)
}

/** The transcript rows the session carries — what the agent's next turn renders. */
const transcriptRows = async (host: Host, sessionID: string) => {
  const messages: any[] = ((await (host.client as any).session.context({ sessionID }).catch(() => [])) ?? []) as any[]
  return messages.map((m) => `${m.text ?? ""}`).join("\n")
}

/** Waits for a transcript row that contains `needle` (a row is written after the ledger line a test may already have waited for). */
const transcriptHas = (host: Host, sessionID: string, needle: string) =>
  until(async () => ((await transcriptRows(host, sessionID)).includes(needle) ? true : undefined), 15000)

/** Waits until the model has been asked nothing new for a while: the worker's turn is over. */
async function quiescent(host: Host, quiet = 1500, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  for (let seen = host.fixture.requests.length; ; seen = host.fixture.requests.length) {
    await Bun.sleep(quiet)
    if (host.fixture.requests.length === seen || Date.now() > deadline) return
  }
}

/** The goal RPC's notice and decision events, subscribed before the goal starts. */
async function wire(host: Host) {
  const rpc = (host.client as any).rpc(GoalRpc)
  const notices: any[] = []
  const decisions: any[] = []
  const offs = [rpc.events.on("notice", (event: any) => notices.push(event.data)), rpc.events.on("decision", (event: any) => decisions.push(event.data))]
  await Bun.sleep(500) // events.on connects asynchronously; an event emitted before it is live is never redelivered
  return { notices, decisions, off: () => { for (const off of offs) off?.() } }
}

/** The native form the engine asked in the session, by one of its option labels. */
async function formWith(host: Host, sessionID: string, label: string) {
  const listed: any[] = await (host.client.session.form as any).list({ sessionID })
  return listed.find((f) => f.fields.some((field: any) => field.options?.some((o: any) => o.label === label)))
}

type Io = { action?: string; target?: Record<string, unknown>; arg?: string }
type First = (made: string[]) => Reply | undefined

const WRITES = [call("write", { path: "done.txt", content: "status: ok\n" }), call("write", { path: "version.txt", content: "0.13.2\n" })]
const FLAG = call("goal_flag", { criterion: "C2", kind: "contradictory", reason: REASON })

/** Write the files, then flag C2 contradictory (the goal stops for review, with the flag recorded). */
const flagged: First = (made) => (!made.includes("write") ? { toolCalls: WRITES } : !made.includes("goal_flag") ? { toolCalls: [FLAG] } : undefined)
/** Write the files, then wait: a healthy run with nothing against it. */
const idled: First = (made) => (!made.includes("write") ? { toolCalls: WRITES } : made.includes("goal_wait") ? undefined : { toolCalls: [call("goal_wait", { seconds: 300, reason: "idle while the test asks for a retire" })] })

/** A worker that does `first` until it is done and then idles; on each ACT_NOW prompt it asks goal_manage for the
 *  queued act; and when the engine asks it to present the owner's confirmation, it does (the question tool). */
function retireWorker(io: Io, first: First) {
  const asked = new Set<string>()
  return script((req, turn) => {
    if (turn.trigger.includes("ACT_NOW") && turn.results === 0)
      return { toolCalls: [call("goal_manage", { action: io.action, target: io.target, ...(io.arg ? { arg: io.arg } : {}) })] }
    const lines = req.messages.map(text).join("\n").split("\n")
    const payload = lines.findLast((s) => s.startsWith("GOAL_DECISION_JSON:"))
    const presentation = lines.findLast((s) => s.startsWith("GOAL_DECISION_ASK:"))
    if (payload && presentation && !asked.has(presentation)) {
      asked.add(presentation)
      return { toolCalls: [{ name: "question", args: JSON.parse(payload.slice("GOAL_DECISION_JSON:".length)) }] }
    }
    return first(history(req).made) ?? { text: "Nothing else to do." }
  })
}

/** Sends ACT_NOW to the worker's session: its next turn calls goal_manage with the queued act. */
async function act(host: Host, sessionID: string, io: Io, action: string, state: Record<string, any>, arg?: string) {
  Object.assign(io, { action, target: { key: `live:demo:${state.runId}`, runId: state.runId, lock: state.lock, sessionID: state.sessionID }, arg })
  await host.client.session.prompt({ sessionID, text: `ACT_NOW ${action}${arg ? ` ${arg}` : ""}` } as any)
}

const internal = (events: any[]) => events.filter((e) => e.type === "internal-decision")
const fallback = (events: any[]) => events.filter((e) => e.type === "retire-fallback")
const oneAsk = async (host: Host) => {
  const asks = (await cleoCalls(host)).filter((c) => c.startsWith("decide ask"))
  expect(asks).toHaveLength(1)
  return asks[0]!
}

/** A session the harness parents to `parentID`: what a subagent the worker spawned looks like to the host. */
async function childSession(host: Host, parentID: string): Promise<string> {
  const session: any = await host.client.session.create({ location: host.location, parentID, agent: "build", model: { providerID: "fixture", id: "test" } } as any)
  return session.id as string
}

/** A stopped run (needs_review after the flag), its worker's session, and the events so far. */
async function flaggedRun(host: Host) {
  const sessionID = await newSession(host)
  await host.client.session.command({ sessionID, name: "goal", text: "start demo" } as any)
  const stopped = await waitStatus(host, ["needs_review"], 60000)
  await waitLedger(host, "demo", (all) => all.some((e) => e.type === "flag"))
  await quiescent(host)
  return { sessionID, stopped }
}

describe("a routine retire is decided inside the system (T297 AC5)", () => {
  test("a flagged moot run is retired by its own worker on a decided yes: aborted on the owner-act path, journaled, no owner form; then archived the same way", async () => {
    const io: Io = {}
    const host = await retireHost(retireWorker(io, flagged), { CLEO_FIXTURE_RETIRE: YES })
    try {
      const w = await wire(host)
      const { sessionID, stopped } = await flaggedRun(host)
      // Review round 2 on #127 (finding 2), for this path too: a plain subagent the worker spawned never ran a goal,
      // so no run record names it; only the host's session list does. A stranger and the stranger's child stay free to decide.
      const spawned = await childSession(host, sessionID)
      const stranger = await newSession(host)
      const strangerChild = await childSession(host, stranger)
      const before = w.notices.length
      await act(host, sessionID, io, "abort", stopped, CLAIM)
      const ended = await waitStatus(host, ["aborted"], 60000)
      // the decided retire's last ledger line: the trace of the executed manage act
      const events = await waitLedger(host, "demo", (all) => all.some((e) => e.type === "manager-action" && e.action === "abort"))
      // the abort's own transcript line names the decider, never the owner
      expect(await transcriptHas(host, sessionID, "◎ goal retired by the internal decider (system-one, confidence 0.9, decision D")).toBe(true)
      expect(await transcriptRows(host, sessionID)).not.toMatch(/aborted by you|owner aborted the goal/)
      await quiescent(host)
      await Bun.sleep(2000) // a second decision, or the owner's confirmation, would land here

      // the run is terminal
      expect(ended.status).toBe("aborted")
      expect(JSON.parse(await host.readProject(`${STORE}/run.json`)).status).toBe("aborted")

      // the decision, the act it authorized, and nothing refused: the worker's retire ran on the decider's word
      const decided = events.find((e) => e.type === "retire-decided")!
      expect(decided).toMatchObject({ runId: ended.runId, lock: ended.lock, action: "abort", actorSessionID: sessionID, decider: "system-one", decisionId: expect.stringMatching(/^D\d+$/), confidence: 0.9, threshold: 0.75, standing: "worker" })
      expect(decided.reason).toMatch(/^retired by the internal decider \(system-one, confidence 0\.9, decision D\d+\): System One \(jev\/default, fixture\) answered yes with confidence 0\.9 \(threshold 0\.75\)\.$/)
      // the run's own record says the same: an owner-facing record never says the owner aborted it
      expect(ended.reason).toBe(decided.reason)
      expect(JSON.parse(await host.readProject(`${STORE}/run.json`)).reason).toBe(decided.reason)
      expect(events.find((e) => e.type === "aborted")).toMatchObject({ reason: "decider", decider: "system-one", decisionId: decided.decisionId, confidence: 0.9 })
      // the list the request carried is journaled with the decision: the caller and what it spawned, nobody else
      expect(decided.excluded).toEqual(expect.arrayContaining([sessionID, spawned]))
      expect(decided.excluded).not.toContain(stranger)
      expect(decided.excluded).not.toContain(strangerChild)
      expect(new Set(decided.excluded).size).toBe(decided.excluded.length)
      expect(events.find((e) => e.type === "authority-act")).toMatchObject({ action: "abort", actorSessionID: sessionID, agent: "build", source: "tool", authority: "decider", standing: "worker", runId: ended.runId, lock: ended.lock, decider: "system-one", decisionId: decided.decisionId, confidence: 0.9, ok: true })
      expect(events.filter((e) => e.type === "authority-act")).toHaveLength(1)
      expect(internal(events)).toMatchObject([{ decider: "system-one", decided: true, answer: true, decisionId: decided.decisionId, confidence: 0.9, question: RETIRE_QUESTION }])
      expect(fallback(events)).toEqual([])
      expect(events.filter((e) => e.type === "lineage-refused" || e.type === "parent-act")).toEqual([])
      expect(events.find((e) => e.type === "manager-action")).toMatchObject({ actorSessionID: sessionID, targetRunId: ended.runId, action: "abort", ok: true, as: "decider" })
      const order = events.map((e) => e.type)
      expect(order.lastIndexOf("internal-decision")).toBeLessThan(order.lastIndexOf("aborted"))
      expect(order.lastIndexOf("aborted")).toBeLessThan(order.lastIndexOf("authority-act"))
      expect(order.lastIndexOf("authority-act")).toBeLessThan(order.lastIndexOf("retire-decided"))
      expect(order.lastIndexOf("retire-decided")).toBeLessThan(order.lastIndexOf("manager-action"))

      // no owner form, no decision and no question since the retire was asked: the owner was not asked
      // (the flag's own needs-review notice before it is today's stop, not the retire's)
      const settled = await ledger(host, "demo")
      expect(w.decisions).toEqual([])
      expect(settled.filter((e) => e.type === "decision" || e.type === "decision-form-asked")).toEqual([])
      expect(settled.filter((e) => e.type === "retire-decided" || e.type === "retire-fallback")).toEqual([decided])
      expect(await formWith(host, sessionID, "Abort selected goal")).toBeUndefined()
      expect(w.notices.slice(before).filter((n) => n.attention === "question")).toEqual([])

      // one transcript line for the outcome
      expect((await transcriptRows(host, sessionID)).match(/goal retired by the internal decider \(system-one, confidence 0.9, decision D\d+\)/g)).toHaveLength(1)

      // the decider judged the host's record, with the worker's words labelled and the caller's claim last
      const ask = await oneAsk(host)
      expect(ask).toContain(RETIRE_QUESTION)
      expect(ask).toContain(`Host's record of the run: needs_review — C2 flagged contradictory: ${REASON}`)
      expect(ask).toContain("Flags the worker raised (NOT verified; 1 recorded)")
      expect(ask).toContain("C2: contradictory at ")
      expect(ask).toContain("  - C1 (file, essential): unknown; rejected 0 time(s).")
      expect(ask).toContain("  - S1 active: Write the files")
      expect(ask).toContain(`Caller's claim (NOT verified; the session asking for this abort): ${CLAIM}`)
      expect(ask.indexOf("Caller's claim")).toBeGreaterThan(ask.indexOf("Host's record of each criterion:"))
      expect((await cleoCalls(host)).filter((c) => c.includes("memory decision-store"))).toHaveLength(1)

      // the worker was told which happened
      const request = [...host.fixture.requests].reverse().find((r) => history(r).made.includes("goal_manage"))!
      expect(history(request).results.some((t) => t.includes("Abort decided inside the system: retired by the internal decider (system-one, confidence 0.9, decision D") && t.includes('"actionExecuted": true') && t.includes("The owner was not asked."))).toBe(true)

      // …and the same worker then archives the retired run on a second decided yes: still no click,
      // and the decision's lines follow the folder into the archive
      await act(host, sessionID, io, "archive", ended)
      const archived = await until(async () => {
        const all = (await host.readProject(".opencode/goals-archive/demo/ledger.jsonl").catch(() => "")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
        return all.some((e) => e.type === "manager-action" && e.action === "archive") ? all : undefined
      }, 30000)
      await quiescent(host)
      await Bun.sleep(2000) // the owner's confirmation would land here
      const filed = archived.find((e) => e.type === "retire-decided" && e.action === "archive")!
      expect(filed).toMatchObject({ runId: ended.runId, lock: ended.lock, actorSessionID: sessionID, decider: "system-one", decisionId: expect.stringMatching(/^D\d+$/), confidence: 0.9, threshold: 0.75, standing: "worker" })
      expect(filed.decisionId).not.toBe(decided.decisionId)
      const filedAct = archived.find((e) => e.type === "authority-act" && e.action === "archive")!
      expect(filedAct).toMatchObject({ actorSessionID: sessionID, source: "tool", authority: "decider", standing: "worker", decisionId: filed.decisionId })
      expect(filedAct).not.toHaveProperty("ok") // an archive's receipt is written before the folder moves
      expect(archived.find((e) => e.type === "manager-action" && e.action === "archive")).toMatchObject({ actorSessionID: sessionID, targetRunId: ended.runId, as: "decider", ok: true })
      expect(archived.filter((e) => e.type === "retire-decided").map((e) => e.action)).toEqual(["abort", "archive"]) // the abort's lines moved with the folder
      expect(archived.filter((e) => e.type === "internal-decision")).toHaveLength(2) // one per decided act
      expect(await host.readProject(`${STORE}/run.json`).catch(() => "gone")).toBe("gone")
      expect(w.decisions).toEqual([])
      expect(await formWith(host, sessionID, "Archive selected goal")).toBeUndefined()
      expect((await cleoCalls(host)).filter((c) => c.startsWith("decide ask"))).toHaveLength(2)
      // the abort's own line, and the archive's notice: both name the decider
      expect((await transcriptRows(host, sessionID)).match(/retired by the internal decider \(system-one, confidence 0\.9, decision D\d+\)/g)).toHaveLength(2)
      expect((await transcriptRows(host, sessionID)).match(/goal archived inside the system:/g)).toHaveLength(1)
      const last = [...host.fixture.requests].reverse().find((r) => history(r).made.filter((n) => n === "goal_manage").length >= 2)!
      expect(history(last).results.some((t) => t.includes("Archive decided inside the system: retired by the internal decider (system-one, confidence 0.9, decision D"))).toBe(true)
      w.off()
    } finally {
      await host.stop()
    }
  }, 150000)

  test("a decided no: the native confirmation appears exactly as today, nothing executes, and the fallback is journaled", async () => {
    const io: Io = {}
    const host = await retireHost(retireWorker(io, flagged), { CLEO_FIXTURE_RETIRE: NO })
    try {
      const w = await wire(host)
      const { sessionID, stopped } = await flaggedRun(host)
      await act(host, sessionID, io, "abort", stopped, CLAIM)
      const events = await waitLedger(host, "demo", (all) => all.some((e) => e.type === "retire-fallback"))
      const form = await until(() => formWith(host, sessionID, "Abort selected goal"), 30000)

      expect(form).toBeDefined()
      expect(form.fields[0].options.map((o: any) => o.label)).toContain("Abort selected goal")
      expect((await run(host)).status).toBe("needs_review")
      expect(internal(events)).toMatchObject([{ decider: "system-one", decided: true, answer: false, decisionId: expect.stringMatching(/^D\d+$/), confidence: 0.9, question: RETIRE_QUESTION }])
      expect(internal(events)).toHaveLength(1)
      expect(fallback(events)).toMatchObject([{ runId: stopped.runId, lock: stopped.lock, action: "abort", actorSessionID: sessionID, standing: "worker", decider: "system-one", answer: "no", reason: "answered-no", decisionId: internal(events)[0].decisionId }])
      expect(fallback(events)[0].detail).toContain("answered no with confidence 0.9 (threshold 0.75)")
      expect(events.some((e) => ["aborted", "authority-act", "retire-decided"].includes(e.type))).toBe(false)
      expect(events.find((e) => e.type === "decision" && e.kind === "owner-operation").choices).toContainEqual({ label: "Abort selected goal", act: "abort" })
      expect(w.decisions.map((d) => d.kind)).toEqual(["owner-operation"])
      expect(await transcriptRows(host, sessionID)).not.toMatch(/retired by the internal decider|archived inside the system/)
      expect((await oneAsk(host)).indexOf("Caller's claim")).toBeGreaterThan(0)

      const request = [...host.fixture.requests].reverse().find((r) => history(r).made.includes("goal_manage"))!
      expect(history(request).results.some((t) => t.includes("Native abort confirmation offered for demo; no operation executed yet. Waiting for the owner's confirmation because the internal decider answered no (decision D") && t.includes('"pending": true'))).toBe(true)
      w.off()
    } finally {
      await host.stop()
    }
  }, 150000)

  test("a contract without retire in autonomy.decide changes nothing: the confirmation appears and the decider is never called", async () => {
    const io: Io = {}
    const host = await retireHost(retireWorker(io, flagged), { CLEO_FIXTURE_RETIRE: YES }, RETIRE_GOAL(""))
    try {
      const { sessionID, stopped } = await flaggedRun(host)
      await act(host, sessionID, io, "abort", stopped, CLAIM)
      const events = await waitLedger(host, "demo", (all) => all.some((e) => e.type === "decision" && e.kind === "owner-operation"))
      await until(() => formWith(host, sessionID, "Abort selected goal"), 30000)
      await quiescent(host)

      expect((await run(host)).status).toBe("needs_review")
      expect(internal(events)).toEqual([])
      expect(fallback(events)).toEqual([])
      expect(events.some((e) => e.type === "aborted")).toBe(false)
      expect((await cleoCalls(host)).filter((c) => c.startsWith("decide"))).toEqual([])
      const request = [...host.fixture.requests].reverse().find((r) => history(r).made.includes("goal_manage"))!
      const answered = history(request).results.find((t) => t.includes("Native abort confirmation offered for demo; no operation executed yet."))!
      expect(answered).toContain('"message": "Native abort confirmation offered for demo; no operation executed yet."') // exactly today's message: no decider was consulted
      expect(answered).toContain('"pending": true')
    } finally {
      await host.stop()
    }
  }, 150000)

  test("a healthy running run is never retired on a no: the confirmation appears and the run keeps going", async () => {
    const io: Io = {}
    const host = await retireHost(retireWorker(io, idled), { CLEO_FIXTURE_RETIRE: NO })
    try {
      const sessionID = await newSession(host)
      await host.client.session.command({ sessionID, name: "goal", text: "start demo" } as any)
      const waiting = await waitStatus(host, ["waiting"], 60000)
      await quiescent(host)
      await act(host, sessionID, io, "abort", waiting, CLAIM)
      const events = await waitLedger(host, "demo", (all) => all.some((e) => e.type === "retire-fallback"))
      await until(() => formWith(host, sessionID, "Abort selected goal"), 30000)
      await quiescent(host)
      await Bun.sleep(1500)

      const after = await run(host)
      expect(after.status).not.toBe("aborted")
      expect(after.status).not.toBe("complete")
      expect(events.some((e) => e.type === "aborted" || e.type === "retire-decided" || e.type === "authority-act")).toBe(false)
      expect(internal(events)).toMatchObject([{ decided: true, answer: false, confidence: 0.9, question: RETIRE_QUESTION }])
      expect(fallback(events)).toMatchObject([{ action: "abort", answer: "no", reason: "answered-no", actorSessionID: sessionID }])
      // the decider saw the run as the host records it: live on its own goal_wait, with nothing flagged or stopped
      const ask = await oneAsk(host)
      expect(ask).toMatch(/Host's record of the run: (running|waiting)[^.]*\./)
      expect(ask).not.toContain("needs_review")
      expect(ask).toContain("Flags the worker raised (NOT verified; 0 recorded)")
    } finally {
      await host.stop()
    }
  }, 150000)

  test("a run with a kind:human criterion still waiting for the owner keeps the click: the decider is not asked", async () => {
    const io: Io = {}
    const host = await retireHost(retireWorker(io, idled), { CLEO_FIXTURE_RETIRE: YES }, RETIRE_GOAL(RETIRE, HUMAN))
    try {
      const sessionID = await newSession(host)
      await host.client.session.command({ sessionID, name: "goal", text: "start demo" } as any)
      const waiting = await waitStatus(host, ["waiting"], 60000)
      await quiescent(host)
      await act(host, sessionID, io, "abort", waiting, CLAIM)
      const events = await waitLedger(host, "demo", (all) => all.some((e) => e.type === "decision" && e.kind === "owner-operation"))
      await until(() => formWith(host, sessionID, "Abort selected goal"), 30000)
      await quiescent(host)

      expect((await run(host)).status).not.toBe("aborted")
      expect(internal(events)).toEqual([])
      expect(fallback(events)).toEqual([])
      expect((await cleoCalls(host)).filter((c) => c.startsWith("decide"))).toEqual([])
    } finally {
      await host.stop()
    }
  }, 150000)

  for (const [mode, env, reason] of [
    ["below the threshold", { CLEO_FIXTURE_RETIRE: LOW }, "below-threshold"],
    ["unconfigured", { CLEO_FIXTURE_STATE: "unconfigured" }, "unconfigured"],
  ] as const) {
    test(`an undecided answer (${mode}): the confirmation appears once, journaled with the decider's reason`, async () => {
      const io: Io = {}
      const host = await retireHost(retireWorker(io, flagged), env, RETIRE_GOAL("autonomy: {decide: [retire], decide_threshold: 0.6}"))
      try {
        const { sessionID, stopped } = await flaggedRun(host)
        await act(host, sessionID, io, "abort", stopped, CLAIM)
        await waitLedger(host, "demo", (all) => all.some((e) => e.type === "retire-fallback"))
        await until(() => formWith(host, sessionID, "Abort selected goal"), 30000)
        await quiescent(host)
        await Bun.sleep(1500) // a second attempt would land here
        const again = await ledger(host, "demo")

        expect((await run(host)).status).toBe("needs_review")
        expect(internal(again)).toHaveLength(1)
        expect(internal(again)[0]).toMatchObject({ decider: "system-one", decided: false, reason, question: RETIRE_QUESTION })
        expect(fallback(again)).toHaveLength(1)
        expect(fallback(again)[0]).toMatchObject({ action: "abort", actorSessionID: sessionID, standing: "worker", decider: "system-one", answer: "undecided", reason })
        expect(fallback(again)[0]).not.toHaveProperty("decisionId")
        expect(fallback(again)[0].detail).toBe(reason === "below-threshold" ? "System One answered yes with confidence 0.4, below the threshold 0.6" : "no System One provider is configured (cleo decide config)")
        expect(again.some((e) => e.type === "aborted")).toBe(false)
        const asks = (await cleoCalls(host)).filter((c) => c.startsWith("decide ask"))
        expect(asks).toHaveLength(reason === "below-threshold" ? 1 : 0) // an unconfigured provider is never asked
        const request = [...host.fixture.requests].reverse().find((r) => history(r).made.includes("goal_manage"))!
        expect(history(request).results.some((t) => t.includes(`Waiting for the owner's confirmation because the internal decider was undecided (${reason}:`))).toBe(true)
      } finally {
        await host.stop()
      }
    }, 150000)
  }

  test("the decider's word authorizes nothing else: the same worker's approve and bless are still refused, and the decider is not asked about them", async () => {
    const io: Io = {}
    const host = await retireHost(retireWorker(io, flagged), { CLEO_FIXTURE_RETIRE: YES })
    try {
      const { sessionID, stopped } = await flaggedRun(host)
      await act(host, sessionID, io, "approve", stopped, "C1")
      const refused = await waitLedger(host, "demo", (all) => all.filter((e) => e.type === "lineage-refused").length === 1)
      await quiescent(host)
      await act(host, sessionID, io, "bless", stopped, "oracle.txt")
      const events = await waitLedger(host, "demo", (all) => all.filter((e) => e.type === "lineage-refused").length === 2)
      await quiescent(host)

      expect(refused.find((e) => e.type === "lineage-refused")).toMatchObject({ action: "approve", actorSessionID: sessionID, agent: "build", standing: "worker", source: "tool", authority: "guardrail", runId: stopped.runId })
      expect(events.filter((e) => e.type === "lineage-refused").map((e) => [e.action, e.standing, e.authority])).toEqual([["approve", "worker", "guardrail"], ["bless", "worker", "guardrail"]])
      expect((await run(host)).criteria.C1.status).not.toBe("pass")
      expect(events.some((e) => e.type === "approve" || e.type === "protected-bless" || e.type === "authority-act" || e.type === "parent-act")).toBe(false)
      expect((await run(host)).status).toBe("needs_review")
      expect((await cleoCalls(host)).filter((c) => c.startsWith("decide"))).toEqual([])
      const request = [...host.fixture.requests].reverse().find((r) => history(r).made.includes("goal_manage"))!
      expect(history(request).results.filter((t) => t.includes("Refused (separation of duties)"))).toHaveLength(2)
    } finally {
      await host.stop()
    }
  }, 150000)
})

// Review round 2 on #130: the owner's card and the owner's click.
describe("a decided retire never goes around the owner (T297 AC5, round 2)", () => {
  test("an abort card the owner started stands: a subagent the worker spawned and a stranger are refused, and the decider is never asked", async () => {
    const io: Io = {}
    const host = await retireHost(retireWorker(io, flagged), { CLEO_FIXTURE_RETIRE: YES })
    try {
      const w = await wire(host)
      // at first the decider would refuse, and after the owner's click it would agree: neither answer may matter for the owner's card
      await Bun.write(`${(host as any).root}/project/.bin/retire-answer`, NO)
      const { sessionID, stopped } = await flaggedRun(host)
      const rpc: any = (host.client as any).rpc(GoalRpc)
      // the owner clicks Abort in the TUI manager: a card for the owner, and no decider
      const clicked = await rpc.manage({ sessionID, action: "abort", target: { key: `live:demo:${stopped.runId}`, runId: stopped.runId, lock: stopped.lock, sessionID: stopped.sessionID } })
      const raised = (await waitLedger(host, "demo", (all) => all.some((e) => e.type === "decision" && e.kind === "owner-operation"))).find((e) => e.type === "decision" && e.kind === "owner-operation")!
      expect(clicked).toMatchObject({ ok: true, pending: true })
      expect(raised).toMatchObject({ decisionId: clicked.decisionId, kind: "owner-operation" })
      await quiescent(host)
      expect((await cleoCalls(host)).filter((c) => c.startsWith("decide"))).toEqual([])
      // a yes is on offer from now on: it must never be asked for
      await Bun.write(`${(host as any).root}/project/.bin/retire-answer`, YES)
      // the worker's own session is held behind the owner's open card (T197) and cannot even ask; a subagent
      // it spawned and a stranger can, and neither retires the run past the owner's card
      const child = await childSession(host, sessionID)
      const stranger = await newSession(host)
      await act(host, child, io, "abort", stopped, CLAIM)
      await quiescent(host)
      await act(host, stranger, io, "abort", stopped, CLAIM)
      await quiescent(host)
      await Bun.sleep(1500) // a decided retire, or a second card, would land here
      const events = await ledger(host, "demo")
      expect((await run(host)).status).toBe("needs_review")
      expect(events.filter((e) => ["retire-decided", "retire-fallback", "aborted", "internal-decision", "manager-action"].includes(e.type))).toEqual([])
      expect(events.filter((e) => e.type === "decision" && e.kind === "owner-operation")).toEqual([raised]) // the one card the owner started
      expect(await formWith(host, sessionID, "Abort selected goal")).toBeDefined()
      // the decider was never asked: not for the owner's click, not for either later request
      expect((await cleoCalls(host)).filter((c) => c.startsWith("decide"))).toEqual([])
      // each was told why: the result is read from the latest request that carries the message, which holds that session's own single refusal
      const saidWith = (needle: string) => {
        const latest = [...host.fixture.requests].reverse().find((r) => history(r).results.some((t) => t.includes(needle)))
        return latest ? history(latest).results.filter((t) => t.includes(needle)) : []
      }
      expect(saidWith("still pending in another session")).toHaveLength(1)
      expect(host.fixture.requests.flatMap((r) => history(r).results).some((t) => /retired inside the system|The owner was not asked/.test(t))).toBe(false)
      w.off()
    } finally {
      await host.stop()
    }
  }, 240000)

  test("the owner's own click never meets the decider: it raises the owner's card, journaled as the owner's, and nothing is retired", async () => {
    const io: Io = {}
    const host = await retireHost(retireWorker(io, flagged), { CLEO_FIXTURE_RETIRE: YES })
    try {
      const w = await wire(host)
      const { sessionID, stopped } = await flaggedRun(host)
      const before = w.decisions.length
      const rpc: any = (host.client as any).rpc(GoalRpc)
      const clicked = await rpc.manage({ sessionID, action: "abort", target: { key: `live:demo:${stopped.runId}`, runId: stopped.runId, lock: stopped.lock, sessionID: stopped.sessionID } })
      await quiescent(host)
      await Bun.sleep(1500) // a decided retire would land here
      const events = await ledger(host, "demo")
      expect(clicked).toMatchObject({ ok: true, pending: true })
      expect((await run(host)).status).toBe("needs_review")
      expect((await cleoCalls(host)).filter((c) => c.startsWith("decide"))).toEqual([])
      expect(events.filter((e) => ["retire-decided", "retire-fallback", "aborted", "authority-act", "internal-decision", "manager-action"].includes(e.type))).toEqual([])
      expect(events.find((e) => e.type === "decision" && e.kind === "owner-operation")).toMatchObject({ decisionId: clicked.decisionId })
      expect(w.decisions.slice(before).map((d) => d.kind)).toEqual(["owner-operation"])
      expect(await transcriptRows(host, sessionID)).not.toMatch(/retired by the internal decider|owner was not asked/)
      w.off()
    } finally {
      await host.stop()
    }
  }, 150000)

  test("an abort card the owner started holds after the run's status moves: a stranger's abort on the paused run is refused, the decider is never asked, and the card stays pending (T320)", async () => {
    const io: Io = {}
    const host = await retireHost(retireWorker(io, idled), { CLEO_FIXTURE_RETIRE: YES })
    try {
      const sessionID = await newSession(host)
      await host.client.session.command({ sessionID, name: "goal", text: "start demo" } as any)
      const waiting = await waitStatus(host, ["waiting"], 60000)
      await quiescent(host)
      const rpc: any = (host.client as any).rpc(GoalRpc)
      // the owner clicks Abort while the run is waiting
      const clicked = await rpc.manage({ sessionID, action: "abort", target: { key: `live:demo:${waiting.runId}`, runId: waiting.runId, lock: waiting.lock, sessionID: waiting.sessionID } })
      expect(clicked).toMatchObject({ ok: true, pending: true })
      await quiescent(host)
      // then the run is paused: its status moves under the owner's card
      await host.client.session.command({ sessionID, name: "goal", text: "pause" } as any)
      const paused = await waitStatus(host, ["paused"], 30000)
      expect(paused).toMatchObject({ runId: waiting.runId, lock: waiting.lock, sessionID: waiting.sessionID })
      await quiescent(host)
      // an unrelated session asks for the abort: the owner's card still stands
      const stranger = await newSession(host)
      await act(host, stranger, io, "abort", paused, CLAIM)
      await quiescent(host)
      await Bun.sleep(1500) // a decided retire would land here
      const events = await ledger(host, "demo")
      expect((await run(host)).status).toBe("paused")
      expect(events.filter((e) => ["retire-decided", "retire-fallback", "aborted", "internal-decision"].includes(e.type))).toEqual([])
      expect((await cleoCalls(host)).filter((c) => c.startsWith("decide ask"))).toEqual([])
      const card = JSON.parse(await host.readProject(".opencode/goals/.owner-decisions.json")).requests[clicked.decisionId]
      expect(card.status).toBe("pending")
      expect(host.fixture.requests.flatMap((r) => history(r).results).some((t) => t.includes("still pending in another session"))).toBe(true)
      // T321 AC3: the owner's review of that card after the status move shows it again; it is not refused as a changed target
      const review = await rpc.review({ sessionID, decisionId: clicked.decisionId })
      expect(review.message).not.toContain("The reviewed target changed")
      expect(review).toMatchObject({ ok: true })
      expect(review.message).toMatch(/already present in the native composer|has been re-presented natively/)
      expect(JSON.parse(await host.readProject(".opencode/goals/.owner-decisions.json")).requests[clicked.decisionId].status).toBe("pending")
    } finally {
      await host.stop()
    }
  }, 240000)

  test("an owner card still pending on a run that has since ended holds nothing: it is closed as moot and the worker's decided archive goes ahead (T321)", async () => {
    const io: Io = {}
    const host = await retireHost(retireWorker(io, flagged), { CLEO_FIXTURE_RETIRE: YES })
    try {
      const { sessionID, stopped } = await flaggedRun(host)
      const rpc: any = (host.client as any).rpc(GoalRpc)
      // the owner clicks Abort from another session's view, so the worker's own session holds no card of its own
      const viewer = await newSession(host)
      const clicked = await rpc.manage({ sessionID: viewer, action: "abort", target: { key: `live:demo:${stopped.runId}`, runId: stopped.runId, lock: stopped.lock, sessionID: stopped.sessionID } })
      expect(clicked).toMatchObject({ ok: true, pending: true })
      const file = `${host.project}/.opencode/goals/.owner-decisions.json`
      const raised = JSON.parse(await Bun.file(file).text()).requests[clicked.decisionId]
      expect(raised).toMatchObject({ status: "pending", kind: "owner-operation" })
      // the owner answers it: the run ends
      expect((await rpc.act({ sessionID: viewer, action: "abort", decisionId: clicked.decisionId })).ok).toBe(true)
      const ended = await waitStatus(host, ["aborted"], 30000)
      await quiescent(host)
      // the store still names that card pending on the ended run (as one this process never saw close would)
      const data = JSON.parse(await Bun.file(file).text())
      data.requests[clicked.decisionId] = raised
      await Bun.write(file, JSON.stringify(data, null, 2))
      // the worker archives the ended run: the stale card does not hold it, and the decider is asked
      await act(host, sessionID, io, "archive", ended)
      const archived = await until(async () => {
        const all = (await host.readProject(".opencode/goals-archive/demo/ledger.jsonl").catch(() => "")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
        return all.some((e) => e.type === "manager-action" && e.action === "archive") ? all : undefined
      }, 30000)
      expect(archived.find((e) => e.type === "decision-silenced" && e.decision === clicked.decisionId)).toMatchObject({ code: "moot", actionExecuted: false })
      expect(archived.find((e) => e.type === "retire-decided" && e.action === "archive")).toMatchObject({ actorSessionID: sessionID, decider: "system-one", standing: "worker" })
      expect((await cleoCalls(host)).filter((c) => c.startsWith("decide ask"))).toHaveLength(1)
      expect(JSON.parse(await Bun.file(file).text()).requests[clicked.decisionId].status).not.toBe("pending")
      expect(host.fixture.requests.flatMap((r) => history(r).results).some((t) => t.includes("still pending in another session"))).toBe(false)
    } finally {
      await host.stop()
    }
  }, 240000)

  test("an owner card on a goal restarted from another session binds to the new run: the worker's abort is refused and the decider is not asked (T325)", async () => {
    const io: Io = {}
    const host = await retireHost(retireWorker(io, flagged), { CLEO_FIXTURE_RETIRE: YES })
    try {
      const rpc: any = (host.client as any).rpc(GoalRpc)
      // the goal runs in one session and the owner ends it there
      const { sessionID: first, stopped } = await flaggedRun(host)
      const ended = await rpc.manage({ sessionID: first, action: "abort", target: { key: `live:demo:${stopped.runId}`, runId: stopped.runId, lock: stopped.lock, sessionID: stopped.sessionID } })
      expect(ended).toMatchObject({ ok: true, pending: true })
      expect((await rpc.act({ sessionID: first, action: "abort", decisionId: ended.decisionId })).ok).toBe(true)
      await waitStatus(host, ["aborted"], 30000)
      await quiescent(host)
      // it is started again from another session: this process now holds both runs of the slug
      const { sessionID: second, stopped: again } = await flaggedRun(host)
      expect(again.runId).not.toBe(stopped.runId)
      expect(again.sessionID).toBe(second)
      // the owner clicks Abort on the new run from a third session's view
      const viewer = await newSession(host)
      const clicked = await rpc.manage({ sessionID: viewer, action: "abort", target: { key: `live:demo:${again.runId}`, runId: again.runId, lock: again.lock, sessionID: again.sessionID } })
      expect(clicked).toMatchObject({ ok: true, pending: true })
      const file = `${host.project}/.opencode/goals/.owner-decisions.json`
      // the card is bound to the new run, not the ended one
      expect(JSON.parse(await Bun.file(file).text()).requests[clicked.decisionId].target).toMatchObject({ runId: again.runId, lock: again.lock, sessionID: again.sessionID, status: "needs_review" })
      // the new run's worker asks for the abort: the owner's card holds it
      await act(host, second, io, "abort", again, CLAIM)
      await quiescent(host)
      await Bun.sleep(1500) // a decided retire would land here
      expect((await run(host)).status).toBe("needs_review")
      const events = (await ledger(host, "demo")).filter((e) => e.t >= again.createdAt)
      expect(events.filter((e) => ["retire-decided", "retire-fallback", "aborted", "internal-decision"].includes(e.type))).toEqual([])
      expect((await cleoCalls(host)).filter((c) => c.startsWith("decide ask"))).toEqual([])
      expect(JSON.parse(await Bun.file(file).text()).requests[clicked.decisionId].status).toBe("pending")
      expect(host.fixture.requests.flatMap((r) => history(r).results).some((t) => t.includes(`Decision ${clicked.decisionId}`) && t.includes("still pending in another session"))).toBe(true)
    } finally {
      await host.stop()
    }
  }, 240000)

  test("a run another process holds and moves during the decider's ask: the owner's card carries the run as it stands after the ask, and the owner's answer runs (T325)", async () => {
    const io: Io = {}
    const host = await retireHost(retireWorker(io, flagged), { CLEO_FIXTURE_RETIRE: NO })
    try {
      const rpc: any = (host.client as any).rpc(GoalRpc)
      // the goal ran here and ended
      const { sessionID: first, stopped } = await flaggedRun(host)
      const ended = await rpc.manage({ sessionID: first, action: "abort", target: { key: `live:demo:${stopped.runId}`, runId: stopped.runId, lock: stopped.lock, sessionID: stopped.sessionID } })
      expect((await rpc.act({ sessionID: first, action: "abort", decisionId: ended.decisionId })).ok).toBe(true)
      await waitStatus(host, ["aborted"], 30000)
      await quiescent(host)
      // another process restarted it: its run is on disk only, never in this process's memory
      const elsewhere = await newSession(host)
      const runFile = `${host.project}/${STORE}/run.json`
      const aborted = JSON.parse(await Bun.file(runFile).text())
      const held = { ...aborted, runId: "elsewhere0001", sessionID: elsewhere, status: "needs_review", reason: aborted.reason, createdAt: Date.now(), updatedAt: Date.now() }
      await Bun.write(runFile, JSON.stringify(held, null, 2))
      // ...and pauses it while the decider is being asked
      await Bun.write(`${host.project}/.bin/on-ask.js`, `const { readFileSync, writeFileSync } = require("node:fs")
const file = ${JSON.stringify(runFile)}
const state = JSON.parse(readFileSync(file, "utf8"))
writeFileSync(file, JSON.stringify({ ...state, status: "paused", reason: "paused by another process", updatedAt: Date.now() + 1000 }, null, 2))
`)
      const stranger = await newSession(host)
      await act(host, stranger, io, "abort", held, CLAIM)
      const events = await waitLedger(host, "demo", (all) => all.some((e) => e.type === "retire-fallback"))
      expect(internal(events).at(-1)).toMatchObject({ decided: true, answer: false })
      expect((await run(host)).status).toBe("paused")
      // the owner's card is bound to the run as it stands after the ask
      const file = `${host.project}/.opencode/goals/.owner-decisions.json`
      const card = await until(async () => Object.values<any>(JSON.parse(await Bun.file(file).text()).requests)
        .find((p) => p.sessionID === stranger && p.kind === "owner-operation" && p.status === "pending"), 15000)
      expect(card.target).toMatchObject({ runId: "elsewhere0001", sessionID: elsewhere, status: "paused" })
      // so the owner's answer runs the abort
      const answered = await rpc.act({ sessionID: stranger, action: "abort", decisionId: card.id })
      expect(answered.message).not.toContain("Decision target changed")
      expect(answered.ok).toBe(true)
      expect(await waitStatus(host, ["aborted"], 30000)).toMatchObject({ runId: "elsewhere0001" })
    } finally {
      await host.stop()
    }
  }, 240000)
})
