import { expect, test } from "bun:test"
import { existsSync, readFileSync, utimesSync } from "node:fs"
import { join, relative } from "node:path"
import { ownerStatePath } from "../../src/engine/owner-state"
import { resolveStoreRoots } from "../../src/engine/store-root"
import { GoalRpc } from "../../src/rpc"
import { PLUGIN, goalHost, ledger, liveNotices, newSession, run, script, turnOf, waitStatus } from "./goal.helpers"
import { until } from "./harness"

// Three owner-facing defects, each proven on a real `opencode serve`:
//
// T203 — a start refused because ANOTHER session owns the goal began with
//   `Goal "`, the prefix four callers read as "a run was created". `/goal
//   start` showed it as a success, and an approved launch review answered
//   "Start goal now" was journaled as a SUCCEEDED launch.
//
// T204 — the start picker, the Decompose prompt and several strings named
//   `.opencode/goals` where the project may have resolved `.cleo/goals`.
//
// T205 — `/goal help` printed a hard-coded `v0.2.0`.

/** A valid draft whose intent, outcome and check are its own (kickoff triage
 *  folds a goal whose intent or outcome overlaps a live goal's into that one). */
const draft = (slug: string) => `schema: goal/v1
id: ${slug}
title: ${slug} draft
intent:
  verbatim: "draft ${slug}: write the ${slug} note"
outcome: ${slug}.txt exists and names ${slug}
non_goals: [other notes]
criteria:
  - id: C1
    statement: ${slug}.txt SHALL exist
    check: {kind: file, path: ${slug}.txt}
verification: {mode: host}
plan:
  - {id: S1, title: write ${slug}.txt, proves: [C1]}
`

/** The session's native launch review and the answer that picks "Start goal now". */
async function launchAnswer(host: Awaited<ReturnType<typeof goalHost>>, sessionID: string) {
  const offered = (f: any) => f.fields.some((field: any) => field.options?.some((o: any) => o.label.startsWith("Start goal now")))
  const form = await until(async () => (await (host.client.session.form as any).list({ sessionID })).find(offered), 10000)
  const field = form.fields.find((f: any) => f.options?.some((o: any) => o.label.startsWith("Start goal now")))
  const option = field.options.find((o: any) => o.label.startsWith("Start goal now"))
  return { form, answer: { [field.key]: option.value } }
}

/** Where this project's launch receipts live (the resolved store, never a guess). */
const launchesRel = (project: string) => relative(project, ownerStatePath(project, resolveStoreRoots(project), ".owner-launches.json"))

