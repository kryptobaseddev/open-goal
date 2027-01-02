// T428: `cleo-goal takeover`: who is calling, which goal is meant, and what a fresh agent needs to go on with it.
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { unguarded, unguardedNote } from "../util/git"
import { describeCheck, OCG_CLAIM_COMMAND, renderSystemBlock, unreadNote } from "../contract/provider"
import { withRunSession } from "../engine/worker-commands"
import { adapterFor, HARNESS_NAMES, type HarnessAdapter, type HarnessName, tickAdapter, withDeclaredDriver } from "../engine/harness"
import { pauseSaid, type RunState } from "../engine/state"
import { Store } from "../engine/store"
import { type Held, heldLine, nothingToStart, openCriterion } from "../contract/step-order"
import { heldSteps } from "../engine/prerequisites"
import { restsOnBlocker } from "../engine/unblock"
import { resolveStoreRoots } from "../engine/store-root"
import { TICK_LIMITS } from "../engine/tick"
import { type Holder, holderOf, openRuns, takeOver, type TakeoverCode } from "../engine/takeover"
import { lockedText, ownerWords } from "./export"
import { readLockedContract } from "./goal-state"
import { interruptedImports } from "./import"
import { stopHookOf } from "./stop-hook"
import type { Contract } from "../contract/types"
import { harnessSessionFromEnv } from "./worker-session"

type Env = Record<string, string | undefined>
type Refused = { ok: false; code: TakeoverCode | "E_USAGE" | "E_TAKEOVER_CALLER" | "E_TAKEOVER_AMBIGUOUS" | "E_TAKEOVER_ELSEWHERE"; reason: string; holder?: Holder; goals?: Array<Holder & { slug: string; status: string }> }

/** The variable each harness sets in the shells it runs, for a shell CLEO did not label. */
const SESSION_VARIABLES: ReadonlyArray<[HarnessName, string]> = [
  ["claude", "CLAUDE_CODE_SESSION_ID"],
  ["codex", "CODEX_THREAD_ID"],
  ["kimi", "KIMI_CODE_SESSION_ID"],
]

/** The harness and session that ask: named by the flags, else read from the calling shell. */
export function callerOf(env: Env, named: { harness?: string; session?: string }): { ok: true; adapter: HarnessAdapter; sessionID: string } | Refused {
  const refuse = (reason: string): Refused => ({ ok: false, code: "E_TAKEOVER_CALLER", reason })
  const usable: readonly HarnessName[] = HARNESS_NAMES.filter((name) => name !== "opencode" && name !== "unknown")
  if (named.harness !== undefined && !usable.includes(named.harness as HarnessName)) return refuse(`--harness takes one of ${usable.join(", ")}; an OpenCode session takes a goal over with /goal attach`)
  const detected = tickAdapter(env).identity().name
  const present = SESSION_VARIABLES.filter(([, key]) => env[key]?.trim())
  const harness = (named.harness as HarnessName | undefined) ?? (detected !== "unknown" ? detected : present.length === 1 ? present[0]![0] : undefined)
  if (!harness)
    return refuse(`cannot tell which harness this is${present.length > 1 ? ` (${present.map(([, key]) => key).join(" and ")} are both set)` : ""}; add --harness <${usable.join("|")}> and, if it is not in the environment, --session <this session's id>`)
  const sessionID = named.session ?? harnessSessionFromEnv(harness, env).session
  if (!sessionID) return refuse(`this shell does not name its ${harness} session; add --session <this session's id>`)
  return { ok: true, adapter: withDeclaredDriver(adapterFor(harness), env), sessionID }
}

/** The goal meant: the one named, else the only one still open here. */
function pickGoal(store: Store, slug: string | undefined): { ok: true; slug: string } | Refused {
  if (slug !== undefined) return { ok: true, slug }
  const open = openRuns(store).map((run) => ({ slug: run.slug, status: run.status, ...holderOf(run) }))
  if (open.length === 1) return { ok: true, slug: open[0]!.slug }
  if (!open.length) return { ok: false, code: "E_TAKEOVER_NO_GOAL", reason: "no open goal in this project" }
  return { ok: false, code: "E_TAKEOVER_AMBIGUOUS", reason: `several goals are open here (${open.map((goal) => goal.slug).join(", ")}); name one: cleo-goal takeover <slug>`, goals: open }
}

