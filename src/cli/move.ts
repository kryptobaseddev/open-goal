// T430: `cleo-goal split` and `cleo-goal combine`: criteria move between goals. Every criterion has one home afterwards, its proof goes with it and
// says where it was earned, the old goals stay readable and name the new ones, and nothing is counted twice, the budget included. The session at
// work decides it alone while every criterion moves unchanged; what touches the owner's own (needsOwner) takes the owner's answer to one exact
// question, as in src/cli/amend.ts. Everything is worked out and checked first and written into one journal file; that write
// is the decision. Killed before it, nothing happened; after it, the next command finishes the rest (finishMove), and each step may run twice.
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parse, stringify } from "yaml"
import { describeCheck, formatIssues, parseContract } from "../contract/provider"
import { heldBy, settleSteps, stepDone } from "../contract/step-order"
import { AUTONOMY_LEVELS, type Budget, type Contract, type StepRef } from "../contract/types"
import { amendedState, canonical } from "../engine/amendment"
import { stagedAmendmentRefusal, type AmendmentRequest } from "../engine/amendments"
import type { CleoRun } from "../engine/cleo-bridge"
import { verifyOwnerAnswer } from "../engine/human-decision"
import { holdFile, witnessStart } from "../engine/lineage-store"
import { heldSteps, openBefore, openPrerequisite, stepHomes } from "../engine/prerequisites"
import { SLUG_SHAPE } from "../engine/start"
import { initialRun, isActive, isTerminal, opencodeDriven, pausedByEngine, setStatus, sinceActive, UNHELD, type RunState } from "../engine/state"
import { ownerStallRule } from "../engine/owner-stall"
import type { Store } from "../engine/store"
import { HOLDER_QUIET_MS, holderOf } from "../engine/takeover"
import { writeAtomic } from "../util/atomic"
import { why } from "../util/why"
import type { AmendRequest } from "./amend"
import { readTier } from "./goal-state"

export type MoveCode = "E_MOVE_PLAN" | "E_MOVE_NO_GOAL" | "E_MOVE_STATE" | "E_MOVE_OPENCODE" | "E_MOVE_HOLDER_LIVE" | "E_MOVE_REVIEW" | "E_MOVE_CONTRACT" | "E_MOVE_ORDER" | "E_MOVE_EXISTS" | "E_MOVE_OWNER" | "E_MOVE_UNPROVEN" | "E_MOVE_STALE" | "E_MOVE_BUSY"
/** Where a criterion of a new goal comes from; kept in the contract's `meta.origin`, so it is locked with it. */
export type Origin = { goal: string; run: string; lock: string; criterion: string; as: string }
export type MovedGoal = { slug: string; runId: string; lock: string; criteria: string[]; status: string }
export type MoveResult =
  | { ok: false; code: MoveCode; reason: string; request?: AmendRequest; summary?: string[]; /** The plan with every budget written out; give this one with --decision. */ plan?: object }
  | { ok: true; id: string; kind: "split" | "combine"; goals: MovedGoal[]; sources: Array<{ slug: string; runId: string; lock: string; status: string; left: string[] }>; /** Sign-offs of the owner that must be given again. */ approveAgain: string[]; next: string[]; /** T445: what went along or was left out without its own field. */ notes: string[]; already?: boolean }

type NewGoal = { slug: string; text: string; state: RunState; ledger: object }
type Source = { slug: string; runId: string; lock: string; became: NonNullable<RunState["became"]>; /** What it goes on with; absent: it ends. */ next?: { lock: string; text: string }; reason: string }
type Journal = { version: 1; id: string; kind: "split" | "combine"; at: number; rationale: string; decision?: string; plan: string; by: "owner" | "agent"; session?: string; sources: Source[]; goals: NewGoal[]; approveAgain: string[]; notes?: string[] }

export const ACCEPT_MOVE = "Accept"
const KEEP = "Leave the goals as they are"
const JOURNAL = ".goal-move.json"
const journalPath = (store: Store) => join(store.goalsDir, JOURNAL)
const lockPath = (store: Store) => join(store.goalsDir, ".goal-move.lock")
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

type Raw = Record<string, any>
type Loaded = { slug: string; run: RunState; contract: Contract; raw: Raw }
class Refusal extends Error {
  constructor(readonly code: MoveCode, reason: string) {
    super(reason)
  }
}

export type MoveInput = {
  store: Store
  root: string
  rationale: string
  decision?: string
  /** The session that asks: it may move its own goal while it works on it. */
  session?: string
  cleo: CleoRun
  reviews: () => readonly Pick<AmendmentRequest, "slug" | "status">[]
  now?: number
  /** For tests: called before each write after the journal. */
  step?: (name: string) => void
}

/** A goal whose criteria may move now, with the contract it runs on. */
function load(input: MoveInput, slug: string, now: number): Loaded {
  const { store } = input
  if (!SLUG_SHAPE.test(slug)) throw new Refusal("E_MOVE_PLAN", `"${slug}" is not a goal id`)
  const run = readTier(store, slug, false)
  if (!run) throw new Refusal("E_MOVE_NO_GOAL", `no run of goal "${slug}" here; before a start, edit its goal.yaml itself`)
  if (isTerminal(run.status)) throw new Refusal("E_MOVE_STATE", `goal "${slug}" is ${run.status}${run.became?.length ? ` and went on as ${run.became.map((b) => b.goal).join(", ")}` : ""}; its criteria cannot move`)
  if (run.status === "verifying") throw new Refusal("E_MOVE_STATE", `goal "${slug}" is being verified; try again when the verdict is written`)
  if (opencodeDriven(run, run.harness ? [] : store.recent(slug, 500))) throw new Refusal("E_MOVE_OPENCODE", `goal "${slug}" is driven by OpenCode, which holds it in memory; take it over first (cleo-goal takeover ${slug})`)
  const holder = holderOf(run)
  if (isActive(run.status) && holder.sessionID !== input.session && now - holder.lastSeenAt < HOLDER_QUIET_MS)
    throw new Refusal("E_MOVE_HOLDER_LIVE", `${holder.harness} session ${holder.sessionID} works on goal "${slug}" (last write ${Math.floor((now - holder.lastSeenAt) / 60_000)} min ago). Let that session do this, or take the goal over first`)
  const staged = stagedAmendmentRefusal(input.reviews(), slug)
  if (staged) throw new Refusal("E_MOVE_REVIEW", `${slug}: ${staged}`)
  let text: string
  try {
    text = store.lockedText(slug, run.runId, run.lock)
  } catch (error) {
    throw new Refusal("E_MOVE_CONTRACT", `the contract goal "${slug}" was locked with cannot be read here (${why(error)})`)
  }
  const disk = existsSync(store.contractPath(slug)) ? readFileSync(store.contractPath(slug), "utf8") : undefined
  if (disk !== text) throw new Refusal("E_MOVE_CONTRACT", `goal.yaml of "${slug}" is not the contract it runs on; settle that first with cleo-goal amend ${slug}`)
  const { contract } = parseContract(text, { slug, tolerateUnknownBudgetKeys: true })
  if (!contract) throw new Refusal("E_MOVE_CONTRACT", `the contract of "${slug}" cannot be read`)
  return { slug, run, contract, raw: parse(text) as Raw }
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex")
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined || value === null || value === "" ? [] : [value])
const union = (...lists: unknown[]) => [...new Map(lists.flatMap(list).map((entry) => [canonical(entry), entry])).values()]
const put = (raw: Raw, key: string, value: unknown) => {
  if (value === undefined || (Array.isArray(value) && !value.length)) delete raw[key]
  else raw[key] = value
}

