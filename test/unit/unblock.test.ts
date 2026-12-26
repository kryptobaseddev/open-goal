import { describe, expect, test } from "bun:test"
import { blockerEscalated, UNBLOCK_MAX_DELAY_MS, unblockDelay, unblockPeerTarget, unblockRequestText } from "../../src/engine/unblock"
import { parseContract } from "../../src/contract/parse"
import { initialRun } from "../../src/engine/state"

const parsed = parseContract(
  `schema: goal/v1\nid: demo\ntitle: demo\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: s\n    check: {kind: file, path: f}\n`,
  { slug: "demo" },
)
const contract = parsed.contract!

describe("durable unblocking helpers (T407)", () => {
  test("backoff doubles from the cooldown and caps at one hour", () => {
    expect(unblockDelay(1500, 0)).toBe(1500)
    expect(unblockDelay(1500, 1)).toBe(3000)
    expect(unblockDelay(1500, 4)).toBe(24_000)
    expect(unblockDelay(1500, 30)).toBe(UNBLOCK_MAX_DELAY_MS)
    expect(unblockDelay(0, 3)).toBe(0)
  })

  test("a blocker is escalated only at the repeat threshold", () => {
    expect(blockerEscalated({}, 3)).toBe(false)
    expect(blockerEscalated({ blocker: { key: "k", count: 2, reason: "r", lastTurn: 1 } }, 3)).toBe(false)
    expect(blockerEscalated({ blocker: { key: "k", count: 3, reason: "r", lastTurn: 1 } }, 3)).toBe(true)
  })

  test("the AgentMBX unblock request names the goal, blocker and a concrete ask, and never asks the owner", () => {
    const state = initialRun(contract, { sessionID: "ses", runId: "r1", lock: "a".repeat(64), now: 1000 })
    state.turn = 4
    const text = unblockRequestText({ state, contract, blocker: { key: "missing-token", count: 3, reason: "no token", needs: "credential", lastTurn: 3 } })
    expect(text).toContain('BLOCKED goal "demo"')
    expect(text).toContain('Blocker "missing-token" (reported 3 times): no token. Needs: credential.')
    expect(text).toContain("reply with a concrete way around it")
    expect(text).toContain("Do not ask me for owner consent")
    expect(text.length).toBeLessThanOrEqual(1200)
  })

  test("the unblock target may be the lead or an explicit peer, never the owner or a broadcast", () => {
    expect(unblockPeerTarget(undefined)).toEqual({ ok: true, to: "lead" })
    expect(unblockPeerTarget("builder@macbook")).toEqual({ ok: true, to: "builder@macbook" })
    for (const bad of [
      "owner", "owner@macbook", "role:owner", "*", "all",
      // T407 review must-fix: lists and case/role variants reach the owner through AgentMBX send.
      "lead,owner", "lead owner", "lead, owner", "ALL", "All", "Lead,OWNER@desktop",
      "role:*", "role:owner@desktop", "lead,role:owner,witness", "owner@macbook,builder@macbook",
    ]) {
      const out = unblockPeerTarget(bad)
      expect(out.ok).toBe(false)
      if (!out.ok) expect(out.reason).toContain("never messages the owner")
    }
    // A list of non-owner peers stays allowed.
    expect(unblockPeerTarget("lead,builder@macbook")).toEqual({ ok: true, to: "lead,builder@macbook" })
  })
})
