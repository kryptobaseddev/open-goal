import { afterAll, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun, type RunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

// T278 — a kind:human criterion decided through CLEO, through the published
// bin (dist/cli.js on plain Node) with a stub `cleo` executable on PATH, in
// the pattern of the other bin tests. `ocg pending --json` lists what a live
// run still waits for and writes nothing (AC1). `ocg approve|reject` prove the
// decision through the cleo CLI before they write the receipt the engine
// honours, and write nothing for a decision that does not prove it (AC2). A
// record made from inside the goal's lineage proves nothing (AC3), and since
// the bin judges by the run record alone, a stored decision must also come
// from an agent the owner's configuration accepts (OCGOAL_DECIDER_AGENTS,
// read from the bin's own environment; unset, nothing is accepted): that is
// the only guard here against a subagent the worker spawned, whose session
// no run record names. The run's own CLEO identities (its start's actor,
// agent and beneficiary) are part of the lineage.
//
// The bin's PATH holds the stub's directory and nothing else: `cleo` can only
// ever be the stub (or nothing), never the machine's own CLI.

const DIST = join(import.meta.dir, "..", "..", "dist", "cli.js")
// A plain node binary, never a version-manager shim: the bin runs below with a PATH that holds only the stub cleo,
// and a shim needs a PATH to resolve its target. Searched on PATH and in the usual places.
const NODE = [...(process.env.PATH ?? "").split(":"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].filter((dir) => dir && !/\/shims\/?$/.test(dir)).map((dir) => join(dir, "node")).find((file) => existsSync(file))
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

type Verb = "ask show" | "memory decision-get"

/** A stub cleo CLI, the only `cleo` on the bin's PATH: it logs every call and answers a read from `<verb>--<id>.reply` ({stdout, exit}); anything else is not found (exit 4). */
function stubCleo() {
  const dir = mkdtempSync(join(tmpdir(), "ocg-cleo-"))
  dirs.push(dir)
  writeFileSync(
    join(dir, "cleo"),
    `#!${NODE}
const fs = require("node:fs"), path = require("node:path")
const dir = ${JSON.stringify(dir)}
const argv = process.argv.slice(2)
fs.appendFileSync(path.join(dir, "calls.jsonl"), JSON.stringify(argv) + "\\n")
const verb = argv.slice(0, 2).join(" ")
const file = path.join(dir, verb.replace(" ", "-") + "--" + argv[2] + ".reply")
if (fs.existsSync(file)) {
  const reply = JSON.parse(fs.readFileSync(file, "utf8"))
  process.stdout.write(reply.stdout + "\\n")
  process.exit(reply.exit)
}
process.stdout.write(JSON.stringify({ success: false, error: { code: "E_NOT_FOUND", message: "decision " + argv[2] + " not found" } }) + "\\n")
process.exit(4)
`,
  )
  chmodSync(join(dir, "cleo"), 0o755)
  return {
    dir,
    answer: (verb: Verb, id: string, data: unknown) => writeFileSync(join(dir, `${verb.replace(" ", "-")}--${id}.reply`), JSON.stringify({ stdout: JSON.stringify({ success: true, data }), exit: 0 })),
    calls: (): string[][] => {
      try {
        return readFileSync(join(dir, "calls.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[])
      } catch {
        return []
      }
    },
  }
}

const goal = (slug: string, criteria: string) => `schema: goal/v1
id: ${slug}
title: a sign-off a lead can settle
intent:
  verbatim: "let a lead settle the review"
outcome: the marker is reviewed and accepted
non_goals: [anything else]
criteria:
${criteria}verification: {mode: host}
`
const ONE_HUMAN = `  - id: C1
    statement: marker.txt exists
    check: {kind: file, path: marker.txt}
  - id: C2
    statement: a reviewer approved the marker
    check: {kind: human, ask: "Was the marker approved?"}
`
const WAITER = goal(
  "waiter",
  `  - id: C1
    statement: marker.txt exists
    check: {kind: file, path: marker.txt}
  - id: C2
    statement: a reviewer approved the marker
    check: {kind: human, ask: "Was the marker approved?"}
  - id: C3
    statement: an earlier reviewer signed off
    check: {kind: human, ask: "Did the earlier reviewer sign off?"}
  - id: C4
    statement: a reviewer rejected the draft once
    check: {kind: human, ask: "Was the draft rejected?"}
  - id: C5
    statement: the owner personally accepted the result
    check: {kind: human, ask: "Do you, the owner, accept the result?", owner: true}
  - id: C6
    statement: a second reviewer looked at it
    check: {kind: human, ask: "Did the second reviewer look?"}
`,
)

function project() {
  const root = mkdtempSync(join(tmpdir(), "ocg-decide-"))
  dirs.push(root)
  return { root, store: new Store(root) }
}

/** A goal folder with a run row written through the store (as the engine writes it) and its start line. */
function seed(store: Store, slug: string, text: string, run: Partial<RunState> & Pick<RunState, "createdAt">) {
  const dir = store.dir(slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "goal.yaml"), text)
  const parsed = parseContract(text, { slug })
  const base = initialRun(parsed.contract!, { sessionID: "ses_worker", runId: `${slug}-run-1`, lock: parsed.lock, now: run.createdAt })
  const state: RunState = { ...base, ...run, criteria: { ...base.criteria, ...(run.criteria ?? {}) } }
  expect(store.writeRun(state).written).toBe(true)
  store.ledger(slug, { type: "start", runId: state.runId, lock: state.lock, sessionID: state.sessionID })
  return { state, lock: parsed.lock }
}

/** Every file under the goal store, by path: what "nothing was written" is checked against. */
function snapshot(store: Store): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else out[full.slice(store.goalsDir.length)] = readFileSync(full, "utf8")
    }
  }
  walk(store.goalsDir)
  return out
}