/** Where a split puts criteria: a goal, its run, and the criteria it takes. */
type Place = { goal: string; run: string; ids: ReadonlySet<string> }

/** A contract that keeps only `ids` of `from`: its criteria, the steps that prove them and the tasks they serve. A step that must come first and
 *  went to one of the `others`, whole or in part, stays a prerequisite there (T446); one that proves nothing stands in every part. */
function part(from: Loaded, ids: ReadonlySet<string>, others: readonly Place[] = []): Raw {
  const raw = structuredClone(from.raw)
  raw.criteria = list(raw.criteria).filter((c) => ids.has(String((c as Raw).id)))
  const steps = list(raw.plan).flatMap((step): Raw[] => {
    const s = step as Raw, proves = list(s.proves).filter((id) => ids.has(String(id)))
    return proves.length || !list(s.proves).length ? [{ ...s, ...(s.proves === undefined ? {} : { proves }) }] : []
  })
  const kept = new Set(steps.map((s) => String(s.id)))
  put(raw, "plan", steps.map(({ waits_for, ...s }) => {
    const before = from.contract.plan.find((step) => step.id === String(s.id))?.depends_on ?? []
    const away = before.flatMap((id): StepRef[] => {
      const proves = from.contract.plan.find((step) => step.id === id)?.proves ?? []
      return others.filter((other) => proves.some((c) => other.ids.has(c))).map((other) => ({ goal: other.goal, run: other.run, step: id }))
    })
    const waits = union(waits_for, away)
    return { ...s, ...(s.depends_on === undefined ? {} : { depends_on: before.filter((id) => kept.has(id)) }), ...(waits.length ? { waits_for: waits } : {}) }
  }))
  if (raw.cleo?.tasks) {
    const served = (has: (id: string) => boolean) => new Set([...from.contract.criteria.filter((c) => has(c.id)), ...from.contract.invariants].flatMap((c) => (c.proves ?? []).map((ref) => ref.split("#")[0])))
    const [mine, all] = [served((id) => ids.has(id)), served(() => true)]
    // A task no criterion names stays where it was: with the source.
    const tasks = list(raw.cleo.tasks).filter((task) => mine.has(typeof task === "string" ? task : (task as Raw).id) || (!all.has(typeof task === "string" ? task : (task as Raw).id) && raw.id === from.slug))
    raw.cleo = { ...raw.cleo, tasks }
  }
  return raw
}

const originOf = (from: Loaded, ids: readonly string[], as: (id: string) => string = (id) => id): Origin[] => ids.map((criterion) => ({ goal: from.slug, run: from.run.runId, lock: from.run.lock, criterion, as: as(criterion) }))

/** The state a criterion takes along. A sign-off names the run it was given for, so the owner gives it again. */
function carried(from: Loaded, id: string, again: string[], as: string): RunState["criteria"][string] {
  const state = from.run.criteria[id] ?? { status: "unknown", rejections: 0 }
  const origin = { goal: from.slug, run: from.run.runId, criterion: id }
  if (state.by === "human" || state.by === "decider") {
    again.push(as)
    return { status: "unknown", rejections: state.rejections, from: state.from ?? origin }
  }
  return { ...structuredClone(state), from: state.from ?? origin }
}

/** T445: the blocker a source reported goes along to a new goal, counted again from its first turn; with several, the first, and every one is named. */
function carriedBlocker(sources: readonly Loaded[], state: RunState, goal: string, notes: string[]): void {
  const reported = sources.filter((s) => s.run.blocker)
  if (!reported.length) return
  const { key, count, reason, needs } = reported[0]!.run.blocker!
  state.blocker = { key, count, reason, ...(needs ? { needs } : {}), lastTurn: 0 }
  notes.push(`${goal} carries the blocker "${key}" that ${reported[0]!.slug} reported (${clip(reason, 160)}); clear it there with cleo-goal unblock ${goal} if it does not apply${reported.length > 1 ? `. Also reported, not carried: ${reported.slice(1).map((s) => `"${s.run.blocker!.key}" of ${s.slug}`).join(", ")}` : ""}`)
}

const runIdOf = (id: string, slug: string) => createHash("sha256").update(`${id}:${slug}`).digest("hex").slice(0, 12)

function newGoal(raw: Raw, sources: Loaded[], id: string, now: number, criteria: (contract: Contract) => RunState["criteria"], shape: (state: RunState) => void, open: (ref: StepRef) => string | undefined): NewGoal {
  const slug = String(raw.id)
  const text = stringify(raw, { lineWidth: 0 })
  const parsed = parseContract(text, { slug })
  if (!parsed.contract) throw new Refusal("E_MOVE_CONTRACT", `the contract of the new goal "${slug}" would not be valid:\n${formatIssues(parsed.issues)}`)
  const oldest = sources.reduce((a, b) => (a.run.createdAt <= b.run.createdAt ? a : b))
  const runId = runIdOf(id, slug)
  const state = initialRun(parsed.contract, { sessionID: `${UNHELD}${id}`, runId, lock: parsed.lock, ...(oldest.run.base.commit ? { commit: oldest.run.base.commit } : {}), ...(oldest.run.harness ? { harness: oldest.run.harness } : {}), now })
  // T448: the new goal measures the work since its oldest source began, as its base commit does, so a file made before the move is no
  // file that was there before the start.
  state.base.startedAt = Math.min(...sources.map((s) => s.run.base.startedAt ?? s.run.createdAt))
  // What a person stopped stays stopped: the new goal takes the pause or the open review along, and no take-over lifts it.
  const stop = sources.map((s) => s.run).find(stoppedByPerson)
  if (stop) setStatus(state, stop.status, stop.reason, now)
  else setStatus(state, "paused", `waits for its first session (from ${sources.map((s) => s.slug).join(", ")})`, now)
  // A worker goal stays its lead's: the lead counts it, and may not finish before it.
  const { parentSessionID, parentRun } = sources[0]!.run
  const lead = { ...(parentSessionID ? { parentSessionID } : {}), ...(parentRun ? { parentRun } : {}) }
  Object.assign(state, lead)
  state.criteria = criteria(parsed.contract)
  const blessed = sources.flatMap((s) => s.run.blessed ?? [])
  if (blessed.length) state.blessed = blessed
  // T446: not simply the first step, but the first one that may start.
  for (const step of Object.keys(state.steps)) state.steps[step] = "pending"
  shape(state)
  settleSteps(parsed.contract, state, heldBy(parsed.contract, state, open))
  return { slug, text, state, ledger: { type: "start", runId, sessionID: state.sessionID, lock: parsed.lock, ...(oldest.run.base.commit ? { commit: oldest.run.base.commit } : {}), ...(state.harness ? { harness: state.harness } : {}), ...lead, source: "ocg-move", move: id, from: sources.map((s) => ({ goal: s.slug, run: s.run.runId })) } }
}

