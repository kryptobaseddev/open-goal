import { expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { GoalRpc } from "../../src/rpc"
import { DEMO_GOAL, goalHost, newSession, script, text, waitStatus } from "./goal.helpers"
import { until } from "./harness"

// T406: an engine that still holds an archived run in memory must stop reporting it as the session's
// live goal, must not drive a new goal turn from it, must refuse worker tools for it, and must not
// resurrect its live folder. Symptom seen on the installed 0.14.6/0.14.7 server: the owner kept seeing
// "Goal needs review" for prove-installed-0-13-1 after it was archived.

type Layout = { name: string; files?: Record<string, string>; seedLegacy?: boolean }
const LAYOUTS: Layout[] = [
  { name: "legacy .opencode/goals" },
  { name: "canonical .cleo/goals", seedLegacy: false, files: { ".cleo/goals/demo/goal.yaml": DEMO_GOAL } },
]

/** Move demo's live folder to its archive and mark the archived run aborted, as another harness's archive --abort does. */
function archiveExternally(host: Awaited<ReturnType<typeof goalHost>>, slug = "demo") {
  const legacy = join(host.project, ".opencode/goals", slug)
  const canonical = join(host.project, ".cleo/goals", slug)
  const liveDir = existsSync(join(legacy, "run.json")) ? legacy : canonical
  const goalsRoot = dirname(liveDir)
  const archiveRoot = goalsRoot.replace(/goals$/, "goals-archive")
  const archivedDir = join(archiveRoot, slug)
  mkdirSync(archiveRoot, { recursive: true })
  renameSync(liveDir, archivedDir)
  const runPath = join(archivedDir, "run.json")
  writeFileSync(runPath, JSON.stringify({ ...JSON.parse(readFileSync(runPath, "utf8")), status: "aborted" }, null, 2))
  return { liveDir, archiveRoot, archivedDir, ledger: join(archivedDir, "ledger.jsonl") }
}

for (const layout of LAYOUTS) {
  test(`T406 (${layout.name}): an archived needs_review goal held in engine memory clears goal_status and the TUI snapshot, and its live folder stays gone`, async () => {
    const host = await goalHost(
      script((_req, turn) => {
        if (turn.trigger.includes("STATUS_PROBE") && turn.results === 0) return { toolCalls: [{ name: "goal_status", args: {} }] }
        if (turn.trigger.includes("goal started")) {
          if (turn.results === 0) return { toolCalls: [{ name: "goal_flag", args: { criterion: "C1", kind: "contradictory", reason: "the check pins an old value" } }] }
          return { text: "Flagged." }
        }
        return { text: "Idle." }
      }),
      layout.files,
      layout.seedLegacy === false ? { seedLegacy: false } : {},
    )
    try {
      const sessionID = await newSession(host)
      await host.client.session.command({ sessionID, name: "goal", text: "start demo" } as never)
      const flagged = await waitStatus(host, ["needs_review"], 60000)
      expect(flagged.status).toBe("needs_review")

      const archived = archiveExternally(host)

      // The TUI snapshot is what draws the banner: it must report no session goal, not the held needs_review ghost.
      const rpc: any = (host.client as any).rpc(GoalRpc)
      const snap = await until(async () => {
        const s = await rpc.snapshot({ sessionID })
        return s?.view === null ? s : undefined
      }, 10000)
      expect(snap.view).toBeNull()
      expect((await rpc.list({})).goals.filter((g: any) => !g.archived)).toEqual([])
      // The archived copy is still terminal history, not reported live.
      const history = (await rpc.list({})).goals.find((g: any) => g.slug === "demo" && g.archived)
      expect(history?.status).toBe("aborted")

      // goal_status asks the same session: it must say no goal is running, not serve the old heap copy.
      await host.client.session.prompt({ sessionID, text: "STATUS_PROBE" } as never)
      const toolResult = await until(() => {
        for (const request of host.fixture.requests) {
          const results = request.messages.filter((m) => m.role === "tool").map((m) => text(m)).join("\n")
          if (results.includes("No goal is running in this session")) return results
        }
        return undefined
      }, 60000)
      expect(toolResult).toContain('"status": "none"')

      // Nothing recreated the live folder while the engine still held the run.
      await Bun.sleep(500)
      expect(existsSync(archived.liveDir)).toBe(false)
      expect(existsSync(join(archived.archivedDir, "run.json"))).toBe(true)
    } finally {
      await host.stop()
    }
  }, 120000)

  test(`T406 (${layout.name}): an archived running goal held in engine memory drives no new goal turn and its worker tools are refused`, async () => {
    const host = await goalHost(
      script((_req, turn) => {
        if (turn.trigger.includes("goal started")) {
          if (turn.results === 0) return { toolCalls: [{ name: "goal_wait", args: { seconds: 300, reason: "hold for archive" } }] }
          return { text: "Holding." }
        }
        if (turn.trigger.includes("AFTER_ARCHIVE")) {
          if (turn.results === 0) return { toolCalls: [{ name: "goal_progress", args: { note: "after archive", next: "x" } }] }
          return { text: "After-archive prompt done." }
        }
        return { text: "Idle." }
      }),
      layout.files,
      layout.seedLegacy === false ? { seedLegacy: false } : {},
    )
    try {
      const sessionID = await newSession(host)
      await host.client.session.command({ sessionID, name: "goal", text: "start demo" } as never)
      const waiting = await waitStatus(host, ["waiting"], 60000)
      expect(waiting.status).toBe("waiting")

      const archived = archiveExternally(host)
      const rpc: any = (host.client as any).rpc(GoalRpc)
      expect((await until(async () => { const s = await rpc.snapshot({ sessionID }); return s?.view === null ? s : undefined }, 10000)).view).toBeNull()
      const ledgerBefore = readFileSync(archived.ledger, "utf8").split("\n").filter(Boolean).length

      // An ordinary user prompt in the session: the worker tool calls goal_progress, and the turn end must not admit a goal turn.
      await host.client.session.prompt({ sessionID, text: "AFTER_ARCHIVE" } as never)
      const afterIndex = await until(() => {
        const index = host.fixture.requests.findIndex((r) => JSON.stringify(r.messages).includes("AFTER_ARCHIVE"))
        // The worker tool's result arrives in the next request after the tool call was issued.
        return index >= 0 && host.fixture.requests.length > index + 1 ? index : undefined
      }, 60000)
      // Give a buggy continuation timer ample time to fire (cooldown 1.5 s plus slack).
      await Bun.sleep(2500)
      const afterRequests = host.fixture.requests.slice(afterIndex)
      const later = host.fixture.requests.slice(afterIndex + 2)
      expect(later.some((r) => JSON.stringify(r.messages).includes("↻ goal turn"))).toBe(false)
      expect(later.some((r) => r.messages.some((m) => m.role === "user" && text(m).includes("— recovery")))).toBe(false)
      // Worker tools resolve no live run for an archived goal (forSession must not read the stale heap copy).
      const toolTexts = afterRequests.flatMap((r) => r.messages.filter((m) => m.role === "tool").map((m) => text(m))).join("\n")
      expect(toolTexts).toContain("no goal is running in this session")
      const ledgerAfter = readFileSync(archived.ledger, "utf8").split("\n").filter(Boolean)
      expect(ledgerAfter.length).toBe(ledgerBefore)
      expect(ledgerAfter.some((line) => line.includes('"type":"progress"'))).toBe(false)
      expect(existsSync(archived.liveDir)).toBe(false)
    } finally {
      await host.stop()
    }
  }, 120000)
}
