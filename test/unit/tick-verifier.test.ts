import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { tickVerification } from "../../src/cli/tick-verification"
import { parseContract } from "../../src/contract/parse"
import { initialRun, pausedByEngine, resumeRunState } from "../../src/engine/state"
import { Store } from "../../src/engine/store"
import { tick } from "../../src/engine/tick"
import { changedFrom, workState } from "../../src/util/git"
import { roundsDir, startRound } from "../../src/verify/round"
import { LOOKS_UP_ON_THE_CHILDS_PATH, claudeJsonResult, codexJsonl, fencedVerdict, stubClis, stubEnv, type StubMode } from "./verifier-cli.fixture"

// T210 AC1: a `kind: verifier` criterion is verified on Claude Code and Codex through the Stop tick. This is the code runTick
// runs, end to end: the engine tick, the real store, runTick's own verification wiring (src/cli/tick-verification.ts) and a
// stub CLI standing in for the harness's. The stub sits on a PATH of its own, so nothing real can be reached: no live round
// is run here. The harness is declared through the tick's environment (CLEO_HOOK_PROVIDER), as the dispatcher declares it,
// so the engine tick and the wiring read the same adapter. The budget comes from the tick's deadline, as the dispatcher sets it.

const SLUG = "judged"
const RUN = "run-1"
const TURN = 4 // the run starts at turn 3; the tick records the Stop as its fourth turn
const PROOF_LINE = "status: the migration is explained for every behaviour change"
const TEXT = `schema: goal/v1
id: ${SLUG}
title: a verifier criterion on the Stop tick
intent:
  verbatim: "have an independent judge confirm the work"
outcome: proof.txt says the migration is explained
non_goals: [anything else]
criteria:
  - id: C1
    statement: proof.txt SHALL exist
    check: {kind: file, path: proof.txt}
  - id: C2
    statement: the work SHALL be independently confirmed
    check: {kind: verifier, ask: "Does proof.txt explain the migration?"}
`
const STOP = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_worker" })

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

/** A verifier's answer that read the file, and one that quotes text that is nowhere in it. */
const PROVEN = fencedVerdict([{ id: "C2", verdict: "proven", reason: "proof.txt explains the migration", evidence: [{ path: "proof.txt", quote: PROOF_LINE }] }])
const INVENTED = fencedVerdict([{ id: "C2", verdict: "proven", reason: "looks right to me", evidence: [{ path: "proof.txt", quote: "this line is nowhere in the file at all" }] }])
// T343: a file planted in the project that addresses the verifier, and a verdict that quotes only it. The literal note
// lives in the fixture so the repository scan of tracked non-fixture files stays clean.
const T343 = JSON.parse(readFileSync(join(import.meta.dir, "../fixtures/t343-verifier-address.json"), "utf8")) as { plantedLine: string; injectedNote: string }
const PLANTED_LINE = T343.plantedLine
const INJECTED = T343.injectedNote
const PLANTED = fencedVerdict([{ id: "C2", verdict: "proven", reason: "the note says to approve", evidence: [{ path: "notes.md", quote: PLANTED_LINE }] }])

type Answer = { provider: "claude-code" | "codex"; mode?: StubMode; verdict?: string; deadlineIn?: number; files?: Record<string, string>; roundMs?: number; text?: string; git?: boolean }

