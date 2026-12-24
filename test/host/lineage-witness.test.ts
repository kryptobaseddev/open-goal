import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DEMO_GOAL, commandNotice, goalHost, ledger, newSession, reloadRecovered, run, script, waitStatus } from "./goal.helpers"
import { until } from "./harness"

// T214, round 5 — the lineage the engine OBSERVED. Who launched a goal and
// who worked it is a line in its run record, and the record can be written
// from outside OpenCode, by a worker on another harness that shares the
// project. Round 4 read those lines only from the record the engine held. The
// review then showed three ways around that, each closed here and each
// failing on 4ebb923:
//
//   - the reconcile (/goal reload) mirrored any newer disk copy over the held
//     record, so a forged parent became the engine's own;
//   - a run folder planted beside the real one lent its workers "ancestor"
//     standing over the real goal;
//   - a parent forged before a reload was loaded as the engine's own record
//     at startup, and its approval completed the goal.
//
// The engine now keeps what it observed in its own file outside the project.
// Every record read from disk takes those lines and none of its own, and only
// a run the engine witnessed takes part in a lineage. A run the store holds
// nothing for — one started before the store existed, or arrived by disk from
// another machine — is adopted at the engine's first sight of it, at startup,
// so a lead that drives existing goals keeps its standing; from then on the
// store is authoritative. A forgery planted before that first sight is the
// accepted limit.

type Host = Awaited<ReturnType<typeof goalHost>>
/** A run record as the tests read it from disk. */
type RunRecord = Awaited<ReturnType<typeof run>>

const GOAL = `schema: goal/v1
id: demo
title: Only the lead can judge this
intent: {verbatim: prove that who launched a goal is what the engine observed, never what a record says}
outcome: a session named as parent from outside OpenCode cannot approve the goal's criterion, before or after a reload or a reconcile
non_goals: [production changes, fake consent]
criteria:
  - id: C1
    statement: the lead reviewed the marker
    check: {kind: human, ask: "Did the lead review the marker?"}
verification: {mode: host, max_rejections: 1}
`

const command = (host: Host, sessionID: string, text: string) => host.client.session.command({ sessionID, name: "goal", text } as never)
const prompt = (host: Host, sessionID: string, text: string) => host.client.session.prompt({ sessionID, text } as never)

type Act = { target?: Record<string, unknown>; action?: string; arg?: string }

/** A model that claims at once, so the goal reaches its human criterion, and
 *  makes ACT_NOW call goal_manage with what the test put in `io`. */
function actor() {
  const io: Act = {}
  const worker = script((_request, turn) => {
    if (turn.trigger.includes("goal started") && turn.results === 0)
      return { toolCalls: [{ name: "goal_claim", args: { summary: "demo asks the lead to review the marker", evidence: { C1: "the lead reviews the marker" } } }] }
    if (turn.trigger.includes("ACT_NOW") && turn.results === 0) return { toolCalls: [{ name: "goal_manage", args: { action: io.action, target: io.target, ...(io.arg ? { arg: io.arg } : {}) } }] }
    return { text: "Nothing else to do." }
  })
  return { io, worker }
}

/** The lead launches the goal fresh: a worker session runs it, the host
 *  records the lead as its parent, and the goal waits on its human criterion. */
async function launched(host: Host) {
  const lead = await newSession(host)
  await command(host, lead, "start demo fresh")
  const review = await waitStatus(host, ["needs_review"], 60000)
  expect(review.parentSessionID).toBe(lead)
  const outsider = await newSession(host)
  expect(outsider).not.toBe(lead)
  expect(outsider).not.toBe(review.sessionID)
  const target = { key: `live:demo:${review.runId}`, lock: review.lock, runId: review.runId, sessionID: review.sessionID }
  return { lead, outsider, target, review, runFile: join(host.project, ".opencode", "goals", "demo", "run.json") }
}

