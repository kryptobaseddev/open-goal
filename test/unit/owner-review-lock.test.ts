import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AmendmentStore, type AmendmentRequest } from "../../src/engine/amendments"
import { processStart } from "../../src/engine/lineage-store"

// T311: the owner-review store lock names its owner (pid, start time, token)
// like the lineage lock (T263), is broken only when that owner is gone (pid
// reuse included), and several processes breaking one dead lock never throw.

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const temp = () => { const root = mkdtempSync(join(tmpdir(), "ocgoal-review-lock-")); roots.push(root); return root }

/** A store whose lock can be read while it is held. */
class Probe extends AmendmentStore {
  insideLock() { return this.mutate(() => readFileSync(`${this.file}.lock`, "utf8")) }
}
const input = (who: string) => ({ sessionID: "ses_" + who, targetSessionID: "ses_" + who, slug: "demo", runId: "run_1", lock: "a", nextLock: "b", nextText: "",
  rationale: "r", title: "t", createdAt: 1, expiresAt: 0, expiryPolicy: "target", issuerPID: process.pid, question: "Amend?" }) as unknown as Omit<AmendmentRequest, "id" | "status">
const deadPid = () => Bun.spawnSync(["true"]).pid
const files = (dir: string) => readdirSync(dir).filter((name) => name.includes(".lock"))

describe("owner-review store lock (T311)", () => {
  test("records pid plus start time and a token while held, and is gone after", () => {
    const dir = temp(), file = join(dir, ".owner-amendments.json")
    const before = Date.now()
    const owner = JSON.parse(new Probe(file).insideLock())
    expect(owner.pid).toBe(process.pid)
    expect(owner.startedAt).toBeGreaterThanOrEqual(before)
    expect(owner.token).toBeString()
    expect(files(dir)).toEqual([])
  })

  test("a lock whose owner exited is broken", () => {
    const dir = temp(), file = join(dir, ".owner-amendments.json")
    writeFileSync(`${file}.lock`, JSON.stringify({ pid: deadPid(), startedAt: Date.now(), token: "gone" }))
    const store = new AmendmentStore(file)
    expect(store.create(input("a")).status).toBe("pending")
    expect(files(dir)).toEqual([])
  })

  test("a lock left by a pre-T311 writer (a bare pid) is broken when that pid exited, and kept while it lives", () => {
    const dir = temp(), file = join(dir, ".owner-amendments.json")
    writeFileSync(`${file}.lock`, String(deadPid()))
    expect(new AmendmentStore(file).create(input("a")).status).toBe("pending")
    const child = Bun.spawn(["sleep", "60"], { stdout: "ignore", stderr: "ignore" })
    try {
      writeFileSync(`${file}.lock`, String(child.pid))
      expect(() => new AmendmentStore(file).create(input("b"))).toThrow(/EEXIST/)
      expect(readFileSync(`${file}.lock`, "utf8")).toBe(String(child.pid))
    } finally { child.kill() }
  })

  test("a live owner's lock is never broken; one whose pid was reused by a newer process is", async () => {
    const dir = temp(), file = join(dir, ".owner-amendments.json")
    const child = Bun.spawn(["sleep", "60"], { stdout: "ignore", stderr: "ignore" })
    try {
      for (let i = 0; i < 100 && processStart(child.pid) === undefined; i++) await Bun.sleep(10)
      const started = processStart(child.pid)!
      expect(started).toBeNumber()
      // Taken by the live child after it started: its owner, alive.
      const live = JSON.stringify({ pid: child.pid, startedAt: Date.now(), token: "live" })
      writeFileSync(`${file}.lock`, live)
      expect(() => new AmendmentStore(file).create(input("a"))).toThrow(/EEXIST/)
      expect(readFileSync(`${file}.lock`, "utf8")).toBe(live)
      // Taken a minute before the child existed: a dead owner whose pid the child reused.
      writeFileSync(`${file}.lock`, JSON.stringify({ pid: child.pid, startedAt: started - 60000, token: "reused" }))
      expect(new AmendmentStore(file).create(input("b")).status).toBe("pending")
      expect(files(dir)).toEqual([])
    } finally { child.kill() }
  })

  test("eight processes on one dead lock: none throws (no ENOENT), none loses a record, the lock is released", async () => {
    const dir = temp()
    const script = join(dir, "writer.ts")
    writeFileSync(script, `import { AmendmentStore } from ${JSON.stringify(join(import.meta.dir, "..", "..", "src", "engine", "amendments.ts"))}
const [file, who] = process.argv.slice(2)
const store = new AmendmentStore(file)
try {
  for (let i = 0; i < 5; i++) store.create({ sessionID: "ses_" + who + "_" + i, targetSessionID: "t", slug: "demo", runId: "run_1", lock: "a", nextLock: "b", nextText: "", rationale: "r", title: "t", createdAt: 1, expiresAt: 0, expiryPolicy: "target", issuerPID: process.pid, question: "Amend?" } as any)
  process.stdout.write("ok")
} catch (error) { process.stdout.write(String(error)) }
`)
    for (let round = 0; round < 15; round++) {
      const file = join(dir, `round-${round}.json`)
      writeFileSync(`${file}.lock`, JSON.stringify({ pid: deadPid(), startedAt: 1, token: "gone" }))
      const old = (Date.now() - 60000) / 1000
      utimesSync(`${file}.lock`, old, old)
      const results = await Promise.all(Array.from({ length: 8 }, async (_, who) => {
        const proc = Bun.spawn(["bun", script, file, String(who)], { stdout: "pipe", stderr: "pipe" })
        await proc.exited
        return await new Response(proc.stdout).text()
      }))
      expect({ round, results }).toEqual({ round, results: Array.from({ length: 8 }, () => "ok") })
      expect({ round, count: new AmendmentStore(file).all().length }).toEqual({ round, count: 40 })
      expect(existsSync(`${file}.lock`)).toBe(false)
    }
    expect(readdirSync(dir).filter((name) => name.includes(".lock"))).toEqual([])
  }, 120000)
})