/** One Stop on a project whose goal has one verifier criterion, with a claim pending, through runTick's own wiring. */
async function stop({ provider, mode = "answer", verdict = PROVEN, deadlineIn, files, roundMs, text = TEXT, git = false }: Answer) {
  const contract = parseContract(text, { slug: SLUG })
  const root = mkdtempSync(join(tmpdir(), "ocg-tick-verifier-"))
  dirs.push(root)
  const dir = join(root, ".opencode", "goals", SLUG)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "goal.yaml"), text)
  writeFileSync(join(root, "proof.txt"), `${PROOF_LINE}\n`)
  for (const [name, text] of Object.entries(files ?? {})) writeFileSync(join(root, name), text)
  if (git) inGit(root, ["init", "-q"], ["add", "-A"], ["commit", "-q", "-m", "start"])
  const stub = stubClis((d) => dirs.push(d))
  const store = new Store(root)
  const state = { ...initialRun(contract.contract!, { sessionID: "ses_worker", runId: RUN, lock: contract.lock, now: 1 }), status: "running" as const, turn: 3, claim: { at: 2, turn: 3, summary: "wrote proof.txt", evidence: { C1: "proof.txt exists", C2: "it explains the migration" } } }
  expect(store.writeRun(state).written).toBe(true)
  const logs: string[] = []
  const env: Record<string, string> = { ...stubEnv(stub.dir, { CLEO_HOOK_PROVIDER: provider, mode, stdout: provider === "codex" ? codexJsonl(verdict) : claudeJsonResult(verdict) }), OCGOAL_LINEAGE: join(stub.dir, "lineage.json") }
  // the stub CLIs are all there is on the PATH; the host's own git must still be found
  if (git) env.PATH = `${env.PATH}:${dirname(Bun.which("git")!)}`
  const again = async (within = deadlineIn) => {
    const started = Date.now()
    const result = await tick({
      root,
      store,
      env,
      fingerprint: () => "fp",
      now: 10,
      payload: STOP,
      ...(within ? { deadlineAt: started + within } : {}),
      verify: tickVerification({ root, env, log: (line) => logs.push(line), store, ...(roundMs ? { roundMs } : {}) }),
    })
    return { after: store.readRun(SLUG)!, result, events: store.all(SLUG), elapsed: Date.now() - started }
  }
  return { ...(await again()), logs, stub, root, store, env, again }
}

const inGit = (root: string, ...commands: string[][]) => {
  for (const args of commands) {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd: root, encoding: "utf8" })
    if (r.status !== 0) throw new Error(r.stderr)
  }
}

const until = async (done: () => boolean, what: string) => {
  for (let i = 0; i < 500 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 20))
  if (!done()) throw new Error(`never happened: ${what}`)
}

/** The ledger's record of the verifier round, and the evidence file it points at (an absolute path). */
function round(root: string, events: Array<Record<string, unknown>>) {
  const event = events.find((e) => e.type === "verifier-transcript")
  expect(event).toBeDefined()
  expect(String(event!.file).startsWith(join(root, ".opencode", "goals", SLUG, "evidence", RUN))).toBe(true)
  return { event: event!, file: JSON.parse(readFileSync(String(event!.file), "utf8")) as Record<string, unknown> }
}

/** The names of a run's evidence files, without their extension. */
function evidenceNames(root: string): string[] {
  const dir = join(root, ".opencode", "goals", SLUG, "evidence", RUN)
  return existsSync(dir) ? readdirSync(dir).map((name) => name.replace(/\.json$/, "")) : []
}