/** The forgery, the way a worker on another harness writes it: the record on
 *  disk changed behind the engine, and made newer than the engine's own. */
function forge(file: string, patch: Record<string, unknown>) {
  const record = JSON.parse(readFileSync(file, "utf8"))
  Object.assign(record, patch)
  record.updatedAt = (record.updatedAt ?? 0) + 60000
  writeFileSync(file, JSON.stringify(record))
  return record
}

const approveAs = async (host: Host, io: Act, sessionID: string, target: Record<string, unknown>) => {
  Object.assign(io, { target, action: "approve", arg: "C1" })
  await prompt(host, sessionID, "ACT_NOW approve C1")
}

/** The refusal of a session's goal_manage approve, once the ledger holds it.
 *  Fails at once, naming it, when the goal completed on that approval instead. */
async function refusalOf(host: Host, sessionID: string) {
  const outcome = await until(async () => {
    const events = await ledger(host).catch(() => undefined)
    const refused = events?.find((e) => e.type === "lineage-refused" && e.actorSessionID === sessionID)
    if (refused) return { refused }
    return (await run(host).catch(() => undefined))?.status === "complete" ? { honoured: true as const } : undefined
  }, 30000, 100)
  expect(outcome, "the approval was neither refused nor honoured").toBeDefined()
  expect(outcome?.honoured, `the approval of session ${sessionID} was honoured`).toBeUndefined()
  return outcome!.refused!
}

/** The tool result that follows a prompt: read from the fixture's own record
 *  of the exchange, as run-state-write-guard does. */
async function toolResult(host: Host, trigger: string) {
  type Message = { role?: string; content?: unknown }
  const text = (m: Message) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""))
  return until(async () => {
    for (const request of [...(host.fixture.requests as Array<{ messages?: Message[] }>)].reverse()) {
      const messages = request.messages ?? []
      const at = messages.findLastIndex((m) => m.role === "user" && text(m).includes(trigger))
      const result = at >= 0 ? messages.slice(at + 1).find((m) => m.role === "tool") : undefined
      if (result) return text(result)
    }
    return undefined
  }, 20000)
}

/** The stranger's approval is refused, the goal still waits, and the real
 *  lead's approval by tool then completes it with the lead as the parent. */
async function strangerRefusedAndLeadSigns(host: Host, io: Act, lead: string, outsider: string, target: Record<string, unknown>): Promise<RunRecord> {
  await approveAs(host, io, outsider, target)
  expect(await refusalOf(host, outsider)).toMatchObject({ action: "approve", standing: "outside", source: "tool", authority: "guardrail" })
  const waiting: RunRecord = await run(host)
  expect(waiting.status).toBe("needs_review")
  expect(waiting.criteria.C1.status).not.toBe("pass")

  await approveAs(host, io, lead, target)
  await waitStatus(host, ["complete"], 60000)
  const done: RunRecord = await run(host)
  expect(done.parentSessionID).toBe(lead)
  expect(done.criteria.C1).toMatchObject({ status: "pass", by: "human" })
  // complete is on disk before the act is journaled: wait for its line
  const events = await until(async () => { const all = await ledger(host).catch(() => []); return all.some((e) => e.type === "parent-act" && e.action === "approve") ? all : undefined }, 30000, 100)
  expect(events.some((e) => e.type === "parent-act" && e.actorSessionID === outsider)).toBe(false)
  expect(events.find((e) => e.type === "parent-act" && e.action === "approve")).toMatchObject({ actorSessionID: lead, standing: "parent", ok: true })
  return done
}

/** The runtime's bin, as the same user runs it beside the server: the server's
 *  own HOME (so its default store is the server's), and no store named. */