/** T444: a combine keeps the owner's stall rule when a source has one (ownerStallRule), and "continue" when every source continues. Otherwise it
 *  writes none: the parsed default "pause" is no rule of the owner's, and written out it would read as one. */
const onStallOf = (sources: readonly Loaded[]): { on_stall?: "pause" | "continue" } =>
  sources.some((s) => ownerStallRule(s.raw.autonomy)) ? { on_stall: "pause" } : sources.every((s) => s.contract.autonomy.on_stall === "continue") ? { on_stall: "continue" } : {}
/** Stopped, and not by the engine nor by a limit: only a person lifts it. */
const stoppedByPerson = (run: RunState): boolean => ["paused", "needs_review", "blocked"].includes(run.status) && !pausedByEngine(run)
const leadOf = (run: RunState) => run.parentRun?.id ?? run.parentSessionID

const said = (contract: Contract, ids: readonly string[]) => ids.map((id) => {
  const c = contract.criteria.find((x) => x.id === id)!
  return `  ${id}: ${clip(c.statement, 160)} [${clip(describeCheck(c.check), 100)}]`
})
const LIMITS = ["turns", "wallMs", "tokens", "cost_usd"] as const
/** A budget as goal.yaml writes it. */
const written = (budget: Budget): Raw => Object.fromEntries(Object.entries({ turns: budget.turns, wall: budget.wallMs === undefined ? undefined : `${Math.floor(budget.wallMs / 60_000)}m`, tokens: budget.tokens, cost_usd: budget.cost_usd }).filter(([, value]) => value !== undefined))
/** A budget from a plan, read by the contract's own parser. */
function budgetOf(raw: unknown, at: string): Budget {
  const { contract, issues } = parseContract(stringify({ schema: "goal/v1", id: "x", title: "x", intent: "x", outcome: "x", non_goals: ["x"], criteria: [{ id: "C1", statement: "x", check: { kind: "file", path: "x" } }], budget: raw }), { slug: "x" })
  if (!contract) throw new Refusal("E_MOVE_PLAN", `${at}: ${issues.filter((i) => i.level === "error").map((i) => `${i.path}: ${i.message}`).join("; ")}`)
  return contract.budget
}

/** Share what is left of a goal's budget among its parts, by their number of criteria, so a split gains none. A budget the plan gives counts as given. */
function shares(source: Loaded, parts: Array<{ size: number; given?: Budget }>, stays: number, now: number): { parts: Budget[]; rest: Budget; grows: string[] } {
  const { run, contract } = source
  // T447: the turns it rested are no work, so a split does not charge them.
  const used = { turns: run.turn - (run.restTurns ?? 0), wallMs: run.activeMs + sinceActive(run, now), tokens: run.usage.tokens, cost_usd: run.usage.cost }
  const unit = { turns: 1, wallMs: 60_000, tokens: 1, cost_usd: 0.01 }
  const out: Budget[] = parts.map((p) => ({ ...p.given })), rest: Budget = { ...contract.budget }, grows: string[] = []
  for (const key of LIMITS) {
    const limit = contract.budget[key]
    if (limit === undefined) continue
    const open = parts.filter((p) => !p.given).reduce((n, p) => n + p.size, stays)
    const given = parts.reduce((n, p) => n + (p.given?.[key] ?? 0), 0)
    if (parts.some((p) => p.given && p.given[key] === undefined)) grows.push(`a new goal would have no limit of ${key}`)
    const left = Math.max(0, limit - used[key] - given)
    let shared = 0
    for (const [i, p] of parts.entries()) {
      if (p.given) continue
      const mine = Number((Math.floor((left * p.size) / open / unit[key]) * unit[key]).toFixed(2))
      if (mine <= 0) throw new Refusal("E_MOVE_PLAN", `too little of the budget (${key}) is left to share; give each new goal a budget in the plan, which then needs the owner`)
      out[i]![key] = mine
      shared += mine
    }
    if (given > limit - used[key]) grows.push(`the budgets add up to more ${key} than is left`)
    else rest[key] = Number((limit - given - shared).toFixed(2))
  }
  return { parts: out, rest, grows }
}

/** Why the owner must decide: what a move may never change by itself. */
function needsOwner(sources: Loaded[], moves: (id: string) => boolean, more: string[]): string[] {
  return [
    ...sources.flatMap((s) => s.contract.criteria.filter((c) => moves(c.id) && c.check.kind === "human" && c.check.owner).map((c) => `${s.slug}#${c.id} is the owner's own sign-off`)),
    ...sources.filter((s) => s.contract.autonomy.level === "conservative").map((s) => `${s.slug} runs at the level "conservative", where changes wait for the owner`),
    ...sources.filter((s) => s.run.status === "budget_limited" || s.run.status === "backstop_limited").map((s) => `${s.slug} stopped at its limit (${s.run.reason ?? s.run.status}), and its criteria would go on`),
    ...more,
  ]
}

