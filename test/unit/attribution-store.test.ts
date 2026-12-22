import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AttributionStore } from "../../src/engine/attribution-store"

// T197: the run's host record (start commit, pinned remote, audit attribution)
// lives in host storage outside the worktree and fails closed.

describe("AttributionStore (T197)", () => {
  test("a record round-trips outside the project; missing or malformed reads as none", () => {
    const data = mkdtempSync(join(tmpdir(), "ocg-data-"))
    const store = new AttributionStore("/projects/p", data)
    expect(store.dir.startsWith(join(realpathSync(data), "open-goal", "delegation"))).toBe(true)
    expect(store.read("run1")).toBeUndefined()
    expect(store.write("run1", { startCommit: "c0", attribution: { c1: { by: "s", as: "lead" } }, openTurns: ["s"], remote: "git@github.com:a/b.git" })).toBe(true)
    expect(store.read("run1")).toEqual({ startCommit: "c0", attribution: { c1: { by: "s", as: "lead" } }, openTurns: ["s"], remote: "git@github.com:a/b.git" })
    writeFileSync(join(store.dir, "runs", "run1.json"), "{not json")
    expect(store.read("run1")).toBeUndefined()
    writeFileSync(join(store.dir, "runs", "run1.json"), JSON.stringify({ attribution: {}, openTurns: [] }))
    expect(store.read("run1")).toBeUndefined()
    expect(new AttributionStore("/projects/other", data).dir).not.toBe(store.dir)
  })

  test("T264: keyed by the root's real path, so two spellings of one project share a record; a record under the old spelling still reads", () => {
    const data = mkdtempSync(join(tmpdir(), "ocg-data-"))
    const real = join(mkdtempSync(join(tmpdir(), "ocg-root-")), "p")
    mkdirSync(real)
    const link = join(mkdtempSync(join(tmpdir(), "ocg-link-")), "p")
    symlinkSync(real, link)
    const spelled = new AttributionStore(link, data)
    expect(spelled.dir).toBe(new AttributionStore(real, data).dir)
    expect(new AttributionStore(realpathSync(real), data).write("run1", { startCommit: "c0", attribution: {}, openTurns: [] })).toBe(true)
    expect(spelled.read("run1")).toEqual({ startCommit: "c0", attribution: {}, openTurns: [] })
    // A pre-T264 record, keyed by the root as the host spelled it.
    const legacy = join(spelled.home, "delegation", new Bun.CryptoHasher("sha256").update(link).digest("hex").slice(0, 16), "runs")
    mkdirSync(legacy, { recursive: true })
    writeFileSync(join(legacy, "run0.json"), JSON.stringify({ startCommit: "c9", attribution: {}, openTurns: [] }))
    expect(spelled.read("run0")).toEqual({ startCommit: "c9", attribution: {}, openTurns: [] })
  })

})
