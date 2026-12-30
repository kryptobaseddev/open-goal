// Stop-time turn recording for a non-OpenCode harness, which cannot see the session: record only what a Stop observer can know.
//   always        the turn increment; the repository fingerprint (a move counts as progress); a claim or progress note on the run
//   from payload  tool calls and a progress call mined best-effort from the transcript the Stop payload points at;
//                 OPTIONAL, its absence is never an error
// Never invents a tool call, progress call or live-check transition; writes through OCG's own store, so records, ledger
// and schema match the adapter's.

import { createHash } from "node:crypto"
import { closeSync, fstatSync, openSync, readSync } from "node:fs"
import type { Contract } from "../contract/types"
import { account, type RunState, type TranscriptCursor } from "./state"
import { GitOutputOverflow } from "../util/git"

/** What a Stop-time observer can see, injected so the recorder is testable. */
export type RecordInputs = {
  /** The repository fingerprint now (git), or undefined when it cannot be taken; given the run, whose fingerprint a stored stat probe must match (T342). */
  fingerprint: (state: RunState) => FingerprintReading | Promise<FingerprintReading>
  /** The raw harness Stop payload, if the harness passed one. */
  payload?: string
  /** Read a transcript the payload points at. Absent/unreadable is fine. */
  readTranscript?: (path: string) => string | undefined
  /** Reads a transcript from `offset` to its end (`readTranscriptFrom`); preferred over `readTranscript` so a tick parses only appended bytes. */
  readTranscriptFrom?: (path: string, offset: number, ino?: number) => TranscriptBytes | undefined
  now?: number
}

/** A fingerprint, or (T346) one taken with some linked worktrees not read this turn: `partial`, and undefined when one was never read;
 *  `confirmed` when every worktree was read since the run's last progress or stall turn, so no change is a stall turn as for a full reading;
 *  `moved` when a tree read this turn changed since its last read, which is progress whatever was left unread. */
export type FingerprintReading = string | undefined | { fingerprint: string | undefined; partial: boolean; confirmed?: boolean; moved?: boolean }

/** T270: how many bytes each half of a cursor's content anchor covers. */
const ANCHOR = 4096

/** One transcript read: `bytes` from `from` to EOF; `before` and `head` are the up-to-ANCHOR bytes before `from` and at the start, for the anchor check. */
export type TranscriptBytes = { bytes: Uint8Array; from: number; ino: number; before: Uint8Array; head: Uint8Array }

/** Up to `length` bytes of `fd` at `position`; fewer when the file ends first. */
function readAt(fd: number, length: number, position: number): Uint8Array {
  const out = new Uint8Array(Math.max(0, length))
  let got = 0
  while (got < out.length) {
    const n = readSync(fd, out, got, out.length - got, position + got)
    if (n === 0) break
    got += n
  }
  return out.subarray(0, got)
}

