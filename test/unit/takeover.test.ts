import { afterAll, describe, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { importGoal } from "../../src/cli/import"
import { callerOf } from "../../src/cli/takeover"
import { renderSystemBlock } from "../../src/contract/provider"
import { AmendmentStore } from "../../src/engine/amendments"
import { adapterFor } from "../../src/engine/harness"
import { ownerStatePath } from "../../src/engine/owner-state"
import { repairRunState } from "../../src/engine/run-recovery"
import { Store } from "../../src/engine/store"
import { takeOver } from "../../src/engine/takeover"
import { applyOwnerAction, type OwnerActionHost } from "../../src/engine/owner-actions"
import { ownerCan, type RunState } from "../../src/engine/state"

// T428: a goal goes from one harness session to another through the built bin, with the old harness gone, and nothing is lost.

const CLI = join(import.meta.dir, "../../dist/cli.js")
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const HARNESSES = {
  claude: { CLEO_HOOK_PROVIDER: "claude-code", variable: "CLAUDE_CODE_SESSION_ID" },
  codex: { CLEO_HOOK_PROVIDER: "codex", variable: "CODEX_THREAD_ID" },
  antigravity: { CLEO_HOOK_PROVIDER: "", variable: "ANTIGRAVITY_CONVERSATION_ID" },
  kimi: { CLEO_HOOK_PROVIDER: "kimi", variable: "KIMI_CODE_SESSION_ID" },
} as const
type Name = keyof typeof HARNESSES

const goalText = (id: string) =>
  `schema: goal/v1\nid: ${id}\ntitle: ${id} goal\nintent:\n  verbatim: "The owner's words, kept: ünïcode & \\"quotes\\"."\noutcome: both files exist\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: one.txt exists\n    check: {kind: file, path: "one.txt"}\n  - id: C2\n    statement: two.txt exists\n    check: {kind: file, path: "two.txt"}\nbudget: {turns: 40, wall: 3h}\nplan:\n  - {id: S1, title: do it, proves: [C1, C2]}\n`

function project(slugs = ["move-me"]) {
  const root = mkdtempSync(join(tmpdir(), "ocg-t428-"))
  dirs.push(root)
  const home = join(root, ".home")
  // T440: an aged run must not depend on when the computer the tests run on was started.
  const env: Record<string, string> = { NODE_ENV: "test", OCGOAL_BOOTED_AT: "0", PATH: process.env.PATH ?? "", HOME: home, CLAUDE_CONFIG_DIR: join(home, "claude"), CODEX_HOME: join(home, "codex"), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@test.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@test.invalid" }
  mkdirSync(home, { recursive: true })
  writeFileSync(join(root, ".gitignore"), ".home\n")
  const codexHooks = join(home, "codex", "hooks.json")
  const stopHook = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "cleo hook stop" }] }] } })
  for (const [file, text] of [[join(home, "claude", "settings.json"), stopHook], [codexHooks, stopHook], [join(home, "codex", "config.toml"), `[hooks.state.${JSON.stringify(`${codexHooks}:stop:0:0`)}]\ntrusted_hash = "x"\n`]] as const) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  const dir = (slug: string) => join(root, ".cleo", "goals", slug)
  for (const slug of slugs) {
    mkdirSync(dir(slug), { recursive: true })
    writeFileSync(join(dir(slug), "goal.yaml"), goalText(slug))
  }
  for (const args of [["init", "-q", "-b", "main"], ["add", "."], ["commit", "-q", "-m", "chore: seed"]]) {
    const r = spawnSync("git", args, { cwd: root, env, encoding: "utf8" })
    if (r.status !== 0) throw new Error(r.stderr)
  }
  const shell = (name: Name, session: string) => ({ ...env, CLEO_HOOK_PROVIDER: HARNESSES[name].CLEO_HOOK_PROVIDER, [HARNESSES[name].variable]: session })
  const bin = (args: string[], over: Record<string, string>, input = "") => {
    const r = spawnSync("node", [CLI, ...args], { cwd: root, env: over, input, encoding: "utf8", timeout: 60_000 })
    return { code: r.status, out: r.stdout, err: r.stderr, json: r.stdout.trim() ? JSON.parse(r.stdout) : undefined }
  }
  const run = (slug = slugs[0]!) => JSON.parse(readFileSync(join(dir(slug), "run.json"), "utf8")) as RunState
  const edit = (change: (run: RunState) => void, slug = slugs[0]!) => {
    const state = run(slug)
    change(state)
    writeFileSync(join(dir(slug), "run.json"), `${JSON.stringify(state, null, 2)}\n`)
  }
  const ledger = (slug = slugs[0]!) => readFileSync(join(dir(slug), "ledger.jsonl"), "utf8")
  const start = (name: Name, session: string, slug = slugs[0]!) => {
    const r = bin(["start", slug, "--session", session], shell(name, session))
    if (r.code !== 0) throw new Error(r.err + r.out)
  }
  const stop = (name: Name, session: string) => bin(["tick"], shell(name, session), JSON.stringify({ hook_event_name: "Stop", session_id: session }))
  return { root, env, dir, shell, bin, run, edit, ledger, start, stop }
}

/** Every file of the goal's evidence, by path. */
function evidence(dir: string, prefix = "evidence"): Record<string, string> {
  if (!existsSync(join(dir, prefix))) return {}
  return Object.assign({}, ...readdirSync(join(dir, prefix), { withFileTypes: true }).map((e) => (e.isDirectory() ? evidence(dir, join(prefix, e.name)) : { [join(prefix, e.name)]: readFileSync(join(dir, prefix, e.name), "base64") })))
}

/** What must be the same before and after a take-over. */
const kept = (run: RunState) => ({ slug: run.slug, runId: run.runId, title: run.title, lock: run.lock, status: run.status, turn: run.turn, createdAt: run.createdAt, base: run.base, criteria: run.criteria, steps: run.steps, progress: run.progress, claim: run.claim, verdict: run.verdict, usage: run.usage, counters: run.counters, flags: run.flags, amendments: run.amendments, waitGeneration: run.waitGeneration, sessionID: run.sessionID })

const MINUTE = 60_000
/** As if the holder had been gone this long. */
const quiet = (run: RunState, minutes: number) => {
  run.updatedAt -= minutes * MINUTE
  run.activeSince = run.activeSince === null ? null : run.activeSince - minutes * MINUTE
  if (run.bound) run.bound.at -= minutes * MINUTE
}

/** Kills the command right after it has written the run. */
const KILL_AFTER_RUN = `const fs = require("node:fs"); const real = fs.renameSync
fs.renameSync = (from, to) => { real(from, to); if (String(to).endsWith("/run.json")) process.kill(process.pid, "SIGKILL") }
require("node:module").syncBuiltinESMExports()`