/** What the owner must configure before any stored decision counts: the CLEO agent ids the bin's environment accepts. */
const ACCEPT_LEAD = { OCGOAL_DECIDER_AGENTS: "open-goal-lead" }

/**
 * A stored decision as `cleo memory decision-get --json` returns it (T337, CLEO T15597): the recorder is nested,
 * `recorder: {sessionId, agentId}`, by default the lead's own call (CLEO returns sessionId null when the call was unbound,
 * and agentId null when it set no CLEO_AGENT_ID). A flat top-level `sessionId` or `agent` is a shape CLEO never returned;
 * only its refusal is stubbed.
 */
const storedDecision = (id: string, decision: string, extra: Record<string, unknown> = {}) => ({ id, confirmationState: "accepted", decidedBy: "agent", decision, recorder: { sessionId: "ses_lead", agentId: "open-goal-lead" }, ...extra })

/**
 * The stub cleo is the whole PATH (cleoDir), and OCGOAL_CLEO_BIN and the harness are unset: the bin finds `cleo` as a shell would.
 * `env` is laid over an environment that accepts the lead's agent (the tests that need a stored decision proven all use it);
 * a variable set to undefined there is removed, which is how a test leaves OCGOAL_DECIDER_AGENTS unset.
 */
async function bin(root: string, cleoDir: string, args: string[], env: Record<string, string | undefined> = {}) {
  const base: Record<string, string> = { PATH: cleoDir, HOME: process.env.HOME ?? "", ...ACCEPT_LEAD }
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete base[name]
    else base[name] = value
  }
  const proc = Bun.spawn([NODE!, DIST, ...args], { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: base })
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { stdout, stderr, code: Number(code) }
}

/** stdout is exactly one JSON object and a newline: nothing else, never prose. */
const one = (stdout: string) => {
  expect(stdout.endsWith("\n")).toBe(true)
  expect(stdout.trimEnd().split("\n")).toHaveLength(1)
  return JSON.parse(stdout) as any
}

type Fixture = ReturnType<typeof fixture>
const question = (f: { state: { runId: string } }) => `[goal waiter run ${f.state.runId}] C2: Was the marker approved?`
const C6_QUESTION = (runId: string) => `[goal waiter run ${runId}] C6: Did the second reviewer look?`

/** The fixture: three live runs of different ages (each with a waiting criterion), a finished one and a draft. */
function fixture() {
  const cleo = stubCleo()
  const { root, store } = project()
  seed(store, "alpha", goal("alpha", ONE_HUMAN), { createdAt: 1_000 })
  const waiter = seed(store, "waiter", WAITER, {
    createdAt: 2_000,
    workers: ["ses_old"],
    handoff: { fromSessionID: "ses_parent", toSessionID: "ses_worker", agent: "builder" },
    // T278 review round 2: the run was started through CLEO, and its record says by which session, which agent and for whom
    provenance: { actor: "ses_cleo_starter", agent: "starter-agent", onBehalfOf: "ses_cleo_beneficiary", source: "cleo goal start" },
    criteria: { C3: { status: "pass", by: "human", at: 1, rejections: 0 }, C4: { status: "fail", by: "human", at: 1, rejections: 1 }, C6: { status: "unknown", rejections: 2 } },
  })
  seed(store, "newer", goal("newer", ONE_HUMAN), { createdAt: 3_000 })
  const finished = seed(store, "finished", goal("finished", ONE_HUMAN), { createdAt: 500, status: "complete" })
  mkdirSync(store.dir("draft"), { recursive: true })
  writeFileSync(join(store.dir("draft"), "goal.yaml"), goal("draft", ONE_HUMAN))
  return { cleo, root, store, waiter, finished, run: () => store.readRun("waiter")!, ledger: () => store.all("waiter") }
}

const flags = (f: Fixture, criterion: string, decision: string) => ["--run", f.waiter.state.runId, "--lock", f.waiter.lock, "--criterion", criterion, "--decision", decision]
const pendingIds = (body: { pending: Array<{ slug: string; criterion: { id: string } }> }, slug: string) => body.pending.filter((row) => row.slug === slug).map((row) => row.criterion.id)