/** The other worktrees of this git project. Each has a goal store of its own. */
function otherWorktrees(root: string, env: Env): string[] {
  const listed = spawnSync("git", ["worktree", "list", "--porcelain"], { cwd: root, env: env as NodeJS.ProcessEnv, encoding: "utf8", timeout: 5_000 })
  if (listed.status !== 0) return []
  const here = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: root, env: env as NodeJS.ProcessEnv, encoding: "utf8", timeout: 5_000 }).stdout?.trim()
  return listed.stdout.split("\n").flatMap((line) => (line.startsWith("worktree ") ? [line.slice(9)] : [])).filter((dir) => dir !== here && existsSync(dir))
}

/** The same goal in another worktree: the only copy when none is here, else a copy further on than this one. */
function goalElsewhere(input: { store: Store; env: Env; slug?: string; from?: string }, here: RunState | undefined): Refused | undefined {
  for (const dir of otherWorktrees(input.store.roots.root, input.env)) {
    let found: RunState | undefined
    try {
      found = openRuns(new Store(dir)).find((run) => (here ? run.runId === here.runId && (run.revision ?? 0) > (here.revision ?? 0) : input.slug === undefined || run.slug === input.slug))
    } catch {
      continue
    }
    if (!found) continue
    const command = `cleo-goal takeover ${found.slug}${input.from ? ` --from ${input.from}` : ""} --project '${dir.replaceAll("'", "'\\''")}'`
    return { ok: false, code: "E_TAKEOVER_ELSEWHERE", reason: `goal "${found.slug}" ${here ? "is further on" : "lives"} in another worktree of this project, ${dir}. Work there, and take it over with: ${command}`, holder: holderOf(found) }
  }
  return undefined
}

/** What settles a stopped goal. */
const SETTLE: Partial<Record<RunState["status"], (slug: string) => string>> = {
  paused: (slug) => `The owner resumes it: /goal resume ${slug} in OpenCode.`,
  needs_review: (slug) => `The owner or lead decides the open point, then: /goal resume ${slug} in OpenCode.`,
  blocked: () => "When the blocker is gone: cleo-goal unblock",
  budget_limited: (slug) => `The owner or lead raises the budget: change it in goal.yaml, then cleo-goal amend ${slug} --reason "<why>"`,
  backstop_limited: (slug) => `The owner or lead sets budget.turns in goal.yaml, then: cleo-goal amend ${slug} --reason "<why>"`,
}

/** What to do now, in one or two sentences. */
function nextStep(run: RunState, limits: string[], lifted?: string, contract?: Contract, held: Held = new Map()): string {
  if (lifted) return `The goal was ${lifted}; it runs again. ${lifted.includes("(stalled") ? `After ${TICK_LIMITS.stallTurns} turns without a changed file or a progress note it stops again. ` : ""}${nextStep(run, limits, undefined, contract, held)}`
  if (run.status === "waiting" && restsOnBlocker(run)) return `The goal rests because of the blocker "${run.blocker!.key}" (${run.blocker!.reason}). If you can remove it or work around it, do so, then: cleo-goal unblock. Otherwise it is tried again by itself later.`
  if (run.status === "waiting") return `The goal waits on something outside${run.wait?.reason ? ` (${run.wait.reason})` : ""}. When that ends the goal is set running, and this session goes on with it at its next prompt.`
  const settle = SETTLE[run.status]
  if (settle) return `You hold the goal, but it is ${run.status === "paused" ? pauseSaid(run) : `${run.status}${run.reason ? ` (${run.reason})` : ""}`} and does not run until that is settled. ${settle(run.slug)}`
  // T446: what comes after a step of another goal is not the next thing to do.
  if (contract && nothingToStart(contract, run, held)) return `Nothing of this goal can start yet: ${heldLine(held)}. The goal rests from the end of this turn and looks again by itself. A free session can work on the other goal: cleo-goal takeover <goal>`
  const step = run.progress?.next ? `Go on with: ${run.progress.next}` : contract && held.size ? `Go on with ${openCriterion(contract, run, held)?.id ?? "what is open"}. Not yet: ${heldLine(held)}.` : "Go on with the first criterion below that is not proven."
  return `${step} When every criterion holds: ${OCG_CLAIM_COMMAND}${limits.length ? " Read the limits first." : ""}`
}

