import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun, OWNER_STALL, setStatus } from "../../src/engine/state"
import { measuredFingerprint } from "../../src/util/git"
import type { LedgerInput } from "../../src/engine/store"
import { liveChecks, onTurnEnd, type LoopHost, type SessionFacts } from "../../src/engine/turn-application"
import { DEFAULTS } from "../../src/server/app"
import { M } from "../../src/server/messages"

// T407: a repeated blocker never stops the run. onTurnEnd keeps it running, schedules an unblock turn with backoff, and
// asks the lead/peers for help on the first escalation. Written from the T224 move of this branch out of src/server/app.ts.

const contract = parseContract(readFileSync(join(import.meta.dir, "..", "fixtures", "valid.goal.yaml"), "utf8")).contract!
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

describe("turn application (T224)", () => {
  test("onTurnEnd keeps a blocked run live, schedules an unblock turn, and asks peers once on the first escalation", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocgoal-turn-application-"))
    roots.push(root)
    const state = initialRun(contract, { sessionID: "ses", runId: "r1", lock: "x".repeat(64) })
    setStatus(state, "running")
    state.turn = 4
    state.pending = { kind: "continue" } as any
    state.blocker = { key: "missing-stripe-key", count: 3, reason: "no key", needs: "credential", lastTurn: 4 }
    state.turnFacts = { tools: 2, goalCalls: 1, stepsChanged: false, progressRecorded: false }
    const effects: unknown[] = []
    const notes = new Map([["ses", "a note"]])
    const host: LoopHost = {
      options: { ...DEFAULTS, liveChecks: false },
      store: { recent: () => [] },
      notes,
      timers: new Map(),
      factsOf: () => ({ busy: false, forms: new Set(), deferred: [] }) as SessionFacts,
      contractOf: () => contract,
      executionRoot: () => root,
      persist: (s, options) => { effects.push(["persist", s.status, options?.announce]); return { written: true, revision: effects.length } as any },
      notice: (sessionID, message) => { effects.push(["notice", sessionID, message]) },
      transcript: async (sessionID, text) => { effects.push(["transcript", sessionID, text]) },
      decide: (sessionID, slug, kind, message, extra) => { effects.push(["decide", sessionID, slug, kind, message, extra]) },
      summarize: async () => { effects.push(["summarize"]) },
      admit: async (_s, kind) => { effects.push(["admit", kind]) },
      schedule: (_s, delayMs, kind) => { effects.push(["schedule", delayMs, kind]) },
      verify: async () => { effects.push(["verify"]) },
      requestUnblock: async (s) => { effects.push(["requestUnblock", s.slug, s.blocker?.key]) },
    }
    await onTurnEnd(host, state)
    const turn: LedgerInput = { type: "turn", turn: 4, kind: "continue", tools: 2, activity: true, changed: false, progress: false, noProgress: 1 }
    expect(state.status).toBe("running")
    expect(state.reason).toBeUndefined()
    expect(state.pending).toBeUndefined()
    expect(notes.has("ses")).toBe(false)
    expect(state.turnFacts).toEqual({ tools: 0, goalCalls: 0, stepsChanged: false, progressRecorded: false })
    expect(state.blocker).toEqual({ key: "missing-stripe-key", count: 3, reason: "no key", needs: "credential", lastTurn: 4, unblocks: 1 })
    expect(effects).toEqual([
      ["persist", "running", [turn]],
      ["persist", "running", [{ type: "unblock", turn: 4, key: "missing-stripe-key", count: 3, attempt: 1, delayMs: 1500 }]],
      ["requestUnblock", "checkout-latency", "missing-stripe-key"],
      ["schedule", 1500, "unblock"],
    ])

    // A second escalation doubles the delay and does not ask peers again.
    effects.length = 0
    state.turn = 5
    await onTurnEnd(host, state)
    expect(effects).toEqual([
      ["persist", "running", [{ type: "turn", turn: 5, kind: undefined, tools: 0, activity: false, changed: false, progress: false, noProgress: 2 }]],
      ["persist", "running", [{ type: "unblock", turn: 5, key: "missing-stripe-key", count: 3, attempt: 2, delayMs: 3000 }]],
      ["schedule", 3000, "unblock"],
    ])
  })

  // T286: summarize() persists a summary stop, journals its summary line, then
  // awaits its transcript line. A second write after it overwrote whatever
  // landed during that call (as app.ts verify did before T284). The stop
  // persists only when no summary was written.
  for (const code of ["wrapup", "budget", "backstop"] as const) {
    for (const written of [true, false]) {
      test(`the ${code} stop writes nothing after a written summary; a failed summary leaves the write to the stop (${written ? "written" : "failed"})`, async () => {
        const root = mkdtempSync(join(tmpdir(), "ocgoal-turn-application-"))
        roots.push(root)
        const stopContract = code === "backstop" ? { ...contract, budget: { ...contract.budget, turns: undefined } } : contract
        const state = initialRun(stopContract, { sessionID: "ses", runId: "r1", lock: "x".repeat(64) })
        setStatus(state, "running")
        state.turn = code === "backstop" ? DEFAULTS.backstopTurns : 40
        state.wrapup = true
        state.pending = { kind: code === "wrapup" ? "wrapup" : "continue" } as any
        const effects: string[] = []
        let disk = ""
        const host = {
          options: { ...DEFAULTS, liveChecks: false },
          store: { recent: () => [] },
          notes: new Map(),
          timers: new Map(),
          factsOf: () => ({ busy: false, forms: new Set(), deferred: [] }) as SessionFacts,
          contractOf: () => stopContract,
          executionRoot: () => root,
          persist: (s) => { effects.push(`persist ${s.status}`); disk = s.status; return { written: true, revision: effects.length } as any },
          notice: () => {},
          transcript: async () => { effects.push("transcript") },
          decide: () => {},
          // As GoalApp.summarize: persist the stop, journal its line, then the transcript call, during which another writer edits run.json.
          summarize: async (s) => {
            effects.push("summarize")
            if (!written) return undefined
            host.persist(s)
            disk = "forged during the summary transcript"
            return { headline: "h" }
          },
          admit: async () => {},
          schedule: () => {},
          verify: async () => {},
        } as LoopHost
        await onTurnEnd(host, state)
        const status = code === "backstop" ? "backstop_limited" : "budget_limited"
        expect(state.status).toBe(status)
        expect(effects.slice(effects.indexOf("summarize"))).toEqual(["summarize", `persist ${status}`])
        // A written summary's write is the stop's last: the edit made during its transcript stands.
        expect(disk).toBe(written ? "forged during the summary transcript" : status)
      })
    }
  }
  test("T444: a stall under the owner's on_stall: pause waits for the owner in OpenCode too; one under the written-out defaults does not", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocgoal-turn-owner-stall-"))
    roots.push(root)
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }
    writeFileSync(join(root, "a.txt"), "a\n")
    for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "init"]]) Bun.spawnSync(["git", ...args], { cwd: root, env, stdout: "pipe", stderr: "pipe" })
    const fingerprint = await measuredFingerprint(root)
    const base = readFileSync(join(import.meta.dir, "..", "fixtures", "valid.goal.yaml"), "utf8").replace(/\nautonomy:[\s\S]*?(?=\n\S|$)/, "")
    const reasonWith = async (text: string) => {
      const state = initialRun(contract, { sessionID: "ses", runId: "r1", lock: "x".repeat(64) })
      setStatus(state, "running")
      state.turn = 4
      state.fingerprint = fingerprint
      state.counters.noProgress = DEFAULTS.stallTurns - 1
      state.turnFacts = { tools: 0, goalCalls: 0, stepsChanged: false, progressRecorded: false }
      const host: LoopHost = {
        options: { ...DEFAULTS, liveChecks: false },
        store: { recent: () => [], lockedText: () => text },
        notes: new Map(),
        timers: new Map(),
        factsOf: () => ({ busy: false, forms: new Set(), deferred: [] }) as SessionFacts,
        contractOf: () => contract,
        executionRoot: () => root,
        persist: () => ({ written: true, revision: 1 }) as any,
        notice: () => {},
        transcript: async () => {},
        decide: () => {},
        summarize: async () => {},
        admit: async () => {},
        schedule: () => {},
        verify: async () => {},
      }
      await onTurnEnd(host, state)
      return [state.status, state.reason]
    }
    const owner = await reasonWith(`${base}\nautonomy: {on_stall: pause}\n`)
    expect([owner[0], owner[1]?.startsWith(`${OWNER_STALL}stalled: no change the host could see`)]).toEqual(["paused", true])
    const defaults = await reasonWith(`${base}\nautonomy:\n  questions: defer\n  on_user_message: steer\n  on_interrupt: pause\n  amend: []\n  on_stall: pause\n`)
    expect([defaults[0], defaults[1]?.startsWith("stalled: no change the host could see")]).toEqual(["paused", true])
  }, 60000)

  test("T289: a fingerprint over 64 MiB is no change, keeps the last fingerprint, and the stall reason names it", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocgoal-turn-overflow-"))
    roots.push(root)
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }
    writeFileSync(join(root, "big.txt"), "small\n")
    for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "init"]]) Bun.spawnSync(["git", ...args], { cwd: root, env, stdout: "pipe", stderr: "pipe" })
    // T342: the fingerprint's listings print no file contents, so a git stub on PATH makes its diff print about 70 MB.
    const bin = join(root, ".git", "stub-bin")
    mkdirSync(bin)
    writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" diff "*) head -c 70000000 /dev/zero; exit 0 ;; esac\nexec '${Bun.which("git")}' "$@"\n`)
    chmodSync(join(bin, "git"), 0o755)
    const state = initialRun(contract, { sessionID: "ses", runId: "r1", lock: "x".repeat(64) })
    setStatus(state, "running")
    state.turn = 4
    state.fingerprint = "fp-A"
    state.counters.noProgress = DEFAULTS.stallTurns - 1
    state.turnFacts = { tools: 0, goalCalls: 0, stepsChanged: false, progressRecorded: false }
    const effects: unknown[] = []
    const host: LoopHost = {
      options: { ...DEFAULTS, liveChecks: false },
      store: { recent: () => [] },
      notes: new Map(),
      timers: new Map(),
      factsOf: () => ({ busy: false, forms: new Set(), deferred: [] }) as SessionFacts,
      contractOf: () => contract,
      executionRoot: () => root,
      persist: (s, options) => { effects.push(["persist", s.status, s.reason, options?.announce]); return { written: true, revision: effects.length } as any },
      notice: (sessionID, message) => { effects.push(["notice", sessionID, message]) },
      transcript: async (sessionID, text) => { effects.push(["transcript", sessionID, text]) },
      decide: (sessionID, slug, kind, message, extra) => { effects.push(["decide", sessionID, slug, kind, message, extra]) },
      summarize: async () => { effects.push(["summarize"]) },
      admit: async (_s, kind) => { effects.push(["admit", kind]) },
      schedule: (_s, delayMs, kind) => { effects.push(["schedule", delayMs, kind]) },
      verify: async () => { effects.push(["verify"]) },
    }
    const path = process.env.PATH
    process.env.PATH = `${bin}:${path}`
    try {
      await onTurnEnd(host, state)
    } finally {
      process.env.PATH = path
    }
    expect(state.fingerprint).toBe("fp-A")
    expect(state.counters.noProgress).toBe(DEFAULTS.stallTurns)
    expect(effects[0]).toMatchObject(["persist", "running", undefined, [{ type: "turn", changed: false, progress: false }]])
    expect(JSON.stringify(effects)).toContain(`stalled: no change the host could see for ${DEFAULTS.stallTurns} turns (could not see the repository fingerprint (git diff printed more than 64 MiB in ${root}, so no change in it can be measured))`)
  }, 60000)

  // T297: a pass the internal decider gave a routine flag is final against live
  // re-checks too. The check is exactly what was wrong or moved, so re-running
  // it after a turn would flip the decided pass back to a fail and send the run
  // to the owner after all.
  test("T297: liveChecks re-runs every live check but a decider pass, which stays final", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocgoal-live-decided-"))
    roots.push(root)
    const live = parseContract(`schema: goal/v1
