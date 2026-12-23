import { expect, test } from "bun:test"
import type { CleoRun } from "../../src/engine/cleo-bridge"
import { councilDecider, systemOneDecider, type DeciderRequest } from "../../src/engine/decider"

// T298 AC1 — System One through the cleo CLI (a stub CLI here): a bounded
// deadline and spend, and only a well-formed typed provider answer at or above
// the threshold is honoured; an honoured answer is recorded in CLEO (AC3).

const request: DeciderRequest = { question: "Is the failure caused by a superseded tag?", state: "C3 cites v0.13.1; v0.13.2 is tagged", threshold: 0.6, author: "ses_worker", exclude: ["ses_lead", "ses_worker_sub"], task: "T42", goal: { slug: "release-proof", runId: "run-7" } }

const lafs = (data: unknown) => JSON.stringify({ success: true, data })
const REACHABLE = { state: "reachable", profile: "jev/default", spend: { month: "2026-12", spentMicros: 14_000, reservedMicros: 0, capMicros: 1_000_000, capReached: false } }
const ANSWER = { profile: "jev/default", model: "jev-latest", answer: { type: "noul", value: true, probability: 0.9, confidence: 0.8 }, source: "provider", latencyMs: 263, costUsd: 0.0007, requestId: "req-1" }

type Reply = { stdout: string; exit: number } | "hang"
function stubCli(replies: { status?: Reply; ask?: Reply; store?: Reply }) {
  const calls: string[][] = []
  const run: CleoRun = async (argv) => {
    calls.push(argv)
    const key = argv[0] === "decide" ? argv[1] : argv[1] === "decision-store" ? "store" : "other"
    const reply = (key === "status" ? replies.status : key === "ask" ? replies.ask : key === "store" ? replies.store : undefined) ?? { stdout: lafs({ id: "D901" }), exit: 0 }
    if (reply === "hang") return new Promise(() => {})
    return reply
  }
  return { run, calls, verbs: () => calls.map((c) => c.slice(0, 2).join(" ")) }
}
const ok = (data: unknown) => ({ stdout: lafs(data), exit: 0 })

test("a provider answer at the threshold is honoured, asked with a bounded deadline, and recorded in CLEO", async () => {
  const cli = stubCli({ status: ok(REACHABLE), ask: ok({ ...ANSWER, answer: { ...ANSWER.answer, confidence: 0.6 } }) })
  const outcome = await systemOneDecider({ runCleo: cli.run, timeoutMs: 4000 }).decide(request)
  expect(outcome).toMatchObject({ decided: true, decider: "system-one", answer: true, confidence: 0.6, decisionId: "D901", costUsd: 0.0007 })
  expect(cli.verbs()).toEqual(["decide status", "decide ask", "memory decision-store"])
  const ask = cli.calls[1]!
  expect(ask.slice(ask.indexOf("--timeout-ms"), ask.indexOf("--timeout-ms") + 2)).toEqual(["--timeout-ms", "4000"])
  expect(ask).toContain(request.question)
  const store = cli.calls[2]!
  const flag = (name: string) => store[store.indexOf(name) + 1]
  expect([flag("--decided-by"), flag("--confirmation-state"), flag("--linked-task"), flag("--alternatives")]).toEqual(["agent", "accepted", "T42", "no"])
  expect(flag("--decision")).toBe(`[goal release-proof run run-7] ${request.question} → yes`)
})

test("below the threshold the answer is not honoured and nothing is recorded", async () => {
  const cli = stubCli({ status: ok(REACHABLE), ask: ok({ ...ANSWER, answer: { ...ANSWER.answer, confidence: 0.59 } }) })
  const outcome = await systemOneDecider({ runCleo: cli.run }).decide(request)
  expect(outcome).toMatchObject({ decided: false, decider: "system-one", reason: "below-threshold" })
  expect(cli.verbs()).not.toContain("memory decision-store")
})

test("only a well-formed typed provider answer counts: heuristics, other types and bad confidences are malformed", async () => {
  const bad = [
    { ...ANSWER, source: "fallback", fallbackReason: "unconfigured" },
    { ...ANSWER, answer: { type: "choice", value: "yes", confidence: 0.9 } },
    { ...ANSWER, answer: { type: "noul", value: "true", confidence: 0.9 } },
    { ...ANSWER, answer: { type: "noul", value: true, confidence: 1.2 } },
    { ...ANSWER, answer: { type: "noul", value: true } },
    { ...ANSWER, answer: undefined },
  ]
  for (const data of bad) {
    const cli = stubCli({ status: ok(REACHABLE), ask: ok(data) })
    const outcome = await systemOneDecider({ runCleo: cli.run }).decide(request)
    expect(outcome).toMatchObject({ decided: false, reason: "malformed" })
    expect(cli.verbs()).not.toContain("memory decision-store")
  }
  // A refusal or a non-JSON reply never becomes an answer.
  const refused = stubCli({ status: ok(REACHABLE), ask: { stdout: JSON.stringify({ success: false, error: { message: "E_DECIDE" } }), exit: 1 } })
  expect(await systemOneDecider({ runCleo: refused.run }).decide(request)).toMatchObject({ decided: false, reason: "unavailable", detail: expect.stringContaining("E_DECIDE") })
})

