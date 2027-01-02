import { afterAll, describe, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readTranscriptFrom, recordTurn } from "../../src/engine/tick-record"
import { tick, type TickStore } from "../../src/engine/tick"
import { initialRun, type RunState } from "../../src/engine/state"
import { parseContract } from "../../src/contract/parse"

// v0.7.0 - what a Stop-time observer may record. The honesty rule is the point:
// the tick records the turn, the fingerprint it can take and a claim the run
// carries; it MINES a transcript only when the payload points at a readable one;
// and it names what it could not see instead of inventing it.

const contract = parseContract(`schema: goal/v1\nid: demo\ntitle: demo\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: s\n    check: {kind: file, path: f}\n`).contract!

const state = (over: Partial<RunState> = {}): RunState => {
  const base = initialRun(contract, { sessionID: "ses_x", runId: "r1", lock: "a".repeat(64), now: 1 })
  return { ...base, turn: 2, status: "running", ...over, counters: { noProgress: 0, failures: 0, ...(over.counters ?? {}) } }
}

const transcript = (lines: unknown[]) => lines.map((l) => JSON.stringify(l)).join("\n")
/** T456: every real transcript entry says when it was written; these are written at 5 ms, after the run's start at 1 ms. */
const written = (at: number) => new Date(at).toISOString()
const toolUse = (name: string, at = 5) => ({ type: "assistant", timestamp: written(at), message: { content: [{ type: "tool_use", name }] } })
const userMsg = { type: "user", timestamp: written(5), message: { content: [{ type: "text", text: "hi" }] } }
/** A transcript given as text. */
const text = (body: string) => (_path: string, offset: number) => {
  const all = Buffer.from(body)
  return { bytes: new Uint8Array(all.subarray(offset)), from: offset, ino: 1, before: new Uint8Array(all.subarray(0, offset)), head: new Uint8Array(all.subarray(0, 4096)) }
}