id: live-decided
title: live checks
intent:
  verbatim: v
outcome: o
non_goals: [x]
verification:
  mode: host
criteria:
  - id: C1
    statement: passes
    essential: true
    check: {kind: command, run: "exit 0", live: true}
  - id: C2
    statement: a stale check
    essential: true
    check: {kind: command, run: "exit 3", live: true}
`).contract!
    const decided = { status: "pass" as const, by: "decider" as const, at: 1, detail: "decided internally by system-one, decision D1, confidence 0.9", rejections: 0 }
    const state = initialRun(live, { sessionID: "ses", runId: "r1", lock: "x".repeat(64) })
    setStatus(state, "running")
    state.criteria = { C1: { status: "fail", by: "host", rejections: 0 }, C2: { ...decided } }
    const host = {
      options: { ...DEFAULTS, liveChecks: true },
      store: { recent: () => [] },
      notes: new Map(),
      timers: new Map(),
      factsOf: () => ({ busy: false, forms: new Set(), deferred: [] }) as SessionFacts,
      contractOf: () => live,
      executionRoot: () => root,
      persist: () => ({ written: true, revision: 1 }) as any,
      notice: () => {},
      transcript: async () => {},
      decide: () => {},
      summarize: async () => undefined,
      admit: async () => {},
      schedule: () => {},
      verify: async () => {},
    } as LoopHost
    expect(await liveChecks(host, state, live)).toBe(true) // C1 moved from fail to pass
    expect(state.criteria.C1).toMatchObject({ status: "pass", by: "host" })
    expect(state.criteria.C2).toEqual(decided) // the stale check that would fail was not re-run
  })
})