describe.skipIf(!NODE)("ocg pending --json (T278 AC1)", () => {
  test("lists every pending human decision of live goals and nothing else, oldest run first, and writes nothing", async () => {
    const f = fixture()
    const before = snapshot(f.store)
    const out = await bin(f.root, f.cleo.dir, ["pending", "--json"])
    expect(out.code).toBe(0)
    expect(out.stderr).not.toContain("ocg pending:")
    const body = one(out.stdout)
    expect(Object.keys(body)).toEqual(["ok", "pending"])
    expect(body.ok).toBe(true)
    // alpha (created 1000) before waiter (2000) before newer (3000); each run's criteria in contract order
    expect(body.pending.map((row: { slug: string; criterion: { id: string } }) => `${row.slug} ${row.criterion.id}`)).toEqual(["alpha C2", "waiter C2", "waiter C5", "waiter C6", "newer C2"])
    expect(body.pending[1]).toEqual({
      slug: "waiter",
      runId: f.waiter.state.runId,
      lock: f.waiter.lock,
      sessionID: "ses_worker",
      status: "running",
      criterion: { id: "C2", statement: "a reviewer approved the marker", ask: "Was the marker approved?", essential: true, owner: false },
      question: question(f.waiter),
      request: {
        question: question(f.waiter),
        options: [
          { label: "Approve", description: "Record C2 as passed." },
          { label: "Reject", description: "Record C2 as failed; put the reason in the note." },
        ],
        recommended: "Approve",
      },
    })
    // an owner-named criterion says so
    expect(body.pending[2]).toMatchObject({ slug: "waiter", criterion: { id: "C5", owner: true } })
    // absent: a settled criterion (C3 passed and C4 failed by a human), a host check (C1), a finished run and a draft
    expect(body.pending.filter((row: { slug: string }) => ["finished", "draft"].includes(row.slug))).toEqual([])
    expect(snapshot(f.store)).toEqual(before)
    expect(f.cleo.calls()).toEqual([]) // read-only: CLEO is not asked
  }, 30000)

  test("with nothing waiting it answers an empty list; a run.json that is not a run is E_STATE_CORRUPT, never skipped", async () => {
    const cleo = stubCleo()
    const { root, store } = project()
    expect(one((await bin(root, cleo.dir, ["pending", "--json"])).stdout)).toEqual({ ok: true, pending: [] })
    seed(store, "torn", goal("torn", ONE_HUMAN), { createdAt: 1 })
    writeFileSync(join(store.dir("torn"), "run.json"), "{ torn")
    const out = await bin(root, cleo.dir, ["pending", "--json"])
    expect(out.code).toBe(1)
    expect(one(out.stdout)).toMatchObject({ ok: false, code: "E_STATE_CORRUPT" })
    expect(readFileSync(join(store.dir("torn"), "run.json"), "utf8")).toBe("{ torn")
    expect((await bin(root, cleo.dir, ["pending"])).code).toBe(2) // --json is the contract
    expect(cleo.calls()).toEqual([])
  }, 30000)

  test("a live run whose locked contract cannot be read is E_CONTRACT: its human criteria are never silently left out", async () => {
    const cleo = stubCleo()
    const { root, store } = project()
    const seeded = seed(store, "broken", goal("broken", ONE_HUMAN), { createdAt: 1 })
    // the disk contract moved on and the locked snapshot is gone
    writeFileSync(join(store.dir("broken"), "goal.yaml"), "schema: goal/v1\nid: broken\n")
    const approve = await bin(root, cleo.dir, ["approve", "broken", "--criterion", "C2", "--run", seeded.state.runId, "--lock", seeded.lock, "--decision", "D1"])
    expect(approve.code).toBe(1)
    expect(one(approve.stdout)).toMatchObject({ ok: false, code: "E_CONTRACT" })
    const pending = await bin(root, cleo.dir, ["pending", "--json"])
    expect(pending.code).toBe(1)
    expect(one(pending.stdout)).toMatchObject({ ok: false, code: "E_CONTRACT" })
    expect(cleo.calls()).toEqual([])
  }, 30000)
})

