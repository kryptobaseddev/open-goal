import { describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { GoalRpc } from "../../src/rpc"
import { distinctDemoGoal, goalHost, ledger, newSession, run, script, waitStatus } from "./goal.helpers"
import { until } from "./harness"

// T194 — an owner command infers its goal from the session before demanding a
// slug.
//
// Field case (axiom-instrument-studio-lead, 2026-12-20): "/goal rebase" met
// nine live goals and answered "Several live goals … Name one". That kept a
// needs_review program from closing for a month, and the command the refusal
// gave did not work: "/goal approve <slug> <C#>" is parsed "<C#> <slug>", and
// "/goal rebase <slug>" handed the slug to the handler as the commit ref.
//
// Order: the run bound to this session → the slug the owner names → the unique
// goal this session has a recorded stake in that needs the owner → the
// project's unique live goal (T049) → a refusal naming only the candidates,
// each with a command that works. The pure order is pinned in
// test/unit/owner-target.test.ts; this file proves the wiring on a real host.

/** A goal whose first claim fails its host check, so it stops in needs_review.
 *  Intents and outcomes are worded apart on purpose: kickoff triage routes a
 *  goal whose intent or outcome overlaps a live one to "continue" that goal. */
const waitingGoal = (id: string, title: string, verbatim: string, outcome: string) => `schema: goal/v1
id: ${id}
title: ${title}
intent: {verbatim: ${verbatim}}
outcome: ${outcome}
non_goals: [production changes, fake consent]
criteria:
  - id: C1
    statement: one.txt exists
    check: {kind: file, path: one.txt}
verification: {mode: host, max_rejections: 1}
`

const PROG = waitingGoal("prog", "Program marker review", "the program marker must be reviewed by the owner before anything else", "prog holds until the owner decides about its absent marker file")
const STUCK = waitingGoal("stuck", "Stuck intake audit", "the intake audit is stuck on a marker nobody can find", "stuck holds for an explicit owner ruling on the missing audit marker")

/** The waiting goals claim at once (one.txt is never written), so they stop in
 *  needs_review; every other goal idles in goal_wait, a live state that needs
 *  nobody. The rendered contract opens with `<goal_contract id="<slug>"`, which
 *  is how a request names its goal. */
const worker = script((req, turn) => {
  if (turn.trigger.includes("goal started") && turn.results === 0) {
    const waiting = /<goal_contract id=\\?"(prog|stuck)\\?"/.exec(JSON.stringify(req.messages))?.[1]
    return waiting
      ? { toolCalls: [{ name: "goal_claim", args: { summary: `${waiting} asks the owner to review its missing marker`, evidence: { C1: "owner reviews the missing marker" } } }] }
      : { toolCalls: [{ name: "goal_wait", args: { seconds: 900, reason: "idle while the owner works" } }] }
  }
  return { text: "Nothing else to do." }
})

type Host = Awaited<ReturnType<typeof goalHost>>

/** Land a commit in the project, as a merged upstream change would. */
function commitFile(host: Host, rel: string, content: string, message: string): string {
  writeFileSync(join(host.project, rel), content)
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }
  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: host.project, env })
  git("add", rel)
  git("commit", "-q", "-m", message)
  return git("rev-parse", "HEAD").stdout.toString().trim()
}

const command = (host: Host, sessionID: string, text: string) => host.client.session.command({ sessionID, name: "goal", text } as any)
const baseOf = async (host: Host, slug: string) => (await run(host, slug)).base.commit as string
const rebasedTo = (host: Host, slug: string, commit: string) => until(async () => ((await baseOf(host, slug)) === commit ? true : undefined), 15000)

