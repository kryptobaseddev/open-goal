import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { BUNDLED_PROVIDER, loadCore, withDecide } from "../../src/contract/provider"
import { lockOf, parseContract } from "../../src/contract/parse"
import { LAUNCH_DIRECTIVE_OPTION, type Autonomy } from "../../src/contract/types"
import type { CleoRun } from "../../src/engine/cleo-bridge"
import type { Decider, DeciderOutcome, DeciderRequest } from "../../src/engine/decider"
import {
  LAUNCH_DIRECTIVE_QUESTION,
  authorizeLaunch,
  directiveUnprovenEvent,
  launchDirective,
  launchDirectiveMessage,
  launchDirectiveNotice,
  launchExclude,
  launchStateText,
  launchThreshold,
  launchThresholdClampedEvent,
  standingDirectiveEvent,
  type AuthorizedLaunch,
  type LaunchDirectiveRequest,
  type RefusedLaunch,
} from "../../src/engine/launch-directive"
import { launchQuestion } from "../../src/engine/launches"

// T297 AC6 — a launch that continues the owner's standing directive, pure
// half. A contract may cite an answer the owner already gave CLEO
// (`autonomy.launch`); the engine proves that answer itself and asks its
// internal decider one question before a launch needs no card. Here the cleo
// runner and the decider are stubs, so every shape is scripted. Whatever
// cannot be proven fails closed: the launch waits for the owner.

const DIRECTIVE = "May the builder launch a goal that proves each published release without a launch card?"
const SLUG = "release-proof"
const GOAL = `schema: goal/v1
id: release-proof
title: Release proof
intent:
  verbatim: "prove the release"
outcome: the release notes cite the shipped version and the tag exists
scope:
  in: [RELEASE.md, docs/releases/**]
  out: [the shipped code]
non_goals:
  - Redesigning the release process
criteria:
  - id: C1
    statement: RELEASE.md cites the shipped version
    essential: true
    check: {kind: command, run: "grep -q '0.13.1' RELEASE.md"}
  - id: C2
    statement: the release notes read as a full page
    essential: false
    check: {kind: verifier, ask: "Do the notes read as a full page?"}
invariants:
  - id: I1
    statement: package.json is untouched
    check: {kind: diff, paths: [package.json]}
cleo: {tasks: [{id: T900}]}
autonomy: {decide: [flag, retire], decide_threshold: 0.8, launch: {decision: "D0123", question: "${DIRECTIVE}"}}
verification: {mode: host}
`
const withAutonomy = (autonomy: string) => GOAL.replace(/^autonomy: .*$/m, `autonomy: ${autonomy}`)
const parse = (text: string) => parseContract(text, { slug: SLUG, decisions: [] })
const contractOf = (text: string) => parse(text).contract!
const errors = (text: string) => parse(text).issues.filter((i) => i.level === "error").map((i) => `${i.path}: ${i.message}`)
const citedQuestion = () => `question: "${DIRECTIVE}"`
/** The goal with `block` as the launch directive: `autonomy: {launch: <block>}`. */
const launchOf = (block: string) => withAutonomy(`{launch: ${block}}`)
/** A locked contract's SHA256, as the engine names it in the state and the decision. */
const LOCK = "a1b2c3d4e5f6".padEnd(64, "0")