/** Bytes of `path` from `offset` to EOF, read from 0 on another inode, a file shorter than `offset` or a short read; undefined when unreadable. */
export function readTranscriptFrom(path: string, offset: number, ino?: number): TranscriptBytes | undefined {
  let fd: number | undefined
  try {
    fd = openSync(path, "r")
    const stat = fstatSync(fd)
    let from = (ino !== undefined && stat.ino !== ino) || stat.size < offset ? 0 : offset
    let start = Math.max(0, from - ANCHOR)
    let buf = readAt(fd, stat.size - start, start)
    if (from > 0 && buf.length < stat.size - start) {
      from = start = 0
      buf = readAt(fd, fstatSync(fd).size, 0)
    }
    const head = start === 0 ? buf.subarray(0, ANCHOR) : readAt(fd, ANCHOR, 0)
    return { bytes: buf.subarray(from - start), from, ino: stat.ino, before: buf.subarray(0, from - start), head }
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** A cursor's content anchor at `offset`: sha256 of the first min(ANCHOR, offset) bytes, then of as many bytes ending at `offset`. */
function anchorAt(head: Uint8Array, offset: number, ...tail: Uint8Array[]): string {
  const hash = createHash("sha256").update(head.subarray(0, Math.min(ANCHOR, offset)))
  let skip = tail.reduce((n, part) => n + part.length, 0) - Math.min(ANCHOR, offset)
  for (const part of tail) {
    hash.update(part.subarray(Math.min(part.length, Math.max(0, skip))))
    skip -= part.length
  }
  return hash.digest("hex")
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
    const kind = String(entry?.type ?? entry?.role ?? entry?.message?.role ?? "")
    // T399: a Pi session line is {"type":"message","message":{"role":...}}; its tool calls are `toolCall` blocks.
    if (kind === "user" || (kind === "message" && entry?.message?.role === "user")) totals.ownerMessages += 1
    for (const part of parts) {
      if (part?.type !== "tool_use" && part?.type !== "tool" && part?.type !== "toolCall") continue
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
 * The transcript's totals, parsing only bytes after the run's cursor. Reads from the start on another inode, a shorter file, a shrink mid-read,
 * or a content-anchor mismatch (first 4 KB, 4 KB before the offset), as after copytruncate; a cursor lacking totals or anchor gets one full read.
 * Not detected: a same-inode rewrite only between the anchored windows. The cursor stops at the last newline, so a partial line is read again next tick.
 */
function minedIncrementally(state: RunState, path: string, read: NonNullable<RecordInputs["readTranscriptFrom"]>): Totals | undefined {
  const cursor = usableCursor(state.transcript, path)
  let got = read(path, typeof cursor?.anchor === "string" ? cursor.offset : 0, cursor?.ino)
  if (got && got.from > 0 && anchorAt(got.head, got.from, got.before) !== cursor!.anchor) got = read(path, 0)
  if (!got) return undefined
  const { from } = got
  const totals: Totals = from > 0 ? { toolCalls: cursor!.toolCalls, ownerMessages: cursor!.ownerMessages, progressCall: cursor!.progressCall } : { toolCalls: 0, ownerMessages: 0, progressCall: false }
  const complete = got.bytes.lastIndexOf(10) + 1
  const line = got.bytes.subarray(0, complete)
  countLines(decoder.decode(line), totals)
  state.transcript = { path, ino: got.ino, offset: from + complete, anchor: anchorAt(got.head, from + complete, got.before, line), ...totals }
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

/** T289: " (could not see <the fingerprint gap>)" for a stall reason, or "" when the fingerprint was taken. */
export const unseenFingerprint = (couldNotSee: readonly string[]): string => {
  const gap = couldNotSee.find((g) => g.startsWith("the repository fingerprint"))
  return gap ? ` (could not see ${gap})` : ""
}

/** The names a progress call may appear under in a transcript. */
const PROGRESS_TOOLS = /goal_progress|progress|goal-status/i

/**
 * Record one turn on `state` (mutating it) and return what was recorded.
 * A missing payload, transcript or fingerprint is a degradation, never an error.
 */
export async function recordTurn(state: RunState, _contract: Contract, inputs: RecordInputs): Promise<TurnRecord> {
  const couldNotSee: string[] = []
  // CLI progress belongs to the turn ending now. A previous Stop's mined facts alone are never a new report.
  const reported = state.progress?.turn === state.turn && state.turnFacts?.progressRecorded
  state.turn = (state.turn ?? 0) + 1

  // The fingerprint is the only progress the observer can measure itself.
  let changed = false
  // T346: a turn whose fingerprint left linked worktrees unread and saw no change counts neither as progress nor as a stall, unless every
  // worktree was read since the last progress or stall turn (a fresh rotation confirmed no change).
  let unseen = false
  try {
    const reading = await inputs.fingerprint(state)
    const { fingerprint: fp, partial, confirmed = false, moved = false } = typeof reading === "object" ? reading : { fingerprint: reading, partial: false }
    changed = (fp !== undefined && fp !== state.fingerprint) || moved
    // A worktree never read leaves the fingerprint unknown: the run keeps the last one, so its first read is compared with that.
    if (!(partial && fp === undefined)) state.fingerprint = fp
    if (partial && !changed && !confirmed) {
      unseen = true
      couldNotSee.push("the repository fingerprint in full (some linked worktrees were not read before the tick's budget ran out; this turn counts neither as progress nor as a stall)")
    }
  } catch (error) {
    couldNotSee.push(error instanceof GitOutputOverflow ? error.gap : "the repository fingerprint (it could not be taken)")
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

  const progressRecorded = reported || progressCall
  const progress = changed || progressRecorded
  // T433: the last Stop recorded its turn and was killed before it answered, so nobody told the agent to go on: that turn was not a quiet one.
  const quiet = (state.counters.noProgress ?? 0) - (state.unanswered ? 1 : 0)
  if (state.unanswered) couldNotSee.push("the last Stop hook's answer (it was killed; the turn it recorded does not count as quiet)")
  state.unanswered = undefined
  state.counters.noProgress = progress ? 0 : Math.max(0, quiet) + (unseen ? 0 : 1)
  state.pending = undefined
  state.turnFacts = { tools: mined?.toolCalls ?? 0, goalCalls: progressRecorded ? 1 : 0, stepsChanged: false, progressRecorded }
  account(state, inputs.now ?? Date.now())
  state.activity = { kind: "turn", since: state.updatedAt, detail: "tick" }
  return { turn: state.turn, changed, progress, claimHonoured, ...(mined ? { mined } : {}), couldNotSee }
}
