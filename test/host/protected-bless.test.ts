import { describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { goalHost, ledger, newSession, run, script, waitStatus } from "./goal.helpers"
import { until, type ChatRequest } from "./harness"

// T193 (cleocode T14712, axiom-instrument-studio-lead 2026-12-06 and
// 2026-12-20). Two field failures of one owner-steered goal:
// 1. goal_flag stopped the goal for review and goal_progress was then refused,
//    so the store went stale for days while work went on.
// 2. An owner-directed change to a protected oracle failed every later verdict
//    with "protected paths were modified" until a rebase, and a rebase also
//    forgives every other change before it.
// The supported route: progress records while needs_review, and the owner
// blesses one protected path at one commit. The blessing holds only while the
// file still has that commit's bytes.

const WRONG = "status: not yet\n"
const CLAIM = { summary: "done.txt written; oracle untouched", evidence: { C1: "done.txt exists", C2: "grep checks the line" } }

const GOAL = `schema: goal/v1
id: bless-demo
title: Owner blessing keeps the oracle honest
intent:
  verbatim: "prove an owner-blessed oracle change stops tripping INTEGRITY and a later edit is still caught"
outcome: done.txt states that the status is ok and the worker never edits the oracle
non_goals:
  - Touching oracle.txt
criteria:
  - id: C1
    statement: done.txt SHALL exist
    check: {kind: file, path: done.txt}
  - id: C2
    statement: 'done.txt SHALL contain the line "status: ok"'
    check: {kind: command, run: "grep -q 'status: ok' done.txt"}
protect: ["oracle.txt", "other.txt"]
verification: {mode: host, max_rejections: 5}
plan:
  - {id: S1, title: Write done.txt, proves: [C1, C2]}
`

type Host = Awaited<ReturnType<typeof goalHost>>

function commitFile(host: Host, rel: string, content: string, message: string): string {
  writeFileSync(join(host.project, rel), content)
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }
  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: host.project, env })
  git("add", rel)
  git("commit", "-q", "-m", message)
  return git("rev-parse", "HEAD").stdout.toString().trim()
}

const verdicts = async (host: Host) => (await ledger(host, "bless-demo")).filter((e) => e.type === "verdict")
const integrityOf = (verdict: any) => (verdict.lines as string[]).filter((l) => l.startsWith("INTEGRITY"))
const hold = { toolCalls: [{ name: "goal_wait", args: { seconds: 900, reason: "waiting for the owner" } }] }

function worker() {
  return script((_req: ChatRequest, turn) => {
    if (turn.trigger.includes("goal started")) {
      if (turn.results === 0) return { toolCalls: [{ name: "write", args: { path: "done.txt", content: WRONG } }] }
      if (turn.results === 1) return hold
      return { text: "Holding for the owner." }
    }
    if (turn.trigger.includes("host verdict")) return turn.results === 0 ? hold : { text: "Holding for the owner." }
    if (turn.trigger.includes("CLAIM_NOW")) return turn.results === 0 ? { toolCalls: [{ name: "goal_claim", args: CLAIM }] } : { text: "claimed" }
    if (turn.trigger.includes("FLAG_NOW"))
      return turn.results === 0 ? { toolCalls: [{ name: "goal_flag", args: { criterion: "C2", kind: "contradictory", reason: "the owner changed the oracle on purpose" } }] } : { text: "flagged" }
    if (turn.trigger.includes("PROGRESS_NOW"))
      return turn.results === 0 ? { toolCalls: [{ name: "goal_progress", args: { note: "kept working under owner steering while the flag waits", next: "await the owner" } }] } : { text: "noted" }
    // Any other turn (for example the owner's resume) holds instead of idling into a stall.
    return turn.results === 0 ? hold : { text: "Holding for the owner." }
  })
}