describe("AC6: autonomy.launch cites the owner's answer, strictly", () => {
  test("a directive is the CLEO decision and its exact question; the option is optional and nothing is defaulted into the contract", () => {
    expect(contractOf(GOAL).autonomy.launch).toEqual({ decision: "D0123", question: DIRECTIVE })
    expect(contractOf(launchOf(`{decision: "D0123", ${citedQuestion()}, option: "Yes"}`)).autonomy.launch).toEqual({ decision: "D0123", question: DIRECTIVE, option: "Yes" })
    // the exact option the owner chose, whatever its spelling; each value is trimmed
    expect(contractOf(launchOf(`{decision: " D0123 ", question: "  ${DIRECTIVE}  ", option: " Go ahead "}`)).autonomy.launch).toEqual({ decision: "D0123", question: DIRECTIVE, option: "Go ahead" })
    // the other autonomy fields are untouched, and the block sits last among them
    const autonomy = contractOf(GOAL).autonomy
    expect(autonomy.decide).toEqual(["flag", "retire"])
    expect(autonomy.decide_threshold).toBe(0.8)
    expect(Object.keys(autonomy).at(-1)).toBe("launch")
    // the block is covered by the lock
    expect(parse(GOAL).lock).not.toBe(parse(withAutonomy("{decide: [flag, retire], decide_threshold: 0.8}")).lock)
    expect(parse(GOAL).lock).toBe(lockOf(GOAL))
  })

  test("the engine reads the option the contract names, else the one the owner is taken to have chosen", () => {
    expect(LAUNCH_DIRECTIVE_OPTION).toBe("Yes")
    expect(launchDirective(contractOf(GOAL).autonomy)).toEqual({ decision: "D0123", question: DIRECTIVE, option: "Yes" })
    expect(launchDirective({ launch: { decision: "D1", question: "Q?", option: "Go ahead" } })).toEqual({ decision: "D1", question: "Q?", option: "Go ahead" })
    expect(launchDirective({})).toBeUndefined()
    expect(launchDirective({ launch: undefined })).toBeUndefined()
  })

  test("each key is required to be a non-empty string and is refused by name", () => {
    const noDecision = "autonomy.launch.decision: decision is required: the id of the CLEO decision that holds the owner's answer"
    const noQuestion = "autonomy.launch.question: question is required: the exact question the owner answered"
    const badOption = "autonomy.launch.option: option must be a non-empty string: the exact option the owner chose"
    expect(errors(launchOf(`{${citedQuestion()}}`))).toEqual([noDecision])
    for (const value of ['""', '"   "', "null", "5", "[D0123]"]) {
      const text = launchOf(`{decision: ${value}, ${citedQuestion()}}`)
      expect(errors(text), `decision: ${value}`).toEqual([noDecision])
      expect(parse(text).contract).toBeUndefined()
    }
    expect(errors(launchOf("{decision: D0123}"))).toEqual([noQuestion])
    for (const value of ['""', "null", "7"]) expect(errors(launchOf(`{decision: D0123, question: ${value}}`)), `question: ${value}`).toEqual([noQuestion])
    for (const value of ['""', '" "', "null", "true", "3"]) {
      const text = launchOf(`{decision: D0123, ${citedQuestion()}, option: ${value}}`)
      expect(errors(text), `option: ${value}`).toEqual([badOption])
      expect(parse(text).contract).toBeUndefined()
    }
    // every problem is named at once, so one pass of goal_validate repairs the block
    expect(errors(launchOf("{decision: null}"))).toEqual([noDecision, noQuestion])
  })

  test("the block must be a mapping, and any other key under it is refused by name", () => {
    const notMapping = "autonomy.launch: launch must be a mapping with decision, question and an optional option"
    expect(errors(withAutonomy("{launch: yes}"))).toEqual([notMapping])
    expect(errors(withAutonomy(`{launch: [D0123, "${DIRECTIVE}"]}`))).toEqual([notMapping])
    expect(errors(withAutonomy("{launch: null}"))).toEqual([notMapping])
    expect(errors(launchOf(`{decision: D0123, ${citedQuestion()}, threshold: 0.9}`))).toEqual(["autonomy.launch.threshold: unknown key; allowed: decision, question, option"])
    expect(errors(launchOf(`{decision: D0123, ${citedQuestion()}, option: "Yes", decide: [flag]}`))).toEqual(["autonomy.launch.decide: unknown key; allowed: decision, question, option"])
    // an unknown key is refused even beside an otherwise sound block: a key nobody reads must not look like the owner's word
    const extra = launchOf(`{decision: D0123, ${citedQuestion()}, option: "Yes", approved: true}`)
    expect(errors(extra)).toEqual(["autonomy.launch.approved: unknown key; allowed: decision, question, option"])
    expect(parse(extra).contract).toBeUndefined()
  })

  test("an old contract without the block parses byte for byte as before: no launch key, the same autonomy, the same lock", async () => {
    const LEGACY: Autonomy = { questions: "defer", on_user_message: "steer", on_interrupt: "pause", amend: [], on_stall: "pause" }
    for (const autonomy of ["{decide: [flag, retire], decide_threshold: 0.8}", "{decide: [flag]}", "{}"]) {
      const text = withAutonomy(autonomy)
      const result = parse(text)
      expect("launch" in result.contract!.autonomy, autonomy).toBe(false)
      expect(result.lock, autonomy).toBe(lockOf(text))
      expect(errors(text), autonomy).toEqual([])
    }
    expect(contractOf(withAutonomy("{}")).autonomy).toEqual(LEGACY)
    // the repo's own valid fixture, untouched
    const valid = await Bun.file(join(import.meta.dir, "../fixtures/valid.goal.yaml")).text()
    const parsed = parseContract(valid, { decisions: [] })
    expect("launch" in parsed.contract!.autonomy).toBe(false)
    expect(parsed.lock).toBe(lockOf(valid))
    expect(parsed.issues.filter((i) => i.level === "error")).toEqual([])
  })

  test("a core that drops the block keeps it, and its errors, from the bundled copy (the T299 overlay)", () => {
    const without = withAutonomy("{decide: [flag, retire], decide_threshold: 0.8}")
    // what a core that knows the decide fields but not `launch` hands back: the same contract without the block
    const dropped = BUNDLED_PROVIDER.impl.parseContract(without, { slug: SLUG, decisions: [] })
    expect(dropped.contract!.autonomy.launch).toBeUndefined()
    const kept = withDecide({ ...dropped, lock: "x" }, GOAL, { slug: SLUG, decisions: [] })
    expect(kept.contract!.autonomy.launch).toEqual({ decision: "D0123", question: DIRECTIVE })
    expect(kept.lock).toBe("x") // the lock is the caller's: the overlay adds a field, never a re-hash
    // identical to the bundled parse of the same text, which is what parity with core requires
    const bundled = BUNDLED_PROVIDER.impl.parseContract(GOAL, { slug: SLUG, decisions: [] })
    expect(JSON.stringify(kept.contract)).toBe(JSON.stringify(bundled.contract))
    expect(kept.issues).toEqual(bundled.issues)
    // an invalid block is refused through the overlay too, naming the field: it never parses as valid wherever core serves
    const invalid = launchOf("{decision: D0123, threshold: 0.9}")
    const refused = withDecide(dropped, invalid, { slug: SLUG, decisions: [] })
    expect(refused.contract).toBeUndefined()
    // the serving parser's own issues stay (here its warning), and the block's errors come from the bundled copy, in its order
    expect(refused.issues.filter((i) => i.level === "error")).toEqual(parse(invalid).issues.filter((i) => i.level === "error"))
    expect(refused.issues.map((i) => `${i.level} ${i.path}`)).toEqual(["warning criteria[0].proves", "error autonomy.launch.threshold", "error autonomy.launch.question"])
    // nothing to overlay: the result comes back as the same object
    expect(withDecide(bundled, GOAL, { slug: SLUG, decisions: [] })).toBe(bundled) // carries decide, decide_threshold and launch
    expect(withDecide(dropped, without, { slug: SLUG, decisions: [] })).toBe(dropped) // the text cites no directive
  })

  test("the installed core serves the block through the provider, and refuses an invalid one", async () => {
    const core = await loadCore().catch(() => undefined)
    if (!core || "reason" in core) return
    const result = core.impl.parseContract(GOAL, { slug: SLUG, decisions: [] })
    expect(result.contract!.autonomy.launch).toEqual({ decision: "D0123", question: DIRECTIVE })
    expect(JSON.stringify(result.contract)).toBe(JSON.stringify(contractOf(GOAL)))
    const bad = core.impl.parseContract(launchOf("{decision: D0123}"), { slug: SLUG, decisions: [] })
    expect(bad.contract).toBeUndefined()
    expect(bad.issues.map((i) => i.path)).toContain("autonomy.launch.question")
  })
})

