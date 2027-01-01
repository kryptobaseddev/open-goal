// T462: a verifier round that outlives the Stop it was started in. A Stop has 30 to 60 s in all, a real review needs minutes, so the
// tick starts a process of its own for the round (`cleo-goal judge`), waits for it as long as the Stop allows, and when that is not
// enough leaves the claim open: the next Stop takes the verdict. Everything passes through files in the run's evidence folder:
// the request the tick wrote, the result the process wrote, and a cancel note for a round nobody waits for any more.
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { spawnOcg } from "../engine/drive"
import type { RunState } from "../engine/state"
import { why } from "../util/why"
import { captureFileDigests } from "./evidence"
import { killLiveRounds, type ReadOnlyAgentResult, type ReadOnlyAgentRun } from "./runner"
import { parseFallbackVerdicts } from "./verifier-transcript"

/** What a round may take: as much as on OpenCode (verifierTimeoutMs). */
export const ROUND_MS = 240_000
/** How long after its time a process that has not answered is still believed to be writing. */
const ROUND_GRACE_MS = 15_000
const POLL_MS = 50

export type VerifierRound = NonNullable<RunState["round"]>
/** `starter`: the process that waits for the answer first. */
type RoundRequest = { prompt: string; readRoots: string[]; budgetMs: number; criteria: string[]; starter: number }
/** `cited`: the bytes of every file the answer quotes, taken as it came in. */
export type RoundResult = ReadOnlyAgentResult & { cited?: Record<string, string> }

const at = (dir: string, id: string, part: "request" | "result" | "cancel") => join(dir, `verifier-round-${id}.${part}.json`)

function put(file: string, data: unknown): void {
  writeFileSync(`${file}.tmp`, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  renameSync(`${file}.tmp`, file)
}

const verdictsOf = (text: string, criteria: readonly string[]) =>
  parseFallbackVerdicts([{ type: "assistant", role: "assistant", parts: [{ type: "text", text }] }], new Set(criteria))

/** Start the round's own process; the caller records the round in the run while it waits for it. */
export function startRound(input: { root: string; dir: string; slug: string; runId: string; lock: string; claimAt: number; env: Record<string, string | undefined>; request: Omit<RoundRequest, "budgetMs" | "starter">; budgetMs?: number }): VerifierRound | { error: string } {
  const now = Date.now(), budgetMs = input.budgetMs ?? ROUND_MS
  const id = createHash("sha256").update(`${input.runId}:${input.lock}:${input.claimAt}:${now}:${Math.random()}`).digest("hex").slice(0, 16)
  try {
    mkdirSync(input.dir, { recursive: true })
    put(at(input.dir, id, "request"), { ...input.request, budgetMs, starter: process.pid } satisfies RoundRequest)
  } catch (error) {
    return { error: why(error) }
  }
  const started = spawnOcg(["judge", input.slug, "--run", input.runId, "--round", id], input.root, input.env)
  return started.ok ? { id, claimAt: input.claimAt, lock: input.lock, at: now, until: now + budgetMs, pid: started.pid } : { error: started.error }
}

/** What the round's process does: run the harness's read-only agent and leave its answer. It ends without one when nobody waits for it: it was cancelled, or the tick that started it is gone and the run does not name it. */
export async function runRound(input: { root: string; dir: string; id: string; named: () => boolean; run: ReadOnlyAgentRun; env: Record<string, string | undefined> }): Promise<void> {
  const { prompt, readRoots, budgetMs, criteria, starter } = JSON.parse(readFileSync(at(input.dir, input.id, "request"), "utf8")) as RoundRequest
  const watch = setInterval(() => {
    // The request goes with the goal's folder (archive, abort and delete), and then nobody reads the answer either.
    if (existsSync(at(input.dir, input.id, "cancel")) || !existsSync(at(input.dir, input.id, "request")) || (!alive(starter) && !input.named())) killLiveRounds()
  }, 500)
  try {
    const result = await input.run({ prompt, cwd: input.root, readRoots, budgetMs, env: input.env })
    if (!existsSync(at(input.dir, input.id, "request"))) return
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

/** The quoted files whose bytes are no longer those the verifier read. */
export function movedSince(root: string, result: RoundResult): string[] {
  const now = captureFileDigests(root, Object.keys(result.cited ?? {}))
  return Object.entries(result.cited ?? {}).filter(([path, digest]) => now[path] !== digest).map(([path]) => path)
}

/** The command that waits for a round; it returns well before a harness's own limit for one command (Claude Code: 120 s). */
export const VERDICT_WAIT_MS = 100_000
export const verdictCommand = (slug: string): string => `cleo-goal verdict ${slug}`

/** What the worker reads when the Stop ended before the verifier did. */
export const pendingText = (slug: string, round: VerifierRound, now = Date.now()): string =>
  [
    `◎ GOAL ${slug}: your claim is open. The host checks passed and the independent verifier is still judging it: started ${Math.max(0, Math.round((now - round.at) / 1000))} s ago, ${Math.round((round.until - round.at) / 1000)} s at most.`,
    `1. Change nothing in the project meanwhile, and do not claim again: a new claim stops this verifier and starts another.`,
    `2. Run \`${verdictCommand(slug)}\`. It waits for the verifier and says when it is done; run it again when it says so.`,
    "3. Then end your turn. The goal takes the verdict when you stop.",
  ].join("\n")
