import { describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { GoalRpc } from "../../src/rpc"
import { PLUGIN, goalHost, newSession, run, script, text, waitLedger, waitStatus } from "./goal.helpers"
import { until } from "./harness"

// T297 AC6 — a launch on the owner's standing directive, at the process
// boundary. A real OpenCode server runs the plugin, and `cleo` is a fixture
// bin on PATH that answers `ask show` from reply files and the internal
// decider from files a scenario can set. A contract cites an answer the owner
// gave (autonomy.launch); the engine proves that answer itself, asks the
// decider one question, and only then starts a run with no launch card. Every
// other answer is today's launch review, with the reason in the ledger.

const DIRECTIVE = "May the builder launch a goal that proves each published release without a launch card?"
const QUESTION = "Does this contract continue the owner's directive without adding scope the owner did not ask for?"

// The fixture `cleo`. It logs every call as one line beside itself (a multi-line --state is flattened). `ask show <id>`
// answers from <dir>/ask-show--<id>.reply (an envelope), and knows no other decision (exit 4). `decide status` answers
// reachable, unless <dir>/decide-state names another state. `decide ask` answers the launch question from
// <dir>/launch-answer ("yes 0.9" by default) and refuses any other question. `memory decision-store` gives D-ids in order.
const CLEO = `#!/bin/sh
dir="$(dirname "$0")"
printf '%s\\n' "$(printf '%s' "$*" | tr '\\n' ' ')" >> "$dir/cleo-calls.jsonl"
case "$1" in
  --version) echo '{"success":true,"data":{"version":"0.0.0-fixture"}}' ;;
  doctor) echo '{"success":true,"data":{"projectId":"fixture"}}' ;;
  ask)
    if [ "$2" != show ]; then echo "fixture cleo: unexpected $*" >&2; exit 2; fi
    f="$dir/ask-show--$3.reply"
    if [ -f "$f" ]; then cat "$f"; exit 0; fi
    echo "{\\"success\\":false,\\"error\\":{\\"code\\":\\"E_NOT_FOUND\\",\\"message\\":\\"decision $3 not found\\"}}"
    exit 4 ;;
  memory) echo "{\\"success\\":true,\\"data\\":{\\"id\\":\\"D$(grep -c 'decision-store' "$dir/cleo-calls.jsonl")\\",\\"type\\":\\"technical\\"}}" ;;
  decide)
    if [ "$2" = status ]; then
      state="$(cat "$dir/decide-state" 2>/dev/null || echo "\${CLEO_FIXTURE_STATE:-reachable}")"
      echo "{\\"success\\":true,\\"data\\":{\\"state\\":\\"$state\\",\\"profile\\":\\"jev/default\\",\\"spend\\":{\\"month\\":\\"2026-12\\",\\"spentMicros\\":0,\\"reservedMicros\\":0,\\"capMicros\\":1000000,\\"capReached\\":false}}}"
      exit 0
    fi
    q=""; prev=""
    for a in "$@"; do [ "$prev" = --question ] && q="$a"; prev="$a"; done
    v="$(cat "$dir/launch-answer" 2>/dev/null || echo "\${CLEO_FIXTURE_LAUNCH:-yes 0.9}")"
    case "$q" in
      *"continue the owner's directive without adding scope"*) ;;
      *) v="" ;;
    esac
    set -- $v
    if [ -z "$1" ]; then echo "fixture cleo: unexpected question: $q" >&2; exit 2; fi
    echo "{\\"success\\":true,\\"data\\":{\\"profile\\":\\"jev/default\\",\\"model\\":\\"fixture\\",\\"answer\\":{\\"type\\":\\"noul\\",\\"value\\":$([ "$1" = yes ] && echo true || echo false),\\"confidence\\":$2},\\"source\\":\\"provider\\",\\"latencyMs\\":5,\\"costUsd\\":0.0007}}"
    ;;
  *) echo "fixture cleo: unexpected $*" >&2; exit 2 ;;
esac
`

/** Every scenario's goal has words of its own, so the kickoff triage never reads one as a duplicate of another. */
const SUBJECTS: Record<string, { intent: string; outcome: string }> = {
  alpha: { intent: "record the shipped version number", outcome: "version.txt cites release 0.13.1" },
  mike: { intent: "publish the changelog draft", outcome: "CHANGELOG.md exists with one entry" },
  bravo: { intent: "draft the install guide", outcome: "INSTALL.md lists three setup steps" },
  charlie: { intent: "translate the readme into French", outcome: "README.fr.md exists" },
  delta: { intent: "prune the stale CI caches", outcome: "cache-report.txt exists" },
  echo: { intent: "rename the legacy CLI flag", outcome: "flags.txt lists the new name" },
  foxtrot: { intent: "reorder the database migrations", outcome: "migrations.txt exists" },
  golf: { intent: "flatten the config tree", outcome: "flat-config.txt exists" },
  hotel: { intent: "archive the old screenshots", outcome: "shots-archive.txt exists" },
  juliet: { intent: "summarize the open bugs", outcome: "bugs.txt exists" },
  kilo: { intent: "sketch the onboarding flow", outcome: "onboarding.txt exists" },
  lima: { intent: "collect the error codes", outcome: "errors.txt exists" },
  india: { intent: "index the meeting notes", outcome: "meetings.txt exists" },
  november: { intent: "tally the release downloads", outcome: "downloads.txt exists" },
}

/** One goal; with `decision`, it cites that CLEO decision as the owner's standing launch directive (and sets `threshold` as its decide_threshold, when given). */
const goal = (slug: string, decision?: string, threshold?: number) => `schema: goal/v1
id: ${slug}
title: ${slug}
intent:
  verbatim: "${SUBJECTS[slug]!.intent}"
outcome: ${SUBJECTS[slug]!.outcome}
non_goals: [anything outside ${slug}.txt]
criteria:
  - id: C1
    statement: ${slug}.txt SHALL exist
    check: {kind: file, path: ${slug}.txt}
${decision ? `autonomy: {${threshold !== undefined ? `decide_threshold: ${threshold}, ` : ""}launch: {decision: "${decision}", question: "${DIRECTIVE}"}}\n` : ""}verification: {mode: host}
`

const REPLY = (data: unknown) => `${JSON.stringify({ success: true, data })}\n`
/** The owner's own answer to the directive, as `cleo ask show` would record it. */
const OWNER_ANSWER = (id: string, extra: Record<string, unknown> = {}) => REPLY({ id, question: DIRECTIVE, answer: { option: "Yes" }, answeredBy: "owner", via: "ask-tool", ...extra })

/** The answers the fixture serves before any scenario runs. D-forged has none: cleo knows no such decision. */
const ANSWERS: Record<string, string> = {
  ".bin/ask-show--D-owner.reply": OWNER_ANSWER("D-owner"),
  ".bin/ask-show--D-unanswered.reply": REPLY({ id: "D-unanswered", question: DIRECTIVE }),
  ".bin/ask-show--D-other-question.reply": OWNER_ANSWER("D-other-question", { question: "May the builder rename the main branch?" }),
  ".bin/ask-show--D-agent.reply": OWNER_ANSWER("D-agent", { answeredBy: "agent" }),
}

/** The model: on `PREPARE <slug>` it calls goal_prepare_launch, on `START <slug>` goal_start, and otherwise waits. It never answers a launch card. */
const worker = () =>
  script((_req, turn) => {
    const asked = /^(PREPARE|START) ([a-z]+)( fresh)?$/.exec(turn.trigger)
    if (asked && turn.results === 0) return { toolCalls: [{ name: asked[1] === "PREPARE" ? "goal_prepare_launch" : "goal_start", args: { slug: asked[2], ...(asked[3] ? { fresh: true } : {}) } }] }
    return { text: "Nothing else to do." }
  })

type Host = Awaited<ReturnType<typeof goalHost>>
const plugin = (options: Record<string, unknown>) => ({ package: PLUGIN, options }) as unknown as string

/** A host with the fixture cleo first on PATH and the goals of `slugs` on disk, each citing `decisions[slug]` (default: the proven `D-owner`; undefined: no directive). */
function directiveHost(slugs: string[], options: { plugin?: string; decisions?: Record<string, string | undefined>; thresholds?: Record<string, number> } = {}) {
  const files = Object.fromEntries(slugs.map((slug) => [`.opencode/goals/${slug}/goal.yaml`, goal(slug, options.decisions && slug in options.decisions ? options.decisions[slug] : "D-owner", options.thresholds?.[slug])]))
  return goalHost(worker(), { ".bin/cleo": CLEO, ...ANSWERS, ...files }, { plugin: options.plugin ?? PLUGIN, env: { PATH: `.bin:${process.env.PATH}` }, executable: [".bin/cleo"] })
}

/** Every cleo call the fixture logged, as its argv. */
async function cleoCalls(host: Host): Promise<string[]> {
  return (await host.readProject(".bin/cleo-calls.jsonl").catch(() => "")).trim().split("\n").filter(Boolean)
}
/** A cleo call as a test compares it: `ask show` by its decision; every other verb by its first two words (a decide ask carries a long state). */
const brief = (call: string) => (call.startsWith("ask show") ? call : call.split(" ").slice(0, 2).join(" "))

/** What the tools answered the turn `trigger` started, as the fixture's latest request for it shows. */
function turnResult(host: Host, trigger: string) {
  return until(async () => {
    const req = [...host.fixture.requests].reverse().find((r) => r.messages?.some((m) => m.role === "user" && text(m) === trigger))
    if (!req) return undefined
    const at = req.messages.findLastIndex((m) => m.role === "user" && text(m) === trigger)
    const results = req.messages.slice(at + 1).filter((m) => m.role === "tool").map((m) => text(m))
    return results.length ? results.join("\n") : undefined
  }, 30000)
}

/** One scenario: a new session asks to launch `slug` with goal_prepare_launch. Returns what the tool answered and how many cleo calls preceded it. */
async function prepare(host: Host, slug: string, fresh = false) {
  const sessionID = await newSession(host)
  const before = (await cleoCalls(host)).length
  const trigger = `PREPARE ${slug}${fresh ? " fresh" : ""}`
  await host.client.session.prompt({ sessionID, text: trigger } as never)
  const result = await turnResult(host, trigger)
  return { sessionID, before, result }
}

/** The session's launch card: the form offering the recommended option. */
function cardFor(host: Host, sessionID: string) {
  return until(async () => {
    const forms: any[] = await (host.client.session.form as any).list({ sessionID })
    return forms.find((f) => f.fields.some((field: any) => field.options?.some((o: any) => o.label === "Start goal now (Recommended)")))
  }, 15000)
}
const hasCard = async (host: Host, sessionID: string) => ((await (host.client.session.form as any).list({ sessionID })) as any[]).some((f) => JSON.stringify(f).includes("Start goal now (Recommended)"))

/** The transcript rows the session carries: what the agent's next turn renders. */
const transcriptRows = async (host: Host, sessionID: string) => (((await (host.client as any).session.context({ sessionID }).catch(() => [])) ?? []) as any[]).map((m) => String(m.text ?? "")).join("\n")
/** Waits for a transcript row that contains `needle` (a row is written after the ledger line a test may already have waited for). */
const transcriptHas = (host: Host, sessionID: string, needle: string) => until(async () => ((await transcriptRows(host, sessionID)).includes(needle) ? true : undefined), 15000)

/** The goal RPC's launch views and notices, subscribed before anything is asked. */
async function wire(host: Host) {
  const rpc = (host.client as any).rpc(GoalRpc)
  const launches: any[] = []
  const notices: any[] = []
  const offs = [
    rpc.events.on("updated", (event: any) => { if (event.data?.launch) launches.push(event.data.launch) }),
    rpc.events.on("notice", (event: any) => notices.push(event.data)),
  ]
  await Bun.sleep(500) // events.on connects asynchronously; an event emitted before it is live is never redelivered
  return { launches, notices, off: () => offs.forEach((off) => { off?.() }) }
}

/** The ledger lines that exist only when a launch card was raised. */
const CARD_EVENTS = ["launch-proposed", "launch-form-bound", "launch-review-restored"]

/** What a launch on a proven, decided directive leaves behind: the run, no card, one standing-directive line before the reservation, the decider asked once, and the owner told once. */
async function expectLaunchedOnDirective(host: Host, w: Awaited<ReturnType<typeof wire>>, slug: string, sessionID: string, cited: string, fresh: boolean) {
  const started = await waitStatus(host, ["running"], 30000, slug)
  const events = await waitLedger(host, slug, (all) => all.some((e) => e.type === "launch-succeeded"))
  expect(events.filter((e) => CARD_EVENTS.includes(e.type))).toEqual([]) // no launch card, no launch form event
  const [line] = events.filter((e) => e.type === "launch-standing-directive")
  expect(events.filter((e) => e.type === "launch-standing-directive")).toHaveLength(1)
  // shapes first, on primitives: an asymmetric matcher inside toMatchObject overwrites the property it matched
  expect(line.decisionId).toMatch(/^D\d+$/)
  expect(line.reviewId).toEqual(expect.any(String))
  expect(line.excluded).toContain(sessionID) // who was barred from deciding is on the record
  expect(line).toMatchObject({ directive: cited, question: DIRECTIVE, option: "Yes", via: "ask-tool", decider: "system-one", confidence: 0.9, threshold: 0.75, sessionID, lock: started.lock, fresh })
  expect(events.indexOf(line)).toBeLessThan(events.findIndex((e) => e.type === "launch-reserved")) // recorded before anything started
  expect(events.filter((e) => e.type === "internal-decision")).toMatchObject([{ decider: "system-one", decided: true, answer: true, confidence: 0.9, question: QUESTION }])
  // the receipt: one review, settled, carrying the directive's binding and no form
  const review: any = Object.values(JSON.parse(await host.readProject(".opencode/goals/.owner-launches.json")).requests).find((p: any) => p.slug === slug)
  expect(review).toMatchObject({ id: line.reviewId, status: "succeeded", sessionID, lock: started.lock, fresh, standingDirective: { decision: cited, decider: "system-one", decisionId: line.decisionId, confidence: 0.9 } })
  expect(review.formID).toBeUndefined()
  // the owner is told, not asked: no pending launch view was ever published, no launch notice asks for attention, and the transcript says it once
  expect(w.launches.filter((l) => l.slug === slug).map((l) => l.status)).not.toContain("pending")
  expect(w.notices.filter((n) => String(n.text).startsWith(`Launch ${slug}`)).every((n) => n.attention !== "question")).toBe(true)
  expect(await transcriptHas(host, sessionID, `◎ Launch ${slug}: continuing the owner's standing directive.`)).toBe(true)
  expect((await transcriptRows(host, sessionID)).match(/continuing the owner's standing directive/g)).toHaveLength(1)
  expect(await hasCard(host, sessionID)).toBe(false)
  return { started, events, line }
}

/** What a directive that authorizes nothing leaves behind: today's card, nothing started, one unproven line before the card's, and exactly the cleo calls it cost (`calls`, in order, since `before`). */
async function expectWaitedForOwner(host: Host, slug: string, sessionID: string, line: Record<string, unknown>, before: number, calls: readonly string[]) {
  const card = await cardFor(host, sessionID)
  expect(JSON.stringify(card)).toContain("Start goal now (Recommended)")
  expect(await run(host, slug).catch(() => undefined)).toBeUndefined()
  const events = await waitLedger(host, slug, (all) => all.some((e) => e.type === "launch-directive-unproven") && all.some((e) => e.type === "launch-proposed"))
  const [unproven] = events.filter((e) => e.type === "launch-directive-unproven")
  expect(unproven).toMatchObject({ ...line, sessionID })
  expect(events.filter((e) => e.type === "launch-directive-unproven")).toHaveLength(1)
  expect(events.some((e) => e.type === "launch-standing-directive")).toBe(false)
  // the reason is on record before the card is proposed
  expect(events.indexOf(unproven)).toBeLessThan(events.findIndex((e) => e.type === "launch-proposed"))
  expect((await cleoCalls(host)).slice(before).map(brief)).toEqual([...calls])
  return { card, events, unproven }
}

const ASKED = ["ask show D-owner --json", "decide status", "decide ask"]

describe("a launch on the owner's standing directive (T297 AC6)", () => {
  test("AC6: a proven directive and a decided yes start the run on the recommended option, in this session and in a fresh one: no launch card, no form event, and the ledger and transcript say what authorized it", async () => {
    const host = await directiveHost(["alpha", "mike"])
    try {
      const w = await wire(host)
      const { sessionID, before, result } = await prepare(host, "alpha")
      const { started, events, line } = await expectLaunchedOnDirective(host, w, "alpha", sessionID, "D-owner", false)
      expect(started.sessionID).toBe(sessionID)
      // the tool answers with the launch's result first, then what authorized it
      expect(result).toContain(`Goal "alpha" started (run ${started.runId}).`)
      expect(result).toContain("Authorized by the owner's standing directive (CLEO decision D-owner): the internal decider found that this contract continues it")
      expect(result).toContain("so no launch card was raised.")
      // the owner's answer was asked for before the decider, and the decider judged the engine's own state; the run's own health reads follow
      const calls = (await cleoCalls(host)).slice(before)
      expect(calls.slice(0, 4).map(brief)).toEqual([...ASKED, "memory decision-store"])
      const ask = calls.findIndex((c) => c.startsWith("decide ask"))
      expect(calls.indexOf("ask show D-owner --json")).toBeLessThan(ask)
      expect(calls[ask]).toContain(`--question ${QUESTION}`)
      expect(calls[ask]).toContain(`Launch asked for: goal "alpha" (alpha), contract SHA256 ${started.lock}. No run exists yet.`)
      expect(calls[ask]).toContain(`The owner's standing directive, as the contract cites it: CLEO decision D-owner, answered by the owner with "Yes".`)
      expect(calls[ask]).toContain(`  Question the owner answered: ${DIRECTIVE}`)
      expect(calls[ask]).toContain("Title: alpha")
      expect(calls[ask]).toContain("Outcome: version.txt cites release 0.13.1")
      expect(calls[ask]).not.toContain("Worker's claim")
      expect(line.decisionId).toMatch(/^D\d+$/)
      expect(events.find((e) => e.type === "launch-succeeded")).toMatchObject({ decisionId: line.reviewId, lock: started.lock, fresh: false })

      // the same in the fresh-session mode: the recommended option, in a NEW root session
      const author = await newSession(host)
      const freshBefore = (await cleoCalls(host)).length
      await host.client.session.prompt({ sessionID: author, text: "PREPARE mike fresh" } as never)
      await turnResult(host, "PREPARE mike fresh")
      const fresh = await expectLaunchedOnDirective(host, w, "mike", author, "D-owner", true)
      expect(fresh.started.sessionID).not.toBe(author)
      expect(fresh.events.some((e) => e.type === "clean-start" && e.to === fresh.started.sessionID && e.decisionId === fresh.line.reviewId)).toBe(true)
      expect((await cleoCalls(host)).slice(freshBefore).slice(0, 4).map(brief)).toEqual([...ASKED, "memory decision-store"])
      w.off()
    } finally {
      await host.stop()
    }
  }, 240000)

  test("AC6: an unproven directive waits for the owner exactly as today: the card, nothing started, the reason on record, and the decider never asked", async () => {
    const host = await directiveHost(["bravo", "charlie", "delta", "echo"], { decisions: { bravo: "D-unanswered", charlie: "D-other-question", delta: "D-agent", echo: "D-forged" } })
    try {
      for (const [slug, decision, why] of [
        ["bravo", "D-unanswered", "the owner's answer is not proven: cleo ask show D-unanswered: it is unanswered"],
        ["charlie", "D-other-question", "the owner's answer is not proven: cleo ask show D-other-question: its question is not the directive question the contract cites"],
        ["delta", "D-agent", 'the owner\'s answer is not proven: cleo ask show D-agent: it was answered by "agent", not the owner'],
        ["echo", "D-forged", "the owner's answer is not proven: cleo ask show → exit 4: decision D-forged not found"],
      ] as const) {
        const { sessionID, before, result } = await prepare(host, slug)
        // today's receipt, unchanged: a pending review in the native composer
        expect(result).toContain('"status": "pending"')
        expect(result).toContain("Launch review offered natively.")
        await expectWaitedForOwner(host, slug, sessionID, { directive: decision, stage: "owner-answer", why }, before, [`ask show ${decision} --json`])
      }
    } finally {
      await host.stop()
    }
  }, 240000)

  test("AC6: a decided no, and an undecided decider (below the threshold, unconfigured), wait for the owner: the card, and the decider's own reason on record", async () => {
    const host = await directiveHost(["foxtrot", "golf", "hotel"])
    const fixture = (name: string, content: string) => writeFileSync(join(host.project, ".bin", name), content)
    try {
      // the decider answers no, at its most confident: a decided answer, recorded in CLEO and named on the line
      fixture("launch-answer", "no 0.95")
      const no = await prepare(host, "foxtrot")
      const refused = await expectWaitedForOwner(host, "foxtrot", no.sessionID, { directive: "D-owner", stage: "decider", decider: "system-one", answer: "no", reason: "answered-no" }, no.before, [...ASKED, "memory decision-store"])
      expect(refused.unproven.decisionId).toMatch(/^D\d+$/)
      expect(refused.unproven.why).toBe(`the internal decider answered no (decision ${refused.unproven.decisionId}): System One (jev/default, fixture) answered no with confidence 0.95 (threshold 0.75)`)
      expect(refused.events.find((e) => e.type === "internal-decision")).toMatchObject({ decider: "system-one", decided: true, answer: false, confidence: 0.95, decisionId: refused.unproven.decisionId, question: QUESTION })

      // yes, but under the threshold: not honoured, so nothing is recorded in CLEO and there is no decision to name
      fixture("launch-answer", "yes 0.4")
      const low = await prepare(host, "golf")
      const undecided = await expectWaitedForOwner(host, "golf", low.sessionID, { directive: "D-owner", stage: "decider", decider: "system-one", answer: "undecided", reason: "below-threshold", why: "the internal decider was undecided (below-threshold: System One answered yes with confidence 0.4, below the threshold 0.75)" }, low.before, ASKED)
      expect(undecided.unproven).not.toHaveProperty("decisionId")

      // no System One provider at all: the decider is not even asked its question
      fixture("decide-state", "unconfigured")
      const gone = await prepare(host, "hotel")
      await expectWaitedForOwner(host, "hotel", gone.sessionID, { directive: "D-owner", stage: "decider", decider: "system-one", answer: "undecided", reason: "unconfigured", why: "the internal decider was undecided (unconfigured: no System One provider is configured (cleo decide config))" }, gone.before, ASKED.slice(0, 2))
    } finally {
      await host.stop()
    }
  }, 240000)

  test("T336 AC1: a contract that cites a directive and lowers decide_threshold to 0.5 is decided at the default 0.75: a yes at 0.6 gets the owner card, not a launch, and the clamp is on record once", async () => {
    const host = await directiveHost(["november"], { thresholds: { november: 0.5 } })
    try {
      writeFileSync(join(host.project, ".bin", "launch-answer"), "yes 0.6")
      const { sessionID, before, result } = await prepare(host, "november")
      expect(result).toContain('"status": "pending"')
      const { events, unproven } = await expectWaitedForOwner(host, "november", sessionID, { directive: "D-owner", stage: "decider", decider: "system-one", answer: "undecided", reason: "below-threshold", why: "the internal decider was undecided (below-threshold: System One answered yes with confidence 0.6, below the threshold 0.75)" }, before, ASKED)
      const clamped = events.filter((e) => e.type === "launch-threshold-clamped")
      expect(clamped).toHaveLength(1)
      expect(clamped[0]).toMatchObject({ directive: "D-owner", set: 0.5, threshold: 0.75, sessionID, fresh: false })
      expect(events.indexOf(clamped[0]!)).toBeLessThan(events.indexOf(unproven))
    } finally {
      await host.stop()
    }
  }, 120000)

  test("AC6: a contract without autonomy.launch is unchanged: the card, and cleo is not asked anything", async () => {
    const host = await directiveHost(["juliet"], { decisions: { juliet: undefined } })
    try {
      const { sessionID, before, result } = await prepare(host, "juliet")
      expect(result).toContain('"status": "pending"')
      const card = await cardFor(host, sessionID)
      expect(JSON.stringify(card)).toContain("juliet.txt SHALL exist")
      const events = await waitLedger(host, "juliet", (all) => all.some((e) => e.type === "launch-proposed"))
      expect(events.some((e) => e.type.startsWith("launch-directive") || e.type === "launch-standing-directive" || e.type === "internal-decision")).toBe(false)
      expect(await run(host, "juliet").catch(() => undefined)).toBeUndefined()
      expect((await cleoCalls(host)).slice(before)).toEqual([])
    } finally {
      await host.stop()
    }
  }, 120000)

  test("AC6: goal_start launches on a proven directive with no card, and on an unproven one refuses exactly as today", async () => {
    const host = await directiveHost(["kilo", "lima"], { decisions: { lima: "D-unanswered" } })
    try {
      const w = await wire(host)
      const sessionID = await newSession(host)
      await host.client.session.prompt({ sessionID, text: "START kilo" } as never)
      const result = await turnResult(host, "START kilo")
      const { started } = await expectLaunchedOnDirective(host, w, "kilo", sessionID, "D-owner", false)
      expect(result).toContain(`Goal "kilo" started (run ${started.runId}).`)
      expect(result).toContain("Authorized by the owner's standing directive (CLEO decision D-owner)")
      w.off()

      // the answer is not proven: today's refusal, word for word, with the reason on record, and no card (goal_start raises none today either)
      const other = await newSession(host)
      await host.client.session.prompt({ sessionID: other, text: "START lima" } as never)
      const refused = await turnResult(host, "START lima")
      expect(refused).toContain("Launching a goal needs the owner's approval: no launch approval was seen in this session.")
      expect(await run(host, "lima").catch(() => undefined)).toBeUndefined()
      const events = await waitLedger(host, "lima", (all) => all.some((e) => e.type === "launch-directive-unproven"))
      expect(events.find((e) => e.type === "launch-directive-unproven")).toMatchObject({ directive: "D-unanswered", stage: "owner-answer", why: "the owner's answer is not proven: cleo ask show D-unanswered: it is unanswered", sessionID: other })
      expect(events.some((e) => [...CARD_EVENTS, "launch-standing-directive", "internal-decision"].includes(e.type))).toBe(false)
      expect(await hasCard(host, other)).toBe(false)
    } finally {
      await host.stop()
    }
  }, 240000)

  test("AC6: an incomplete host session list fails closed: the card, although the answer is proven and the decider would say yes; nothing is read or asked", async () => {
    // The one incomplete list a real host reports from the outside is one that does not settle: the listing is cut at its deadline before a page returns.
    const host = await directiveHost(["india"], { plugin: plugin({ hostListDeadlineMs: 0 }) })
    try {
      const { sessionID, before, result } = await prepare(host, "india")
      expect(result).toContain('"status": "pending"')
      const { unproven } = await expectWaitedForOwner(host, "india", sessionID, { directive: "D-owner", stage: "lineage", excludeIncomplete: "the host's session list did not settle within 0 ms" }, before, [])
      expect(unproven.why).toBe("the host's session list is incomplete (the host's session list did not settle within 0 ms), so a session the launching session spawned may be missing and nobody can be shown to be outside its lineage; the decider was not asked")
    } finally {
      await host.stop()
    }
  }, 120000)
})