test("an unconfigured or unreachable provider never asks", async () => {
  for (const [state, reason] of [["unconfigured", "unconfigured"], ["unreachable", "unavailable"], ["unauthorized", "unavailable"]] as const) {
    const cli = stubCli({ status: { stdout: lafs({ state, sites: 23 }), exit: 1 }, ask: ok(ANSWER) })
    expect(await systemOneDecider({ runCleo: cli.run }).decide(request)).toMatchObject({ decided: false, reason })
    expect(cli.verbs()).toEqual(["decide status"])
  }
  const missing = stubCli({ status: { stdout: "cleo: command not found", exit: 127 } })
  expect(await systemOneDecider({ runCleo: missing.run }).decide(request)).toMatchObject({ decided: false, reason: "unavailable" })
})

test("spend is bounded: a reached cap or too little headroom never asks; an answer that cost more than the bound is refused", async () => {
  const capped = stubCli({ status: ok({ ...REACHABLE, spend: { ...REACHABLE.spend, capReached: true } }), ask: ok(ANSWER) })
  expect(await systemOneDecider({ runCleo: capped.run }).decide(request)).toMatchObject({ decided: false, reason: "over-budget" })
  expect(capped.verbs()).toEqual(["decide status"])
  const tight = stubCli({ status: ok({ ...REACHABLE, spend: { ...REACHABLE.spend, spentMicros: 995_000, reservedMicros: 1_000 } }), ask: ok(ANSWER) })
  expect(await systemOneDecider({ runCleo: tight.run, maxSpendUsd: 0.01 }).decide(request)).toMatchObject({ decided: false, reason: "over-budget" })
  expect(tight.verbs()).toEqual(["decide status"])
  const pricey = stubCli({ status: ok(REACHABLE), ask: ok({ ...ANSWER, costUsd: 0.02 }) })
  expect(await systemOneDecider({ runCleo: pricey.run, maxSpendUsd: 0.01 }).decide(request)).toMatchObject({ decided: false, reason: "over-budget" })
  expect(pricey.verbs()).not.toContain("memory decision-store")
})

test("the deadline is bounded: a CLI that never answers times out", async () => {
  const hung = stubCli({ status: ok(REACHABLE), ask: "hang" })
  const started = Date.now()
  expect(await systemOneDecider({ runCleo: hung.run, timeoutMs: 50 }).decide(request)).toMatchObject({ decided: false, reason: "timeout" })
  expect(Date.now() - started).toBeLessThan(2000)
  const hungStatus = stubCli({ status: "hang" })
  expect(await systemOneDecider({ runCleo: hungStatus.run, timeoutMs: 50 }).decide(request)).toMatchObject({ decided: false, reason: "timeout" })
})

test("an answer CLEO refuses to record is not honoured", async () => {
  const cli = stubCli({ status: ok(REACHABLE), ask: ok(ANSWER), store: { stdout: JSON.stringify({ success: false, error: { message: "E_DECISION_STORE: locked" } }), exit: 1 } })
  expect(await systemOneDecider({ runCleo: cli.run }).decide(request)).toMatchObject({ decided: false, reason: "unrecorded", detail: expect.stringContaining("E_DECISION_STORE") })
})

// Round 2 (review of #118).

test("a reachable status without spend, or with an unreadable spend ledger, fails closed and never asks; an answer without a cost is refused", async () => {
  const { spend: _spend, ...noSpend } = REACHABLE
  for (const status of [noSpend, { ...noSpend, spendLedger: "corrupt" }, { ...REACHABLE, spendLedger: "unavailable" }]) {
    const cli = stubCli({ status: ok(status), ask: ok(ANSWER) })
    expect(await systemOneDecider({ runCleo: cli.run }).decide(request)).toMatchObject({ decided: false, reason: "over-budget" })
    expect(cli.verbs()).toEqual(["decide status"])
  }
  const { costUsd: _cost, ...uncosted } = ANSWER
  const cli = stubCli({ status: ok({ ...REACHABLE, spendLedger: "ok" }), ask: ok(uncosted) })
  expect(await systemOneDecider({ runCleo: cli.run }).decide(request)).toMatchObject({ decided: false, reason: "over-budget", detail: expect.stringContaining("no cost") })
  expect(cli.verbs()).not.toContain("memory decision-store")
})