/** The contract and the rules of work, as a turn's brief tells them. The criteria stand once in the answer, as rows with their state (T435). */
const briefOf = (contract: Contract, lock: string, goalsRel: string) =>
  renderSystemBlock({ ...contract, criteria: [], invariants: [] }, lock, goalsRel, { tools: false })
    .replace(/^(Criteria \(.*\)):$/m, '$1: the rows under "criteria" in this answer; I1, I2, ... are invariants, which must stay true the whole run.')

/** The whole command: resolve the caller and the goal, take it over, and answer with the hand-over. */
export function takeoverCommand(input: { store: Store; env: Env; slug?: string; harness?: string; session?: string; from?: string; amending: (slug: string) => boolean; /** Why an open review of this goal keeps it stopped. */ review?: (slug: string) => string | undefined; /** Where the caller stands, when that is not the project itself. */ startedIn?: string; now?: number }) {
  const caller = callerOf(input.env, input)
  if (!caller.ok) return caller
  const goal = pickGoal(input.store, input.slug)
  const stopped = interruptedImports(input.store.roots.root).find((entry) => input.slug === undefined || entry.slug === input.slug)
  if (stopped && (!goal.ok || !input.store.readRun(goal.slug))) return { ok: false as const, code: "E_TAKEOVER_NO_GOAL" as const, reason: `goal "${stopped.slug}" is not in its place: ${stopped.message}` }
  if (!goal.ok) return (goal.code === "E_TAKEOVER_NO_GOAL" ? goalElsewhere(input, undefined) : undefined) ?? goal
  const { store } = input
  const elsewhere = goalElsewhere({ ...input, slug: goal.slug }, store.readRun(goal.slug))
  if (elsewhere) return elsewhere
  const result = takeOver({ store, slug: goal.slug, adapter: caller.adapter, sessionID: caller.sessionID, amending: input.amending(goal.slug), ...(input.review?.(goal.slug) ? { review: input.review(goal.slug) } : {}), ...(input.from !== undefined ? { from: input.from } : {}), ...(input.now !== undefined ? { now: input.now } : {}) })
  if (!result.ok) return result
  const { run } = result
  const limits = [...result.limits]
  // The Stop hook looks for the goal in the directory the session works in.
  if (input.startedIn && resolveStoreRoots(input.startedIn).goals !== store.roots.goals)
    limits.push(`This session works in ${input.startedIn}, and its turns continue only a goal of that directory. Work in ${store.roots.root} for the goal to be driven.`)
  // T433: without its Stop hook the goal would stand still here without a word.
  const hook = caller.adapter.capabilities.continuation ? stopHookOf(caller.adapter.name, input.startedIn ?? store.roots.root, input.env) : undefined
  if (hook?.state === "missing" || hook?.trust === "awaiting") limits.push(hook.note)
  const { contract, unread } = readLockedContract(store, run)
  if (unread) limits.push(unreadNote(unread))
  const idle = contract ? unguarded(resolve(store.roots.root, contract.workspace?.trim() || "."), contract.protect) : []
  if (idle.length) limits.push(unguardedNote(idle))
  const criteria = [...(contract?.criteria ?? []), ...(contract?.invariants ?? [])].map(({ id, statement, essential, check, proves }) => {
    const state = run.criteria[id]
    return { id, statement, ...(essential ? {} : { optional: true }), check: describeCheck(check), ...(proves ? { proves } : {}), status: state?.status ?? "pending", ...(state?.detail ? { detail: state.detail } : {}) }
  })
  return {
    ok: true as const,
    slug: run.slug,
    runId: run.runId,
    title: run.title,
    status: run.status,
    changed: result.changed,
    resumed: result.resumed,
    from: result.from,
    to: { harness: caller.adapter.name, sessionID: caller.sessionID },
    generation: run.revision ?? 0,
    turn: run.turn,
    idleMs: result.idleMs,
    limits,
    dir: store.locate(run.slug),
    criteria,
    ...(run.progress ? { progress: run.progress } : {}),
    ...(run.blocker ? { blocker: run.blocker } : {}),
    ...(run.claim ? { claim: run.claim } : {}),
    ...(result.lifted ? { lifted: result.lifted } : {}),
    // T458: the commands name the run's session when its harness has none of its own.
    next: withRunSession(nextStep(run, limits, result.lifted, contract, contract ? heldSteps(store, contract, run) : undefined), run),
    ...(contract ? { ownerText: ownerWords(lockedText(store.locate(run.slug), run) ?? "") ?? contract.intent.verbatim, outcome: contract.outcome, brief: withRunSession(briefOf(contract, run.lock, store.relOf(run.slug)), run) } : {}),
  }
}