describe("AC6: the state the decider judges", () => {
  const contract = contractOf(GOAL)
  const directive = launchDirective(contract.autonomy)!

  test("the locked draft, the directive with the option the owner chose, then the contract: title, outcome, scope, non-goals, criteria and invariants", () => {
    const text = launchStateText({ contract, lock: LOCK, directive })
    expect(text.split("\n")).toEqual([
      `Launch asked for: goal "Release proof" (${SLUG}), contract SHA256 ${LOCK}. No run exists yet.`,
      `The owner's standing directive, as the contract cites it: CLEO decision D0123, answered by the owner with "Yes".`,
      `  Question the owner answered: ${DIRECTIVE}`,
      "The contract:",
      "  Title: Release proof",
      "  Outcome: the release notes cite the shipped version and the tag exists",
      "  Scope in:",
      "    - RELEASE.md",
      "    - docs/releases/**",
      "  Scope out:",
      "    - the shipped code",
      "  Non-goals:",
      "    - Redesigning the release process",
      "  Criteria:",
      "    - C1 (essential, command): RELEASE.md cites the shipped version",
      "    - C2 (optional, verifier): the release notes read as a full page",
      "  Invariants:",
      "    - I1 (invariant, diff): package.json is untouched",
    ])
    // the option is the one the contract names
    expect(launchStateText({ contract, lock: LOCK, directive: { ...directive, option: "Go ahead" } }).split("\n")[1]).toBe(
      `The owner's standing directive, as the contract cites it: CLEO decision D0123, answered by the owner with "Go ahead".`,
    )
  })

  test("nothing listed is said so, and a statement that spans lines reads on one line", () => {
    const bare = contractOf(
      GOAL.replace("scope:\n  in: [RELEASE.md, docs/releases/**]\n  out: [the shipped code]\n", "")
        .replace("invariants:\n  - id: I1\n    statement: package.json is untouched\n    check: {kind: diff, paths: [package.json]}\n", "")
        .replace("statement: the release notes read as a full page", "statement: >-\n      the release notes read\n      as a full page"),
    )
    expect(bare.scope).toEqual({ in: [], out: [] })
    const text = launchStateText({ contract: bare, lock: LOCK, directive })
    expect(text).toContain("  Scope in:\n    (none)\n  Scope out:\n    (none)\n")
    expect(text).toContain("    - C2 (optional, verifier): the release notes read as a full page\n  Invariants:\n    (none)")
    expect(text.endsWith("    (none)")).toBe(true)
  })
})

