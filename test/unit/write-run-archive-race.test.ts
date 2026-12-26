// T410: an archive landing between writeRun's run.json read and its mkdirSync must not resurrect a live goal folder.
import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

const CONTRACT = `schema: goal/v1\nid: demo\ntitle: Goal demo\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: f}\nbudget: {turns: 100}\n`

/** A Store that moves the live goal into the archive on the writeRun locate() that precedes mkdirSync. */
class ArchiveBeforeMkdirStore extends Store {
  private liveLocates = 0
  override locate(slug: string, options: { archived?: boolean } = {}): string {
    const path = super.locate(slug, options)
    if (!options.archived) {
      this.liveLocates++
      // Call 1 is readRunRaw's initial read; call 2 is writeRun resolving the directory just before mkdirSync.
      if (this.liveLocates === 2) this.archive(slug)
    }
    return path
  }
}

test("T410: an archive landing between writeRun's run.json read and mkdirSync refuses and leaves no live folder", () => {
  const root = mkdtempSync(join(tmpdir(), "ocg-write-race-"))
  const store = new ArchiveBeforeMkdirStore(root, undefined, { log: () => {} })
  const dir = store.dir("demo")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "goal.yaml"), CONTRACT)
  const parsed = parseContract(CONTRACT, { slug: "demo" })
  const run = initialRun(parsed.contract!, { sessionID: "s-demo", runId: "r-demo", lock: parsed.lock, now: 1000 })
  const live = { ...run, status: "running" as const }
  writeFileSync(join(dir, "run.json"), JSON.stringify(live, null, 2))

  const result = store.writeRun(live)
  expect(result.written).toBe(false)
  if (result.written) throw new Error("an archived run must not be written")
  expect(result.reason).toBe("archived")
  expect(result.journalled).toBe(true)

  // The live folder was not recreated (nor left empty), and no temp file was stranded.
  expect(existsSync(dir)).toBe(false)
  expect(existsSync(join(store.archivedPath("demo"), "run.json"))).toBe(true)
  expect(readdirSync(store.archivedPath("demo")).filter((name) => name.endsWith(".tmp"))).toEqual([])

  // The refusal was journalled as archived in the archive's ledger, beside the archived run.
  const ledger = readFileSync(join(store.archivedPath("demo"), "ledger.jsonl"), "utf8")
  expect(ledger).toContain('"type":"stale-write"')
  expect(ledger).toContain('"reason":"archived"')
  expect(ledger).toContain('"action":"archive-left-untouched"')

  // The refused write left the caller's state generation untouched.
  expect(live.revision).toBe(run.revision)
})