describe("cleo-goal takeover (T428)", () => {
  for (const ending of ["clean", "killed"] as const)
    test(`a goal goes Claude Code, Codex, Antigravity, Kimi and back, holders ${ending}, and keeps every field`, async () => {
      const f = project()
      f.start("claude", "s-0")
      const route: Name[] = ["claude", "codex", "antigravity", "kimi", "claude"]
      for (let i = 0; i < route.length; i++) {
        const [name, session] = [route[i]!, `s-${i}`]
        // the holder works: a note, and a turn that ends (a killed holder ends none)
        const noted = f.bin(["progress", "--summary", `work of ${session}`, "--next", `step after ${session}`, "--session", session], f.shell(name, session))
        expect(noted.code, noted.err).toBe(0)
        if (ending === "clean" && name !== "kimi") {
          const turn = f.run().turn
          expect(f.stop(name, session).code).toBe(0)
          expect(f.run().turn).toBe(turn + 1)
        }
        // SIGKILL in the middle of its Stop, a little later at every step
        if (ending === "killed") {
          const tick = spawn("node", [CLI, "tick"], { cwd: f.root, env: f.shell(name, session), stdio: ["pipe", "ignore", "ignore"] })
          tick.stdin.end(JSON.stringify({ hook_event_name: "Stop", session_id: session }))
          const gone = new Promise((done) => tick.once("exit", done))
          await Bun.sleep(60 + 60 * i)
          tick.kill("SIGKILL")
          await gone
        }
        if (i === route.length - 1) break
        const [next, to] = [route[i + 1]!, `s-${i + 1}`]
        const [before, lines, files] = [f.run(), f.ledger(), evidence(f.dir("move-me"))]
        // it was here a moment ago, so it is replaced only when named
        const early = f.bin(["takeover"], f.shell(next, to))
        expect([early.code, early.json.code]).toEqual([1, "E_TAKEOVER_HOLDER_LIVE"])
        expect(early.json.reason).toContain(`cleo-goal takeover move-me --from ${session}`)
        expect(f.run()).toEqual(before)
        const taken = f.bin(["takeover", "move-me", "--from", session], f.shell(next, to))
        expect(taken.code, taken.err).toBe(0)
        const after = f.run()
        expect(kept(after)).toEqual(kept(before))
        expect(after.bound).toMatchObject({ harness: next, sessionID: to })
        expect(after.harness?.name).toBe(next)
        expect(f.ledger().startsWith(lines)).toBe(true)
        expect(evidence(f.dir("move-me"))).toEqual(files)
        // the answer alone tells a fresh agent what it holds
        expect(taken.json).toMatchObject({ ok: true, changed: true, slug: "move-me", from: { harness: name, sessionID: session }, to: { harness: next, sessionID: to }, generation: after.revision, status: "running", outcome: "both files exist", ownerText: "The owner's words, kept: ünïcode & \"quotes\".", progress: { note: `work of ${session}`, next: `step after ${session}` } })
        expect(taken.json.criteria.map((c: { id: string; status: string }) => [c.id, c.status])).toEqual([["C1", "unknown"], ["C2", "unknown"]])
        expect(taken.json.next).toContain(`step after ${session}`)
        expect(taken.json.limits.length).toBe(next === "kimi" ? 1 : 0)
        // the folder is lost and comes back from its export
        const copy = f.bin(["export", "--json", "--slug", "move-me"], f.env).out
        rmSync(f.dir("move-me"), { recursive: true })
        expect(f.bin(["import", "-"], f.env, copy).json).toMatchObject({ ok: true, goals: [{ result: "restored" }] })
        expect(f.bin(["export", "--json", "--slug", "move-me"], f.env).out).toBe(copy)
        // the old session drives and writes nothing any more
        const settled = f.run()
        expect(f.stop(name, session).out).toBe("")
        expect(f.bin(["progress", "--summary", "late", "--session", session], f.shell(name, session)).code).toBe(1)
        expect(f.run()).toEqual(settled)
      }
      // the last holder finishes the goal
      writeFileSync(join(f.root, "one.txt"), "1")
      writeFileSync(join(f.root, "two.txt"), "2")
      expect(f.bin(["claim", "--summary", "done", "--evidence", "C1=one", "--evidence", "C2=two"], f.shell("claude", "s-4")).code).toBe(0)
      f.stop("claude", "s-4")
      expect(f.run().status).toBe("complete")
    }, 120_000)

  test("a holder quiet for 30 minutes is replaced without naming it, and the empty time is not charged", () => {
    const f = project()
    f.start("codex", "old")
    f.edit((run) => quiet(run, 26 * 60))
    const worked = f.run().activeMs
    const taken = f.bin(["takeover"], f.shell("claude", "new"))
    expect(taken.code, taken.err).toBe(0)
    expect(taken.json.idleMs).toBeGreaterThan(25 * 60 * MINUTE)
    expect(f.run().activeMs - worked).toBeLessThan(MINUTE)
    // three hours of wall budget: the first Stop goes on instead of stopping on a spent budget
    expect(f.stop("claude", "new").out).toContain("block")
    expect(f.run().status).toBe("running")
  }, 60_000)

  test("the same session after a restart takes its own goal up again, and a second call changes nothing", () => {
    const f = project()
    f.start("codex", "same")
    f.edit((run) => quiet(run, 600))
    const bound = f.run().bound
    const first = f.bin(["takeover"], f.shell("codex", "same"))
    expect([first.code, first.json.changed]).toEqual([0, true])
    expect(first.json.idleMs).toBeGreaterThan(590 * MINUTE)
    expect(f.run().bound).toEqual(bound!)
    const before = [f.run(), f.ledger()]
    const second = f.bin(["takeover"], f.shell("codex", "same"))
    expect([second.code, second.json.changed]).toEqual([0, false])
    expect([f.run(), f.ledger()]).toEqual(before as never)
  }, 60_000)

  test("a take-over killed right after it wrote the run gets its ledger lines and its lineage on the next call, once (T461)", () => {
    const f = project()
    const lineage = join(f.root, "lineage.json")
    const as = (name: Name, session: string) => ({ ...f.shell(name, session), OCGOAL_LINEAGE: lineage })
    expect(f.bin(["start", "move-me", "--session", "old"], as("codex", "old")).code).toBe(0)
    const seen = () => JSON.stringify(JSON.parse(readFileSync(lineage, "utf8")).projects)
    const kill = join(f.root, ".home", "kill.cjs")
    writeFileSync(kill, KILL_AFTER_RUN)
    const lines = f.ledger(), args = ["takeover", "move-me", "--from", "old"]
    const killed = spawnSync("node", ["--require", kill, CLI, ...args], { cwd: f.root, env: as("claude", "new"), encoding: "utf8" })
    expect([killed.signal, f.run().bound?.sessionID, f.ledger()]).toEqual(["SIGKILL", "new", lines])
    expect(seen()).not.toContain("new")

    const again = f.bin(["takeover", "move-me"], as("claude", "new"))
    expect([again.code, again.json.changed]).toEqual([0, false])
    const added = f.ledger().slice(lines.length).trim().split("\n").map((line) => JSON.parse(line))
    expect(added.map((e) => [e.type, e.recovered])).toEqual([["rebound", true], ["harness", true]])
    expect(added[0]).toMatchObject({ fromSessionID: "old", toSessionID: "new", harness: "claude", fromHarness: "codex", runId: f.run().runId })
    expect(added[1]).toMatchObject({ name: "claude", from: "codex", sessionID: "new" })
    expect(seen()).toContain("new")

    // nothing is missing any more, so nothing is written
    const before = [f.run(), f.ledger(), readFileSync(lineage, "utf8")]
    expect(f.bin(["takeover", "move-me"], as("claude", "new")).code).toBe(0)
    expect([f.run(), f.ledger(), readFileSync(lineage, "utf8")]).toEqual(before as never)
    // killed between its two lines: only the second one is missing
    writeFileSync(join(f.dir("move-me"), "ledger.jsonl"), f.ledger().trimEnd().split("\n").slice(0, -1).join("\n").replace('"recovered":true', '"named":true') + "\n")
    f.bin(["takeover", "move-me"], as("claude", "new"))
    expect(f.ledger().trimEnd().split("\n").slice(-2).map((line) => JSON.parse(line).type)).toEqual(["rebound", "harness"])
  }, 60_000)

  test("a killed take-over of a goal the engine had paused loses nothing either, whoever calls next (T461)", () => {
    for (const next of ["new", "third"]) {
      const f = project()
      f.start("codex", "old")
      f.edit((run) => Object.assign(run, { status: "paused", reason: "host restarted; resume when ready", activeSince: null }))
      const kill = join(f.root, ".home", "kill.cjs")
      writeFileSync(kill, KILL_AFTER_RUN)
      const lines = f.ledger()
      const killed = spawnSync("node", ["--require", kill, CLI, "takeover", "move-me", "--from", "old"], { cwd: f.root, env: f.shell("claude", "new"), encoding: "utf8" })
      expect([killed.signal, f.run().status, f.ledger()]).toEqual(["SIGKILL", "running", lines])

      const again = f.bin(["takeover", "move-me", ...(next === "new" ? [] : ["--from", "new"])], f.shell("claude", next))
      expect([again.code, again.json.changed], again.err).toEqual([0, next !== "new"])
      const added = f.ledger().slice(lines.length).trim().split("\n").map((line) => JSON.parse(line))
      const own = next === "new" ? [] : [["rebound", undefined], ["harness", undefined]]
      expect(added.map((e) => [e.type, e.recovered])).toEqual([["rebound", true], ["harness", true], ["resumed", true], ...own])
      expect(added[0]).toMatchObject({ fromSessionID: "old", toSessionID: "new" })
      expect(added[2].lifted).toContain("host restarted")
      const before = [f.run(), f.ledger()]
      expect(f.bin(["takeover", "move-me"], f.shell("claude", next)).code).toBe(0)
      expect([f.run(), f.ledger()]).toEqual(before as never)
    }
  }, 120_000)

  const killedTakeover = () => {
    const f = project()
    f.start("codex", "old")
    const kill = join(f.root, ".home", "kill.cjs")
    writeFileSync(kill, KILL_AFTER_RUN)
    spawnSync("node", ["--require", kill, CLI, "takeover", "move-me", "--from", "old"], { cwd: f.root, env: f.shell("claude", "new") })
    return f
  }
  const later = (f: ReturnType<typeof project>, args: string[], session = "new") =>
    new Promise<number | null>((resolve) => spawn("node", [...args, "takeover", "move-me", ...(session === "new" && args.length > 1 ? ["--from", "old"] : [])], { cwd: f.root, env: f.shell("claude", session), stdio: "ignore" }).on("close", resolve))
  const moves = (f: ReturnType<typeof project>) => f.ledger().trim().split("\n").map((line) => JSON.parse(line)).filter((e) => e.type === "rebound" || (e.type === "harness" && e.source === "takeover")).map((e) => [e.type, e.recovered])

  test("repeats at the same moment add what is missing once, and none takes a take-over still at work for a killed one (T461)", async () => {
    for (let i = 0; i < 4; i++) {
      const f = killedTakeover()
      expect(moves(f)).toEqual([])
      expect(await Promise.all([later(f, [CLI]), later(f, [CLI]), later(f, [CLI])])).toEqual([0, 0, 0])
      expect(moves(f)).toEqual([["rebound", true], ["harness", true]])
    }
    const f = project()
    f.start("codex", "old")
    const slow = join(f.root, ".home", "slow.cjs")
    writeFileSync(slow, KILL_AFTER_RUN.replace('process.kill(process.pid, "SIGKILL")', "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500)"))
    const first = later(f, ["--require", slow, CLI])
    while (f.run().bound?.sessionID !== "new") await Bun.sleep(5)
    expect(moves(f)).toEqual([])
    expect(await Promise.all([first, later(f, [CLI])])).toEqual([0, 0])
    expect(moves(f)).toEqual([["rebound", undefined], ["harness", undefined]])
  }, 120_000)

  test("lines recovered late do not hide the Stops that came before them (T461)", () => {
    const f = killedTakeover()
    f.stop("claude", "new")
    const bound = () => f.bin(["status", "--json", "--full", "move-me"], f.shell("claude", "new")).json.bound
    const before = bound()
    expect(before.stops).toBe(1)
    expect(f.bin(["takeover", "move-me"], f.shell("claude", "new")).code).toBe(0)
    expect(moves(f)).toEqual([["rebound", true], ["harness", true]])
    expect(bound()).toEqual(before)
    // a later take-over counts anew
    expect(f.bin(["takeover", "move-me", "--from", "new"], f.shell("codex", "third")).code).toBe(0)
    expect(bound().stops).toBe(0)
  }, 60_000)

  test("a technical pause runs again; an owner's pause moves but stays", () => {
    for (const [reason, status] of [["host restarted; resume when ready", "running"], ["provider usage limit: no credits", "running"], ["paused by you", "paused"], ["interrupted by you (Esc)", "paused"]] as const) {
      const f = project()
      f.start("claude", "old")
      f.edit((run) => Object.assign(run, { status: "paused", reason, activeSince: null }))
      const taken = f.bin(["takeover", "move-me", "--from", "old"], f.shell("codex", "new"))
      expect([taken.code, taken.json.status, taken.json.resumed], reason).toEqual([0, status, status === "running"])
      expect(f.run().status, reason).toBe(status)
      expect(f.run().bound?.sessionID).toBe("new")
      if (status === "paused") expect(taken.json.next).toContain(reason)
    }
  }, 120_000)

  for (const name of ["claude", "codex", "antigravity", "kimi"] as const)
    test(`a goal that stalled in ${name} runs again by a take-over and by resume, and counts its quiet turns anew (T433)`, () => {
      for (const way of ["takeover", "same session", "resume"] as const) {
        const f = project()
        // Kimi cannot start a goal, only take one over
        if (name === "kimi") {
          f.start("codex", "first")
          expect(f.bin(["takeover", "move-me", "--from", "first"], f.shell(name, "old")).code).toBe(0)
        } else f.start(name, "old")
        let stops = 0
        while (f.run().status === "running" && stops < 10) { f.stop(name, "old"); stops++ }
        const stalled = f.run()
        expect([stalled.status, stalled.reason?.startsWith("stalled: ")]).toEqual(["paused", true])
        const said = `paused by the engine, not by a person (${stalled.reason})`
        const session = way === "takeover" ? "new" : "old"
        const args = way === "resume" ? ["resume", "move-me"] : way === "takeover" ? ["takeover", "move-me", "--from", "old"] : ["takeover", "move-me"]
        const lifted = f.bin(args, f.shell(name, session))
        expect([lifted.code, lifted.json.status, lifted.json.lifted], lifted.err).toEqual([0, "running", said])
        if (way !== "resume") expect(lifted.json.next).toContain(said)
        expect(f.run().counters).toEqual({ noProgress: 0, failures: 0 })
        expect(JSON.parse(f.ledger().trim().split("\n").findLast((line) => line.includes('"type":"resumed"'))!)).toMatchObject({ by: "agent", lifted: said })
        // the next quiet turn is the first of a new count, and the goal goes on
        f.stop(name, session)
        expect([f.run().status, f.run().counters.noProgress, f.run().turn]).toEqual(["running", 1, stalled.turn + 1])
      }
    }, 120_000)

  test("a take-over says when the harness's Stop hook is missing or not trusted, so the goal would stand still (T433)", () => {
    for (const [name, file, says] of [["claude", "claude/settings.json", "cleo goal install --harness claude"], ["codex", "codex/hooks.json", "cleo goal install --harness codex"], ["codex", "codex/config.toml", "open /hooks in Codex"]] as const) {
      const f = project()
      f.start("claude", "old")
      rmSync(join(f.root, ".home", file))
      const taken = f.bin(["takeover", "move-me", "--from", "old"], f.shell(name, "new"))
      expect(taken.code, taken.err).toBe(0)
      expect(taken.json.limits).toEqual([expect.stringContaining(says)])
      expect(taken.json.next).toContain("Read the limits first.")
    }
  }, 60_000)

  test("resume keeps a pause a person made, and says who made it (T433)", () => {
    for (const [reason, who] of [["paused by you", "paused by the owner (paused by you)"], ["interrupted by you (Esc)", "paused by the owner (interrupted by you (Esc))"], ["amendment staged; awaiting owner review", "paused and waits for a decision (amendment staged; awaiting owner review)"], ["run state was repaired from its own ledger and evidence; resume when ready", "paused and waits for a decision (run state was repaired"]] as const) {
      const f = project()
      f.start("codex", "s")
      f.edit((run) => Object.assign(run, { status: "paused", reason, activeSince: null }))
      const before = f.run()
      const refused = f.bin(["resume", "move-me"], f.shell("codex", "s"))
      expect([refused.code, refused.json.ok]).toEqual([1, false])
      expect(refused.json.reason).toContain(who)
      expect(f.run()).toEqual(before)
      expect(f.bin(["takeover", "move-me", "--from", "s"], f.shell("claude", "n")).json).toMatchObject({ status: "paused", resumed: false, next: expect.stringContaining(who) })
    }
  }, 60_000)

  /** Quiet Stops until the engine pauses the goal as stalled. */
  const stall = (f: ReturnType<typeof project>) => {
    for (let stops = 0; f.run().status === "running" && stops < 10; stops++) f.stop("codex", "old")
    const stalled = f.run()
    expect([stalled.status, /^(waits for the owner \(autonomy.on_stall: pause\): )?stalled: /.test(stalled.reason ?? "")]).toEqual(["paused", true])
    return stalled
  }

  test("an owner's pause on a goal the engine paused as stalled is the owner's: no take-over or agent resume lifts it (T444)", async () => {
    const f = project()
    f.start("codex", "old")
    const stalled = stall(f)
    expect(ownerCan(stalled, "pause")).toBeUndefined()
    const persisted: RunState[] = []
    const host = { timers: new Map(), persist: (s: RunState) => { persisted.push(structuredClone(s)); return { written: true } }, transcript: async () => {} } as unknown as OwnerActionHost
    expect(await applyOwnerAction(host, { sessionID: "old", action: "pause", state: stalled, contract: undefined })).toMatchObject({ ok: true })
    f.edit((run) => Object.assign(run, { status: persisted[0]!.status, reason: persisted[0]!.reason, activeSince: null }))
    expect(ownerCan(f.run(), "pause")).toBe("goal is paused")
    const said = "paused by the owner (paused by you)"
    const refused = f.bin(["resume", "move-me"], f.shell("codex", "old"))
    expect([refused.code, refused.json.reason]).toEqual([1, expect.stringContaining(said)])
    expect(f.bin(["takeover", "move-me", "--from", "old"], f.shell("claude", "n")).json).toMatchObject({ status: "paused", resumed: false, next: expect.stringContaining(said) })
    expect(f.run().status).toBe("paused")
  }, 60_000)

  test("with on_stall: pause a stalled goal waits for the owner, and a take-over says so (T444)", () => {
    const f = project()
    writeFileSync(join(f.dir("move-me"), "goal.yaml"), `${goalText("move-me")}autonomy: {on_stall: pause}\n`)
    f.start("codex", "old")
    const stalled = stall(f)
    expect(stalled.reason).toStartWith("waits for the owner (autonomy.on_stall: pause): stalled: ")
    const said = `paused as stalled, and its contract says so (autonomy.on_stall: pause), so it waits for the owner (${stalled.reason})`
    const refused = f.bin(["resume", "move-me"], f.shell("codex", "old"))
    expect([refused.code, refused.json.reason]).toEqual([1, expect.stringContaining(said)])
    expect(f.bin(["takeover", "move-me", "--from", "old"], f.shell("claude", "n")).json).toMatchObject({ status: "paused", resumed: false, next: expect.stringContaining(said) })
    expect(f.bin(["takeover", "move-me"], f.shell("claude", "n")).json).toMatchObject({ status: "paused", resumed: false })
    expect(f.run()).toMatchObject({ status: "paused", reason: stalled.reason })
  }, 60_000)

  test("a stalled goal whose contract writes the defaults out, as CLEO's generated ones do, is lifted by a take-over (T444)", () => {
    const f = project()
    writeFileSync(join(f.dir("move-me"), "goal.yaml"), `${goalText("move-me")}autonomy:\n  questions: defer\n  on_user_message: steer\n  on_interrupt: pause\n  amend: []\n  on_stall: pause\n`)
    f.start("codex", "old")
    const stalled = stall(f)
    expect(stalled.reason).toStartWith("stalled: ")
    expect(f.bin(["takeover", "move-me", "--from", "old"], f.shell("claude", "n")).json).toMatchObject({ status: "running", lifted: `paused by the engine, not by a person (${stalled.reason})` })
  }, 60_000)

  test("an owner's pause survives a damaged run.json: the repaired goal is not lifted (T433)", () => {
    const f = project()
    f.start("codex", "s")
    f.edit((run) => Object.assign(run, { status: "paused", reason: "paused by you", activeSince: null }))
    const store = new Store(f.root)
    writeFileSync(join(f.dir("move-me"), "run.json"), "{ damaged")
    const repaired = repairRunState({ store, notice: () => {} } as unknown as Parameters<typeof repairRunState>[0], "move-me", "{ damaged", [])
    expect(repaired?.reason).toStartWith("run state was repaired")
    expect(f.bin(["resume", "move-me"], f.shell("codex", "s")).code).toBe(1)
    expect(f.bin(["takeover", "move-me", "--from", "s"], f.shell("claude", "n")).json).toMatchObject({ ok: true, status: "paused", resumed: false })
    expect(f.run().status).toBe("paused")
  }, 60_000)

  test("a stall is not lifted while the owner has an open review of a changed contract (T433)", () => {
    const f = project()
    f.start("codex", "s")
    f.edit((run) => Object.assign(run, { status: "paused", reason: "stalled: no change the host could see for 3 turns", activeSince: null }))
    const run = f.run()
    const store = new Store(f.root)
    new AmendmentStore(ownerStatePath(f.root, store.roots, ".owner-amendments.json")).create({ slug: "move-me", runId: run.runId, lock: run.lock, sessionID: "s", targetSessionID: "s", nextText: goalText("move-me").replace("both files exist", "changed"), nextLock: "b".repeat(64), summary: "change" } as never)
    const taken = f.bin(["takeover", "move-me", "--from", "s"], f.shell("claude", "n"))
    expect(taken.json, taken.err).toMatchObject({ ok: true, status: "paused", resumed: false, limits: [expect.stringContaining("unresolved staged amendment")] })
    expect(f.bin(["resume", "move-me"], f.shell("claude", "n")).json.reason).toContain("unresolved staged amendment")
  }, 60_000)

  test("a turn whose Stop hook was killed before it answered is not a quiet turn (T433)", async () => {
    const f = project()
    f.start("claude", "s")
    // the hook is stopped for good right after it wrote its turn: the first write that carries the mark
    const preload = join(f.root, ".home", "kill.cjs")
    writeFileSync(preload, `const fs = require("node:fs"); const rename = fs.renameSync
fs.renameSync = (from, to) => { rename(from, to); if (String(to).endsWith("run.json") && fs.readFileSync(to, "utf8").includes('"unanswered": true')) process.kill(process.pid, "SIGKILL") }
require("node:module").syncBuiltinESMExports()`)
    const killed = () => spawnSync("node", ["--require", preload, CLI, "tick"], { cwd: f.root, env: f.shell("claude", "s"), input: JSON.stringify({ hook_event_name: "Stop", session_id: "s" }), encoding: "utf8" })
    f.stop("claude", "s")
    const turn = f.run().turn
    for (let i = 1; i <= 6; i++) {
      expect(killed().signal).toBe("SIGKILL")
      expect([f.run().status, f.run().turn, f.run().unanswered]).toEqual(["running", turn + i, true])
      expect(f.run().counters.noProgress).toBeLessThanOrEqual(2)
    }
    // answered Stops still count, so a real stall still stops the goal
    let answered = 0
    while (f.run().status === "running" && answered < 5) { f.stop("claude", "s"); answered++ }
    expect([f.run().status, f.run().unanswered, answered]).toEqual(["paused", undefined, 2])
  }, 60_000)

  test("refusals name what is wrong and write nothing", () => {
    const f = project(["one", "two"])
    writeFileSync(join(f.dir("two"), "goal.yaml"), goalText("two").replace("both files exist", "a report is sent").replace("The owner's words, kept", "Something else").replaceAll("one.txt", "three.txt").replaceAll("two.txt", "four.txt"))
    f.start("claude", "a", "one")
    f.start("codex", "b", "two")
    const before = [f.run("one"), f.run("two"), f.ledger("one"), f.ledger("two")]
    const code = (args: string[], env: Record<string, string>) => f.bin(["takeover", ...args], env).json.code
    expect(code([], f.shell("kimi", "k"))).toBe("E_TAKEOVER_AMBIGUOUS")
    expect(code(["none"], f.shell("kimi", "k"))).toBe("E_TAKEOVER_NO_GOAL")
    expect(code(["one", "--from", "x"], f.shell("kimi", "k"))).toBe("E_TAKEOVER_HOLDER_CHANGED")
    expect(code(["one", "--from", "a"], f.shell("codex", "b"))).toBe("E_TAKEOVER_SESSION_BUSY")
    expect(code(["one", "--from", "a"], f.env)).toBe("E_TAKEOVER_CALLER")
    expect(code(["one", "--from", "a", "--harness", "codex"], f.env)).toBe("E_TAKEOVER_CALLER")
    expect(code(["one", "--from", "a"], { ...f.env, CODEX_THREAD_ID: "c", CLAUDE_CODE_SESSION_ID: "d" })).toBe("E_TAKEOVER_CALLER")
    expect(code(["one", "--force"], f.shell("kimi", "k"))).toBe("E_USAGE")
    expect([f.run("one"), f.run("two"), f.ledger("one"), f.ledger("two")]).toEqual(before as never)
    f.edit((run) => Object.assign(run, { status: "complete" }), "one")
    expect(code(["one", "--from", "a"], f.shell("kimi", "k"))).toBe("E_TAKEOVER_FINISHED")
  }, 120_000)

  test("OpenCode keeps a goal while its process lives, and gives it up once that is gone", async () => {
    const f = project()
    f.start("claude", "old")
    const server = spawn("sleep", ["60"])
    const opencode = (pid: number) => f.edit((run) => Object.assign(run, { harness: { name: "opencode", version: null, capabilities: null }, bound: undefined, writtenBy: { pid, startedAt: 0, sessionID: "old" } }))
    opencode(server.pid!)
    expect(f.bin(["takeover", "move-me", "--from", "old"], f.shell("codex", "new")).json.code).toBe("E_TAKEOVER_OPENCODE")
    server.kill("SIGKILL")
    await new Promise((done) => server.once("exit", done))
    const taken = f.bin(["takeover", "move-me", "--from", "old"], f.shell("codex", "new"))
    expect(taken.code, taken.err).toBe(0)
    expect(f.run().bound).toMatchObject({ harness: "codex", sessionID: "new" })
  }, 60_000)

  test("two sessions that take the same goal over at once: one holds it, the other is refused", async () => {
    const f = project()
    f.start("claude", "old")
    const names = ["x", "y", "z"]
    const results = await Promise.all(names.map((session) => new Promise<{ code: number | null; out: string }>((done) => {
      const child = spawn("node", [CLI, "takeover", "move-me", "--from", "old"], { cwd: f.root, env: f.shell("codex", session), stdio: ["ignore", "pipe", "ignore"] })
      let out = ""
      child.stdout.on("data", (chunk) => (out += chunk))
      child.once("close", (code) => done({ code, out }))
    })))
    expect(results.filter(({ code }) => code === 0)).toHaveLength(1)
    const winner = names[results.findIndex(({ code }) => code === 0)]!
    expect(f.run().bound?.sessionID).toBe(winner)
    for (const { code, out } of results) if (code !== 0) expect(JSON.parse(out)).toMatchObject({ code: "E_TAKEOVER_HOLDER_CHANGED", holder: { sessionID: winner } })
  }, 60_000)

  test("a take-over that another one overtakes just before its write names the winner (T435)", () => {
    const f = project()
    f.start("claude", "old")
    const store = new Store(f.root)
    const writeRun = store.writeRun.bind(store)
    let overtaken = false
    store.writeRun = ((run, options) => {
      if (!overtaken) {
        overtaken = true
        // T461: a second take-over waits for this one; what can still come in between is the owner's rebind or an older version
        f.edit((run) => { run.bound = { harness: "claude", sessionID: "winner", at: Date.now() }; run.revision = (run.revision ?? 0) + 1 })
      }
      return writeRun(run, options)
    }) as typeof store.writeRun
    const lost = takeOver({ store, slug: "move-me", adapter: adapterFor("codex"), sessionID: "loser", from: "old" })
    expect(lost).toMatchObject({ ok: false, code: "E_TAKEOVER_HOLDER_CHANGED", holder: { harness: "claude", sessionID: "winner" }, reason: expect.stringContaining("winner") })
    expect(f.run().bound?.sessionID).toBe("winner")
  }, 60_000)

  test("the answer carries every criterion once, with its check (T435)", () => {
    const f = project()
    const many = Array.from({ length: 254 }, (_, i) => `  - id: C${i + 1}\n    statement: "statement number ${i + 1}, as long as a real acceptance criterion usually is, with one condition and one more"\n    check: {kind: file, path: "out/${i + 1}.txt"}\n`).join("")
    writeFileSync(join(f.dir("move-me"), "goal.yaml"), goalText("move-me").replace(/criteria:\n[\s\S]*?budget/, () => `criteria:\n${many}invariants:\n  - {id: I1, statement: the seed stays, check: {kind: file, path: .gitignore}}\nconstraints: [keep it small]\nbudget`).replace("proves: [C1, C2]", "proves: [C1]"))
    f.start("claude", "old")
    const taken = f.bin(["takeover", "move-me", "--from", "old"], f.shell("codex", "new"))
    expect(taken.code, taken.err).toBe(0)
    const { criteria, brief } = taken.json
    expect(criteria).toHaveLength(255)
    expect(criteria[253]).toEqual({ id: "C254", statement: expect.stringContaining("number 254,"), check: expect.stringContaining("out/254.txt"), status: "unknown" })
    expect(taken.out.split("statement number 254,")).toHaveLength(2)
    for (const part of ["Constraints: keep it small", 'the rows under "criteria" in this answer', "<goal_protocol>", "S1: do it (proves C1)"]) expect(brief).toContain(part)
    // what it was: the full brief beside the rows
    const contract = new Store(f.root).readContract("move-me")!
    const before = JSON.stringify({ ...taken.json, criteria: criteria.map(({ check: _check, ...row }: { check: unknown }) => row), brief: renderSystemBlock(contract.contract!, contract.lock, ".cleo/goals", { tools: false }) }).length
    expect(taken.out.length).toBeLessThan(before * (2 / 3))
  }, 60_000)
})