describe("AC6: the asking session's lineage", () => {
  const ses = (id: string, parentID?: string) => ({ id, ...(parentID ? { parentID } : {}) })
  const run = (slug: string, sessionID: string, extra: Record<string, unknown> = {}) => ({ slug, runId: `run-${slug}`, sessionID, workers: [], ...extra })
  const sorted = (ids: string[]) => [...ids].sort()

  test("the session itself, the sessions above it in the host's list, and every session spawned below any of them; a stranger is not in it", () => {
    const listed = [ses("ses_author", "ses_parent"), ses("sub", "ses_author"), ses("deep", "sub"), ses("ses_parent"), ses("sibling", "ses_parent"), ses("other"), ses("stranger", "other")]
    const excluded = launchExclude("ses_author", listed, [])
    expect(sorted(excluded)).toEqual(sorted(["ses_author", "ses_parent", "sub", "sibling", "deep"]))
    expect(new Set(excluded).size).toBe(excluded.length)
    expect(excluded).not.toContain("other")
    expect(excluded).not.toContain("stranger")
    expect(launchExclude("ses_author", [ses("ses_author")], [])).toEqual(["ses_author"])
    // a parent cycle in the host's list is followed no further
    expect(sorted(launchExclude("ses_a", [ses("ses_a", "ses_b"), ses("ses_b", "ses_a")], []))).toEqual(["ses_a", "ses_b"])
  })

  test("every goal the asking session ran or launched: that goal's workers, what it spawned below and what is above it", () => {
    // ses_lead works goal a and launched goal b fresh; b's worker never ran a goal, so only the run records name it
    const a = run("a", "ses_lead")
    const b = run("b", "ses_b", { parentSessionID: "ses_lead", handoff: { fromSessionID: "ses_lead", toSessionID: "ses_b" } })
    expect(sorted(launchExclude("ses_lead", [ses("ses_lead")], [a, b]))).toEqual(["ses_b", "ses_lead"])
    expect(launchExclude("ses_lead", [ses("ses_lead")], [])).toEqual(["ses_lead"]) // without the run records nothing names b's worker
    // a goal the asking session was attached to names its other workers too
    const handed = run("a", "ses_old", { workers: ["ses_lead"] })
    expect(sorted(launchExclude("ses_lead", [ses("ses_lead")], [handed]))).toEqual(["ses_lead", "ses_old"])
    // a goal nobody in the asking session's chain touched adds nothing
    expect(launchExclude("ses_author", [ses("ses_author")], [a, b])).toEqual(["ses_author"])
  })
})

const contract = contractOf(GOAL)
const directive = launchDirective(contract.autonomy)!
const request: LaunchDirectiveRequest = { contract, lock: LOCK, author: "ses_author", exclude: ["ses_author", "ses_sub"], task: "T900" }

const ok = (data: unknown) => ({ stdout: JSON.stringify({ success: true, data }), exit: 0 })
/** What cleo answers for a decision it knows nothing about. */
const notFound = (id: string) => ({ stdout: JSON.stringify({ success: false, error: { code: "E_NOT_FOUND", message: `decision ${id} not found` } }), exit: 4 })
const ownerRecord = (extra: Record<string, unknown> = {}) => ({ id: "D0123", question: DIRECTIVE, answer: { option: "Yes" }, answeredBy: "owner", via: "ask-tool", ...extra })

/** A cleo that answers each call as `answer` says (every decision is not found unless it says otherwise), in the order of a shared log. */
function cleo(log: string[], answer: (argv: string[]) => { stdout: string; exit: number } = (argv) => notFound(String(argv[2]))) {
  const calls: string[][] = []
  const runCleo: CleoRun = async (argv) => {
    calls.push(argv)
    log.push(`cleo ${argv.slice(0, 2).join(" ")}`)
    return answer(argv)
  }
  return { calls, runCleo }
}

