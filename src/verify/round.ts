// T462: a verifier round that outlives the Stop it was started in. A Stop has 30 to 60 s in all, a real review needs minutes, so the
// tick starts a process of its own for the round (`cleo-goal judge`), waits for it as long as the Stop allows, and when that is not
// enough leaves the claim open: the next Stop takes the verdict. Everything passes through files of its own: the request the tick
// wrote, the result the process wrote, and a cancel note for a round nobody waits for any more. They lie outside the project, beside
// the lineage store, because a result decides about a goal and the worker writes in the project. That keeps accidents out, not a
// process of the same user that means to forge one.
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { spawnOcg } from "../engine/drive"
import { lineagePath } from "../engine/lineage-store"
import { isActive, type RunState } from "../engine/state"
import { changedFrom, type WorkState, workState } from "../util/git"
import { why } from "../util/why"
import { captureFileDigests, inside } from "./evidence"
import { killLiveRounds, type ReadOnlyAgentResult, type ReadOnlyAgentRun } from "./runner"
import { parseFallbackVerdicts } from "./verifier-transcript"

/** What a round may take: as much as on OpenCode (verifierTimeoutMs). */
export const ROUND_MS = 240_000
/** How long after its time a process that has not answered is still believed to be writing. */
const ROUND_GRACE_MS = 15_000
const POLL_MS = 50
/** A verdict that was not taken within this time after its round began does not count any more. */
export const VERDICT_AGE_MS = 30 * 60_000

export type VerifierRound = NonNullable<RunState["round"]>
/** `starter`: the process that waits for the answer first. `seen`: the work as it was when the round began, by checkout. */
type RoundRequest = { prompt: string; readRoots: string[]; budgetMs: number; criteria: string[]; starter: number; claimAt: number; lock: string; seen: Record<string, WorkState> }
/** `cited`: the bytes of every file the answer quotes, taken as it came in. */
export type RoundResult = ReadOnlyAgentResult & { cited?: Record<string, string> }

/** Where the rounds of every project lie. */
export const roundsDir = (env: Readonly<Record<string, string | undefined>>): string => join(dirname(env.OCGOAL_LINEAGE ?? lineagePath(env)), "goal-verifier-rounds")

const at = (dir: string, id: string, part: "request" | "result" | "cancel") => join(dir, `verifier-round-${id}.${part}.json`)

