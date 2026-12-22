import { describe, expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { goalHost, ledger, newSession, run, script, waitLedger, waitStatus } from "./goal.helpers"
import { until } from "./harness"

// T214 — the ledger, not the state file, carries the owner's word. Each case
// runs on the real engine, behind the write guard, and leaves the state file
// saying C1 is the owner's pass while the ledger says otherwise. That is what a
// stale state file looks like; verification reads the ledger.

const GOAL = `schema: goal/v1
id: demo
title: The owner's last word
intent: {verbatim: prove the ledger decides a recorded human pass}
outcome: verification honours a human pass only when the ledger's last word for this run is an approval
non_goals: [production changes, fake consent]
criteria:
  - id: C1
    statement: the owner reviewed the first marker
    check: {kind: human, ask: "Did the owner review the first marker?"}
  - id: C2
    statement: the owner reviewed the second marker
    check: {kind: human, ask: "Did the owner review the second marker?"}
verification: {mode: host, max_rejections: 1}
`

type Host = Awaited<ReturnType<typeof goalHost>>
type Context = { host: Host; file: string; command: (text: string) => Promise<unknown> }

/** A goal stopped for the owner on two human criteria. */
async function withGoal(fn: (ctx: Context) => Promise<void>) {
  const worker = script((_req, turn) => {
    if (turn.trigger.includes("goal started") && turn.results === 0)
      return { toolCalls: [{ name: "goal_claim", args: { summary: "demo asks the owner to review both markers", evidence: { C1: "owner reviews marker one", C2: "owner reviews marker two" } } }] }
    return { text: "Nothing else to do." }
  })
  const host = await goalHost(worker, { ".opencode/goals/demo/goal.yaml": GOAL })
  try {
    const sid = await newSession(host)
    const command = (text: string) => host.client.session.command({ sessionID: sid, name: "goal", text } as any)
    await command("start demo")
    const review = await waitStatus(host, ["needs_review"], 30000)
    expect(review.criteria.C1.status).not.toBe("pass")
    // T284: the stop's summary line follows its last run.json write; a file edited before it is overwritten.
    await waitLedger(host, "demo", (events) => events.some((e) => e.type === "summary" && e.status === "needs_review"))
    await fn({ host, file: join(host.project, ".opencode", "goals", "demo", "run.json"), command })
  } finally {
    await host.stop()
  }
}

/** Leave the state file saying C1 is the owner's pass, as a stale copy would. */
const passOnFile = (file: string) => {
  const st = JSON.parse(readFileSync(file, "utf8"))
  st.criteria.C1 = { status: "pass", by: "human", at: Date.now(), detail: "approved by the owner", rejections: 0 }
  st.updatedAt = (st.updatedAt ?? 0) + 5000
  writeFileSync(file, JSON.stringify(st))
}

/** The owner's recorded words on C1, oldest first. */
const wordsOnC1 = async (host: Host) => (await ledger(host)).filter((e) => (e.type === "approve" || e.type === "reject") && e.criterion === "C1")

describe("the ledger carries the owner's word on a human pass (T214)", () => {
  test("the owner's rejection after an approval is the word verification honours", async () => {
    await withGoal(async ({ host, file, command }) => {
      // A real approval is honoured the moment it is given.
      await command("approve C1")
      const announced = (type: string) => (events: Awaited<ReturnType<typeof ledger>>) => events.some((e) => e.type === type && e.criterion === "C1")
      await waitLedger(host, "demo", announced("approve"))
      const approved = await until(async () => ((await run(host)).criteria.C1?.status === "pass" ? run(host) : undefined), 30000)
      expect(approved.criteria.C1).toMatchObject({ status: "pass", by: "human" })
      await command("reject C1")
      // the state file can reach disk before the event that announces it
      await waitLedger(host, "demo", announced("reject"))
      const rejected = await until(async () => ((await run(host)).criteria.C1?.status === "fail" ? run(host) : undefined), 30000)
      const runId = rejected.runId

      // A stale state file still shows the earlier pass.
      passOnFile(file)
      expect((await run(host)).criteria.C1.status).toBe("pass")
      await command("verify")
      const after = await until(async () => {
        const state = await run(host)
        return state.status === "needs_review" && state.criteria.C1?.status !== "pass" ? state : undefined
      }, 5000)
      expect(after.criteria.C1).toMatchObject({ status: "unknown", by: "human" })
      expect(after.criteria.C1.detail).toContain("last recorded decision on this criterion in this run is a rejection")
      // every word is recorded against the run it was given to
      expect(await wordsOnC1(host)).toMatchObject([{ type: "approve", runId }, { type: "reject", runId }])
    })
  }, 90000)

  test("an approval recorded for an earlier run of the goal does not carry into this run", async () => {
    await withGoal(async ({ host, file, command }) => {
      const events = await ledger(host)
      const current = (await run(host)).runId
      expect(events.some((e) => e.type === "start" && e.runId === current)).toBe(true)
      // An earlier run of this goal, which the owner approved, ahead of this run's own start.
      const earlier = [
        { t: 1, type: "start", runId: "run-earlier", sessionID: "ses_earlier", source: "test" },
        { t: 2, type: "approve", criterion: "C1", runId: "run-earlier", actorSessionID: "ses_owner" },
      ]
      writeFileSync(join(host.project, ".opencode", "goals", "demo", "ledger.jsonl"), `${[...earlier, ...events].map((e) => JSON.stringify(e)).join("\n")}\n`)
      passOnFile(file)

      await command("verify")
      const after = await until(async () => {
        const state = await run(host)
        return state.status === "needs_review" && state.criteria.C1?.status !== "pass" ? state : undefined
      }, 5000)
      expect(after.criteria.C1).toMatchObject({ status: "unknown", by: "human" })
      expect(after.criteria.C1.detail).toContain("not honoured without a journaled approval of this criterion in this run")
    })
  }, 90000)
})