describe.skipIf(!NODE)("ocg approve and ocg reject through a proven CLEO decision (T278 AC2)", () => {
  const stored = (decision: string, extra: Record<string, unknown> = {}) => storedDecision("D-x", decision, extra)

  test("approve: the decision is proven through cleo, then the receipt and the ledger entry are written; pending drops the criterion", async () => {
    const f = fixture()
    f.cleo.answer("memory decision-get", "D-ok", stored(`${question(f.waiter)} → yes`, { id: "D-ok" }))
    const out = await bin(f.root, f.cleo.dir, ["approve", "waiter", "--criterion", "c2", "--run", f.waiter.state.runId, "--lock", f.waiter.lock, "--decision", "D-ok"])
    expect(out.code).toBe(0)
    expect(one(out.stdout)).toEqual({ ok: true, criterion: "C2", act: "approve", decision: "D-ok", decider: "decider" })
    expect(out.stderr).toContain("C2 approved on waiter (run waiter-run-1) through CLEO decision D-ok by decider")
    // two reads, in order, with exactly this argv
    expect(f.cleo.calls()).toEqual([
      ["ask", "show", "D-ok", "--json"],
      ["memory", "decision-get", "D-ok", "--json"],
    ])
    // the receipt the engine honours: the criterion passed by a human, in a newer generation of the row
    const run = f.run()
    expect(run.criteria.C2).toMatchObject({ status: "pass", by: "human", detail: "approved through CLEO decision D-ok by decider", rejections: 0 })
    expect(run.updatedAt).toBeGreaterThan(f.waiter.state.createdAt)
    expect(run.revision).toBe(f.waiter.state.revision! + 1)
    expect(run.status).toBe("running") // the run itself is left to the engine
    expect(f.ledger().at(-1)).toMatchObject({ type: "approve", criterion: "C2", runId: f.waiter.state.runId, lock: f.waiter.lock, source: "ocg", decision: "D-ok", decider: "decider", recorder: "agent ses_lead (open-goal-lead)" })
    expect(pendingIds(one((await bin(f.root, f.cleo.dir, ["pending", "--json"])).stdout), "waiter")).toEqual(["C5", "C6"])
  }, 30000)

  test("reject: the same flags, in any form; a proven '→ no' records the fail and its ledger line, and keeps the rejections count", async () => {
    const f = fixture()
    const runId = f.waiter.state.runId
    f.cleo.answer("memory decision-get", "D-no", stored(`${C6_QUESTION(runId)} → no`, { id: "D-no" }))
    const out = await bin(f.root, f.cleo.dir, ["reject", "waiter", "--decision=D-no", "--lock", f.waiter.lock, `--run=${runId}`, "--criterion", "C6"])
    expect(out.code).toBe(0)
    expect(one(out.stdout)).toEqual({ ok: true, criterion: "C6", act: "reject", decision: "D-no", decider: "decider" })
    expect(f.cleo.calls()).toEqual([
      ["ask", "show", "D-no", "--json"],
      ["memory", "decision-get", "D-no", "--json"],
    ])
    expect(f.run().criteria.C6).toMatchObject({ status: "fail", by: "human", detail: "rejected through CLEO decision D-no by decider", rejections: 2 })
    expect(f.ledger().at(-1)).toMatchObject({ type: "reject", criterion: "C6", runId, lock: f.waiter.lock, source: "ocg", decision: "D-no", decider: "decider", recorder: "agent ses_lead (open-goal-lead)" })
    expect(pendingIds(one((await bin(f.root, f.cleo.dir, ["pending", "--json"])).stdout), "waiter")).toEqual(["C2", "C5"])
  }, 30000)

  test("the owner's own answer settles an owner-named criterion, where a stored decision cannot", async () => {
    const f = fixture()
    const q = `[goal waiter run ${f.waiter.state.runId}] C5: Do you, the owner, accept the result?`
    f.cleo.answer("ask show", "D-owner", { id: "D-owner", question: q, answer: { option: "Approve" }, answeredBy: "owner", via: "mbx-owner", source: "mbx 01ABC from owner@macbook" })
    f.cleo.answer("memory decision-get", "D-stored", stored(`${q} → yes`, { id: "D-stored" }))
    const refused = await bin(f.root, f.cleo.dir, ["approve", "waiter", ...flags(f, "C5", "D-stored")])
    expect(refused.code).toBe(1)
    expect(one(refused.stdout)).toMatchObject({ ok: false, code: "E_DECISION_UNPROVEN" })
    expect(one(refused.stdout).reason).toContain("an owner-named criterion is settled by the owner's own answer alone")
    expect(f.run().criteria.C5.status).toBe("unknown")
    const accepted = await bin(f.root, f.cleo.dir, ["approve", "--decision", "D-owner", "waiter", "--criterion", "C5", "--run", f.waiter.state.runId, "--lock", f.waiter.lock])
    expect(one(accepted.stdout)).toEqual({ ok: true, criterion: "C5", act: "approve", decision: "D-owner", decider: "owner" })
    expect(f.run().criteria.C5).toMatchObject({ status: "pass", by: "human", detail: "approved through CLEO decision D-owner by owner" })
    expect(f.ledger().at(-1)).toMatchObject({ type: "approve", criterion: "C5", source: "ocg", decision: "D-owner", decider: "owner", recorder: "owner via mbx-owner" })
  }, 30000)

  test("an unproven decision writes nothing: a made-up id, another criterion's decision, or the wrong act", async () => {
    const f = fixture()
    const runId = f.waiter.state.runId
    f.cleo.answer("memory decision-get", "D-other", stored(`${C6_QUESTION(runId)} → yes`, { id: "D-other" }))
    f.cleo.answer("memory decision-get", "D-no", stored(`${question(f.waiter)} → no`, { id: "D-no" }))
    f.cleo.answer("memory decision-get", "D-yes", stored(`${C6_QUESTION(runId)} → yes`, { id: "D-yes" }))
    const before = snapshot(f.store)
    const calls = f.cleo.calls().length
    for (const [args, reason] of [
      [["approve", "waiter", ...flags(f, "C2", "D-made-up")], "cleo ask show → exit 4: decision D-made-up not found"],
      [["approve", "waiter", ...flags(f, "C2", "D-other")], "does not name this criterion of this run"],
      [["approve", "waiter", ...flags(f, "C2", "D-no")], 'does not answer "→ yes" (approve)'],
      [["reject", "waiter", ...flags(f, "C6", "D-yes")], 'does not answer "→ no" (reject)'],
    ] as const) {
      const out = await bin(f.root, f.cleo.dir, [...args])
      expect(out.code, args.join(" ")).toBe(1)
      const body = one(out.stdout)
      expect(body, args.join(" ")).toMatchObject({ ok: false, code: "E_DECISION_UNPROVEN" })
      expect(body.reason, args.join(" ")).toContain(reason)
      expect(body.reason).toContain("Nothing was written; the criterion stays with the owner.")
      expect(out.stderr).toContain(`ocg ${args[0]}: CLEO decision`)
    }
    // every decision was asked of cleo, both reads
    expect(f.cleo.calls().length).toBe(calls + 8)
    expect(snapshot(f.store)).toEqual(before)
    expect(f.run().criteria.C2.status).toBe("unknown")
    expect(f.run().criteria.C6.status).toBe("unknown")
    expect(f.ledger().filter((e) => e.type === "approve" || e.type === "reject")).toEqual([])
  }, 60000)
})

