import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { existsSync } from "node:fs"
import { armNoTableWarning, killTree, MIN_VERIFY_MS, NO_TABLE_WARNING_EVERY_MS, type ProcessRow, parents, processTable, strays } from "../../src/util/shell"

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

  // T253 round 2: a frozen pid is killed up to the budget later. Killed and
  // reaped by someone else meanwhile, its pid may be another process's.
  test("killTree kills only what it froze and what is still the same process: a pid whose start time changed, or whose SIGSTOP found it gone, is never killed", () => {
    const self = 50
    const row = (ppid: number, start: string): ProcessRow => ({ ppid, pgid: 500, start })
    const before = new Map([
      [1, { ppid: 0, pgid: 1, start: "boot" }],
      [self, row(1, "s")],
      [100, row(self, "sh")],
      [101, row(100, "A")],
      [102, row(101, "B")],
      [103, row(100, "C")],
    ])
    // 101 was killed by someone else and its pid reused; 103 had exited before its SIGSTOP.
    const after = new Map([...before, [101, row(100, "Z")]])
    let reads = 0
    const sent: string[] = []
    const original = console.error
    console.error = () => {}
    try {
      killTree(
        { pid: 100, exitCode: null, signalCode: null },
        {
          self,
          read: () => (reads++ === 0 ? before : after),
          send: (pid, how) => {
            if (pid === 103 && how === "SIGSTOP") throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" })
            sent.push(`${how} ${pid}`)
          },
        },
      )
    } finally {
      console.error = original
    }
    const kills = sent.filter((line) => line.startsWith("SIGKILL"))
    // deepest first by depth, the shell last; never 101 (reused) or 103 (gone before the freeze)
    expect(kills).toEqual(["SIGKILL 102", "SIGKILL 100"])
    // 101 is resumed, not left stopped; 103 was never frozen, so it is not signalled again
    expect(sent.filter((line) => line.startsWith("SIGCONT"))).toEqual(["SIGCONT 101"])
  })

  /** Runs killTree over `tables` (one per read, the last repeated) and returns what it sent. */
  function killOver(tables: Array<Map<number, ProcessRow>>, self = 50): string[] {
    let reads = 0
    const sent: string[] = []
    const original = console.error
    console.error = () => {}
    try {
      killTree({ pid: 100, exitCode: null, signalCode: null }, { self, read: () => tables[Math.min(reads++, tables.length - 1)], send: (pid, how) => void sent.push(`${how} ${pid}`) })
    } finally {
      console.error = original
    }
    return sent
  }

  test("killTree kills several survivors deepest first by depth, and the shell last", () => {
    const row = (ppid: number, start: string): ProcessRow => ({ ppid, pgid: 500, start })
    // 100 (shell) -> 101 -> 102 -> 104, and 100 -> 103; listed shallow-first to rule out reverse listing order
    const table = new Map([
      [1, { ppid: 0, pgid: 1, start: "boot" }],
      [50, row(1, "s")],
      [100, row(50, "sh")],
      [103, row(100, "D")],
      [101, row(100, "A")],
      [102, row(101, "B")],
      [104, row(102, "C")],
    ])
    const kills = killOver([table]).filter((line) => line.startsWith("SIGKILL"))
    expect(kills.slice(0, 2)).toEqual(["SIGKILL 104", "SIGKILL 102"])
    expect(new Set(kills.slice(2, 4))).toEqual(new Set(["SIGKILL 101", "SIGKILL 103"]))
    expect(kills.at(-1)).toBe("SIGKILL 100")
    expect(kills).toHaveLength(5)
  })

  test("killTree does not kill a frozen pid whose group changed by the kill; it resumes it", () => {
    const row = (ppid: number, pgid: number, start: string): ProcessRow => ({ ppid, pgid, start })
    const before = new Map([
      [1, row(0, 1, "boot")],
      [50, row(1, 500, "s")],
      [100, row(50, 500, "sh")],
      [101, row(100, 500, "A")],
    ])
    // recorded after the stop with group 500; by the read before the kill, same start time but group 777
    const after = new Map([...before, [101, row(100, 777, "A")]])
    const sent = killOver([before, before, after])
    expect(sent.filter((line) => line.startsWith("SIGKILL"))).toEqual(["SIGKILL 100"])
    expect(sent.filter((line) => line.startsWith("SIGCONT"))).toEqual(["SIGCONT 101"])
  })

  test("killTree resumes what it froze and kills only the shell when the table cannot be read again before the kill", () => {
    const self = 50
    const table = new Map([
      [1, { ppid: 0, pgid: 1, start: "boot" }],
      [self, { ppid: 1, pgid: 500, start: "s" }],
      [100, { ppid: self, pgid: 500, start: "sh" }],
      [101, { ppid: 100, pgid: 500, start: "A" }],
    ])
    let reads = 0
    const sent: string[] = []
    const said: string[] = []
    const original = console.error
    console.error = (line: string) => void said.push(line)
    try {
      killTree({ pid: 100, exitCode: null, signalCode: null }, { self, read: () => (reads++ < 2 ? table : undefined), send: (pid, how) => void sent.push(`${how} ${pid}`) })
    } finally {
      console.error = original
    }
    // never left stopped for good: what was frozen is resumed, and only the shell is killed
    expect(sent.filter((line) => line.startsWith("SIGCONT"))).toEqual(["SIGCONT 101"])
    expect(sent.filter((line) => line.startsWith("SIGKILL"))).toEqual(["SIGKILL 100"])
    expect(said.some((line) => line.includes("resumed (SIGCONT), not killed"))).toBe(true)
  })

  // T259: a pass whose read would get less than MIN_VERIFY_MS spawned a ps
  // that could only time out; the freeze ends instead.
  test("killTree never reads the table with less than MIN_VERIFY_MS left: a freeze pass with less ends the freeze", () => {
    const self = 50
    const table = new Map([
      [1, { ppid: 0, pgid: 1, start: "boot" }],
      [self, { ppid: 1, pgid: 500, start: "s" }],
      [100, { ppid: self, pgid: 500, start: "sh" }],
      [101, { ppid: 100, pgid: 500, start: "A" }],
    ])
    const asked: number[] = []
    const sent: string[] = []
    const original = console.error
    console.error = () => {}
    try {
      killTree(
        { pid: 100, exitCode: null, signalCode: null },
        {
          self,
          read: (ms) => {
            asked.push(ms)
            // the first pass spends its read until less than MIN_VERIFY_MS of the freeze is left
            if (asked.length === 1) for (const until = Date.now() + ms - MIN_VERIFY_MS / 2; Date.now() < until; );
            return table
          },
          send: (pid, how) => void sent.push(`${how} ${pid}`),
        },
      )
    } finally {
      console.error = original
    }
    // the first pass, then the read before the kill (which has the reserve); no pass read below the minimum
    expect(asked).toHaveLength(2)
    for (const ms of asked) expect(ms).toBeGreaterThanOrEqual(MIN_VERIFY_MS)
    expect(sent.filter((line) => line.startsWith("SIGKILL"))).toEqual(["SIGKILL 101", "SIGKILL 100"])
  })

  test("killTree does not kill a frozen pid whose parent changed by the kill (not to PID 1); it resumes it", () => {
    const row = (ppid: number, start: string): ProcessRow => ({ ppid, pgid: 500, start })
    const before = new Map([
      [1, row(0, "boot")],
      [50, row(1, "s")],
      [77, { ppid: 1, pgid: 700, start: "other" }],
      [100, row(50, "sh")],
      [101, row(100, "A")],
    ])
    // same start time and group, but its parent is now 77: not proven the same process
    const after = new Map([...before, [101, row(77, "A")]])
    const sent = killOver([before, after])
    expect(sent.filter((line) => line.startsWith("SIGKILL"))).toEqual(["SIGKILL 100"])
    expect(sent.filter((line) => line.startsWith("SIGCONT"))).toEqual(["SIGCONT 101"])
  })

  test("no ps is spawned with less than MIN_VERIFY_MS left after /proc failed or timed out", () => {
    const marker = join(mkdtempSync(join(tmpdir(), "og-ps-ran-")), "ran")
    dirs.push(join(marker, ".."))
    const bin = fakePs(`: > '${marker}'; exit 3`)
    armNoTableWarning()
    const unreadable = saidDuring(() => expect(processTable({ PATH: bin }, NO_PROC, MIN_VERIFY_MS - 5)).toBeUndefined())
    expect(unreadable[0]).toContain("ms left after /proc")
    // a /proc read that ran out of time (its deadline already passed)
    const root = fakeProc([[1, "init", 0]])
    armNoTableWarning()
    const late = saidDuring(() => expect(processTable({ PATH: bin }, root, -1)).toBeUndefined())
    expect(late[0]).toContain(`${root}: not read in time`)
    expect(late[0]).toContain("ps: not run, 0 ms left after /proc")
    expect(existsSync(marker)).toBe(false)
    // with enough left, the same ps does run
    armNoTableWarning()
    saidDuring(() => processTable({ PATH: bin }, NO_PROC, 1000))
    expect(existsSync(marker)).toBe(true)
  })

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
    // ps gets what is left of the 300 ms after /proc, so the figure may be a millisecond or so under 300 (T323).
    const ms = Number(/ps: timed out after (\d+) ms/.exec(hung[0] ?? "")?.[1])
    expect(ms).toBeGreaterThanOrEqual(MIN_VERIFY_MS)
    expect(ms).toBeLessThanOrEqual(300)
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
      [1, { ppid: 0, pgid: 1, start: "" }],
      [10, { ppid: 1, pgid: 10, start: "" }], // the tick's group leader, adopted when the dispatcher died: an ancestor
      [20, { ppid: 10, pgid: 10, start: "" }], // this process
      [30, { ppid: 1, pgid: 10, start: "" }], // left behind by an early-exiting shell
      [31, { ppid: 30, pgid: 10, start: "" }], // its child: not adopted, found by the walk down from 30
      [40, { ppid: 1, pgid: 40, start: "" }], // another group's orphan
      [50, { ppid: 20, pgid: 10, start: "" }], // a live child of this process
    ])
    expect(strays(table, 20)).toEqual([30])
    expect(strays(table, 99)).toEqual([])
  })

  test("strays: never the group's leader, even when it is not on the walk up from this process", () => {
    // This process was itself re-parented to PID 1; its group's leader, started by the dispatcher, was adopted too.
    const table = new Map([
      [1, { ppid: 0, pgid: 1, start: "" }],
      [10, { ppid: 1, pgid: 10, start: "" }],
      [20, { ppid: 1, pgid: 10, start: "" }],
      [30, { ppid: 1, pgid: 10, start: "" }],
    ])
    expect(strays(table, 20)).toEqual([30])
  })

  test("strays: none when the walk up from this process breaks, as when an ancestor exited mid-read", () => {
    const table = new Map([
      [1, { ppid: 0, pgid: 1, start: "" }],
      [10, { ppid: 1, pgid: 10, start: "" }], // the group's leader
      // 15, this process's parent, exited between the listing and its read: no row
      [20, { ppid: 15, pgid: 10, start: "" }],
      [30, { ppid: 1, pgid: 10, start: "" }],
    ])
    expect(strays(table, 20)).toEqual([])
  })

  test("the proc fallback reads the group from field 5 and the start time from field 22 of stat, after the command name", () => {
    // proc(5): pid (comm) state ppid pgrp session tty_nr tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime priority nice num_threads itrealvalue starttime ...
    const root = mkdtempSync(join(tmpdir(), "og-proc-"))
    dirs.push(root)
    mkdirSync(join(root, "70"))
    writeFileSync(join(root, "70", "stat"), "70 (a (b) c) S 60 55 55 0 -1 4194304 10 0 0 0 1 2 0 0 20 0 1 0 987654 1000 200 18446744073709551615\n")
    expect(processTable({ PATH: "/nonexistent" }, root)).toEqual(new Map([[70, { ppid: 60, pgid: 55, start: "987654" }]]))
  })

  test("the freeze that uses the table has a budget well inside the tick's write margin", async () => {
    // A freeze that overran the margin would meet the dispatcher's kill half done, and leave what it had stopped stopped for good.
    const { FREEZE_BUDGET_MS } = await import("../../src/util/shell")
    const { TICK_WRITE_MARGIN_MS } = await import("../../src/engine/tick")
    expect(FREEZE_BUDGET_MS).toBeLessThan(TICK_WRITE_MARGIN_MS / 2)
  })
})