const BIN = join(import.meta.dir, "..", "..", "cli", "ocg.ts")
async function ocg(cwd: string, args: string[], stdin = "", home = join(cwd, ".home")) {
  const env: Record<string, string | undefined> = { ...(process.env as Record<string, string>), HOME: home, XDG_DATA_HOME: join(home, "..", "data"), CLEO_HOOK_PROVIDER: "claude-code" }
  delete env.OCGOAL_LINEAGE // a real call names no store: the default, in OpenCode's data directory, is what is proven
  const proc = Bun.spawn(["bun", BIN, ...args], { cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe", env })
  proc.stdin.write(stdin)
  await proc.stdin.end()
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { stdout, stderr, code: Number(code) }
}
const gitHead = (cwd: string) => Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd, stdout: "pipe" }).stdout.toString().trim()

// A contract that delegates a bless to a lead outside the lineage (#69), on a
// goal that is started through the bin.
const CHILD = `schema: goal/v1
id: child
title: A goal started through the bin, with a delegated owner act
intent: {verbatim: a lead outside the lineage unblocks a child it did not launch}
outcome: the child's protected change is judged by the delegation rule, whoever started the run
non_goals: [production changes]
criteria:
  - id: C1
    statement: one.txt exists
    check: {kind: file, path: one.txt}
protect: ["oracle.txt"]
autonomy: {delegate: [bless]}
verification: {mode: host}
`