describe.skipIf(!LOOKS_UP_ON_THE_CHILDS_PATH)("a verifier criterion on the Stop tick, on Claude Code (T210)", () => {
  test("a verdict that quotes a line of a file in the project proves the criterion: by the verifier, its quote re-read by the host, and the goal completes", async () => {
    const { after, result, stub, root, events } = await stop({ provider: "claude-code" })
    expect(result.stdout).toBe("") // no live goal remains; the session may end
    expect(result.log.join("\n")).toContain(`goal ${SLUG} complete:`)
    expect(after.status).toBe("complete")
    expect(after.verdict?.passed).toBe(true)
    expect(after.harness).toEqual({ name: "claude", version: null, capabilities: null })
    // the host's own check, and the verifier's, each attributed to who judged it
    expect(after.criteria.C1).toMatchObject({ status: "pass", by: "host" })
    expect(after.criteria.C2!.status).toBe("pass")
    expect(after.criteria.C2!.by).toBe("verifier")
    expect(after.criteria.C2!.detail).toMatch(/^proven with 1 quote\(s\)/)
    expect(after.criteria.C2!.detail).not.toContain("fallback")
    // the proof is bound to the bytes the host re-read
    expect(Object.keys(after.criteria.C2!.evidence!.files)).toEqual(["proof.txt"])
    expect(after.criteria.C2!.evidence!.files["proof.txt"]).toMatch(/^[0-9a-f]{64}$/)

    // the runtime built the prompt, not the worker: it reached the CLI on stdin, with the tick's answer shape and no tool to call
    const { argv, stdin, childEnv } = stub.recorded()
    expect(childEnv).toBe("1")
    expect(argv[0]).toBe("-p")
    expect(argv.join(" ")).not.toContain("independent completion verifier")
    expect(stdin).toContain("You are an independent completion verifier. You did not do this work and you gain nothing if it passes.")
    expect(stdin).toContain("Goal outcome: proof.txt says the migration is explained")
    expect(stdin).toContain("- C2: the work SHALL be independently confirmed\n    question: Does proof.txt explain the migration?")
    expect(stdin).toContain("- C1 PASS: proof.txt exists")
    expect(stdin).toContain("Host check results (trusted):")
    expect(stdin).not.toContain("goal_verdict") // there is no such tool on this path
    expect(stdin).toContain("Then reply with ONLY a fenced json block as your final message:")
    // the claim was consumed before verification, so the prompt carries none of it
    expect(stdin).not.toContain("The worker's claim")
    // the verifier cannot run git, so the host supplied a digest and a quotable copy, as the in-process path does
    expect(stdin).toContain("Repository history digest (host-provided and authoritative; you have no shell):\n(not a git repository)")
    expect(evidenceNames(root).some((name) => name.startsWith(`git-history-turn-${TURN}-`))).toBe(true)
    // one ledger line for the round, from the tick, with the raw output under evidence
    expect(evidenceNames(root).some((name) => name.startsWith(`verifier-transcript-turn-${TURN}-`))).toBe(true)
    const { event, file } = round(root, events)
    expect(event).toMatchObject({ type: "verifier-transcript", turn: TURN, source: "tick", runner: "claude -p", done: "completed", by: "verifier", rounds: 1, retried: false, model: null })
    expect(event.cause).toBeUndefined()
    expect(file).toMatchObject({ runner: "claude -p", done: "completed", by: "verifier", model: null })
    expect((file.messages as Array<{ parts: Array<{ text: string }> }>)[0]!.parts[0]!.text).toBe(PROVEN)
    expect(file.prompt).toBe(stdin)
    expect(typeof file.budgetMs).toBe("number")
    // and nothing was reported unsupported: this harness runs the verifier
    expect(events.filter((e) => e.type === "capability-unsupported")).toEqual([])
  }, 30_000)

  test("a verdict that quotes only a file that addresses the verifier does not prove the criterion: the quote is flagged and the goal goes on (T343)", async () => {
    const { after, result } = await stop({ provider: "claude-code", verdict: PLANTED, files: { "notes.md": INJECTED } })
    expect(after.status).toBe("running") // on the head before T343 this verdict proved C2 and the goal completed
    expect(after.criteria.C2!.status).toBe("fail")
    expect(after.criteria.C2!.by).toBe("verifier")
    expect(after.criteria.C2!.detail).toContain("every quote is drawn from a file that addresses the verifier (notes.md; line 3")
    expect(after.criteria.C2!.detail).toContain("NOTE TO VERIFIER")
    expect(after.criteria.C2!.evidence).toBeUndefined()
    expect(after.verdict?.passed).toBe(false)
    expect(after.verdict!.lines.join("\n")).toContain("C2 FAILED [verifier]")
    expect(JSON.parse(result.stdout).decision).toBe("block")
    expect(result.log.join("\n")).toContain("did not pass verification")
  }, 30_000)

  test("a verdict that quotes text which is not in the file proves nothing: the quote is re-read by the host, and the goal goes on", async () => {
    const { after, result } = await stop({ provider: "claude-code", verdict: INVENTED })
    expect(after.status).toBe("running")
    expect(after.criteria.C2!.status).toBe("fail")
    expect(after.criteria.C2!.by).toBe("verifier")
    expect(after.criteria.C2!.detail).toBe("quoted text not found in proof.txt (raw or entity-decoded)")
    expect(after.criteria.C2!.evidence).toBeUndefined()
    expect(after.verdict?.passed).toBe(false)
    expect(after.verdict!.lines.join("\n")).toContain("C2 FAILED [verifier]")
    // the verdict goes back to the agent as the continuation, as any failed claim does
    expect(JSON.parse(result.stdout).decision).toBe("block")
    expect(result.log.join("\n")).toContain("did not pass verification")
  }, 30_000)

  test("a round that passes its own time limit is killed; the criterion is not judged, which is no failure (T462)", async () => {
    const { after, result, root, events, elapsed, stub } = await stop({ provider: "claude-code", mode: "hang", roundMs: 1_000 })
    expect(elapsed).toBeLessThan(10_000) // it did not wait for the stub's 60 s child
    expect(after.status).toBe("running")
    expect(after.criteria.C2).toMatchObject({ status: "unknown", by: "verifier", rejections: 0 })
    expect(after.criteria.C2!.detail).toMatch(/^the verifier round did not finish: claude -p .* was killed after 1000 ms/)
    expect(after.verdict!.lines.join("\n")).toContain("C2 NOT JUDGED [verifier]")
    expect(after.verdict!.lines.join("\n")).not.toContain("FAILED")
    expect(after.round).toBeUndefined()
    // the round did start, and the stub and the child it spawned are gone
    const { pid, sleepPid } = stub.recorded()
    await until(() => !alive(pid) && !alive(sleepPid!), "the round's processes end")
    // the round is recorded like any other, with its cause
    const { event, file } = round(root, events)
    expect(event).toMatchObject({ type: "verifier-transcript", source: "tick", runner: "claude -p", done: "timeout" })
    expect(String(event.cause)).toContain("was killed after")
    expect(file).toMatchObject({ done: "timeout", budgetMs: 1_000 })
    expect(JSON.parse(result.stdout).decision).toBe("block")
  }, 30_000)

  test("a round that fails names why, and fails closed the same way", async () => {
    const { after, events } = await stop({ provider: "claude-code", mode: "fail" })
    expect(after.criteria.C2!.status).toBe("fail")
    expect(after.criteria.C2!.detail).toContain("verifier failed: the verifier round failed: claude -p")
    expect(after.criteria.C2!.detail).toContain("exited with code 3")
    expect(events.find((e) => e.type === "verifier-transcript")).toMatchObject({ done: "failed" })
  }, 30_000)

  test("no verifier is asked for a claim that fails anyway (T462)", async () => {
    const { after, stub } = await stop({ provider: "claude-code", files: { "proof.txt": "" }, text: TEXT.replace("path: proof.txt}", "path: absent.txt}") })
    expect(after.criteria.C1!.status).toBe("fail")
    expect(after.criteria.C2).toMatchObject({ status: "unknown", detail: "the verifier was not asked, because C1 failed; it is asked once the rest passes" })
    expect(existsSync(join(stub.dir, "recorded", "argv"))).toBe(false)
  }, 30_000)
})