describe("owner target (T194)", () => {
  test("a bound run wins over other live goals; a session that launched a goal acts on it once it alone waits on the owner", async () => {
    const host = await goalHost(worker, {
      ".opencode/goals/prog/goal.yaml": PROG,
      ".opencode/goals/second/goal.yaml": distinctDemoGoal("second", "Second demo"),
    })
    try {
      const owner = await newSession(host)
      const other = await newSession(host)
      const lead = await newSession(host)
      await command(host, owner, "start demo")
      await command(host, other, "start second")
      await waitStatus(host, ["waiting"], 30000)
      await waitStatus(host, ["waiting"], 30000, "second")

      // The lead launches the program in a fresh session: the run is the lead's
      // (handoff.fromSessionID), but no run is bound to the lead's session.
      await command(host, lead, "start prog fresh")
      const prog = await waitStatus(host, ["needs_review"], 60000, "prog")
      expect(prog.sessionID).not.toBe(lead)
      expect(prog.handoff?.fromSessionID).toBe(lead)
      const before = { demo: await baseOf(host, "demo"), second: await baseOf(host, "second"), prog: await baseOf(host, "prog") }

      // AC1 — three live goals; the owner's session is bound to demo, so "/goal
      // rebase" with no slug targets demo. T207: that session is demo's worker,
      // so the rebase is refused (separation of duties) and nothing moves; a
      // session outside demo's lineage naming it rebases demo and nothing else.
      const merged1 = commitFile(host, "upstream.txt", "merged change 1\n", "test: merged change 1")
      await command(host, owner, "rebase")
      await until(async () => (await ledger(host, "demo")).find((e) => e.type === "lineage-refused" && e.actorSessionID === owner), 15000)
      expect(await baseOf(host, "demo")).toBe(before.demo)
      await command(host, await newSession(host), "rebase demo")
      await rebasedTo(host, "demo", merged1)
      expect(await baseOf(host, "second")).toBe(before.second)
      expect(await baseOf(host, "prog")).toBe(before.prog)

      // AC2 — the lead has no bound run and owns exactly one goal that needs
      // the owner; with three goals live, the same command acts on that goal.
      const merged2 = commitFile(host, "upstream.txt", "merged change 2\n", "test: merged change 2")
      await command(host, lead, "rebase")
      await rebasedTo(host, "prog", merged2)
      const receipts = (await ledger(host, "prog")).filter((e) => e.type === "baseline-rebase")
      expect(receipts).toHaveLength(1)
      expect(receipts[0]).toMatchObject({ by: "owner", actorSessionID: lead, from: before.prog, to: merged2 })
      expect(await baseOf(host, "demo")).toBe(merged1)
      expect(await baseOf(host, "second")).toBe(before.second)
    } finally {
      await host.stop()
    }
  }, 240000)

  test("a session with no recorded stake is shown only the goals waiting on the owner, and every command it is given works", async () => {
    const host = await goalHost(worker, {
      ".opencode/goals/prog/goal.yaml": PROG,
      ".opencode/goals/stuck/goal.yaml": STUCK,
    })
    const notices: Array<{ sessionID?: string; text: string }> = []
    let off: (() => void) | undefined
    try {
      off = ((host.client as any).rpc(GoalRpc)).events.on("notice", (event: any) => notices.push({ sessionID: event.data?.sessionID, text: String(event.data?.text ?? "") }))
      const a = await newSession(host)
      const b = await newSession(host)
      const c = await newSession(host)
      await command(host, a, "start prog")
      await command(host, b, "start stuck")
      await waitStatus(host, ["needs_review"], 60000, "prog")
      await waitStatus(host, ["needs_review"], 60000, "stuck")
      await command(host, c, "start demo")
      await waitStatus(host, ["waiting"], 30000)
      const merged = commitFile(host, "upstream.txt", "merged change\n", "test: merged change")
      const before = { demo: await baseOf(host, "demo"), prog: await baseOf(host, "prog"), stuck: await baseOf(host, "stuck") }

      // a Composer session that launched none of the three
      const here = await newSession(host)
      const said = (needle: string) => until(() => notices.find((n) => n.sessionID === here && n.text.includes(needle))?.text, 15000)

      // AC3 — still ambiguous: only the two goals waiting on the owner are
      // named, each with its exact command, and the text says why none was picked.
      await command(host, here, "rebase")
      const refusal = await said("no recorded stake")
      expect(refusal).toContain("this session has no recorded stake in these goals")
      expect(refusal).toContain("prog (needs_review)")
      expect(refusal).toContain("stuck (needs_review)")
      expect(refusal).toContain("/goal rebase prog · /goal rebase stuck")
      expect(refusal).not.toContain("demo")
      expect(await baseOf(host, "prog")).toBe(before.prog)
      expect(await baseOf(host, "stuck")).toBe(before.stuck)

      // dead end 1 — a verdict's advice is in the form the parser reads: criterion first.
      await command(host, here, "approve C1")
      expect(await said("/goal approve <C#> prog")).toContain("/goal approve <C#> prog · /goal approve <C#> stuck")
      expect((await run(host, "prog")).criteria.C1?.by).not.toBe("human")

      // dead end 2 — "/goal rebase <slug>" from a session with no bound run
      // rebases that goal (to HEAD, or to a named commit) instead of reading
      // the slug as the commit ref.
      await command(host, here, "rebase prog")
      await rebasedTo(host, "prog", merged)
      const merged2 = commitFile(host, "upstream.txt", "merged change 2\n", "test: merged change 2")
      await command(host, here, `rebase stuck ${merged2}`)
      await rebasedTo(host, "stuck", merged2)
      expect(await baseOf(host, "demo")).toBe(before.demo)

      // …and the slug of a verdict is no longer stored as its reason.
      await command(host, here, "reject C1 prog needs a real file")
      const rejected = await until(async () => ((await run(host, "prog")).criteria.C1?.by === "human" ? (await run(host, "prog")) : undefined), 15000)
      expect(rejected.criteria.C1).toMatchObject({ status: "fail", by: "human", detail: "rejected by the owner: needs a real file" })
      expect((await run(host, "stuck")).criteria.C1?.by).not.toBe("human")
    } finally {
      off?.()
      await host.stop()
    }
  }, 240000)
})
