import { afterAll, describe, expect, test } from "bun:test"
import { parse } from "yaml"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { callMcpTool } from "../../src/cli/mcp"
import { finishMove, splitGoal } from "../../src/cli/move"
import { ownerStallRule } from "../../src/engine/owner-stall"
import { parseContract } from "../../src/contract/provider"
import { heldSteps } from "../../src/engine/prerequisites"
import { initialRun, type RunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"
import { recordProgress } from "../../src/engine/worker-tools"

// T430: criteria move between goals: one home each, proof with its origin, old goals readable, all or nothing. Through the built bin, with a
// cleo that answers `ask show` from a file.

const CLI = join(import.meta.dir, "../../dist/cli.js")
const dirs: string[] = []
// Many projects, each with its goals and evidence: removing them takes longer than a hook's default 5 s on a loaded machine.
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
}, 60_000)

type Over = { criteria?: string[]; owner?: boolean; more?: string; budget?: string }
/** Different work, or a start refuses the second goal as a duplicate. */
const WORK: Record<string, string> = { a: "the lighthouse lamp burns", b: "railway timetables are printed", z: "seventeen oak trees stand" }
const goal = (id: string, over: Over = {}) => `schema: goal/v1
id: ${id}
title: ${WORK[id]}
intent:
  verbatim: "${WORK[id]}, ünïcode and \\"quotes\\"."
outcome: ${WORK[id]}
non_goals: [not ${id}]
constraints:
  - Never change the API: other teams use it
  - only ${id}
protect: [${id}.lock]
criteria:
${(over.criteria ?? ["C1", "C2", "C3", "C4"]).map((c, i) => `  - {id: ${c}, statement: "${id} ${c} holds", proves: ["T${i + 1}#AC1"], check: ${over.owner && i === 1 ? `{kind: human, owner: true, ask: "is it right?"}` : `{kind: file, path: ${id}-${c}.txt}`}}`).join("\n")}
invariants:
  - {id: I1, statement: the seed stays, check: {kind: file, path: .gitignore}}
plan:
${(over.criteria ?? ["C1", "C2", "C3", "C4"]).map((c, i) => `  - {id: S${i + 1}, title: "do ${c}", proves: [${c}]${i ? `, depends_on: [S${i}]` : ""}}`).join("\n")}
cleo:
  tasks: [T1, T2, T3, T4, T9]
budget: ${over.budget ?? "{turns: 40, wall: 4h}"}
stop:
  escalate_when:
    - A step needs the owner: money for ${id}
${over.more ?? ""}`