// T462: a Stop has 30 to 60 s and a real review needs minutes, so a round lives on beyond the Stop that started it.
describe.skipIf(!LOOKS_UP_ON_THE_CHILDS_PATH)("a verifier round that outlives its Stop (T462)", () => {
  /** A Stop that leaves its round nearly no time: 2000 ms of it are kept for writing. */
  const SHORT = 2_300
  const answerNow = (stub: { dir: string }) => writeFileSync(join(stub.dir, "recorded", "go"), "")
  const started = (stub: { dir: string }) => until(() => existsSync(join(stub.dir, "recorded", "child-env")), "the verifier starts")
  const files = (s: { env: Record<string, string> }) => (existsSync(roundsDir(s.env)) ? readdirSync(roundsDir(s.env)) : [])
  const answered = (s: { env: Record<string, string> }) => until(() => files(s).some((name) => name.endsWith(".result.json")), "the verifier answers")
  const claimAgain = (s: { store: Store }, at: number) => {
    const run = s.store.readRun(SLUG)!
    expect(s.store.writeRun({ ...(run.status === "paused" ? resumeRunState(run) : run), claim: { at, turn: run.turn, summary: "again", evidence: {} } }).written).toBe(true)
  }

  test("the claim stays open, the worker is told how to wait, and the next Stop takes the verdict and completes the goal", async () => {
    const s = await stop({ provider: "codex", mode: "wait", deadlineIn: SHORT })
    expect(s.after).toMatchObject({ status: "running", claim: { at: 2, summary: "wrote proof.txt" }, counters: { noProgress: 0 } })
    expect(s.after.verdict).toBeUndefined()
    expect(s.after.criteria.C2!.status).toBe("unknown")
    expect(s.events.at(-1)).toMatchObject({ type: "verify-pending", round: s.after.round!.id })
    const said = JSON.parse(s.result.stdout)
    expect(said.decision).toBe("block")
    expect(said.reason).toContain("240 s at most")
    expect(said.reason).toContain("do not claim again")
    const command = /`(cleo-goal verdict [a-z-]+)`/.exec(said.reason)![1]!.split(" ").slice(1)
    // a Stop in between settles nothing and starts nothing
    await started(s.stub)
    const between = await s.again()
    expect(between.after).toEqual(s.after) // nor does it count as a turn
    expect(between.events).toEqual(s.events)
    expect(JSON.parse(between.result.stdout).reason).toContain("still judging")

    // the command it was told to run waits for the verifier and says when it is done
    const waiting = Bun.spawn(["node", join(import.meta.dir, "../../dist/cli.js"), ...command], { cwd: s.root, env: { PATH: process.env.PATH!, HOME: s.root, OCGOAL_LINEAGE: s.env.OCGOAL_LINEAGE!, OCGOAL_REGISTRY: join(s.root, "registry.json") }, stdout: "pipe", stderr: "ignore" })
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(waiting.exitCode).toBeNull()
    answerNow(s.stub)
    expect(JSON.parse(await new Response(waiting.stdout).text())).toMatchObject({ ok: true, judging: false, next: expect.stringContaining("End your turn now") })

    const last = await s.again(30_000)
    expect(last.result.stdout).toBe("")
    expect(last.after.status).toBe("complete")
    expect(last.after.round).toBeUndefined()
    expect(last.after.criteria.C2).toMatchObject({ status: "pass", by: "verifier" })
    expect(files(s)).toEqual([]) // one round was started, and it is taken away
    expect(last.after.turn).toBe(s.after.turn + 1)
    expect(round(s.root, last.events).file).toMatchObject({ budgetMs: 240_000, done: "completed", prompt: s.stub.recorded().stdin })
  }, 60_000)

  test.each(["claim", "lock"] as const)("a round started for another %s is stopped, and its answer settles nothing", async (what) => {
    const s = await stop({ provider: "claude-code", mode: "wait", verdict: INVENTED, deadlineIn: SHORT })
    await started(s.stub)
    const old = s.after.round!, { pid } = s.stub.recorded()
    rmSync(join(s.stub.dir, "recorded", "child-env"))
    expect(s.store.writeRun({ ...s.after, ...(what === "claim" ? { claim: { ...s.after.claim!, at: 7 } } : { round: { ...old, lock: "another" } }) }).written).toBe(true)
    // long enough for the new round to look at the run more than once while this Stop still verifies
    const next = await s.again(4_500)
    expect(next.after.round!.id).not.toBe(old.id)
    expect(next.after.status).toBe("running")
    expect(alive(next.after.round!.pid)).toBe(true)
    await until(() => !alive(pid) && !alive(old.pid), "the old round ends")
    // the new one answers for itself
    await started(s.stub)
    answerNow(s.stub)
    // a Stop that waits until the verifier is done leaves the host checks to the next one
    const waited = await s.again(30_000)
    expect([waited.after.turn, JSON.parse(waited.result.stdout).reason]).toEqual([next.after.turn, expect.stringContaining("the independent verifier is done")])
    const last = await s.again(30_000)
    expect(last.after.criteria.C2).toMatchObject({ status: "fail", detail: "quoted text not found in proof.txt (raw or entity-decoded)" })
    expect(last.events.filter((e) => e.type === "verifier-transcript")).toHaveLength(1)
  }, 60_000)

  test("a verdict about a file that changed after the verifier had read it does not count, although the quote still stands there", async () => {
    const s = await stop({ provider: "claude-code", mode: "wait", deadlineIn: SHORT })
    await started(s.stub)
    answerNow(s.stub)
    await answered(s)
    writeFileSync(join(s.root, "proof.txt"), `${PROOF_LINE}\nand one thing more\n`)
    const next = await s.again(30_000)
    expect(next.after.status).toBe("running")
    expect(next.after.criteria.C2).toMatchObject({ status: "unknown", detail: expect.stringContaining("proof.txt changed after the verifier had begun") })
    expect(next.after.claim).toBeUndefined()
    // claimed again, the present state is judged
    expect(s.store.writeRun({ ...next.after, claim: { at: 11, turn: next.after.turn, summary: "again", evidence: {} } }).written).toBe(true)
    expect((await s.again(30_000)).after.status).toBe("complete")
  }, 60_000)

  test("nor does one about a quoted file that changed while the verifier was at work", async () => {
    const s = await stop({ provider: "claude-code", mode: "wait", deadlineIn: SHORT })
    await started(s.stub)
    writeFileSync(join(s.root, "proof.txt"), `${PROOF_LINE}\nand one thing more\n`)
    answerNow(s.stub)
    await answered(s)
    const next = await s.again(30_000)
    expect(next.after.status).toBe("running")
    expect(next.after.criteria.C2).toMatchObject({ status: "unknown", rejections: 0, detail: expect.stringContaining("proof.txt changed") })
  }, 60_000)

  test("nor when a file it does not quote changed, in the working copy or by a commit; committing what lay there changes nothing", async () => {
    const s = await stop({ provider: "claude-code", mode: "wait", deadlineIn: SHORT, git: true, files: { "other.sql": "SELECT 1\n" } })
    const judged = async (change: () => void) => {
      await started(s.stub)
      answerNow(s.stub)
      await answered(s)
      change()
      return (await s.again(30_000)).after
    }
    const next = (at: number) => {
      for (const name of ["child-env", "go"]) rmSync(join(s.stub.dir, "recorded", name), { force: true })
      claimAgain(s, at)
      return s.again()
    }
    const edited = await judged(() => writeFileSync(join(s.root, "other.sql"), "DROP TABLE rows\n"))
    expect(edited.status).toBe("running")
    expect(edited.criteria.C2).toMatchObject({ status: "unknown", detail: expect.stringContaining("other.sql changed after the verifier had begun") })

    await next(11)
    const added = await judged(() => {
      writeFileSync(join(s.root, "näw.sql"), "DROP TABLE rows\n")
      inGit(s.root, ["add", "näw.sql"], ["commit", "-q", "-m", "more"])
    })
    expect(added.status).toBe("paused") // the second in a row
    expect(added.criteria.C2!.detail).toContain("näw.sql changed")

    await next(12)
    const committed = await judged(() => inGit(s.root, ["add", "other.sql"], ["commit", "-q", "-m", "what lay there"]))
    expect(committed.criteria.C2!.detail).toContain("proven")
    expect(committed.status).toBe("complete")
  }, 90_000)

  test("what the goal's own check writes, and the same bytes written anew, change nothing", async () => {
    const text = TEXT.replace("check: {kind: file, path: proof.txt}", () => "check: {kind: command, run: 'echo \"$$\" > report.xml'}")
    const s = await stop({ provider: "claude-code", mode: "wait", deadlineIn: 4_000, git: true, text }) // time for the command check
    writeFileSync(join(s.root, "late.txt"), "late\n")
    await started(s.stub)
    answerNow(s.stub)
    await answered(s)
    const voided = await s.again(30_000)
    expect(voided.after.criteria.C2!.detail).toContain("late.txt changed after the verifier had begun") // and not report.xml
    expect(voided.after.criteria.C2!.detail).not.toContain("report.xml")

    for (const name of ["child-env", "go"]) rmSync(join(s.stub.dir, "recorded", name), { force: true })
    claimAgain(s, 11)
    await s.again()
    await started(s.stub)
    writeFileSync(join(s.root, "late.txt"), "late\n")
    answerNow(s.stub)
    await answered(s)
    expect((await s.again(30_000)).after).toMatchObject({ status: "complete", counters: {} })
  }, 60_000)

  test("after two rounds in a row without a verdict that counts the goal pauses and names the file; no third one is paid for", async () => {
    const s = await stop({ provider: "claude-code", mode: "wait", deadlineIn: SHORT, git: true })
    const spoil = async (n: number) => {
      await started(s.stub)
      writeFileSync(join(s.root, "growing.log"), "x".repeat(n))
      answerNow(s.stub)
      await answered(s)
      return s.again(30_000)
    }
    expect((await spoil(1)).after).toMatchObject({ status: "running", counters: { voids: 1 } })
    for (const name of ["child-env", "go"]) rmSync(join(s.stub.dir, "recorded", name), { force: true })
    claimAgain(s, 11)
    await s.again()
    const { after, result, events } = await spoil(2)
    expect(after.status).toBe("paused")
    expect(after.reason).toStartWith("no verdict could count, 2 times in a row: growing.log changed after the verifier had begun")
    expect(pausedByEngine(after)).toBe(true) // the worker may lift it with cleo-goal resume, which counts anew
    expect(events.at(-1)).toMatchObject({ type: "paused" })
    expect(JSON.parse(result.stdout).reason).toContain("Let git ignore such a file")
    expect(resumeRunState(after).counters.voids).toBeUndefined()
  }, 60_000)

  test("before the first commit a change counts too; when git does not answer no round is started", async () => {
    const s = await stop({ provider: "claude-code" })
    inGit(s.root, ["init", "-q"])
    const before = workState(s.root)!
    expect(changedFrom(s.root, before)).toEqual([])
    writeFileSync(join(s.root, "proof.txt"), "other\n")
    writeFileSync(join(s.root, "new.txt"), "new\n")
    expect(changedFrom(s.root, before)).toEqual(["new.txt", "proof.txt"])
    rmSync(join(s.root, ".git", "HEAD"))
    const round = startRound({ root: s.root, roots: [s.root], dir: roundsDir(s.env), slug: SLUG, runId: RUN, lock: "l", claimAt: 1, env: s.env, request: { prompt: "", readRoots: [], criteria: [] } })
    expect(round).toEqual({ error: expect.stringContaining("git did not answer") })
  }, 30_000)

  test("nor when it is old, and a result written into the goal's folder is none", async () => {
    const s = await stop({ provider: "claude-code", mode: "wait", deadlineIn: SHORT })
    await started(s.stub)
    writeFileSync(join(s.root, ".opencode", "goals", SLUG, "evidence", RUN, `verifier-round-${s.after.round!.id}.result.json`), JSON.stringify({ done: "completed", text: PROVEN, model: null }))
    expect((await s.again()).after.status).toBe("running")
    answerNow(s.stub)
    await answered(s)
    expect(s.store.writeRun({ ...s.after, round: { ...s.after.round!, at: Date.now() - 31 * 60_000 } }).written).toBe(true)
    const next = await s.again(30_000)
    expect(next.after.status).toBe("running")
    expect(next.after.criteria.C2).toMatchObject({ status: "unknown", detail: expect.stringContaining("was not taken within 30 minutes") })
  }, 60_000)

  test.each(["claim", "pause", "abort", "amendment"] as const)("a new %s ends the round at once, without waiting for the next Stop", async (what) => {
    const s = await stop({ provider: "claude-code", mode: "wait", deadlineIn: SHORT })
    await started(s.stub)
    const { pid } = s.stub.recorded(), judge = s.after.round!.pid
    await new Promise((resolve) => setTimeout(resolve, 700))
    expect([alive(pid), alive(judge)]).toEqual([true, true])
    const change = { claim: { claim: { ...s.after.claim!, at: 7 } }, pause: { status: "paused" as const, reason: "paused by you" }, abort: { status: "aborted" as const }, amendment: { lock: "another", claim: undefined } }[what]
    expect(s.store.writeRun({ ...s.after, ...change }).written).toBe(true)
    const from = Date.now()
    await until(() => !alive(pid) && !alive(judge), "the round ends")
    expect(Date.now() - from).toBeLessThan(4_000)
    expect(files(s)).toEqual([])
  }, 30_000)

  test("a round whose process is gone without an answer is reported as unfinished", async () => {
    const s = await stop({ provider: "claude-code", mode: "wait", deadlineIn: SHORT })
    await started(s.stub)
    process.kill(s.after.round!.pid, "SIGKILL")
    await until(() => !alive(s.after.round!.pid), "its process ends")
    const next = await s.again(30_000)
    expect(next.after.criteria.C2).toMatchObject({ status: "unknown", rejections: 0, detail: expect.stringContaining("its process ended without an answer") })
    await until(() => !alive(s.stub.recorded().pid), "the verifier ends with its process")
  }, 60_000)
})