describe("recording a turn at Stop time (v0.7.0)", () => {
  test("the turn increments and the fingerprint move counts as progress", async () => {
    const s = state({ turn: 2, fingerprint: "fp-A" })
    const record = await recordTurn(s, contract, { fingerprint: () => "fp-B", now: 5 })
    expect(record.turn).toBe(3)
    expect(s.turn).toBe(3)
    expect(record.changed).toBe(true)
    expect(record.progress).toBe(true)
    expect(s.counters.noProgress).toBe(0)
    expect(s.fingerprint).toBe("fp-B")
    expect(s.pending).toBeUndefined()
  })

  test("a fingerprint that did not move is not progress, and the counter advances", async () => {
    const s = state({ fingerprint: "fp-A", counters: { noProgress: 2, failures: 0 } })
    const record = await recordTurn(s, contract, { fingerprint: () => "fp-A", now: 5 })
    expect(record.changed).toBe(false)
    expect(record.progress).toBe(false)
    expect(s.counters.noProgress).toBe(3)
  })

  test("a fingerprint that cannot be taken is stated, not treated as no progress by accident", async () => {
    const s = state({ fingerprint: "fp-A" })
    const record = await recordTurn(s, contract, {
      fingerprint: () => {
        throw new Error("git unavailable")
      },
      now: 5,
    })
    expect(record.couldNotSee.join(" ")).toContain("fingerprint")
    expect(record.changed).toBe(false)
    // T268: the real fingerprint is async; a rejected one degrades the same way.
    const rejected = await recordTurn(state({ fingerprint: "fp-A" }), contract, { fingerprint: () => Promise.reject(new Error("git unavailable")), now: 5 })
    expect(rejected.couldNotSee.join(" ")).toContain("fingerprint")
    expect(rejected.changed).toBe(false)
  })

  test("a claim already on the run is honoured", async () => {
    const s = state({ claim: { at: 1, turn: 2, summary: "done", evidence: {} } })
    const record = await recordTurn(s, contract, { fingerprint: () => "fp", now: 5 })
    expect(record.claimHonoured).toBe(true)
  })

  test("a payload naming a readable transcript is MINED for tool calls and a progress call", async () => {
    const s = state()
    const body = transcript([userMsg, toolUse("shell"), toolUse("goal_progress"), toolUse("write")])
    const record = await recordTurn(s, contract, {
      fingerprint: () => "fp",
      payload: JSON.stringify({ hook_event_name: "Stop", transcript_path: "/tmp/t.jsonl" }),
      readTranscriptFrom: text(body),
      now: 5,
    })
    expect(record.mined).toMatchObject({ transcriptPath: "/tmp/t.jsonl", toolCalls: 3, ownerMessages: 1, progressCall: true })
    expect(record.progress).toBe(true) // the progress call is real progress
    expect(s.turnFacts.tools).toBe(3)
    expect(s.turnFacts.progressRecorded).toBe(true)
  })

  test("a transcript WITHOUT a progress call does not fabricate one", async () => {
    const s = state({ fingerprint: "fp", counters: { noProgress: 1, failures: 0 } })
    const record = await recordTurn(s, contract, {
      fingerprint: () => "fp",
      payload: JSON.stringify({ transcript_path: "/tmp/t.jsonl" }),
      readTranscriptFrom: text(transcript([userMsg, toolUse("shell")])),
      now: 5,
    })
    expect(record.mined).toMatchObject({ toolCalls: 1, progressCall: false })
    expect(record.progress).toBe(false)
    expect(s.counters.noProgress).toBe(2)
  })

  test("degradations are NAMED: no payload, a non-JSON payload, no transcript named, an unreadable transcript", async () => {
    const noPayload = await recordTurn(state(), contract, { fingerprint: () => "fp" })
    expect(noPayload.couldNotSee.join(" ")).toContain("no Stop payload")

    const badPayload = await recordTurn(state(), contract, { fingerprint: () => "fp", payload: "not json" })
    expect(badPayload.couldNotSee.join(" ")).toContain("not JSON")

    const noPath = await recordTurn(state(), contract, { fingerprint: () => "fp", payload: JSON.stringify({ hook_event_name: "Stop" }) })
    expect(noPath.couldNotSee.join(" ")).toContain("named no transcript")

    const unreadable = await recordTurn(state(), contract, { fingerprint: () => "fp", payload: JSON.stringify({ transcript_path: "/gone" }), readTranscriptFrom: () => undefined })
    expect(unreadable.couldNotSee.join(" ")).toContain("/gone")
    expect(unreadable.mined).toBeUndefined()

    // every degradation still recorded the turn honestly
    expect(noPayload.turn).toBe(3)
    expect(unreadable.turn).toBe(3)
  })

  test("an empty but readable transcript is stated rather than counted as work", async () => {
    const record = await recordTurn(state(), contract, { fingerprint: () => "fp", payload: JSON.stringify({ transcript_path: "/tmp/empty" }), readTranscriptFrom: text("") })
    expect(record.mined).toMatchObject({ toolCalls: 0, ownerMessages: 0 })
    expect(record.couldNotSee.join(" ")).toContain("no tool calls or messages")
  })
})

// ── The STORE half of the recording contract: absent or unreadable, the tick
// degrades honestly and says so. A thrown read would be indistinguishable from
// "no live goal" on stdout - empty output is how the harness learns it may end
// the session - so a crash here silently DROPS a run. These are the cases that
// must never throw and must never report "nothing to tick" on a guess.

const dirs: string[] = []
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

function goalProject(): string {
  const root = mkdtempSync(join(tmpdir(), "ocg-store-"))
  dirs.push(root)
  mkdirSync(join(root, ".opencode", "goals", "demo"), { recursive: true })
  return root
}

function storeOf(over: Partial<TickStore> = {}): TickStore {
  return {
    slugs: () => ["demo"],
    readRun: () => state({ turn: 3, status: "running" }),
    writeRun: () => {},
    readContract: () => ({ contract, text: "" }),
    ledger: () => {},
    evidence: () => "evidence.json",
    ...over,
  }
}

