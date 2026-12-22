// v0.7.0 - RECORDING a turn at Stop time, for a harness that is not OpenCode.
//
// The OpenCode adapter records a turn from its own event stream: the turn
// counter, the repository fingerprint, whether the agent called the progress
// tool, and whether a plan step moved. A CLI at a Stop event cannot see the
// session - so this module records ONLY what a Stop-time observer can honestly
// know, and says what it could not see:
//
//   always      the turn increment; the repository fingerprint (a move counts
//               as progress); a claim the run already carries
//   from the    a transcript the Stop payload points at, mined best-effort for
//   payload     tool calls and a progress call - OPTIONAL, and its absence is
//               never an error
//
// It never invents a tool call, a progress call or a live-check transition that
// it did not observe. Everything is written through OCG's own store afterwards,
// so records, ledger and schema stay identical to the adapter's.

import { closeSync, fstatSync, openSync, readSync } from "node:fs"
import type { Contract } from "../contract/types"
import type { RunState, TranscriptCursor } from "./state"

/** What a Stop-time observer can see, injected so the recorder is testable. */
export type RecordInputs = {
  /** The repository fingerprint now (git), or undefined when it cannot be taken. */
  fingerprint: () => string | undefined | Promise<string | undefined>
  /** The raw harness Stop payload, if the harness passed one. */
  payload?: string
  /** Read a transcript the payload points at. Absent/unreadable is fine. */
  readTranscript?: (path: string) => string | undefined
  /**
   * T270: read a transcript's bytes from `offset` to its end, with its size and
   * inode. Preferred over `readTranscript`: the run keeps a cursor, so a tick
   * parses only what was appended since the last one.
   */
  readTranscriptFrom?: (path: string, offset: number) => TranscriptBytes | undefined
  now?: number
}

/** T270: a transcript's bytes from an offset to its end, and what the file was when read. */
export type TranscriptBytes = { bytes: Uint8Array; size: number; ino: number }