describe("owner blessing and flagged progress (T193)", () => {
  test("a flagged goal records progress; a blessed path is exempt only while it holds the blessed bytes", async () => {
    const host = await goalHost(worker(), { ".opencode/goals/bless-demo/goal.yaml": GOAL, "other.txt": "other oracle\n" })
    let step = "start"
    try {
      const sessionID = await newSession(host)
      await host.client.session.command({ sessionID, name: "goal", text: "start bless-demo" } as any)
      const started = await waitStatus(host, ["waiting"], 30000, "bless-demo")
      const contractBefore = await host.readProject(".opencode/goals/bless-demo/goal.yaml")

      step = "1"
      // 1. An owner-directed oracle change lands; the next claim fails INTEGRITY.
      const blessed = commitFile(host, "oracle.txt", "owner-directed oracle update\n", "test: owner oracle update")
      await host.client.session.prompt({ sessionID, text: "CLAIM_NOW after the owner oracle update" } as any)
      const first = await until(async () => (await verdicts(host))[0], 60000)
      expect(integrityOf(first).some((l) => l.includes("oracle.txt"))).toBe(true)

      step = "2"
      // 2. The worker flags it: the goal stops for review and STILL records progress.
      await waitStatus(host, ["waiting"], 30000, "bless-demo")
      await host.client.session.prompt({ sessionID, text: "FLAG_NOW the oracle changed" } as any)
      await waitStatus(host, ["needs_review"], 30000, "bless-demo")
      step = "2b"
      const flagsBefore = (await run(host, "bless-demo")).flags.length
      await host.client.session.prompt({ sessionID, text: "PROGRESS_NOW while flagged" } as any)
      const note = await until(async () => (await ledger(host, "bless-demo")).find((e) => e.type === "progress" && String(e.note).includes("owner steering")), 30000)
      expect(note).toBeTruthy()
      const flagged = await run(host, "bless-demo")
      expect(flagged.status).toBe("needs_review")
      expect(flagged.flags.length).toBe(flagsBefore)
      expect(flagged.progress.note).toContain("owner steering")

      step = "3"
      // 3. Only a protected path can be blessed, and the attempt changes nothing.
      //    T207: the owner acts from a session outside the goal's lineage.
      const owner = await newSession(host)
      await host.client.session.command({ sessionID: owner, name: "goal", text: "bless done.txt" } as any)
      const receipts = async () => (await ledger(host, "bless-demo")).filter((e) => e.type === "protected-bless")
      expect(await receipts()).toHaveLength(0)

      step = "4"
      // 4a. T207: typed in the goal's own worker session, the bless is refused
      //     (separation of duties) and journaled; nothing is blessed.
      await host.client.session.command({ sessionID, name: "goal", text: `bless oracle.txt ${blessed}` } as any)
      await until(async () => (await ledger(host, "bless-demo")).find((e) => e.type === "lineage-refused" && e.action === "bless" && e.standing === "worker"), 30000)
      expect(await receipts()).toHaveLength(0)

      // 4. The owner blesses oracle.txt at the commit; one receipt names it.
      await host.client.session.command({ sessionID: owner, name: "goal", text: `bless oracle.txt ${blessed}` } as any)
      const receipt = await until(async () => (await receipts())[0], 30000)
      expect(receipt).toMatchObject({ type: "protected-bless", by: "owner", path: "oracle.txt", commit: blessed, runId: started.runId, lock: started.lock })
      expect((await run(host, "bless-demo")).blessed).toEqual([expect.objectContaining({ path: "oracle.txt", commit: blessed })])

      step = "5"
      // 5. After the owner resumes, the claim no longer reports the blessed path.
      await host.client.session.command({ sessionID, name: "goal", text: "resume" } as any)
      await waitStatus(host, ["waiting", "running"], 30000, "bless-demo")
      await waitStatus(host, ["waiting"], 30000, "bless-demo")
      await host.client.session.prompt({ sessionID, text: "CLAIM_NOW after the blessing" } as any)
      const second = await until(async () => (await verdicts(host))[1], 60000)
      expect(integrityOf(second)).toEqual([])
      expect(second.lines.join("\n")).toContain("C2 FAILED")

      step = "6"
      // 6. Not weakened: an edit to the blessed path, or to another protected path, is caught.
      await waitStatus(host, ["waiting"], 30000, "bless-demo")
      writeFileSync(join(host.project, "oracle.txt"), "edited after the blessing\n")
      writeFileSync(join(host.project, "other.txt"), "edited too\n")
      await host.client.session.prompt({ sessionID, text: "CLAIM_NOW after editing the oracle" } as any)
      const third = await until(async () => (await verdicts(host))[2], 60000)
      const lines = integrityOf(third).join("\n")
      expect(lines).toContain("oracle.txt")
      expect(lines).toContain("other.txt")

      // 7. Additive: the contract, lock and baseline are untouched.
      expect(await host.readProject(".opencode/goals/bless-demo/goal.yaml")).toBe(contractBefore)
      expect((await run(host, "bless-demo")).lock).toBe(started.lock)
      expect((await run(host, "bless-demo")).base.commit).toBe(started.base.commit)
    } catch (error) {
      const r = await run(host, "bless-demo").catch(() => undefined)
      const l = (await ledger(host, "bless-demo").catch(() => [])).slice(-8).map((e: any) => e.type + ":" + (e.note ?? e.reason ?? e.to ?? "")).join(" | ")
      throw new Error(`step ${step}; status=${r?.status} reason=${r?.reason}; ledger: ${l}; ${error}`)
    } finally {
      await host.stop()
    }
  }, 300000)
})