function project(goals: Record<string, string>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ocg-t430-")))
  dirs.push(root)
  const work = join(root, "work"), answers = join(root, "answers"), cleo = join(root, "cleo")
  mkdirSync(answers)
  writeFileSync(cleo, `#!/bin/sh\n[ "$1 $2" = "ask show" ] && [ -f '${answers}'/"$3" ] && exec cat '${answers}'/"$3"\necho '{"success":false}'; exit 4\n`)
  chmodSync(cleo, 0o755)
  const env = { PATH: process.env.PATH ?? "", HOME: root, CLAUDE_CONFIG_DIR: join(root, "claude"), OCGOAL_CLEO_BIN: cleo }
  const dir = (slug: string) => join(work, ".cleo", "goals", slug)
  const bin = (args: string[], session = "s", input = "", harness = "claude-code") => {
    const r = spawnSync("node", [CLI, ...args], { cwd: work, env: { ...env, CLEO_HOOK_PROVIDER: harness, [harness === "codex" ? "CODEX_THREAD_ID" : "CLAUDE_CODE_SESSION_ID"]: session }, input, encoding: "utf8", timeout: 60_000 })
    return { code: r.status, err: r.stderr, json: r.stdout.trim() ? JSON.parse(r.stdout) : undefined }
  }
  for (const [slug, text] of Object.entries(goals)) {
    mkdirSync(dir(slug), { recursive: true })
    writeFileSync(join(dir(slug), "goal.yaml"), text)
    if (text.includes("owner: true")) {
      // No Stop harness starts such a goal, so its run is written as OpenCode's would stand after a take-over.
      const store = new Store(work), read = store.readContract(slug)!
      const state = initialRun(read.contract!, { sessionID: slug === "a" ? "s" : `s-${slug}`, runId: `run-${slug}`, lock: read.lock, harness: { name: "claude", version: null, capabilities: null } })
      store.writeContractSnapshot(slug, state.runId, state.lock, text)
      store.writeRun(state)
      store.ledger(slug, { type: "start", runId: state.runId, sessionID: state.sessionID, lock: state.lock })
      continue
    }
    const r = bin(["start", slug, "--session", slug === "a" ? "s" : `s-${slug}`], "s")
    if (r.code !== 0) throw new Error(r.err)
  }
  const run = (slug: string) => JSON.parse(readFileSync(join(dir(slug), "run.json"), "utf8")) as RunState
  const edit = (slug: string, change: (run: RunState) => void) => {
    const state = run(slug)
    change(state)
    writeFileSync(join(dir(slug), "run.json"), JSON.stringify(state))
  }
  const file = (slug: string) => readFileSync(join(dir(slug), "goal.yaml"), "utf8")
  const contract = (slug: string) => parseContract(file(slug), { slug, decisions: [] }).contract!
  const answer = (id: string, question: string, over: object = {}) => writeFileSync(join(answers, id), JSON.stringify({ success: true, data: { id, question, answer: { option: "Accept" }, answeredBy: "owner", via: "ask-tool", ...over } }))
  const split = (plan: object, more: string[] = [], session = "s") => bin(["split", "a", "--plan", "-", "--reason", "too much for one session", ...more], session, JSON.stringify(plan))
  const all = () => Object.fromEntries(readdirSync(join(work, ".cleo", "goals")).sort().map((slug) => [slug, existsSync(join(dir(slug), "run.json")) ? [readFileSync(join(dir(slug), "run.json"), "utf8"), file(slug), readFileSync(join(dir(slug), "ledger.jsonl"), "utf8")] : "?"]))
  const ledger = (slug: string) => readFileSync(join(dir(slug), "ledger.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line))
  return { root, work, env, dir, bin, run, edit, file, contract, answer, split, all, ledger }
}
/** As if part of the work was done: C2 proven by the host with evidence, C3 rejected once. */
const worked = (run: RunState) => {
  run.turn = 10
  run.criteria.C2 = { status: "pass", by: "verifier", at: 5, detail: "seen", rejections: 1, evidence: { files: { "x.txt": "abc" }, at: 5 } }
  run.criteria.C3 = { status: "fail", by: "host", at: 6, rejections: 2 }
  run.steps.S1 = "done"
}
/** A preload that kills the process at its nth write below a goals folder. */
function killAt(root: string, at: number): string {
  const preload = join(root, "kill.cjs")
  writeFileSync(preload, `const fs = require("node:fs"); let n = 0
for (const name of ["renameSync", "appendFileSync", "writeFileSync", "mkdirSync"]) { const real = fs[name]; fs[name] = (...args) => { if (String(args[0]).includes("/goals/") && ++n === ${at}) process.kill(process.pid, "SIGKILL"); return real(...args) } }
require("node:module").syncBuiltinESMExports()`)
  return preload
}
const PLAN = { goals: [{ slug: "b", title: "the second part", outcome: "b is done", criteria: ["C2", "C3"] }] }

describe("cleo-goal split (T430)", () => {
  test("splits a part off: every criterion has one home, its proof goes along with its origin, and the budget is shared", () => {
    const f = project({ a: goal("a") })
    f.edit("a", worked)
    const before = f.run("a")
    const done = f.split(PLAN)
    expect(done.json, done.err).toMatchObject({ ok: true, kind: "split", approveAgain: [], goals: [{ slug: "b", criteria: ["C2", "C3", "I1"], status: "paused" }], sources: [{ slug: "a", status: "running", left: ["C1", "C4", "I1"] }] })
    const [a, b] = [f.contract("a"), f.contract("b")]
    expect([a.criteria.map((c) => c.id), b.criteria.map((c) => c.id)]).toEqual([["C1", "C4"], ["C2", "C3"]])
    // the owner's words, rules, stops and protection stand whole in the new goal
    for (const key of ["intent", "constraints", "non_goals", "protect", "stop", "invariants"] as const) expect(b[key]).toEqual(a[key])
    expect(b.constraints).toContain("Never change the API: other teams use it")
    expect([b.plan.map((s) => [s.id, s.depends_on]), b.cleo!.tasks.map((t) => t.id), a.cleo!.tasks.map((t) => t.id)]).toEqual([[["S2", []], ["S3", ["S2"]]], ["T2", "T3"], ["T1", "T4", "T9"]])
    expect(b.meta.origin).toEqual(["C2", "C3"].map((c) => ({ goal: "a", run: before.runId, lock: before.lock, criterion: c, as: c })))
    // 30 turns were left for 4 criteria: 15 go along, and the old goal gives them up
    expect([b.budget.turns, a.budget.turns, (b.budget.wallMs ?? 0) + (a.budget.wallMs ?? 0)]).toEqual([15, 25, 4 * 3_600_000])
    const [ra, rb] = [f.run("a"), f.run("b")]
    expect(rb.criteria.C2).toEqual({ ...before.criteria.C2!, from: { goal: "a", run: before.runId, criterion: "C2" } })
    expect(rb.criteria.C3).toMatchObject({ status: "fail", rejections: 2 })
    expect(ra.criteria.C2).toBeUndefined()
    expect([ra.turn, ra.runId, ra.steps.S1, rb.turn]).toEqual([10, before.runId, "done", 0])
    expect(ra.became).toEqual([{ move: done.json.id, goal: "b", run: rb.runId, criteria: { C2: "C2", C3: "C3" }, steps: { S2: "S2", S3: "S3" } }])
    expect(f.ledger("a").at(-1)).toMatchObject({ type: "split", by: "agent", actorSessionID: "s", rationale: "too much for one session" })
    expect(f.ledger("b")[0]).toMatchObject({ type: "start", from: [{ goal: "a", run: before.runId }] })
    expect(readdirSync(join(f.work, ".cleo", "goals")).sort()).toEqual(["a", "b"])

    // the old goal goes on at its next Stop; the new one waits, and any session of any harness starts it
    const stop = f.bin(["tick"], "s", JSON.stringify({ hook_event_name: "Stop", session_id: "s" }))
    expect([f.run("a").turn, stop.err.includes("INTEGRITY")]).toEqual([11, false])
    expect(f.run("b").status).toBe("paused")
    const taken = f.bin(["takeover", "b"], "n", "", "codex")
    expect(taken.json, taken.err).toMatchObject({ ok: true, status: "running", resumed: true })
    f.bin(["tick"], "n", JSON.stringify({ hook_event_name: "Stop", session_id: "n" }), "codex")
    expect([f.run("b").turn, f.run("b").status, f.run("a").turn]).toEqual([1, "running", 11])
    // it exports whole
    expect(f.bin(["export", "--json", "--slug", "b"]).json.goals[0].head).toMatchObject({ damage: null, ownerText: a.intent.verbatim })
    // the same command again makes nothing twice
    const state = f.all()
    expect(f.split(PLAN).json).toMatchObject({ ok: true, already: true, id: done.json.id })
    expect(f.all()).toEqual(state)
  }, 60_000)

  test("splits a whole goal: the old one ends, stays readable and names the new ones, and trace follows every criterion", () => {
    const f = project({ a: goal("a") })
    f.edit("a", worked)
    const plan = { goals: [{ slug: "b", title: "b", outcome: "b", criteria: ["C1", "C2"] }, { slug: "c", title: "c", outcome: "c", criteria: ["C3", "C4"] }] }
    expect(f.split(plan).json).toMatchObject({ ok: true, sources: [{ slug: "a", status: "superseded", left: [] }] })
    expect(f.run("a")).toMatchObject({ status: "superseded", reason: "split into b, c" })
    expect(f.file("a")).toContain("a C1 holds")
    expect(f.bin(["takeover", "a"], "n").json.code).toBe("E_TAKEOVER_FINISHED")
    // part of b goes on into d
    expect(f.bin(["split", "b", "--plan", "-", "--reason", "again"], "s", JSON.stringify({ goals: [{ slug: "d", title: "d", outcome: "d", criteria: ["C2"] }] })).json.ok).toBe(true)
    const of = (what: string[]) => f.bin(["trace", ...what]).json
    expect(of(["a#C2"]).criteria).toEqual([{ home: { goal: "d", run: f.run("d").runId, criterion: "C2", status: "pass", goalStatus: "paused", archived: false }, statement: "a C2 holds", cameFrom: [{ goal: "a", run: f.run("a").runId, criterion: "C2" }, { goal: "b", run: f.run("b").runId, criterion: "C2" }], tasks: ["T2#AC1"] }])
    expect(f.run("d").criteria.C2!.from).toEqual({ goal: "a", run: f.run("a").runId, criterion: "C2" })
    expect(of(["d#C2"]).criteria).toEqual(of(["a#C2"]).criteria)
    expect(of(["--task", "T2"]).criteria).toEqual(of(["a#C2"]).criteria)
    const whole = of(["a"])
    expect(whole.criteria.map((c: { home: { goal: string; criterion: string } }) => `${c.home.goal}#${c.home.criterion}`).sort()).toEqual(["b#C1", "c#C3", "c#C4", "d#C2"])
    expect(whole.goals.find((g: { goal: string }) => g.goal === "a")).toMatchObject({ status: "superseded", from: [], became: ["b", "c"] })
    expect([f.bin(["trace", "nope"]).code, f.bin(["trace", "a#C9"]).code, f.bin(["trace"]).code]).toEqual([1, 1, 2])
  }, 60_000)

  test("asks the owner only for what is the owner's: a sign-off of their own, a new outcome, a bigger budget", () => {
    const f = project({ a: goal("a", { owner: true }) })
    f.edit("a", (run) => { run.criteria.C2 = { status: "pass", by: "human", at: 1, rejections: 0 } })
    const before = f.all()
    // C2 is the owner's: it moves only with a yes to exactly this
    const asked = f.split(PLAN).json
    expect(asked).toMatchObject({ code: "E_MOVE_OWNER", reason: expect.stringContaining("a#C2 is the owner's own sign-off"), plan: { goals: [{ budget: { turns: 20, wall: "119m" } }] } })
    f.answer("D1", asked.request.question, { answeredBy: "agent" })
    f.answer("D2", asked.request.question)
    expect(f.split(asked.plan, ["--decision", "D1"]).json.code).toBe("E_MOVE_UNPROVEN")
    expect(f.split({ goals: [{ ...asked.plan.goals[0], outcome: "something else" }] }, ["--decision", "D2"]).json.code).toBe("E_MOVE_UNPROVEN")
    expect(f.all()).toEqual(before)
    // turns that go by while the owner thinks do not change the question
    f.edit("a", (run) => { run.turn = 7 })
    const done = f.split(asked.plan, ["--decision", "D2"])
    expect(done.json, done.err).toMatchObject({ ok: true, approveAgain: ["b#C2"] })
    expect(f.run("b").criteria.C2).toEqual({ status: "unknown", rejections: 0, from: { goal: "a", run: f.run("a").runId, criterion: "C2" } })
    expect(f.ledger("a").at(-1)).toMatchObject({ type: "split", by: "owner", decision: "D2" })

    const g = project({ a: goal("a", { owner: true }) })
    // C2 stays where it is, so nobody is asked
    expect(g.split({ goals: [{ slug: "b", title: "b", outcome: "b", criteria: ["C1"] }] }).json.ok).toBe(true)
    const h = project({ a: goal("a") })
    expect(h.split({ ...PLAN, outcome: "less" }).json.reason).toContain("the outcome of a changes")
    expect(h.split({ goals: [{ ...PLAN.goals[0], budget: { turns: 60, wall: "1h" } }] }).json.reason).toContain("more turns than is left")
    expect(h.split({ goals: [{ ...PLAN.goals[0], budget: { turns: 5 } }] }).json.reason).toContain("no limit of wallMs")
    expect(h.split({ goals: [{ ...PLAN.goals[0], budget: { turns: 5, wall: "1h" } }] }).json.ok).toBe(true)
    expect([h.contract("a").budget.turns, h.contract("b").budget.turns]).toEqual([35, 5])
  }, 60_000)

  test("refusals change nothing and say what is wrong", () => {
    const f = project({ a: goal("a"), z: goal("z") })
    const before = f.all()
    const one = PLAN.goals[0]!
    for (const [plan, says] of [
      [{}, "names no new goal"],
      [{ goals: [{ ...one, criteria: ["C9"] }] }, "has no criterion C9"],
      [{ goals: [{ ...one, criteria: ["I1"] }] }, "stands in every part"],
      [{ goals: [one, { ...one, slug: "c" }] }, "every criterion has one home"],
      [{ goals: [{ ...one, slug: "z" }] }, 'a goal "z" here already'],
      [{ goals: [{ ...one, slug: "a" }] }, "used twice"],
      [{ goals: [{ ...one, criterias: [] }] }, "criterias, which is not understood"],
      [{ goals: [{ ...one, budget: { turn: 3 } }] }, "unknown key"],
    ] as const) expect(f.split(plan).json, says).toMatchObject({ ok: false, reason: expect.stringContaining(says) })
    // another session at work on it
    expect(f.split(PLAN, [], "stranger").json.code).toBe("E_MOVE_HOLDER_LIVE")
    expect(f.all()).toEqual(before)
    f.edit("a", (run) => { run.status = "verifying" })
    expect(f.split(PLAN).json.code).toBe("E_MOVE_STATE")
    f.edit("a", (run) => { run.status = "running" })
    writeFileSync(join(f.dir("a"), "goal.yaml"), goal("a").replace("a C1 holds", "edited"))
    expect(f.split(PLAN).json.code).toBe("E_MOVE_CONTRACT")
  }, 60_000)
})

describe("cleo-goal combine (T430)", () => {
  const combine = (f: ReturnType<typeof project>, plan: object = { title: "both", outcome: "both are done" }, more: string[] = []) => f.bin(["combine", "a", "b", "--into", "ab", "--plan", "-", "--reason", "one piece of work", ...more], "s", JSON.stringify(plan))
  /** Goal b waits for its session, so the caller may combine it. */
  const idle = (f: ReturnType<typeof project>, slug: string) => f.edit(slug, (run) => { run.updatedAt -= 3_600_000; if (run.bound) run.bound.at -= 3_600_000 })

  test("makes one goal of two: no criterion or proof is lost or counted twice, the words of both are whole, nothing of the budget is gained", () => {
    const f = project({ a: goal("a"), b: goal("b", { budget: "{turns: 20, wall: 90m}" }) })
    f.edit("a", worked)
    f.edit("b", (run) => { run.turn = 4; run.criteria.C1 = { status: "pass", by: "host", at: 3, rejections: 0 } })
    idle(f, "b")
    const [a, b] = [f.run("a"), f.run("b")]
    const done = combine(f)
    expect(done.json, done.err).toMatchObject({ ok: true, kind: "combine", goals: [{ slug: "ab" }], sources: [{ slug: "a", status: "superseded" }, { slug: "b", status: "superseded" }] })
    const ab = f.contract("ab"), run = f.run("ab")
    expect(ab.criteria.map((c) => [c.id, c.statement])).toEqual(["a C1", "a C2", "a C3", "a C4", "b C1", "b C2", "b C3", "b C4"].map((s, i) => [`C${i + 1}`, `${s} holds`]))
    expect(ab.intent.verbatim).toBe('From goal "a":\nthe lighthouse lamp burns, ünïcode and "quotes".\n\nFrom goal "b":\nrailway timetables are printed, ünïcode and "quotes".')
    expect([ab.constraints, ab.protect, ab.non_goals, ab.stop.escalate_when]).toEqual([["Never change the API: other teams use it", "only a", "only b"], ["a.lock", "b.lock"], ["not a", "not b"], ["A step needs the owner: money for a", "A step needs the owner: money for b"]])
    expect([ab.invariants.map((c) => c.id), ab.plan.map((s) => [s.id, s.proves, s.depends_on])[5]]).toEqual([["I1"], ["S6", ["C6"], ["S5"]]])
    expect([ab.budget.turns, ab.budget.wallMs, run.turn]).toEqual([60, 330 * 60_000, 14])
    expect(Object.entries(run.criteria).filter(([, c]) => c.status === "pass").map(([id, c]) => [id, c.from])).toEqual([["C2", { goal: "a", run: a.runId, criterion: "C2" }], ["C5", { goal: "b", run: b.runId, criterion: "C1" }]])
    expect(run.criteria.C2!.evidence).toEqual({ files: { "x.txt": "abc" }, at: 5 })
    expect(run.steps.S1).toBe("done")
    expect([f.run("a").became, f.run("b").became]).toEqual([[{ move: done.json.id, goal: "ab", run: run.runId, criteria: { C1: "C1", C2: "C2", C3: "C3", C4: "C4" }, steps: { S1: "S1", S2: "S2", S3: "S3", S4: "S4" } }], [{ move: done.json.id, goal: "ab", run: run.runId, criteria: { C1: "C5", C2: "C6", C3: "C7", C4: "C8" }, steps: { S1: "S5", S2: "S6", S3: "S7", S4: "S8" } }]])
    expect(f.bin(["trace", "b#C1"]).json.criteria).toMatchObject([{ home: { goal: "ab", criterion: "C5", status: "pass" }, cameFrom: [{ goal: "b", criterion: "C1" }] }])
    expect(combine(f).json).toMatchObject({ ok: true, already: true })
    expect(f.bin(["takeover", "ab"], "n").json).toMatchObject({ ok: true, status: "running" })
  }, 60_000)

  test("a split is undone by a combine, and every criterion is back with its first origin", () => {
    const f = project({ a: goal("a") })
    f.edit("a", worked)
    const first = f.run("a").runId
    expect(f.split({ goals: [{ slug: "b", title: "b", outcome: "b", criteria: ["C2", "C3"] }] }).json.ok).toBe(true)
    expect(combine(f, { title: "a again", outcome: "a is done" }).json.ok).toBe(true)
    const ab = f.contract("ab")
    expect(ab.criteria.map((c) => c.statement).sort()).toEqual(["a C1 holds", "a C2 holds", "a C3 holds", "a C4 holds"])
    expect([ab.budget.turns, f.run("ab").turn, ab.constraints]).toEqual([40, 10, ["Never change the API: other teams use it", "only a"]])
    // T445 (fixed by T446): the rule that stood in both parts stands once again
    expect(ab.invariants.map((c) => [c.id, c.statement])).toEqual([["I1", "the seed stays"]])
    const moved = Object.values(f.run("ab").criteria).find((c) => c.status === "pass")!
    expect(moved.from).toEqual({ goal: "a", run: first, criterion: "C2" })
    // T448: each new goal measures the work since its oldest source began, not since the move
    expect([f.run("b").base.startedAt, f.run("ab").base.startedAt]).toEqual([f.run("a").createdAt, f.run("a").createdAt])
  }, 60_000)

  test("asks the owner for a bigger budget or a sign-off of their own, takes the stricter rules, and refuses live or different work", () => {
    const f = project({ a: goal("a", { more: "autonomy: {amend: [budget, timeout], on_stall: continue}\nverification: {mode: host}\n" }), b: goal("b", { more: "autonomy: {amend: [timeout]}\nverification: {mode: host+verifier, max_rejections: 2}\n" }) })
    expect(combine(f).json.code).toBe("E_MOVE_HOLDER_LIVE")
    idle(f, "b")
    expect(combine(f, { title: "t", outcome: "o", budget: { turns: 500, wall: "1h" } }).json).toMatchObject({ code: "E_MOVE_OWNER", reason: expect.stringContaining("larger than the goals had") })
    expect(combine(f, { title: "t" }).json.code).toBe("E_MOVE_PLAN")
    expect(combine(f).json.ok).toBe(true)
    const ab = f.contract("ab")
    expect([ab.autonomy.amend, ab.autonomy.on_stall, ab.verification.mode, ab.verification.max_rejections]).toEqual([["timeout"], "pause", "host+verifier", 2])
    const g = project({ a: goal("a"), b: goal("b", { owner: true }) })
    idle(g, "b")
    expect(combine(g).json.reason).toContain("b#C2 is the owner's own sign-off")
  }, 60_000)
})

describe("what a person or a lead holds goes along (T430)", () => {
  const combine = (f: ReturnType<typeof project>, plan: object = { title: "both", outcome: "both are done" }, more: string[] = []) => f.bin(["combine", "a", "b", "--into", "ab", "--plan", "-", "--reason", "one piece of work", ...more], "s", JSON.stringify(plan))
  const idle = (f: ReturnType<typeof project>, slug: string) => f.edit(slug, (run) => { run.updatedAt -= 3_600_000; if (run.bound) run.bound.at -= 3_600_000 })
  const stopped = (status: RunState["status"], reason: string) => (run: RunState) => { Object.assign(run, { status, reason, activeSince: null }) }

  test("a goal a person paused, or that waits for a review, stays so in every part, and no take-over runs it", () => {
    for (const [status, reason] of [["paused", "paused by you"], ["needs_review", "C2 was flagged as contradictory"]] as const) {
      const f = project({ a: goal("a") })
      f.edit("a", stopped(status, reason))
      expect(f.split(PLAN).json, status).toMatchObject({ ok: true, goals: [{ slug: "b", status }] })
      expect(f.bin(["takeover", "b"], "n").json, status).toMatchObject({ ok: true, status })
      expect([f.run("a"), f.run("b")].map((run) => [run.status, run.reason])).toEqual([[status, reason], [status, reason]])
      expect(f.bin(["resume", "b"], "n").code).not.toBe(0)
      expect(f.run("b").status).toBe(status)
    }
    // a pause the engine made holds nobody
    const g = project({ a: goal("a") })
    g.edit("a", stopped("paused", "stalled: no change the host could see for 3 turns"))
    g.split(PLAN)
    expect(g.bin(["takeover", "b"], "n").json).toMatchObject({ ok: true, status: "running" })
  }, 60_000)

  test("goals of which only some are stopped by a person do not combine; when all are, the new one is stopped too", () => {
    const f = project({ a: goal("a"), b: goal("b") })
    idle(f, "b")
    f.edit("b", stopped("paused", "paused by you"))
    const before = f.all()
    expect(combine(f).json).toMatchObject({ code: "E_MOVE_STATE", reason: expect.stringContaining("b is paused (paused by you)") })
    expect(f.all()).toEqual(before)
    f.edit("a", stopped("paused", "paused by you"))
    expect(combine(f).json).toMatchObject({ ok: true, goals: [{ status: "paused" }] })
    expect(f.bin(["takeover", "ab"], "n").json).toMatchObject({ ok: true, status: "paused" })
  }, 60_000)

  test("a limit is never lost without the owner: a goal stopped at its budget, or combined with one that has none", () => {
    const f = project({ a: goal("a", { budget: "{turns: 10}" }), b: goal("b", { budget: "{wall: 4h}" }) })
    idle(f, "b")
    f.edit("a", (run) => { run.turn = 10; stopped("budget_limited", "turns 10/10")(run) })
    const asked = combine(f).json
    expect(asked).toMatchObject({ code: "E_MOVE_OWNER" })
    for (const says of ["the limit of turns that a had would be gone", "the limit of wallMs that b had would be gone", "a stopped at its limit"]) expect(asked.reason).toContain(says)
    expect(combine(f, { title: "t", outcome: "o", budget: { turns: 60, wall: "4h" } }).json.reason).toContain("larger than the goals had together (turns)")
    f.answer("D1", asked.request.question)
    expect(combine(f, undefined, ["--decision", "D1"]).json).toMatchObject({ ok: true })

    const g = project({ a: goal("a") })
    g.edit("a", stopped("backstop_limited", "backstop"))
    expect(g.split(PLAN).json).toMatchObject({ code: "E_MOVE_OWNER", reason: expect.stringContaining("a stopped at its limit") })
  }, 60_000)

  test("a worker goal stays with its lead, which sees the parts instead of the goal that ended", () => {
    const f = project({ a: goal("a"), b: goal("b"), z: goal("z") })
    const lead = { parentSessionID: "s-z", parentRun: { id: f.run("z").runId, source: "local" as const } }
    f.edit("a", (run) => { Object.assign(run, lead) })
    idle(f, "b")
    expect(combine(f).json).toMatchObject({ code: "E_MOVE_PLAN", reason: expect.stringContaining("different leads") })
    f.edit("b", (run) => { Object.assign(run, lead) })
    expect(combine(f).json.ok).toBe(true)
    expect(f.run("ab")).toMatchObject(lead)
    expect(f.ledger("ab")[0]).toMatchObject({ type: "start", ...lead })
    const children = () => f.bin(["children", "z", "--min", "1"]).json
    expect(children()).toMatchObject({ ok: false, total: 1, children: [{ slug: "ab", status: "paused" }] })
    expect(children().missing).toHaveLength(1)

    // everything of it split up again: the lead waits for both parts and not for the goal that is gone
    f.bin(["takeover", "ab"], "s")
    const ids = Object.keys(f.run("ab").criteria).filter((id) => id.startsWith("C"))
    const parts = f.bin(["split", "ab", "--plan", "-", "--reason", "r"], "s", JSON.stringify({ goals: [{ slug: "p", title: "p", outcome: "p", criteria: ids.slice(0, 4) }, { slug: "q", title: "q", outcome: "q", criteria: ids.slice(4) }] }))
    expect(parts.json, parts.err).toMatchObject({ ok: true, sources: [{ slug: "ab", status: "superseded" }] })
    expect(children()).toMatchObject({ ok: false, total: 2, children: [{ slug: "p" }, { slug: "q" }] })
    expect(children().missing.join()).not.toContain("superseded")
  }, 60_000)

  test("all criteria in one new goal with another outcome is a change of the outcome, so the owner decides", () => {
    const f = project({ a: goal("a") })
    const whole = (outcome: string) => ({ goals: [{ slug: "b", title: "b", outcome, criteria: ["C1", "C2", "C3", "C4"] }] })
    expect(f.split(whole("less than before")).json).toMatchObject({ code: "E_MOVE_OWNER", reason: expect.stringContaining("the outcome of a changes") })
    f.edit("a", worked)
    expect(f.split(whole(WORK.a!)).json.ok).toBe(true)
    expect(f.run("b").steps.S1).toBe("done")
  }, 60_000)
})

test("moved proof falls when its check no longer holds (T430)", () => {
  const f = project({ a: goal("a") })
  for (const id of ["C2", "C3"]) writeFileSync(join(f.work, `a-${id}.txt`), "x")
  writeFileSync(join(f.work, ".gitignore"), "x")
  f.edit("a", (run) => { for (const id of ["C2", "C3"]) run.criteria[id] = { status: "pass", by: "host", at: 5, rejections: 0 } })
  expect(f.split(PLAN).json.ok).toBe(true)
  f.bin(["takeover", "b"], "n")
  expect([f.run("b").criteria.C2!.status, f.run("b").criteria.C3!.status]).toEqual(["pass", "pass"])
  rmSync(join(f.work, "a-C2.txt"))
  expect(f.bin(["claim", "--summary", "all there", "--session", "n"], "n").code).toBe(0)
  f.bin(["tick"], "n", JSON.stringify({ hook_event_name: "Stop", session_id: "n" }))
  expect(f.run("b").criteria.C2!.status).toBe("fail")
  expect(f.run("b").status).not.toBe("complete")
}, 60_000)

test("a new goal's id that another goal takes meanwhile loses no criterion (T430)", async () => {
  const input = (f: ReturnType<typeof project>, step?: (name: string) => void) => ({ store: new Store(f.work), root: f.work, rationale: "r", session: "s", cleo: async () => ({ stdout: "", exit: 1 }), reviews: () => [], ...(step ? { step } : {}) })
  const foreign = (f: ReturnType<typeof project>) => {
    mkdirSync(f.dir("b"), { recursive: true })
    writeFileSync(join(f.dir("b"), "goal.yaml"), goal("b"))
  }
  // before the journal: nothing happened
  const f = project({ a: goal("a", { owner: true }) })
  const asked = await splitGoal(input(f), "a", JSON.stringify(PLAN))
  if (asked.ok || !asked.request || !asked.plan) throw new Error("the owner was not asked")
  f.answer("D1", asked.request.question)
  const before = f.all().a
  const late = await splitGoal({ ...input(f), decision: "D1", cleo: async () => (foreign(f), { stdout: readFileSync(join(f.root, "answers", "D1"), "utf8"), exit: 0 }) }, "a", JSON.stringify(asked.plan))
  expect(late).toMatchObject({ ok: false, code: "E_MOVE_EXISTS" })
  expect(f.all().a).toEqual(before)
  expect(finishMove(new Store(f.work), f.work)).toBeUndefined()

  // after it: the decision stands, the source keeps everything, and the move is finished once the id is free
  for (const name of ["goal b", "journal"]) {
    const g = project({ a: goal("a") })
    const criteria = Object.keys(g.run("a").criteria)
    const taken = await splitGoal(input(g, (step) => { if (step === name) foreign(g) }), "a", JSON.stringify(PLAN))
    expect(taken, name).toMatchObject({ ok: false, code: "E_MOVE_EXISTS", reason: expect.stringContaining("decided but not finished") })
    expect(Object.keys(g.run("a").criteria)).toEqual(criteria)
    expect(g.contract("b").criteria[0]!.statement).toBe("b C1 holds")
    expect(finishMove(new Store(g.work), g.work)).toMatchObject({ ok: false, code: "E_MOVE_EXISTS" })
    rmSync(g.dir("b"), { recursive: true })
    expect(finishMove(new Store(g.work), g.work)).toMatchObject({ ok: true })
    expect([g.contract("a"), g.contract("b")].map((c) => c.criteria.map((x) => x.statement))).toEqual([["a C1 holds", "a C4 holds"], ["a C2 holds", "a C3 holds"]])
  }
}, 60_000)

test("a combine killed at any write is done fully or not at all (T430)", () => {
  let decided = 0
  for (let at = 1; at < 40; at++) {
    const f = project({ a: goal("a"), b: goal("b") })
    f.edit("a", worked)
    f.edit("b", (run) => { run.updatedAt -= 3_600_000; run.bound!.at -= 3_600_000 })
    const before = f.all()
    const preload = killAt(f.root, at)
    const args = ["combine", "a", "b", "--into", "ab", "--plan", "-", "--reason", "r"], plan = JSON.stringify({ title: "both", outcome: "both are done" })
    const killed = spawnSync("node", ["--require", preload, CLI, ...args], { cwd: f.work, env: { ...f.env, CLEO_HOOK_PROVIDER: "claude-code", CLAUDE_CODE_SESSION_ID: "s" }, input: plan, encoding: "utf8" })
    if (killed.signal !== "SIGKILL") break
    if (existsSync(join(f.work, ".cleo", "goals", ".goal-move.json"))) {
      decided++
      if (at % 2) f.bin(["tick"], "s", JSON.stringify({ hook_event_name: "Stop", session_id: "s" }))
    } else if (!f.run("b").became) expect([f.all().a, f.all().b], `kill ${at}`).toEqual([before.a!, before.b!])
    const again = f.bin(args, "s", plan)
    expect(again.json, `kill ${at}: ${again.err}`).toMatchObject({ ok: true })
    expect(f.contract("ab").criteria.map((c) => c.statement), `kill ${at}`).toEqual(["a C1", "a C2", "a C3", "a C4", "b C1", "b C2", "b C3", "b C4"].map((s) => `${s} holds`))
    for (const slug of ["a", "b"]) expect([f.run(slug).status, f.run(slug).became!.length, f.ledger(slug).filter((e) => e.type === "combine").length], `kill ${at} ${slug}`).toEqual(["superseded", 1, 1])
    expect([f.run("ab").criteria.C2!.status, f.run("ab").turn], `kill ${at}`).toEqual(["pass", 10])
    expect(readdirSync(join(f.work, ".cleo", "goals")).filter((name) => !name.endsWith(".lock")).sort(), `kill ${at}`).toEqual(["a", "ab", "b"])
  }
  expect(decided).toBeGreaterThan(8)
}, 240_000)

test("killed at any write, a move is done fully or not at all, and the next command or Stop finishes it (T430)", () => {
  const plan = { goals: [{ slug: "b", title: "b", outcome: "b", criteria: ["C2"] }, { slug: "c", title: "c", outcome: "c", criteria: ["C3"] }] }
  let decided = 0
  for (let at = 1; at < 40; at++) {
    const f = project({ a: goal("a") })
    f.edit("a", worked)
    const before = f.all()
    const preload = killAt(f.root, at)
    const killed = spawnSync("node", ["--require", preload, CLI, "split", "a", "--plan", "-", "--reason", "too much for one session"], { cwd: f.work, env: { ...f.env, CLEO_HOOK_PROVIDER: "claude-code", CLAUDE_CODE_SESSION_ID: "s" }, input: JSON.stringify(plan), encoding: "utf8" })
    if (killed.signal !== "SIGKILL") break
    const journal = existsSync(join(f.work, ".cleo", "goals", ".goal-move.json"))
    if (journal) decided++
    // either the next Stop or the same command again
    if (at % 2) f.bin(["tick"], "s", JSON.stringify({ hook_event_name: "Stop", session_id: "s" }))
    else if (!journal && !f.run("a").became) expect(f.all().a, `kill ${at}`).toEqual(before.a!)
    const again = f.split(plan)
    expect(again.json, `kill ${at}: ${again.err}`).toMatchObject({ ok: true })
    const homes = ["a", "b", "c"].flatMap((slug) => f.contract(slug).criteria.map((c) => `${c.id}@${slug}`)).sort()
    expect(homes, `kill ${at}`).toEqual(["C1@a", "C2@b", "C3@c", "C4@a"])
    expect([f.run("b").criteria.C2!.status, f.run("a").became!.length, f.ledger("a").filter((e) => e.type === "split").length], `kill ${at}`).toEqual(["pass", 2, 1])
    expect(new Store(f.work).readContract("a")!.lock).toBe(f.run("a").lock)
    // a lock of the killed process may stay; the next writer takes it over
    expect(readdirSync(join(f.work, ".cleo", "goals")).filter((name) => !name.endsWith(".lock")).sort(), `kill ${at}`).toEqual(["a", "b", "c"])
  }
  expect(decided).toBeGreaterThan(8)
}, 240_000)

test("a session that writes to its goal during the move loses nothing (T430)", async () => {
  const f = project({ a: goal("a") })
  const store = new Store(f.work)
  let notes = 0
  const result = await splitGoal({ store, root: f.work, rationale: "r", session: "s", cleo: async () => ({ stdout: "", exit: 1 }), reviews: () => [], step: (name) => {
    if (name !== "source a" || notes >= 3) return
    notes++
    expect(f.bin(["progress", "--summary", `note ${notes}`, "--session", "s"]).code).toBe(0)
  } }, "a", JSON.stringify(PLAN))
  expect(result).toMatchObject({ ok: true })
  expect([notes, f.run("a").progress?.note, f.run("a").became?.length, f.contract("a").criteria.map((c) => c.id)]).toEqual([3, "note 3", 1, ["C1", "C4"]])
  expect(finishMove(store, f.work)).toBeUndefined()
}, 60_000)

describe("split and combine keep the order of steps (T446)", () => {
  const idle = (f: ReturnType<typeof project>, ...slugs: string[]) => { for (const slug of slugs) f.edit(slug, (run) => { run.updatedAt -= 3_600_000; if (run.bound) run.bound.at -= 3_600_000 }) }
  const prove = (f: ReturnType<typeof project>, slug: string, ...ids: string[]) => f.edit(slug, (run) => { for (const id of ids) run.criteria[id] = { status: "pass", by: "host", at: 5, rejections: 0 } })
  const stop = (f: ReturnType<typeof project>, session: string) => { const r = f.bin(["tick"], session, JSON.stringify({ hook_event_name: "Stop", session_id: session })); return { reason: String(r.json?.reason ?? ""), err: r.err } }
  const order = (f: ReturnType<typeof project>, slug: string) => f.contract(slug).plan.map((s) => [s.id, s.depends_on, (s.waits_for ?? []).map((ref) => `${ref.goal}#${ref.step}`)])
  const combine = (f: ReturnType<typeof project>, slugs: string[], into: string) => f.bin(["combine", ...slugs, "--into", into, "--plan", "-", "--reason", "one piece of work"], "s", JSON.stringify({ title: into, outcome: `${into} is done` }))
  const three = { goals: [{ slug: "x", title: "first and last", outcome: "x", criteria: ["C1", "C4"] }, { slug: "y", title: "second", outcome: "y", criteria: ["C2"] }, { slug: "z", title: "third", outcome: "z", criteria: ["C3"] }] }

  test("first and last step in one goal, the middle in two others: nothing starts early, and a combine brings the order back", () => {
    const f = project({ a: goal("a") })
    expect(f.split(three).json.ok).toBe(true)
    expect([order(f, "x"), order(f, "y"), order(f, "z")]).toEqual([[["S1", [], []], ["S4", [], ["z#S3"]]], [["S2", [], ["x#S1"]]], [["S3", [], ["y#S2"]]]])
    expect(f.contract("y").plan[0]!.waits_for).toEqual([{ goal: "x", run: f.run("x").runId, step: "S1" }])
    expect([f.run("x").steps, f.run("y").steps, f.run("z").steps]).toEqual([{ S1: "active", S4: "pending" }, { S2: "pending" }, { S3: "pending" }])
    expect(f.bin(["takeover", "x"], "n").json.next).toContain('Go on with C1. Not yet: S4 waits for S3 of goal "z" (paused)')
    expect(stop(f, "n").reason).toMatch(/first open criterion C1: a C1 holds[\s\S]*Not yet: S4 waits for S3 of goal "z"/)

    // the first step is proven: the last one still waits for the middle, so the goal rests instead of doing it
    prove(f, "x", "C1")
    expect(stop(f, "n")).toMatchObject({ reason: "", err: expect.stringContaining("it rests until") })
    expect(f.run("x")).toMatchObject({ status: "waiting", steps: { S4: "pending" }, counters: { noProgress: 0 } })
    expect(f.bin(["takeover", "x"], "n").json).toMatchObject({ status: "waiting", changed: false })
    // y may start now, z not yet
    expect(f.bin(["takeover", "y"], "m").json.next).toContain("first criterion below")
    expect(f.run("y").steps.S2).toBe("active")
    prove(f, "y", "C2")
    prove(f, "z", "C3")
    expect(f.bin(["takeover", "x"], "n").json).toMatchObject({ status: "running", next: expect.stringContaining("first criterion below") })
    expect(f.run("x").steps.S4).toBe("active")
    expect(stop(f, "n").reason).toContain("first open criterion C4: a C4 holds")
  }, 60_000)

  test("the same three goals combined before the middle is done: the next Stop names the second step, not the last", () => {
    const f = project({ a: goal("a") })
    f.split(three)
    prove(f, "x", "C1")
    expect(combine(f, ["x", "y", "z"], "xyz").json).toMatchObject({ ok: true })
    const plan = f.contract("xyz").plan, title = new Map(plan.map((s) => [s.id, s.title]))
    expect(plan.map((s) => [s.title, s.depends_on.map((d) => title.get(d)), s.waits_for])).toEqual([["do C1", [], undefined], ["do C4", ["do C3"], undefined], ["do C2", ["do C1"], undefined], ["do C3", ["do C2"], undefined]])
    expect(Object.entries(f.run("xyz").steps).filter(([, s]) => s === "active").map(([id]) => title.get(id))).toEqual(["do C2"])
    f.bin(["takeover", "xyz"], "n")
    expect(stop(f, "n").reason).toContain("a C2 holds")
  }, 60_000)

  test("one split off a chain of three: the new goal does not start its step while the one before is pending, on any surface", () => {
    const f = project({ a: goal("a", { criteria: ["C1", "C2", "C3"] }) })
    f.edit("a", (run) => { run.steps.S1 = "done"; run.steps.S2 = "active" })
    expect(f.split({ goals: [{ slug: "b", title: "b", outcome: "b", criteria: ["C3"] }] }).json.ok).toBe(true)
    expect([order(f, "b"), f.run("b").steps, f.run("a").steps]).toEqual([[["S3", [], ["a#S2"]]], { S3: "pending" }, { S1: "done", S2: "active" }])
    expect(f.bin(["takeover", "b"], "n").json).toMatchObject({ next: expect.stringContaining('Nothing of this goal can start yet: S3 waits for S2 of goal "a" (running)'), brief: expect.stringContaining('Order across goals: S3 comes after S2 of goal "a"') })
    const store = new Store(f.work)
    const step = () => recordProgress({ contractOf: () => f.contract("b"), held: (run, contract) => heldSteps(store, contract, run), persist: () => ({ written: true, revision: 1 }) }, f.run("b"), { note: "n", step: "S3" })
    expect(step).toThrow('step S3 waits for S2 of goal "a" (running)')
    expect(f.bin(["progress", "--summary", "n", "--step", "S3"], "n")).toMatchObject({ code: 1, err: expect.stringContaining('step S3 waits for S2 of goal "a" (running)') })
    f.edit("a", (run) => { run.steps.S2 = "done" })
    expect(step()).toMatchObject({ ok: true })
    expect(f.bin(["progress", "--summary", "n", "--step", "S3"], "n").code).toBe(0)
  }, 60_000)

  test("a goal is not claimed or completed while a step waits, whatever its checks say (T452)", async () => {
    const f = project({ a: goal("a", { criteria: ["C1", "C2", "C3"], more: "verification: {mode: host}\n" }) })
    for (const file of ["a-C3.txt", ".gitignore"]) writeFileSync(join(f.work, file), "x")
    expect(f.split({ goals: [{ slug: "b", title: "b", outcome: "b", criteria: ["C3"] }] }).json.ok).toBe(true)
    f.bin(["takeover", "b"], "n")
    const why = 'the goal cannot be claimed yet: S3 waits for S2 of goal "a" (running)'
    const claim = () => f.bin(["claim", "--summary", "done", "--evidence", "C3=x"], "n")
    expect(claim()).toMatchObject({ code: 1, err: expect.stringContaining(why) })
    const ctx = { root: f.work, store: new Store(f.work), version: "t", env: { CLEO_HOOK_PROVIDER: "claude-code", CLAUDE_CODE_SESSION_ID: "n" } }
    await expect(callMcpTool("goal_claim", { slug: "b", summary: "done", evidence: { C3: "x" } }, ctx)).rejects.toThrow(why)
    expect(f.run("b").claim).toBeUndefined()
    // a claim an older version recorded is dropped by the next Stop, and the goal rests
    f.edit("b", (run) => { run.claim = { at: 1, turn: 0, summary: "done", evidence: { C3: "x" } } })
    expect(stop(f, "n").reason).toBe("")
    expect(f.run("b")).toMatchObject({ status: "waiting", criteria: { C3: { status: "unknown" } } })
    expect(f.run("b").claim).toBeUndefined()
    expect(f.ledger("b").filter((e) => e.type === "claim-refused")).toHaveLength(1)
    // the step before is done: the same claim is verified
    f.edit("a", (run) => { run.steps.S1 = run.steps.S2 = "done" })
    expect(f.bin(["takeover", "b"], "n").json.status).toBe("running")
    expect(claim().code).toBe(0)
    stop(f, "n")
    expect(f.run("b")).toMatchObject({ status: "complete", criteria: { C3: { status: "pass", by: "host" } } })
  }, 60_000)

  test("a refused claim names how to report a finished step, and a prerequisite that will never come names the way out (T452)", () => {
    const f = project({ a: goal("a", { more: "autonomy: {amend: [plan]}\n" }) })
    f.split(three)
    f.bin(["takeover", "x"], "n")
    f.bin(["takeover", "y"], "m")
    // x holds the first and the last step: its first step is reported by itself, and y may go on
    expect(f.bin(["claim", "--summary", "s", "--evidence", "C1=x"], "n").err).toContain('Report a finished step of this goal (S1) by itself: cleo-goal progress --summary "<changes>" --step S1 --done')
    expect(stop(f, "m").reason).toBe("")
    expect(f.bin(["progress", "--summary", "s", "--step", "S1", "--done"], "n").code).toBe(0)
    expect(f.bin(["takeover", "y"], "m").json).toMatchObject({ status: "running", next: expect.stringContaining("first criterion below") })
    expect(f.bin(["claim", "--summary", "s", "--evidence", "C1=x"], "n").err).not.toContain("Report a finished step")

    // z waits for y, which starts anew and finishes the step there
    f.edit("y", (run) => { run.runId = "anew"; run.steps.S2 = "done" })
    const stuck = f.bin(["takeover", "z"], "k").json.next
    expect(stuck).toContain('S3 waits for S2 of goal "y", which has no such run here (it will not get done like this')
    expect(stuck).toContain("cleo-goal amend --file; this needs the owner's decision unless autonomy.amend allows plan")
    // the way out works as it is written
    writeFileSync(join(f.root, "z.yaml"), f.file("z").replace(/\n +run: \S+/, ""))
    expect(f.bin(["amend", "z", "--file", join(f.root, "z.yaml"), "--reason", "y was restarted"], "k")).toMatchObject({ code: 0, json: { ok: true } })
    expect(f.contract("z").plan[0]!.waits_for).toEqual([{ goal: "y", step: "S2" }])
    expect(f.bin(["takeover", "z"], "k").json.next).toContain("first criterion below")
    // a goal that was given up says so too
    f.edit("y", (run) => { run.steps.S2 = "pending"; run.status = "aborted" })
    expect(f.bin(["takeover", "z"], "k").json.next).toContain('S2 of goal "y" (aborted; it will not get done like this')
  }, 60_000)

  test("what was done stays done when its prerequisite moves away, and a prerequisite is followed through later moves and the archive", () => {
    const f = project({ a: goal("a") })
    f.edit("a", (run) => { run.steps = { S1: "done", S2: "done", S3: "active", S4: "pending" } })
    f.split({ goals: [{ slug: "b", title: "b", outcome: "b", criteria: ["C1"] }] })
    expect([f.run("a").steps, order(f, "a")[0]]).toEqual([{ S2: "done", S3: "active", S4: "pending" }, ["S2", [], ["b#S1"]]])
    // C4 waits for S3 of a; then S3 leaves a, is combined with b, and the result is archived
    f.split({ goals: [{ slug: "d", title: "d", outcome: "d", criteria: ["C4"] }] })
    expect(f.split({ goals: [{ slug: "e", title: "e", outcome: "e", criteria: ["C3"] }] }).json.ok).toBe(true)
    expect(combine(f, ["b", "e"], "be").json.ok).toBe(true)
    const held = () => [...heldSteps(new Store(f.work), f.contract("d"), f.run("d")).values()]
    expect(held()).toEqual(['S2 of goal "be" (paused)'])
    prove(f, "be", "C2")
    f.edit("be", (run) => { run.status = "complete" })
    expect(f.bin(["archive", "be"], "s").code).toBe(0)
    expect(held()).toEqual([])
    rmSync(new Store(f.work).archivedPath("be"), { recursive: true })
    expect(held()).toEqual([expect.stringContaining('S2 of goal "be", which has no such run here (it will not get done like this')])
  }, 60_000)

  test("an order that cannot be kept is refused by name, and nothing changes", () => {
    const waits = (text: string, ref: string) => text.replace('{id: S1, title: "do C1", proves: [C1]}', `{id: S1, title: "do C1", proves: [C1], waits_for: [${ref}]}`)
    const f = project({ a: waits(goal("a"), "{goal: b, step: S1}"), b: waits(goal("b"), "{goal: a, step: S1}") })
    idle(f, "b")
    const before = f.all()
    expect(combine(f, ["a", "b"], "ab").json).toMatchObject({ code: "E_MOVE_ORDER", reason: expect.stringMatching(/S1 of "a".*S1 of "b".*wait for each other/) })
    const g = project({ a: goal("a"), b: waits(goal("b"), "{goal: a, step: S9}") })
    idle(g, "b")
    expect(combine(g, ["a", "b"], "ab").json).toMatchObject({ code: "E_MOVE_ORDER", reason: expect.stringContaining('S1 of "b" comes after S9 of goal "a", which no longer has that step') })
    expect(f.all()).toEqual(before)
    expect(existsSync(g.dir("ab"))).toBe(false)
  }, 60_000)

  test("a circle that leads through a goal outside the combine is refused by name, and an open circle is not (T453)", () => {
    const waits = (id: string, ref: string) => goal(id).replace('{id: S1, title: "do C1", proves: [C1]}', `{id: S1, title: "do C1", proves: [C1], waits_for: [${ref}]}`)
    // a waits for the second step of z, z for the first of b, and b for the first of a
    const f = project({ a: waits("a", "{goal: z, step: S2}"), b: waits("b", "{goal: a, step: S1}"), z: waits("z", "{goal: b, step: S1}") })
    idle(f, "b", "z")
    const before = f.all()
    expect(combine(f, ["a", "b"], "ab").json).toMatchObject({ ok: false, code: "E_MOVE_ORDER", reason: expect.stringMatching(/S1 of "a".*S1 of "b".*wait for each other, through S2 of goal "z"\. Settle that/) })
    expect(f.all()).toEqual(before)
    // a step in the circle that is done waits for nothing, wherever it stands
    f.edit("b", (run) => { run.steps.S1 = "done" })
    f.edit("z", (run) => { run.steps.S1 = "done" })
    expect(heldSteps(new Store(f.work), f.contract("b"), f.run("b")).has("S1")).toBe(false)
    expect(combine(f, ["a", "b"], "ab").json).toMatchObject({ ok: true })
    // the same when the last step outside is done
    const g = project({ a: waits("a", "{goal: z, step: S2}"), b: waits("b", "{goal: a, step: S1}"), z: waits("z", "{goal: b, step: S1}") })
    idle(g, "b", "z")
    g.edit("z", (run) => { run.steps.S1 = run.steps.S2 = "done" })
    expect(combine(g, ["a", "b"], "ab").json).toMatchObject({ ok: true })
  }, 60_000)

  test("goals split with 0.16.1, whose links are lost, can be split and combined again (T453)", () => {
    const f = project({ a: goal("a") })
    expect(f.split(PLAN).json.ok).toBe(true)
    // What 0.16.1 left behind: no waits_for in goal.yaml, and a `became` that does not say which steps moved.
    const store = new Store(f.work)
    for (const slug of ["a", "b"]) {
      const text = f.file(slug).replace(/\n    waits_for:\n(?: {6,}.*\n)+/g, "\n")
      expect(text).not.toContain("waits_for")
      writeFileSync(join(f.dir(slug), "goal.yaml"), text)
      const { lock } = parseContract(text, { slug, decisions: [] })
      store.writeContractSnapshot(slug, f.run(slug).runId, lock, text)
      f.edit(slug, (run) => { run.lock = lock; for (const row of run.became ?? []) delete row.steps })
    }
    expect([order(f, "a"), order(f, "b")]).toEqual([[["S1", [], []], ["S4", [], []]], [["S2", [], []], ["S3", ["S2"], []]]])
    const again = f.bin(["split", "b", "--plan", "-", "--reason", "smaller"], "s", JSON.stringify({ goals: [{ slug: "c", title: "c", outcome: "c", criteria: ["C3"] }] }))
    expect(again.json, again.err).toMatchObject({ ok: true })
    expect(order(f, "c")).toEqual([["S3", [], ["b#S2"]]])
    expect(combine(f, ["a", "b", "c"], "abc").json).toMatchObject({ ok: true })
    const plan = f.contract("abc").plan, title = new Map(plan.map((s) => [s.id, s.title]))
    expect(plan.map((s) => [s.title, s.depends_on.map((d) => title.get(d)), s.waits_for])).toEqual([["do C1", [], undefined], ["do C4", [], undefined], ["do C2", [], undefined], ["do C3", ["do C2"], undefined]])
  }, 60_000)

  test("a start activates no step that waits, and a resting goal goes on once an amendment lifts the wait (T453)", () => {
    const first = goal("a", { criteria: ["C1", "C2"], more: "autonomy: {amend: [plan]}\n" })
    const waiting = first.replace('proves: [C1]}', 'proves: [C1], waits_for: [{goal: b, step: S1}]}')
    const f = project({ a: waiting })
    expect(f.run("a").steps).toEqual({ S1: "pending", S2: "pending" })
    const free = project({ a: waiting.replace(", depends_on: [S1]", "") })
    expect(free.run("a").steps).toEqual({ S1: "pending", S2: "active" })
    expect(stop(free, "s").reason).toContain("first open criterion C2")
    // nothing may start: the goal rests, then the wait is taken out of its contract
    expect(stop(f, "s").reason).toBe("")
    expect(f.run("a")).toMatchObject({ status: "waiting", activeSince: null })
    writeFileSync(join(f.root, "a.yaml"), first)
    expect(f.bin(["amend", "a", "--file", join(f.root, "a.yaml"), "--reason", "b was dropped"], "s")).toMatchObject({ code: 0, json: { ok: true } })
    expect(f.bin(["takeover", "a"], "s").json).toMatchObject({ status: "running" })
    expect(f.run("a").steps.S1).toBe("active")
    expect(stop(f, "s").reason).toContain("first open criterion C1")
  }, 60_000)

  test("equal rules and equal words stand once after a combine, and a repeated combine names every source", () => {
    const f = project({ a: goal("a"), b: goal("b") })
    f.split({ goals: [{ slug: "c", title: "c", outcome: "c", criteria: ["C2"] }, { slug: "d", title: "d", outcome: "d", criteria: ["C3"] }] })
    idle(f, "b")
    const words = f.contract("a").intent.verbatim, other = f.contract("b").intent.verbatim
    expect(combine(f, ["a", "b"], "ab").json.ok).toBe(true)
    expect(combine(f, ["ab", "c", "d"], "abcd").json.ok).toBe(true)
    const all = f.contract("abcd")
    expect(all.intent.verbatim).toBe(`From goals "a", "ab", "c", "d":\n${words}\n\nFrom goals "b", "ab":\n${other}`)
    expect(all.invariants.map((c) => [c.id, c.statement])).toEqual([["I1", "the seed stays"]])
    expect(Object.keys(f.run("abcd").criteria).filter((id) => id.startsWith("I"))).toEqual(["I1"])
    expect(combine(f, ["ab", "c", "d"], "abcd").json).toMatchObject({ ok: true, already: true, sources: [{ slug: "ab", status: "superseded" }, { slug: "c", status: "superseded" }, { slug: "d", status: "superseded" }] })
  }, 60_000)
})

describe("what a split, combine or wait takes along or names (T445)", () => {
  const combine = (f: ReturnType<typeof project>) => f.bin(["combine", "a", "b", "--into", "ab", "--plan", "-", "--reason", "one piece of work"], "s", JSON.stringify({ title: "both", outcome: "both are done" }))
  const idle = (f: ReturnType<typeof project>, slug: string) => f.edit(slug, (run) => { run.updatedAt -= 3_600_000; if (run.bound) run.bound.at -= 3_600_000 })

  test("a split carries the reported blocker, counted from the new goal's first turn, and says so", () => {
    const f = project({ a: goal("a") })
    f.edit("a", (run) => { worked(run); run.blocker = { key: "no-access", count: 3, reason: "the staging database refuses the login", needs: "a login", lastTurn: 9, unblocks: 2 } })
    const done = f.split(PLAN)
    expect(done.json, done.err).toMatchObject({ ok: true, notes: [expect.stringContaining('b carries the blocker "no-access" that a reported')] })
    expect(f.run("b").blocker).toEqual({ key: "no-access", count: 3, reason: "the staging database refuses the login", needs: "a login", lastTurn: 0 })
    expect(done.err).toContain("Note: b carries the blocker")
  }, 60_000)

  test("a combine keeps what every goal agrees on, names the verifier model, effort and agent it leaves out, and keeps every plan", () => {
    const f = project({ a: goal("a", { more: "verification: {model: prov/one, effort: high}\nexecution: {agent: builder}\nmeta: {plan: {from: a}, team: red}\n" }), b: goal("b", { more: "verification: {model: prov/two, effort: high}\nmeta: {plan: {from: b}, team: blue}\n" }) })
    idle(f, "b")
    const done = combine(f)
    expect(done.json, done.err).toMatchObject({ ok: true })
    const notes: string[] = done.json.notes
    expect(notes).toEqual([
      "the verifier model is left out: a names prov/one, b names prov/two; set it in ab with cleo-goal amend if it matters",
      "execution.agent is left out: a names builder, b none; set it in ab with cleo-goal amend if it matters",
      "meta team differ between the goals; ab keeps the value of the last one that has it",
    ])
    const ab = f.contract("ab")
    expect([ab.verification.model, ab.verification.effort, ab.execution.agent, ab.meta.plan, ab.meta.team]).toEqual([undefined, "high", undefined, [{ from: "a" }, { from: "b" }], "blue"])
  }, 60_000)

  test("a second combine keeps the plans one flat list, and a split and combine again adds none twice", () => {
    WORK.c = "copper kettles are polished"
    const f = project({ a: goal("a", { more: "meta: {plan: {from: a}}\n" }), b: goal("b", { more: "meta: {plan: {from: b}}\n" }), c: goal("c", { more: "meta: {plan: {from: c}}\n" }) })
    idle(f, "b")
    idle(f, "c")
    expect(combine(f).json).toMatchObject({ ok: true })
    expect(f.contract("ab").meta.plan).toEqual([{ from: "a" }, { from: "b" }])
    const more = f.bin(["combine", "ab", "c", "--into", "abc", "--plan", "-", "--reason", "all of it"], "s", JSON.stringify({ title: "all", outcome: "all are done" }))
    expect(more.json, more.err).toMatchObject({ ok: true })
    expect(f.contract("abc").meta.plan).toEqual([{ from: "a" }, { from: "b" }, { from: "c" }])
    const split = f.bin(["split", "abc", "--plan", "-", "--reason", "too much"], "s", JSON.stringify({ goals: [{ slug: "x", title: "x", outcome: "x", criteria: ["C1"] }] }))
    expect(split.json, split.err).toMatchObject({ ok: true })
    idle(f, "x")
    const again = f.bin(["combine", "abc", "x", "--into", "y", "--plan", "-", "--reason", "one again"], "s", JSON.stringify({ title: "y", outcome: "y is done" }))
    expect(again.json, again.err).toMatchObject({ ok: true })
    expect(f.contract("y").meta.plan).toEqual([{ from: "a" }, { from: "b" }, { from: "c" }])
  }, 120_000)

  test("cleo-goal wait finishes a split that was stopped half way before it waits", () => {
    const plan = { goals: [{ slug: "b", title: "b", outcome: "b", criteria: ["C2"] }] }
    for (let at = 1; at < 40; at++) {
      const f = project({ a: goal("a") })
      f.edit("a", worked)
      const killed = spawnSync("node", ["--require", killAt(f.root, at), CLI, "split", "a", "--plan", "-", "--reason", "too much for one session"], { cwd: f.work, env: { ...f.env, CLEO_HOOK_PROVIDER: "claude-code", CLAUDE_CODE_SESSION_ID: "s" }, input: JSON.stringify(plan), encoding: "utf8" })
      if (killed.signal !== "SIGKILL") throw new Error("no kill left a journal")
      if (!existsSync(join(f.work, ".cleo", "goals", ".goal-move.json"))) continue
      const waited = f.bin(["wait", "a", "--descriptor", "{}"], "s")
      expect(waited.err).toContain("finished a split that was stopped half way")
      expect(existsSync(join(f.work, ".cleo", "goals", ".goal-move.json"))).toBe(false)
      expect([f.contract("b").criteria.map((c) => c.id), f.run("a").became?.length]).toEqual([["C2"], 1])
      return
    }
    throw new Error("no kill left a journal")
  }, 240_000)
})

describe("a combine keeps the owner's stall rule, and makes none (T444)", () => {
  const combine = (f: ReturnType<typeof project>) => f.bin(["combine", "a", "b", "--into", "ab", "--plan", "-", "--reason", "one piece of work"], "s", JSON.stringify({ title: "both", outcome: "both are done" }))
  const idle = (f: ReturnType<typeof project>, slug: string) => f.edit(slug, (run) => { run.updatedAt -= 3_600_000; if (run.bound) run.bound.at -= 3_600_000 })
  const written = (f: ReturnType<typeof project>) => (parse(f.file("ab")) as { autonomy?: Record<string, unknown> }).autonomy

  test("two goals without the rule give a goal without it; one with it keeps it", () => {
    const none = project({ a: goal("a", { more: "autonomy: {questions: allow}\n" }), b: goal("b") })
    idle(none, "b")
    expect(combine(none).json).toMatchObject({ ok: true })
    expect(written(none)).toMatchObject({ questions: "allow" })
    expect(written(none)?.on_stall).toBeUndefined()
    expect(ownerStallRule(written(none))).toBe(false)
    const rule = project({ a: goal("a", { more: "autonomy: {on_stall: pause}\n" }), b: goal("b", { more: "autonomy: {questions: allow}\n" }) })
    idle(rule, "b")
    expect(combine(rule).json).toMatchObject({ ok: true })
    expect(written(rule)).toMatchObject({ on_stall: "pause" })
    expect(ownerStallRule(written(rule))).toBe(true)
  }, 60_000)

  test("the turns a goal rested are not charged by a split, and a combine keeps them as rest turns (T447)", () => {
    const f = project({ a: goal("a") })
    f.edit("a", (run) => { worked(run); run.restTurns = 6 })
    expect(f.split(PLAN).json).toMatchObject({ ok: true })
    // 40 turns, 10 counted of which 6 rested: 36 are left for 4 criteria, and b takes 2 of them
    expect([f.contract("b").budget.turns, f.contract("a").budget.turns]).toEqual([18, 22])
    const g = project({ a: goal("a"), b: goal("b") })
    g.edit("a", (run) => { run.turn = 10; run.restTurns = 6 })
    g.edit("b", (run) => { run.turn = 4; run.restTurns = 1 })
    idle(g, "b")
    expect(combine(g).json).toMatchObject({ ok: true })
    expect([g.run("ab").turn, g.run("ab").restTurns]).toEqual([14, 7])
  }, 60_000)

  test("a level one source has and the other lacks is not written, so the combine widens nothing (T447)", () => {
    const f = project({ a: goal("a", { more: "autonomy: {level: standard}\n" }), b: goal("b") })
    idle(f, "b")
    expect(combine(f).json).toMatchObject({ ok: true })
    expect(written(f)?.level).toBeUndefined()
    expect(f.contract("ab").autonomy.on_stall).toBe("pause")
    // both with a level: the stricter one stands
    const g = project({ a: goal("a", { more: "autonomy: {level: full}\n" }), b: goal("b", { more: "autonomy: {level: standard}\n" }) })
    idle(g, "b")
    expect(combine(g).json).toMatchObject({ ok: true })
    expect(written(g)?.level).toBe("standard")
  }, 60_000)
})