/** Ask the owner where that is needed, then write the journal and carry it out. */
async function settle(input: MoveInput, kind: "split" | "combine", sources: Loaded[], owner: string[], plan: string, lines: string[], build: (id: string, now: number) => { sources: Source[]; goals: NewGoal[]; approveAgain: string[]; notes?: string[] }): Promise<MoveResult> {
  const { store } = input
  const now = input.now ?? Date.now()
  const rationale = input.rationale.trim()
  // Built once without its id, to learn whether every contract is valid and what each one's lock is.
  const id = createHash("sha256").update(canonical([kind, rationale, lines, sources.map((s) => [s.slug, s.run.runId, s.run.lock])])).digest("hex").slice(0, 12)
  const draft = build(id, now)
  const free = () => {
    for (const goal of draft.goals) if (existsSync(store.locate(goal.slug)) || existsSync(store.archivedPath(goal.slug))) throw new Refusal("E_MOVE_EXISTS", `there is a goal "${goal.slug}" here already; nothing was changed. Choose another id`)
  }
  free()
  const question = [
    kind === "split" ? `Split the goal "${sources[0]!.contract.title}" (${sources[0]!.slug}, run ${sources[0]!.run.runId})?` : `Combine ${sources.map((s) => `"${s.contract.title}" (${s.slug}, run ${s.run.runId})`).join(" and ")} into one goal?`,
    `Why: ${rationale}`,
    clip(lines.join("\n"), 1600),
    `Contracts ${sources.map((s) => s.run.lock.slice(0, 16)).join(", ")} -> ${[...draft.goals.map((g) => g.state.lock), ...draft.sources.flatMap((s) => (s.next ? [s.next.lock] : []))].map((lock) => lock.slice(0, 16)).join(", ")}`,
  ].join("\n\n")
  if (owner.length && !input.decision)
    return { ok: false, code: "E_MOVE_OWNER", reason: `this needs the owner (${owner.join("; ")}); nothing was changed. Ask with the request in this answer (cleo ask <taskId> --request '<request>'), then run the same command again${kind === "split" ? " with the plan in this answer" : ""} and with --decision <decision id>`, request: { question, options: [{ label: ACCEPT_MOVE, description: "The criteria move with their proof; the old goals stay readable." }, { label: KEEP, description: "Nothing changes." }], recommended: ACCEPT_MOVE }, summary: lines }
  const proof = !input.decision ? { proven: true as const } : await verifyOwnerAnswer(input.cleo, { decisionId: input.decision, question, option: ACCEPT_MOVE, questionWhy: "its question is not about exactly this change (another plan, run, contract or --reason)" })
  if (!proof.proven) return { ok: false, code: "E_MOVE_UNPROVEN", reason: `CLEO decision ${input.decision} does not show that the owner accepted this: ${proof.why}. Nothing was changed` }

  const held = holdFile(lockPath(store))
  if (held === "busy") return { ok: false, code: "E_MOVE_BUSY", reason: "another split or combine is running in this project; try again in a moment" }
  try {
    // CLEO took a while: the goals must still be as they were compared. What they proved meanwhile goes along.
    const again = sources.map((s) => load(input, s.slug, Date.now()))
    if (existsSync(journalPath(store)) || again.some((s, i) => s.run.runId !== sources[i]!.run.runId || s.run.lock !== sources[i]!.run.lock)) return { ok: false, code: "E_MOVE_STALE", reason: "a goal moved to another run or contract meanwhile; nothing was changed, look again" }
    free()
    sources.splice(0, sources.length, ...again)
    const journal: Journal = { version: 1, id, kind, at: now, rationale, plan, by: input.decision ? "owner" : "agent", ...(input.decision ? { decision: input.decision } : {}), ...(input.session ? { session: input.session } : {}), ...build(id, now) }
    input.step?.("journal")
    writeAtomic(journalPath(store), `${JSON.stringify(journal)}\n`)
    return carryOut(store, input.root, journal, input.step)
  } finally {
    held?.release()
  }
}

/** Do what the journal says; every step is skipped when it is done already. */
function carryOut(store: Store, root: string, journal: Journal, step: (name: string) => void = () => {}): MoveResult {
  const { id, kind, at, decision, rationale, plan, by, session } = journal
  const who = { by, ...(decision ? { decision } : {}), ...(session ? { actorSessionID: session } : {}) }
  // What an earlier kill left: half a journal, half a new goal. The lock is held, so nobody else writes them.
  for (const name of readdirSync(store.goalsDir)) if (name.startsWith(`${JOURNAL}.`) || name.startsWith(".goal-move-")) rmSync(join(store.goalsDir, name), { recursive: true, force: true })
  for (const goal of journal.goals) {
    const dir = join(store.goalsDir, goal.slug)
    const mine = (archived: boolean) => store.readRun(goal.slug, archived ? { archived } : { fresh: true })?.runId === goal.state.runId
    if (mine(false) || mine(true)) continue
    // Another goal took the id: its criteria are not these. The journal stays, so nothing is lost, and the sources are not touched yet.
    const taken: MoveResult = { ok: false, code: "E_MOVE_EXISTS", reason: `the ${kind} of ${journal.sources.map((s) => s.slug).join(", ")} is decided but not finished: another goal took the id "${goal.slug}" meanwhile. Give that goal another place (cleo-goal archive ${goal.slug}, or rename its folder if it never ran); the next cleo-goal command then finishes the ${kind}` }
    if (existsSync(dir)) return taken
    const stage = join(store.goalsDir, `.goal-move-${id}-${goal.slug}`)
    rmSync(stage, { recursive: true, force: true })
    const evidence = join(stage, "evidence", goal.state.runId)
    mkdirSync(evidence, { recursive: true })
    writeFileSync(join(stage, "goal.yaml"), goal.text, { mode: 0o600 })
    writeFileSync(join(evidence, `contract-${goal.state.lock}.yaml`), goal.text, { mode: 0o600 })
    writeFileSync(join(evidence, `move-${id}.json`), `${JSON.stringify({ id, kind, at, ...who, rationale, sources: journal.sources.map(({ slug, runId, lock, became }) => ({ slug, runId, lock, became })) }, null, 2)}\n`, { mode: 0o600 })
    writeFileSync(join(stage, "ledger.jsonl"), `${JSON.stringify({ t: at, ...goal.ledger })}\n`, { mode: 0o600 })
    writeFileSync(join(stage, "run.json"), `${JSON.stringify({ ...goal.state, revision: 1, writtenAt: at }, null, 2)}\n`, { mode: 0o600, flush: true })
    step(`goal ${goal.slug}`)
    try {
      renameSync(stage, dir)
    } catch (error) {
      rmSync(stage, { recursive: true, force: true })
      if (existsSync(dir)) return taken
      throw error
    }
    witnessStart(root, goal.state)
    store.onChange?.(goal.slug)
  }
  for (const source of journal.sources) {
    for (let tries = 0; ; tries++) {
      const run = store.readRun(source.slug, { fresh: true })
      if (!run || run.runId !== source.runId || run.became?.some((b) => b.move === id)) break
      let state = run
      if (source.next) {
        const slug = source.slug
        const prior = parseContract(store.lockedText(slug, run.runId, source.lock), { slug, tolerateUnknownBudgetKeys: true }).contract!
        state = amendedState(store, run, prior, parseContract(source.next.text, { slug }).contract!, source.next.lock, `${decision ? `owner accepted CLEO decision ${decision}` : `${kind} by ${session ?? "an agent"}`}: ${rationale}`, at)
        // T446: a step whose prerequisite moved away is the same step, so what was done stays done.
        const next = parseContract(source.next.text, { slug }).contract!
        for (const step of Object.keys(state.steps)) state.steps[step] = run.steps[step] ?? "pending"
        settleSteps(next, state, heldSteps(store, next, state))
        store.writeContractSnapshot(slug, run.runId, source.next.lock, source.next.text)
      } else setStatus(state, "superseded", source.reason, at)
      state.became = [...(state.became ?? []), ...source.became]
      step(`source ${source.slug}`)
      if (store.writeRun(state).written) break
      // Its own session wrote in between; do it again on what is there now.
      if (tries > 20) throw new Error(`goal "${source.slug}" is written to all the time; run the command again to finish`)
    }
    if (source.next && readFileSync(store.contractPath(source.slug), "utf8") !== source.next.text && store.readRun(source.slug)?.lock === source.next.lock) {
      step(`file ${source.slug}`)
      writeAtomic(store.contractPath(source.slug), source.next.text)
    }
    if (!store.recent(source.slug, 200).some((e) => e.type === kind && e.move === id)) {
      step(`ledger ${source.slug}`)
      store.ledger(source.slug, { type: kind, move: id, runId: source.runId, oldLock: source.lock, ...(source.next ? { newLock: source.next.lock } : {}), became: source.became, ...who, rationale, plan, source: "ocg-move" })
    }
  }
  const result: MoveResult = {
    ok: true,
    id,
    kind,
    goals: journal.goals.map(({ slug, state }) => ({ slug, runId: state.runId, lock: state.lock, criteria: Object.keys(state.criteria), status: store.readRun(slug)?.status ?? state.status })),
    sources: journal.sources.map(({ slug, runId, lock }) => {
      const run = store.readRun(slug)
      return { slug, runId, lock: run?.lock ?? lock, status: run?.status ?? "unknown", left: run && !isTerminal(run.status) ? Object.keys(run.criteria) : [] }
    }),
    approveAgain: journal.approveAgain,
    next: journal.goals.map(({ slug }) => `cleo-goal takeover ${slug}`),
    notes: journal.notes ?? [],
  }
  step("done")
  rmSync(journalPath(store), { force: true })
  return result
}

