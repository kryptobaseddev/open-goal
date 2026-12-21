import { describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { GoalRpc } from "../../src/rpc"
import { PLUGIN, goalHost, ledger, newSession, run, script, waitStatus } from "./goal.helpers"
import { until, type ChatRequest } from "./harness"

// T197 — owner acts are one-click native forms (OpenCode 2.6 ctx.session.form).
// AC1: an integrity failure caused ONLY by protected paths changed in committed
// history since the baseline (not by the worker's uncommitted edits) offers a
// native bless form naming the exact path, commit and provenance; choosing it
// runs the existing bless act with that path and commit.
// AC3: every owner-only act (rebase, bless, approve, reject, resume) is
// reachable from a native form with its context, with no typed command.
// Typed /goal commands and the RPC stay (protected-bless, baseline-rebase).

type Host = Awaited<ReturnType<typeof goalHost>>
const env = { ...process.env, GIT_AUTHOR_NAME: "owner", GIT_AUTHOR_EMAIL: "o@o", GIT_COMMITTER_NAME: "owner", GIT_COMMITTER_EMAIL: "o@o" }
const git = (host: Host, ...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: host.project, env }).stdout.toString().trim()
function commit(host: Host, rel: string, content: string, message: string) {
  writeFileSync(join(host.project, rel), content)
  git(host, "add", rel)
  git(host, "commit", "-q", "-m", message)
  return git(host, "rev-parse", "HEAD")
}
const forms = async (host: Host, sessionID: string): Promise<any[]> => await (host.client.session.form as any).list({ sessionID })
/** The pending native form whose question carries `needle`. */
const formWith = (host: Host, sessionID: string, needle: string) =>
  until(async () => (await forms(host, sessionID)).find((f) => JSON.stringify(f).includes(needle)), 30000)
async function choose(host: Host, sessionID: string, form: any, label: string) {
  const field = form.fields[0]
  const option = field.options.find((o: any) => o.label === label)
  expect(option, `option "${label}" in ${JSON.stringify(field.options.map((o: any) => o.label))}`).toBeTruthy()
  await (host.client.session.form as any).reply({ sessionID, formID: form.id, answer: { [field.key]: option.value } })
}
const find = (host: Host, slug: string, pick: (e: any) => boolean) => until(async () => (await ledger(host, slug)).find(pick), 30000)
const hold = { toolCalls: [{ name: "goal_wait", args: { seconds: 900, reason: "waiting for the owner" } }] }

const BLESS_GOAL = `schema: goal/v1
id: bless-form
title: One-click blessing of a committed oracle change
intent: {verbatim: "an owner-committed oracle change is blessed from a native form in one click"}
outcome: done.txt exists and the committed oracle change is accepted
non_goals: [editing oracle.txt]
criteria:
  - id: C1
    statement: done.txt SHALL exist
    check: {kind: file, path: done.txt}
protect: ["oracle.txt"]
verification: {mode: host, max_rejections: 5}
`

