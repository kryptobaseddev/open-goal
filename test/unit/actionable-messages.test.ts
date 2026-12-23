import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { M, MESSAGE_BUILDERS, renderMessage, type Choice, type EngineMessage } from "../../src/server/messages"

// T054 — actionable message content. Owner directive: every toast, banner
// and dialog carries the CAUSE plus CONCRETE CHOICES. This suite pins that
// no engine notice is actionless: every registered builder yields a cause
// and at least one runnable choice, and app.ts renders no raw notice
// strings (everything goes through the builders).

const samples: Record<string, () => EngineMessage> = {
  goalStarted: () => M.goalStarted("Ship the widget"),
  cleanStarted: () => M.cleanStarted("ses_123", "ship-v031"),
  startPicker: () => M.startPicker([{ slug: "demo", title: "Demo", valid: true }]),
  startPickerEmpty: () => M.startPickerEmpty(2),
  goalSummary: () => M.goalSummary("goal complete — 5/5 criteria proven", 2, "complete"),
  amended: () => M.amended(2, "C15 needle 0.2.0 → 0.2.2"),
  baselineRebased: () => M.baselineRebased("demo", "a".repeat(40), "b".repeat(40)),
  protectedBlessed: () => M.protectedBlessed("demo", "oracle.txt", "c".repeat(40)),
  protectedCommitted: () => M.protectedCommitted("demo", "a".repeat(40), "b".repeat(40), [{ path: "oracle.txt", added: 1, removed: 1, commits: [{ sha: "b".repeat(40), author: "owner", subject: "oracle update" }] }]),
  ownerActs: () => M.ownerActs("demo", "Demo", "Status: needs_review.", [{ label: "Resume demo", run: "/goal resume demo", act: "resume" }]),
  policyApplied: () => M.policyApplied("amendment", "timeout", "criteria changed [C2]", "demo"),
  stallReported: () => M.stallReported(3),
  runStateRepaired: () => M.runStateRepaired("demo", ".opencode/goals/demo/run.json.corrupt-1.json"),
  staleWrite: () => M.staleWrite("demo", 4, 7),
  divergenceChanged: () => M.divergenceChanged(),
  divergenceAdopted: () => M.divergenceAdopted("demo"),
  divergenceRestored: () => M.divergenceRestored("demo"),
  pausedAdmissionError: () => M.pausedAdmissionError("socket closed"),
  awaitingAnswer: () => M.awaitingAnswer("which provider?"),
  pausedUserMessage: () => M.pausedUserMessage(),
  budgetStopped: () => M.budgetStopped("Ship the widget"),
  backstopStopped: () => M.backstopStopped("Ship the widget", 200),
  blocked: () => M.blocked("missing-stripe-key", "no credential", "a Stripe API key"),
  pausedInterrupted: () => M.pausedInterrupted("interrupted: dismissed question"),
  pausedStalled: () => M.pausedStalled("stalled: no change for 3 turns"),
  verifying: () => M.verifying(),
  complete: () => M.complete("Ship the widget", 0),
  needsSignOff: () => M.needsSignOff(["C4", "C7"]),
  needsReview: () => M.needsReview("C15 rejected 3 times"),
  disputed: () => M.disputed(["C1", "C4"]),
  claimRejected: () => M.claimRejected("C15 FAILED [host] output lacks \"0.3.0\""),
  attached: () => M.attached("Ship the widget", "paused"),
  archived: () => M.archived("Ship the widget", "ship-the-widget"),
  launchExpired: () => M.launchExpired(),
  amendmentExpired: () => M.amendmentExpired(),
  ownerOperationFailed: () => M.ownerOperationFailed("review expired"),
  managerOperation: () => M.managerOperation("abort", "Selected goal"),
  storeMigration: () => M.storeMigration({ source: { goals: ".opencode/goals" }, target: { goals: ".cleo/goals" }, totals: { goals: 3, migratable: 2 } }, "a".repeat(64)),
  amendmentChanged: () => M.amendmentChanged(),
  amendmentInterrupted: () => M.amendmentInterrupted(),
  launchChanged: () => M.launchChanged(),
  launchOutcome: () => M.launchOutcome("demo", "failed", "reservation refused; nothing started"),
  launchActivity: () => M.launchActivity("demo", "rehearsing checks; no run exists yet"),
  launchFailed: () => M.launchFailed("admission refused"),
  goalWait: () => M.goalWait(120, "build running"),
  commandDeferred: () => M.commandDeferred("resume", "turn"),
  amendProposed: () => M.amendProposed("outcome: unchanged · criteria changed [C15]"),
  supersedeAck: () => M.supersedeAck("ship-v3", "ship-v2", "running"),
  pausedAfterVerdict: () => M.pausedAfterVerdict("C15 FAILED [host] output lacks \"0.3.0\""),
  completeDecision: () => M.completeDecision("Ship the widget", false, 2),
  completeFallback: () => M.completeFallback("Ship the widget", 1, "next-goal"),
  continueWork: () => M.continueWork("Ship the widget", "cleo-t900", "T900"),
  continueStopped: () => M.continueStopped("the next candidate is in a project this loop has never worked in"),
  peerAnnounced: () => M.peerAnnounced("T900"),
  peerReplied: () => M.peerReplied("peer@host", "T777"),
  workstreamDispatched: () => M.workstreamDispatched("ws-1", "worker@host", "T900"),
  workstreamReturned: () => M.workstreamReturned("ws-1", "T900", "worker@host", false, "no evidence atoms"),
  criterionDecided: () => M.criterionDecided("C2", "system-one", "D701", 0.9),
  goalRetired: () => M.goalRetired("C2", "retired by internal decision D703: the tag moved on"),
}