const yes = (confidence = 0.9, decisionId = "D900"): DeciderOutcome => ({ decided: true, decider: "system-one", answer: true, confidence, decisionId, rationale: `System One (jev/default) answered yes with confidence ${confidence} (threshold 0.8). Raised by ses_author. State: everything` })
const no: DeciderOutcome = { decided: true, decider: "system-one", answer: false, confidence: 0.95, decisionId: "D901", rationale: "System One (jev/default) answered no with confidence 0.95 (threshold 0.8). Raised by ses_author. State: everything" }
const low: DeciderOutcome = { decided: false, decider: "system-one", reason: "below-threshold", detail: "System One answered yes with confidence 0.4, below the threshold 0.8" }
const gone: DeciderOutcome = { decided: false, decider: "system-one", reason: "unconfigured", detail: "no System One provider is configured (cleo decide config)" }

/** A decider with one scripted answer; it records the request it was given and logs that it was asked. */
function scripted(log: string[], outcome: DeciderOutcome | Error): Decider & { requests: DeciderRequest[] } {
  const requests: DeciderRequest[] = []
  return {
    requests,
    async decide(asked) {
      requests.push(asked)
      log.push("decider")
      if (outcome instanceof Error) throw outcome
      return outcome
    },
  }
}

const state = (c = contract) => launchStateText({ contract: c, lock: LOCK, directive })