function put(file: string, data: unknown): void {
  writeFileSync(`${file}.tmp`, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  renameSync(`${file}.tmp`, file)
}

/** Take a round's files away: its answer is settled, or nobody wants it. */
export function forgetRound(dir: string, round: Pick<VerifierRound, "id">): void {
  for (const part of ["request", "result", "cancel"] as const) rmSync(at(dir, round.id, part), { force: true })
}

/** What killed processes left behind, a day later. */
function sweep(dir: string): void {
  for (const name of readdirSync(dir)) {
    const file = join(dir, name)
    if (name.startsWith("verifier-round-") && (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) < Date.now() - 86_400_000) rmSync(file, { force: true })
  }
}

const verdictsOf = (text: string, criteria: readonly string[]) =>
  parseFallbackVerdicts([{ type: "assistant", role: "assistant", parts: [{ type: "text", text }] }], new Set(criteria))

/** Start the round's own process; the caller records the round in the run while it waits for it. */
export function startRound(input: { root: string; dir: string; slug: string; runId: string; lock: string; claimAt: number; env: Record<string, string | undefined>; request: Pick<RoundRequest, "prompt" | "readRoots" | "criteria">; roots: string[]; budgetMs?: number }): VerifierRound | { error: string } {
  let seen: RoundRequest["seen"]
  try {
    // First of all: what changes from here on, the verifier may have read before the change.
    seen = Object.fromEntries([...new Set(input.roots)].flatMap((root) => { const state = workState(root, input.env); return state ? [[root, state] as const] : [] }))
  } catch (error) {
    return { error: why(error) }
  }
  const now = Date.now(), budgetMs = input.budgetMs ?? ROUND_MS
  const id = createHash("sha256").update(`${input.runId}:${input.lock}:${input.claimAt}:${now}:${Math.random()}`).digest("hex").slice(0, 16)
  try {
    mkdirSync(input.dir, { recursive: true, mode: 0o700 })
    sweep(input.dir)
    put(at(input.dir, id, "request"), { ...input.request, budgetMs, starter: process.pid, claimAt: input.claimAt, lock: input.lock, seen } satisfies RoundRequest)
  } catch (error) {
    return { error: why(error) }
  }
  const started = spawnOcg(["judge", input.slug, "--run", input.runId, "--round", id], input.root, input.env)
  return started.ok ? { id, claimAt: input.claimAt, lock: input.lock, at: now, until: now + budgetMs, pid: started.pid } : { error: started.error }
}

/** Whether the run still wants this round's answer: not after another claim or contract, a pause, an end, or another round. */
const wanted = (run: RunState | undefined, id: string, request: RoundRequest): boolean =>
  !!run && isActive(run.status) && run.lock === request.lock && (!run.claim || run.claim.at === request.claimAt) && (!run.round || run.round.id === id) && (run.round?.id === id || alive(request.starter))

/** What the round's process does: run the harness's read-only agent and leave its answer. It ends without one, within half a second, when nobody waits for it: it was cancelled, the run does not want it any more, or the tick that started it is gone and the run does not name it. */
export async function runRound(input: { root: string; dir: string; id: string; goal: () => RunState | undefined; run: ReadOnlyAgentRun; env: Record<string, string | undefined> }): Promise<void> {
  const request = JSON.parse(readFileSync(at(input.dir, input.id, "request"), "utf8")) as RoundRequest
  const { prompt, readRoots, budgetMs, criteria } = request
  let over = false
  const watch = setInterval(() => {
    try {
      over ||= existsSync(at(input.dir, input.id, "cancel")) || !existsSync(at(input.dir, input.id, "request")) || !wanted(input.goal(), input.id, request)
    } catch {
      // a run that cannot be read right now says nothing; the time limit holds
    }
    if (over) killLiveRounds()
  }, 500)
  try {
    const result = await input.run({ prompt, cwd: input.root, readRoots, budgetMs, env: input.env })
    if (over) return forgetRound(input.dir, input)
    const cited = result.done === "completed" ? captureFileDigests(input.root, verdictsOf(result.text, criteria).flatMap((v) => v.evidence.map((e) => e.path))) : undefined
    put(at(input.dir, input.id, "result"), { ...result, ...(cited ? { cited } : {}) } satisfies RoundResult)
  } finally {
    clearInterval(watch)
  }
}

/** The prompt the round was given, as it was written down. */
export function promptOf(dir: string, round: Pick<VerifierRound, "id">): string {
  try {
    return (JSON.parse(readFileSync(at(dir, round.id, "request"), "utf8")) as RoundRequest).prompt
  } catch {
    return ""
  }
}

/** Tell a round nobody waits for any more to end. */
export function cancelRound(dir: string, round: Pick<VerifierRound, "id">): void {
  try {
    if (existsSync(at(dir, round.id, "request")) && !existsSync(at(dir, round.id, "result"))) put(at(dir, round.id, "cancel"), { at: Date.now() })
  } catch {
    // it ends at its own time limit
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM"
  }
}

function resultOf(dir: string, round: VerifierRound): RoundResult | undefined {
  const file = at(dir, round.id, "result")
  const read = (): RoundResult | undefined => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as RoundResult) : undefined)
  const lost = (done: "timeout" | "failed", cause: string): RoundResult => ({ done, text: "", model: null, cause })
  try {
    const found = read()
    if (found) return found
    if (Date.now() > round.until + ROUND_GRACE_MS) return lost("timeout", `no answer came within ${Math.round((round.until - round.at) / 1000)} s`)
    // Looked at again after the process was seen gone: it may have answered in between.
    return alive(round.pid) ? undefined : read() ?? lost("timeout", "its process ended without an answer")
  } catch (error) {
    return lost("failed", `its answer cannot be read (${why(error)})`)
  }
}