test("a hung decision-store is bounded by the same deadline in both adapters", async () => {
  const cli = stubCli({ status: ok(REACHABLE), ask: ok(ANSWER), store: "hang" })
  const started = Date.now()
  expect(await systemOneDecider({ runCleo: cli.run, timeoutMs: 50 }).decide(request)).toMatchObject({ decided: false, reason: "unrecorded", detail: expect.stringContaining("50 ms") })
  const votes = ["contrarian", "outsider", "executor"].map((voter) => ({ voter, answer: true, confidence: 0.9, rationale: "r", evidence: ["e"] }))
  const council = councilDecider({ panel: { convene: async () => ({ votes }) }, runCleo: stubCli({ store: "hang" }).run, recordTimeoutMs: 50 })
  expect(await council.decide(request)).toMatchObject({ decided: false, reason: "unrecorded", detail: expect.stringContaining("50 ms") })
  expect(Date.now() - started).toBeLessThan(2000)
})

test("a configured profile goes to decide ask only (decide status rejects --profile)", async () => {
  const cli = stubCli({ status: ok(REACHABLE), ask: ok(ANSWER) })
  expect(await systemOneDecider({ runCleo: cli.run, profile: "jev/work" }).decide(request)).toMatchObject({ decided: true })
  expect(cli.calls[0]).toEqual(["decide", "status"])
  const ask = cli.calls[1]!
  expect(ask[ask.indexOf("--profile") + 1]).toBe("jev/work")
})

test("an invalid threshold (NaN, below 0, above 1) or a request with no goal decides nothing and never calls the CLI", async () => {
  const votes = ["contrarian", "outsider", "executor"].map((voter) => ({ voter, answer: true, confidence: 1, rationale: "r", evidence: ["e"] }))
  for (const bad of [{ threshold: Number.NaN }, { threshold: -0.1 }, { threshold: 1.5 }, { goal: { slug: "", runId: "run-7" } }]) {
    const cli = stubCli({ status: ok(REACHABLE), ask: ok({ ...ANSWER, answer: { ...ANSWER.answer, confidence: 1 } }) })
    expect(await systemOneDecider({ runCleo: cli.run }).decide({ ...request, ...bad })).toMatchObject({ decided: false, reason: "malformed" })
    let convened = 0
    const council = councilDecider({ panel: { convene: async () => { convened++; return { votes } } }, runCleo: cli.run })
    expect(await council.decide({ ...request, ...bad })).toMatchObject({ decided: false, reason: "malformed" })
    expect([cli.calls.length, convened]).toEqual([0, 0])
  }
})

test("a blank author with an empty exclude decides nothing and never calls the CLI or convenes the panel", async () => {
  // Otherwise the excluded set is empty, and the author's lineage could vote on its own work.
  const votes = ["ses_worker", "outsider", "executor"].map((voter) => ({ voter, answer: true, confidence: 1, rationale: "r", evidence: ["e"] }))
  for (const author of ["", "   ", undefined as unknown as string]) {
    const blank = { ...request, author, exclude: [] }
    const cli = stubCli({ status: ok(REACHABLE), ask: ok({ ...ANSWER, answer: { ...ANSWER.answer, confidence: 1 } }) })
    expect(await systemOneDecider({ runCleo: cli.run }).decide(blank)).toMatchObject({ decided: false, reason: "malformed", detail: expect.stringContaining("author") })
    let convened = 0
    const council = councilDecider({ panel: { convene: async () => { convened++; return { votes } } }, runCleo: cli.run })
    expect(await council.decide(blank)).toMatchObject({ decided: false, reason: "malformed", detail: expect.stringContaining("author") })
    expect([cli.calls.length, convened]).toEqual([0, 0])
  }
})

test("voter ids are trimmed: a padded author or a padded duplicate is still refused", async () => {
  const v = (voter: string) => ({ voter, answer: true, confidence: 0.9, rationale: "r", evidence: ["e"] })
  for (const votes of [[v(" ses_worker "), v("outsider"), v("executor")], [v("outsider"), v("outsider "), v("executor")]]) {
    const cli = stubCli({})
    expect(await councilDecider({ panel: { convene: async () => ({ votes }) }, runCleo: cli.run }).decide(request)).toMatchObject({ decided: false, reason: "invalid-verdict" })
    expect(cli.calls).toEqual([])
  }
})

test("an absent spend ledger (a fresh machine before its first billed call) with complete figures still asks; without figures it fails closed", async () => {
  const cli = stubCli({ status: ok({ ...REACHABLE, spendLedger: "absent", spend: { ...REACHABLE.spend, spentMicros: 0 } }), ask: ok(ANSWER) })
  expect(await systemOneDecider({ runCleo: cli.run }).decide(request)).toMatchObject({ decided: true, decider: "system-one" })
  expect(cli.verbs()).toEqual(["decide status", "decide ask", "memory decision-store"])
  const { spend: _spend, ...noSpend } = REACHABLE
  const bare = stubCli({ status: ok({ ...noSpend, spendLedger: "absent" }), ask: ok(ANSWER) })
  expect(await systemOneDecider({ runCleo: bare.run }).decide(request)).toMatchObject({ decided: false, reason: "over-budget" })
  expect(bare.verbs()).toEqual(["decide status"])
})