describe("AC6: the decision procedure, in order, failing closed", () => {
  test("the question is exactly the specified one", () => {
    expect(LAUNCH_DIRECTIVE_QUESTION).toBe("Does this contract continue the owner's directive without adding scope the owner did not ask for?")
  })

  test("a contract that cites no directive authorizes nothing, and reads nothing", async () => {
    const log: string[] = []
    const cli = cleo(log)
    const decider = scripted(log, yes())
    expect(await authorizeLaunch({ ...request, contract: contractOf(withAutonomy("{decide: [flag, retire]}")) }, { runCleo: cli.runCleo, decide: decider })).toEqual({ kind: "none" })
    expect(cli.calls).toEqual([])
    expect(decider.requests).toEqual([])
    expect(log).toEqual([])
  })

  test("an incomplete lineage authorizes nothing: cleo is not read and the decider is not asked, and why names the host's reason", async () => {
    const log: string[] = []
    const cli = cleo(log, () => ok(ownerRecord())) // a proven answer and a yes would otherwise authorize
    const decider = scripted(log, yes())
    const why = "the host's session list did not settle within 2000 ms"
    expect(await authorizeLaunch({ ...request, excludeIncomplete: why }, { runCleo: cli.runCleo, decide: decider })).toEqual({
      kind: "unproven",
      directive,
      stage: "lineage",
      why: `the host's session list is incomplete (${why}), so a session the launching session spawned may be missing and nobody can be shown to be outside its lineage; the decider was not asked`,
    })
    expect(cli.calls).toEqual([])
    expect(decider.requests).toEqual([])
  })

  test("a proven answer and a decided yes: the owner's answer is read first, then the decider is asked exactly once, with the engine's own request", async () => {
    const log: string[] = []
    const cli = cleo(log, () => ok(ownerRecord({ via: "mbx-owner", source: "mbx 01ABC from owner@macbook" })))
    const decider = scripted(log, yes(0.95, "D905"))
    const authorization = await authorizeLaunch(request, { runCleo: cli.runCleo, decide: decider })
    expect(log).toEqual(["cleo ask show", "decider"]) // the owner's answer is asked for before the decider
    expect(cli.calls).toEqual([["ask", "show", "D0123", "--json"]])
    expect(decider.requests).toEqual([
      {
        question: LAUNCH_DIRECTIVE_QUESTION,
        state: state(),
        threshold: 0.8, // the contract's
        author: "ses_author",
        exclude: ["ses_author", "ses_sub"],
        task: "T900", // the CLEO task the goal serves
        goal: { slug: SLUG, runId: `launch@${LOCK.slice(0, 12)}` }, // no run exists: the locked draft is the decision's goal
      },
    ])
    expect(authorization).toEqual({ kind: "authorized", directive, via: "mbx-owner", decider: "system-one", decisionId: "D905", confidence: 0.95, rationale: expect.stringContaining("answered yes with confidence 0.95") })
  })

  test("the request carries what the contract and the caller set: the contract's threshold, the task when the goal serves one, and none of the caller's word", async () => {
    const log: string[] = []
    const cli = cleo(log, () => ok(ownerRecord()))
    const plain = contractOf(withAutonomy(`{launch: {decision: "D0123", ${citedQuestion()}}}`)) // no decide_threshold, no cleo block
    const decider = scripted(log, yes())
    await authorizeLaunch({ contract: plain, lock: LOCK, author: "ses_author", exclude: ["ses_author"] }, { runCleo: cli.runCleo, decide: decider })
    expect(decider.requests).toEqual([{ question: LAUNCH_DIRECTIVE_QUESTION, state: state(plain), threshold: 0.75, author: "ses_author", exclude: ["ses_author"], goal: { slug: SLUG, runId: `launch@${LOCK.slice(0, 12)}` } }])
    expect(decider.requests[0]).not.toHaveProperty("task")
    expect(decider.requests[0]).not.toHaveProperty("excludeIncomplete")
  })

  test("T336 AC1: a contract that cites a directive cannot lower the launch threshold below the engine default: 0.5 is clamped to 0.75 and named; 0.8 is kept", async () => {
    expect(launchThreshold({ decide_threshold: 0.5 })).toEqual({ threshold: 0.75, clampedFrom: 0.5 })
    expect(launchThreshold({ decide_threshold: 0.74 })).toEqual({ threshold: 0.75, clampedFrom: 0.74 })
    expect(launchThreshold({ decide_threshold: 0.75 })).toEqual({ threshold: 0.75 })
    expect(launchThreshold({ decide_threshold: 0.8 })).toEqual({ threshold: 0.8 })
    expect(launchThreshold({})).toEqual({ threshold: 0.75 })
    const log: string[] = []
    const cli = cleo(log, () => ok(ownerRecord()))
    const lowered = contractOf(withAutonomy(`{decide_threshold: 0.5, launch: {decision: "D0123", ${citedQuestion()}}}`))
    expect(lowered.autonomy.decide_threshold).toBe(0.5) // the contract keeps what it set; only the launch check reads it clamped
    const decider = scripted(log, yes())
    await authorizeLaunch({ contract: lowered, lock: LOCK, author: "ses_author", exclude: ["ses_author"] }, { runCleo: cli.runCleo, decide: decider })
    expect(decider.requests.map((r) => r.threshold)).toEqual([0.75])
    expect(launchThresholdClampedEvent(directive, { threshold: 0.75, clampedFrom: 0.5 }, { sessionID: "ses_author", lock: LOCK, fresh: false })).toEqual({
      type: "launch-threshold-clamped",
      directive: "D0123",
      set: 0.5,
      threshold: 0.75,
      why: "the contract's decide_threshold 0.5 is below the engine default 0.75; a launch on the owner's standing directive is decided at 0.75",
      sessionID: "ses_author",
      lock: LOCK,
      fresh: false,
    })
  })

  test("an answer that is not proven never reaches the decider: unanswered, another question, another option, a non-owner answerer, a forged id", async () => {
    const unproven = async (record: unknown, why: string, asked: Partial<LaunchDirectiveRequest> = {}) => {
      const log: string[] = []
      const cli = cleo(log, () => ok(record))
      const decider = scripted(log, yes())
      const authorization = await authorizeLaunch({ ...request, ...asked }, { runCleo: cli.runCleo, decide: decider })
      expect(log).toEqual(["cleo ask show"]) // read once, and the decider was never asked
      expect(authorization).toEqual({ kind: "unproven", directive: launchDirective(asked.contract?.autonomy ?? contract.autonomy)!, stage: "owner-answer", why: `the owner's answer is not proven: ${why}` })
    }
    const at = "cleo ask show D0123: "
    await unproven({ ...ownerRecord(), answer: undefined }, `${at}it is unanswered`)
    await unproven(ownerRecord({ question: `${DIRECTIVE} ` }), `${at}its question is not the directive question the contract cites`)
    await unproven(ownerRecord({ answer: { option: "No" } }), `${at}the owner's answer is "No", not Yes`)
    await unproven(ownerRecord({ answeredBy: "agent" }), `${at}it was answered by "agent", not the owner`)
    await unproven(ownerRecord({ via: "agent-relay" }), `${at}it was answered through "agent-relay", which is not an owner channel (ask-tool, or mbx-owner with a source)`)
    await unproven(ownerRecord({ id: "D9999" }), `${at}the record names decision D9999, not D0123`)
    // the option the contract names is the one that must have been chosen
    const named = contractOf(launchOf(`{decision: "D0123", ${citedQuestion()}, option: "Go ahead"}`))
    await unproven(ownerRecord(), `${at}the owner's answer is "Yes", not Go ahead`, { contract: named })

    // a decision cleo knows nothing about: not found, and nothing else is asked
    const log: string[] = []
    const cli = cleo(log)
    const decider = scripted(log, yes())
    const forged = contractOf(launchOf(`{decision: "D-forged", ${citedQuestion()}}`))
    expect(await authorizeLaunch({ ...request, contract: forged }, { runCleo: cli.runCleo, decide: decider })).toEqual({
      kind: "unproven",
      directive: { decision: "D-forged", question: DIRECTIVE, option: "Yes" },
      stage: "owner-answer",
      why: "the owner's answer is not proven: cleo ask show → exit 4: decision D-forged not found",
    })
    expect(cli.calls).toEqual([["ask", "show", "D-forged", "--json"]])
    expect(log).toEqual(["cleo ask show"])
  })

  test("a decided no is not an authorization, and names the decision", async () => {
    const log: string[] = []
    const cli = cleo(log, () => ok(ownerRecord()))
    const decider = scripted(log, no)
    expect(await authorizeLaunch(request, { runCleo: cli.runCleo, decide: decider })).toEqual({
      kind: "unproven",
      directive,
      stage: "decider",
      why: "the internal decider answered no (decision D901): System One (jev/default) answered no with confidence 0.95 (threshold 0.8)",
      decider: "system-one",
      answer: "no",
      reason: "answered-no",
      detail: no.decided ? no.rationale : "",
      decisionId: "D901",
    })
    expect(log).toEqual(["cleo ask show", "decider"])
    expect(decider.requests).toHaveLength(1) // asked once; a no is final
  })

  test("an undecided decider (below the threshold, unconfigured, failed) is not an authorization, and has no decision to name", async () => {
    for (const [outcome, reason, detail] of [
      [low, "below-threshold", "System One answered yes with confidence 0.4, below the threshold 0.8"],
      [gone, "unconfigured", "no System One provider is configured (cleo decide config)"],
      [new Error("spawn cleo ENOENT"), "unavailable", "the internal decider failed: spawn cleo ENOENT"],
    ] as const) {
      const log: string[] = []
      const cli = cleo(log, () => ok(ownerRecord()))
      const authorization = await authorizeLaunch(request, { runCleo: cli.runCleo, decide: scripted(log, outcome) })
      expect(authorization).toEqual({ kind: "unproven", directive, stage: "decider", why: `the internal decider was undecided (${reason}: ${detail})`, decider: "system-one", answer: "undecided", reason, detail })
    }
  })

  test("the owner's answer is read under a deadline: a cleo that never answers proves nothing and the decider is not asked", async () => {
    const log: string[] = []
    const cli = cleo(log, () => new Promise(() => {}) as never)
    const decider = scripted(log, yes())
    const authorization = await authorizeLaunch(request, { runCleo: cli.runCleo, decide: decider }, 20)
    expect(authorization).toEqual({ kind: "unproven", directive, stage: "owner-answer", why: "the owner's answer is not proven: cleo ask show did not answer within 20 ms" })
    expect(decider.requests).toEqual([])
  })
})