/** T270: the bytes of `path` from `offset` to its end; none past the end. Undefined when it cannot be read. */
export function readTranscriptFrom(path: string, offset: number): TranscriptBytes | undefined {
  let fd: number | undefined
  try {
    fd = openSync(path, "r")
    const { size, ino } = fstatSync(fd)
    const bytes = new Uint8Array(Math.max(0, size - offset))
    let got = 0
    while (got < bytes.length) {
      const n = readSync(fd, bytes, got, bytes.length - got, offset + got)
      if (n === 0) break
      got += n
    }
    return { bytes: bytes.subarray(0, got), size, ino }
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

type Totals = Pick<TranscriptCursor, "toolCalls" | "ownerMessages" | "progressCall">

/** Add what the transcript lines in `text` hold to `totals`. */
function countLines(text: string, totals: Totals): void {
  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let entry: any
    try {
      entry = JSON.parse(trimmed)
    } catch {
      continue // a transcript line we cannot parse is skipped, not counted
    }
    const parts: any[] = Array.isArray(entry?.content) ? entry.content : Array.isArray(entry?.message?.content) ? entry.message.content : []
    if (String(entry?.type ?? entry?.role ?? entry?.message?.role ?? "") === "user") totals.ownerMessages += 1
    for (const part of parts) {
      if (part?.type !== "tool_use" && part?.type !== "tool") continue
      totals.toolCalls += 1
      if (PROGRESS_TOOLS.test(String(part?.name ?? ""))) totals.progressCall = true
    }
  }
}

const decoder = new TextDecoder()

/** A stored cursor for `path` with all its totals, or undefined (an old run, another transcript). */
function usableCursor(cursor: TranscriptCursor | undefined, path: string): TranscriptCursor | undefined {
  if (!cursor || cursor.path !== path) return undefined
  const ok = Number.isSafeInteger(cursor.offset) && cursor.offset >= 0 && Number.isFinite(cursor.ino) && Number.isSafeInteger(cursor.toolCalls) && Number.isSafeInteger(cursor.ownerMessages) && typeof cursor.progressCall === "boolean"
  return ok ? cursor : undefined
}

/**
 * T270: the transcript's totals, parsing only the bytes after the run's cursor.
 * A file that shrank or was replaced (another inode), or a cursor without its
 * totals, is read again from the start. The cursor stops at the last newline,
 * so a line still being written is counted now and read again next tick: the
 * totals always equal a full parse of the file as it is.
 */
function minedIncrementally(state: RunState, path: string, read: (path: string, offset: number) => TranscriptBytes | undefined): Totals | undefined {
  const cursor = usableCursor(state.transcript, path)
  let from = cursor?.offset ?? 0
  let got = read(path, from)
  if (got && from > 0 && (got.ino !== cursor!.ino || got.size < from)) {
    from = 0
    got = read(path, 0)
  }
  if (!got) return undefined
  const totals: Totals = from > 0 ? { toolCalls: cursor!.toolCalls, ownerMessages: cursor!.ownerMessages, progressCall: cursor!.progressCall } : { toolCalls: 0, ownerMessages: 0, progressCall: false }
  const complete = got.bytes.lastIndexOf(10) + 1
  countLines(decoder.decode(got.bytes.subarray(0, complete)), totals)
  state.transcript = { path, ino: got.ino, offset: from + complete, ...totals }
  if (complete < got.bytes.length) countLines(decoder.decode(got.bytes.subarray(complete)), totals)
  return totals
}

export type TurnRecord = {
  turn: number
  changed: boolean
  progress: boolean
  claimHonoured: boolean
  /** What the payload mining recovered, when a readable transcript was named. */
  mined?: { transcriptPath: string; toolCalls: number; ownerMessages: number; progressCall: boolean }
  /** What this observer could NOT see, named rather than assumed. */
  couldNotSee: string[]
}

/** The names a progress call may appear under in a transcript. */
const PROGRESS_TOOLS = /goal_progress|progress|goal-status/i

/**
 * Record one turn on `state` (mutating it) and return what was recorded.
 * A missing payload, transcript or fingerprint is a degradation, never an error.
 */
export async function recordTurn(state: RunState, _contract: Contract, inputs: RecordInputs): Promise<TurnRecord> {
  const couldNotSee: string[] = []
  state.turn = (state.turn ?? 0) + 1

  // The fingerprint is the only progress the observer can measure itself.
  let changed = false
  try {
    const fp = await inputs.fingerprint()
    changed = fp !== undefined && fp !== state.fingerprint
    state.fingerprint = fp
  } catch {
    couldNotSee.push("the repository fingerprint (it could not be taken)")
  }

  // A claim already on the run is honoured: it is the agent's own statement.
  const claimHonoured = Boolean(state.claim)

  // Best-effort payload mining. A harness without a transcript simply does not
  // get tool-call accounting - and that is stated, not guessed.
  let mined: TurnRecord["mined"]
  let progressCall = false
  const payload = inputs.payload?.trim()
  if (!payload) {
    couldNotSee.push("the agent's tool calls and progress call (the harness passed no Stop payload)")
  } else {
    let transcriptPath: string | undefined
    try {
      const parsed = JSON.parse(payload)
      transcriptPath = typeof parsed?.transcript_path === "string" ? parsed.transcript_path : typeof parsed?.transcriptPath === "string" ? parsed.transcriptPath : undefined
    } catch {
      couldNotSee.push("the Stop payload (it was not JSON)")
    }
    if (!transcriptPath) {
      couldNotSee.push("the agent's tool calls and progress call (the Stop payload named no transcript)")
    } else if (!inputs.readTranscript && !inputs.readTranscriptFrom) {
      couldNotSee.push("the transcript (this build cannot read one)")
    } else {
      let totals: Totals | undefined
      try {
        if (inputs.readTranscriptFrom) totals = minedIncrementally(state, transcriptPath, inputs.readTranscriptFrom)
        else {
          const text = inputs.readTranscript!(transcriptPath)
          if (text !== undefined) {
            totals = { toolCalls: 0, ownerMessages: 0, progressCall: false }
            countLines(text, totals)
          }
        }
      } catch {
        totals = undefined
      }
      if (totals === undefined) {
        couldNotSee.push(`the transcript at ${transcriptPath} (absent or unreadable)`)
      } else {
        const { toolCalls, ownerMessages } = totals
        progressCall = totals.progressCall
        mined = { transcriptPath, toolCalls, ownerMessages, progressCall }
        if (toolCalls === 0 && ownerMessages === 0) couldNotSee.push("any content in the transcript (it parsed but held no tool calls or messages)")
      }
    }
  }

  const progress = changed || progressCall
  state.counters.noProgress = progress ? 0 : (state.counters.noProgress ?? 0) + 1
  state.pending = undefined
  state.turnFacts = { tools: mined?.toolCalls ?? 0, goalCalls: progressCall ? 1 : 0, stepsChanged: false, progressRecorded: progressCall }
  state.updatedAt = inputs.now ?? Date.now()
  state.activity = { kind: "turn", since: state.updatedAt, detail: "tick" }
  return { turn: state.turn, changed, progress, claimHonoured, ...(mined ? { mined } : {}), couldNotSee }
}