/** The round's result, waited for at most `ms`; undefined while it still runs. */
export async function awaitRound(dir: string, round: VerifierRound, ms: number): Promise<RoundResult | undefined> {
  const end = Date.now() + ms
  for (;;) {
    const result = resultOf(dir, round)
    if (result || Date.now() >= end) return result
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
}

/**
 * Why the verdict is not about the work as it stands now, or undefined when it is. Any file of the project counts, quoted or not, for a
 * criterion can be about all of them; and a commit counts like an edit, for the host cannot tell whose it is. A quoted file is looked at
 * by itself too: git does not list an ignored one. Asked before the host checks run, whose own output is no change of the work.
 */
export function outdated(root: string, dir: string, round: VerifierRound, result: RoundResult, env?: Readonly<Record<string, string | undefined>>): string | undefined {
  if (Date.now() > round.at + VERDICT_AGE_MS) return `the verdict was not taken within ${VERDICT_AGE_MS / 60_000} minutes`
  const now = captureFileDigests(root, Object.keys(result.cited ?? {}))
  const moved = new Set(Object.entries(result.cited ?? {}).filter(([path, digest]) => {
    const full = inside(root, path)
    return now[path] !== digest || (full !== undefined && Math.floor(statSync(full, { throwIfNoEntry: false })?.ctimeMs ?? 0) > round.at)
  }).map(([path]) => path))
  let seen: RoundRequest["seen"]
  try {
    seen = (JSON.parse(readFileSync(at(dir, round.id, "request"), "utf8")) as RoundRequest).seen
  } catch (error) {
    return `what the verifier was given cannot be read any more (${why(error)})`
  }
  for (const [checkout, was] of Object.entries(seen)) {
    const files = changedFrom(checkout, was, env)
    if (!files) return `git cannot say whether ${checkout} changed meanwhile`
    for (const file of files) moved.add(checkout === root ? file : join(checkout, file))
  }
  const files = [...moved]
  return files.length ? `${files.slice(0, 5).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""} changed after the verifier had begun` : undefined
}

/** The command that waits for a round; it returns well before a harness's own limit for one command (Claude Code: 120 s). */
export const VERDICT_WAIT_MS = 100_000
export const verdictCommand = (slug: string): string => `cleo-goal verdict ${slug}`

/** After so many rounds in a row without a verdict that counts the goal pauses. */
export const VOID_ROUNDS = 2
export const voidText = (slug: string, reason: string): string =>
  `◎ GOAL ${slug} is paused: ${reason}. Every round costs a model run, so none is started again by itself. Find out what changes the named files: a check or a tool that writes them, a log that grows, or others at work in this checkout. Let git ignore such a file, write it somewhere else, or work in a git worktree of your own; an unfinished round may only need another try. Then run \`cleo-goal resume ${slug}\` and claim again.`

/** What the worker reads when the verifier finished during a Stop that has no time left for the host checks. */
export const doneText = (slug: string): string => `◎ GOAL ${slug}: the independent verifier is done. Change nothing and end your turn now; the goal takes its verdict when you stop.`

/** What the worker reads when the Stop ended before the verifier did. */
export const pendingText = (slug: string, round: VerifierRound, now = Date.now()): string =>
  [
    `◎ GOAL ${slug}: your claim is open. The host checks passed and the independent verifier is still judging it: started ${Math.max(0, Math.round((now - round.at) / 1000))} s ago, ${Math.round((round.until - round.at) / 1000)} s at most.`,
    `1. Change nothing in the project meanwhile, and do not claim again: a new claim stops this verifier and starts another.`,
    `2. Run \`${verdictCommand(slug)}\`. It waits for the verifier and says when it is done; run it again when it says so.`,
    "3. Then end your turn. The goal takes the verdict when you stop. If any file of the project changed after the verifier had begun, its verdict does not count.",
  ].join("\n")