/** Finish a split or combine that was killed after its journal was written; nothing to do in every other case. */
export function finishMove(store: Store, root: string): MoveResult | undefined {
  if (!existsSync(journalPath(store))) return undefined
  const held = holdFile(lockPath(store))
  if (held === "busy") return { ok: false, code: "E_MOVE_BUSY", reason: "a split or combine is running in this project; try again in a moment" }
  try {
    return existsSync(journalPath(store)) ? carryOut(store, root, JSON.parse(readFileSync(journalPath(store), "utf8")) as Journal) : undefined
  } finally {
    held?.release()
  }
}

/** The same command again after it was carried out: what it made then. */
function made(store: Store, slugs: readonly string[], plan: string, kind: "split" | "combine"): MoveResult | undefined {
  if (!slugs.length || !slugs.every((slug) => SLUG_SHAPE.test(slug))) return undefined
  const lines = slugs.map((slug) => store.recent(slug, 1000).findLast((e) => e.type === kind && e.plan === plan))
  const done = lines[0]
  if (!done) return undefined
  const became = done.became as NonNullable<RunState["became"]>
  const sources = slugs.map((slug, i) => {
    const run = store.readRun(slug)
    return { slug, runId: String(lines[i]?.runId ?? run?.runId ?? ""), lock: run?.lock ?? "", status: run?.status ?? "archived", left: run && !isTerminal(run.status) ? Object.keys(run.criteria) : [] }
  })
  return { ok: true, id: String(done.move), kind, already: true, approveAgain: [], notes: [], next: became.map((b) => `cleo-goal takeover ${b.goal}`), goals: became.map((b) => ({ slug: b.goal, runId: b.run, lock: store.readRun(b.goal)?.lock ?? "", criteria: Object.keys(store.readRun(b.goal)?.criteria ?? {}), status: store.readRun(b.goal)?.status ?? "archived" })), sources }
}

const refusal = (error: unknown): MoveResult => {
  if (error instanceof Refusal) return { ok: false, code: error.code, reason: error.message }
  throw error
}
const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined)
function planOf(json: string, keys: readonly string[]): Raw {
  let plan: unknown
  try {
    plan = JSON.parse(json)
  } catch (error) {
    throw new Refusal("E_MOVE_PLAN", `the plan is not JSON (${why(error)})`)
  }
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) throw new Refusal("E_MOVE_PLAN", "the plan must be a JSON object")
  known(plan as Raw, keys, "the plan")
  return plan as Raw
}
const known = (value: Raw, keys: readonly string[], where: string) => {
  const odd = Object.keys(value).filter((key) => !keys.includes(key))
  if (odd.length) throw new Refusal("E_MOVE_PLAN", `${where} has ${odd.join(", ")}, which is not understood; allowed: ${keys.join(", ")}`)
}

export const SPLIT_PLAN = '{"goals":[{"slug":"new-id","title":"…","outcome":"…","criteria":["C2","C3"],"budget":{"turns":20}}],"outcome":"…"}'
export const COMBINE_PLAN = '{"title":"…","outcome":"…","budget":{"turns":40}}'