describe.skipIf(!NODE)("a worker in the goal's lineage cannot approve its own goal with its own record (T278 AC3)", () => {
  test("a stored decision recorded by the run's session, by a session that ran it, or by its parent is refused, and nothing is written", async () => {
    const f = fixture()
    const before = snapshot(f.store)
    for (const [id, session, reason] of [
      ["D-self", "ses_worker", "its recorder session ses_worker is in the goal's lineage"],
      ["D-old", "ses_old", "its recorder session ses_old is in the goal's lineage"],
      ["D-parent", "ses_parent", "its recorder session ses_parent is in the goal's lineage"],
    ] as const) {
      f.cleo.answer("memory decision-get", id, storedDecision(id, `${question(f.waiter)} → yes`, { recorder: { sessionId: session, agentId: "open-goal-lead" } }))
      const out = await bin(f.root, f.cleo.dir, ["approve", "waiter", ...flags(f, "C2", id)])
      expect(out.code, id).toBe(1)
      const body = one(out.stdout)
      expect(body, id).toMatchObject({ ok: false, code: "E_DECISION_UNPROVEN" })
      expect(body.reason, id).toContain(reason)
    }
    expect(snapshot(f.store)).toEqual(before)
    expect(f.run().criteria.C2.status).toBe("unknown")
    expect(f.ledger().filter((e) => e.type === "approve")).toEqual([])
    // the same question decided from outside the lineage, by a council the lead's call recorded, is accepted
    f.cleo.answer("memory decision-get", "D-lead", storedDecision("D-lead", `${question(f.waiter)} → yes`, { decidedBy: "council" }))
    const ok = await bin(f.root, f.cleo.dir, ["approve", "waiter", ...flags(f, "C2", "D-lead")])
    expect(one(ok.stdout)).toEqual({ ok: true, criterion: "C2", act: "approve", decision: "D-lead", decider: "decider" })
    expect(f.ledger().at(-1)).toMatchObject({ type: "approve", criterion: "C2", decision: "D-lead", recorder: "council ses_lead (open-goal-lead)" })
  }, 60000)

  test("AC3, strengthened: the bin judges by the run record alone, so a stored decision also needs an accepted recorder agent", async () => {
    const f = fixture()
    const before = snapshot(f.store)
    // a subagent the worker spawned: its session is nowhere in the run record, which the bin cannot see past
    f.cleo.answer("memory decision-get", "D-subagent", storedDecision("D-subagent", `${question(f.waiter)} → yes`, { recorder: { sessionId: "ses_subagent_7", agentId: "worker-subagent" } }))
    const subagent = await bin(f.root, f.cleo.dir, ["approve", "waiter", ...flags(f, "C2", "D-subagent")])
    expect(subagent.code).toBe(1)
    expect(one(subagent.stdout)).toMatchObject({ ok: false, code: "E_DECISION_UNPROVEN" })
    expect(one(subagent.stdout).reason).toContain('its recorder agent "worker-subagent" is not an accepted decider agent (OCGOAL_DECIDER_AGENTS lists: open-goal-lead)')
    expect(f.run().workers).not.toContain("ses_subagent_7") // the record really does not name it
    // a record that names no agent at all: the call set no CLEO_AGENT_ID, so CLEO returns agentId null
    f.cleo.answer("memory decision-get", "D-anon", storedDecision("D-anon", `${question(f.waiter)} → yes`, { recorder: { sessionId: "ses_subagent_7", agentId: null } }))
    const anonymous = await bin(f.root, f.cleo.dir, ["approve", "waiter", ...flags(f, "C2", "D-anon")])
    expect(anonymous.code).toBe(1)
    expect(one(anonymous.stdout).reason).toContain("it names no recorder agent, and only a decision recorded by an accepted agent (open-goal-lead) counts")
    // a near-miss on the accepted name is another name
    f.cleo.answer("memory decision-get", "D-near", storedDecision("D-near", `${question(f.waiter)} → yes`, { recorder: { sessionId: "ses_lead", agentId: "open-goal-lead-2" } }))
    const near = await bin(f.root, f.cleo.dir, ["approve", "waiter", ...flags(f, "C2", "D-near")])
    expect(one(near.stdout).reason).toContain('its recorder agent "open-goal-lead-2" is not an accepted decider agent')
    expect(snapshot(f.store)).toEqual(before)
    expect(f.run().criteria.C2.status).toBe("unknown")
    expect(f.ledger().filter((e) => e.type === "approve")).toEqual([])
  }, 60000)
})