describe("cleo-goal export and import of one goal (T428)", () => {
  const exported = (f: ReturnType<typeof project>) => f.bin(["export", "--json", "--slug", "move-me"], f.env)

  test("the export names its run, holder, revision and the owner's words", () => {
    const f = project()
    f.start("codex", "s")
    const [goal] = exported(f).json.goals
    const run = f.run()
    expect(goal.head).toEqual({ runId: run.runId, status: "running", revision: run.revision, startedAt: run.createdAt, harness: "codex", sessionID: "s", ownerText: "The owner's words, kept: ünïcode & \"quotes\".", endedBy: null, endReason: null, damage: null, ledger: { lines: f.ledger().trim().split("\n").length, unreadable: 0, started: true }, dir: expect.stringContaining(join(".cleo", "goals", "move-me")) })
    for (const file of ["goal.yaml", "run.json", "ledger.jsonl"]) expect(Buffer.from(goal.primary[file].base64, "base64")).toEqual(readFileSync(join(f.dir("move-me"), file)))
    expect(goal.files.map((file: { path: string }) => file.path)).toContain(`evidence/${run.runId}/contract.yaml`)
  }, 60_000)

  test("the export says who ended the run", () => {
    const f = project()
    f.start("codex", "s")
    const ledger = f.ledger()
    for (const [status, line, who] of [
      ["aborted", { reason: "owner" }, "owner"],
      ["aborted", { reason: "owner", by: "owner-cli", actorSessionID: "x" }, "lead"],
      ["aborted", { reason: "session deleted" }, "session-gone"],
      ["aborted", { reason: "decider", decider: "d" }, "engine"],
      ["aborted", undefined, "unknown"],
      ["complete", undefined, "engine"],
    ] as const) {
      f.edit((run) => Object.assign(run, { status, reason: "why" }))
      writeFileSync(join(f.dir("move-me"), "ledger.jsonl"), ledger + (line ? `${JSON.stringify({ t: 1, type: "aborted", ...line })}\n` : ""))
      expect(exported(f).json.goals[0].head, who).toMatchObject({ status, endedBy: who, endReason: "why" })
    }
  }, 60_000)

  test("an export taken while the goal is written to never holds half a change", async () => {
    const f = project()
    f.start("codex", "s")
    let writing = true
    const seen = new Set<string>()
    // The writer goes on until the exports have seen at least two notes (with a limit), so a fast writer cannot finish before a
    // second export is taken (progress needs no core since T467).
    const writer = (async () => {
      for (let n = 0; n < 400 && (n < 12 || seen.size < 2); n++) await new Promise((done) => spawn("node", [CLI, "progress", "--summary", `note ${n}`, "--session", "s"], { cwd: f.root, env: f.shell("codex", "s"), stdio: "ignore" }).once("exit", done))
      writing = false
    })()
    let revision = 0
    while (writing) {
      const out = await new Promise<string>((done) => {
        const child = spawn("node", [CLI, "export", "--json", "--slug", "move-me"], { cwd: f.root, env: f.env, stdio: ["ignore", "pipe", "ignore"] })
        let text = ""
        child.stdout.on("data", (chunk) => (text += chunk))
        child.once("close", () => done(text))
      })
      const [goal] = JSON.parse(out).goals
      const text = (file: string) => Buffer.from(goal.primary[file].base64, "base64").toString("utf8")
      const [run, ledger] = [JSON.parse(text("run.json")), text("ledger.jsonl").trim().split("\n").map((line) => JSON.parse(line))]
      expect(goal.files.filter((file: { path: string }) => file.path.endsWith(".tmp"))).toEqual([])
      expect(run.revision).toBeGreaterThanOrEqual(revision)
      revision = run.revision
      if (run.progress) {
        expect(ledger.findLast((line) => line.type === "progress")).toMatchObject({ note: run.progress.note })
        seen.add(run.progress.note)
      }
    }
    await writer
    expect(seen.size).toBeGreaterThan(1)
  }, 120_000)

  test("an import refuses to put an older copy over newer work, and a damaged or foreign one at all", () => {
    const f = project()
    f.start("codex", "s")
    const old = exported(f).out
    expect(f.bin(["import", "-"], f.env, old).json.goals[0].result).toBe("same")
    f.bin(["progress", "--summary", "newer", "--session", "s"], f.shell("codex", "s"))
    const newest = exported(f).out
    const refused = f.bin(["import", "-"], f.env, old)
    expect([refused.code, refused.json.code]).toEqual([1, "E_IMPORT_NEWER"])
    expect(exported(f).out).toBe(newest)
    // a ledger line that no run.json revision shows is work too
    writeFileSync(join(f.dir("move-me"), "ledger.jsonl"), `${f.ledger()}{"t":1,"type":"note"}\n`)
    expect(f.bin(["import", "-"], f.env, newest).json.code).toBe("E_IMPORT_NEWER")

    const change = (edit: (bundle: any) => void) => {
      const bundle = JSON.parse(newest)
      edit(bundle)
      return f.bin(["import", "-"], f.env, JSON.stringify(bundle)).json.code
    }
    expect(change((b) => (b.goals[0].primary["run.json"].base64 = "e30="))).toBe("E_IMPORT_BUNDLE")
    expect(change((b) => (b.goals[0].files[0].path = "../../outside"))).toBe("E_IMPORT_BUNDLE")
    expect(change((b) => (b.scope.slug = null))).toBe("E_IMPORT_BUNDLE")
    expect(f.bin(["import", "-"], f.env, "{").json.code).toBe("E_IMPORT_BUNDLE")
    expect(readdirSync(join(f.root, ".cleo")).filter((name) => name.startsWith(".goal-import"))).toEqual([])
  }, 60_000)

  test("a goal with lost or older files is completed from the export, and the old folder is kept", () => {
    const f = project()
    f.start("codex", "s")
    const older = f.run()
    f.bin(["progress", "--summary", "newer", "--session", "s"], f.shell("codex", "s"))
    const newest = exported(f).out
    // the evidence and half the ledger are gone, and run.json is an earlier one
    rmSync(join(f.dir("move-me"), "evidence"), { recursive: true })
    writeFileSync(join(f.dir("move-me"), "run.json"), JSON.stringify(older))
    writeFileSync(join(f.dir("move-me"), "ledger.jsonl"), f.ledger().slice(0, 40))
    const restored = f.bin(["import", "-"], f.env, newest)
    expect(restored.json, restored.err).toMatchObject({ ok: true, goals: [{ result: "replaced" }] })
    expect(exported(f).json.goals).toEqual(JSON.parse(newest).goals)
    expect(JSON.parse(readFileSync(join(restored.json.goals[0].replacedTo, "run.json"), "utf8"))).toEqual(older)
    // an unreadable run.json does not stop a restore
    writeFileSync(join(f.dir("move-me"), "run.json"), "")
    expect(f.bin(["import", "-"], f.env, newest).json.goals[0].result).toBe("replaced")
    expect(f.bin(["status", "--json", "move-me"], f.env).json).toMatchObject({ status: "running", runId: older.runId })
  }, 60_000)

  test("another run or another contract in the folder is never replaced", () => {
    const f = project()
    f.start("codex", "s")
    const copy = exported(f).out
    f.edit((run) => Object.assign(run, { runId: "another", createdAt: 1, revision: 0 }))
    expect(f.bin(["import", "-"], f.env, copy).json).toMatchObject({ code: "E_IMPORT_NEWER", reason: expect.stringContaining("another run (another") })
    for (const file of ["run.json", "ledger.jsonl", "evidence"]) rmSync(join(f.dir("move-me"), file), { recursive: true })
    writeFileSync(join(f.dir("move-me"), "goal.yaml"), goalText("move-me").replace("both files exist", "something else"))
    expect(f.bin(["import", "-"], f.env, copy).json).toMatchObject({ code: "E_IMPORT_NEWER", reason: expect.stringContaining("goal.yaml") })
  }, 60_000)

  test("work in a folder without goal.yaml counts, and a linked folder is left alone", () => {
    const f = project()
    f.start("codex", "s")
    const old = exported(f).out
    f.bin(["progress", "--summary", "newer", "--session", "s"], f.shell("codex", "s"))
    rmSync(join(f.dir("move-me"), "goal.yaml"))
    const run = f.run()
    expect(f.bin(["import", "-"], f.env, old).json.code).toBe("E_IMPORT_NEWER")
    expect(f.run()).toEqual(run)
    const elsewhere = join(f.root, ".home", "real")
    renameSync(f.dir("move-me"), elsewhere)
    symlinkSync(elsewhere, f.dir("move-me"))
    expect(f.bin(["import", "-"], f.env, old).json).toMatchObject({ code: "E_IMPORT_NEWER", reason: expect.stringContaining("link") })
  }, 60_000)

  test("a write that comes in while the import works wins", () => {
    const f = project()
    f.start("codex", "s")
    const first = exported(f).out
    f.bin(["progress", "--summary", "one", "--session", "s"], f.shell("codex", "s"))
    const newest = exported(f).out
    // the folder falls back to the first state, so the import is allowed; then the goal moves on under it
    rmSync(f.dir("move-me"), { recursive: true })
    expect(importGoal(f.root, first).ok).toBe(true)
    const result = importGoal(f.root, newest, { staged: () => {
      for (let i = 0; i < 3; i++) f.bin(["progress", "--summary", `later ${i}`, "--session", "s"], f.shell("codex", "s"))
    } })
    expect(result).toMatchObject({ ok: false, code: "E_IMPORT_NEWER" })
    expect(f.run().progress?.note).toBe("later 2")
    expect(readdirSync(join(f.root, ".cleo")).filter((name) => name.startsWith(".goal-import"))).toEqual([])
  }, 60_000)

  test("an import that another one overtakes says so, at every rename, and leaves nothing behind (T436)", async () => {
    const f = project()
    f.start("codex", "s")
    const first = exported(f).out
    f.bin(["progress", "--summary", "one", "--session", "s"], f.shell("codex", "s"))
    const newest = exported(f).out
    const clear = () => rmSync(f.dir("move-me"), { recursive: true, force: true })
    const stages = () => readdirSync(join(f.root, ".cleo")).filter((name) => name.startsWith(".goal-import"))
    const other = (text: string) => () => void expect(importGoal(f.root, text).ok).toBe(true)
    // the folder is missing: the other import puts the same goal there, or a newer one
    clear()
    expect(importGoal(f.root, newest, { checked: other(newest) })).toMatchObject({ ok: true, goals: [{ result: "same" }] })
    clear()
    expect(importGoal(f.root, first, { checked: other(newest) })).toMatchObject({ ok: false, code: "E_IMPORT_NEWER", reason: expect.stringContaining("another import put") })
    expect(f.run().progress?.note).toBe("one")
    // an older folder is there: the other import moved it away, or already put the new one in place
    const older = () => { clear(); other(first)() }
    older()
    expect(importGoal(f.root, newest, { checked: clear })).toMatchObject({ ok: false, code: "E_IMPORT_RUNNING" })
    older()
    expect(importGoal(f.root, newest, { checked: other(newest) })).toMatchObject({ ok: true, goals: [{ result: "same" }] })
    expect(exported(f).json.goals).toEqual(JSON.parse(newest).goals)
    older()
    expect(importGoal(f.root, newest, { moved: other(newest) })).toMatchObject({ ok: true, goals: [{ result: "same" }] })
    expect(stages()).toEqual([])
    // real processes at once
    writeFileSync(join(f.root, ".home", "newest.json"), newest)
    for (let round = 0; round < 3; round++) {
      clear()
      const results = await Promise.all([1, 2, 3, 4].map(() => new Promise<{ ok: boolean; code?: string }>((done) => {
        const child = spawn("node", [CLI, "import", join(f.root, ".home", "newest.json")], { cwd: f.root, env: f.env, stdio: ["ignore", "pipe", "ignore"] })
        let out = ""
        child.stdout.on("data", (chunk) => (out += chunk))
        child.once("close", () => done(JSON.parse(out)))
      })))
      expect(results.map(({ ok }) => ok)).toEqual([true, true, true, true])
      expect(exported(f).json.goals).toEqual(JSON.parse(newest).goals)
      expect(stages()).toEqual([])
    }
  }, 120_000)

  test("a goal that ended and was archived does not come back as running", () => {
    const f = project()
    f.start("codex", "s")
    const live = exported(f).out
    f.edit((run) => Object.assign(run, { status: "paused", reason: "paused by you", activeSince: null }))
    const archived = f.bin(["archive", "move-me", "--abort"], f.env)
    expect(archived.code, archived.err).toBe(0)
    expect(f.bin(["import", "-"], f.env, live).json).toMatchObject({ code: "E_IMPORT_NEWER", reason: expect.stringContaining("goals-archive") })
    expect(existsSync(f.dir("move-me"))).toBe(false)
  }, 60_000)

  test("no path of an export leaves the goal folder, also not through a link", () => {
    const f = project()
    f.start("codex", "s")
    const copy = exported(f).out
    rmSync(f.dir("move-me"), { recursive: true })
    const outside = join(f.root, ".home", "outside")
    mkdirSync(outside)
    for (const files of [[{ path: "a", symlink: outside }, { path: "a/b", symlink: "x" }], [{ path: "a", symlink: outside }, { path: "A/b", symlink: "x" }], [{ path: "\u00e9", symlink: outside }, { path: "e\u0301/b", symlink: "x" }], [{ path: "/abs", symlink: "x" }], [{ path: "a/../../b", symlink: "x" }]]) {
      const bundle = JSON.parse(copy)
      bundle.goals[0].files.push(...files)
      expect(f.bin(["import", "-"], f.env, JSON.stringify(bundle)).json.code).toBe("E_IMPORT_BUNDLE")
    }
    expect(readdirSync(outside)).toEqual([])
    expect(existsSync(f.dir("move-me"))).toBe(false)
  }, 60_000)

  test("an import killed between the two renames is named by the next command and finished by the one it names", () => {
    const f = project()
    f.start("codex", "s")
    const first = exported(f).out
    f.bin(["progress", "--summary", "one", "--session", "s"], f.shell("codex", "s"))
    const newest = exported(f).out
    rmSync(f.dir("move-me"), { recursive: true })
    expect(importGoal(f.root, first).ok).toBe(true)
    writeFileSync(join(f.dir("move-me"), "evidence", "mine.txt"), "only here")
    writeFileSync(join(f.root, ".home", "newest.json"), newest)
    const script = `import { importGoal } from ${JSON.stringify(join(import.meta.dir, "../../src/cli/import.ts"))}; import { readFileSync } from "node:fs"; importGoal(process.argv[1], readFileSync(process.argv[2], "utf8"), { moved: () => process.kill(process.pid, "SIGKILL") })`
    expect(spawnSync(process.execPath, ["-e", script, f.root, join(f.root, ".home", "newest.json")]).signal).toBe("SIGKILL")
    expect(existsSync(f.dir("move-me"))).toBe(false)

    expect(f.bin(["status", "--json"], f.env).err).toContain("cleo-goal import --finish move-me")
    expect(f.bin(["takeover", "move-me"], f.shell("claude", "n")).json.reason).toContain("cleo-goal import --finish move-me")
    expect(f.bin(["import", "--finish", "move-me"], f.env).json).toMatchObject({ ok: true, goals: [{ result: "restored" }] })
    expect(exported(f).json.goals).toEqual(JSON.parse(newest).goals)
    expect(f.bin(["status", "--json"], f.env).err).not.toContain("--finish")
    expect(f.bin(["import", "--finish", "move-me"], f.env).json.code).toBe("E_IMPORT_NONE")
  }, 60_000)

  test("a stopped import that the goal has overtaken is never offered or put back", () => {
    const f = project()
    f.start("codex", "s")
    const copies = [exported(f).out]
    for (const note of ["one", "two"]) {
      f.bin(["progress", "--summary", note, "--session", "s"], f.shell("codex", "s"))
      copies.push(exported(f).out)
    }
    const at = join(f.root, ".home", "copy.json")
    const killed = (copy: string) => {
      rmSync(f.dir("move-me"), { recursive: true, force: true })
      expect(importGoal(f.root, copies[0]!).ok).toBe(true)
      writeFileSync(at, copy)
      const script = `import { importGoal } from ${JSON.stringify(join(import.meta.dir, "../../src/cli/import.ts"))}; import { readFileSync } from "node:fs"; importGoal(process.argv[1], readFileSync(process.argv[2], "utf8"), { moved: () => process.kill(process.pid, "SIGKILL") })`
      expect(spawnSync(process.execPath, ["-e", script, f.root, at]).signal).toBe("SIGKILL")
    }
    const stages = () => readdirSync(join(f.root, ".cleo")).filter((name) => name.startsWith(".goal-import-ready"))
    // two stages of one run: the newest is taken, the other is moved aside
    killed(copies[2]!)
    const newest = stages()[0]!
    renameSync(join(f.root, ".cleo", newest), join(f.root, ".home", newest))
    killed(copies[1]!)
    renameSync(join(f.root, ".home", newest), join(f.root, ".cleo", newest))
    expect(stages()).toHaveLength(2)
    expect(f.bin(["import", "--finish", "move-me"], f.env).json.ok).toBe(true)
    expect(f.run().progress?.note).toBe("two")
    expect(stages()).toEqual([])
    // the same import run again clears the stage it overtook
    killed(copies[2]!)
    expect(f.bin(["import", at], f.env).json.ok).toBe(true)
    expect(stages()).toEqual([])
    // a stage left behind by any other way stays out once the run is archived
    killed(copies[2]!)
    const stage = stages()[0]!
    renameSync(join(f.root, ".cleo", stage), join(f.root, ".home", stage))
    expect(f.bin(["import", at], f.env).json.ok).toBe(true)
    f.edit((run) => Object.assign(run, { status: "paused", reason: "paused by you", activeSince: null }))
    expect(f.bin(["archive", "move-me", "--abort"], f.env).code).toBe(0)
    renameSync(join(f.root, ".home", stage), join(f.root, ".cleo", stage))
    expect(f.bin(["status", "--json"], f.env).err).not.toContain("--finish")
    expect(f.bin(["import", "--finish", "move-me"], f.env).json).toMatchObject({ ok: false, code: "E_IMPORT_NEWER", reason: expect.stringContaining("goals-archive") })
    expect(existsSync(f.dir("move-me"))).toBe(false)
  }, 60_000)

  test("an import that is still running is not called stopped", () => {
    const f = project()
    f.start("codex", "s")
    const first = exported(f).out
    f.bin(["progress", "--summary", "one", "--session", "s"], f.shell("codex", "s"))
    const newest = exported(f).out
    rmSync(f.dir("move-me"), { recursive: true })
    importGoal(f.root, first)
    let said = ""
    let finish: { code?: string } = {}
    expect(importGoal(f.root, newest, { moved: () => {
      said = f.bin(["status", "--json"], f.env).err
      finish = f.bin(["import", "--finish", "move-me"], f.env).json
    } }).ok).toBe(true)
    expect(said).toContain("is running")
    expect(finish.code).toBe("E_IMPORT_RUNNING")
  }, 60_000)

  test("a damaged copy further on replaces a good goal only when told to", () => {
    const f = project()
    f.start("codex", "s")
    const good = exported(f).out
    f.bin(["progress", "--summary", "one", "--session", "s"], f.shell("codex", "s"))
    writeFileSync(join(f.dir("move-me"), "ledger.jsonl"), "")
    const bad = exported(f).out
    rmSync(f.dir("move-me"), { recursive: true })
    importGoal(f.root, good)
    expect(f.bin(["import", "-"], f.env, bad).json.code).toBe("E_IMPORT_DAMAGED")
    expect(exported(f).json.goals).toEqual(JSON.parse(good).goals)
    expect(f.bin(["import", "-", "--damaged"], f.env, bad).json).toMatchObject({ ok: true, goals: [{ result: "replaced" }] })
  }, 60_000)

  test("files only the replaced folder had are named", () => {
    const f = project()
    f.start("codex", "s")
    const first = exported(f).out
    f.bin(["progress", "--summary", "one", "--session", "s"], f.shell("codex", "s"))
    const newest = exported(f).out
    rmSync(f.dir("move-me"), { recursive: true })
    importGoal(f.root, first)
    writeFileSync(join(f.dir("move-me"), "evidence", "mine.txt"), "only here")
    const [goal] = f.bin(["import", "-"], f.env, newest).json.goals
    expect(goal).toMatchObject({ result: "replaced", onlyInReplaced: ["evidence/mine.txt"] })
    expect(readFileSync(join(goal.replacedTo, "evidence", "mine.txt"), "utf8")).toBe("only here")
  }, 60_000)

  test("long owner text of many lines and an amended contract travel exactly", () => {
    const f = project()
    const words = `${Array.from({ length: 200 }, (_, i) => `Line ${i}: "quoted" — ünïcode & back\\slash `).join("\n")}\n`
    const text = (outcome: string) => goalText("move-me").replace(/ {2}verbatim: .*\n/, () => `  verbatim: |\n${words.split("\n").slice(0, -1).map((line) => `    ${line}`).join("\n")}\n`).replace("both files exist", outcome)
    writeFileSync(join(f.dir("move-me"), "goal.yaml"), text("both files exist"))
    f.start("codex", "s")
    expect(exported(f).json.goals[0].head.ownerText).toBe(words)
    // an amendment: a new lock, its contract kept beside the first
    writeFileSync(join(f.dir("move-me"), "goal.yaml"), text("both files exist, amended"))
    const lock = new Store(f.root).readContract("move-me")!.lock
    f.edit((run) => Object.assign(run, { lock }))
    writeFileSync(join(f.dir("move-me"), "evidence", f.run().runId, `contract-${lock}.yaml`), text("both files exist, amended"))
    const amended = exported(f)
    rmSync(f.dir("move-me"), { recursive: true })
    expect(f.bin(["import", "-"], f.env, amended.out).json.ok).toBe(true)
    expect(exported(f).json.goals).toEqual(amended.json.goals)
    const taken = f.bin(["takeover", "move-me", "--from", "s"], f.shell("claude", "n")).json
    expect([taken.ownerText, taken.outcome]).toEqual([words, "both files exist, amended"])
  }, 60_000)

  test("a damaged goal is exported with its damage named, and never replaces a good one", () => {
    for (const [damage, says] of [
      [(dir: string) => writeFileSync(join(dir, "ledger.jsonl"), ""), "ledger.jsonl"],
      [(dir: string) => writeFileSync(join(dir, "run.json"), "{"), "run.json"],
      [(dir: string, runId: string) => { writeFileSync(join(dir, "goal.yaml"), "a: ["); rmSync(join(dir, "evidence", runId), { recursive: true }) }, "contract"],
    ] as const) {
      const f = project()
      f.start("codex", "s")
      const good = exported(f)
      expect(good.json.goals[0].head.damage).toBeNull()
      damage(f.dir("move-me"), f.run().runId)
      const bad = exported(f)
      expect(bad.code).toBe(0)
      expect(bad.json.goals[0].head.damage).toContain(says)
      rmSync(f.dir("move-me"), { recursive: true })
      expect(f.bin(["import", "-"], f.env, good.out).json.ok).toBe(true)
      expect(f.bin(["import", "-"], f.env, bad.out).json.code).toBe("E_IMPORT_NEWER")
      expect(exported(f).json.goals).toEqual(good.json.goals)
    }
  }, 60_000)
})

