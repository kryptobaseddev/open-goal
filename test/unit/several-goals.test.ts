import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { budgetUse, initialRun, setStatus, type RunState } from "../../src/engine/state"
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

test("time the computer was off is not spent; a long turn without a restart is (T440)", () => {
  const p = project("clock")
  const now = Date.now()
  // The last turn ended nine hours ago, two hours of the three were used; the computer started ten minutes ago.
  const aged = (run: RunState) => Object.assign(run, { activeMs: 2 * HOUR, activeSince: now - 9 * HOUR, updatedAt: now - 9 * HOUR })
  p.run("night", now - 11 * HOUR, aged)
  const wall = (booted: number) => p.bin(["status", "--json", "--full", "night"], { OCGOAL_BOOTED_AT: String(booted) }).json.budget.parts.find((part: { name: string }) => part.name === "wall").used
  expect(wall(now - HOUR / 6)).toBeWithin(2 * HOUR + HOUR / 6, 2 * HOUR + HOUR / 3)
  expect(wall(now - 20 * HOUR)).toBeGreaterThanOrEqual(11 * HOUR)
  expect(wall(now + HOUR)).toBeGreaterThanOrEqual(11 * HOUR)

  const stop = JSON.stringify({ session_id: "ses_night", hook_event_name: "Stop", cwd: p.root })
  const ticked = p.bin(["tick"], { OCGOAL_BOOTED_AT: String(now - HOUR / 6) }, stop)
  expect(ticked.exit).toBe(0)
  const after = p.store.readRun("night")!
  expect(after).toMatchObject({ status: "running", turn: 1 })
  expect(after.wrapup).toBe(false)
  expect(after.activeMs).toBeLessThan(2 * HOUR + HOUR / 3)

  p.store.archive("night")
  p.run("long", now - 11 * HOUR, aged)
  p.bin(["tick"], { OCGOAL_BOOTED_AT: String(now - 20 * HOUR) }, stop.replace("ses_night", "ses_long"))
  const spent = p.store.readRun("long")!
  const contract = parseContract(yaml("long"), { slug: "long" }).contract!
  expect(budgetUse(spent, contract).ratio).toBeGreaterThan(1)
  expect(spent.wrapup || spent.status === "budget_limited").toBe(true)
})