describe.skipIf(!NODE)("refused by code before CLEO is asked anything (T278: fail closed)", () => {
  test("another run or lock, a finished or missing run, an unknown, non-human or settled criterion: each names its code, and cleo is not asked", async () => {
    const f = fixture()
    const before = snapshot(f.store)
    const cases: Array<[string[], string, string]> = [
      [["approve", "waiter", ...flags(f, "C2", "D1").slice(0, 1), "run-other", ...flags(f, "C2", "D1").slice(2)], "E_TARGET", "is not the current run of \"waiter\""],
      [["approve", "waiter", ...flags(f, "C2", "D1").slice(0, 3), "f".repeat(64), ...flags(f, "C2", "D1").slice(4)], "E_TARGET", "is not the current run of \"waiter\""],
      [["approve", "finished", "--run", f.finished.state.runId, "--lock", f.finished.lock, "--criterion", "C2", "--decision", "D1"], "E_TARGET", "is complete: a finished run cannot be decided"],
      [["approve", "nowhere", ...flags(f, "C2", "D1")], "E_TARGET", "has no run in this project's goal store"],
      [["approve", "waiter", ...flags(f, "C9", "D1")], "E_CRITERION", 'has no criterion "C9"'],
      [["approve", "waiter", ...flags(f, "C1", "D1")], "E_CRITERION", "C1 is a file check"],
      [["approve", "waiter", ...flags(f, "C3", "D1")], "E_CRITERION", "already settled (recorded pass by a human)"],
      [["reject", "waiter", ...flags(f, "C4", "D1")], "E_CRITERION", "already settled (recorded fail by a human)"],
    ]
    for (const [args, code, reason] of cases) {
      const out = await bin(f.root, f.cleo.dir, args)
      expect(out.code, args.join(" ")).toBe(1)
      const body = one(out.stdout)
      expect(body, args.join(" ")).toMatchObject({ ok: false, code })
      expect(body.reason, args.join(" ")).toContain(reason)
    }
    expect(f.cleo.calls()).toEqual([])
    expect(snapshot(f.store)).toEqual(before)
  }, 60000)

  test("a usage error prints its usage on stderr and nothing on stdout", async () => {
    const f = fixture()
    const runId = f.waiter.state.runId
    const before = snapshot(f.store)
    for (const args of [
      ["approve", "waiter"],
      ["reject", "waiter", "--criterion", "C2"],
      ["approve", "--criterion", "C2", "--run", runId, "--lock", f.waiter.lock, "--decision", "D1"],
      ["approve", "waiter", "waiter", ...flags(f, "C2", "D1")],
      ["approve", "waiter", ...flags(f, "C2", "D1").slice(0, -1), "--decision"],
      ["approve", "waiter", ...flags(f, "C2", "D1"), "--extra", "x"],
    ]) {
      const out = await bin(f.root, f.cleo.dir, args)
      expect(out.code, args.join(" ")).toBe(2)
      expect(out.stdout, args.join(" ")).toBe("")
      expect(out.stderr).toContain("usage: cleo-goal approve <slug> --criterion <C-id> --run <runId> --lock <lock> --decision <cleo decision id>")
    }
    expect(f.cleo.calls()).toEqual([])
    expect(snapshot(f.store)).toEqual(before)
  }, 60000)

  test("a run.json that is not a readable run is E_STATE_CORRUPT and is never written over; a cleo that cannot be run is an unproven decision", async () => {
    const f = fixture()
    const noCleo = mkdtempSync(join(tmpdir(), "ocg-nocleo-"))
    dirs.push(noCleo)
    const out = await bin(f.root, noCleo, ["approve", "waiter", ...flags(f, "C2", "D1")])
    expect(out.code).toBe(1)
    expect(one(out.stdout)).toMatchObject({ ok: false, code: "E_DECISION_UNPROVEN" })
    expect(one(out.stdout).reason).toContain("cleo ask show → exit 127")
    expect(f.run().criteria.C2.status).toBe("unknown")
    writeFileSync(join(f.store.dir("waiter"), "run.json"), "{ torn")
    for (const args of [["approve", "waiter", ...flags(f, "C2", "D1")], ["reject", "waiter", ...flags(f, "C2", "D1")]]) {
      const torn = await bin(f.root, f.cleo.dir, args)
      expect(torn.code).toBe(1)
      expect(one(torn.stdout)).toMatchObject({ ok: false, code: "E_STATE_CORRUPT" })
    }
    expect(readFileSync(join(f.store.dir("waiter"), "run.json"), "utf8")).toBe("{ torn")
    expect(f.cleo.calls()).toEqual([])
  }, 30000)
})

