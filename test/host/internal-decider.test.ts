// T298 AC2/AC3 — the internal decider at the process boundary: the real cleo
// runner (src/cli/cleo-runner.ts) spawns a stub `cleo` executable, a scripted
// council panel stands in for ct-council, and the decision lands in a real goal
// Store ledger. The flag path is not wired yet (T297), so this drives the chain
// exactly as T297 will: System One first, the council as its fallback.
import { afterEach, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { cleoRunner } from "../../src/cli/cleo-runner"
import { councilDecider, deciderChain, systemOneDecider, type CouncilBrief, type CouncilPanel, type DeciderRequest } from "../../src/engine/decider"
import { Store } from "../../src/engine/store"

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

/** A stub cleo: logs each argv, answers from <dir>/<verb>.json (exit from <verb>.exit), stores D-ids in order. */
function stubCleo(replies: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "decider-cleo-"))
  dirs.push(dir)
  for (const [verb, data] of Object.entries(replies)) {
    writeFileSync(join(dir, `${verb}.json`), JSON.stringify(data))
  }
  const bin = join(dir, "cleo")
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path")
const dir = ${JSON.stringify(dir)}
const argv = process.argv.slice(2)
fs.appendFileSync(path.join(dir, "calls.jsonl"), JSON.stringify(argv) + "\\n")
const verb = argv[0] === "decide" ? argv[1] : argv[1] === "decision-store" ? "store" : "other"
if (verb === "store") {
  const n = fs.readFileSync(path.join(dir, "calls.jsonl"), "utf8").split("\\n").filter((l) => l.includes("decision-store")).length
  process.stdout.write(JSON.stringify({ success: true, data: { id: "D" + (700 + n), type: "technical" } }) + "\\n")
  process.exit(0)
}
const file = path.join(dir, verb + ".json")
const data = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { state: "unconfigured", sites: 23 }
process.stdout.write(JSON.stringify({ success: true, data }) + "\\n")
process.exit(verb === "status" && data.state !== "reachable" ? 1 : 0)
`)
  chmodSync(bin, 0o755)
  const calls = () => readFileSync(join(dir, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[])
  return { runCleo: cleoRunner(bin, 10_000), calls }
}

function goalLedger() {
  const root = mkdtempSync(join(tmpdir(), "decider-goal-"))
  dirs.push(root)
  const store = new Store(root)
  return { store, ledger: (event: Parameters<Store["ledger"]>[1]) => store.ledger("flagged", event) }
}

/** A scripted panel: records each brief, returns the scripted verdict. */
function scriptedPanel(verdict: unknown): CouncilPanel & { briefs: CouncilBrief[] } {
  const briefs: CouncilBrief[] = []
  return { briefs, convene: async (brief) => { briefs.push(brief); return verdict } }
}
const vote = (voter: string, answer: boolean, confidence: number) => ({ voter, answer, confidence, rationale: `${voter} read the tag history`, evidence: ["git tag --list v0.13.*"] })

const request: DeciderRequest = { question: "Is the failure caused by a superseded tag, outside the criterion statement?", state: "C3 cites v0.13.1; v0.13.2 is tagged", threshold: 0.6, author: "ses_worker", exclude: ["ses_lead", "ses_worker_sub1", "ses_worker_sub2"], task: "T42", goal: { slug: "flagged", runId: "run-1" } }
const REACHABLE = { state: "reachable", profile: "jev/default", spend: { month: "2026-12", spentMicros: 0, reservedMicros: 0, capMicros: 1_000_000, capReached: false } }

test("System One unconfigured: the non-author council decides from its validated verdict, CLEO records it, the ledger names the id", async () => {
  const cli = stubCleo({})
  const panel = scriptedPanel({ votes: [vote("contrarian", true, 0.8), vote("first-principles", true, 0.9), vote("executor", true, 0.7)] })
  const { store, ledger } = goalLedger()
  const outcome = await deciderChain([systemOneDecider({ runCleo: cli.runCleo }), councilDecider({ panel, runCleo: cli.runCleo })], ledger).decide(request)

  expect(outcome).toMatchObject({ decided: true, decider: "council", answer: true, decisionId: "D701" })
  if (!outcome.decided) throw new Error("undecided")
  expect(outcome.confidence).toBeCloseTo(0.8)
  expect(panel.briefs[0]!.exclude).toEqual(["ses_worker", "ses_lead", "ses_worker_sub1", "ses_worker_sub2"])
  const verbs = cli.calls().map((c) => c.slice(0, 2).join(" "))
  expect(verbs).toEqual(["decide status", "memory decision-store"]) // unconfigured never asks
  const store_ = cli.calls()[1]!
  expect(store_[store_.indexOf("--decided-by") + 1]).toBe("council")
  expect(store_[store_.indexOf("--linked-task") + 1]).toBe("T42")
  const events = store.all("flagged").filter((e) => e.type === "internal-decision")
  expect(events.map((e) => [e.decider, e.decided, e.reason ?? e.decisionId])).toEqual([["system-one", false, "unconfigured"], ["council", true, "D701"]])
})

test("System One below the threshold: the council decides instead, and both attempts are journalled", async () => {
  const cli = stubCleo({ status: REACHABLE, ask: { profile: "jev/default", answer: { type: "noul", value: true, probability: 0.68, confidence: 0.36 }, source: "provider", latencyMs: 263, costUsd: 0.0007 } })
  const panel = scriptedPanel({ votes: [vote("contrarian", false, 0.9), vote("outsider", false, 0.8), vote("executor", false, 0.7)] })
  const { store, ledger } = goalLedger()
  const outcome = await deciderChain([systemOneDecider({ runCleo: cli.runCleo }), councilDecider({ panel, runCleo: cli.runCleo })], ledger).decide(request)
  expect(outcome).toMatchObject({ decided: true, decider: "council", answer: false, decisionId: "D701" })
  expect(cli.calls().map((c) => c.slice(0, 2).join(" "))).toEqual(["decide status", "decide ask", "memory decision-store"])
  const events = store.all("flagged").filter((e) => e.type === "internal-decision")
  expect(events.map((e) => [e.decider, e.decided, e.reason ?? e.decisionId])).toEqual([["system-one", false, "below-threshold"], ["council", true, "D701"]])
})

test("System One at the threshold decides alone: recorded in CLEO, the ledger names its id, the council is never convened", async () => {
  const cli = stubCleo({ status: REACHABLE, ask: { profile: "jev/default", answer: { type: "noul", value: true, probability: 0.9, confidence: 0.8 }, source: "provider", latencyMs: 263, costUsd: 0.0007 } })
  const panel = scriptedPanel({ votes: [] })
  const { store, ledger } = goalLedger()
  const outcome = await deciderChain([systemOneDecider({ runCleo: cli.runCleo }), councilDecider({ panel, runCleo: cli.runCleo })], ledger).decide(request)
  expect(outcome).toMatchObject({ decided: true, decider: "system-one", answer: true, confidence: 0.8, decisionId: "D701" })
  expect(panel.briefs).toEqual([])
  const store_ = cli.calls()[2]!
  expect(store_[store_.indexOf("--decided-by") + 1]).toBe("agent")
  expect(store.all("flagged").filter((e) => e.type === "internal-decision")).toMatchObject([{ decider: "system-one", decided: true, decisionId: "D701", confidence: 0.8, task: "T42", costUsd: 0.0007 }])
})

test("an invalid, author-seated, contested or weak verdict decides nothing and records nothing", async () => {
  const verdicts: Array<[unknown, string]> = [
    [{ votes: [vote("ses_worker", true, 0.9), vote("outsider", true, 0.9), vote("executor", true, 0.9)] }, "invalid-verdict"], // the author on the panel
    [{ votes: [vote("contrarian", true, 0.9), vote("outsider", true, 0.9)] }, "invalid-verdict"], // too few voters
    [{ votes: [vote("contrarian", true, 0.9), vote("contrarian", true, 0.9), vote("executor", true, 0.9)] }, "invalid-verdict"], // a voter twice
    [{ votes: [vote("contrarian", true, 0.9), { ...vote("outsider", true, 0.9), evidence: [] }, vote("executor", true, 0.9)] }, "invalid-verdict"], // no evidence
    [{ votes: [vote("contrarian", true, 0.9), { ...vote("outsider", true, 0.9), rationale: " " }, vote("executor", true, 0.9)] }, "invalid-verdict"], // no rationale
    [{ votes: [vote("contrarian", true, 1.4), vote("outsider", true, 0.9), vote("executor", true, 0.9)] }, "invalid-verdict"], // confidence out of range
    ["the council says yes", "invalid-verdict"],
    [{ votes: [vote("contrarian", true, 0.9), vote("outsider", false, 0.9), vote("executor", true, 0.2)] }, "contested"],
    [{ votes: [vote("contrarian", true, 0.6), vote("outsider", true, 0.6), vote("executor", false, 0.1)] }, "below-threshold"],
  ]
  for (const [verdict, reason] of verdicts) {
    const cli = stubCleo({})
    const outcome = await councilDecider({ panel: scriptedPanel(verdict), runCleo: cli.runCleo }).decide(request)
    expect(outcome).toMatchObject({ decided: false, decider: "council", reason })
    expect(() => cli.calls()).toThrow() // the stub was never run: nothing recorded
  }
  const failing: CouncilPanel = { convene: async () => { throw new Error("no subagents") } }
  expect(await councilDecider({ panel: failing, runCleo: stubCleo({}).runCleo }).decide(request)).toMatchObject({ decided: false, reason: "unavailable" })
  const hung: CouncilPanel = { convene: () => new Promise(() => {}) }
  expect(await councilDecider({ panel: hung, runCleo: stubCleo({}).runCleo, timeoutMs: 50 }).decide(request)).toMatchObject({ decided: false, reason: "timeout" })
})

test("a panel of the author's own sub-sessions is refused: the lineage in exclude is enforced, not just the author id", async () => {
  for (const votes of [
    [vote("ses_worker_sub1", true, 0.9), vote("ses_worker_sub2", true, 0.9), vote("executor", true, 0.9)],
    [vote(" ses_lead ", true, 0.9), vote("outsider", true, 0.9), vote("executor", true, 0.9)],
    [vote("ses_worker/agent-3", true, 0.9), vote("outsider", true, 0.9), vote("executor", true, 0.9)], // a prefix of the author
    [vote("ses_lead.child", true, 0.9), vote("outsider", true, 0.9), vote("executor", true, 0.9)], // a prefix of a lineage entry
  ]) {
    const cli = stubCleo({})
    const { store, ledger } = goalLedger()
    const outcome = await deciderChain([councilDecider({ panel: scriptedPanel({ votes }), runCleo: cli.runCleo })], ledger).decide(request)
    expect(outcome).toMatchObject({ decided: false, decider: "council", reason: "invalid-verdict", detail: expect.stringContaining("lineage") })
    expect(() => cli.calls()).toThrow() // nothing recorded
    expect(store.all("flagged").filter((e) => e.type === "internal-decision")).toMatchObject([{ decided: false, reason: "invalid-verdict" }])
  }
})

test("a panel exactly at the threshold decides (support is compared with a float tolerance)", async () => {
  for (const threshold of [0.7, 0.6, 0.3, 0.1]) {
    const cli = stubCleo({})
    const panel = scriptedPanel({ votes: [vote("contrarian", true, threshold), vote("outsider", true, threshold), vote("executor", true, threshold)] })
    const outcome = await councilDecider({ panel, runCleo: cli.runCleo }).decide({ ...request, threshold })
    expect(outcome).toMatchObject({ decided: true, decider: "council", answer: true, decisionId: "D701" })
  }
  // Just below the bound still does not decide.
  const weak = scriptedPanel({ votes: [vote("contrarian", true, 0.7), vote("outsider", true, 0.7), vote("executor", true, 0.69)] })
  expect(await councilDecider({ panel: weak, runCleo: stubCleo({}).runCleo }).decide({ ...request, threshold: 0.7 })).toMatchObject({ decided: false, reason: "below-threshold" })
})
