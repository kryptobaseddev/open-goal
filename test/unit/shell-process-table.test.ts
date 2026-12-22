import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { armNoTableWarning, NO_TABLE_WARNING_EVERY_MS, parents, strays } from "../../src/util/shell"

// T212 — the process table a timeout relies on to end what a command started.
// `ps` is not everywhere (a slim image, BusyBox), and a reader that quietly
// returned nothing there killed only the shell and said no word. It reads ps,
// then /proc, and when it can read neither it says so, once. Under churn a
// process vanishes between the listing and the read constantly; one vanished
// entry cost the whole table (the review's probe: 226 reads in 300 returned
// nothing), which left a timed-out command's children alive by the thousand.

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

  test("a process that vanished between the listing and the read costs its own row and nothing else", () => {
    const root = fakeProc([
      [1, "launchd", 0],
      [50, "sh", 1],
      [51, "sleep", 50],
    ])
    // a directory with no stat behind it, as a process leaves when it exits mid-scan
    mkdirSync(join(root, "52"))
    expect(parents({ PATH: "/nonexistent" }, root)).toEqual(
      new Map([
        [1, 0],
        [50, 1],
        [51, 50],
      ]),
    )
  })

  /** What `parents` says on stderr while `run` runs. */
  function saidDuring(run: () => void): string[] {
    const said: string[] = []
    const original = console.error
    console.error = (line: string) => void said.push(line)
    try {
      run()
    } finally {
      console.error = original
    }
    return said.filter((line) => line.includes("no process table"))
  }

  /** A directory holding only a `ps` that runs `body`, to stand on the PATH. */
  function fakePs(body: string): string {
    const bin = mkdtempSync(join(tmpdir(), "og-ps-"))
    dirs.push(bin)
    writeFileSync(join(bin, "ps"), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
    return bin
  }

  const NO_PROC = join("/nonexistent", "proc")

  // T253: "no process table could be read" said nothing of which source failed,
  // or why, and only once per process: a server that hit it once was silent
  // for good after.
  test("where neither can be read it returns nothing, and says which source failed and why", () => {
    armNoTableWarning()
    const said = saidDuring(() => expect(parents({ PATH: "/nonexistent" }, NO_PROC)).toBeUndefined())
    expect(said).toHaveLength(1)
    expect(said[0]).toContain("ps: not found on PATH")
    expect(said[0]).toContain(`${NO_PROC}: unreadable (ENOENT)`)
  })

  test("a ps that fails is named with its exit status, and one that hangs with its timeout", () => {
    armNoTableWarning()
    const failed = saidDuring(() => expect(parents({ PATH: fakePs("echo 'ps: bad option' >&2; exit 3") }, NO_PROC)).toBeUndefined())
    expect(failed[0]).toContain("ps: exit 3 (ps: bad option)")
    armNoTableWarning()
    const hung = saidDuring(() => expect(parents({ PATH: fakePs("exec /bin/sleep 5") }, NO_PROC, 300)).toBeUndefined())
    expect(hung[0]).toContain("ps: timed out after 300 ms")
  })

  test("the warning is rate-limited, not once per process: said again after the interval, with the count it did not say", () => {
    let now = 1_000_000
    armNoTableWarning(() => now)
    const said = saidDuring(() => {
      for (let i = 0; i < 3; i++) parents({ PATH: "/nonexistent" }, NO_PROC)
      now += NO_TABLE_WARNING_EVERY_MS
      parents({ PATH: "/nonexistent" }, NO_PROC)
    })
    expect(said).toHaveLength(2)
    expect(said[1]).toContain("[2 more failed read(s) since the last warning]")
    armNoTableWarning()
  })

  // T253: a shell that exits early leaves its children adopted by PID 1, where
  // no walk down from the shell finds them.
  test("strays: this group's processes adopted by PID 1, never this process, its ancestors, or another group's", () => {
    const table = new Map([
      [1, { ppid: 0, pgid: 1 }],
      [10, { ppid: 1, pgid: 10 }], // the tick's group leader, adopted when the dispatcher died: an ancestor
      [20, { ppid: 10, pgid: 10 }], // this process
      [30, { ppid: 1, pgid: 10 }], // left behind by an early-exiting shell
      [31, { ppid: 30, pgid: 10 }], // its child: not adopted, found by the walk down from 30
      [40, { ppid: 1, pgid: 40 }], // another group's orphan
      [50, { ppid: 20, pgid: 10 }], // a live child of this process
    ])
    expect(strays(table, 20)).toEqual([30])
    expect(strays(table, 99)).toEqual([])
  })

  test("the freeze that uses the table has a budget well inside the tick's write margin", async () => {
    // A freeze that overran the margin would meet the dispatcher's kill half done, and leave what it had stopped stopped for good.
    const { FREEZE_BUDGET_MS } = await import("../../src/util/shell")
    const { TICK_WRITE_MARGIN_MS } = await import("../../src/engine/tick")
    expect(FREEZE_BUDGET_MS).toBeLessThan(TICK_WRITE_MARGIN_MS / 2)
  })
})