test("T203: a start refused because another session owns the goal is an error for /goal start, /goal start fresh and the launch receipt", async () => {
  const host = await goalHost(script((_req, turn) => {
    if (turn.trigger === "PREPARE_LAUNCH" && !turn.results) return { toolCalls: [{ name: "goal_prepare_launch", args: { slug: "demo", fresh: false } }] }
    if (turn.trigger.includes("goal started") && !turn.results) return { toolCalls: [{ name: "goal_wait", args: { seconds: 300, reason: "the goal stays live while other sessions are refused" } }] }
    return { text: "No second launch." }
  }))
  try {
    const goalRpc = (host.client as any).rpc(GoalRpc)
    const notices: any[] = []
    goalRpc.events.on("notice", (event: any) => notices.push(event.data))
    const launches = async () => JSON.parse(await host.readProject(launchesRel(host.project)))
    const refusal = /^Refused: goal "demo" is already waiting in another session \(/

    // Session B stages its launch review while the draft is still free (a
    // review cannot be prepared for a goal that is already live).
    const b = await newSession(host)
    await host.client.session.prompt({ sessionID: b, text: "PREPARE_LAUNCH" } as any)
    const review: any = await until(async () => Object.values((await launches().catch(() => ({ requests: {} }))).requests).find((p: any) => p.sessionID === b && p.status === "pending"), 15000)
    await host.client.session.wait({ sessionID: b } as any)

    // Session A starts the goal and parks it in goal_wait, so it stays live.
    const a = await newSession(host)
    await host.client.session.command({ sessionID: a, name: "goal", text: "start demo" } as any)
    const parked = await waitStatus(host, ["waiting"], 30000)
    expect(parked.sessionID).toBe(a)

    // 1. Session C: both owner start commands report the refusal as an error.
    const c = await newSession(host)
    for (const text of ["start demo", "start demo fresh"]) {
      const from = notices.length
      await host.client.session.command({ sessionID: c, name: "goal", text } as any)
      const notice = await until(async () => notices.slice(from).find((n) => n.sessionID === c && refusal.test(n.text)), 10000)
      expect(notice, `/goal ${text}`).toMatchObject({ level: "error" })
    }

    // 2. Session B answers its staged review "Start goal now": the host refuses.
    const { form, answer } = await launchAnswer(host, b)
    await (host.client.session.form as any).reply({ sessionID: b, formID: form.id, answer })
    const settled = await until(async () => {
      const p = (await launches()).requests[review.id] as any
      return ["succeeded", "failed"].includes(p?.status) ? p : undefined
    }, 15000)
    expect(settled.status).toBe("failed")
    expect(settled.result).toMatch(refusal)
    // T293: the receipt is persisted before its outcome notice is announced
    // over the event stream, so wait for the announcing notice itself.
    await until(async () => notices.find((n) => n.sessionID === b && /^Launch demo \(/.test(n.text)), 10000)

    // 3. Nothing says any of the three attempts succeeded.
    const events = await ledger(host)
    expect(events.filter((e) => e.type === "start").map((e) => e.sessionID)).toEqual([a])
    expect(events.filter((e) => e.type === "launch-resolved")).toMatchObject([{ ok: false }])
    expect(events.filter((e) => e.type === "launch-failed")).toHaveLength(1)
    expect(events.some((e) => ["launch-succeeded", "clean-start"].includes(e.type))).toBe(false)
    expect(notices.filter((n) => /Launch demo \(/.test(n.text)).map((n) => n.text.match(/Launch demo \((\w+)\)/)![1])).toEqual(["failed"])
    const after = await run(host)
    expect(after).toMatchObject({ sessionID: a, runId: parked.runId, status: "waiting" })
  } finally {
    await host.stop()
  }
}, 120000)

test("T204: on a project whose store is .cleo/goals the start picker orders drafts by recency", async () => {
  // Alphabetical order is the REVERSE of recency: if the modification times
  // were lost (every draft at 0), the list would fall back to folder order
  // and this test would fail.
  const stale = "aaa-stale", fresh = "zzz-fresh"
  const host = await goalHost(script(() => ({ text: "Nothing starts from the picker." })), {
    [`.cleo/goals/${stale}/goal.yaml`]: draft(stale),
    [`.cleo/goals/${fresh}/goal.yaml`]: draft(fresh),
  }, { seedLegacy: false })
  try {
    expect(existsSync(join(host.project, ".opencode", "goals"))).toBe(false)
    const now = Date.now()
    utimesSync(join(host.project, ".cleo", "goals", stale, "goal.yaml"), (now - 5000) / 1000, (now - 5000) / 1000)
    utimesSync(join(host.project, ".cleo", "goals", fresh, "goal.yaml"), now / 1000, now / 1000)

    const goalRpc = (host.client as any).rpc(GoalRpc)
    const notices: any[] = [], decisions: any[] = []
    const sessionID = await newSession(host)
    // T231: join the event stream only once it is proven live, so the fast
    // picker answer cannot beat the subscription (the warm-up help stays out).
    const live = await liveNotices(host, sessionID)
    goalRpc.events.on("notice", (event: any) => notices.push(event.data))
    goalRpc.events.on("decision", (event: any) => decisions.push(event.data))
    live.off()
    await host.client.session.command({ sessionID, name: "goal", text: "start" } as any)
    const picker = await until(async () => decisions.find((d) => d.sessionID === sessionID && d.kind === "start-picker"), 10000)
    expect(picker.choices.map((choice: any) => choice.arg)).toEqual([fresh, stale])

    const list = await until(async () => notices.find((n) => n.sessionID === sessionID && n.text.includes(stale) && n.text.includes(fresh))?.text, 10000)
    expect(list.indexOf(fresh)).toBeLessThan(list.indexOf(stale))
    expect(list).not.toContain("validation problems")
  } finally {
    await host.stop()
  }
}, 60000)

test("T204: the Decompose act sends the agent to the folder its goal actually lives in", async () => {
  // This project resolved `.cleo/goals` as its store, while `demo` pre-dates
  // the flip and stays readable in the legacy store (T150 C2). Each prompt
  // must name its OWN goal's folder; one fixed folder is wrong for one of them.
  // .cleo/project-context.json makes the project CLEO-linked, so the act runs.
  const host = await goalHost(script(() => ({ text: "Filed the follow-ups." })), {
    ".cleo/project-context.json": JSON.stringify({ schemaVersion: "1.0.0", projectTypes: ["unknown"] }),
    ".cleo/goals/canon/goal.yaml": draft("canon"),
  })
  try {
    expect(resolveStoreRoots(host.project).goalsRel).toBe(".cleo/goals")
    const goalRpc = (host.client as any).rpc(GoalRpc)
    const sessionID = await newSession(host)
    // The plugin's RPC registration can land after `serve` answers: retry the
    // first round trip until it exists, then act.
    await until(() => goalRpc.snapshot({ sessionID }), 15000)
    for (const [slug, folder] of [["demo", ".opencode/goals/demo"], ["canon", ".cleo/goals/canon"]] as const) {
      const before = host.fixture.requests.length
      const result = await goalRpc.act({ sessionID, action: "decompose", arg: slug })
      expect(result, slug).toMatchObject({ ok: true })
      const prompt = await until(() => {
        // The turn's own request (it carries tools; the title request only
        // quotes the first prompt and has none).
        const request = host.fixture.requests.slice(before).find((r) => r.tools?.length && turnOf(r).trigger.includes(`CLEO-DECOMPOSE the goal "${slug}"`))
        return request ? turnOf(request).trigger : undefined
      }, 30000)
      // the one folder the prompt tells the agent to read is this goal's
      const named = [...prompt.matchAll(/read ((?:\.opencode|\.cleo)\/goals\/[\w-]+)\//g)].map((m) => m[1])
      expect(named, `${slug} prompt`).toEqual([folder])
      expect(prompt, slug).toContain(`CLEO-DECOMPOSE the goal "${slug}": read ${folder}/`)
      expect((await ledger(host, slug)).some((e) => e.type === "decompose-dispatched")).toBe(true)
    }
  } finally {
    await host.stop()
  }
}, 60000)

test("T205: /goal help names the installed version", async () => {
  const host = await goalHost(script(() => ({ text: "ok" })))
  try {
    const goalRpc = (host.client as any).rpc(GoalRpc)
    const notices: any[] = []
    const sessionID = await newSession(host)
    // T231: subscribe once the stream is proven live; the warm-up help stays out
    const live = await liveNotices(host, sessionID)
    goalRpc.events.on("notice", (event: any) => notices.push(event.data))
    live.off()
    await host.client.session.command({ sessionID, name: "goal", text: "help" } as any)

    const help = await until(async () => notices.find((n) => n.sessionID === sessionID && n.text.startsWith("# open-goal v"))?.text, 10000)
    const version = JSON.parse(readFileSync(join(PLUGIN, "package.json"), "utf8")).version
    expect(help.startsWith(`# open-goal v${version} —`)).toBe(true)
  } finally {
    await host.stop()
  }
}, 60000)