test("the caller is read from each harness's own shell, or named", () => {
  const who = (env: Record<string, string>, named = {}) => {
    const caller = callerOf(env, named)
    return caller.ok ? [caller.adapter.name, caller.sessionID] : caller.code
  }
  expect(who({ CLAUDE_CODE_SESSION_ID: "a" })).toEqual(["claude", "a"])
  expect(who({ CODEX_THREAD_ID: "b" })).toEqual(["codex", "b"])
  expect(who({ KIMI_CODE_SESSION_ID: "c" })).toEqual(["kimi", "c"])
  expect(who({ ANTIGRAVITY_CONVERSATION_ID: "d" })).toEqual(["antigravity", "d"])
  expect(who({ PI_CODING_AGENT: "true", PI_SESSION_ID: "e" })).toEqual(["pi", "e"])
  expect(who({ CLAUDE_CODE_SESSION_ID: "a", CODEX_THREAD_ID: "b" }, { harness: "codex" })).toEqual(["codex", "b"])
  expect(who({}, { harness: "antigravity", session: "f" })).toEqual(["antigravity", "f"])
  expect(who({ CLAUDE_CODE_SESSION_ID: "a" }, { harness: "opencode" })).toBe("E_TAKEOVER_CALLER")
})

describe("a goal and the worktrees of its project (T428)", () => {
  test("a goal in another worktree is named with the exact command, and never driven from two", () => {
    const f = project()
    f.start("codex", "a")
    const other = join(f.root, ".home", "it's a tree")
    expect(spawnSync("git", ["worktree", "add", "-q", "--detach", other], { cwd: f.root, env: f.env }).status).toBe(0)
    const inOther = (args: string[], input = "") => {
      const r = spawnSync("node", [CLI, ...args], { cwd: other, env: f.shell("claude", "b"), input, encoding: "utf8" })
      return JSON.parse(r.stdout)
    }
    // the draft is tracked by git here, so the folder exists there without a run
    const refused = inOther(["takeover", "move-me", "--from", "a"])
    expect(refused.code).toBe("E_TAKEOVER_ELSEWHERE")
    // a copy of the goal that has fallen behind is refused too
    const copy = f.bin(["export", "--json", "--slug", "move-me"], f.env).out
    expect(inOther(["import", "-"], copy).goals[0].result).not.toBe("same")
    f.bin(["progress", "--summary", "on in the first", "--session", "a"], f.shell("codex", "a"))
    expect(inOther(["takeover", "move-me", "--from", "a"]).code).toBe("E_TAKEOVER_ELSEWHERE")
    // the command it names works as printed
    const command = refused.reason.slice(refused.reason.indexOf("cleo-goal takeover")).replace("cleo-goal", `node '${CLI}'`)
    const taken = JSON.parse(spawnSync("sh", ["-c", command], { cwd: other, env: f.shell("claude", "b"), encoding: "utf8" }).stdout)
    expect(taken).toMatchObject({ ok: true, to: { harness: "claude", sessionID: "b" } })
    expect(taken.dir.endsWith(join(".cleo", "goals", "move-me"))).toBe(true)
    expect(taken.limits.join(" ")).toContain("Work in")
    expect(f.run().bound?.sessionID).toBe("b")
  }, 60_000)
})
