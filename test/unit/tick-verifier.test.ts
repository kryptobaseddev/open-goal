import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { tickVerification } from "../../src/cli/tick-verification"
import { parseContract } from "../../src/contract/parse"
import { initialRun } from "../../src/engine/state"
import { Store } from "../../src/engine/store"
import { tick } from "../../src/engine/tick"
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

type Answer = { provider: "claude-code" | "codex"; mode?: StubMode; verdict?: string; deadlineIn?: number; files?: Record<string, string>; roundMs?: number; text?: string }

/** One Stop on a project whose goal has one verifier criterion, with a claim pending, through runTick's own wiring. */
async function stop({ provider, mode = "answer", verdict = PROVEN, deadlineIn, files, roundMs, text = TEXT }: Answer) {
  const contract = parseContract(text, { slug: SLUG })
  const root = mkdtempSync(join(tmpdir(), "ocg-tick-verifier-"))
  dirs.push(root)
  const dir = join(root, ".opencode", "goals", SLUG)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "goal.yaml"), text)
  writeFileSync(join(root, "proof.txt"), `${PROOF_LINE}\n`)
  for (const [name, text] of Object.entries(files ?? {})) writeFileSync(join(root, name), text)
  const stub = stubClis((d) => dirs.push(d))
  const store = new Store(root)
  const state = { ...initialRun(contract.contract!, { sessionID: "ses_worker", runId: RUN, lock: contract.lock, now: 1 }), status: "running" as const, turn: 3, claim: { at: 2, turn: 3, summary: "wrote proof.txt", evidence: { C1: "proof.txt exists", C2: "it explains the migration" } } }
  expect(store.writeRun(state).written).toBe(true)
  const logs: string[] = []
  const env = stubEnv(stub.dir, { CLEO_HOOK_PROVIDER: provider, mode, stdout: provider === "codex" ? codexJsonl(verdict) : claudeJsonResult(verdict) })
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
  const rounds = (root: string) => evidenceNames(root).filter((name) => /^verifier-round-[0-9a-f]{16}\.request$/.test(name)).length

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
    expect(between.after).toMatchObject({ status: "running", round: { id: s.after.round!.id }, counters: { noProgress: 0 } })

    // the command it was told to run waits for the verifier and says when it is done
    const waiting = Bun.spawn(["node", join(import.meta.dir, "../../dist/cli.js"), ...command], { cwd: s.root, env: { PATH: process.env.PATH!, HOME: s.root, OCGOAL_REGISTRY: join(s.root, "registry.json") }, stdout: "pipe", stderr: "ignore" })
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(waiting.exitCode).toBeNull()
    answerNow(s.stub)
    expect(JSON.parse(await new Response(waiting.stdout).text())).toMatchObject({ ok: true, judging: false, next: expect.stringContaining("End your turn now") })

    const last = await s.again(30_000)
    expect(last.result.stdout).toBe("")
    expect(last.after.status).toBe("complete")
    expect(last.after.round).toBeUndefined()
    expect(last.after.criteria.C2).toMatchObject({ status: "pass", by: "verifier" })
    expect(rounds(s.root)).toBe(1)
    expect(round(s.root, last.events).file).toMatchObject({ budgetMs: 240_000, done: "completed", prompt: s.stub.recorded().stdin })
  }, 60_000)

  test.each(["claim", "lock"] as const)("a round started for another %s is stopped, and its answer settles nothing", async (what) => {
    const s = await stop({ provider: "claude-code", mode: "wait", verdict: INVENTED, deadlineIn: SHORT })
    await started(s.stub)
    const old = s.after.round!, { pid } = s.stub.recorded()
    rmSync(join(s.stub.dir, "recorded", "child-env"))
    expect(s.store.writeRun({ ...s.after, ...(what === "claim" ? { claim: { ...s.after.claim!, at: 7 } } : { round: { ...old, lock: "another" } }) }).written).toBe(true)
    const next = await s.again()
    expect(next.after.round!.id).not.toBe(old.id)
    expect(next.after.status).toBe("running")
    await until(() => !alive(pid) && !alive(old.pid), "the old round ends")
    // the new one answers for itself
    await started(s.stub)
    answerNow(s.stub)
    const last = await s.again(30_000)
    expect(last.after.criteria.C2).toMatchObject({ status: "fail", detail: "quoted text not found in proof.txt (raw or entity-decoded)" })
    expect(last.events.filter((e) => e.type === "verifier-transcript")).toHaveLength(1)
  }, 60_000)

  test("a verdict about a file that changed after the verifier had read it does not count, although the quote still stands there", async () => {
    const s = await stop({ provider: "claude-code", mode: "wait", deadlineIn: SHORT })
    await started(s.stub)
    answerNow(s.stub)
    await until(() => evidenceNames(s.root).some((name) => name.endsWith(".result")), "the verifier answers")
    writeFileSync(join(s.root, "proof.txt"), `${PROOF_LINE}\nand one thing more\n`)
    const next = await s.again(30_000)
    expect(next.after.status).toBe("running")
    expect(next.after.criteria.C2).toMatchObject({ status: "unknown", detail: expect.stringContaining("proof.txt changed after the verifier had read it") })
    expect(next.after.claim).toBeUndefined()
    // claimed again, the present state is judged
    expect(s.store.writeRun({ ...next.after, claim: { at: 11, turn: next.after.turn, summary: "again", evidence: {} } }).written).toBe(true)
    expect((await s.again(30_000)).after.status).toBe("complete")
  }, 60_000)

  test("a round whose process is gone without an answer is reported as unfinished", async () => {
    const s = await stop({ provider: "claude-code", mode: "wait", deadlineIn: SHORT })
    await started(s.stub)
    process.kill(s.after.round!.pid, "SIGKILL")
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