describe.skipIf(!NODE)("which recorder agents are accepted is owner configuration: OCGOAL_DECIDER_AGENTS (T278 review round 2)", () => {
  const LEAD_RECORD = (question: string) => storedDecision("D-lead", `${question} → yes`)

  test("with the variable unset the same stored decision is refused by name and nothing is written; with the agent listed it is accepted", async () => {
    const f = fixture()
    f.cleo.answer("memory decision-get", "D-lead", LEAD_RECORD(question(f.waiter)))
    const before = snapshot(f.store)
    // unset: no recorder agent is accepted, so only the owner's own answer could settle this
    const unset = await bin(f.root, f.cleo.dir, ["approve", "waiter", ...flags(f, "C2", "D-lead")], { OCGOAL_DECIDER_AGENTS: undefined })
    expect(unset.code).toBe(1)
    const body = one(unset.stdout)
    expect(body).toMatchObject({ ok: false, code: "E_DECISION_UNPROVEN" })
    expect(body.reason).toContain('no recorder agent is accepted, so a stored decision proves nothing (OCGOAL_DECIDER_AGENTS lists none; this one was recorded by "open-goal-lead")')
    // empty, or another agent: still refused; an agent that is listed but not this record's is refused by its name
    for (const [value, listsSomebody] of [["", false], [" , ", false], ["other-agent", true]] as const) {
      const other = await bin(f.root, f.cleo.dir, ["approve", "waiter", ...flags(f, "C2", "D-lead")], { OCGOAL_DECIDER_AGENTS: value })
      expect(other.code, value).toBe(1)
      const refused = one(other.stdout)
      expect(refused, value).toMatchObject({ ok: false, code: "E_DECISION_UNPROVEN" })
      expect(refused.reason, value).toContain(listsSomebody ? 'its recorder agent "open-goal-lead" is not an accepted decider agent (OCGOAL_DECIDER_AGENTS lists: other-agent)' : "no recorder agent is accepted")
    }
    expect(snapshot(f.store)).toEqual(before)
    expect(f.cleo.calls()).toHaveLength(8) // four attempts, each asking both reads of the stub, and nothing else ran
    // listed: the same decision, by the same agent, is accepted and written
    for (const value of ["open-goal-lead", "other-agent, open-goal-lead ", "open-goal-lead,open-goal-lead"]) {
      const accepted = await bin(f.root, f.cleo.dir, ["approve", "waiter", ...flags(f, "C2", "D-lead")], { OCGOAL_DECIDER_AGENTS: value })
      expect(accepted.code, value).toBe(0)
      expect(one(accepted.stdout), value).toEqual({ ok: true, criterion: "C2", act: "approve", decision: "D-lead", decider: "decider" })
      // settle it back so the next spelling is judged on the same starting point
      const run = f.run()
      run.criteria.C2 = { status: "unknown", rejections: 0 }
      expect(f.store.writeRun(run).written).toBe(true)
    }
    expect(f.ledger().filter((e) => e.type === "approve")).toHaveLength(3)
  }, 60000)

  test("a record whose agent is on the list is accepted; the same record is refused when the list does not name it", async () => {
    const f = fixture()
    // a release lead's record, from a session the run record does not name
    f.cleo.answer("memory decision-get", "D-release", storedDecision("D-release", `${question(f.waiter)} → yes`, { recorder: { sessionId: "ses_release", agentId: "release-lead" } }))
    const before = snapshot(f.store)
    // the list names another agent: refused by this record's agent, and nothing is written
    const refused = await bin(f.root, f.cleo.dir, ["approve", "waiter", ...flags(f, "C2", "D-release")], { OCGOAL_DECIDER_AGENTS: "open-goal-lead" })
    expect(refused.code).toBe(1)
    expect(one(refused.stdout).reason).toContain('its recorder agent "release-lead" is not an accepted decider agent (OCGOAL_DECIDER_AGENTS lists: open-goal-lead)')
    expect(snapshot(f.store)).toEqual(before)
    // the list names that agent: the same record settles the criterion
    const accepted = await bin(f.root, f.cleo.dir, ["approve", "waiter", ...flags(f, "C2", "D-release")], { OCGOAL_DECIDER_AGENTS: " release-lead " })
    expect(accepted.code).toBe(0)
    expect(f.ledger().at(-1)).toMatchObject({ type: "approve", criterion: "C2", decision: "D-release", recorder: "agent ses_release (release-lead)" })
  }, 60000)
})

// T335 AC2: the rule that refuses a stored decision recorded under the verifier's own CLEO_AGENT_ID or CLEO_SESSION_ID is
// the engine's and the tick's, whose children are workers. It is not the bin's: the bin runs in the caller's shell, whose
// environment is the caller's own, so a lead who records a decision there and approves it in that shell is not refused, and
// every receipt the bin writes is re-verified by the engine under the engine's own environment (test/host/
// cleo-human-decision.test.ts). This pins that boundary; it holds on main too.
describe.skipIf(!NODE)("T335 AC2: the rule is the engine's and the tick's", () => {
  test("the bin accepts a record under its caller's own CLEO identity", async () => {
    const f = fixture()
    // the lead's record: by the listed agent, from a session the run record does not name
    f.cleo.answer("memory decision-get", "D-lead", storedDecision("D-lead", `${question(f.waiter)} → yes`))
    // the bin's environment carries exactly that CLEO_AGENT_ID and CLEO_SESSION_ID, as the lead's own shell does
    const accepted = await bin(f.root, f.cleo.dir, ["approve", "waiter", ...flags(f, "C2", "D-lead")], { CLEO_AGENT_ID: "open-goal-lead", CLEO_SESSION_ID: "ses_lead" })
    expect(accepted.code).toBe(0)
    expect(one(accepted.stdout)).toEqual({ ok: true, criterion: "C2", act: "approve", decision: "D-lead", decider: "decider" })
    expect(f.run().criteria.C2).toMatchObject({ status: "pass", by: "human", detail: "approved through CLEO decision D-lead by decider" })
    expect(f.ledger().at(-1)).toMatchObject({ type: "approve", criterion: "C2", decision: "D-lead", recorder: "agent ses_lead (open-goal-lead)" })
  }, 60000)
})