/** Move criteria of `slug` into new goals; what no new goal takes stays. */
export async function splitGoal(input: MoveInput, slug: string, planText: string): Promise<MoveResult> {
  try {
    const planId = hash(canonical([planText, input.rationale.trim()]))
    const before = made(input.store, [slug], planId, "split")
    if (before) return before
    const plan = planOf(planText, ["goals", "outcome"])
    const now = input.now ?? Date.now()
    const source = load(input, slug, now)
    if (!Array.isArray(plan.goals) || !plan.goals.length) throw new Refusal("E_MOVE_PLAN", `the plan names no new goal; it looks like ${SPLIT_PLAN}`)
    const home = new Map<string, string>()
    const parts = plan.goals.map((entry: Raw, i: number) => {
      const at = `goals[${i}]`
      if (!entry || typeof entry !== "object") throw new Refusal("E_MOVE_PLAN", `${at} is not an object`)
      known(entry, ["slug", "title", "outcome", "why", "criteria", "budget"], at)
      const to = text(entry.slug), title = text(entry.title), outcome = text(entry.outcome)
      if (!to || !SLUG_SHAPE.test(to) || !title || !outcome) throw new Refusal("E_MOVE_PLAN", `${at} needs slug (lower-case letters, digits, dashes), title and outcome`)
      if (to === slug || plan.goals.some((other: Raw, j: number) => j < i && other.slug === to)) throw new Refusal("E_MOVE_PLAN", `${at}: "${to}" is used twice`)
      const ids = list(entry.criteria).map(String)
      if (!ids.length) throw new Refusal("E_MOVE_PLAN", `${at} takes no criterion`)
      for (const id of ids) {
        if (!source.contract.criteria.some((c) => c.id === id)) throw new Refusal("E_MOVE_PLAN", `${at}: goal "${slug}" has no criterion ${id}${source.contract.invariants.some((c) => c.id === id) ? " (an invariant is a rule and stands in every part by itself)" : ""}`)
        if (home.has(id)) throw new Refusal("E_MOVE_PLAN", `${id} would be in "${home.get(id)}" and in "${to}"; every criterion has one home`)
        home.set(id, to)
      }
      return { to, title, outcome, why: text(entry.why), ids: new Set(ids), ...(entry.budget === undefined ? {} : { given: budgetOf(entry.budget, `${at}.budget`) }) }
    })
    const left = source.contract.criteria.map((c) => c.id).filter((id) => !home.has(id))
    const outcome = text(plan.outcome)
    if (!left.length && outcome) throw new Refusal("E_MOVE_PLAN", "no criterion stays, so the old goal ends and needs no new outcome")
    const budgets = shares(source, parts.map((p) => ({ size: p.ids.size, ...(p.given ? { given: p.given } : {}) })), left.length, now)
    const owner = needsOwner([source], (id) => home.has(id), [...budgets.grows, ...(outcome || (!left.length && parts.length === 1 && parts[0]!.outcome !== source.contract.outcome) ? [`the outcome of ${slug} changes`] : [])])
    // The owner's answer may take a while and turns go on meanwhile: the plan with its budgets written out stays the same question.
    const full = { ...plan, goals: plan.goals.map((entry: Raw, i: number) => ({ ...entry, budget: written(budgets.parts[i]!) })) }
    const lines = [
      ...parts.flatMap((p, i) => [`New goal ${p.to} "${p.title}": ${p.outcome} (budget ${canonical(written(budgets.parts[i]!))})`, ...said(source.contract, [...p.ids])]),
      ...(left.length ? [`Stays in ${slug}${outcome ? `, which now ends when: ${outcome}` : ""} (budget ${canonical(written(budgets.rest))}):`, ...said(source.contract, left)] : [`${slug} ends as superseded.`]),
    ]
    const holder = [source]
    const result = await settle(input, "split", holder, owner, planId, lines, (id, at) => {
      const from = holder[0]!, again: string[] = [], notes: string[] = []
      const places: Place[] = [...parts.map((p) => ({ goal: p.to, run: runIdOf(id, p.to), ids: p.ids })), ...(left.length ? [{ goal: slug, run: from.run.runId, ids: new Set(left) }] : [])]
      const others = (goal: string) => places.filter((place) => place.goal !== goal)
      // The parts are not written yet, so what one waits for in another is read where it stands now.
      const open = (ref: StepRef) => (places.some((place) => place.goal === ref.goal && place.run === ref.run) ? (stepDone(from.contract, from.run, ref.step) ? undefined : `${ref.step} of goal "${ref.goal}"`) : openPrerequisite(input.store, ref))
      const goals = parts.map((p, i) => {
        const raw = part(from, p.ids, others(p.to))
        Object.assign(raw, { id: p.to, title: p.title, outcome: p.outcome })
        put(raw, "why", p.why ?? raw.why)
        put(raw, "budget", Object.keys(budgets.parts[i]!).length ? written(budgets.parts[i]!) : undefined)
        delete raw.supersedes
        if (raw.cleo?.tasks) raw.cleo.tasks = part({ ...from, slug: "" }, p.ids).cleo.tasks
        raw.meta = { ...((raw.meta ?? {}) as Raw), origin: originOf(from, [...p.ids]), source_outcome: { [slug]: from.contract.outcome } }
        return newGoal(raw, [from], id, at, (contract) => Object.fromEntries([...contract.criteria, ...contract.invariants].map((c) => [c.id, p.ids.has(c.id) ? carried(from, c.id, again, `${p.to}#${c.id}`) : { status: "unknown" as const, rejections: 0 }])), (state) => {
          for (const step of Object.keys(state.steps)) if (from.run.steps[step] === "done") state.steps[step] = "done"
          carriedBlocker([from], state, p.to, notes)
        }, open)
      })
      const became = parts.map((p, i) => ({ move: id, goal: p.to, run: goals[i]!.state.runId, criteria: Object.fromEntries([...p.ids].map((c) => [c, c])), steps: Object.fromEntries(Object.keys(goals[i]!.state.steps).map((s) => [s, s])) }))
      let next: Source["next"]
      if (left.length) {
        const raw = part(from, new Set(left), others(slug))
        if (outcome) raw.outcome = outcome
        if (raw.budget) raw.budget = written(budgets.rest)
        const body = stringify(raw, { lineWidth: 0 })
        const parsed = parseContract(body, { slug })
        if (!parsed.contract) throw new Refusal("E_MOVE_CONTRACT", `what stays in "${slug}" would not be a valid contract:\n${formatIssues(parsed.issues)}`)
        next = { lock: parsed.lock, text: body }
      }
      return { goals, approveAgain: again, notes, sources: [{ slug, runId: from.run.runId, lock: from.run.lock, became, ...(next ? { next } : {}), reason: `split into ${parts.map((p) => p.to).join(", ")}` }] }
    })
    return result.ok || result.code !== "E_MOVE_OWNER" ? result : { ...result, plan: full }
  } catch (error) {
    return refusal(error)
  }
}

type StepIds = ReadonlyArray<{ S: ReadonlyMap<string, string> }>

/** T446: what step `s` of source `i` comes after in the combined goal: its own steps, those of the other sources, and what stands in goals outside. */
function orderOf(store: Store, sources: readonly Loaded[], maps: StepIds, s: Raw, i: number): Raw {
  const before = list(s.depends_on).map((d) => maps[i]!.S.get(String(d))!), waits: StepRef[] = []
  for (const ref of sources[i]!.contract.plan.find((step) => step.id === String(s.id))?.waits_for ?? []) {
    const { homes, missing } = stepHomes(store, ref)
    if (missing) throw new Refusal("E_MOVE_ORDER", `the order cannot be kept: ${s.id} of "${sources[i]!.slug}" comes after ${missing}. Settle that in its goal.yaml first (cleo-goal amend ${sources[i]!.slug})`)
    for (const home of homes) {
      const j = sources.findIndex((source) => source.slug === home.goal && source.run.runId === home.run.runId)
      if (j < 0) waits.push({ goal: home.goal, run: home.run.runId, step: home.step })
      else before.push(maps[j]!.S.get(home.step)!)
    }
  }
  return { ...(before.length || s.depends_on !== undefined ? { depends_on: [...new Set(before)] } : {}), waits_for: waits.length ? union(waits) : undefined }
}

/** Steps that wait for each other in a circle can never be worked on, so such goals do not combine; the circle may lead through goals outside (T453). */
function inOrder(store: Store, sources: readonly Loaded[], maps: StepIds, plan: readonly Raw[]): void {
  const through = new Map(plan.map((s) => {
    const away = (list(s.waits_for) as StepRef[]).map((ref) => ({ ref, back: openBefore(store, ref).flatMap(({ goal, run, step }) => {
      const j = sources.findIndex((source) => source.slug === goal && source.run.runId === run.runId)
      return j < 0 ? [] : [maps[j]!.S.get(step)]
    }) }))
    return [s.id, away.filter(({ back }) => back.length)] as const
  }))
  const done = new Set(sources.flatMap(({ contract, run }, i) => contract.plan.filter((s) => stepDone(contract, run, s.id)).map((s) => maps[i]!.S.get(s.id))))
  const before = (s: Raw): unknown[] => [...list(s.depends_on), ...through.get(s.id)!.flatMap(({ back }) => back)]
  let rest = plan.filter((s) => !done.has(s.id))
  for (let size = -1; size !== rest.length; ) {
    size = rest.length
    const ids = new Set(rest.map((s) => s.id))
    rest = rest.filter((s) => before(s).some((d) => ids.has(d)))
  }
  if (!rest.length) return
  const names = rest.map((s) => sources.flatMap((source, i) => [...maps[i]!.S].filter(([, id]) => id === s.id).map(([was]) => `${was} of "${source.slug}"`))[0])
  const outside = [...new Set(rest.flatMap((s) => through.get(s.id)!.map(({ ref }) => `${ref.step} of goal "${ref.goal}"`)))]
  throw new Refusal("E_MOVE_ORDER", `the order cannot be kept: ${names.join(", ")} wait for each other${outside.length ? `, through ${outside.join(", ")}` : ""}. Settle that in one of the goals first (cleo-goal amend)`)
}

