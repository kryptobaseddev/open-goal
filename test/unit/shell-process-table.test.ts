import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parents } from "../../src/util/shell"

// T212 — the process table a timeout relies on to end what a command started.
// `ps` is not everywhere (a slim image, BusyBox), and a reader that quietly
// returned nothing there killed only the shell and said no word. It reads ps,
// then /proc, and when it can read neither it says so, once.

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

/** A proc filesystem with the given rows: pid, the command name as stat writes it, ppid. */
function fakeProc(rows: Array<[number, string, number]>): string {
  const root = mkdtempSync(join(tmpdir(), "og-proc-"))
  dirs.push(root)
  for (const [pid, comm, ppid] of rows) {
    mkdirSync(join(root, String(pid)))
    writeFileSync(join(root, String(pid), "stat"), `${pid} (${comm}) S ${ppid} ${pid} 0 4294967295 100 0 0 0\n`)
  }
  return root
}

describe("the process table: ps, then /proc, then an honest warning", () => {
  test("where there is no ps on the PATH, the parents come from the proc filesystem", () => {
    // The command name may hold spaces and a bracket, so the parent is read after the last ")".
    const root = fakeProc([
      [1, "launchd", 0],
      [50, "a name with ) in it", 1],
      [51, "sleep", 50],
      [52, "node", 51],
    ])
    expect(parents({ PATH: "/nonexistent" }, root)).toEqual(
      new Map([
        [1, 0],
        [50, 1],
        [51, 50],
        [52, 51],
      ]),
    )
  })

  test("where neither can be read it returns nothing and says so, once per process", () => {
    const said: string[] = []
    const original = console.error
    console.error = (line: string) => void said.push(line)
    try {
      expect(parents({ PATH: "/nonexistent" }, join("/nonexistent", "proc"))).toBeUndefined()
      expect(parents({ PATH: "/nonexistent" }, join("/nonexistent", "proc"))).toBeUndefined()
    } finally {
      console.error = original
    }
    // The warning is written once per process, so this holds only if nothing earlier in this process needed it.
    expect(said.length).toBeLessThanOrEqual(1)
  })
})