describe("the recording against an absent or unreadable store (v0.7.0)", () => {
  test("an ABSENT store - no goal project at all - prints nothing and says why", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocg-nogoals-"))
    dirs.push(root)
    const result = await tick({ root, store: storeOf() })
    expect(result.stdout).toBe("")
    expect(result.log.join(" ")).toContain("no .opencode/goals")
  })

  test("an EMPTY store prints nothing: there is genuinely no live goal", async () => {
    const result = await tick({ root: goalProject(), store: storeOf({ slugs: () => [], readRun: () => undefined }) })
    expect(result.stdout).toBe("")
    expect(result.log.join(" ")).toContain("no live goal")
  })

  test("a store that cannot be READ holds the session instead of claiming no goal", async () => {
    const result = await tick({
      root: goalProject(),
      store: storeOf({
        slugs: () => {
          throw new Error("EACCES: permission denied, scandir '.opencode/goals'")
        },
      }),
    })
    expect(JSON.parse(result.stdout)).toEqual({ final: false })
    expect(result.log.join(" ")).toContain("EACCES")
  })

  test("an unreadable RUN RECORD holds, names the slug, and does not drop the run", async () => {
    const result = await tick({
      root: goalProject(),
      store: storeOf({
        readRun: () => {
          throw new Error("EIO: i/o error, read 'run.json'")
        },
      }),
    })
    expect(JSON.parse(result.stdout)).toEqual({ final: false })
    const log = result.log.join("\n")
    expect(log).toContain("demo")
    expect(log).toContain("EIO")
  })

  test("an unreadable record beside a READABLE live run is named, and the live run still ticks", async () => {
    const live = state({ turn: 3, status: "running" })
    const result = await tick({
      root: goalProject(),
      store: storeOf({
        slugs: () => ["broken", "demo"],
        readRun: (slug) => {
          if (slug === "broken") throw new Error("EIO: i/o error")
          return live
        },
      }),
      fingerprint: () => "fp",
      now: 10,
    })
    expect(JSON.parse(result.stdout).decision).toBe("block") // the live goal kept going
    expect(result.log.join(" ")).toContain("broken")
    expect(live.turn).toBe(4) // and its turn was still recorded
  })

  test("an UNREADABLE contract holds rather than guessing what the goal is", async () => {
    const result = await tick({
      root: goalProject(),
      store: storeOf({
        readContract: () => {
          throw new Error("EACCES: permission denied, open 'goal.yaml'")
        },
      }),
    })
    expect(JSON.parse(result.stdout)).toEqual({ final: false })
    expect(result.log.join(" ")).toContain("contract")
  })

  test("a contract that cannot be PARSED holds: the store returned nothing readable", async () => {
    const result = await tick({ root: goalProject(), store: storeOf({ readContract: () => undefined }) })
    expect(JSON.parse(result.stdout)).toEqual({ final: false })
    expect(result.log.join(" ")).toContain("no readable contract")
  })

  test("every store degradation still wrote NOTHING to the run it could not read", async () => {
    const writes: string[] = []
    await tick({
      root: goalProject(),
      store: storeOf({
        readRun: () => {
          throw new Error("EIO")
        },
        writeRun: (s) => void writes.push(s.slug),
      }),
    })
    expect(writes).toEqual([]) // no fabricated state, no half-write
  })
})

// ── T270: the tick parses only the bytes appended since the run's cursor, and
// (T456) counts only what this turn added: the turns together equal a full parse.
// A same-inode rewrite that keeps both anchored 4 KB windows byte for byte is not seen (T274).