// T337: the reader takes the recorder as CLEO returns it (T15597), `recorder: {sessionId, agentId}`. The flat shape the
// stubs used before is a shape CLEO never returned: it is refused, and nothing is written.
describe.skipIf(!NODE)("the recorder is read in CLEO's shape (T337)", () => {
  test("a flat answer (a top-level sessionId and agent, no recorder) is refused with the shape sentence, and nothing is written", async () => {
    const f = fixture()
    // the shape the stubs used before T337, which CLEO never returned
    f.cleo.answer("memory decision-get", "D-flat", { id: "D-flat", confirmationState: "accepted", decidedBy: "agent", decision: `${question(f.waiter)} → yes`, sessionId: "ses_lead", agent: "open-goal-lead" })
    const before = snapshot(f.store)
    const out = await bin(f.root, f.cleo.dir, ["approve", "waiter", ...flags(f, "C2", "D-flat")])
    expect(out.code).toBe(1)
    const body = one(out.stdout)
    expect(body).toMatchObject({ ok: false, code: "E_DECISION_UNPROVEN" })
    expect(body.reason).toContain("its recorder is not in CLEO's shape (recorder: {sessionId, agentId}); a flat sessionId or agent is not read")
    expect(snapshot(f.store)).toEqual(before)
    expect(f.ledger().filter((e) => e.type === "approve")).toEqual([])
    // both reads were made, as for any stored decision
    expect(f.cleo.calls()).toEqual([
      ["ask", "show", "D-flat", "--json"],
      ["memory", "decision-get", "D-flat", "--json"],
    ])
  }, 60000)
})

describe.skipIf(!NODE)("AC3 with CLEO ids: the run's own CLEO identity is inside the lineage (T278 review round 2)", () => {
  test("a stored decision recorded by the session and the agent the run's start named is refused, though that agent is accepted, and nothing is written", async () => {
    const f = fixture()
    // a run started through CLEO by the lead's own session and agent, for the owner: `ocg start started --actor ses_cleo_starter --agent open-goal-lead --on-behalf-of ses_cleo_beneficiary`
    const started = seed(f.store, "started", goal("started", ONE_HUMAN), { createdAt: 4_000, provenance: { actor: "ses_cleo_starter", agent: "open-goal-lead", onBehalfOf: "ses_cleo_beneficiary", source: "cleo goal start" } })
    expect(f.store.readRun("started")!.provenance).toEqual({ actor: "ses_cleo_starter", agent: "open-goal-lead", onBehalfOf: "ses_cleo_beneficiary", source: "cleo goal start" })
    const q = `[goal started run ${started.state.runId}] C2: Was the marker approved?`
    const accepted = { OCGOAL_DECIDER_AGENTS: "open-goal-lead,other-agent" }
    const startedFlags = (decision: string) => ["--run", started.state.runId, "--lock", started.lock, "--criterion", "C2", "--decision", decision]
    f.cleo.answer("memory decision-get", "D-starter", storedDecision("D-starter", `${q} → yes`, { recorder: { sessionId: "ses_cleo_starter", agentId: "open-goal-lead" } }))
    f.cleo.answer("memory decision-get", "D-starter-agent", storedDecision("D-starter-agent", `${q} → yes`, { recorder: { sessionId: "ses_session_nowhere", agentId: "open-goal-lead" } }))
    f.cleo.answer("memory decision-get", "D-beneficiary", storedDecision("D-beneficiary", `${q} → yes`, { decidedBy: "council", recorder: { sessionId: "ses_cleo_beneficiary", agentId: "other-agent" } }))
    const before = snapshot(f.store)
    for (const [decision, reason] of [
      ["D-starter", "its recorder session ses_cleo_starter is in the goal's lineage"],
      ["D-starter-agent", "its recorder agent open-goal-lead is in the goal's lineage"],
      ["D-beneficiary", "its recorder session ses_cleo_beneficiary is in the goal's lineage"],
    ] as const) {
      const out = await bin(f.root, f.cleo.dir, ["approve", "started", ...startedFlags(decision)], accepted)
      expect(out.code, decision).toBe(1)
      const body = one(out.stdout)
      expect(body, decision).toMatchObject({ ok: false, code: "E_DECISION_UNPROVEN" })
      expect(body.reason, decision).toContain(reason)
    }
    expect(snapshot(f.store)).toEqual(before)
    expect(f.store.readRun("started")!.criteria.C2.status).toBe("unknown")
    expect(f.store.all("started").filter((e) => e.type === "approve")).toEqual([])
    // a session and an agent that are none of the run's identities, with the agent accepted, still settle it
    f.cleo.answer("memory decision-get", "D-outsider", storedDecision("D-outsider", `${q} → yes`, { recorder: { sessionId: "ses_session_nowhere", agentId: "other-agent" } }))
    const outsider = await bin(f.root, f.cleo.dir, ["approve", "started", ...startedFlags("D-outsider")], accepted)
    expect(outsider.code).toBe(0)
    expect(f.store.all("started").at(-1)).toMatchObject({ type: "approve", criterion: "C2", decision: "D-outsider", recorder: "agent ses_session_nowhere (other-agent)" })
  }, 60000)
})