const FROM = /^From goals? ((?:"[a-z0-9-]+"(?:, )?)+):\n/
/** The owner's words of every source, each text once, under the names of all goals that carried it (T446). */
function wordsOf(sources: readonly Loaded[]): string {
  const said = new Map<string, Set<string>>()
  for (const { slug, contract } of sources) {
    const { verbatim } = contract.intent
    // A goal that was combined before holds several texts already.
    for (const piece of FROM.test(verbatim) ? verbatim.split(/\n\n(?=From goals? (?:"[a-z0-9-]+"(?:, )?)+:\n)/) : [verbatim]) {
      const names = [...(FROM.exec(piece)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]!)
      const words = piece.replace(FROM, "")
      said.set(words, new Set([...(said.get(words) ?? []), ...names, slug]))
    }
  }
  return [...said].map(([words, names]) => `From goal${names.size > 1 ? "s" : ""} ${[...names].map((name) => `"${name}"`).join(", ")}:\n${words}`).join("\n\n")
}

const MODES = ["strict", "host+verifier", "host"] as const
/** Make one goal of several. Where the sources differ, the stricter rule counts. */
export async function combineGoals(input: MoveInput, slugs: readonly string[], into: string, planText: string): Promise<MoveResult> {
  try {
    const planId = hash(canonical([slugs, into, planText, input.rationale.trim()]))
    const before = made(input.store, slugs, planId, "combine")
    if (before) return before
    const plan = planOf(planText, ["title", "outcome", "why", "budget"])
    const title = text(plan.title), outcome = text(plan.outcome)
    if (!title || !outcome) throw new Refusal("E_MOVE_PLAN", `the plan needs title and outcome: ${COMBINE_PLAN}`)
    if (!SLUG_SHAPE.test(into)) throw new Refusal("E_MOVE_PLAN", `"${into}" is not a goal id`)
    if (slugs.length < 2 || new Set(slugs).size !== slugs.length) throw new Refusal("E_MOVE_PLAN", "name two or more different goals to combine")
    const now = input.now ?? Date.now()
    const sources = slugs.map((slug) => load(input, slug, now))
    const workspaces = new Set(sources.map((s) => s.contract.workspace ?? "."))
    if (workspaces.size > 1) throw new Refusal("E_MOVE_PLAN", `the goals work in different folders (${[...workspaces].join(", ")}), so their checks cannot stand in one goal`)
    const held = sources.filter((s) => stoppedByPerson(s.run))
    if (held.length && (held.length < sources.length || new Set(held.map((s) => s.run.status)).size > 1))
      throw new Refusal("E_MOVE_STATE", `${held.map((s) => `${s.slug} is ${s.run.status} (${s.run.reason ?? "no reason recorded"})`).join(", ")}, which only a person lifts, and one goal cannot stop and run at once. Settle that first, or combine the others`)
    const leads = new Set(sources.map((s) => leadOf(s.run)))
    if (leads.size > 1) throw new Refusal("E_MOVE_PLAN", "the goals work for different leads, or only some for a lead, so one of the leads would miss its worker's criteria")
    const all = sum(sources.map((s) => s.contract.budget))
    const given = plan.budget === undefined ? undefined : budgetOf(plan.budget, "budget")
    const budget = written(given ?? all)
    const owner = needsOwner(sources, () => true, freed(sources, given ?? all))
    // Ids are given anew, in order: one map per source and kind.
    const ids = { C: 0, I: 0, S: 0, A: 0 }
    // T446: a rule that stands in several of the goals, as after a split, stands once.
    const known = new Map<string, string>()
    const rules = (s: Loaded) => new Map(s.contract.invariants.map((c) => {
      const same = canonical({ ...c, id: "" })
      if (!known.has(same)) known.set(same, `I${++ids.I}`)
      return [c.id, known.get(same)!] as const
    }))
    const maps = sources.map((s) => {
      const map = (kind: keyof typeof ids, rows: Array<{ id: string }>) => new Map(rows.map((row) => [row.id, `${kind}${++ids[kind]}`]))
      return { C: map("C", s.contract.criteria), I: rules(s), S: map("S", s.contract.plan), A: map("A", s.contract.assumptions) }
    })
    const lines = [
      `New goal ${into} "${title}": ${outcome} (budget ${canonical(budget)}; what the goals used so far stays used)`,
      ...sources.flatMap((s, i) => [`From ${s.slug}, which ends as superseded:`, ...s.contract.criteria.map((c) => `  ${maps[i]!.C.get(c.id)} (was ${c.id}): ${clip(c.statement, 160)} [${clip(describeCheck(c.check), 100)}]`)]),
    ]
    return await settle(input, "combine", sources, owner, planId, lines, (id, at) => {
      const again: string[] = [], notes: string[] = []
      const first = sources[0]!.raw
      const same = (key: string) => sources.every((s) => canonical(s.raw[key]) === canonical(first[key]))
      const rows = (key: string, map: (row: Raw, i: number) => Raw) => sources.flatMap((s, i) => list(s.raw[key]).map((row) => map(row as Raw, i)))
      const raw: Raw = { schema: first.schema, id: into, title, intent: { verbatim: wordsOf(sources) }, outcome }
      put(raw, "why", text(plan.why) ?? (union(sources.map((s) => s.contract.why).filter(Boolean)).join(" ") || undefined))
      put(raw, "priority", (["high", "medium", "low"] as const).find((p) => sources.some((s) => s.contract.priority === p)))
      raw.scope = { in: union(...sources.map((s) => s.raw.scope?.in)), out: union(...sources.map((s) => s.raw.scope?.out)) }
      for (const key of ["non_goals", "constraints", "protect"]) put(raw, key, union(...sources.map((s) => s.raw[key])))
      raw.criteria = rows("criteria", (c, i) => ({ ...c, id: maps[i]!.C.get(String(c.id)) }))
      put(raw, "invariants", [...new Map(rows("invariants", (c, i) => ({ ...c, id: maps[i]!.I.get(String(c.id)) })).map((c) => [c.id, c])).values()])
      put(raw, "assumptions", rows("assumptions", (a, i) => ({ ...a, id: maps[i]!.A.get(String(a.id)) ?? undefined })))
      put(raw, "plan", rows("plan", (s, i) => ({ ...s, id: maps[i]!.S.get(String(s.id)), ...(s.proves === undefined ? {} : { proves: list(s.proves).map((c) => maps[i]!.C.get(String(c))) }), ...orderOf(input.store, sources, maps, s, i) })))
      inOrder(input.store, sources, maps, list(raw.plan) as Raw[])
      put(raw, "workstreams", rows("workstreams", (w) => w))
      put(raw, "workspace", first.workspace)
      if (Object.keys(budget).length) raw.budget = budget
      const when = union(sources.map((s) => s.contract.stop.when).filter(Boolean)).join("; ")
      raw.stop = { ...(when ? { when } : {}), escalate_when: union(...sources.map((s) => s.raw.stop?.escalate_when)) }
      if (sources.some((s) => s.raw.cleo)) {
        const sagas = new Set(sources.map((s) => s.contract.cleo?.saga).filter(Boolean))
        const tasks = new Map<string, unknown>()
        for (const task of sources.flatMap((s) => list(s.raw.cleo?.tasks))) if (!tasks.has(typeof task === "string" ? task : String((task as Raw).id)) || typeof task !== "string") tasks.set(typeof task === "string" ? task : String((task as Raw).id), task)
        raw.cleo = { ...(sagas.size === 1 ? { saga: [...sagas][0] } : {}), ...(sources.some((s) => s.contract.cleo?.epics?.length) ? { epics: union(...sources.map((s) => s.raw.cleo?.epics)) } : {}), tasks: [...tasks.values()] }
      }
      // The strictest level any source has; a level only when every source has one, or one is conservative: a goal without a level never had
      // the ceiling a level gives (standard lets an active stall go on), so a combine may not widen it that way.
      const strictest = AUTONOMY_LEVELS.find((l) => sources.some((s) => s.contract.autonomy.level === l))
      const level = strictest === "conservative" || sources.every((s) => s.contract.autonomy.level) ? strictest : undefined
      put(raw, "autonomy", same("autonomy") ? first.autonomy : { ...(level ? { level } : {}), questions: sources.some((s) => s.contract.autonomy.questions === "allow") ? "allow" : "defer", amend: sources[0]!.contract.autonomy.amend.filter((c) => sources.every((s) => s.contract.autonomy.amend.includes(c))), ...onStallOf(sources) })
      // T445: the verifier's model and effort, and the agent that works, stand when every goal that names one names the same; else they are named.
      const one = (what: string, of: (s: Loaded) => string | undefined) => {
        const named = sources.filter((s) => of(s) !== undefined)
        const values = new Set(named.map(of))
        if (values.size === 1 && named.length === sources.length) return [...values][0]
        if (named.length) notes.push(`${what} is left out: ${named.map((s) => `${s.slug} names ${of(s)}`).join(", ")}${named.length < sources.length ? `, ${sources.filter((s) => of(s) === undefined).map((s) => s.slug).join(", ")} none` : ""}; set it in ${into} with cleo-goal amend if it matters`)
        return undefined
      }
      const model = one("the verifier model", (s) => s.contract.verification.model), effort = one("the verifier effort", (s) => s.contract.verification.effort)
      put(raw, "verification", same("verification") ? first.verification : { mode: MODES.find((mode) => sources.some((s) => s.contract.verification.mode === mode)), max_rejections: Math.min(...sources.map((s) => s.contract.verification.max_rejections)), read: union(...sources.map((s) => s.raw.verification?.read)), ...(model ? { model } : {}), ...(effort ? { effort } : {}) })
      if (same("execution")) put(raw, "execution", first.execution)
      else one("execution.agent", (s) => s.contract.execution.agent)
      // T445: each different plan of the goals stands (one when they are equal); any other meta key whose value differs is named.
      const metas = sources.map((s) => (s.raw.meta ?? {}) as Raw)
      // A goal combined before holds a list already: it is taken apart, so plans stay one flat list and equal ones fall together.
      const plans = union(...metas.map((m) => (m.plan === undefined ? [] : Array.isArray(m.plan) ? m.plan : [m.plan])))
      const differ = [...new Set(metas.flatMap((m) => Object.keys(m)))].filter((key) => !["plan", "origin", "source_outcome"].includes(key) && new Set(metas.map((m) => canonical(m[key]))).size > 1)
      if (differ.length) notes.push(`meta ${differ.join(", ")} differ between the goals; ${into} keeps the value of the last one that has it`)
      raw.meta = { ...Object.assign({}, ...metas), ...(plans.length ? { plan: plans.length === 1 ? plans[0] : plans } : {}), origin: sources.flatMap((s, i) => originOf(s, s.contract.criteria.map((c) => c.id), (c) => maps[i]!.C.get(c)!)), source_outcome: Object.fromEntries(sources.map((s) => [s.slug, s.contract.outcome])) }
      const goal = newGoal(raw, sources, id, at, () => Object.fromEntries(sources.flatMap((s, i) => [...s.contract.criteria.map((c) => [maps[i]!.C.get(c.id)!, carried(s, c.id, again, `${into}#${maps[i]!.C.get(c.id)}`)] as const), ...s.contract.invariants.map((c) => [maps[i]!.I.get(c.id)!, { status: "unknown" as const, rejections: 0 }] as const)])), (state) => {
        // What was used stays used, so combining gains no budget.
        state.turn = sources.reduce((n, s) => n + s.run.turn, 0)
        // T447: and the turns they rested stay rest turns, so the combined goal's budget counts only work.
        const rested = sources.reduce((n, s) => n + (s.run.restTurns ?? 0), 0)
        if (rested) state.restTurns = rested
        state.activeMs = sources.reduce((n, s) => n + s.run.activeMs + sinceActive(s.run, at), 0)
        state.usage = { tokens: sources.reduce((n, s) => n + s.run.usage.tokens, 0), cost: sources.reduce((n, s) => n + s.run.usage.cost, 0), baseTokens: null, baseCost: null }
        for (const [i, s] of sources.entries()) for (const [step, value] of Object.entries(s.run.steps)) if (value === "done" && maps[i]!.S.has(step)) state.steps[maps[i]!.S.get(step)!] = value
        carriedBlocker(sources, state, into, notes)
      }, (ref) => openPrerequisite(input.store, ref))
      return { goals: [goal], approveAgain: again, notes, sources: sources.map((s, i) => ({ slug: s.slug, runId: s.run.runId, lock: s.run.lock, became: [{ move: id, goal: into, run: goal.state.runId, criteria: Object.fromEntries(maps[i]!.C), steps: Object.fromEntries(maps[i]!.S) }], reason: `combined into ${into}` })) }
    })
  } catch (error) {
    return refusal(error)
  }
}

/** What a combined budget frees: a limit some goal had and the new one lacks, or one above what those goals had together. */
function freed(sources: Loaded[], budget: Budget): string[] {
  return LIMITS.flatMap((key) => {
    const had = sources.filter((s) => s.contract.budget[key] !== undefined)
    if (!had.length) return []
    const names = had.map((s) => s.slug).join(", ")
    if (budget[key] === undefined) return [`the limit of ${key} that ${names} had would be gone`]
    return budget[key]! > had.reduce((n, s) => n + s.contract.budget[key]!, 0) ? [`the budget is larger than the goals had together (${key})`] : []
  })
}

/** A limit counts only when every source has it: a goal without one had none. */
function sum(budgets: Budget[]): Budget {
  return Object.fromEntries(LIMITS.filter((key) => budgets.every((b) => b[key] !== undefined)).map((key) => [key, budgets.reduce((n, b) => n + b[key]!, 0)]))
}