describe("incremental transcript reading (T270)", () => {
  const tdir = mkdtempSync(join(tmpdir(), "ocg-transcript-"))
  dirs.push(tdir)
  let n = 0
  const fresh = () => join(tdir, `t${n++}.jsonl`)
  const payloadFor = (path: string) => JSON.stringify({ transcript_path: path })

  // A seeded generator, so a failing split is reproducible.
  const rng = (seed: number) => () => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return seed / 2147483648
  }
  const lineKinds = [
    () => JSON.stringify(userMsg),
    () => JSON.stringify(toolUse("shell")),
    () => JSON.stringify(toolUse("goal_progress")),
    () => JSON.stringify({ role: "user", timestamp: written(5), content: [{ type: "tool", name: "écrire ✓ 日本" }] }),
    () => "{not json",
    () => "",
    () => JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "multi-byte ✓ 日本語 🚀" }] } }),
  ]
  const body = (r: () => number, lines: number) => Array.from({ length: lines }, () => lineKinds[Math.floor(r() * lineKinds.length)]!()).join("\n")

  const full = async (path: string) => (await recordTurn(state(), contract, { fingerprint: () => "fp", payload: payloadFor(path), readTranscriptFrom })).mined
  /** The incremental reader, recording what offset each read actually started at and how many bytes it returned. */
  const spy = () => {
    const reads: Array<{ offset: number; bytes: number }> = []
    const read = (p: string, offset: number, ino?: number) => {
      const got = readTranscriptFrom(p, offset, ino)
      reads.push({ offset: got?.from ?? offset, bytes: got?.bytes.length ?? -1 })
      return got
    }
    return { reads, read }
  }
  const tickOn = (s: RunState, path: string, read: (p: string, o: number, ino?: number) => ReturnType<typeof readTranscriptFrom>, now = 10) =>
    recordTurn(s, contract, { fingerprint: () => "fp", payload: payloadFor(path), readTranscriptFrom: read, now }).then((r) => r.mined)

  test("random append splits (byte-level, mid-line and mid-character) add up to a full parse and read only new bytes", async () => {
    for (let seed = 1; seed <= 40; seed++) {
      const r = rng(seed)
      const bytes = Buffer.from(body(r, 5 + Math.floor(r() * 60)) + (r() < 0.5 ? "\n" : ""))
      const path = fresh()
      writeFileSync(path, "")
      const s = state()
      const { reads, read } = spy()
      let at = 0
      const sum = { toolCalls: 0, ownerMessages: 0, progressCall: false }
      while (at < bytes.length) {
        const next = Math.min(bytes.length, at + 1 + Math.floor(r() * 400))
        appendFileSync(path, bytes.subarray(at, next))
        at = next
        const before = s.transcript?.offset ?? 0
        const mined = (await tickOn(s, path, read))!
        sum.toolCalls += mined.toolCalls
        sum.ownerMessages += mined.ownerMessages
        sum.progressCall ||= mined.progressCall
        expect({ transcriptPath: path, ...sum }).toEqual((await full(path))!)
        // one read, from the stored offset: nothing before it is re-read
        expect(reads.at(-1)!.offset).toBe(before)
        expect(reads.at(-1)!.bytes).toBe(at - before)
        // the cursor stops after a whole entry: at a line end, or at the end of the file when its last line is one
        const end = s.transcript!.offset
        expect(end === 0 || bytes[end - 1] === 10 || (end === at && bytes[end - 1] === 125)).toBe(true)
      }
      expect(reads.length).toBeGreaterThan(0)
    }
  })

  test("a TRUNCATED transcript (size below the offset) falls back to a full read", async () => {
    const path = fresh()
    writeFileSync(path, `${transcript([userMsg, toolUse("shell"), toolUse("goal_progress"), toolUse("write")])}\n`)
    const s = state()
    const { reads, read } = spy()
    await tickOn(s, path, read)
    truncateSync(path, 10) // same inode, shorter than the cursor
    appendFileSync(path, `\n${transcript([toolUse("shell", 15)])}\n`)
    expect(readFileSync(path).length).toBeLessThan(s.transcript!.offset)
    const mined = await tickOn(s, path, read, 20)
    expect(mined).toMatchObject({ toolCalls: 1, ownerMessages: 0, progressCall: false })
    expect(reads.at(-1)!.offset).toBe(0)
  })

  test("a ROTATED transcript (another inode, even a longer one) falls back to a full read", async () => {
    const path = fresh()
    writeFileSync(path, `${transcript([toolUse("goal_progress")])}\n`)
    const s = state()
    const { reads, read } = spy()
    await tickOn(s, path, read)
    const next = fresh()
    writeFileSync(next, `${transcript([userMsg, toolUse("goal_progress"), toolUse("shell", 15), toolUse("write", 15)])}\n`)
    renameSync(next, path)
    const mined = await tickOn(s, path, read, 20)
    expect(mined).toMatchObject({ toolCalls: 2, ownerMessages: 0, progressCall: false }) // what was there before the last turn is not this turn's
    expect(reads.at(-1)!.offset).toBe(0)
    expect(reads.length).toBe(2) // the inode is checked before any byte is read: no wasted read from the old offset
  })

  test("an entry written while a Stop runs is counted once, also when the next Stop names a new transcript that copies the old one (T458)", async () => {
    const old = fresh()
    // The Stop starts at 10; the agent's last call of the turn lands at 15, before the read.
    writeFileSync(old, `${transcript([toolUse("shell", 5), toolUse("write", 15)])}\n`)
    const s = state()
    expect(await tickOn(s, old, spy().read, 10)).toMatchObject({ toolCalls: 2 })
    // While that Stop still runs, after its read, one more call lands in the old transcript.
    appendFileSync(old, `${transcript([toolUse("edit", 16)])}\n`)
    // The harness rotates: the new transcript carries the old entries (with their times) and the next turn's work.
    const next = fresh()
    writeFileSync(next, `${transcript([toolUse("shell", 5), toolUse("write", 15), toolUse("edit", 16), toolUse("grep", 25)])}\n`)
    const { reads, read } = spy()
    // The late call from the old file and the new one count; the copies of 15 and 16 do not count again.
    expect(await tickOn(s, next, read, 30)).toMatchObject({ toolCalls: 2 })
    expect(reads.map((x) => x.offset)).toEqual([readFileSync(old).length - Buffer.byteLength(`${JSON.stringify(toolUse("edit", 16))}\n`), 0])
    expect(s.transcript).toMatchObject({ path: next, at: 25 })
  })

  test("calls left in an old transcript that cannot be read again at a rotation are named, not silently lost (T458)", async () => {
    const old = fresh()
    writeFileSync(old, `${transcript([toolUse("shell", 5)])}\n`)
    const s = state()
    await tickOn(s, old, spy().read, 10)
    rmSync(old)
    const next = fresh()
    writeFileSync(next, `${transcript([toolUse("grep", 25)])}\n`)
    const record = await recordTurn(s, contract, { fingerprint: () => "fp", payload: payloadFor(next), readTranscriptFrom: spy().read, now: 30 })
    expect(record.mined).toMatchObject({ toolCalls: 1 })
    expect(record.couldNotSee.join(" ")).toContain(`written to the previous transcript (${old}) after the last recorded turn`)
  })

  test("an OLD run (no cursor), a cursor missing its anchor, or one for another transcript reads from the start", async () => {
    const path = fresh()
    writeFileSync(path, `${transcript([userMsg, toolUse("goal_progress")])}\n`)
    const want = (await full(path))!
    const noAnchor = { path, ino: fs.statSync(path).ino, offset: 5 }
    for (const cursor of [undefined, { path: "/elsewhere", ino: 1, offset: 5, anchor: "x" }, noAnchor]) {
      const s = state(cursor ? { transcript: cursor } : {})
      const { reads, read } = spy()
      expect(await tickOn(s, path, read)).toEqual(want)
      // T458: a cursor for another transcript is a rotation: its old file is tried first (here it is gone: bytes -1).
      expect(reads.map((x) => x.offset)).toEqual(cursor?.path === "/elsewhere" ? [5, 0] : [0])
      // T458: `at` is the newest entry time read (5 ms), not the Stop's clock.
      expect(s.transcript).toMatchObject({ path, offset: readFileSync(path).length, anchor: expect.any(String), at: 5 })
    }
  })

  // A prefix longer than the head anchor, so only the tail anchor can tell the files apart.
  const longPrefix = `${transcript(Array.from({ length: 120 }, () => toolUse("shell")))}\n`

  test("a COPYTRUNCATE rotation that grows back past the offset falls back to a full read", async () => {
    const path = fresh()
    writeFileSync(path, `${longPrefix}${transcript([userMsg, toolUse("goal_progress")])}\n`)
    const s = state()
    const { reads, read } = spy()
    await tickOn(s, path, read)
    const ino = s.transcript!.ino
    copyFileSync(path, `${path}.1`)
    truncateSync(path, 0) // copytruncate: same inode, emptied, then written again
    appendFileSync(path, `${transcript(Array.from({ length: 200 }, () => toolUse("write", 15)))}\n`)
    expect(fs.statSync(path).ino).toBe(ino)
    expect(readFileSync(path).length).toBeGreaterThan(s.transcript!.offset)
    const mined = await tickOn(s, path, read, 20)
    expect(mined).toEqual((await full(path))!)
    expect(mined).toMatchObject({ toolCalls: 200, ownerMessages: 0, progressCall: false })
    expect(reads.at(-1)!.offset).toBe(0)
  })

  test("a same-inode truncate that REGROWS past the offset (same first 4 KB, the offset now mid-character) falls back to a full read", async () => {
    const path = fresh()
    writeFileSync(path, `${longPrefix}${transcript([userMsg, toolUse("goal_progress")])}\n`)
    const s = state()
    const { reads, read } = spy()
    await tickOn(s, path, read)
    const offset = s.transcript!.offset
    truncateSync(path, longPrefix.length)
    appendFileSync(path, `${transcript([{ type: "assistant", message: { content: [{ type: "text", text: "日本語".repeat(40) }] } }, toolUse("write", 15), userMsg])}\n`)
    expect(readFileSync(path).length).toBeGreaterThan(offset)
    expect(readFileSync(path)[offset - 1]).not.toBe(10) // an incremental read would split a line
    const mined = await tickOn(s, path, read, 20)
    expect(mined).toMatchObject({ toolCalls: 1, ownerMessages: 0, progressCall: false })
    expect(reads.at(-1)!.offset).toBe(0)
  })

  test("T274: a same-inode truncate rewritten to EXACTLY the offset's length (no new bytes) fails the anchor and is read from the start", async () => {
    const path = fresh()
    const tail = `${transcript([userMsg, toolUse("goal_progress")])}\n`
    writeFileSync(path, `${longPrefix}${tail}`)
    const s = state()
    const { reads, read } = spy()
    expect(await tickOn(s, path, read)).toMatchObject({ toolCalls: 121, ownerMessages: 1, progressCall: true })
    const { ino, offset } = s.transcript!
    truncateSync(path, longPrefix.length)
    appendFileSync(path, tail.replace("goal_progress", "goal_progresx").replaceAll(written(5), written(15))) // same length, same first 4 KB
    expect(fs.statSync(path).ino).toBe(ino)
    expect(readFileSync(path).length).toBe(offset)
    const mined = await tickOn(s, path, read, 20)
    expect(mined).toMatchObject({ toolCalls: 1, ownerMessages: 1, progressCall: false })
    expect(reads.map((r) => r.offset).slice(-2)).toEqual([offset, 0]) // the empty read from the offset, then the full one
  })

  test("a SHORT read (the file shrank after its size was taken) falls back to a full read", async () => {
    const path = fresh()
    writeFileSync(path, `${longPrefix}${transcript([userMsg, toolUse("goal_progress")])}\n`)
    const s = state()
    const { reads, read } = spy()
    await tickOn(s, path, read)
    appendFileSync(path, `${transcript([toolUse("write")])}\n`)
    const realFstat = fs.fstatSync
    // the file is truncated right after its size was taken, so the read hits its end early
    const fstat = spyOn(fs, "fstatSync").mockImplementationOnce(((fd: number) => {
      const taken = realFstat(fd)
      truncateSync(path, longPrefix.length)
      return taken
    }) as typeof fs.fstatSync)
    let mined: Awaited<ReturnType<typeof full>>
    try {
      mined = await tickOn(s, path, read, 20)
    } finally {
      fstat.mockRestore()
    }
    expect(mined).toMatchObject({ toolCalls: 0, ownerMessages: 0, progressCall: false })
    expect(reads.at(-1)!.offset).toBe(0)
    expect(s.transcript!.offset).toBe(readFileSync(path).length)

    // the reader itself, without the anchor check behind it: a short read is read again from 0
    appendFileSync(path, `${transcript([toolUse("write")])}\n`)
    const shrinkTo = readFileSync(path).length - 10
    const fstat2 = spyOn(fs, "fstatSync").mockImplementationOnce(((fd: number) => {
      const taken = realFstat(fd)
      truncateSync(path, shrinkTo)
      return taken
    }) as typeof fs.fstatSync)
    let got: ReturnType<typeof readTranscriptFrom>
    try {
      got = readTranscriptFrom(path, s.transcript!.offset, s.transcript!.ino)
    } finally {
      fstat2.mockRestore()
    }
    expect(got!.from).toBe(0)
    expect(Buffer.from(got!.bytes).equals(readFileSync(path))).toBe(true)
  })

  test("the cursor survives a tick() round-trip through the store, and the next tick reads only new bytes", async () => {
    const path = fresh()
    writeFileSync(path, `${transcript([userMsg, toolUse("shell")])}\n`)
    let saved = JSON.stringify(state({ turn: 3, status: "running" }))
    const store = storeOf({
      readRun: () => JSON.parse(saved),
      writeRun: (s) => {
        saved = JSON.stringify(s)
      },
    })
    const { reads, read } = spy()
    const root = goalProject()
    await tick({ root, store, fingerprint: () => "fp", payload: payloadFor(path), readTranscriptFrom: read, now: 10 })
    const first = JSON.parse(saved).transcript
    expect(first).toMatchObject({ path, offset: readFileSync(path).length, anchor: expect.any(String), at: 5 })
    expect(JSON.parse(saved).turnFacts.tools).toBe(1)
    appendFileSync(path, `${transcript([toolUse("goal_progress"), toolUse("write")])}\n`)
    await tick({ root, store, fingerprint: () => "fp", payload: payloadFor(path), readTranscriptFrom: read, now: 20 })
    expect(JSON.parse(saved)).toMatchObject({ transcript: { offset: readFileSync(path).length, at: 5 }, turnFacts: { tools: 2, progressRecorded: true } })
    expect(reads).toEqual([
      { offset: 0, bytes: first.offset },
      { offset: first.offset, bytes: readFileSync(path).length - first.offset },
    ])
  })

  test("a file REPLACED with one of the same size (another inode, same anchored windows) falls back to a full read", async () => {
    const path = fresh()
    // Only a middle line differs, by the same number of bytes, so the size and both anchored 4 KB windows match.
    const lines = (progress: string, at = 5) => `${longPrefix}${transcript([toolUse(progress, at)])}\n${longPrefix}`
    writeFileSync(path, lines("goal_progress"))
    const s = state()
    const { reads, read } = spy()
    expect(await tickOn(s, path, read)).toMatchObject({ toolCalls: 241, progressCall: true })
    const { ino, offset } = s.transcript!
    const next = fresh()
    writeFileSync(next, lines("goal_progresx", 15))
    renameSync(next, path)
    expect(fs.statSync(path).ino).not.toBe(ino)
    expect(readFileSync(path).length).toBe(offset)
    const mined = await tickOn(s, path, read, 20)
    expect(mined).toMatchObject({ toolCalls: 1, ownerMessages: 0, progressCall: false })
    expect(reads.map((r) => r.offset)).toEqual([0, 0]) // the inode alone sent it back to 0, in one read
    expect(s.transcript!.ino).toBe(fs.statSync(path).ino)
  })

  test("a PARTIAL trailing JSON line is not counted, and is counted once when it completes", async () => {
    const path = fresh()
    writeFileSync(path, `${transcript([userMsg, toolUse("shell")])}\n`)
    const s = state()
    const { reads, read } = spy()
    await tickOn(s, path, read)
    const offset = s.transcript!.offset
    const line = JSON.stringify(toolUse("goal_progress"))
    const cut = line.indexOf("goal_progress") + 4 // the tool's name is already on disk, the line is not complete
    appendFileSync(path, line.slice(0, cut))
    expect(await tickOn(s, path, read)).toEqual({ transcriptPath: path, toolCalls: 0, ownerMessages: 0, progressCall: false })
    expect(s.transcript).toMatchObject({ offset }) // the cursor stays at the last line end
    appendFileSync(path, `${line.slice(cut)}\n`)
    const mined = await tickOn(s, path, read)
    expect(mined).toMatchObject({ toolCalls: 1, ownerMessages: 0, progressCall: true })
    expect(reads.map((r) => r.offset)).toEqual([0, offset, offset]) // the partial line was read again from the cursor, never from 0
    expect(s.transcript!.offset).toBe(readFileSync(path).length)
  })

  test("a CRASH between the read and the store write gives the same counts on the next tick", async () => {
    const path = fresh()
    writeFileSync(path, `${transcript([userMsg, toolUse("shell")])}\n`)
    let saved = JSON.stringify(state({ turn: 3, status: "running" }))
    let crash = false
    const store = storeOf({
      readRun: () => JSON.parse(saved),
      writeRun: (s) => {
        if (crash) throw new Error("killed before run.json was written")
        saved = JSON.stringify(s)
      },
    })
    const { reads, read } = spy()
    const root = goalProject()
    const tickNow = (now: number) => tick({ root, store, fingerprint: () => "fp", payload: payloadFor(path), readTranscriptFrom: read, now })
    await tickNow(10)
    const first = JSON.parse(saved).transcript
    appendFileSync(path, `${transcript([toolUse("goal_progress"), toolUse("write"), userMsg])}\n`)
    crash = true
    for (const now of [20, 30]) await tickNow(now).catch(() => undefined) // read the new bytes, then died twice before the write
    expect(JSON.parse(saved).transcript).toEqual(first)
    crash = false
    await tickNow(40)
    expect(JSON.parse(saved)).toMatchObject({ transcript: { offset: readFileSync(path).length }, turnFacts: { tools: 2, progressRecorded: true } }) // nothing lost, nothing counted twice
    expect(reads.map((r) => r.offset)).toEqual([0, first.offset, first.offset, first.offset])
  })

  test("an unreadable transcript is stated and leaves the cursor as it was", async () => {
    const cursor = { path: "/gone", ino: 1, offset: 5, anchor: "x", at: 1 }
    const s = state({ transcript: cursor })
    const record = await recordTurn(s, contract, { fingerprint: () => "fp", payload: payloadFor("/gone"), readTranscriptFrom })
    expect(record.mined).toBeUndefined()
    expect(record.couldNotSee.join(" ")).toContain("/gone")
    expect(s.transcript).toEqual(cursor)
  })

  test("T456: a turn records its own calls, not the running total, and one old progress call does not make every later turn progress", async () => {
    const path = fresh()
    writeFileSync(path, `${transcript([userMsg, toolUse("goal_progress"), toolUse("shell")])}\n`)
    const s = state({ fingerprint: "fp" })
    const turn = async (now: number) => (await recordTurn(s, contract, { fingerprint: () => "fp", payload: payloadFor(path), readTranscriptFrom, now }))
    expect(await turn(10)).toMatchObject({ progress: true, mined: { toolCalls: 2, ownerMessages: 1, progressCall: true } })
    appendFileSync(path, `${transcript([toolUse("shell", 15)])}\n`)
    expect(await turn(20)).toMatchObject({ progress: false, mined: { toolCalls: 1, ownerMessages: 0, progressCall: false } })
    expect(s.turnFacts).toMatchObject({ tools: 1, progressRecorded: false })
    expect(s.counters.noProgress).toBe(1)
    const idle = await turn(30)
    expect(idle).toMatchObject({ progress: false, mined: { toolCalls: 0 } })
    expect(idle.couldNotSee.join(" ")).toContain("no tool calls or messages since the last recorded turn")
  })

  test("T456: the first turn after a start or a takeover counts only what was written after the binding", async () => {
    const path = fresh()
    writeFileSync(path, `${transcript([userMsg, ...Array.from({ length: 50 }, () => toolUse("goal_progress")), toolUse("shell", 1_500), toolUse("write", 1_600)])}\n`)
    const s = state({ turn: 22, bound: { harness: "claude", sessionID: "ses_new", at: 1_000 } })
    expect(await tickOn(s, path, readTranscriptFrom, 2_000)).toMatchObject({ toolCalls: 2, ownerMessages: 0, progressCall: false })
    // taken over by a session with another transcript: the cursor of the old one is no help, the later of the two times counts
    const other = fresh()
    writeFileSync(other, `${transcript([toolUse("goal_progress", 2_500), toolUse("shell", 3_500)])}\n`)
    s.bound = { harness: "claude", sessionID: "ses_third", at: 3_000 }
    expect(await tickOn(s, other, readTranscriptFrom, 4_000)).toMatchObject({ toolCalls: 1, progressCall: false })
  })

  test("T456: Claude Code's copies of messages it sent before are not counted again", async () => {
    const path = fresh()
    writeFileSync(path, `${transcript([toolUse("shell")])}\n`)
    const s = state()
    await tickOn(s, path, readTranscriptFrom)
    appendFileSync(path, `${transcript([{ type: "api-request-blob", hash: "h", message: { role: "assistant", content: [{ type: "tool_use", name: "goal_progress" }] } }, toolUse("write", 15)])}\n`)
    expect(await tickOn(s, path, readTranscriptFrom, 20)).toMatchObject({ toolCalls: 1, ownerMessages: 0, progressCall: false })
  })

  test("T456: entries that name no time are not counted on a read from the start, and that is said; after the cursor they count", async () => {
    const path = fresh()
    const untimed = { type: "assistant", message: { content: [{ type: "tool_use", name: "goal_progress" }] } }
    writeFileSync(path, `${transcript([untimed, untimed])}\n`)
    const s = state()
    const first = await recordTurn(s, contract, { fingerprint: () => "fp", payload: payloadFor(path), readTranscriptFrom, now: 10 })
    expect(first.mined).toMatchObject({ toolCalls: 0, progressCall: false })
    expect(first.couldNotSee.join(" ")).toContain("whether 2 tool calls and messages in the transcript belong to this turn")
    appendFileSync(path, `${transcript([untimed])}\n`)
    expect(await tickOn(s, path, readTranscriptFrom, 20)).toMatchObject({ toolCalls: 1, progressCall: true })
  })
})