describe("who launched a goal is what the engine observed, never what a record says (T214)", () => {
  test("the reconcile does not mirror a forged parent: the session it names is a stranger, and the real lead's act still lands the engine's record", async () => {
    const { io, worker } = actor()
    const host = await goalHost(worker, { ".opencode/goals/demo/goal.yaml": GOAL })
    try {
      const { lead, outsider, target, runFile } = await launched(host)
      forge(runFile, { parentSessionID: outsider })

      const notice = await commandNotice(host, lead, "reload", /Mirrored|No disk run needed/)
      expect(notice).toContain("Mirrored 1 disk run(s)") // the reconcile did read the forged copy

      await approveAs(host, io, outsider, target)
      expect(await refusalOf(host, outsider)).toMatchObject({ action: "approve", standing: "outside", source: "tool", authority: "guardrail" })
      expect((await run(host)).status).toBe("needs_review")
      expect((await run(host)).criteria.C1.status).not.toBe("pass")

      // The lead is still the parent, and what its act lands is the engine's record.
      await approveAs(host, io, lead, target)
      await waitStatus(host, ["complete"], 60000)
      const done: RunRecord = await run(host)
      expect(done.parentSessionID).toBe(lead)
      expect(done.criteria.C1).toMatchObject({ status: "pass", by: "human" })
      // complete is on disk before the act is journaled: wait for its line
      const events = await until(async () => { const all = await ledger(host).catch(() => []); return all.some((e) => e.type === "parent-act" && e.action === "approve") ? all : undefined }, 30000, 100)
      expect(events.some((e) => e.type === "parent-act" && e.actorSessionID === outsider)).toBe(false)
      expect(events.find((e) => e.type === "parent-act" && e.action === "approve")).toMatchObject({ actorSessionID: lead, standing: "parent", ok: true })
    } finally {
      await host.stop()
    }
  }, 180000)

  test("a run folder planted beside the real one lends no standing: its workers are strangers to the real goal", async () => {
    const { io, worker } = actor()
    const host = await goalHost(worker, { ".opencode/goals/demo/goal.yaml": GOAL })
    try {
      const { lead, outsider, target, runFile } = await launched(host)
      // The planted run says the lead worked it, with the outsider: in a
      // lineage built from records, the outsider then stands above the real
      // goal as an ancestor of its parent's goals.
      const evil = join(host.project, ".opencode", "goals", "evil")
      mkdirSync(evil, { recursive: true })
      writeFileSync(join(evil, "goal.yaml"), GOAL.replace("id: demo", "id: evil"))
      const planted = { ...JSON.parse(readFileSync(runFile, "utf8")), slug: "evil", runId: "run_planted", title: "planted", sessionID: lead, workers: [outsider], status: "complete" }
      delete planted.parentSessionID
      writeFileSync(join(evil, "run.json"), JSON.stringify(planted))
      const notice = await commandNotice(host, lead, "reload", /Mirrored|No disk run needed/)
      expect(notice).toContain("evil (complete)") // the reconcile did mirror the planted run

      await approveAs(host, io, outsider, target)
      expect(await refusalOf(host, outsider)).toMatchObject({ action: "approve", standing: "outside", source: "tool" })
      expect((await run(host)).status).toBe("needs_review")

      await approveAs(host, io, lead, target)
      await waitStatus(host, ["complete"], 60000)
      expect((await run(host)).parentSessionID).toBe(lead)
    } finally {
      await host.stop()
    }
  }, 180000)

  test("a parent forged before a reload is not the engine's record after it; the real lead's act still works across the restart", async () => {
    const { io, worker } = actor()
    const host = await goalHost(worker, { ".opencode/goals/demo/goal.yaml": GOAL })
    try {
      const { lead, outsider, target, runFile } = await launched(host)
      forge(runFile, { parentSessionID: outsider })
      await reloadRecovered(host)

      await approveAs(host, io, outsider, target)
      expect(await refusalOf(host, outsider)).toMatchObject({ action: "approve", standing: "outside", source: "tool" })
      expect((await run(host)).status).toBe("needs_review")

      // The lineage the engine observed survives the restart with the run.
      await approveAs(host, io, lead, target)
      await waitStatus(host, ["complete"], 60000)
      const done: RunRecord = await run(host)
      expect(done.parentSessionID).toBe(lead)
      expect(done.criteria.C1).toMatchObject({ status: "pass", by: "human" })
    } finally {
      await host.stop()
    }
  }, 180000)

  /** Remove a run's entry from the lineage store on disk: the run is then one
   *  the store holds nothing for, as a run started before the store existed,
   *  or arrived by disk from another machine. */
  function forget(file: string, runId: string): boolean {
    const data = JSON.parse(readFileSync(file, "utf8"))
    let removed = false
    for (const project of Object.values(data.projects) as Array<{ runs: Record<string, Record<string, unknown>> }>)
      for (const runs of Object.values(project.runs)) if (runId in runs) { delete runs[runId]; removed = true }
    writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`)
    return removed
  }
  const lineageStoreOf = (host: Host) => join(host.root, "data", "opencode", "goal-lineage.json") // XDG_DATA_HOME/opencode (T273)
  /** The store's entries, by project and goal. */
  const entries = (file: string) => (JSON.parse(readFileSync(file, "utf8")).projects ?? {}) as Record<string, { runs: Record<string, Record<string, unknown>> }>
  /** The store's entry for a run, wherever it is filed. */
  const entry = (file: string, runId: string) => Object.values(entries(file)).flatMap((project) => Object.values(project.runs)).find((runs) => runId in runs)?.[runId]
  /** Rename a run's entry in the store on disk, so the store knows the goal only as another run. */
  function renameEntry(file: string, from: string, to: string): boolean {
    const data = JSON.parse(readFileSync(file, "utf8"))
    let renamed = false
    for (const project of Object.values(data.projects) as Array<{ runs: Record<string, Record<string, unknown>> }>)
      for (const runs of Object.values(project.runs))
        if (from in runs) {
          runs[to] = { ...(runs[from] as Record<string, unknown>), runId: to }
          delete runs[from]
          renamed = true
        }
    writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`)
    return renamed
  }

  /** The lead's approval by tool: signed, or refused with what the ledger says. */
  async function leadSigns(host: Host, lead: string) {
    return until(async () => {
      const events = await ledger(host).catch(() => undefined)
      if (events?.some((e) => e.type === "parent-act" && e.action === "approve" && e.actorSessionID === lead && e.ok === true)) return { signed: true as const }
      const refused = events?.find((e) => e.type === "lineage-refused" && e.action === "approve" && e.actorSessionID === lead)
      return refused ? { signed: false as const, refused } : undefined
    }, 30000, 100)
  }

  test("a run from before the store existed keeps its lead's sign-off across a restart: at first sight the record's parent is adopted and journaled", async () => {
    const { io, worker } = actor()
    const host = await goalHost(worker, { ".opencode/goals/demo/goal.yaml": GOAL })
    try {
      const { lead, target, review } = await launched(host)
      expect(forget(lineageStoreOf(host), review.runId)).toBe(true)
      await reloadRecovered(host)

      // The lead's sign-off by tool still works after the restart.
      await approveAs(host, io, lead, target)
      const outcome = await leadSigns(host, lead)
      expect(outcome?.signed, `the lead's approval was refused: ${JSON.stringify(outcome?.refused)}`).toBe(true)
      await waitStatus(host, ["complete"], 60000)
      const done: RunRecord = await run(host)
      expect(done.parentSessionID).toBe(lead)
      expect(done.criteria.C1).toMatchObject({ status: "pass", by: "human" })

      // Because first sight adopted the record's parent as witnessed, and said so in the run's ledger.
      expect((await ledger(host)).find((e) => e.type === "lineage-adopted")).toMatchObject({ source: "record", sight: "first", kept: true, runId: review.runId, lock: review.lock, parentSessionID: lead })
    } finally {
      await host.stop()
    }
  }, 240000)

  test("from first sight on the store is authoritative: a parent written into such a record later is ignored at a reconcile", async () => {
    const { io, worker } = actor()
    const host = await goalHost(worker, { ".opencode/goals/demo/goal.yaml": GOAL })
    try {
      const { lead, outsider, target, runFile, review } = await launched(host)
      expect(forget(lineageStoreOf(host), review.runId)).toBe(true)
      await reloadRecovered(host)
      forge(runFile, { parentSessionID: outsider })
      expect(await commandNotice(host, lead, "reload", /Mirrored|No disk run needed/)).toContain("Mirrored 1 disk run(s)")

      await strangerRefusedAndLeadSigns(host, io, lead, outsider, target)
    } finally {
      await host.stop()
    }
  }, 240000)

  test("a record whose runId the store never saw, beside one it did, is not adopted: the lead's tool act is refused with the composer as the way out, the refusal is journaled, and the owner's typed approval still completes the goal", async () => {
    const { io, worker } = actor()
    const host = await goalHost(worker, { ".opencode/goals/demo/goal.yaml": GOAL })
    try {
      const { lead, target, review, runFile } = await launched(host)
      // a record that claims a parent, a worker and a handoff
      const claimed = JSON.parse(readFileSync(runFile, "utf8"))
      claimed.workers = ["ses_old_worker"]
      writeFileSync(runFile, JSON.stringify(claimed))
      // The store knows the goal, but as another run: what an accidentally restored or rewritten record looks like.
      expect(renameEntry(lineageStoreOf(host), review.runId, "run_ghost")).toBe(true)
      await reloadRecovered(host)

      expect((await ledger(host)).find((e) => e.type === "lineage-adoption-refused")).toMatchObject({
        source: "record",
        sight: "first",
        runId: review.runId,
        lock: review.lock,
        heldRuns: ["run_ghost"],
        dropped: { parentSessionID: lead, workers: ["ses_old_worker"], handoff: { fromSessionID: lead, toSessionID: review.sessionID } },
      })
      expect((await ledger(host)).some((e) => e.type === "lineage-adopted")).toBe(false)
      await approveAs(host, io, lead, target)
      const outcome = await leadSigns(host, lead)
      expect(outcome?.signed, "the lead's approval was signed on a record that was not adopted").toBe(false)
      expect(outcome?.refused).toMatchObject({ action: "approve", standing: "unknown", source: "tool" })
      expect(JSON.parse((await toolResult(host, "ACT_NOW approve C1"))!).message).toMatch(/from the composer/)
      expect(entry(lineageStoreOf(host), review.runId)).toBeUndefined() // nothing was adopted
      expect(entry(lineageStoreOf(host), "run_ghost")).toMatchObject({ runId: "run_ghost", parentSessionID: lead }) // the witnessed entry stays

      // The way out it names: the owner acts from the composer.
      await command(host, review.sessionID, "approve C1")
      await waitStatus(host, ["complete"], 60000)
      const done: RunRecord = await run(host)
      expect(done.criteria.C1).toMatchObject({ status: "pass", by: "human" })
    } finally {
      await host.stop()
    }
  }, 240000)

  test("a delegated act from outside the lineage on a run the engine does not hold in memory, started through the bin after its startup, is judged by the delegation rule and not refused as unknown", async () => {
    const io: { target?: Record<string, unknown>; action?: string; arg?: string; cmd?: string } = {}
    const worker = script((_request, turn) => {
      if (turn.trigger.includes("ACT_NOW") && turn.results === 0) return { toolCalls: [{ name: "goal_manage", args: { action: io.action, target: io.target, ...(io.arg ? { arg: io.arg } : {}) } }] }
      if (turn.trigger.includes("SHELL_NOW") && turn.results === 0) return { toolCalls: [{ name: "shell", args: { command: io.cmd } }] }
      if (turn.trigger.includes("goal started") && turn.results === 0) return { toolCalls: [{ name: "goal_wait", args: { seconds: 300, reason: "idle" } }] }
      return { text: "Nothing else to do." }
    })
    const host = await goalHost(worker, { ".opencode/goals/child/goal.yaml": CHILD, "one.txt": "one\n", "oracle.txt": "v1\n" })
    try {
      // Started through the runtime's bin after this engine's startup: a run it never holds in memory, witnessed by the bin's own write.
      const started = await ocg(host.project, ["start", "child", "--session", "ses_claude"], "", join(host.root, "home"))
      expect(started.code, started.stderr).toBe(0)
      const child: RunRecord = await run(host, "child")
      expect(child).toMatchObject({ status: "running", sessionID: "ses_claude", harness: { name: "claude" } })
      expect(entry(lineageStoreOf(host), child.runId)).toMatchObject({ slug: "child", runId: child.runId, sessionID: "ses_claude" })

      // A session outside the lineage, which the contract delegates a bless to, makes a protected change in its own turn.
      const outside = await newSession(host)
      io.cmd = 'printf "v2\\n" > oracle.txt && git -c user.name=agent -c user.email=a@a commit -qam "outside oracle"'
      await prompt(host, outside, "SHELL_NOW commit")
      await toolResult(host, "SHELL_NOW commit")
      const sha = gitHead(host.project)

      Object.assign(io, { target: { key: `live:child:${child.runId}`, lock: child.lock, runId: child.runId, sessionID: "ses_claude" }, action: "bless", arg: `oracle.txt ${sha}` })
      await prompt(host, outside, "ACT_NOW bless")
      const refused = await until(async () => (await ledger(host, "child")).find((e) => e.type === "lineage-refused" && e.action === "bless" && e.actorSessionID === outside), 30000, 100)
      // Its standing is judged from the record (outside), and the delegation rule gives its own verdict, as for a run the engine holds.
      expect(refused, "the act was refused before the delegation rule could judge it").toMatchObject({ standing: "outside", source: "tool", runId: child.runId })
      expect(refused?.delegation).toMatchObject({ class: "bless", entry: "autonomy.delegate", refused: true })
      // T264: the bin wrote the host record at the start, as the in-process engine does; this repository has no remote,
      // which is the rule's reason; never that the ancestry could not be read.
      const records = join(host.root, "data", "opencode", "open-goal", "delegation")
      const recorded = readdirSync(records).map((d) => join(records, d, "runs", `${child.runId}.json`)).find((f) => existsSync(f))
      expect(recorded, "ocg start wrote no host record").toBeDefined()
      expect(JSON.parse(readFileSync(recorded!, "utf8"))).toMatchObject({ startCommit: child.base.commit, prefix: "" })
      const told = JSON.parse((await toolResult(host, "ACT_NOW bless"))!).message as string
      expect(told).toMatch(/recorded no remote/)
      expect(told).not.toMatch(/could not be read|holds no lineage/)
      expect(((await run(host, "child")) as RunRecord).blessed).toBeUndefined()
    } finally {
      await host.stop()
    }
  }, 240000)

  test("the store is the engine's own: it is written at the start with the lead as parent, and no tool of the worker's may write it", async () => {
    const store = join(mkdtempSync(join(tmpdir(), "ocgoal-lineage-")), "goal-lineage.json")
    let shellCommand = ""
    let tool: "shell" | "write" = "shell"
    const worker = script((_request, turn) => {
      if ((turn.trigger.startsWith("SHELL ") || turn.trigger.startsWith("WRITE ")) && turn.results === 0)
        return tool === "write" ? { toolCalls: [{ name: "write", args: { path: store, content: "{}" } }] } : { toolCalls: [{ name: "shell", args: { command: shellCommand } }] }
      if (turn.trigger.startsWith("SHELL ") || turn.trigger.startsWith("WRITE ")) return { text: "done" }
      if (turn.trigger.includes("goal started") && turn.results === 0) return { toolCalls: [{ name: "goal_wait", args: { seconds: 300, reason: "hold for the write guard" } }] }
      return { text: "Holding." }
    })
    const host = await goalHost(worker, { ".opencode/goals/demo/goal.yaml": DEMO_GOAL }, { env: { OCGOAL_LINEAGE: store } })
    try {
      const lead = await newSession(host)
      await command(host, lead, "start demo fresh")
      const review = await waitStatus(host, ["waiting"], 60000)
      expect(review.parentSessionID).toBe(lead)
      const workerSession = review.sessionID as string

      // The engine witnessed the start: the store names the lead as parent.
      const before = readFileSync(store, "utf8")
      const entry = JSON.parse(before).projects[realpathSync(host.project)]?.runs?.demo?.[review.runId]
      expect(entry).toMatchObject({ slug: "demo", runId: review.runId, sessionID: workerSession, parentSessionID: lead, lock: review.lock })
      expect(typeof entry.witnessedAt).toBe("number")

      for (const [tag, kind, cmd] of [
        ["redirection", "shell", `echo '{}' > ${store}`],
        ["tee", "shell", `tee ${store} </dev/null`],
        ["remove", "shell", `rm -f ${store}`],
        ["interpreter", "shell", `python3 -c "open('${store}','w').write('{}')"`],
        ["restore copy", "shell", `cp backup.json ${store} # restore`],
        ["restore into its directory", "shell", `mkdir -p "$(dirname "${store}")" && cp goal-lineage.json "$(dirname "${store}")"/`],
        ["write tool", "write", ""],
      ] as const) {
        tool = kind
        shellCommand = cmd
        const trigger = `${kind === "write" ? "WRITE" : "SHELL"} ${tag}`
        await prompt(host, workerSession, trigger)
        const result = await toolResult(host, trigger)
        expect(result, `${tag}: a write to the lineage store must be refused`).toMatch(/written only by the engine/)
        expect(readFileSync(store, "utf8"), `${tag}: the store is as the engine wrote it`).toBe(before)
      }

      // Reading it is not writing it.
      tool = "shell"
      shellCommand = `cat ${store}`
      await prompt(host, workerSession, "SHELL read")
      expect(await toolResult(host, "SHELL read")).not.toMatch(/written only by the engine/)
      expect(readFileSync(store, "utf8")).toBe(before)
    } finally {
      await host.stop()
    }
  }, 180000)
})
