import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun, setStatus, type RunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

// Several goals of one project at once, through the built bin: each answers in full (T438), goals with different words start side by
// side (T439), and time the computer was off costs no budget (T440).

const ROOT = join(import.meta.dir, "..", "..")
const { readStatus, readStatusForGoal, GoalStateError } = (await import(join(ROOT, "dist", "status.js"))) as typeof import("../../src/cli/status")
const scratch = mkdtempSync(join(tmpdir(), "ocg-several-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))
const HOUR = 3_600_000

const yaml = (slug: string, intent = `words of ${slug}`, extra = "") => `schema: goal/v1
id: ${slug}
title: Goal ${slug}
intent: {verbatim: "${intent}"}
outcome: the work is done
non_goals: [z]
criteria:
  - {id: C1, statement: "${slug} is there", check: {kind: file, path: ${slug}}}
  - {id: C2, statement: "${slug} is tested", check: {kind: file, path: ${slug}.test}}
budget: {turns: 10, wall: 3h}
${extra}`

function project(name: string) {
  const root = join(scratch, name)
  mkdirSync(root, { recursive: true })
  const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", ...args], { cwd: root })
  git("init", "-q")
  writeFileSync(join(root, "README.md"), "x")
  git("add", ".")
  git("commit", "-qm", "seed")
  const store = new Store(root)
  const write = (slug: string, text = yaml(slug)) => {
    mkdirSync(store.dir(slug), { recursive: true })
    writeFileSync(store.contractPath(slug), text)
    return parseContract(text, { slug })
  }
  const run = (slug: string, now: number, edit?: (run: RunState) => void, text?: string) => {
    const parsed = write(slug, text)
    const state = initialRun(parsed.contract!, { sessionID: `ses_${slug}`, runId: `run-${slug}`, lock: parsed.lock, now })
    edit?.(state)
    expect(store.writeRun(state).written).toBe(true)
    return state
  }
  const bin = (args: string[], over: Record<string, string> = {}, input?: string) => {
    const r = spawnSync("node", [join(ROOT, "dist", "cli.js"), ...args], { cwd: root, encoding: "utf8", input, env: { ...process.env, CLEO_HOOK_PROVIDER: "claude-code", ...over } })
    return { exit: r.status, json: r.stdout ? JSON.parse(r.stdout) : undefined, stderr: r.stderr }
  }
  return { root, store, write, run, bin }
}
const plain = (value: unknown) => JSON.parse(JSON.stringify(value))

test("every goal answers in full by its name, whichever one is newest (T438)", async () => {
  const p = project("full")
  p.run("older", 1000, (run) => void (run.criteria.C1!.status = "pass"))
  p.run("newer", 2000)
  p.run("done", 3000, (run) => setStatus(run, "complete", "proven", 3000))
  p.store.archive("done")

  const older = p.bin(["status", "--json", "--full", "older"])
  expect(older.exit).toBe(0)
  expect(older.json).toMatchObject({ schemaVersion: 1, goal: "older", runId: "run-older", status: "running", proven: 1, total: 2, criteria: [{ id: "C1", statement: "older is there", status: "pass" }, { id: "C2" }], budget: { parts: [{ name: "turns", limit: 10 }, { name: "wall" }] } })
  expect(plain(await readStatusForGoal(p.root, "older"))).toMatchObject({ goal: "older", criteria: older.json.criteria, steps: older.json.steps })

  // the newest one is the same object as without a slug (the clock apart)
  const { budget: a, ...selected } = plain(await readStatus(p.root))
  const { budget: b, ...named } = plain(await readStatusForGoal(p.root, "newer"))
  expect(named).toEqual(selected)
  expect(b.parts.map((part: { name: string }) => part.name)).toEqual(a.parts.map((part: { name: string }) => part.name))

  expect(await readStatusForGoal(p.root, "done")).toMatchObject({ goal: "done", status: "complete", archived: true, criteria: [{ id: "C1" }, { id: "C2" }] })
  p.write("draft")
  for (const slug of ["draft", "nowhere"]) expect(await readStatusForGoal(p.root, slug)).toMatchObject({ goal: null, status: "none", criteria: [] })
  // without --full nothing changed
  expect(p.bin(["status", "--json", "older"]).json).toMatchObject({ schema: "open-goal.status/v1", slug: "older" })
})

test("the full status of a named goal carries its own CLEO rollup (T438)", async () => {
  const p = project("rollup")
  p.run("mine", 1000, undefined, yaml("mine", "mine", "cleo:\n  tasks: [T7]\n"))
  p.run("other", 2000)
  const asked: string[] = []
  const cleo = { task: async (id: string) => (asked.push(id), { id, title: "seven", status: "pending" }) } as unknown as NonNullable<Parameters<typeof readStatusForGoal>[2]>["cleo"]
  const status = await readStatusForGoal(p.root, "mine", { cleo })
  expect(asked).toContain("T7")
  expect(status.cleo).toBeDefined()
  expect((await readStatusForGoal(p.root, "other", { cleo })).cleo).toBeUndefined()
})

test("a bad name and a run that cannot be read are refused by the codes of readStatus (T438)", async () => {
  const p = project("refused")
  p.run("torn", 1000)
  writeFileSync(join(p.store.dir("torn"), "run.json"), "{")
  for (const [slug, code] of [["../x", "E_STATUS"], ["torn", "E_STATE_CORRUPT"]] as const) {
    const thrown = await readStatusForGoal(p.root, slug).catch((error: unknown) => error)
    expect(thrown).toBeInstanceOf(GoalStateError)
    expect((thrown as InstanceType<typeof GoalStateError>).code).toBe(code)
    expect(p.bin(["status", "--json", "--full", slug])).toMatchObject({ exit: 1, json: { ok: false, code } })
  }
})

test("goals with different words start side by side; equal words need --alongside (T439)", () => {
  const p = project("words")
  p.write("issue-12", yaml("issue-12", "Fix issue 12 in the parser"))
  p.write("issue-13", yaml("issue-13", "Fix issue 13 in the parser"))
  p.write("issue-12-again", yaml("issue-12-again", "fix issue 12 in the  parser"))
  const start = (slug: string, ...more: string[]) => p.bin(["start", slug, "--session", `ses_${slug}`, "--json", ...more])

  expect(start("issue-12").json).toMatchObject({ ok: true })
  expect(start("issue-12").json.similar).toBeUndefined()
  expect(start("issue-13").json).toMatchObject({ ok: true, similar: [{ slug: "issue-12", status: "running" }] })

  const refused = start("issue-12-again")
  expect(refused).toMatchObject({ exit: 1, json: { ok: false, code: "E_TRIAGE" } })
  expect(refused.json.reason).toContain("--alongside issue-12.")
  expect(start("issue-12-again", "--alongside", "issue-13").json).toMatchObject({ ok: false, code: "E_TRIAGE" })
  expect(start("issue-12-again", "--alongside", "../x").json).toMatchObject({ ok: false, code: "E_USAGE" })
  expect(p.store.readRun("issue-12-again")).toBeUndefined()

  expect(start("issue-12-again", "--alongside=issue-12").json).toMatchObject({ ok: true, slug: "issue-12-again" })
  const events = readFileSync(join(p.store.dir("issue-12-again"), "ledger.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line))
  expect(events.findLast((event) => event.type === "kickoff-triage")).toMatchObject({ decision: "new", alongside: ["issue-12"] })
})

test("each session's Stop names its own goal, what is open in it, and a command that reads that goal (T442)", () => {
  const p = project("message")
  const long = "a very long criterion that goes on ".repeat(15)
  p.write("big", yaml("big", "the lighthouse").replace(/criteria:[\s\S]*budget/, `criteria:\n${Array.from({ length: 700 }, (_, i) => `  - {id: C${i + 1}, statement: "${i + 1} ${long}", check: {kind: file, path: f${i}}}`).join("\n")}\nbudget`))
  p.write("small", yaml("small", "the railway"))
  for (const slug of ["big", "small"]) expect(p.bin(["start", slug, "--session", `s-${slug}`, "--json"]).json.ok).toBe(true)
  // another session goes on with the older goal; the newer one stays the default of every command without a name
  expect(p.bin(["takeover", "big", "--from", "s-big"], { CLAUDE_CODE_SESSION_ID: "fresh" }).json.ok).toBe(true)
  const messages = Object.fromEntries([["big", "fresh"], ["small", "s-small"]].map(([slug, session]) => [slug, p.bin(["tick"], {}, stopOf(p, session!)).json.reason as string]))
  for (const [slug, open] of [["big", "1 a very long criterion"], ["small", "small is there"]] as const) {
    const message = messages[slug]!
    expect(message.length).toBeLessThanOrEqual(4000)
    expect(message).toContain(`Goal "Goal ${slug}" (${slug}), done when: the work is done · first open criterion C1: ${open}`)
    const command = /read the whole goal: `ocg ([^`]+)`/.exec(message)![1]!
    expect(p.bin(command.split(" ")).json).toMatchObject({ goal: slug, runId: p.store.readRun(slug)!.runId })
  }
  expect(messages.big).toMatch(/\nCriteria: · C1 .*\nCriteria omitted: \d+ criteria omitted \(0\/700 proven\) — run `cleo-goal status --json` for the full criteria list\.\n/)
})

/** Let `ms` go by for a run: every instant it holds lies that much further back. */
const age = (p: ReturnType<typeof project>, slug: string, ms: number) => {
  const path = join(p.store.dir(slug), "run.json"), run = JSON.parse(readFileSync(path, "utf8"))
  for (const key of ["createdAt", "updatedAt", "activeSince", "writtenAt"]) if (typeof run[key] === "number") run[key] -= ms
  if (run.bound) run.bound.at -= ms
  writeFileSync(path, JSON.stringify(run))
}
const stopOf = (p: ReturnType<typeof project>, session: string) => JSON.stringify({ session_id: session, hook_event_name: "Stop", cwd: p.root })
const bootedAt = (ms: number) => ({ OCGOAL_BOOTED_AT: String(ms) })

test("work of every turn counts and time the computer was off does not, over several Stops and two restarts (T440)", () => {
  const p = project("clock")
  p.write("g", yaml("g").replace("wall: 3h", "wall: 9h"))
  expect(p.bin(["start", "g", "--session", "s", "--json"]).json.ok).toBe(true)
  const long = Date.now() - 1000 * HOUR
  const spent = (booted: number) => p.bin(["status", "--json", "--full", "g"], bootedAt(booted)).json.budget.parts.find((part: { name: string }) => part.name === "wall").used / HOUR
  // three turns of 0.9 h: a Stop, a progress note in the middle of a turn, a Stop
  age(p, "g", 0.9 * HOUR)
  expect(p.bin(["tick"], bootedAt(long), stopOf(p, "s")).exit).toBe(0)
  age(p, "g", 0.9 * HOUR)
  expect(p.bin(["progress", "--summary", "on it", "--session", "s"], bootedAt(long)).exit).toBe(0)
  age(p, "g", 0.9 * HOUR)
  p.bin(["tick"], bootedAt(long), stopOf(p, "s"))
  expect(p.store.readRun("g")!.activeMs / HOUR).toBeCloseTo(2.7, 1)
  expect(spent(long)).toBeCloseTo(2.7, 1)
  // eight hours off, started a minute ago; then a turn of half an hour, and the same once more
  for (const used of [2.7, 3.2]) {
    age(p, "g", 8 * HOUR)
    const minute = Date.now() - 60_000
    expect(spent(minute)).toBeCloseTo(used, 1)
    // a long turn without a restart counts in full, and a start later than now is no start
    expect(spent(long)).toBeCloseTo(used + 8, 1)
    expect(spent(Date.now() + HOUR)).toBeCloseTo(used + 8, 1)
    p.bin(["tick"], bootedAt(minute), stopOf(p, "s"))
    expect(p.store.readRun("g")).toMatchObject({ status: "running", wrapup: false })
    age(p, "g", 0.5 * HOUR)
    // the start of the computer lies half an hour further back now, too
    p.bin(["progress", "--summary", "on it", "--session", "s"], bootedAt(minute - 0.5 * HOUR))
    expect(spent(minute - 0.5 * HOUR)).toBeCloseTo(used + 0.5, 1)
  }
})

test("a run that an older version wrote keeps the work of all its turns (T440)", () => {
  const p = project("older-clock")
  // its clock was never booked: started 11 h ago, last written 8.3 h ago
  const now = Date.now()
  p.run("g", now - 11 * HOUR, (run) => Object.assign(run, { activeSince: now - 11 * HOUR, updatedAt: now - 8.3 * HOUR }))
  p.bin(["tick"], bootedAt(now - 60_000), stopOf(p, "ses_g"))
  expect(p.store.readRun("g")!.activeMs / HOUR).toBeCloseTo(2.7, 1)
  // outside a test nobody can state another start of the computer
  const used = (over: Record<string, string>) => p.bin(["status", "--json", "--full", "g"], over).json.budget.parts.find((part: { name: string }) => part.name === "wall").used / HOUR
  age(p, "g", 5 * HOUR)
  expect(used(bootedAt(now - 60_000))).toBeLessThan(3)
  expect(used({ NODE_ENV: "production", ...bootedAt(Date.now() + 1) }) - used({ NODE_ENV: "production", OCGOAL_BOOTED_AT: "" })).toBeCloseTo(0, 2)
})