describe("AC6: the ledger lines and what the owner and the caller are told", () => {
  const facts = { sessionID: "ses_author", lock: LOCK, fresh: false }
  const barred = ["ses_author", "ses_sub"]

  const authorizedWith = async () => {
    const log: string[] = []
    const cli = cleo(log, () => ok(ownerRecord()))
    const authorized = await authorizeLaunch({ ...request, exclude: barred }, { runCleo: cli.runCleo, decide: scripted(log, yes(0.9, "D906")) })
    if (authorized.kind !== "authorized") throw new Error("expected an authorized launch")
    return authorized as AuthorizedLaunch
  }
  const refusedWith = async (outcome: DeciderOutcome | Error = no) => {
    const log: string[] = []
    const cli = cleo(log, () => ok(ownerRecord()))
    const refused = await authorizeLaunch(request, { runCleo: cli.runCleo, decide: scripted(log, outcome) })
    if (refused.kind !== "unproven") throw new Error("expected an unproven directive")
    return refused as RefusedLaunch
  }

  test("launch-standing-directive names the decision it cites, the option, the channel, the decider's decision and who was barred", async () => {
    const authorized = await authorizedWith()
    expect(standingDirectiveEvent(authorized, { ...facts, reviewId: "review-1", exclude: barred }, 0.8)).toEqual({
      type: "launch-standing-directive",
      directive: "D0123",
      question: DIRECTIVE,
      option: "Yes",
      via: "ask-tool",
      decisionId: "D906",
      decider: "system-one",
      confidence: 0.9,
      threshold: 0.8,
      reviewId: "review-1",
      sessionID: "ses_author",
      lock: LOCK,
      fresh: false,
      excluded: barred,
    })
    // the caller named nobody to bar: no excluded key appears
    const line = standingDirectiveEvent(authorized, { ...facts, reviewId: "review-2", fresh: true }, 0.8)
    expect(line).not.toHaveProperty("excluded")
    expect(line).toMatchObject({ type: "launch-standing-directive", fresh: true, decisionId: "D906", reviewId: "review-2" })
  })

  test("launch-directive-unproven says why, and how far the directive got; it names no review, as it is written before one exists", async () => {
    const answered = await refusedWith()
    expect(directiveUnprovenEvent(answered, facts)).toEqual({
      type: "launch-directive-unproven",
      directive: "D0123",
      stage: "decider",
      why: "the internal decider answered no (decision D901): System One (jev/default) answered no with confidence 0.95 (threshold 0.8)",
      sessionID: "ses_author",
      lock: LOCK,
      fresh: false,
      decider: "system-one",
      answer: "no",
      reason: "answered-no",
      detail: answered.detail,
      decisionId: "D901",
    })
    // an answer that was never proven carries none of the decider's fields: the decider was not asked
    const log: string[] = []
    const cli = cleo(log, () => ok({ ...ownerRecord(), answer: undefined }))
    const neverAsked = await authorizeLaunch(request, { runCleo: cli.runCleo, decide: scripted(log, yes()) })
    if (neverAsked.kind !== "unproven") throw new Error("expected an unproven directive")
    const line = directiveUnprovenEvent(neverAsked, { ...facts, exclude: barred, excludeIncomplete: "the host's list does not name the asking session" })
    expect(line).toEqual({
      type: "launch-directive-unproven",
      directive: "D0123",
      stage: "owner-answer",
      why: "the owner's answer is not proven: cleo ask show D0123: it is unanswered",
      sessionID: "ses_author",
      lock: LOCK,
      fresh: false,
      excluded: barred,
      excludeIncomplete: "the host's list does not name the asking session",
    })
    expect(log).toEqual(["cleo ask show"])
    const undecided = directiveUnprovenEvent(await refusedWith(low), facts)
    expect(undecided).toMatchObject({ stage: "decider", answer: "undecided", reason: "below-threshold" })
    expect(undecided).not.toHaveProperty("decisionId")
    // a draft that moved while the directive was read
    expect(directiveUnprovenEvent({ kind: "unproven", directive, stage: "changed", why: "the draft changed" }, facts)).toEqual({
      type: "launch-directive-unproven",
      directive: "D0123",
      stage: "changed",
      why: "the draft changed",
      sessionID: "ses_author",
      lock: LOCK,
      fresh: false,
    })
  })

  test("the owner is told in one line, and the caller gets the launch's result first", async () => {
    const log: string[] = []
    const cli = cleo(log, () => ok(ownerRecord()))
    const authorized = await authorizeLaunch(request, { runCleo: cli.runCleo, decide: scripted(log, yes(0.9, "D907")) })
    if (authorized.kind !== "authorized") throw new Error("expected an authorized launch")
    expect(launchDirectiveNotice(SLUG, authorized)).toBe(
      `◎ Launch ${SLUG}: continuing the owner's standing directive. The owner answered "Yes" to "${DIRECTIVE}" (CLEO decision D0123, via ask-tool), and the internal decider found that this contract continues it (system-one, decision D907, confidence 0.9). The recommended option is taken on this exact contract; no launch card was raised.`,
    )
    const result = 'Goal "Release proof" started (run run-1). The host drives the loop from here.'
    expect(launchDirectiveMessage(authorized, result)).toBe(
      `${result} Authorized by the owner's standing directive (CLEO decision D0123): the internal decider found that this contract continues it (decision D907, confidence 0.9), so no launch card was raised.`,
    )
  })
})

test("the review question every launch card shows is one function, so a directive review carries the same one", () => {
  expect(launchQuestion(contract, SLUG, LOCK, false)).toBe(
    [
      "Review and launch: Release proof",
      `Goal: ${SLUG}. Contract SHA256: ${LOCK}.`,
      "Outcome: the release notes cite the shipped version and the tag exists",
      "Mode: this session.",
      "Criteria:",
      "- C1: RELEASE.md cites the shipped version",
      "- C2: the release notes read as a full page",
      "Non-goals: Redesigning the release process",
      "Revise or save instead if anything should change. Only choosing the offered launch option starts this exact contract.",
    ].join("\n"),
  )
  expect(launchQuestion(contract, SLUG, LOCK, true)).toContain("Mode: new root session; the original session and history are NOT cleared.")
})
