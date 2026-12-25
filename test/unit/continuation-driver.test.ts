import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun, type RunState } from "../../src/engine/state"
import { declaredDriver, tickAdapter } from "../../src/engine/harness"
import { orcaSendArgs, type DriveRequest } from "../../src/engine/drive"
import { missingCapabilities } from "../../src/engine/capabilities"
import { tick, type TickStore } from "../../src/engine/tick"

// T401: a harness whose Stop hook cannot keep its agent working (Kimi) runs a goal when its launcher declares an external
// driver; the tick hands the next prompt to the driver and answers nothing, so the harness's own Stop ends.

const SLUG = "demo"
const GOAL = `schema: goal/v1\nid: ${SLUG}\ntitle: demo goal\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: s\n    check: {kind: file, path: proof.txt}\nplan:\n  - {id: S1, title: first, proves: [C1]}\n`
const contract = parseContract(GOAL, { slug: SLUG }).contract!
const dirs: string[] = []
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))
function project(): string {
  const root = mkdtempSync(join(tmpdir(), "ocg-drive-"))
  dirs.push(root)
  mkdirSync(join(root, ".opencode", "goals", SLUG), { recursive: true })
  return root
}
function storeOf(state: RunState) {
  const runs = new Map<string, RunState>([[state.slug, state]])
  const events: Array<Record<string, unknown> & { type: string }> = []
  const store: TickStore = {
    slugs: () => [...runs.keys()],
    readRun: (slug) => runs.get(slug),
    writeRun: (s) => void runs.set(s.slug, { ...s }),
    readContract: (slug) => (runs.has(slug) ? { contract, text: GOAL } : undefined),
    ledger: (_slug, event) => void events.push(event),
    evidence: () => "evidence.json",
  }
  return { store, runs, events }
}
const running = (): RunState => ({ ...initialRun(contract, { sessionID: "ses_x", runId: "r1", lock: "a".repeat(64), now: 1 }), turn: 3, status: "running" })
const KIMI_ORCA = { CLEO_HOOK_PROVIDER: "kimi", OCGOAL_CONTINUATION_DRIVER: "orca", ORCA_TERMINAL_HANDLE: "term_abc123" }

describe("T401: the declared driver", () => {
  test("orca takes the terminal from ORCA_TERMINAL_HANDLE, or names one; anything else is refused by name", () => {
    expect(declaredDriver({})).toBeUndefined()
    expect(declaredDriver({ OCGOAL_CONTINUATION_DRIVER: "orca", ORCA_TERMINAL_HANDLE: "term_abc123" })).toEqual({ driver: { kind: "orca", terminal: "term_abc123" } })
    expect(declaredDriver({ OCGOAL_CONTINUATION_DRIVER: "orca:term_zz9" })).toEqual({ driver: { kind: "orca", terminal: "term_zz9" } })
    expect(declaredDriver({ OCGOAL_CONTINUATION_DRIVER: "orca" })!.error).toContain("ORCA_TERMINAL_HANDLE")
    expect(declaredDriver({ OCGOAL_CONTINUATION_DRIVER: "tmux" })!.error).toContain("no driver")
  })

  test("Kimi with a driver can continue and so can start a goal; without one it cannot", () => {
    expect(missingCapabilities(tickAdapter({ CLEO_HOOK_PROVIDER: "kimi" }), contract).map((n) => n.capability)).toContain("continuation")
    const driven = tickAdapter(KIMI_ORCA)
    expect(missingCapabilities(driven, contract)).toEqual([])
    expect(driven.identity()).toMatchObject({ name: "kimi", continuationDriver: "orca", continuationLimit: 1 })
  })

  test("a harness that continues itself keeps its own surface even when a driver is declared", () => {
    expect(tickAdapter({ CLEO_HOOK_PROVIDER: "claude-code", OCGOAL_CONTINUATION_DRIVER: "orca:term_abc" }).continuation("continue", "r").kind).toBe("stop-block")
  })

  test("the tick hands the continuation to the driver, records the hand-off and answers nothing", async () => {
    const h = storeOf(running())
    const sent: DriveRequest[] = []
    const result = await tick({
      root: project(),
      store: h.store,
      fingerprint: () => undefined,
      now: 10,
      env: KIMI_ORCA,
      drive: (driver, request) => {
        sent.push(request)
        return { command: ["orca", ...orcaSendArgs(driver, request)] }
      },
    })
    expect(result.stdout).toBe("")
    expect(result.refusal).toBeUndefined()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ slug: SLUG, runId: "r1" })
    expect(sent[0]!.prompt.length).toBeGreaterThan(0)
    expect(h.events.find((e) => e.type === "driven")).toMatchObject({ driver: "orca", terminal: "term_abc123", source: "tick" })
    expect(h.events.some((e) => e.type === "continuation-unsupported")).toBe(false)
  })

  test("the orca hand-off queues an orchestration message to the worker's terminal", () => {
    const args = orcaSendArgs({ kind: "orca", terminal: "term_abc123" }, { slug: SLUG, runId: "r1", turn: 3, tail: "continue", prompt: "keep going" })
    expect(args.slice(0, 4)).toEqual(["orchestration", "send", "--to", "term_abc123"])
    expect(args).toContain("--delivery")
    expect(args[args.indexOf("--delivery") + 1]).toBe("queue")
    expect(args[args.indexOf("--body") + 1]).toBe("keep going")
  })
})
