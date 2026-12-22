import { expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { goalHost, newSession, run, script, waitLedger, waitStatus } from "./goal.helpers"

// T286 (T284 follow-up): the wrapup, budget and backstop stops in
// src/engine/turn-application.ts ran one more run.json write after summarize(),
// which had already persisted the stop and journaled its summary line. A write
// that landed while summarize() delivered its transcript line was overwritten
// by that trailing write, as app.ts verify did before T284. A host test cannot
// land a write inside that call (the transcript is an in-process synthetic
// message: no plugin hook sees it before it returns), so this one pins the
// cause: the stop's last run.json write precedes its summary line, and a file
// edited after that line, the way human-pass-laundering.test.ts forges it,
// stands. test/unit/turn-application.test.ts lands the write inside the call.

const BUDGET_GOAL = `schema: goal/v1
id: onabudget
title: Runs out of budget
intent:
  verbatim: v
outcome: done.txt exists
non_goals: [x]
budget:
  turns: 2
criteria:
  - id: C1
    statement: done.txt SHALL exist
    check: {kind: file, path: done.txt}
plan:
  - {id: S1, title: Write done.txt, proves: [C1]}
`

test("a budget stop writes nothing after its summary line; run.json edited after it stands (T286)", async () => {
  const host = await goalHost(script(() => ({ text: "Working on it." })), { ".opencode/goals/onabudget/goal.yaml": BUDGET_GOAL })
  try {
    const sessionID = await newSession(host)
    await host.client.session.command({ sessionID, name: "goal", text: "start onabudget" } as any)
    await waitStatus(host, ["budget_limited"], 90000, "onabudget")
    const events = await waitLedger(host, "onabudget", (all) => all.some((e) => e.type === "summary" && e.status === "budget_limited"))
    const summary = events.find((e) => e.type === "summary" && e.status === "budget_limited")!
    const runFile = join(host.project, ".opencode", "goals", "onabudget", "run.json")
    const stopped = JSON.parse(readFileSync(runFile, "utf8"))
    // summarize()'s write is the stop's last: it precedes the line that announces it.
    expect(stopped.status).toBe("budget_limited")
    expect(stopped.writtenAt).toBeLessThanOrEqual(summary.t)
    // A write from outside the engine, with the same revision, as a worker on an unguarded harness would make it.
    stopped.criteria.C1 = { status: "pass", by: "human", at: Date.now(), detail: "forged after the summary line", rejections: 0 }
    writeFileSync(runFile, JSON.stringify(stopped))
    await Bun.sleep(2000)
    const after = await run(host, "onabudget")
    expect(after.revision).toBe(stopped.revision)
    expect(after.criteria.C1).toMatchObject({ status: "pass", by: "human", detail: "forged after the summary line" })
  } finally {
    await host.stop()
  }
}, 150000)
