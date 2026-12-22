import { describe, expect, test } from "bun:test"
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AttributionStore } from "../../src/server/attribution-store"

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

})