/** A choice is concrete when it names a command, a worker tool, or an
 *  imperative phrase — never a bare noun or empty hint. */
const concrete = (c: Choice) =>
  c.run.startsWith("/goal") || c.run.startsWith("goal_") || /^(reply|keep|edit|read|answer|watch|open|install|decompose|start|create|cleo)\b/i.test(c.run)

describe("no engine notice is actionless (T054)", () => {
  test("the registry covers every builder in M", () => {
    expect(new Set(MESSAGE_BUILDERS)).toEqual(new Set(Object.keys(samples)))
  })

  test("every message carries a cause and ≥1 concrete choice", () => {
    for (const [name, build] of Object.entries(samples)) {
      const m = build()
      expect(m.text.length, `${name} has a cause`).toBeGreaterThan(10)
      expect(m.choices.length, `${name} has choices`).toBeGreaterThanOrEqual(1)
      for (const c of m.choices) {
        expect(c.label.length, `${name} choice label`).toBeGreaterThan(2)
        expect(concrete(c), `${name} choice "${c.run}" is concrete`).toBe(true)
      }
      expect(["info", "success", "warning", "error"], `${name} level`).toContain(m.level)
    }
  })

  test("rendering keeps the choices visible in plain text (a toast stays actionable)", () => {
    const m = M.needsSignOff(["C4"])
    const rendered = renderMessage(m)
    expect(rendered).toContain("sign-off")
    for (const c of m.choices) expect(rendered).toContain(c.run)
    expect(rendered).toContain(" — ")
  })

  test("the message ids name their decision points", () => {
    for (const id of ["goal.complete", "goal.needs-review.signoff", "goal.blocked", "goal.budget.stopped"]) {
      const name = Object.entries(samples).find(([, build]) => build().id === id)
      expect(name, id).toBeDefined()
    }
  })
})

describe("app.ts renders no raw engine notices (drift guard)", () => {
  const source = readFileSync(join(import.meta.dir, "..", "..", "src", "server", "app.ts"), "utf8")

  test("every this.notice( outside the say helper is gone — engine notices go through noticeM", () => {
    const hits = [...source.matchAll(/this\.notice\(/g)]
    expect(hits.length).toBe(1) // the say() helper itself; say echoes already carry choice tails
    const sayRegion = source.slice(source.indexOf("const say ="))
    expect(sayRegion.includes("this.notice(sessionID, message, level)")).toBe(true)
  })

  test("the engine wires a healthy number of builder notices", () => {
    expect((source.match(/this\.noticeM\(/g) ?? []).length).toBeGreaterThanOrEqual(12)
  })

  test("every M.<builder> referenced in app.ts exists in the registry", () => {
    const used = new Set([...source.matchAll(/\bM\.([a-zA-Z]+)/g)].map((m) => m[1]!))
    expect(used.size).toBeGreaterThanOrEqual(12)
    for (const name of used) expect(MESSAGE_BUILDERS, name).toContain(name)
  })
})
