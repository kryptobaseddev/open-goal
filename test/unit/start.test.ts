import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { adapterFor, type HarnessAdapter, type HarnessCapabilities } from "../../src/engine/harness"
import { SLUG_SHAPE, admitStart, commitStart, type StartPorts } from "../../src/engine/start"
import { initialRun, type RunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

// T213 — one start, in the engine, that both callers use: the in-process engine
// and the runtime's bin. Until this the bin had a thin start of its own and each
// side checked only its own view of the store: a start after a finished run
// reported success after a refused write, and the in-process engine overwrote a
// live run the bin had started. Every check the host applied to a start is
// applied here, in its order, for both.

const PKG = join(import.meta.dir, "../..")
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const goal = (criteria: string, extra = "", mode = "host", words: { intent: string; outcome: string } = { intent: "v", outcome: "o" }): string => `schema: goal/v1
id: g
title: probe
intent:
  verbatim: ${words.intent}
outcome: ${words.outcome}
non_goals: [x]
${extra}verification:
  mode: ${mode}
criteria:
${criteria}
`
const RED = "  - id: C1\n    statement: a check that is red to begin with\n    check: {kind: command, run: \"exit 1\"}\n"
const UNRUNNABLE = "  - id: C1\n    statement: a check whose command does not exist\n    check: {kind: command, run: \"nosuchcmd__ --flag\"}\n"
const HUMAN = "  - id: C2\n    statement: only the owner can prove this\n    check: {kind: human, ask: \"Did the owner review it?\"}\n"
const FILE = "  - id: C3\n    statement: a file exists\n    check: {kind: file, path: \"proof.txt\"}\n"

const env = { ...(process.env as Record<string, string>), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t.invalid" }

/** A real project with a git history, a real store, and a `runs` map as the in-process engine holds one. */
function project(slug = "g", text = goal(FILE)) {
  const root = mkdtempSync(join(tmpdir(), "og-start-"))
  dirs.push(root)
  writeFileSync(join(root, "README.md"), "# start\n")
  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe", env })
  git("init", "-q", "-b", "main")
  git("add", ".")
  git("commit", "-q", "-m", "seed")
  mkdirSync(join(root, ".opencode", "goals", slug), { recursive: true })
  writeFileSync(join(root, ".opencode", "goals", slug, "goal.yaml"), text)
  const store = new Store(root)
  /** Ports with a `runs` map the test can fill, as the in-process engine fills its own. */
  const ports = (runs = new Map<string, RunState>()): StartPorts => ({ root, runs, store, cache: new Map() })
  const writeGoal = (name: string, body: string) => {
    mkdirSync(join(root, ".opencode", "goals", name), { recursive: true })
    writeFileSync(join(root, ".opencode", "goals", name, "goal.yaml"), body)
  }
  /** Every event the goal's ledger holds. */
  const journal = (name: string) => (existsSync(join(root, ".opencode", "goals", name, "ledger.jsonl")) ? readFileSync(join(root, ".opencode", "goals", name, "ledger.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [])
  /** The events that announce the run. The kickoff triage's own line precedes every start, here as it always has in the in-process engine; the tests of the triage read `journal`. */
  const ledger = (name: string) => journal(name).filter((e) => e.type !== "kickoff-triage")
  /** A run on disk for `name`, as the other caller leaves one. */
  const runOnDisk = (name: string, over: Partial<RunState> = {}) => {
    const contract = store.readContract(name)
    const state = { ...initialRun(contract!.contract!, { sessionID: "ses_other", runId: "run_other", lock: contract!.lock, commit: "deadbeef", now: 1 }), ...over }
    // replace: the explicit new-run path, so a second run for the same goal is not refused as stale
    expect(store.writeRun(state, { replace: true }).written).toBe(true)
    return state
  }
  return { root, store, git, ports, writeGoal, ledger, journal, runOnDisk, head: git("rev-parse", "HEAD").stdout.toString().trim() }
}

const ask = (ports: StartPorts, over: Partial<Parameters<typeof admitStart>[1]> = {}) =>
  admitStart(ports, { slug: "g", sessionID: "ses_worker", source: "command", adapter: adapterFor("claude"), ...over })
/** The reason of a refused start; fails the test if the start was admitted. */
const refusal = (result: Awaited<ReturnType<typeof admitStart>>): string => {
  expect(result.ok).toBe(false)
  return result.ok ? "" : result.reason
}

describe("an admitted start, committed (T213)", () => {
  test("is bound to the session, produced by the harness, based on the project's commit, and announced only after its row is on disk", async () => {
    const p = project("g", goal(FILE))
    const ports = p.ports()
    const admitted = await ask(ports, { actor: { sessionID: "ses_owner", agent: "cleo-goal" } })
    expect(admitted.ok).toBe(true)
    if (!admitted.ok) return
    expect(admitted.state).toMatchObject({ sessionID: "ses_worker", status: "running", turn: 0, harness: { name: "claude" }, lock: admitted.lock })
    expect(admitted.state.base.commit).toBe(p.head)
    expect(typeof admitted.state.fingerprint).toBe("string")
    // nothing is written by admission alone
    expect(existsSync(join(p.root, ".opencode", "goals", "g", "run.json"))).toBe(false)
    expect(p.ledger("g")).toEqual([])

    const committed = commitStart(ports, admitted, { sessionID: "ses_worker", source: "command", actor: { sessionID: "ses_owner", agent: "cleo-goal" } })
    expect(committed.ok).toBe(true)
    // the contract exactly as locked, beside the row
    expect(readFileSync(join(p.root, ".opencode", "goals", "g", "evidence", admitted.state.runId, "contract.yaml"), "utf8")).toBe(admitted.text)
    expect(p.ledger("g")).toHaveLength(1)
    expect(p.ledger("g")[0]).toMatchObject({ type: "start", runId: admitted.state.runId, sessionID: "ses_worker", source: "command", lock: admitted.lock, commit: p.head, harness: { name: "claude", version: null, capabilities: null }, actorSessionID: "ses_owner", agent: "cleo-goal", authority: "guardrail" })
    expect(p.store.readRun("g")).toMatchObject({ runId: admitted.state.runId, sessionID: "ses_worker" })
  })

  test("rehearses every command check once, and journals the baseline before the start", async () => {
    const p = project("g", goal(RED))
    const admitted = await ask(p.ports())
    expect(admitted.ok && admitted.rehearsal).toEqual([{ id: "C1", pass: false, unrunnable: false, ms: expect.any(Number), detail: expect.stringContaining("exit 1") }])
    const committed = commitStart(p.ports(), admitted as Extract<typeof admitted, { ok: true }>, { sessionID: "ses_worker", source: "command" })
    expect(committed.ok).toBe(true)
    const types = p.ledger("g").map((e) => e.type)
    expect(types.indexOf("rehearsal")).toBeLessThan(types.indexOf("start"))
  })

  test("restarts a goal whose last run is finished: the row is replaced, and each run has one start", async () => {
    const p = project("g", goal(FILE))
    const first = await ask(p.ports())
    expect(first.ok && commitStart(p.ports(), first, { sessionID: "ses_worker", source: "command" }).ok).toBe(true)
    // the first run finishes
    const done = p.store.readRun("g")!
    p.store.writeRun({ ...done, status: "complete" })
    const second = await ask(p.ports(), { sessionID: "ses_worker" })
    expect(second.ok).toBe(true)
    if (!second.ok || !first.ok) return
    expect(second.state.runId).not.toBe(first.state.runId)
    const committed = commitStart(p.ports(), second, { sessionID: "ses_worker", source: "command" })
    expect(committed.ok).toBe(true)
    expect(p.store.readRun("g")).toMatchObject({ runId: second.state.runId, status: "running" })
    expect(p.ledger("g").filter((e) => e.type === "start")).toHaveLength(2)
  })
})

describe("what admission refuses, before anything is written (T213)", () => {
  test("a slug that is a path, before the store is touched", async () => {
    const p = project()
    expect(SLUG_SHAPE.test("../../outside")).toBe(false)
    expect(SLUG_SHAPE.test("a-goal-2")).toBe(true)
    const refused = await ask(p.ports(), { slug: "../../outside" })
    expect(refused.ok).toBe(false)
    if (refused.ok) return
    expect(refused.reason).toContain('is not a goal id')
    expect(existsSync(join(p.root, "outside"))).toBe(false)
  })

  test("a session that already owns a live run, in what the caller holds", async () => {
    const p = project("g", goal(FILE))
    p.writeGoal("h", goal(FILE).replace("id: g", "id: h"))
    const runs = new Map<string, RunState>()
    const ports = p.ports(runs)
    const live = { ...initialRun(p.store.readContract("h")!.contract!, { sessionID: "ses_worker", runId: "r_h", lock: "l", now: 1 }) }
    runs.set("ses_worker", live)
    const refused = await ask(ports)
    expect(refused.ok).toBe(false)
    if (refused.ok) return
    expect(refused.reason).toBe(`Launch refused: this session owns "h" (running); that run is unchanged. Manage it or request a fresh-session launch for "g" rather than aborting a working goal.`)
    expect(existsSync(join(p.root, ".opencode", "goals", "g", "run.json"))).toBe(false)
  })

  test("a session that already owns a live run the other caller started, found on disk", async () => {
    const p = project("g", goal(FILE))
    p.writeGoal("h", goal(FILE).replace("id: g", "id: h"))
    p.runOnDisk("h", { sessionID: "ses_worker" })
    const refused = await ask(p.ports())
    expect(refused.ok).toBe(false)
    if (refused.ok) return
    expect(refused.reason).toBe(`Launch refused: this session already owns "h" (running), a run started outside this engine; no new run was started and that run is unchanged.`)
  })

  test("a goal that is already live in another session, on disk", async () => {
    const p = project("g", goal(FILE))
    p.runOnDisk("g", { sessionID: "ses_claude" })
    const refused = await ask(p.ports(), { sessionID: "ses_opencode" })
    expect(refused.ok).toBe(false)
    if (refused.ok) return
    expect(refused.reason).toBe('Refused: goal "g" is already running in another session (ses_claude).')
    // that run is exactly as it was
    expect(p.store.readRun("g")).toMatchObject({ runId: "run_other", sessionID: "ses_claude", status: "running" })
  })

  test("a contract changed since its launch review", async () => {
    const p = project()
    const lock = p.store.readContract("g")!.lock
    expect((await ask(p.ports(), { expectedLock: `${lock.slice(0, -4)}ffff` })).ok).toBe(false)
    expect((await ask(p.ports(), { expectedLock: lock })).ok).toBe(true)
    expect(p.journal("g").map((e) => e.type)).toContain("kickoff-triage")
  })

  test("a duplicate of work already in the project is refused by the kickoff triage, in the start itself: the runtime's bin is gated like the in-process engine", async () => {
    const words = { intent: "make the login stop timing out on slow networks", outcome: "the login request completes in under two seconds" }
    const p = project("g", goal(FILE, "", "host", words))
    // the same work already in flight beside it
    p.writeGoal("twin", goal(FILE, "", "host", words).replace("id: g", "id: twin"))
    p.runOnDisk("twin", { status: "running", sessionID: "ses_twin" })
    const triaged = await ask(p.ports())
    expect(triaged.ok).toBe(false)
    if (triaged.ok) return
    expect(triaged.reason).toContain("Launch refused (kickoff triage:")
    expect(p.journal("g")).toHaveLength(1)
    expect(p.journal("g")[0]).toMatchObject({ type: "kickoff-triage", surface: "start:command", sessionID: "ses_worker" })
    expect(p.journal("g")[0]!.decision).not.toBe("new")
    expect(p.ledger("g")).toEqual([]) // refused: nothing announced
    // work of its own is not a duplicate: the twin is finished, and says something else
    p.writeGoal("twin", goal(FILE, "", "host", { intent: "unrelated work", outcome: "an unrelated result" }).replace("id: g", "id: twin"))
    p.runOnDisk("twin", { status: "complete", sessionID: "ses_twin" })
    expect((await ask(p.ports())).ok).toBe(true)
    expect(p.journal("g").at(-1)).toMatchObject({ type: "kickoff-triage", decision: "new" })
  })

  test("a goal this harness cannot run leaves its predecessor untouched: the need is refused before anything is superseded", async () => {
    const p = project()
    const other = { intent: "the predecessor's own words", outcome: "the predecessor's own end state" }
    p.writeGoal("a", goal(FILE, "", "host", other).replace("id: g", "id: a"))
    const a = p.runOnDisk("a", { status: "complete" })
    p.writeGoal("g", goal(FILE + HUMAN, `supersedes: a@${a.lock.slice(0, 12)}\n`))
    const refused = await ask(p.ports())
    expect(refusal(refused)).toContain("Claude Code cannot run this goal")
    // the predecessor is exactly as it was: not superseded, not archived, nothing journaled against it
    expect(p.store.readRun("a")).toMatchObject({ status: "complete", runId: a.runId })
    expect(p.store.archivedSlugs()).not.toContain("a")
    expect(existsSync(join(p.root, ".opencode", "goals", "a"))).toBe(true)
    expect(p.journal("a")).toEqual([])
    expect(p.journal("g").map((e) => e.type)).toEqual(["kickoff-triage", "capability-unsupported"])
  })

  // T258: the workspace and the rehearsal refuse before the predecessor is superseded.
  for (const [what, criteria, extra, says] of [
    ["an unrunnable check", UNRUNNABLE, "", "the check command for C1 cannot run"],
    ["a bad workspace", FILE, "workspace: sub\n", 'workspace "sub" is not a git work-tree root'],
  ] as const)
    test(`a start refused for ${what} leaves its superseded predecessor unarchived (T258)`, async () => {
      const p = project()
      mkdirSync(join(p.root, "sub"), { recursive: true })
      const other = { intent: "the predecessor's own words", outcome: "the predecessor's own end state" }
      p.writeGoal("a", goal(FILE, "", "host", other).replace("id: g", "id: a"))
      const a = p.runOnDisk("a", { status: "complete" })
      p.writeGoal("g", goal(criteria, `${extra}supersedes: a@${a.lock.slice(0, 12)}\n`))
      expect(refusal(await ask(p.ports()))).toContain(says)
      expect(p.store.readRun("a")).toMatchObject({ status: "complete", runId: a.runId })
      expect(p.store.archivedSlugs()).not.toContain("a")
      expect(existsSync(join(p.root, ".opencode", "goals", "a"))).toBe(true)
      expect(p.journal("a")).toEqual([])
      expect(p.journal("g").some((e) => e.type === "supersession")).toBe(false)
    })

  // T258: the rehearsal awaits, and the predecessor can change meanwhile. A stubbed rehearsal changes it.
  const redShell = (during: () => void) => async () => {
    during()
    return { exit: 1, stdout: "", stderr: "", ms: 1, timedOut: false }
  }
  const predecessor = (p: ReturnType<typeof project>, status: RunState["status"] = "complete") => {
    const other = { intent: "the predecessor's own words", outcome: "the predecessor's own end state" }
    p.writeGoal("a", goal(FILE, "", "host", other).replace("id: g", "id: a"))
    const a = p.runOnDisk("a", { status, sessionID: "ses_a" })
    p.writeGoal("g", goal(RED, `supersedes: a@${a.lock.slice(0, 12)}\n`))
    return a
  }
  const superseded = (events: Array<{ type: string }>) => events.some((e) => e.type === "superseded-by" || e.type === "supersession")

  test("a predecessor archived by another start during the rehearsal: refused, and no zombie folder is written (T258)", async () => {
    const p = project()
    predecessor(p)
    const refused = await ask(p.ports(), { shell: redShell(() => p.store.archive("a")) })
    expect(refusal(refused)).toBe('Refused: "a", which this goal supersedes, was archived while the start was rehearsed; nothing was superseded and no run was created. Inspect "a" and /goal start g again.')
    expect(existsSync(join(p.root, ".opencode", "goals", "a"))).toBe(false)
    expect(p.store.readRun("a", { archived: true })).toMatchObject({ status: "complete" })
    expect(existsSync(join(p.store.archivedPath("a"), "ledger.jsonl"))).toBe(false) // nothing journaled against it
    expect(superseded(p.journal("g"))).toBe(false)
  })

  test("a predecessor restarted during the rehearsal: refused, and the new run is neither superseded nor archived (T258)", async () => {
    const p = project()
    predecessor(p)
    const refused = await ask(p.ports(), { shell: redShell(() => p.runOnDisk("a", { runId: "run_again", status: "running", sessionID: "ses_a2" })) })
    expect(refusal(refused)).toContain('"a", which this goal supersedes, was restarted (run run_again) while the start was rehearsed')
    expect(p.store.readRun("a")).toMatchObject({ runId: "run_again", status: "running" })
    expect(p.store.archivedSlugs()).not.toContain("a")
    expect(superseded(p.journal("a"))).toBe(false)
    expect(superseded(p.journal("g"))).toBe(false)
  })

  test("a live predecessor that advanced on disk during the rehearsal: the refused write archives nothing, and the caller keeps its run (T258)", async () => {
    const p = project()
    const a = predecessor(p, "running")
    const runs = new Map<string, RunState>()
    const ports = p.ports(runs)
    runs.set("ses_a", { ...a })
    const dropped: string[] = []
    const advance = () => void p.store.writeRun({ ...p.store.readRun("a")!, turn: 5 })
    const refused = await ask(ports, { acknowledgeSupersede: true, shell: redShell(advance), onPredecessorSuperseded: (r) => void dropped.push(r.slug) })
    expect(refusal(refused)).toContain('"a", which this goal supersedes, advanced while the start was rehearsed')
    expect(p.store.readRun("a")).toMatchObject({ runId: a.runId, status: "running", turn: 5 })
    expect(p.store.archivedSlugs()).not.toContain("a")
    expect(ports.runs.get("ses_a")!.status).toBe("running")
    expect(dropped).toEqual([])
    expect(superseded(p.journal("a"))).toBe(false)
    expect(superseded(p.journal("g"))).toBe(false)
  })

  test("a supersedes pointer to nothing, to a changed lock, and to a live predecessor without the owner's acknowledgement", async () => {
    const p = project()
    const other = { intent: "the predecessor's own words", outcome: "the predecessor's own end state" }
    p.writeGoal("a", goal(FILE, "", "host", other).replace("id: g", "id: a"))
    p.runOnDisk("a", { status: "complete" })
    const a = p.store.readContract("a")!.lock
    const supersedes = (pointer: string) => goal(FILE, `supersedes: ${pointer}\n`).replace("id: g", "id: g")
    p.writeGoal("g", supersedes("nowhere@0123"))
    expect(refusal(await ask(p.ports()))).toBe('Refused: supersedes points at "nowhere", but no such goal exists here (live or archived).')
    p.writeGoal("g", supersedes(`a@${"f".repeat(12)}`))
    expect(refusal(await ask(p.ports()))).toContain("but its run lock is")
    // a live predecessor is the owner's decision
    p.runOnDisk("a", { status: "running", sessionID: "ses_a" })
    p.writeGoal("g", supersedes(`a@${a.slice(0, 12)}`))
    const asked = await ask(p.ports())
    expect(asked.ok).toBe(false)
    if (asked.ok) return
    expect(asked.supersedeAck).toEqual({ predecessor: "a", status: "running" })
    expect(p.store.readRun("a")!.status).toBe("running") // nothing done yet
  })

  test("with the owner's acknowledgement the predecessor is superseded, archived and journaled, and the caller drops it", async () => {
    const p = project()
    p.writeGoal("a", goal(FILE).replace("id: g", "id: a"))
    const a = p.runOnDisk("a", { status: "running", sessionID: "ses_a" })
    const runs = new Map<string, RunState>()
    const ports = p.ports(runs)
    runs.set("ses_a", { ...a, sessionID: "ses_a" })
    const dropped: string[] = []
    p.writeGoal("g", goal(FILE, `supersedes: a@${a.lock.slice(0, 12)}\n`))
    const admitted = await admitStart(ports, { slug: "g", sessionID: "ses_worker", source: "command", adapter: adapterFor("claude"), acknowledgeSupersede: true, onPredecessorSuperseded: (predecessor) => void dropped.push(predecessor.slug) })
    expect(admitted.ok).toBe(true)
    expect(dropped).toEqual(["a"])
    expect(p.store.archivedSlugs()).toContain("a")
    expect(existsSync(join(p.root, ".opencode", "goals", "a"))).toBe(false)
    // the predecessor's last line travels with its folder
    expect(JSON.parse(readFileSync(join(p.store.archivedPath("a"), "ledger.jsonl"), "utf8").trim().split("\n").at(-1)!)).toMatchObject({ type: "superseded-by", by: "g", acknowledged: true })
    expect(p.ledger("g").map((e) => e.type)).toEqual(["supersession"])
  })

  test("a goal this harness cannot run, by name and with the way out, journaled", async () => {
    const p = project("g", goal(FILE + HUMAN))
    const refused = await ask(p.ports())
    expect(refused.ok).toBe(false)
    if (refused.ok) return
    expect(refused.reason).toContain("Claude Code cannot run this goal: criterion C2 needs an approval from the owner that the worker cannot forge")
    expect(p.ledger("g")).toMatchObject([{ type: "capability-unsupported", capability: "humanApproval", neededBy: ["C2"], harness: "claude" }])
    expect(p.ledger("g")).toHaveLength(1)
  })

  test("a workspace that is not a git work-tree root", async () => {
    const p = project("g", goal(FILE, "workspace: sub\n"))
    mkdirSync(join(p.root, "sub"))
    const refused = await ask(p.ports())
    expect(refused.ok).toBe(false)
    if (refused.ok) return
    expect(refused.reason).toBe('Refused to start "g": workspace "sub" is not a git work-tree root inside the project. Use a linked worktree (e.g. .worktrees/<slug>) or omit workspace. Fix the contract and /goal start again.')
  })

  test("a check whose command cannot run, journaled; a caller going away", async () => {
    const p = project("g", goal(UNRUNNABLE))
    const refused = await ask(p.ports())
    expect(refused.ok).toBe(false)
    if (refused.ok) return
    // the shell's own diagnostic is the reason, never a bare exit code; which
    // shell, and in which order it speaks, is the machine's (zsh locally, bash in CI)
    expect(refused.reason).toContain('Refused to start "g": the check command for C1 cannot run — ')
    expect(refused.reason).toMatch(/\b(?:zsh|bash|sh|dash)\b.*(?:command not found.*nosuchcmd__|nosuchcmd__.*command not found)/)
    expect(p.ledger("g")).toMatchObject([{ type: "rehearsal-refused", id: "C1", exit: 127 }])
    const gone = await ask(project().ports(), { interrupted: () => true })
    expect(gone.ok).toBe(false)
    if (gone.ok) return
    expect(gone.reason).toContain("interrupted by host reload")
  })
})

describe("the commit witnesses the run it writes (T214)", () => {
  test("once the row is on disk and before anything announces it; a refused commit witnesses nothing", async () => {
    const p = project()
    const admitted = await ask(p.ports())
    expect(admitted.ok).toBe(true)
    if (!admitted.ok) return
    const seen: Array<{ slug: string; runId: string; rowOnDisk: boolean; announced: number }> = []
    const ports = p.ports()
    ports.witness = (state) =>
      seen.push({ slug: state.slug, runId: state.runId, rowOnDisk: existsSync(join(p.root, ".opencode", "goals", state.slug, "run.json")), announced: p.ledger(state.slug).filter((e) => e.type === "start").length })
    // a refused commit first: another live start landed in between, and nothing is witnessed
    p.runOnDisk("g", { sessionID: "ses_claude" })
    expect(commitStart(ports, admitted, { sessionID: "ses_worker", source: "command" }).ok).toBe(false)
    expect(seen).toEqual([])
    // that run finished: the same admitted start now replaces its row, and is witnessed once, after the row and before the start line
    p.runOnDisk("g", { sessionID: "ses_claude", status: "complete" })
    expect(commitStart(ports, admitted, { sessionID: "ses_worker", source: "command" })).toEqual({ ok: true })
    expect(seen).toEqual([{ slug: "g", runId: admitted.state.runId, rowOnDisk: true, announced: 0 }])
  })
})

describe("the commit refuses rather than report a start that did not happen (T213)", () => {
  test("a live run found just before the write: refused, the run untouched, nothing journaled", async () => {
    const p = project("g", goal(FILE))
    const admitted = await ask(p.ports())
    expect(admitted.ok).toBe(true)
    if (!admitted.ok) return
    // another start lands between admission and commit
    const other = p.runOnDisk("g", { sessionID: "ses_claude" })
    const committed = commitStart(p.ports(), admitted, { sessionID: "ses_worker", source: "command" })
    expect(committed).toEqual({ ok: false, code: "E_GOAL_LIVE", reason: 'Refused: goal "g" is already running in another session (ses_claude); no new run was started and that run is unchanged.' })
    expect(p.store.readRun("g")).toMatchObject({ runId: other.runId, sessionID: "ses_claude" })
    expect(p.ledger("g")).toEqual([])
  })

  test("a refused write: refused, and no event, no snapshot, nothing", async () => {
    const p = project("g", goal(FILE))
    const admitted = await ask(p.ports())
    expect(admitted.ok).toBe(true)
    if (!admitted.ok) return
    const journals: unknown[] = []
    const refusing: StartPorts = {
      ...p.ports(),
      // the real store behind, with the two writes this test is about replaced
      store: Object.assign(Object.create(p.store) as StartPorts["store"], {
        writeRun: () => ({ written: false, journalled: true } as never),
        ledger: (_slug: string, event: unknown) => void journals.push(event),
      }),
    }
    expect(commitStart(refusing, admitted, { sessionID: "ses_worker", source: "command" })).toEqual({ ok: false, code: "E_WRITE_REFUSED", reason: 'Refused: the run record for "g" on disk is a newer generation than this start; nothing was started. Inspect it, or reload, and start again.' })
    expect(journals).toEqual([])
    expect(readdirSync(join(p.root, ".opencode", "goals", "g"))).not.toContain("evidence")
  })
})

describe("both callers use this path (T213)", () => {
  test("the in-process engine and the runtime's bin admit and commit through the engine's start, and neither builds a run of its own", () => {
    const app = readFileSync(join(PKG, "src/server/app.ts"), "utf8")
    const bin = readFileSync(join(PKG, "cli/ocg.ts"), "utf8")
    expect(app).toContain("const admitted = await admitStart(ports, {")
    expect(app).toContain("const committed = commitStart(ports, admitted,")
    expect(bin).toContain("const admitted = await admitStart(ports, {")
    expect(bin).toContain("const committed = commitStart(ports, admitted,")
    expect(app).not.toMatch(/\binitialRun\(/)
    expect(bin).not.toMatch(/\binitialRun\(/)
  })

  test("the Claude harness proof starts its goal with ocg start and never writes a run record by hand", () => {
    const source = readFileSync(join(PKG, "test/host/claude-harness.test.ts"), "utf8")
    expect(source.match(/"start", SLUG, "--session", "ses_(claude|codex)"/g)?.length).toBe(2)
    expect(source).not.toMatch(/initialRun\(/)
    expect(source).not.toMatch(/writeFileSync\([^)]*run\.json/)
  })

  test("a harness that declares the surface is admitted where the same name without it is not", async () => {
    const p = project("g", goal(FILE + HUMAN))
    const gains: HarnessAdapter = { ...adapterFor("claude"), capabilities: { ...adapterFor("claude").capabilities, humanApproval: true } as HarnessCapabilities }
    expect((await ask(p.ports())).ok).toBe(false)
    expect((await ask(p.ports(), { adapter: gains })).ok).toBe(true)
  })
})

describe("the lead run a start records (T398)", () => {
  test("a parent session resolves to its running goal (local), the machine-wide port is asked last (lineage), several are ambiguous, none is none, and the start line names it", async () => {
    const p = project("g", goal(FILE))
    const askedNone: string[] = []
    const none = await ask({ ...p.ports(), parentRuns: (parent) => { askedNone.push(parent); return [] } }, { parentSessionID: "ses_lead" })
    expect(none.ok && none.state.parentRun).toEqual({ id: null, source: "none" })
    expect(askedNone).toEqual(["ses_lead"])
    const far = await ask({ ...p.ports(), parentRuns: () => [{ ...(none.ok ? none.state : ({} as RunState)), slug: "far", runId: "run_far", sessionID: "ses_lead", parentSessionID: undefined, parentRun: undefined }] }, { parentSessionID: "ses_lead" })
    expect(far.ok && far.state.parentRun).toEqual({ id: "run_far", source: "lineage" })
    p.writeGoal("lead", goal(FILE, "", "host", { intent: "coordinate the release workers", outcome: "every worker merged" }).replace("id: g", "id: lead").replace("title: probe", "title: release lead"))
    p.runOnDisk("lead", { sessionID: "ses_lead", runId: "run_lead" })
    const resolved = await ask(p.ports(), { parentSessionID: "ses_lead" })
    expect(resolved.ok && resolved.state.parentRun).toEqual({ id: "run_lead", source: "local" })
    const given = await ask(p.ports(), { parentSessionID: "ses_lead", parentRunId: "run_lead" })
    expect(given.ok && given.state.parentRun).toEqual({ id: "run_lead", source: "flag" })
    // checked again here, after the rehearsal: a named run that is not a running goal the parent drives is refused
    const wrong = await ask(p.ports(), { parentSessionID: "ses_lead", parentRunId: "run_nope" })
    expect(!wrong.ok && wrong.code).toBe("E_PARENT_RUN")
    const orphan = await ask(p.ports(), { parentRunId: "run_lead" })
    expect(orphan.ok && orphan.state.parentRun).toBeUndefined()
    if (!resolved.ok) return
    expect(commitStart(p.ports(), resolved, { sessionID: "ses_worker", source: "command" }).ok).toBe(true)
    expect(p.ledger("g").find((e) => e.type === "start")).toMatchObject({ parentSessionID: "ses_lead", parentRun: { id: "run_lead", source: "local" } })
  })

  test("two running goals driven by the parent session record ambiguous, with no id", async () => {
    const p = project("g", goal(FILE))
    p.writeGoal("lead", goal(FILE, "", "host", { intent: "coordinate the release workers", outcome: "every worker merged" }).replace("id: g", "id: lead").replace("title: probe", "title: release lead"))
    p.writeGoal("lead2", goal(FILE, "", "host", { intent: "audit the billing exports", outcome: "every export audited" }).replace("id: g", "id: lead2").replace("title: probe", "title: billing audit"))
    p.runOnDisk("lead", { sessionID: "ses_lead", runId: "run_lead" })
    p.runOnDisk("lead2", { sessionID: "ses_other2", runId: "run_lead2", provenance: { actor: "ses_lead" } })
    const admitted = await ask(p.ports(), { parentSessionID: "ses_lead" })
    expect(admitted.ok && admitted.state.parentRun).toEqual({ id: null, source: "ambiguous" })
  })

  test("N1, R1: an engine handoff of a goal from a session that worked its previous run inherits that run's lead run; the bin and the actor never do", async () => {
    const p = project("g", goal(FILE))
    p.writeGoal("lead2", goal(FILE, "", "host", { intent: "audit the billing exports", outcome: "every export audited" }).replace("id: g", "id: lead2").replace("title: probe", "title: billing audit"))
    p.runOnDisk("lead2", { sessionID: "ses_x", runId: "run_b", provenance: { actor: "ses_l" } })
    // g's previous run, worked by ses_l and recorded as a worker of run_root, finished
    p.runOnDisk("g", { sessionID: "ses_l", runId: "run_l0", status: "complete", parentSessionID: "ses_root", parentRun: { id: "run_root", source: "local" } })
    const continued = await ask(p.ports(), { sessionID: "ses_l2", parentSessionID: "ses_l", engineHandoff: true })
    expect(continued.ok && continued.state.parentRun).toEqual({ id: "run_root", source: "local" })
    // the same start from the bin (no engine handoff) resolves fresh: ses_l's running lead
    const fresh = await ask(p.ports(), { sessionID: "ses_l2", parentSessionID: "ses_l" })
    expect(fresh.ok && fresh.state.parentRun).toEqual({ id: "run_b", source: "local" })
    // a previous run with no lead run gives none, not lead2
    p.runOnDisk("g", { sessionID: "ses_l", runId: "run_l1", status: "complete" })
    const top = await ask(p.ports(), { sessionID: "ses_l3", parentSessionID: "ses_l", engineHandoff: true })
    expect(top.ok && top.state.parentRun).toEqual({ id: null, source: "none" })
    // R1: a re-dispatched worker whose previous run only names ses_l as actor (M4 bin path) gets the new lead, never the old one
    p.runOnDisk("g", { sessionID: "ses_w1", runId: "run_w1", status: "complete", parentSessionID: "ses_l", parentRun: { id: "run_a", source: "local" }, provenance: { actor: "ses_l" } })
    for (const engineHandoff of [undefined, true] as const) {
      const again = await ask(p.ports(), { sessionID: "ses_w2", parentSessionID: "ses_l", actor: { sessionID: "ses_l" }, ...(engineHandoff ? { engineHandoff } : {}) })
      expect(again.ok && again.state.parentRun).toEqual({ id: "run_b", source: "local" })
    }
  })

  test("R2: a lead dispatching three concurrent workers from its ses_ shell records its run for every one", async () => {
    const p = project("g", goal(FILE))
    p.writeGoal("lead", goal(FILE, "", "host", { intent: "coordinate the release workers", outcome: "every worker merged" }).replace("id: g", "id: lead").replace("title: probe", "title: release lead"))
    p.runOnDisk("lead", { sessionID: "host_l", runId: "run_l", provenance: { actor: "ses_L" } })
    const words = ["migrate kafka consumer offsets", "rewrite postgres vacuum scheduler", "translate onboarding emails spanish"]
    for (const [n, words_] of words.entries()) {
      const slug = `w${n + 1}`
      p.writeGoal(slug, goal(FILE, "", "host", { intent: words_, outcome: `${words_} verified` }).replace("id: g", `id: ${slug}`).replace("title: probe", `title: ${words_}`))
      const admitted = await ask(p.ports(), { slug, sessionID: `host_w${n + 1}`, parentSessionID: "ses_L", actor: { sessionID: "ses_L" } })
      expect(admitted.ok && admitted.state.parentRun).toEqual({ id: "run_l", source: "local" })
      if (!admitted.ok) return
      expect(commitStart(p.ports(), admitted, { sessionID: `host_w${n + 1}`, source: "command", actor: { sessionID: "ses_L" }, provenance: { actor: "ses_L" } }).ok).toBe(true)
      expect(p.store.readRun(slug)).toMatchObject({ status: "running", parentSessionID: "ses_L", provenance: { actor: "ses_L" } })
    }
  })
})