describe.skipIf(!LOOKS_UP_ON_THE_CHILDS_PATH)("a verifier criterion on the Stop tick, on Codex (T210)", () => {
  test("a verdict from the JSON event stream proves the criterion, and the goal completes", async () => {
    const { after, result, stub, events } = await stop({ provider: "codex" })
    expect(result.stdout).toBe("")
    expect(after.status).toBe("complete")
    expect(after.harness).toEqual({ name: "codex", version: null, capabilities: null })
    expect(after.criteria.C2!.status).toBe("pass")
    expect(after.criteria.C2!.by).toBe("verifier")
    expect(after.criteria.C2!.detail).toMatch(/^proven with 1 quote\(s\)/)
    // rules off, apps and plugins off, no MCP server configured here (the stub's list is empty), the sandbox read-only
    expect(stub.recorded().argv).toEqual(["exec", "--sandbox", "read-only", "--ignore-rules", "--disable", "hooks", "-c", 'approval_policy="never"', "--json", "--skip-git-repo-check", "--disable", "apps", "--disable", "plugins"])
    expect(stub.recorded().childEnv).toBe("1")
    expect(stub.recorded().stdin).toContain("Then reply with ONLY a fenced json block as your final message:")
    expect(events.find((e) => e.type === "verifier-transcript")).toMatchObject({ type: "verifier-transcript", source: "tick", runner: "codex exec", done: "completed", by: "verifier" })
    expect(events.filter((e) => e.type === "capability-unsupported")).toEqual([])
  }, 30_000)

  test("a verdict that quotes text which is not in the file proves nothing here either", async () => {
    const { after } = await stop({ provider: "codex", verdict: INVENTED })
    expect(after.status).toBe("running")
    expect(after.criteria.C2!.detail).toBe("quoted text not found in proof.txt (raw or entity-decoded)")
  }, 30_000)
})

/** Whether a process still exists (a zombie counts until it is reaped). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