describe("owner acts as native forms (T197)", () => {
  test("AC1: a committed protected change offers a native bless form; one click blesses that exact path at that exact commit", async () => {
    const host = await goalHost(script((_req: ChatRequest, turn) => {
      if (turn.trigger.includes("CLAIM_NOW")) return turn.results === 0 ? { toolCalls: [{ name: "goal_claim", args: { summary: "done.txt exists", evidence: { C1: "done.txt" } } }] } : { text: "claimed" }
      return turn.results === 0 ? hold : { text: "Holding for the owner." }
    }), { ".opencode/goals/bless-form/goal.yaml": BLESS_GOAL, "done.txt": "done\n" })
    try {
      const sessionID = await newSession(host)
      await host.client.session.command({ sessionID, name: "goal", text: "start bless-form" } as any)
      const started = await waitStatus(host, ["waiting"], 30000, "bless-form")
      const sha = commit(host, "oracle.txt", "owner-directed oracle update\n", "test: owner oracle update")

      await host.client.session.prompt({ sessionID, text: "CLAIM_NOW after the owner commit" } as any)
      const verdict = await find(host, "bless-form", (e) => e.type === "verdict")
      expect((verdict.lines as string[]).some((l) => l.startsWith("INTEGRITY") && l.includes("oracle.txt"))).toBe(true)

      // The host creates the form itself: the exact path, the exact commit and its provenance.
      const form = await formWith(host, sessionID, `Bless oracle.txt at ${sha.slice(0, 12)}`)
      const question = form.fields[0].title as string
      expect(question).toContain("committed history since the run baseline")
      expect(question).toContain(`/goal bless bless-form oracle.txt ${sha}`)
      expect(question).toContain('owner "test: owner oracle update"')
      expect(form.fields[0].options.map((o: any) => o.label)).toEqual([`Bless oracle.txt at ${sha.slice(0, 12)}`, `Rebase baseline to ${sha.slice(0, 12)}`, "Cancel operation"])
      expect(await find(host, "bless-form", (e) => e.type === "decision-form-asked" && e.presentation === "native-form")).toMatchObject({ kind: "protected-change" })

      // One click runs the existing bless act with exactly that path and commit.
      await choose(host, sessionID, form, `Bless oracle.txt at ${sha.slice(0, 12)}`)
      const receipt = await find(host, "bless-form", (e) => e.type === "protected-bless")
      expect(receipt).toMatchObject({ by: "owner", path: "oracle.txt", commit: sha, requested: sha, runId: started.runId, lock: started.lock, actorSessionID: sessionID })
      expect(await find(host, "bless-form", (e) => e.type === "decision-resolved" && e.action === "bless")).toMatchObject({ kind: "protected-change", arg: `oracle.txt ${sha}`, ok: true })
      expect(await find(host, "bless-form", (e) => e.type === "authority-act" && e.action === "bless")).toMatchObject({ source: "form", standing: "worker-session-form", authority: "guardrail" })
      expect((await run(host, "bless-form")).blessed).toEqual([expect.objectContaining({ path: "oracle.txt", commit: sha })])
      expect((await run(host, "bless-form")).base.commit).toBe(started.base.commit)

      // The next claim no longer trips INTEGRITY on the blessed path.
      await waitStatus(host, ["waiting", "complete"], 30000, "bless-form")
      if ((await run(host, "bless-form")).status !== "complete") {
        await host.client.session.prompt({ sessionID, text: "CLAIM_NOW after the blessing" } as any)
        await waitStatus(host, ["complete"], 60000, "bless-form")
      }
      const last = (await ledger(host, "bless-form")).filter((e) => e.type === "verdict").at(-1)
      expect((last.lines as string[]).filter((l) => l.startsWith("INTEGRITY"))).toEqual([])
    } finally {
      await host.stop()
    }
  }, 300000)

  test("AC1 on a 2.0 host (no native forms): the same review rides the TUI decision and the typed path", async () => {
    const host = await goalHost(script((_req: ChatRequest, turn) => {
      if (turn.trigger.includes("CLAIM_NOW")) return turn.results === 0 ? { toolCalls: [{ name: "goal_claim", args: { summary: "done.txt exists", evidence: { C1: "done.txt" } } }] } : { text: "claimed" }
      return turn.results === 0 ? hold : { text: "Holding for the owner." }
    }), { ".opencode/goals/bless-form/goal.yaml": BLESS_GOAL, "done.txt": "done\n" }, { plugin: { package: process.env.OCGOAL_GIT_SPEC ?? PLUGIN, options: { nativeForms: false } } as unknown as string })
    try {
      const sessionID = await newSession(host)
      await host.client.session.command({ sessionID, name: "goal", text: "start bless-form" } as any)
      await waitStatus(host, ["waiting"], 30000, "bless-form")
      const sha = commit(host, "oracle.txt", "owner-directed oracle update\n", "test: owner oracle update")
      await host.client.session.prompt({ sessionID, text: "CLAIM_NOW after the owner commit" } as any)
      const decision = await find(host, "bless-form", (e) => e.type === "decision" && e.kind === "protected-change")
      expect(decision.choices).toContainEqual({ label: `Bless oracle.txt at ${sha.slice(0, 12)}`, act: "bless", arg: `oracle.txt ${sha}` })
      expect((await ledger(host, "bless-form")).some((e) => e.type === "decision-form-asked" && e.presentation === "native-form")).toBe(false)
      // The typed command the review names still works and settles the review.
      await host.client.session.command({ sessionID, name: "goal", text: `bless oracle.txt ${sha}` } as any)
      expect(await find(host, "bless-form", (e) => e.type === "protected-bless")).toMatchObject({ path: "oracle.txt", commit: sha })
      expect(await find(host, "bless-form", (e) => e.type === "decision-resolved" && e.action === "bless")).toMatchObject({ kind: "protected-change", ok: true })
    } finally {
      await host.stop()
    }
  }, 300000)

  test("an uncommitted worker edit of a protected path offers no bless form", async () => {
    const host = await goalHost(script((_req: ChatRequest, turn) => {
      if (turn.trigger.includes("CLAIM_NOW")) return turn.results === 0 ? { toolCalls: [{ name: "goal_claim", args: { summary: "done.txt exists", evidence: { C1: "done.txt" } } }] } : { text: "claimed" }
      return turn.results === 0 ? hold : { text: "Holding for the owner." }
    }), { ".opencode/goals/bless-form/goal.yaml": BLESS_GOAL, "done.txt": "done\n", "oracle.txt": "original\n" })
    try {
      const sessionID = await newSession(host)
      await host.client.session.command({ sessionID, name: "goal", text: "start bless-form" } as any)
      await waitStatus(host, ["waiting"], 30000, "bless-form")
      writeFileSync(join(host.project, "oracle.txt"), "edited in the working copy\n")
      await host.client.session.prompt({ sessionID, text: "CLAIM_NOW after an uncommitted edit" } as any)
      const verdict = await find(host, "bless-form", (e) => e.type === "verdict")
      expect((verdict.lines as string[]).some((l) => l.startsWith("INTEGRITY") && l.includes("oracle.txt"))).toBe(true)
      await waitStatus(host, ["waiting"], 30000, "bless-form")
      expect((await ledger(host, "bless-form")).some((e) => e.type === "decision" && e.kind === "protected-change")).toBe(false)
      expect((await forms(host, sessionID)).some((f) => JSON.stringify(f).includes("Bless oracle.txt"))).toBe(false)
    } finally {
      await host.stop()
    }
  }, 300000)

  test("AC3: rebase, bless, approve, reject and resume are each reachable from a native form with their context", async () => {
    const GOAL = `schema: goal/v1
id: acts
title: Every owner act from a form
intent: {verbatim: "the owner acts on the goal from native forms only"}
outcome: done.txt exists and the owner signs off
non_goals: [typed commands]
criteria:
  - id: C1
    statement: the owner signs off the plan
    check: {kind: human, ask: "Is the plan good?"}
  - id: C2
    statement: done.txt SHALL exist
    check: {kind: file, path: done.txt}
protect: ["oracle.txt"]
verification: {mode: host, max_rejections: 5}
`
    const host = await goalHost(script((_req: ChatRequest, turn) => {
      if (turn.trigger.includes("goal started") && turn.results === 0) return { toolCalls: [{ name: "goal_claim", args: { summary: "asks for sign-off", evidence: { C1: "owner reviews", C2: "done.txt" } } }] }
      return turn.results === 0 ? hold : { text: "Holding for the owner." }
    }), { ".opencode/goals/acts/goal.yaml": GOAL, "done.txt": "done\n" })
    try {
      const sessionID = await newSession(host)
      const rpc = (host.client as any).rpc(GoalRpc)
      await host.client.session.command({ sessionID, name: "goal", text: "start acts" } as any)
      const started = await waitStatus(host, ["needs_review"], 60000, "acts")
      const sha = commit(host, "oracle.txt", "owner oracle\n", "test: owner oracle for acts")
      // Clear the composer: the needs_review question-tool review is not the one under test.
      for (const f of await forms(host, sessionID)) await (host.client.session.form as any).cancel({ sessionID, formID: f.id }).catch(() => {})

      // One form lists every act that applies now, each with its context.
      const opened = await rpc.acts({ sessionID })
      expect(opened).toMatchObject({ ok: true })
      let form = await formWith(host, sessionID, "Owner acts for acts")
      const labels = form.fields[0].options.map((o: any) => o.label)
      expect(labels).toEqual(["Resume acts", "Approve C1", "Reject C1", `Bless oracle.txt at ${sha.slice(0, 12)}`, `Rebase baseline to ${sha.slice(0, 12)}`, "Cancel operation"])
      const described = (label: string) => form.fields[0].options.find((o: any) => o.label === label).description as string
      expect(described("Resume acts")).toContain("needs_review")
      expect(described("Approve C1")).toContain("the owner signs off the plan")
      expect(described(`Bless oracle.txt at ${sha.slice(0, 12)}`)).toContain("test: owner oracle for acts")
      expect(described(`Rebase baseline to ${sha.slice(0, 12)}`)).toContain("protected: oracle.txt")
      expect(form.fields[0].title).toContain(`Status: needs_review`)

      // reject
      await choose(host, sessionID, form, "Reject C1")
      expect(await find(host, "acts", (e) => e.type === "reject" && e.criterion === "C1")).toMatchObject({ actorSessionID: sessionID })
      expect((await run(host, "acts")).criteria.C1).toMatchObject({ status: "fail", by: "human" })

      // approve
      await rpc.acts({ sessionID })
      form = await formWith(host, sessionID, "Owner acts for acts")
      await choose(host, sessionID, form, "Approve C1")
      expect(await find(host, "acts", (e) => e.type === "approve" && e.criterion === "C1")).toMatchObject({ actorSessionID: sessionID })
      await until(async () => ((await run(host, "acts")).status !== "verifying" ? true : undefined), 30000)
      for (const f of await forms(host, sessionID)) await (host.client.session.form as any).cancel({ sessionID, formID: f.id }).catch(() => {})

      // bless
      await rpc.acts({ sessionID })
      form = await formWith(host, sessionID, "Owner acts for acts")
      await choose(host, sessionID, form, `Bless oracle.txt at ${sha.slice(0, 12)}`)
      expect(await find(host, "acts", (e) => e.type === "protected-bless")).toMatchObject({ path: "oracle.txt", commit: sha })

      // rebase
      await rpc.acts({ sessionID })
      form = await formWith(host, sessionID, "Owner acts for acts")
      await choose(host, sessionID, form, `Rebase baseline to ${sha.slice(0, 12)}`)
      expect(await find(host, "acts", (e) => e.type === "baseline-rebase")).toMatchObject({ from: started.base.commit, to: sha })

      // resume
      const stopped = (await run(host, "acts")).status
      expect(["paused", "needs_review"]).toContain(stopped)
      await rpc.acts({ sessionID })
      form = await formWith(host, sessionID, "Owner acts for acts")
      await choose(host, sessionID, form, "Resume acts")
      expect(await find(host, "acts", (e) => e.type === "resumed")).toMatchObject({ by: "owner" })
      for (const act of ["reject", "approve", "bless", "rebase", "resume"])
        expect(await find(host, "acts", (e) => e.type === "decision-resolved" && e.action === act)).toMatchObject({ kind: "owner-acts", ok: true })
    } finally {
      await host.stop()
    }
  }, 300000)
})
