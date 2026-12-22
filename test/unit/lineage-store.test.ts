import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { LINEAGE_LOCK_STALE_MS, LineageStore, breakStale, lineagePath, processStart, applyLineage, lineageAtSight, lineageKey, lineageOf, sameLineage, withLineage } from "../../src/engine/lineage-store"
import { initialRun, type Handoff, type RunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"
import { shellWriteTargets, targetPaths } from "../../src/engine/write-guard"

// T214 — the lineage the engine observed. The lines of a run record that say
// who launched it and who worked it decide who may act on it as its parent,
// and the record can be written from outside OpenCode. These pin the pure
// rules: which lines are lineage, that a record read from disk carries the
// engine's lines and none of its own, the store outside the project that
// keeps them, and the guard that denies its file to every agent tool.

const YAML = `schema: goal/v1
id: demo
title: lineage demo
intent: {verbatim: pin the lineage lines}
outcome: the engine's lines are the only ones a record carries
non_goals: [other files]
criteria:
  - id: C1
    statement: marker.txt exists
    check: {kind: file, path: marker.txt}
`

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const temp = (prefix: string) => { const root = mkdtempSync(join(tmpdir(), prefix)); roots.push(root); return root }

function run(over: Partial<RunState> = {}): RunState {
  const contract = parseContract(YAML, { slug: "demo" }).contract!
  return { ...initialRun(contract, { sessionID: "ses_worker", runId: "run_1", lock: "lock", now: 1000 }), ...over }
}
const handoff = { fromSessionID: "ses_lead", toSessionID: "ses_worker" } as Handoff

describe("which lines are lineage", () => {
  test("lineageOf keeps who launched and worked the run, and nothing empty", () => {
    expect(lineageOf(run())).toEqual({ runId: "run_1", sessionID: "ses_worker" })
    expect(lineageOf(run({ parentSessionID: "ses_lead", workers: ["ses_a", "ses_b", "ses_a"], handoff }))).toEqual({
      runId: "run_1", sessionID: "ses_worker", parentSessionID: "ses_lead", workers: ["ses_a", "ses_b"], handoff,
    })
    expect(lineageOf(run({ workers: [] }))).toEqual({ runId: "run_1", sessionID: "ses_worker" })
  })

  test("applyLineage gives a record the engine's lines and none of its own; withLineage leaves the record", () => {
    const forged = run({ parentSessionID: "ses_forged", workers: ["ses_forged"], handoff: { ...handoff, toSessionID: "ses_forged" } })
    const held = applyLineage(forged, { runId: "run_1", sessionID: "ses_worker", parentSessionID: "ses_lead", workers: ["ses_worker"] })
    expect(held).toBe(forged)
    expect(forged).toMatchObject({ parentSessionID: "ses_lead", workers: ["ses_worker"], slug: "demo", status: forged.status })
    expect("handoff" in forged).toBe(false)

    const copy = withLineage(forged, undefined)
    expect(copy).not.toBe(forged)
    expect("parentSessionID" in copy).toBe(false)
    expect("workers" in copy).toBe(false)
    expect(forged.parentSessionID).toBe("ses_lead")
    expect(copy).toMatchObject({ slug: "demo", runId: "run_1" })
  })

  test("sameLineage reads workers as a set and nothing else loosely", () => {
    const a = { runId: "run_1", sessionID: "ses_worker", workers: ["ses_a", "ses_b"] }
    expect(sameLineage(a, { ...a, workers: ["ses_b", "ses_a"] })).toBe(true)
    expect(sameLineage(a, { ...a, parentSessionID: "ses_lead" })).toBe(false)
    expect(sameLineage(a, { ...a, runId: "run_2" })).toBe(false)
    expect(sameLineage(undefined, undefined)).toBe(true)
    expect(sameLineage(a, undefined)).toBe(false)
  })

  test("a project is keyed by its real path", () => {
    const root = temp("ocgoal-lineage-key-")
    expect(lineageKey(root)).toBe(realpathSync(root))
    expect(lineageKey(join(root, "not-there"))).toBe(join(root, "not-there"))
  })
})

describe("the lineage store", () => {
  const seen = (over: Partial<Parameters<LineageStore["witness"]>[1]> = {}) => ({ slug: "demo", runId: "run_1", sessionID: "ses_worker", lock: "lock", parentSessionID: "ses_lead", workers: ["ses_worker"], witnessedAt: 5000, witnessedBy: 4242, ...over })

  test("keeps what the engine witnessed by project, goal and run; an unchanged line is not written again", () => {
    const file = join(temp("ocgoal-lineage-store-"), "data", "goal-lineage.json")
    const store = new LineageStore(file)
    expect(existsSync(file)).toBe(false)
    expect(store.get("/p", "demo", "run_1")).toBeUndefined()
    expect(store.witness("/p", seen())).toBe(true)
    expect(store.get("/p", "demo", "run_1")).toEqual(seen())
    expect(store.get("/other", "demo", "run_1")).toBeUndefined()
    expect(store.get("/p", "other", "run_1")).toBeUndefined()
    expect(store.get("/p", "demo", "run_2")).toBeUndefined()
    const inode = statSync(file).ino
    // an unchanged line is held already, and the file is not written again
    expect(store.witness("/p", seen({ workers: ["ses_worker"] }))).toBe(true)
    expect(statSync(file).ino).toBe(inode)
    expect(store.witness("/p", seen({ workers: ["ses_worker", "ses_a"] }))).toBe(true)
    expect(store.get("/p", "demo", "run_1")?.workers).toEqual(["ses_worker", "ses_a"])
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")))).toEqual(["version", "projects"])
  })

  test("a torn or hand-edited entry is no entry for an engine that did not witness it; the engine that did still knows it; a change made outside is read", () => {
    const file = join(temp("ocgoal-lineage-store-"), "goal-lineage.json")
    const store = new LineageStore(file, () => {})
    store.witness("/p", seen())
    writeFileSync(file, JSON.stringify({ version: 1, projects: { "/p": { runs: { demo: { run_1: { ...seen(), workers: "ses_worker" } } }, updatedAt: 1 } } }))
    expect(new LineageStore(file).get("/p", "demo", "run_1")).toBeUndefined() // a fresh engine has nothing to fall back on
    expect(store.get("/p", "demo", "run_1")).toEqual(seen()) // the engine that witnessed it keeps its own record
    writeFileSync(file, JSON.stringify({ version: 1, projects: { "/p": { runs: { demo: { run_1: seen({ parentSessionID: "ses_other" }) } }, updatedAt: 1 } } }))
    expect(store.get("/p", "demo", "run_1")?.parentSessionID).toBe("ses_other") // a whole entry in the file is what is read
  })

  test("a file that cannot be read is moved aside, named and logged, and rebuilt from what this engine witnessed", () => {
    const dir = temp("ocgoal-lineage-store-")
    const file = join(dir, "goal-lineage.json")
    const lines: string[] = []
    const store = new LineageStore(file, (line) => lines.push(line))
    store.witness("/p", seen())
    writeFileSync(file, "{ not json")
    expect(store.get("/p", "demo", "run_1")).toEqual(seen()) // this engine still knows what it witnessed
    const aside = readdirSync(dir).find((name) => name.includes(".corrupt-"))
    expect(aside).toMatch(/^goal-lineage\.json\.corrupt-\d+$/)
    expect(readFileSync(join(dir, aside!), "utf8")).toBe("{ not json") // kept, not dropped
    expect(lines.some((line) => /could not be read; moved aside as .*\.corrupt-\d+/.test(line))).toBe(true)
    expect(JSON.parse(readFileSync(file, "utf8")).projects["/p"].runs.demo.run_1).toEqual(seen()) // the fresh file carries it
    expect(new LineageStore(file).get("/p", "demo", "run_1")).toEqual(seen())
  })

  test("a store that cannot be written is still remembered for this engine's life", () => {
    const dir = temp("ocgoal-lineage-store-")
    writeFileSync(join(dir, "missing"), "not a directory")
    const store = new LineageStore(join(dir, "missing", "goal-lineage.json"))
    expect(store.witness("/p", seen())).toBe(false)
    expect(store.get("/p", "demo", "run_1")).toEqual(seen())
    expect(store.runIdsOf("/p", "demo")).toEqual(["run_1"])
  })

  test("a file that cannot be read and cannot be moved aside is never written over", () => {
    const dir = temp("ocgoal-lineage-store-")
    const file = join(dir, "goal-lineage.json")
    writeFileSync(file, "{ not json")
    chmodSync(dir, 0o500)
    try {
      const lines: string[] = []
      const store = new LineageStore(file, (line) => lines.push(line))
      expect(store.witness("/p", seen())).toBe(false)
      expect(store.get("/p", "demo", "run_1")).toEqual(seen()) // from memory
      expect(readFileSync(file, "utf8")).toBe("{ not json") // untouched
      expect(lines.join(" ")).toMatch(/could not be moved aside/)
    } finally {
      chmodSync(dir, 0o700)
    }
  })

  test("after the rename the file is read back, and the entry is merged again once when another writer's file landed without it", () => {
    const dir = temp("ocgoal-lineage-store-")
    const file = join(dir, "goal-lineage.json")
    class Racy extends LineageStore {
      fired = 0
      protected override wrote(): void {
        // another engine's rename lands after ours, with a file that lacks our entry
        if (++this.fired === 1) writeFileSync(file, JSON.stringify({ version: 1, projects: {} }))
      }
    }
    const store = new Racy(file, () => {})
    expect(store.witness("/p", seen())).toBe(true)
    expect(store.fired).toBe(2) // written, found missing on read-back, written again
    expect(JSON.parse(readFileSync(file, "utf8")).projects["/p"].runs.demo.run_1).toEqual(seen())
  })

  test("T263: concurrent writers in separate processes, each holding the O_EXCL lock around its read-merge-write, never drop an entry", async () => {
    const dir = temp("ocgoal-lineage-lock-")
    const file = join(dir, "goal-lineage.json")
    const script = join(dir, "writer.ts")
    writeFileSync(script, `import { LineageStore } from ${JSON.stringify(join(import.meta.dir, "..", "..", "src", "engine", "lineage-store.ts"))}
const [file, who] = process.argv.slice(2)
const store = new LineageStore(file, () => {})
let kept = 0
for (let i = 0; i < 25; i++) if (store.witness("/p", { slug: "demo", runId: \`run_\${who}_\${i}\`, sessionID: "ses_" + who, witnessedAt: i, witnessedBy: process.pid })) kept++
process.stdout.write(String(kept))
`)
    const writers = Array.from({ length: 6 }, (_, who) => Bun.spawn(["bun", script, file, String(who)], { stdout: "pipe", stderr: "pipe" }))
    const kept = await Promise.all(writers.map(async (proc) => { await proc.exited; return Number(await new Response(proc.stdout).text()) }))
    expect(kept).toEqual([25, 25, 25, 25, 25, 25])
    const runs = JSON.parse(readFileSync(file, "utf8")).projects["/p"].runs.demo
    expect(Object.keys(runs).length).toBe(150) // every writer's every entry
    expect(existsSync(`${file}.lock`)).toBe(false) // released
  }, 60000)

  /** A writer in its own process: witnesses run_<who>, holding the lock `hold` ms before it publishes, and says whether another writer was inside the lock with it. */
  function writer(dir: string) {
    const script = join(dir, "held-writer.ts")
    writeFileSync(script, `import { closeSync, openSync, unlinkSync } from "node:fs"
import { LineageStore } from ${JSON.stringify(join(import.meta.dir, "..", "..", "src", "engine", "lineage-store.ts"))}
const [file, who, hold] = process.argv.slice(2)
let overlap = false
class Held extends LineageStore {
  protected override held(): void {
    const inside = file + ".inside"
    try { closeSync(openSync(inside, "wx")) } catch { overlap = true }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(hold))
    try { unlinkSync(inside) } catch {}
  }
}
const kept = new Held(file, () => {}).witness("/p", { slug: "demo", runId: "run_" + who, sessionID: "ses_" + who, witnessedAt: 1, witnessedBy: process.pid })
process.stdout.write(JSON.stringify({ kept, overlap }))
`)
    return (file: string, who: string, hold: number) => Bun.spawn(["bun", script, file, who, String(hold)], { stdout: "pipe", stderr: "pipe" })
  }
  const outcome = async (proc: ReturnType<ReturnType<typeof writer>>) => { await proc.exited; return JSON.parse(await new Response(proc.stdout).text()) as { kept: boolean; overlap: boolean } }
  /** A lock left by a writer that is gone: it names a pid that has exited, and is old. */
  const deadLock = (file: string) => {
    const gone = Bun.spawnSync(["true"]).pid
    writeFileSync(`${file}.lock`, JSON.stringify({ pid: gone, startedAt: 1, token: "gone" }))
    const old = (Date.now() - 2 * LINEAGE_LOCK_STALE_MS) / 1000
    utimesSync(`${file}.lock`, old, old)
  }

  test("T263 (review round 2): eight writers on one stale lock, each holding it 20 ms: only one breaks it, none is inside with another, none loses an entry", async () => {
    const dir = temp("ocgoal-lineage-break-")
    const spawn = writer(dir)
    for (let round = 0; round < 60; round++) {
      const file = join(dir, `round-${round}.json`)
      deadLock(file)
      const results = await Promise.all(Array.from({ length: 8 }, (_, who) => outcome(spawn(file, String(who), 20))))
      expect({ round, results }).toEqual({ round, results: Array.from({ length: 8 }, () => ({ kept: true, overlap: false })) })
      expect({ round, runs: Object.keys(JSON.parse(readFileSync(file, "utf8")).projects["/p"].runs.demo).sort() }).toEqual({ round, runs: Array.from({ length: 8 }, (_, who) => `run_${who}`).sort() })
      expect(existsSync(`${file}.lock`)).toBe(false)
    }
  }, 120000)

  test("T263 (review round 2): breakers take turns: while a live breaker holds the break, no other removes the lock; a break left by a dead breaker is cleared", () => {
    const file = join(temp("ocgoal-lineage-break-"), "goal-lineage.json")
    const lock = `${file}.lock`
    deadLock(file)
    const old = (Date.now() - 2 * LINEAGE_LOCK_STALE_MS) / 1000
    writeFileSync(`${lock}.break`, JSON.stringify({ pid: process.ppid, startedAt: Date.now(), token: "breaker" })) // a live breaker is judging it now, however long it takes
    utimesSync(`${lock}.break`, old, old)
    breakStale(lock)
    breakStale(lock)
    expect(existsSync(lock)).toBe(true)
    expect(existsSync(`${lock}.break`)).toBe(true)
    writeFileSync(`${lock}.break`, JSON.stringify({ pid: Bun.spawnSync(["true"]).pid, startedAt: 1, token: "breaker" })) // that breaker died
    breakStale(lock) // clears the dead break
    breakStale(lock) // and breaks the dead lock
    expect(existsSync(lock)).toBe(false)
    expect(existsSync(`${lock}.break`)).toBe(false)
    // a live owner's lock is never broken, however old
    writeFileSync(lock, JSON.stringify({ pid: process.ppid, startedAt: Date.now(), token: "live" }))
    utimesSync(lock, old, old)
    breakStale(lock)
    expect(existsSync(lock)).toBe(true)
  })

  test("T263 (review round 3): a lock or break whose pid now names a live process started after it was taken is left by a writer that is gone, and is broken", async () => {
    const child = Bun.spawn(["sleep", "60"], { stdout: "ignore", stderr: "ignore" })
    try {
      const started = processStart(child.pid)
      expect(typeof started).toBe("number") // read from ps
      expect(Math.abs(started! - Date.now())).toBeLessThan(10000)
      const file = join(temp("ocgoal-lineage-reuse-"), "goal-lineage.json")
      const lock = `${file}.lock`
      const named = (startedAt: number) => JSON.stringify({ pid: child.pid, startedAt, token: "t" })
      // the child's pid, recorded before the child existed: a dead owner whose pid was reused
      writeFileSync(lock, named(Date.now() - 60000))
      breakStale(lock)
      expect(existsSync(lock)).toBe(false)
      // the same live pid, recorded after it started: its owner, never broken
      writeFileSync(lock, named(Date.now()))
      breakStale(lock)
      expect(existsSync(lock)).toBe(true)
      // a break left by that dead owner is cleared, and the lock behind it, broken
      writeFileSync(lock, named(Date.now() - 60000))
      writeFileSync(`${lock}.break`, named(Date.now() - 60000))
      breakStale(lock)
      expect(existsSync(`${lock}.break`)).toBe(false)
      breakStale(lock)
      expect(existsSync(lock)).toBe(false)
      // and a writer takes the lock at once instead of waiting it out
      writeFileSync(lock, named(Date.now() - 60000))
      const begun = Date.now()
      expect(new LineageStore(file, () => {}).witness("/p", seen())).toBe(true)
      expect(Date.now() - begun).toBeLessThan(LINEAGE_LOCK_STALE_MS)
    } finally {
      child.kill()
      await child.exited
    }
  })

  test("T263 (review round 4): a breaker overtaken between its judgement and its break never removes the live lock or break that took the name", () => {
    const file = join(temp("ocgoal-lineage-overtaken-"), "goal-lineage.json")
    const lock = `${file}.lock`
    const live = (token: string) => JSON.stringify({ pid: process.ppid, startedAt: Date.now(), token })
    // The lock: judged left by a gone owner; before the break, that owner's lock is gone and a live writer holds the name.
    deadLock(file)
    breakStale(lock, (what) => { if (what === lock) writeFileSync(lock, live("w2")) })
    expect(JSON.parse(readFileSync(lock, "utf8")).token).toBe("w2")
    // The break: a gone breaker's break is judged; before it is cleared, a live breaker holds the name.
    const guard = `${lock}.break`
    writeFileSync(guard, JSON.stringify({ pid: Bun.spawnSync(["true"]).pid, startedAt: 1, token: "gone" }))
    breakStale(lock, (what) => { if (what === guard) writeFileSync(guard, live("b2")) })
    expect(JSON.parse(readFileSync(guard, "utf8")).token).toBe("b2")
    expect(JSON.parse(readFileSync(lock, "utf8")).token).toBe("w2")
    // nothing is left beside them
    expect(readdirSync(join(file, "..")).filter((name) => name.includes(".stale-"))).toEqual([])
  })

  test("T263 (review round 2): a live writer paused past the stale timeout keeps its lock; the other waits, and both entries are kept", async () => {
    const dir = temp("ocgoal-lineage-paused-")
    const spawn = writer(dir)
    const file = join(dir, "goal-lineage.json")
    const paused = spawn(file, "A", LINEAGE_LOCK_STALE_MS + 1500)
    while (!existsSync(`${file}.inside`)) await Bun.sleep(10) // A holds the lock
    const results = await Promise.all([outcome(paused), outcome(spawn(file, "B", 0))])
    expect(results).toEqual([{ kept: true, overlap: false }, { kept: true, overlap: false }])
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")).projects["/p"].runs.demo).sort()).toEqual(["run_A", "run_B"])
  }, 60000)

  test("T263: a lock that names a writer that is gone is broken; one left unnamed is broken once it is stale; the write then lands", () => {
    const dir = temp("ocgoal-lineage-lock-")
    const named = join(dir, "named.json")
    deadLock(named)
    expect(new LineageStore(named, () => {}).witness("/p", seen())).toBe(true)
    expect(existsSync(`${named}.lock`)).toBe(false)
    expect(readdirSync(dir).filter((name) => name.endsWith(".break"))).toEqual([])
    const file = join(dir, "goal-lineage.json")
    writeFileSync(`${file}.lock`, "")
    const old = (Date.now() - 2 * LINEAGE_LOCK_STALE_MS) / 1000
    utimesSync(`${file}.lock`, old, old)
    const store = new LineageStore(file, () => {})
    const started = Date.now()
    expect(store.witness("/p", seen())).toBe(true)
    expect(Date.now() - started).toBeLessThan(LINEAGE_LOCK_STALE_MS)
    expect(JSON.parse(readFileSync(file, "utf8")).projects["/p"].runs.demo.run_1).toEqual(seen())
    expect(existsSync(`${file}.lock`)).toBe(false)
  })

  test("T263: a valid file of a version this engine does not know is left as it is, logged, and not written; a later good read lets it write again", () => {
    const dir = temp("ocgoal-lineage-store-")
    const file = join(dir, "goal-lineage.json")
    const newer = `${JSON.stringify({ version: 2, projects: { "/q": { kept: "by a newer engine" } } })}\n`
    writeFileSync(file, newer)
    const lines: string[] = []
    const store = new LineageStore(file, (line) => lines.push(line))
    expect(store.witness("/p", seen())).toBe(false)
    expect(store.witness("/p", seen({ workers: ["ses_worker", "ses_a"] }))).toBe(false)
    expect(readFileSync(file, "utf8")).toBe(newer) // read only: never written over
    expect(readdirSync(dir).filter((name) => name.includes(".corrupt-"))).toEqual([]) // and not moved aside
    expect(lines.filter((line) => /is version 2, which this engine does not know; it is left as it is and not written/.test(line))).toHaveLength(1) // logged once for that file
    expect(store.get("/p", "demo", "run_1")).toEqual(seen({ workers: ["ses_worker", "ses_a"] })) // this engine still knows what it witnessed
    writeFileSync(file, JSON.stringify({ version: 1, projects: {} }))
    expect(store.witness("/p", seen())).toBe(true)
    expect(JSON.parse(readFileSync(file, "utf8")).projects["/p"].runs.demo.run_1).toEqual(seen())
  })

  test("T263: a file that could not be moved aside stops writes only until a later good read", () => {
    const dir = temp("ocgoal-lineage-store-")
    const file = join(dir, "goal-lineage.json")
    writeFileSync(file, "{ not json")
    chmodSync(dir, 0o500)
    const store = new LineageStore(file, () => {})
    try {
      expect(store.get("/p", "demo", "run_1")).toBeUndefined() // read while it cannot be moved aside
      expect(store.witness("/p", seen())).toBe(false)
    } finally {
      chmodSync(dir, 0o700)
    }
    expect(store.witness("/p", seen())).toBe(false) // the same unreadable file: still not written over
    expect(readFileSync(file, "utf8")).toBe("{ not json")
    writeFileSync(file, JSON.stringify({ version: 1, projects: {} }))
    expect(store.witness("/p", seen())).toBe(true)
    expect(JSON.parse(readFileSync(file, "utf8")).projects["/p"].runs.demo.run_1).toEqual(seen())
  })

  test("the returned entry is a copy: what the engine does with it never edits the cache", () => {
    const store = new LineageStore(join(temp("ocgoal-lineage-store-"), "goal-lineage.json"))
    store.witness("/p", seen({ handoff }))
    const first = store.get("/p", "demo", "run_1")!
    first.handoff!.toSessionID = "ses_forged"
    first.parentSessionID = "ses_forged"
    expect(store.get("/p", "demo", "run_1")).toEqual(seen({ handoff }))
  })

  test("the file lives beside the goal registry, an environment variable moves it, and covers names it however a tool spelled it", () => {
    expect(lineagePath({ HOME: process.env.HOME })).toBe(join(homedir(), ".local", "share", "opencode", "goal-lineage.json"))
    // T273: in OpenCode's data directory, which XDG_DATA_HOME moves, as it moves the goal host's own store
    expect(lineagePath({ XDG_DATA_HOME: "/xdg/data" })).toBe("/xdg/data/opencode/goal-lineage.json")
    // restored, never deleted: every bin a later test in this run spawns inherits this process's environment (test/isolate.ts)
    const moved = join(temp("ocgoal-lineage-store-"), "lineage.json")
    const before = { lineage: process.env.OCGOAL_LINEAGE, xdg: process.env.XDG_DATA_HOME }
    try {
      delete process.env.OCGOAL_LINEAGE
      process.env.XDG_DATA_HOME = "/xdg/data"
      expect(new LineageStore().path).toBe("/xdg/data/opencode/goal-lineage.json")
      process.env.OCGOAL_LINEAGE = moved
      expect(new LineageStore().path).toBe(moved)
    } finally {
      if (before.lineage === undefined) delete process.env.OCGOAL_LINEAGE
      else process.env.OCGOAL_LINEAGE = before.lineage
      if (before.xdg === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = before.xdg
    }
    const store = new LineageStore(join(process.env.HOME ?? "", ".local", "share", "opencode", "goal-lineage.json"))
    expect(store.covers(store.path)).toBe(true)
    expect(store.covers("~/.local/share/opencode/goal-lineage.json")).toBe(true)
    expect(store.covers(`${store.path}.tmp`)).toBe(false)
    expect(store.covers(".local/share/opencode/goal-lineage.json")).toBe(false)
  })
})

describe("first sight", () => {
  const file = () => join(temp("ocgoal-lineage-sight-"), "goal-lineage.json")

  test("adopts the record's own lines as witnessed and writes the store; it is not a first sight again, and the store then rules", () => {
    const store = new LineageStore(file())
    const record = run({ parentSessionID: "ses_lead", workers: ["ses_worker"], handoff })
    expect(store.get("/p", "demo", "run_1")).toBeUndefined()
    expect(lineageAtSight(store, "/p", record, 5000, 4242)).toEqual({ lineage: { runId: "run_1", sessionID: "ses_worker", parentSessionID: "ses_lead", workers: ["ses_worker"], handoff }, adopted: true, kept: true })
    expect(store.get("/p", "demo", "run_1")).toEqual({ slug: "demo", runId: "run_1", sessionID: "ses_worker", lock: "lock", parentSessionID: "ses_lead", workers: ["ses_worker"], handoff, witnessedAt: 5000, witnessedBy: 4242 })
    // the record edited afterwards, a parent written into it from outside
    const edited = run({ parentSessionID: "ses_forged", workers: ["ses_forged"] })
    expect(lineageAtSight(store, "/p", edited, 6000, 4242)).toEqual({ lineage: { runId: "run_1", sessionID: "ses_worker", parentSessionID: "ses_lead", workers: ["ses_worker"], handoff }, adopted: false, kept: true })
    expect(store.get("/p", "demo", "run_1")?.parentSessionID).toBe("ses_lead")
  })

  test("is refused when the store already holds another run of the same goal: nothing is adopted, and that entry stays", () => {
    const store = new LineageStore(file())
    store.witness("/p", { slug: "demo", runId: "run_ghost", sessionID: "ses_ghost", lock: "ghost", witnessedAt: 1, witnessedBy: 1 })
    const record = run({ parentSessionID: "ses_lead" })
    expect(lineageAtSight(store, "/p", record, 5000, 4242)).toEqual({ lineage: undefined, adopted: false, kept: true, refused: ["run_ghost"] })
    expect(store.get("/p", "demo", "run_1")).toBeUndefined()
    expect(store.runIdsOf("/p", "demo")).toEqual(["run_ghost"])
    expect(store.get("/p", "demo", "run_ghost")?.sessionID).toBe("ses_ghost")
    // the run the store knows, and a goal it knows no run of, are as before
    expect(lineageAtSight(store, "/p", run({ runId: "run_ghost", sessionID: "ses_ghost" }), 6000, 4242)).toMatchObject({ adopted: false, kept: true })
    expect(lineageAtSight(store, "/q", record, 6000, 4242)).toMatchObject({ adopted: true, kept: true, lineage: { parentSessionID: "ses_lead" } })
  })

  test("a record with no lines gets an empty entry, so a parent added to it later is not believed", () => {
    const store = new LineageStore(file())
    expect(lineageAtSight(store, "/p", run(), 5000, 4242)).toEqual({ lineage: { runId: "run_1", sessionID: "ses_worker" }, adopted: true, kept: true })
    expect(lineageAtSight(store, "/p", run({ parentSessionID: "ses_forged" }), 6000, 4242)).toEqual({ lineage: { runId: "run_1", sessionID: "ses_worker" }, adopted: false, kept: true })
  })

  test("a store that cannot be written still adopts for this engine, and says the store did not keep it", () => {
    const dir = temp("ocgoal-lineage-sight-")
    writeFileSync(join(dir, "missing"), "not a directory")
    const store = new LineageStore(join(dir, "missing", "goal-lineage.json"))
    expect(lineageAtSight(store, "/p", run({ parentSessionID: "ses_lead" }), 5000, 4242)).toEqual({ lineage: { runId: "run_1", sessionID: "ses_worker", parentSessionID: "ses_lead" }, adopted: true, kept: false })
  })
})

describe("a record read from disk", () => {
  function project() {
    const root = temp("ocgoal-lineage-store-gate-")
    const store = new Store(root, undefined, { log: () => {} })
    const state = run()
    mkdirSync(store.dir("demo"), { recursive: true })
    writeFileSync(join(store.dir("demo"), "goal.yaml"), YAML)
    writeFileSync(join(store.dir("demo"), "run.json"), JSON.stringify({ ...state, parentSessionID: "ses_forged", workers: ["ses_forged"], handoff: { ...handoff, toSessionID: "ses_forged" } }))
    return { root, store }
  }

  test("is as written where no lineage is judged", () => {
    const { store } = project()
    expect(store.readRun("demo")).toMatchObject({ parentSessionID: "ses_forged", workers: ["ses_forged"], handoff: { toSessionID: "ses_forged" } })
  })

  test("carries the lines the engine witnessed and none of its own; a run it witnessed nowhere has none", () => {
    const { store } = project()
    store.lineageOf = (record) => (record.parentSessionID === "ses_forged" ? { runId: record.runId, sessionID: record.sessionID, parentSessionID: "ses_lead", workers: [record.sessionID], handoff } : undefined)
    expect(store.readRun("demo")).toMatchObject({ slug: "demo", runId: "run_1", parentSessionID: "ses_lead", workers: ["ses_worker"], handoff })
    store.lineageOf = () => undefined
    const bare = store.readRun("demo")!
    expect(bare).toMatchObject({ slug: "demo", runId: "run_1", sessionID: "ses_worker", status: "running" })
    expect("parentSessionID" in bare).toBe(false)
    expect("workers" in bare).toBe(false)
    expect("handoff" in bare).toBe(false)
    expect(JSON.parse(readFileSync(join(store.dir("demo"), "run.json"), "utf8")).parentSessionID).toBe("ses_forged") // the file is as it was; only the read is gated
  })
})

describe("the write guard knows the engine's own file", () => {
  const FILE = "/Users/someone/.local/share/opencode/goal-lineage.json"
  const targets = (command: string) => shellWriteTargets(command, [".opencode/goals"], [FILE])

  test("a write-shaped use of it is refused however the command spells its path", () => {
    for (const command of [
      `echo '{}' > ${FILE}`,
      `echo x >> "$HOME/.local/share/opencode/goal-lineage.json"`,
      `tee -a ~/.local/share/opencode/goal-lineage.json`,
      `rm -f ${FILE}`,
      `mv tmp.json ${FILE}`,
      `python3 -c "open('${FILE}','w').write('{}')"`,
      `node -e "require('fs').writeFileSync(process.env.HOME + '/.local/share/opencode/goal-lineage.json', '{}')"`,
      `cd ~/.local/share/opencode && echo '{}' > goal-lineage.json`,
      `sed -i '' x goal-lineage.json`,
      `cp /tmp/lineage-copy.json ${FILE}`,
      `cp -f /tmp/x ${FILE} && echo done`,
      `cp /tmp/x ${FILE} # restore`,
    ]) expect(targets(command), command).toEqual([FILE])
  })

  test("a read of it, and a write anywhere else, is not touched", () => {
    for (const command of [`cat ${FILE}`, `grep -c x ${FILE}`, `echo '{}' > run.json`, `ls ~/.local/share/opencode`, `python3 -c "print(open('${FILE}').read())"`, `echo goal-lineage.json`, `cp ${FILE} /tmp/lineage-copy.json`, `cp ${FILE} /tmp/a && cp /tmp/b /tmp/c`,
      // the name ends where the file does: a copy moved aside, or a backup, is not the store
      `rm -f ${FILE}.corrupt-1712345678901`, `echo '{}' > ${FILE}.bak`, `mv ${FILE}.corrupt-1 /tmp/`])
      expect(targets(command), command).toEqual([])
    expect(shellWriteTargets(`echo '{}' > ${FILE}`, [".opencode/goals"])).toEqual([])
  })

  test("a copy into the store's directory under its name is left to the host guard, which parses the copy family for real", () => {
    // Only a last word that is the name is matched here; test/unit/host-guard.test.ts covers that spelling by the file's real path.
    expect(targets(`cp ~/backup/goal-lineage.json ~/.local/share/opencode/`)).toEqual([])
    expect(targets(`cp -t ~/.local/share/opencode ~/backup/goal-lineage.json`)).toEqual([])
  })

  test("the edit and write tools name it by path, with or without a leading ~", () => {
    expect(targetPaths("write", { path: FILE }, [], [FILE])).toEqual([FILE])
    expect(targetPaths("edit", { path: "~/.local/share/opencode/goal-lineage.json" }, [], [FILE])).toEqual(["~/.local/share/opencode/goal-lineage.json"])
    expect(targetPaths("write", { path: "src/app.ts" }, [], [FILE])).toEqual(["src/app.ts"])
  })
})
