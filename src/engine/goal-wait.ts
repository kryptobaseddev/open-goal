// T408: the durable external wait (CLEO T15869 contract, src/contract/goal-wait.ts). A run waits on a typed descriptor
// (timer, CI, a PR, a check, an issue, a release, a CLEO task, ...) written under the run.json revision fence with a
// ledger 'wait' line. The host evaluates it without model turns: the detached evaluator (`cleo-goal await`) on a Stop
// harness, the engine itself on OpenCode, both through awaitWait below. A terminal outcome is journalled ('wait-resolved')
// and resumes the run once through a compare-and-swap on (runId, turn, waitId, generation) (resumeWait): the winner bumps
// the run's wait generation, sets it running and writes 'wait-resumed'; every replay or competitor is refused by code.
// Every external read goes through an injectable exec seam (argv, never a shell), so tests never call gh or cleo.
import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs"
import { join } from "node:path"
import type { GoalExternalWait, GoalExternalWaitKind, GoalTimerWait, GoalWaitCadence, GoalWaitOutcome, GoalWaitResumeRefusal, GoalWaitResumeRequest, TaskStatus } from "../contract/goal-wait"
import { type Held, heldLine } from "../contract/step-order"
import { restDelay, restsOnBlocker, restsOnOrder, UNBLOCK_TRIES } from "./unblock"
import { type Drive, runOrca, type OrcaRun, spawnDrive, spawnOcg } from "./drive"
import { account, opencodeDriven, setStatus, type RunState } from "./state"
import { announceAfterWrite, type LedgerEvent, type LedgerInput, RECEIPT_TOKEN_PREFIX, type Store } from "./store"
import { why } from "../util/why"

/** The pre-T408 wait (goal_wait before the descriptor); still read wherever a run.json carries one. */
export type LegacyWait = { until: number; reason: string }
export type RunWait = GoalExternalWait | LegacyWait

export const WAIT_KINDS: readonly GoalExternalWaitKind[] = ["timer", "ci", "pr", "review", "issue", "mbx", "release", "decision", "check", "task"]
/** T454: the kinds this host can evaluate. A wait of another kind would only end as an error, so it is not registered. */
export const EVALUATED_KINDS = WAIT_KINDS
/** T455: where a wait's receipt token is kept: a file of the goal's own, at the top of its folder, which export leaves out (store.ts drops
 *  every one whose wait is over at each run write). */
export { RECEIPT_TOKEN_PREFIX }
export const receiptTokenPath = (goalDir: string, waitId: string) => join(goalDir, `${RECEIPT_TOKEN_PREFIX}${waitId}.token`)
/** Move an mbx wait's receipt token out of the descriptor into its file (mode 0600); the wait keeps only that one is there. */
export function keepReceiptToken(goalDir: string, wait: GoalExternalWait): GoalExternalWait {
  if (wait.kind !== "mbx" || typeof wait.receiptToken !== "string") return wait
  const { receiptToken, ...rest } = wait
  mkdirSync(goalDir, { recursive: true })
  writeFileSync(receiptTokenPath(goalDir, wait.waitId), receiptToken, { mode: 0o600 })
  chmodSync(receiptTokenPath(goalDir, wait.waitId), 0o600)
  return { ...rest, receiptTokenKept: true }
}
/** T455: the evidence a postponing decision answer starts with; resumeWait keeps such a goal open and idle instead of running it. */
export const POSTPONED = "postponed by the owner: "
export const TASK_STATUSES: readonly TaskStatus[] = ["pending", "active", "blocked", "done", "cancelled", "archived", "proposed"]
/** goal_wait's timer cadence (and the default the design agreed for host-written descriptors). */
export const DEFAULT_CADENCE: GoalWaitCadence = { minIntervalMs: 10_000, maxIntervalMs: 3_000_000, factor: 2 }
const TERMINAL_OUTCOMES = new Set(["resolved", "expired", "cancelled", "failed", "error"])

export const isExternalWait = (wait: unknown): wait is GoalExternalWait => {
  const w = wait as Partial<GoalExternalWait> | undefined
  return !!w && typeof w === "object" && w.version === 1 && typeof w.waitId === "string" && typeof w.kind === "string"
}
/** A wait the host evaluates by polling an external system (every kind but a timer). */
export const hostEvaluated = (wait: unknown): wait is GoalExternalWait => isExternalWait(wait) && wait.kind !== "timer"
/** The instant a timer (or legacy) wait resumes; undefined for an external condition. */
export const waitUntil = (wait: RunWait | undefined): number | undefined => (wait && typeof (wait as { until?: unknown }).until === "number" ? (wait as { until: number }).until : undefined)
/** The run's current wait generation: the last registered or resumed fence (0 before any). */
export const waitGeneration = (run: Pick<RunState, "waitGeneration">): number => run.waitGeneration ?? 0
export const newWaitId = (now = Date.now()) => `w-${now.toString(36)}-${crypto.randomUUID().slice(0, 8)}`

/** Delay before the next check after `checks` evaluations: min × factor^(checks-1), clamped to [min, max]. */
export function nextDelay(cadence: GoalWaitCadence, checks: number): number {
  const raw = cadence.minIntervalMs * cadence.factor ** Math.max(0, checks - 1)
  return Math.min(cadence.maxIntervalMs, Math.max(cadence.minIntervalMs, Number.isFinite(raw) ? raw : cadence.maxIntervalMs))
}

/** goal_wait's timer, as a descriptor: generation = the run's previous + 1, held by this run, evaluated by the host. */
export function timerWait(run: Pick<RunState, "slug" | "runId" | "waitGeneration">, until: number, reason: string, now = Date.now()): GoalTimerWait {
  return {
    version: 1, kind: "timer", waitId: newWaitId(now), generation: waitGeneration(run) + 1,
    holder: { goalSlug: run.slug, runId: run.runId }, createdAt: now, checks: 0, nextCheckAt: until, until,
    cadence: { ...DEFAULT_CADENCE }, evaluation: "host", wake: "poll", onIdentityChange: "fail", reason,
  }
}

export type WaitValidation = { ok: true; wait: GoalExternalWait } | { ok: false; code: "E_WAIT_INVALID" | "E_WAIT_UNSUPPORTED"; reason: string }

/** Strictly validate a registration: version 1, a known kind with its fields, the live run as holder, generation = current+1,
 *  a sane cadence. Bookkeeping the host owns (createdAt, checks, nextCheckAt) defaults when absent. */
export function validateDescriptor(input: unknown, run: RunState, now = Date.now()): WaitValidation {
  const bad = (reason: string): WaitValidation => ({ ok: false, code: "E_WAIT_INVALID", reason })
  if (!input || typeof input !== "object" || Array.isArray(input)) return bad("the descriptor is not a JSON object")
  const d = input as Record<string, any>
  const text = (key: string, max = 300) => typeof d[key] === "string" && d[key].trim() !== "" && d[key].length <= max && !d[key].startsWith("-")
  const num = (key: string) => typeof d[key] === "number" && Number.isFinite(d[key])
  const oneOf = (key: string, values: readonly string[]) => values.includes(d[key])
  if (d.version !== 1) return bad("version must be 1")
  if (!oneOf("kind", WAIT_KINDS)) return bad(`kind must be one of ${EVALUATED_KINDS.join(", ")}`)
  if (!oneOf("kind", EVALUATED_KINDS)) return { ok: false, code: "E_WAIT_UNSUPPORTED", reason: `this host cannot evaluate a wait of kind ${d.kind}, so it would end as an error; kinds that work: ${EVALUATED_KINDS.join(", ")}` }
  if (!text("waitId", 128) || !/^[A-Za-z0-9._:-]+$/.test(d.waitId)) return bad("waitId must be 1-128 characters of A-Z a-z 0-9 . _ : -")
  const expected = waitGeneration(run) + 1
  if (!Number.isInteger(d.generation) || d.generation !== expected) return bad(`generation must be ${expected} (the run's current generation ${expected - 1} + 1)`)
  if (!d.holder || typeof d.holder !== "object" || d.holder.goalSlug !== run.slug || d.holder.runId !== run.runId) return bad(`holder must be {goalSlug: "${run.slug}", runId: "${run.runId}"} (the live run)`)
  if (!text("reason")) return bad("reason must be a non-empty string of at most 300 characters")
  const c = d.cadence
  if (!c || typeof c !== "object" || !(c.minIntervalMs >= 1000) || !(c.maxIntervalMs >= c.minIntervalMs) || !(c.maxIntervalMs <= 86_400_000) || !(c.factor >= 1 && c.factor <= 10))
    return bad("cadence must be {minIntervalMs >= 1000, maxIntervalMs between min and 86400000, factor between 1 and 10}")
  if (d.maxChecks !== undefined && !(Number.isInteger(d.maxChecks) && d.maxChecks >= 1)) return bad("maxChecks must be a positive integer")
  if (d.expiresAt !== undefined && !(num("expiresAt") && d.expiresAt > now)) return bad("expiresAt must be a future epoch-millisecond instant")
  if (!oneOf("evaluation", ["host", "model"])) return bad("evaluation must be host or model")
  if (!oneOf("wake", ["poll", "event"])) return bad("wake must be poll or event")
  // The contract allows both; this host implements host evaluation by polling only.
  if (d.evaluation !== "host") return { ok: false, code: "E_WAIT_UNSUPPORTED", reason: "evaluation \"model\" is not supported: this host evaluates waits itself (evaluation \"host\")" }
  if (d.wake !== "poll") return { ok: false, code: "E_WAIT_UNSUPPORTED", reason: "wake \"event\" is not supported: this host polls (wake \"poll\")" }
  if (!oneOf("onIdentityChange", ["supersede", "fail"])) return bad("onIdentityChange must be supersede or fail")
  for (const key of ["createdAt", "nextCheckAt", "lastCheckedAt"]) if (d[key] !== undefined && !num(key)) return bad(`${key} must be an epoch-millisecond number`)
  if (d.checks !== undefined && !(Number.isInteger(d.checks) && d.checks >= 0)) return bad("checks must be a non-negative integer")
  if (d.supersedesWaitId !== undefined && !text("supersedesWaitId", 128)) return bad("supersedesWaitId must be a wait id")
  const repo = () => text("repository", 200) && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(d.repository)
  const need = (ok: boolean, what: string) => (ok ? undefined : `a ${d.kind} wait needs ${what}`)
  const missing = (() => {
    switch (d.kind as GoalExternalWaitKind) {
      case "timer": return need(num("until"), "until (epoch ms)")
      case "ci": return need(text("ref") && repo() && text("workflow") && text("headSha", 80) && oneOf("awaits", ["success", "completed"]) && (d.runId === undefined || text("runId", 40)) && (d.containsCommit === undefined || text("containsCommit", 80)), "ref, repository (owner/name), workflow, headSha, awaits success|completed (runId and containsCommit optional)")
      case "pr": return need(text("ref") && repo() && oneOf("awaits", ["merged", "closed", "checks-green"]) && (d.headSha === undefined || text("headSha", 80)) && (d.containsCommit === undefined || text("containsCommit", 80)), "ref, repository (owner/name), awaits merged|closed|checks-green (headSha and containsCommit optional)")
      case "review": return need(text("ref") && repo() && text("acceptanceCriterion", 80) && oneOf("awaits", ["approved", "any-verdict"]) && (d.headSha === undefined || text("headSha", 80)), "ref, repository, acceptanceCriterion, awaits approved|any-verdict")
      case "issue": return need(text("ref") && repo() && oneOf("awaits", ["closed", "reopened"]), "ref, repository, awaits closed|reopened")
      case "mbx": {
        // T455: a background process holds no mailbox lease, so it cannot read a thread's replies; an acknowledgement it reads with the
        // message's receipt token.
        if (d.awaits === "reply") return "UNSUPPORTED:an mbx wait cannot wait for a reply: the process that checks it holds no mailbox lease, so it cannot read the thread. Ask for an acknowledgement instead (awaits: ack, with the message's receiptToken from send --receipt-token), or wait on a decision (kind: decision)"
        return need(text("ref") && d.refKind === "message" && d.awaits === "ack" && typeof d.receiptToken === "string" && /^rt_[A-Za-z0-9_-]{8,200}$/.test(d.receiptToken), "ref, refKind message, awaits ack and the message's receiptToken (rt_…, from send --receipt-token)")
      }
      case "release": return need(repo() && text("tag", 200), "repository and tag")
      case "decision": {
        const labels = (value: unknown) => value === undefined || (Array.isArray(value) && value.every((label) => typeof label === "string" && label.trim().length > 0 && label.length <= 200))
        const lists = d.onOption === undefined || (typeof d.onOption === "object" && d.onOption !== null && !Array.isArray(d.onOption) && Object.keys(d.onOption).every((key) => key === "resolve" || key === "postpone") && labels(d.onOption.resolve) && labels(d.onOption.postpone))
        return need(text("decisionId", 128) && lists, "decisionId (and onOption, when given, as {resolve?: [labels], postpone?: [labels]})")
      }
      case "check": return need(repo() && text("checkName", 200) && text("headSha", 80) && oneOf("awaits", ["success", "completed"]), "repository, checkName, headSha, awaits success|completed")
      case "task": return need(text("ref", 64) && Array.isArray(d.awaits) && d.awaits.length > 0 && d.awaits.every((s: unknown) => TASK_STATUSES.includes(s as TaskStatus)), `ref and a non-empty awaits of ${TASK_STATUSES.join("|")}`)
    }
  })()
  if (missing?.startsWith("UNSUPPORTED:")) return { ok: false, code: "E_WAIT_UNSUPPORTED", reason: missing.slice("UNSUPPORTED:".length) }
  if (missing) return bad(missing)
  return { ok: true, wait: { ...d, createdAt: d.createdAt ?? now, checks: d.checks ?? 0, nextCheckAt: d.nextCheckAt ?? now } as GoalExternalWait }
}

/** The ledger line that registers a wait (the descriptor travels whole). */
export const waitLine = (wait: GoalExternalWait, extra: Record<string, unknown> = {}): LedgerInput => ({ type: "wait", waitId: wait.waitId, generation: wait.generation, kind: wait.kind, reason: wait.reason, descriptor: wait, ...extra })

/** Put the run into waiting on `wait` (the caller persists it with waitLine). */
export function applyWait(run: RunState, wait: GoalExternalWait, now = Date.now()): RunState {
  run.wait = wait
  run.waitGeneration = wait.generation
  setStatus(run, "waiting", wait.reason, now)
  run.activity = { kind: "waiting", since: now, until: waitUntil(wait) ?? wait.nextCheckAt, detail: wait.reason }
  return run
}

/** Nothing of the goal may start before a step of another goal is done (T446): it rests, for longer each time. The caller persists it. */
export function restForOrder(run: RunState, held: Held, now = Date.now()): GoalTimerWait {
  const count = (run.orderRest?.count ?? 0) + 1
  const wait = timerWait(run, now + restDelay(UNBLOCK_TRIES + count - 1), heldLine(held).slice(0, 300), now)
  run.orderRest = { waitId: wait.waitId, count }
  applyWait(run, wait, now)
  return wait
}

/** What the evaluator and the resume read and write: run.json and the ledger of one goal (disk for the bin, the engine's
 *  live run on OpenCode), and the O_EXCL markers in its evidence folder. */
export type WaitPorts = {
  read(): RunState | undefined
  /** A revision-fenced write; `announce` lands only after the write did. */
  write(run: RunState, announce?: LedgerInput[]): boolean
  ledger(event: LedgerInput): void
  lines(): readonly LedgerEvent[]
  /** The run's evidence folder, where the single-flight markers live. */
  evidenceDir(runId: string): string
  /** T455: the goal's folder, where a wait's receipt token is kept; absent: no token can be read. */
  goalDir?(): string
}

export function storePorts(store: Store, slug: string): WaitPorts {
  return {
    read: () => store.readRun(slug, { fresh: true }),
    write: (run, announce = []) => {
      account(run)
      const outcome = store.writeRun(run)
      announceAfterWrite((event) => store.ledger(slug, event), outcome.written, announce)
      return outcome.written
    },
    ledger: (event) => store.ledger(slug, event),
    lines: () => store.recent(slug, 5000),
    evidenceDir: (runId) => join(store.locate(slug), "evidence", runId),
    goalDir: () => store.locate(slug),
  }
}

/** A kept receipt token, or undefined when it cannot be read. */
const readToken = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8").trim() || undefined
  } catch {
    return undefined
  }
}

/** T416: when process `pid` started, as text that stays the same for the life of the process whatever the clock does; undefined when
 *  it cannot be told. On Linux the start in ticks since boot (field 22 of /proc/<pid>/stat) with the boot's id, so a restart cannot
 *  match (ps works lstart out from the present clock there). Elsewhere ps lstart in UTC and the C locale, so the holder and the checker
 *  read the same text whatever their time zone or language. */
export const processStart = (pid: number): string | undefined => {
  if (process.platform === "win32") return undefined
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
      // The command name (field 2) is in parentheses and may hold spaces; the fields after it start at field 3.
      const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
      const ticks = after[19]
      const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
      return ticks && /^\d+$/.test(ticks) ? `linux:${boot}:${ticks}` : undefined
    } catch {
      return undefined
    }
  }
  const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 1000, env: { ...process.env, TZ: "UTC", LC_ALL: "C" } })
  const text = r.status === 0 ? r.stdout.trim() : ""
  return text || undefined
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM"
  }
  if (process.platform === "win32") return true
  const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", timeout: 1000 })
  if (state.error || state.status !== 0) return true
  return !state.stdout.trim().startsWith("Z")
}

/** Single-flight: create `name` in `dir` with O_EXCL, holding {pid, startedAt, nonce}; its holder refreshes the marker's
 *  mtime as a heartbeat (refreshMarker) and never removes it. A marker whose holder process is gone, or (given staleMs)
 *  whose mtime is older than staleMs whatever its pid (a reused pid must not hold a dead evaluator's claim), is taken over:
 *  an evaluator killed with its host must not block the next one forever.
 *
 *  Why the takeover has one winner. A marker is identified by its random nonce (never by inode: ext4 reuses inodes, so a
 *  fresh marker can carry the dead one's inode). A taker that judged marker N dead must first create, with O_EXCL, the
 *  lock `<name>.takeover-<N>`: O_EXCL lets exactly one process create it, so at most one taker per dead marker proceeds.
 *  Inside the lock it re-reads the marker and goes on only if it is still N and still dead (no heartbeat meanwhile);
 *  then it unlinks it and creates the new marker with O_EXCL. Nothing else ever removes marker N (holders never remove
 *  their markers, and only N's lock holder removes N), so N is still in place between the re-check and the unlink, and the
 *  unlink removes N and nothing else. The create is O_EXCL, so of the lock holder and any fresh claimer that arrives after
 *  the unlink exactly one gets the marker. A later taker that judged N dead either fails the lock or, once the lock is
 *  gone, re-reads a marker that is no longer N and loses. A lock left by a taker that died inside it would block N's
 *  takeover forever, so a lock older than TAKEOVER_LOCK_STALE_MS gives way to the next lock in sequence
 *  (`.takeover-<N>-1`, `-2`, ...), each again O_EXCL. The only residual is a taker stalled for that long between its
 *  re-check and its unlink, two synchronous system calls apart. */
export function claimMarker(dir: string, name: string, pid = process.pid, staleMs?: number, liveHolds = false): boolean {
  mkdirSync(dir, { recursive: true })
  const path = join(dir, name)
  if (createMarker(path, pid)) return true
  const judged = readMarker(path)
  if (!judged || !markerDead(judged, pid, staleMs, liveHolds)) return judged ? false : createMarker(path, pid)
  const lock = takeoverLock(dir, name, judged.id)
  if (!lock) return false
  try {
    const now = readMarker(path)
    if (now && (now.id !== judged.id || !markerDead(now, pid, staleMs, liveHolds))) return false
    if (now) rmQuiet(path)
    return createMarker(path, pid)
  } finally {
    for (const file of readdirSync(dir)) if (file.startsWith(`${name}.takeover-${judged.id}`)) rmQuiet(join(dir, file))
  }
}

/** A takeover lock held for longer than this is a dead taker's: the next lock in sequence may be taken. */
export const TAKEOVER_LOCK_STALE_MS = 30_000

function createMarker(path: string, pid: number): boolean {
  let fd: number
  try {
    fd = openSync(path, "wx", 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "EEXIST") return false
    throw error
  }
  try {
    // T416: the holder's own start, as the system reports it, tells it apart from a later process that reuses its pid.
    const started = processStart(pid)
    writeSync(fd, JSON.stringify({ pid, startedAt: Date.now(), nonce: randomBytes(12).toString("hex"), ...(started ? { processStart: started } : {}) }))
  } finally {
    closeSync(fd)
  }
  return true
}

type MarkerSeen = { id: string; pid?: number; mtimeMs: number; processStart?: string }
/** The marker's identity: its nonce; a pre-nonce marker by pid and claim time; a marker not yet written by its mtime. */
function readMarker(path: string): MarkerSeen | undefined {
  try {
    const { mtimeMs } = statSync(path)
    let body: Record<string, unknown> = {}
    try {
      body = JSON.parse(readFileSync(path, "utf8"))
    } catch {}
    const pid = Number(body.pid) || undefined
    const id = typeof body.nonce === "string" && /^[0-9a-f]{8,64}$/.test(body.nonce) ? body.nonce : pid ? `legacy-${pid}-${Number(body.startedAt ?? body.at) || 0}` : `blank-${Math.floor(mtimeMs)}`
    return { id, ...(pid ? { pid } : {}), mtimeMs, ...(typeof body.processStart === "string" ? { processStart: body.processStart } : {}) }
  } catch {
    return undefined
  }
}

/** Dead: unrefreshed past staleMs whatever its pid, or held by a pid that is gone. A marker without a readable pid is
 *  still being written until it is stale; our own pid's live marker is held. With `liveHolds` (T422) another live
 *  process keeps its marker however old, because it may only be slow. */
function markerDead(seen: MarkerSeen, pid: number, staleMs?: number, liveHolds = false): boolean {
  if (liveHolds && seen.pid && seen.pid !== pid) return !alive(seen.pid)
  // T416: unrefreshed past staleMs is dead, unless the very process that made the marker still runs: its pid is alive and the system
  // reports the same start for it. A wall clock set forward ages every marker at once and must not replace a live holder; a reused pid
  // has another start, and a marker made before this check (no processStart) is judged by its age as before.
  if (staleMs !== undefined && Date.now() - seen.mtimeMs > staleMs) return !(seen.pid && seen.processStart && alive(seen.pid) && processStart(seen.pid) === seen.processStart)
  return !!seen.pid && seen.pid !== pid && !alive(seen.pid)
}

/** The O_EXCL takeover lock for dead marker `id`; the n-th lock is tried only when lock n-1 is older than the stale bound. */
function takeoverLock(dir: string, name: string, id: string): string | undefined {
  for (let n = 0; n < 1000; n++) {
    const lock = join(dir, `${name}.takeover-${id}${n ? `-${n}` : ""}`)
    try {
      closeSync(openSync(lock, "wx", 0o600))
      return lock
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error
      let age = 0
      try {
        age = Date.now() - statSync(lock).mtimeMs
      } catch {
        return undefined // released meanwhile: its holder finished the takeover
      }
      if (age <= TAKEOVER_LOCK_STALE_MS) return undefined
    }
  }
  return undefined
}

/** Whether the claim marker still has the nonce this evaluator won. */
function holdsMarker(dir: string, name: string, nonce: string): boolean {
  return readMarker(join(dir, name))?.id === nonce
}

/** The holder's heartbeat: touch only the marker whose nonce it won, and lose a replacement noticed before or during the touch. */
export function refreshMarker(dir: string, name: string, nonce: string, at = new Date()): boolean {
  if (!holdsMarker(dir, name, nonce)) return false
  try {
    utimesSync(join(dir, name), at, at)
    return holdsMarker(dir, name, nonce)
  } catch {
    return false
  }
}

const rmQuiet = (path: string) => {
  try {
    unlinkSync(path)
  } catch {}
}

/** One external read: argv only (no shell), killed at `timeoutMs`. drive.ts's runner is generic and is the default. */
export type WaitExec = OrcaRun
export type WaitBins = { gh: string; cleo: string; mbx?: string }
export const waitBins = (env: Record<string, string | undefined>): WaitBins => ({ gh: env.OCGOAL_GH_BIN?.trim() || "gh", cleo: env.OCGOAL_CLEO_BIN?.trim() || "cleo", mbx: env.OCGOAL_MBX_BIN?.trim() || "agentmbx" })
const EXEC_TIMEOUT_MS = 60_000

/** One evaluation: still pending (with a transient error), terminal, or the observed target identity moved. */
export type Evaluation =
  | { state: "pending"; error?: string }
  | { state: "terminal"; outcome: "resolved" | "failed" | "cancelled" | "error"; error?: string; evidence?: string[] }
  | { state: "identity"; headSha: string; was: string }

const json = (text: string): any => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
const tailOf = (r: { stderr: string; stdout: string; exit: number | null }) => (r.stderr.trim() || r.stdout.trim() || `exit ${r.exit}`).slice(-300)
const unsupported = (what: string): Evaluation => ({ state: "terminal", outcome: "error", error: `unsupported: ${what}` })
const OK_CONCLUSIONS = new Set(["success", "neutral", "skipped"])

/** How a completed CI run ends the wait. */
function ciOutcome(found: { url?: unknown; databaseId?: unknown; conclusion?: unknown }, wait: { awaits: "success" | "completed" }): Evaluation {
  const evidence = [String(found.url ?? `gh-run:${found.databaseId}`)]
  const conclusion = String(found.conclusion ?? "").toLowerCase()
  if (conclusion === "success" || wait.awaits === "completed") return { state: "terminal", outcome: "resolved", evidence }
  return { state: "terminal", outcome: "failed", evidence: [...evidence, `conclusion ${conclusion || "none"}`] }
}

/** Evaluate one wait once. Never throws: a failed read is a pending evaluation carrying its error. */
/** T455: `receiptToken` reads an mbx wait's kept token (undefined when it is gone). */
export async function evaluateWait(wait: GoalExternalWait, exec: WaitExec = runOrca, bins: WaitBins = waitBins({}), now = Date.now(), receiptToken?: () => string | undefined): Promise<Evaluation> {
  try {
    const run = async (argv: string[]) => exec(argv, EXEC_TIMEOUT_MS)
    const gh = async (args: string[]) => {
      const r = await run([bins.gh, ...args])
      return { r, body: r.exit === 0 ? json(r.stdout) : undefined }
    }
    switch (wait.kind) {
      case "timer":
        return now >= wait.until ? { state: "terminal", outcome: "resolved" } : { state: "pending" }
      case "ci": {
        const fields = "databaseId,status,conclusion,headSha,url"
        let found: any
        if (wait.runId) {
          const { r, body } = await gh(["run", "view", wait.runId, "--repo", wait.repository, "--json", fields])
          if (!body) return { state: "pending", error: tailOf(r) }
          found = body
        } else if (wait.containsCommit) {
          // T417: any run on the ref that contains the commit counts, so a moving ref (and a run cancelled by the next push)
          // neither ends the wait nor starves it. Newest first, stopping at the first run from before the commit.
          const { r, body } = await gh(["run", "list", "--repo", wait.repository, "--workflow", wait.workflow, "--branch", wait.ref, "--limit", "100", "--json", fields])
          if (!Array.isArray(body)) return { state: "pending", error: tailOf(r) }
          for (const candidate of body) {
            if (String(candidate?.status).toLowerCase() !== "completed" || String(candidate.conclusion).toLowerCase() === "cancelled") continue
            const compared = await gh(["api", `repos/${wait.repository}/compare/${wait.containsCommit}...${candidate.headSha}`])
            if (!compared.body) return { state: "pending", error: tailOf(compared.r) }
            if (!["ahead", "identical"].includes(compared.body.status)) break
            found = candidate
          }
          return found ? ciOutcome(found, wait) : { state: "pending" }
        } else {
          const { r, body } = await gh(["run", "list", "--repo", wait.repository, "--workflow", wait.workflow, "--commit", wait.headSha, "--limit", "20", "--json", fields])
          if (!Array.isArray(body)) return { state: "pending", error: tailOf(r) }
          found = body.find((x) => x?.headSha === wait.headSha)
          if (!found) {
            // No run at the recorded revision: has the ref moved on to another one?
            const latest = await gh(["run", "list", "--repo", wait.repository, "--workflow", wait.workflow, "--branch", wait.ref, "--limit", "1", "--json", fields])
            const head = Array.isArray(latest.body) ? latest.body[0]?.headSha : undefined
            if (typeof head === "string" && head && head !== wait.headSha) return { state: "identity", headSha: head, was: wait.headSha }
            return { state: "pending" }
          }
        }
        if (found.headSha && found.headSha !== wait.headSha) return { state: "identity", headSha: String(found.headSha), was: wait.headSha }
        if (String(found.status).toLowerCase() !== "completed") return { state: "pending" }
        if (wait.containsCommit) {
          const { r, body } = await gh(["api", `repos/${wait.repository}/compare/${wait.containsCommit}...${wait.headSha}`])
          if (!body) return { state: "pending", error: tailOf(r) }
          if (!["ahead", "identical"].includes(body.status)) return { state: "terminal", outcome: "failed", evidence: [`containsCommit ${wait.containsCommit} is not in ${wait.headSha} (${body.status})`] }
        }
        return ciOutcome(found, wait)
      }
      case "check": {
        const { r, body } = await gh(["api", `repos/${wait.repository}/commits/${wait.headSha}/check-runs?check_name=${encodeURIComponent(wait.checkName)}`])
        if (!body) return { state: "pending", error: tailOf(r) }
        const check = (Array.isArray(body.check_runs) ? body.check_runs : []).find((c: any) => c?.name === wait.checkName)
        if (!check || String(check.status).toLowerCase() !== "completed") return { state: "pending" }
        const conclusion = String(check.conclusion ?? "").toLowerCase()
        const evidence = [String(check.html_url ?? `check:${wait.checkName}@${wait.headSha}`)]
        if (OK_CONCLUSIONS.has(conclusion) || wait.awaits === "completed") return { state: "terminal", outcome: "resolved", evidence }
        return { state: "terminal", outcome: "failed", evidence: [...evidence, `conclusion ${conclusion || "none"}`] }
      }
      case "pr": {
        const { r, body } = await gh(["pr", "view", wait.ref, "--repo", wait.repository, "--json", "state,mergedAt,headRefOid,statusCheckRollup,url"])
        if (!body) return { state: "pending", error: tailOf(r) }
        const state = String(body.state ?? "").toUpperCase()
        const evidence = [String(body.url ?? `${wait.repository}#${wait.ref}`)]
        if (state === "OPEN" && wait.headSha && body.headRefOid && body.headRefOid !== wait.headSha) return { state: "identity", headSha: String(body.headRefOid), was: wait.headSha }
        if (wait.awaits === "closed") return state === "CLOSED" || state === "MERGED" ? { state: "terminal", outcome: "resolved", evidence } : { state: "pending" }
        if (wait.awaits === "merged") return state === "MERGED" ? { state: "terminal", outcome: "resolved", evidence } : state === "CLOSED" ? { state: "terminal", outcome: "cancelled", evidence } : { state: "pending" }
        if (state === "CLOSED") return { state: "terminal", outcome: "cancelled", evidence }
        const rollup: any[] = Array.isArray(body.statusCheckRollup) ? body.statusCheckRollup : []
        const verdict = (c: any) => String(c?.conclusion || c?.state || "").toUpperCase()
        const red = rollup.filter((c) => ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(verdict(c)))
        if (red.length) return { state: "terminal", outcome: "failed", evidence: [...evidence, ...red.map((c) => `${c?.name ?? c?.context ?? "check"}: ${verdict(c)}`)] }
        const green = rollup.length > 0 && rollup.every((c) => ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(verdict(c)))
        return green ? { state: "terminal", outcome: "resolved", evidence } : { state: "pending" }
      }
      case "issue": {
        const { r, body } = await gh(["issue", "view", wait.ref, "--repo", wait.repository, "--json", "state,stateReason,url"])
        if (!body) return { state: "pending", error: tailOf(r) }
        const state = String(body.state ?? "").toUpperCase()
        const done = wait.awaits === "closed" ? state === "CLOSED" : state === "OPEN" && String(body.stateReason ?? "").toUpperCase() === "REOPENED"
        return done ? { state: "terminal", outcome: "resolved", evidence: [String(body.url ?? `${wait.repository}#${wait.ref}`)] } : { state: "pending" }
      }
      case "release": {
        const { r, body } = await gh(["release", "view", wait.tag, "--repo", wait.repository, "--json", "isDraft,publishedAt,url"])
        if (!body) return /not found/i.test(r.stderr + r.stdout) ? { state: "pending" } : { state: "pending", error: tailOf(r) }
        return body.isDraft === false ? { state: "terminal", outcome: "resolved", evidence: [String(body.url ?? wait.tag)] } : { state: "pending" }
      }
      case "task": {
        const r = await run([bins.cleo, "show", wait.ref, "--field", "/data/task/status"])
        if (r.exit !== 0) return { state: "pending", error: tailOf(r) }
        const raw = r.stdout.trim()
        const status = String(json(raw) ?? raw).trim() as TaskStatus
        if (wait.awaits.includes(status)) return { state: "terminal", outcome: "resolved", evidence: [`task:${wait.ref}:${status}`] }
        if (status === "cancelled" || status === "archived") return { state: "terminal", outcome: "cancelled", evidence: [`task:${wait.ref}:${status}`] }
        return { state: "pending" }
      }
      case "review": {
        // CLEO reads a verdict per task criterion; the descriptor names the criterion as <task>#<AC>.
        const named = /^(T\d+)[#:./](AC\d+)$/i.exec(wait.acceptanceCriterion)
        if (!named) return unsupported(`review waits need acceptanceCriterion as <task>#<AC> (got ${wait.acceptanceCriterion})`)
        const r = await run([bins.cleo, "review", "check", wait.ref, "--task", named[1]!.toUpperCase(), "--ac", named[2]!.toUpperCase()])
        const evidence = [`review:${wait.repository}#${wait.ref}:${named[1]}#${named[2]}`]
        if (r.exit === 0) return { state: "terminal", outcome: "resolved", evidence }
        if (r.exit === 1 && /"unmet"|\bunmet\b/.test(r.stdout)) return wait.awaits === "any-verdict" ? { state: "terminal", outcome: "resolved", evidence } : { state: "terminal", outcome: "failed", evidence }
        return r.exit === 1 ? { state: "pending" } : { state: "pending", error: tailOf(r) }
      }
      case "decision": {
        // T455: the owner's answer, as cleo ask show gives it; anything else (no answer yet, an agent's answer) keeps waiting.
        const r = await run([bins.cleo, "ask", "show", wait.decisionId])
        const body = r.exit === 0 ? json(r.stdout) : undefined
        if (!body) return { state: "pending", ...(r.exit === 0 ? { error: "cleo ask show printed no JSON" } : r.exit === 4 ? {} : { error: tailOf(r) }) }
        const data = (body as { data?: Record<string, any> }).data ?? {}
        const option = typeof data.answer?.option === "string" ? data.answer.option : undefined
        if (!option || data.answeredBy !== "owner") return { state: "pending" }
        const note = typeof data.answer?.note === "string" ? data.answer.note : typeof data.note === "string" ? data.note : undefined
        const said = [`decision ${wait.decisionId} answered "${option}" by the owner`, ...(note ? [`note: ${note.slice(0, 500)}`] : [])]
        const lists = wait.onOption
        if (lists?.postpone?.includes(option)) return { state: "terminal", outcome: "cancelled", evidence: [`${POSTPONED}${said[0]}`, ...said.slice(1)] }
        const listed = !lists || (!lists.resolve && !lists.postpone) || lists.resolve?.includes(option)
        return { state: "terminal", outcome: "resolved", evidence: listed ? said : [...said, `"${option}" is in neither onOption list; taken as resolve`] }
      }
      case "mbx": {
        if (wait.awaits !== "ack") return unsupported("an mbx wait can only wait for an acknowledgement: the process that checks it holds no mailbox lease")
        const token = wait.receiptTokenKept ? receiptToken?.() : undefined
        if (!token) return { state: "terminal", outcome: "error", error: "the receipt token of this wait is gone from the goal's folder; register the wait again with the message's receipt token" }
        // The token never leaves this call: whatever AgentMBX prints (and may repeat) is read with it replaced.
        const redact = (text: string) => text.split(token).join("rt_…")
        const raw = await run([bins.mbx ?? "agentmbx", "receipts", wait.ref, "--token", token, "--json"])
        const r = { ...raw, stdout: redact(raw.stdout ?? ""), stderr: redact(raw.stderr ?? "") }
        const body = r.exit === 0 ? json(r.stdout) : undefined
        if (!body) {
          // A token AgentMBX does not know, or no longer knows, never turns valid: the wait ends with that reason instead of waiting for ever.
          const said = `${r.stdout}\n${r.stderr}`
          if (/receipt token|token cover|expired|unknown token/i.test(said)) return { state: "terminal", outcome: "error", error: `AgentMBX refused the receipt token: ${tailOf(r)}` }
          return { state: "pending", error: tailOf(r) }
        }
        const recipients = Array.isArray((body as { recipients?: unknown }).recipients) ? ((body as { recipients: Array<{ address?: string; truth?: string; state?: string }> }).recipients) : []
        const acked = recipients.filter((x) => (x.truth ?? x.state) === "acked").map((x) => String(x.address ?? "a recipient"))
        return acked.length ? { state: "terminal", outcome: "resolved", evidence: [`mbx ${wait.ref} acknowledged by ${acked.join(", ")}`] } : { state: "pending" }
      }
      default:
        return unsupported(`unknown wait kind ${String((wait as { kind?: unknown }).kind)}`)
    }
  } catch (error) {
    return { state: "pending", error: why(error).slice(0, 300) }
  }
}

/** Why the run no longer waits on (waitId, generation), or undefined when it still does. */
export function staleWait(run: RunState | undefined, waitId: string, generation: number, runId?: string): string | undefined {
  if (!run) return "the run could not be read"
  if (runId && run.runId !== runId) return `the goal now runs ${run.runId}`
  if (run.status !== "waiting") return `the run is ${run.status}`
  if (!isExternalWait(run.wait)) return "the run has no descriptor wait"
  if (run.wait.waitId !== waitId) return `the run waits on ${run.wait.waitId}`
  if (run.wait.generation !== generation) return `the wait is at generation ${run.wait.generation}`
  return undefined
}

const outcomeOf = (wait: GoalExternalWait, at: number, evaluation: Exclude<Evaluation, { state: "pending" | "identity" }> | { outcome: "expired" }): GoalWaitOutcome => {
  const base = { version: 1 as const, waitId: wait.waitId, generation: wait.generation, observedAt: at }
  const evidence = "evidence" in evaluation && evaluation.evidence?.length ? { evidence: evaluation.evidence } : {}
  if (evaluation.outcome === "failed") return { ...base, outcome: "failed", evidence: ("evidence" in evaluation && evaluation.evidence) || [] }
  if (evaluation.outcome === "error") return { ...base, ...evidence, outcome: "error", error: ("error" in evaluation && evaluation.error) || "error" }
  return { ...base, ...evidence, outcome: evaluation.outcome }
}

/** What a CLEO wait mirror answered: accepted (authoritative when CLEO really holds the wait), or refused by code. */
export type MirrorAnswer = { ok: true; authoritative: boolean } | { ok: false; code: string; reason: string; currentGeneration?: number }

/**
 * The seam to CLEO's own wait record (`cleo goal wait record|outcome|resume|cancel`, CLEO T15869). Consulted only for a wait
 * whose holder names a CLEO task: record on registration, outcome on a terminal (or superseded) observation, and resume
 * before the local compare-and-swap, whose E_WAIT_* refusal wins, and cancel when the goal is archived while it waits.
 * wait-checked lines stay local. Inert by default.
 */
export interface CleoWaitMirror {
  record(wait: GoalExternalWait): MirrorAnswer | Promise<MirrorAnswer>
  outcome(outcome: GoalWaitOutcome): MirrorAnswer | Promise<MirrorAnswer>
  resume(request: GoalWaitResumeRequest): MirrorAnswer | Promise<MirrorAnswer>
  /** CLEO keeps a terminal wait's outcome and refuses to abandon it without this owner-visible reason. */
  cancel(request: GoalWaitResumeRequest & { reason: string }): MirrorAnswer | Promise<MirrorAnswer>
  /** What CLEO holds for the wait now, read-only; undefined when it cannot say. Only recovery of a killed resume reads it. */
  show?(waitId: string): MirrorRecord | undefined | Promise<MirrorRecord | undefined>
}

/** CLEO's stored wait, as `cleo goal wait show` prints it; `status` is absent before CLEO T15955. */
export type MirrorRecord = { wait?: Partial<GoalExternalWait>; outcome?: Partial<GoalWaitOutcome>; status?: string }

const INERT: MirrorAnswer = { ok: true, authoritative: false }
export const noopMirror: CleoWaitMirror = { record: () => INERT, outcome: () => INERT, resume: () => INERT, cancel: () => INERT }

/** The CLI mirror: one `cleo goal wait ...` call per event, read from its LAFS envelope. */
export function cleoCliMirror(exec: WaitExec = runOrca, bin = "cleo"): CleoWaitMirror {
  const call = async (args: string[]): Promise<MirrorAnswer> => {
    const r = await exec([bin, "goal", "wait", ...args], EXEC_TIMEOUT_MS)
    const envelope = json(r.stdout.trim())
    if (r.exit === 0 && envelope?.success !== false) return { ok: true, authoritative: true }
    const error = envelope?.error ?? {}
    return { ok: false, code: String(error.code ?? "E_MIRROR"), reason: String(error.message ?? tailOf(r)), ...(Number.isInteger(error.details?.currentGeneration) ? { currentGeneration: error.details.currentGeneration } : {}) }
  }
  return {
    record: (wait) => call(["record", "--descriptor", JSON.stringify(wait)]),
    outcome: (outcome) => call(["outcome", "--outcome", JSON.stringify(outcome)]),
    resume: (request) => call(["resume", "--wait", request.waitId, "--generation", String(request.generation)]),
    cancel: (request) => call(["cancel", "--wait", request.waitId, "--generation", String(request.generation), "--reason", request.reason]),
    show: async (waitId) => {
      const r = await exec([bin, "goal", "wait", "show", waitId], EXEC_TIMEOUT_MS)
      const envelope = json(r.stdout.trim())
      return r.exit === 0 && envelope?.success === true && envelope.data ? (envelope.data as MirrorRecord) : undefined
    },
  }
}

/** The goal is archived (or closed) while it waits: tell CLEO's record its wait is cancelled. Only for a descriptor wait
 *  held for a CLEO task; a mirror failure is journalled, never fatal, and never blocks the archive. */
export async function cancelWaitMirror(ports: Pick<WaitPorts, "ledger">, mirror: CleoWaitMirror | undefined, run: Pick<RunState, "wait">, reason: string): Promise<void> {
  if (!isExternalWait(run.wait)) return
  const { waitId, generation } = run.wait
  await mirrorEvent(ports, mirror, run.wait, (m) => m.cancel({ version: 1, waitId, generation, reason }))
}

/** The mirror for this environment: the CLI one only under OCGOAL_CLEO_WAIT_MIRROR=1 and when this cleo has `goal wait`
 *  (its --help exits 0); otherwise the no-op. `probe` is for tests. */
export function mirrorFromEnv(env: Record<string, string | undefined>, probe: (argv: string[]) => number | null = (argv) => spawnSync(argv[0]!, argv.slice(1), { stdio: "ignore", timeout: 15_000 }).status): CleoWaitMirror {
  if (env.OCGOAL_CLEO_WAIT_MIRROR !== "1") return noopMirror
  const bin = waitBins(env).cleo
  return probe([bin, "goal", "wait", "--help"]) === 0 ? cleoCliMirror(runOrca, bin) : noopMirror
}

/** Tell the mirror, for a wait held for a CLEO task only; a mirror failure is journalled, never fatal. */
export async function mirrorEvent(ports: Pick<WaitPorts, "ledger">, mirror: CleoWaitMirror | undefined, wait: Pick<GoalExternalWait, "holder" | "waitId" | "generation">, send: (mirror: CleoWaitMirror) => MirrorAnswer | Promise<MirrorAnswer>): Promise<void> {
  if (!mirror || !wait.holder?.taskId) return
  try {
    const answer = await send(mirror)
    if (!answer.ok) ports.ledger({ type: "wait-mirror-refused", waitId: wait.waitId, generation: wait.generation, code: answer.code, reason: answer.reason })
  } catch (error) {
    ports.ledger({ type: "wait-mirror-refused", waitId: wait.waitId, generation: wait.generation, code: "E_MIRROR", reason: why(error).slice(0, 300) })
  }
}

/** A claim marker unrefreshed for this long is dead whatever its pid: three of the wait's longest intervals, and never
 *  less than nine external reads (each is bounded by EXEC_TIMEOUT_MS and preceded by a heartbeat). */
export const markerStaleMs = (wait: Pick<GoalExternalWait, "cadence">) => 3 * Math.max(wait.cadence.maxIntervalMs, 3 * EXEC_TIMEOUT_MS)

export type AwaitOptions = {
  ports: WaitPorts
  waitId: string
  generation: number
  exec?: WaitExec
  bins?: WaitBins
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /** Called once with the terminal outcome after its wait-resolved line. */
  resume?: (outcome: GoalWaitOutcome) => unknown
  pid?: number
  mirror?: CleoWaitMirror
}
export type AwaitResult =
  | { result: "resolved"; outcome: GoalWaitOutcome; waitId: string; generation: number; resumed?: unknown }
  | { result: "stopped"; reason: string; waitId: string; generation: number }
  | { result: "busy"; waitId: string; generation: number }

function successorWaitLine(ports: WaitPorts, successor: GoalExternalWait, previous: GoalExternalWait): LedgerInput {
  const registration = ports.lines().findLast((event) => event.type === "wait" && event.waitId === previous.waitId && event.generation === previous.generation)
  const inherited: Record<string, unknown> = { supersedes: previous.waitId }
  for (const key of ["source", "evaluator", "mirror"]) {
    if (registration?.[key] !== undefined) inherited[key] = registration[key]
  }
  return waitLine(successor, inherited)
}

/** The detached evaluator (and the OpenCode engine's): single-flight per (waitId, generation), polls with the cadence, journals
 *  each check, follows an identity change, and on a terminal outcome journals it and resumes once. Stops when the run, its wait,
 *  or the marker nonce it won changes. */
export async function awaitWait(options: AwaitOptions): Promise<AwaitResult> {
  const { ports } = options
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  let { waitId, generation } = options
  const first = ports.read()
  const runId = first?.runId
  const initial = staleWait(first, waitId, generation)
  if (initial || !runId) return { result: "stopped", reason: initial ?? "the run could not be read", waitId, generation }
  const dir = ports.evidenceDir(runId)
  const marker = () => `await-claim-${waitId}-${generation}`
  let nonce = ""
  const claim = (wait: GoalExternalWait) => {
    if (!claimMarker(dir, marker(), options.pid, markerStaleMs(wait))) return false
    const claimed = readMarker(join(dir, marker()))
    if (!claimed) return false
    nonce = claimed.id
    return true
  }
  const held = () => holdsMarker(dir, marker(), nonce)
  const claimLost = (): AwaitResult => ({ result: "stopped", reason: "evaluator claim was replaced", waitId, generation })
  if (!claim(first!.wait as GoalExternalWait)) return { result: "busy", waitId, generation }
  // T416: one check may make a hundred reads (containsCommit), so each read is a heartbeat too, and a replaced evaluator makes none.
  const exec: WaitExec = async (argv, timeoutMs) =>
    refreshMarker(dir, marker(), nonce) ? (options.exec ?? runOrca)(argv, timeoutMs) : { exit: null, stdout: "", stderr: "evaluator claim was replaced" }
  for (;;) {
    if (!refreshMarker(dir, marker(), nonce)) return claimLost()
    const run = ports.read()
    const stale = staleWait(run, waitId, generation, runId)
    if (stale) return { result: "stopped", reason: stale, waitId, generation }
    const wait = run!.wait as GoalExternalWait
    let t = now()
    let terminal: GoalWaitOutcome | undefined
    if (wait.expiresAt !== undefined && t >= wait.expiresAt) terminal = outcomeOf(wait, t, { outcome: "expired" })
    else if (wait.nextCheckAt > t) {
      // Wake at least every maxIntervalMs, so the heartbeat above keeps the claim marker fresh.
      await sleep(Math.min(wait.nextCheckAt, wait.expiresAt ?? Number.POSITIVE_INFINITY, t + wait.cadence.maxIntervalMs) - t)
      continue
    }
    const evaluation = terminal ? undefined : await evaluateWait(wait, exec, options.bins, t, () => (ports.goalDir ? readToken(receiptTokenPath(ports.goalDir(), wait.waitId)) : undefined))
    if (!held()) return claimLost()
    const fresh = ports.read()
    const moved = staleWait(fresh, waitId, generation, runId)
    if (moved) return { result: "stopped", reason: moved, waitId, generation }
    const live = fresh!.wait as GoalExternalWait
    t = now()
    if (evaluation) {
      live.checks += 1
      live.lastCheckedAt = t
    }
    if (evaluation?.state === "terminal") terminal = outcomeOf(live, t, evaluation)
    else if (evaluation?.state === "identity") {
      if (live.onIdentityChange === "fail") terminal = outcomeOf(live, t, { state: "terminal", outcome: "error", error: `target identity changed: headSha ${evaluation.was} -> ${evaluation.headSha}` })
      else {
        const successor = { ...live, waitId: newWaitId(t), generation: live.generation + 1, headSha: evaluation.headSha, supersedesWaitId: live.waitId, createdAt: t, checks: 0, nextCheckAt: t } as GoalExternalWait
        for (const key of ["lastCheckedAt", "lastError", ...(successor.kind === "ci" ? ["runId"] : [])]) delete (successor as unknown as Record<string, unknown>)[key]
        const superseded: GoalWaitOutcome = { version: 1, waitId: live.waitId, generation: live.generation, observedAt: t, outcome: "superseded", successorWaitId: successor.waitId, evidence: [`headSha ${evaluation.was} -> ${evaluation.headSha}`] }
        fresh!.wait = successor
        fresh!.waitGeneration = successor.generation
        if (!held()) return claimLost()
        if (!ports.write(fresh!, [{ type: "wait-resolved", waitId: live.waitId, generation: live.generation, outcome: superseded }, successorWaitLine(ports, successor, live)])) continue
        await mirrorEvent(ports, options.mirror, live, (m) => m.outcome(superseded))
        await mirrorEvent(ports, options.mirror, successor, (m) => m.record(successor))
        if (!held()) return claimLost()
        waitId = successor.waitId
        generation = successor.generation
        if (!claim(successor)) return { result: "busy", waitId, generation }
        continue
      }
    } else if (evaluation) {
      if (evaluation.error) live.lastError = evaluation.error
      else delete live.lastError
      if (live.maxChecks !== undefined && live.checks >= live.maxChecks) terminal = outcomeOf(live, t, { outcome: "expired" })
      else live.nextCheckAt = t + nextDelay(live.cadence, live.checks)
    }
    if (!terminal) {
      if (!held()) return claimLost()
      ports.write(fresh!, [{ type: "wait-checked", waitId, generation, checks: live.checks, lastCheckedAt: live.lastCheckedAt, nextCheckAt: live.nextCheckAt, ...(live.lastError ? { lastError: live.lastError } : {}) }])
      continue
    }
    if (!held()) return claimLost()
    if (!ports.write(fresh!, [{ type: "wait-resolved", waitId, generation, outcome: terminal }])) continue
    await mirrorEvent(ports, options.mirror, live, (m) => m.outcome(terminal!))
    if (!held()) return claimLost()
    const resumed = options.resume ? await options.resume(terminal) : undefined
    return { result: "resolved", outcome: terminal, waitId, generation, ...(options.resume ? { resumed } : {}) }
  }
}

/** The latest journalled terminal outcome of (waitId, generation), if any. */
export function resolvedOutcome(lines: readonly LedgerEvent[], waitId: string, generation: number): GoalWaitOutcome | undefined {
  const line = lines.findLast((e) => e.type === "wait-resolved" && e.waitId === waitId && e.generation === generation)
  return line?.outcome as GoalWaitOutcome | undefined
}

/** Whether `outcome` is a terminal outcome of (waitId, generation) a resume may act on. */
export function isTerminalOutcome(outcome: unknown, waitId: string, generation: number): outcome is GoalWaitOutcome {
  const o = outcome as { [key: string]: unknown } | undefined
  return !!o && typeof o === "object" && o.version === 1 && o.waitId === waitId && o.generation === generation && Number.isFinite(o.observedAt) &&
    typeof o.outcome === "string" && TERMINAL_OUTCOMES.has(o.outcome) && (o.outcome !== "error" || typeof o.error === "string") &&
    (o.outcome !== "failed" || (Array.isArray(o.evidence) && o.evidence.every((e) => typeof e === "string")))
}

export type ResumeResult =
  | { ok: true; run: RunState; wait: GoalExternalWait; outcome: GoalWaitOutcome }
  | ({ ok: false; reason: string } & GoalWaitResumeRefusal)

/** An earlier resume of this run, wait and generation that asked CLEO and never recorded the answer: its process died. */
function openAttempt(lines: readonly LedgerEvent[], run: Pick<RunState, "runId" | "turn">, waitId: string, generation: number): boolean {
  const closed = new Set(lines.filter((e) => e.type === "wait-resume-refused").map((e) => e.attempt))
  return lines.some((e) => e.type === "wait-resuming" && e.runId === run.runId && e.turn === run.turn && e.waitId === waitId && e.generation === generation && !closed.has(e.attempt))
}

/** Whether CLEO's record is exactly this wait, resumed once, for this holder and outcome. A generation alone proves nothing. */
function resumedForUs(held: MirrorRecord | undefined, wait: GoalExternalWait, outcome: GoalWaitOutcome): boolean {
  const { holder } = wait
  const theirs = held?.wait?.holder
  return (
    held?.wait?.waitId === wait.waitId && held.wait.generation === wait.generation + 1 && (held.status === undefined || held.status === "resumed") &&
    theirs?.goalSlug === holder.goalSlug && theirs.runId === holder.runId && theirs.taskId === holder.taskId &&
    isTerminalOutcome(held.outcome, wait.waitId, wait.generation) && held.outcome.outcome === outcome.outcome && held.outcome.observedAt === outcome.observedAt
  )
}

/** How old a resume marker with no other process's pid (0.14.8's empty ones, or our own pid reused) must be to be a dead one's. */
const RESUME_MARKER_STALE_MS = 60_000

/** Whether another process's resume of (waitId, generation) is journalled. Only its wait-resumed line proves it: a later generation
 *  alone does not (a take-over, a successor wait or a cleared wait raise it too). The winner writes the run before that line, so
 *  when the run has moved past this generation, look again a few times briefly; `checked` skips the first look already done. */
async function resumedBySomebody(ports: WaitPorts, run: RunState | undefined, waitId: string, generation: number, checked = false): Promise<boolean> {
  const journalled = () => ports.lines().some((e) => e.type === "wait-resumed" && e.waitId === waitId && e.generation === generation)
  if (!checked && journalled()) return true
  if (!run || waitGeneration(run) <= generation) return false
  for (let look = 0; look < 5; look++) {
    await new Promise((done) => setTimeout(done, 20))
    if (journalled()) return true
  }
  return false
}

/** The compare-and-swap resume. Refused with E_WAIT_ALREADY_RESUMED once a resume of (runId, turn, waitId, generation) was
 *  claimed, E_WAIT_STALE_GENERATION when the run does not wait on that wait at that generation, E_WAIT_NOT_TERMINAL without
 *  a terminal outcome (given, or journalled by the evaluator). The winner bumps the generation, clears the wait, sets the
 *  run running and writes wait-resumed. A wait held for a CLEO task asks the mirror first: its E_WAIT_* refusal wins, unless
 *  this run asked before, died before recording the answer, and CLEO's record is that very resume (T422). The local
 *  compare-and-swap still picks one winner, so a recovery that races a live process never resumes twice. */
export async function resumeWait(ports: WaitPorts, request: { waitId: string; generation: number; outcome?: unknown; mirror?: CleoWaitMirror }, now = Date.now()): Promise<ResumeResult> {
  const { waitId, generation } = request
  const run = ports.read()
  const current = run ? waitGeneration(run) : 0
  const refuse = (code: GoalWaitResumeRefusal["code"], reason: string, currentGeneration = current): ResumeResult => ({ ok: false, code, currentGeneration, reason })
  const lines = ports.lines()
  const marker = run ? `wait-resume-${run.turn}-${waitId}-${generation}` : ""
  const stale = staleWait(run, waitId, generation)
  // While the run still waits, a marker is a claim in progress or a dead process's, judged by claimMarker below.
  if (lines.some((e) => e.type === "wait-resumed" && e.waitId === waitId && e.generation === generation) || (stale && run && existsSync(join(ports.evidenceDir(run.runId), marker))))
    return refuse("E_WAIT_ALREADY_RESUMED", `wait ${waitId} generation ${generation} was already resumed`)
  // The ledger was searched just above; a winner whose line still lags gets a short second look.
  if (stale) return (await resumedBySomebody(ports, run, waitId, generation, true)) ? refuse("E_WAIT_ALREADY_RESUMED", `wait ${waitId} generation ${generation} was already resumed`) : refuse("E_WAIT_STALE_GENERATION", stale)
  // Judged before CLEO is asked: CLEO's resume cannot be taken back.
  const outcome = request.outcome ?? resolvedOutcome(lines, waitId, generation)
  if (!isTerminalOutcome(outcome, waitId, generation))
    return refuse("E_WAIT_NOT_TERMINAL", outcome ? `the outcome is not a terminal outcome of ${waitId} generation ${generation}` : `no terminal outcome is recorded for ${waitId} generation ${generation}`)
  const held = run!.wait as GoalExternalWait
  if (request.mirror && held.holder?.taskId) {
    const { mirror } = request
    const interrupted = openAttempt(lines, run!, waitId, generation)
    // Journalled first, so a process killed after CLEO answers leaves proof that the resume was this run's.
    const attempt = crypto.randomUUID()
    ports.ledger({ type: "wait-resuming", runId: run!.runId, turn: run!.turn, waitId, generation, attempt })
    let answer: MirrorAnswer
    try {
      answer = await request.mirror.resume({ version: 1, waitId, generation })
    } catch (error) {
      answer = { ok: false, code: "E_MIRROR", reason: why(error) }
    }
    if (!answer.ok && answer.code.startsWith("E_WAIT_")) {
      const ours = interrupted && resumedForUs(await (async () => mirror.show?.(waitId))().catch(() => undefined), held, outcome)
      if (!ours) {
        ports.ledger({ type: "wait-resume-refused", waitId, generation, attempt, reason: `CLEO refused the resume: ${answer.reason}` })
        return refuse(answer.code as GoalWaitResumeRefusal["code"], `CLEO refused the resume: ${answer.reason}`, answer.currentGeneration ?? current)
      }
      ports.ledger({ type: "wait-resume-recovered", waitId, generation, attempt })
    } else if (!answer.ok) ports.ledger({ type: "wait-mirror-refused", waitId, generation, code: answer.code, reason: answer.reason })
    // The mirror's await yielded: the run may have moved meanwhile.
    const after = ports.read()
    const moved = staleWait(after, waitId, generation, run!.runId)
    if (moved) return (await resumedBySomebody(ports, after, waitId, generation)) ? refuse("E_WAIT_ALREADY_RESUMED", `wait ${waitId} generation ${generation} was already resumed`) : refuse("E_WAIT_STALE_GENERATION", moved)
  }
  // Claim, write, and on a lost revision fence release the claim (a stranded marker would refuse every later resume) and
  // retry once against a fresh read: a run still waiting on this wait at this generation lost the revision only to a
  // concurrent writer (the evaluator's wait-checked line), so the resume is redone; anything else is stale.
  const dir = ports.evidenceDir(run!.runId)
  let target = run!
  let won = false
  // A killed process's marker is taken over; another live process's never is, however old, because it may only be slow.
  if (!claimMarker(dir, marker, process.pid, RESUME_MARKER_STALE_MS, true)) return refuse("E_WAIT_ALREADY_RESUMED", `another process is resuming wait ${waitId} generation ${generation}`, generation + 1)
  try {
    for (let attempt = 0; ; attempt++) {
      const wait = target.wait as GoalExternalWait
      target.waitGeneration = generation + 1
      // T459: nobody works yet when a rest ends on a Stop harness without a driver.
      if ((restsOnBlocker(target) || restsOnOrder(target)) && !target.driver && !opencodeDriven(target, lines)) target.unattended = true
      target.wait = undefined
      // T455: the owner postponed the work: the goal stays open and idle, paused as the owner's, and nothing runs it again.
      const postponed = wait.kind === "decision" && outcome.outcome === "cancelled" && outcome.evidence?.[0]?.startsWith(POSTPONED)
      if (postponed) setStatus(target, "paused", `${outcome.evidence![0]} (wait ${waitId}); the owner resumes it when the time has come`, now)
      else setStatus(target, "running", `wait ${waitId} ${outcome.outcome}`, now)
      target.activity = undefined
      won = ports.write(target, [{ type: "wait-resumed", waitId, generation, outcome }])
      if (won) return { ok: true, run: target, wait, outcome }
      const fresh = ports.read()
      const moved = staleWait(fresh, waitId, generation, run!.runId) ?? (fresh!.turn !== run!.turn ? `the run moved to turn ${fresh!.turn}` : undefined)
      if (attempt > 0 || moved) {
        // Another process resumed this very wait between our read and our write: it was resumed, not made stale.
        if (await resumedBySomebody(ports, fresh, waitId, generation)) return refuse("E_WAIT_ALREADY_RESUMED", `wait ${waitId} generation ${generation} was already resumed`, fresh ? waitGeneration(fresh) : current)
        const reason = moved ?? "run.json changed underneath the resume twice"
        ports.ledger({ type: "wait-resume-refused", waitId, generation, reason })
        return refuse("E_WAIT_STALE_GENERATION", `${reason}; nothing was resumed`, fresh ? waitGeneration(fresh) : current)
      }
      target = fresh!
    }
  } finally {
    if (!won) rmQuiet(join(dir, marker))
  }
}

/** A short name for what a wait observes. */
export function waitTarget(wait: GoalExternalWait): string {
  switch (wait.kind) {
    case "timer": return `until ${new Date(wait.until).toISOString()}`
    case "ci": return `${wait.repository} ${wait.workflow} @ ${wait.headSha.slice(0, 12)}`
    case "check": return `${wait.repository} ${wait.checkName} @ ${wait.headSha.slice(0, 12)}`
    case "pr": case "issue": return `${wait.repository}#${wait.ref}`
    case "review": return `${wait.repository}#${wait.ref} ${wait.acceptanceCriterion}`
    case "release": return `${wait.repository} ${wait.tag}`
    case "decision": return wait.decisionId
    case "task": case "mbx": return wait.ref
    default: return "?"
  }
}

/** The continuation text a resumed run is given: what it waited on and how it ended. */
export function resumeNote(wait: GoalExternalWait, outcome: GoalWaitOutcome): string {
  const detail = outcome.outcome === "error" ? `: ${outcome.error}` : outcome.evidence?.length ? ` (${outcome.evidence.slice(0, 3).join("; ")})` : ""
  return `◎ The goal's ${wait.kind} wait on ${waitTarget(wait)} ended: ${outcome.outcome}${detail}. The wait is cleared; continue the goal from here${outcome.outcome === "resolved" ? "" : " and handle this outcome"}.`
}

/** Continue a resumed run once: through its Orca driver terminal (the drive reporter types the note), or by the OpenCode
 *  engine (in-process, or when it next loads the run); a Stop harness without a driver continues on its next prompt. */
export function continueAfterResume(input: { store: Store; root: string; run: RunState; wait: GoalExternalWait; outcome: GoalWaitOutcome; env?: Record<string, string | undefined>; drive?: Drive }): { via: "drive"; pid?: number; error?: string } | { via: "opencode" | "none" } {
  const { store, run, wait, outcome } = input
  // T455: a postponed goal is not continued: it waits for the owner.
  if (run.status !== "running") return { via: "none" }
  if (run.driver) {
    const prompt = resumeNote(wait, outcome)
    let promptFile: string
    try {
      promptFile = store.evidence(run.slug, run.runId, `wait-resume-${wait.waitId}-${wait.generation}`, { turn: run.turn, tail: "continue", prompt })
    } catch (error) {
      store.ledger(run.slug, { type: "drive-failed", turn: run.turn, error: `the wait-resume prompt could not be written (${why(error)})`, source: "wait-resume" })
      return { via: "drive", error: why(error) }
    }
    store.ledger(run.slug, { type: "driving", driver: run.driver.kind, terminal: run.driver.terminal, turn: run.turn, tail: "continue", chars: prompt.length, waitId: wait.waitId, source: "wait-resume" })
    const started = (input.drive ?? spawnDrive(input.env ?? process.env))({ root: input.root, slug: run.slug, runId: run.runId, turn: run.turn, terminal: run.driver.terminal, promptFile })
    if (!started.ok) {
      store.ledger(run.slug, { type: "drive-failed", turn: run.turn, error: started.error, source: "wait-resume" })
      return { via: "drive", error: started.error }
    }
    return { via: "drive", pid: started.pid }
  }
  return { via: opencodeDriven(run, run.harness ? [] : store.recent(run.slug, 500)) ? "opencode" : "none" }
}

/** `cleo-goal await <slug> --wait <id> --generation <n>` started detached. */
export const spawnAwait = (root: string, slug: string, wait: Pick<GoalExternalWait, "waitId" | "generation">, env: Record<string, string | undefined>, options: { execPath?: string; entry?: string } = {}) =>
  spawnOcg(["await", slug, "--wait", wait.waitId, "--generation", String(wait.generation)], root, env, options)

/** The live evaluator process recorded by its single-flight marker, or that no live evaluator exists. */
export type WaitEvaluatorStatus = { pid: number | null; live: boolean }

/** Read evaluator liveness without changing the wait or its marker. A reused PID is not enough without a fresh heartbeat. */
export function waitEvaluatorStatus(dir: string, wait: Pick<GoalExternalWait, "waitId" | "generation" | "cadence">): WaitEvaluatorStatus {
  const marker = readMarker(join(dir, `await-claim-${wait.waitId}-${wait.generation}`))
  const pid = marker?.pid ?? null
  const fresh = marker !== undefined && Date.now() - marker.mtimeMs <= markerStaleMs(wait)
  return { pid, live: fresh && pid !== null && alive(pid) }
}

/** One wait inspected by {@link reviveWaits}. */
export type WaitRevival = {
  slug: string
  waitId: string
  generation: number
  result: "started" | "live" | "skipped" | "failed"
  reason: string
  pid?: number
}

function recordedMirror(registration: LedgerEvent | undefined): boolean | undefined {
  return registration?.mirror === true ? true : registration?.mirror === false ? false : undefined
}

function detachedWaitRegistration(lines: readonly LedgerEvent[], dir: string, wait: GoalExternalWait): { detached: boolean; mirror?: boolean; reason?: string } {
  let current = wait
  const seen = new Set<string>()
  for (;;) {
    if (seen.has(current.waitId)) return { detached: false, mirror: false, reason: "supersession-cycle" }
    seen.add(current.waitId)
    const registration = lines.findLast((event) => event.type === "wait" && event.waitId === current.waitId && event.generation === current.generation)
    if (registration?.evaluator === "none") return { detached: false, mirror: recordedMirror(registration), reason: "no-await" }
    if (registration?.evaluator === "detached") return { detached: true, mirror: recordedMirror(registration) }
    if (registration?.source === "ocg-wait") {
      const detached = existsSync(join(dir, `await-claim-${current.waitId}-${current.generation}`))
      return { detached, mirror: recordedMirror(registration), ...(detached ? {} : { reason: "legacy-no-await" }) }
    }
    const previous = (current as { supersedesWaitId?: string }).supersedesWaitId ?? registration?.supersedes
    if (typeof previous !== "string" || current.generation <= 1) return { detached: false, mirror: false, reason: "not-a-detached-evaluator" }
    current = { ...current, waitId: previous, generation: current.generation - 1 }
  }
}

/** Restart only detached evaluators whose marker is absent, dead or stale. OpenCode engine waits and explicit opt-outs stay untouched. */
export function reviveWaits(store: Store, env: Record<string, string | undefined>, options: { spawn?: typeof spawnAwait } = {}): WaitRevival[] {
  const spawn = options.spawn ?? spawnAwait
  const results: WaitRevival[] = []
  for (const slug of store.slugs()) {
    try {
      const run = store.readRun(slug, { fresh: true })
      if (!run || run.status !== "waiting" || !isExternalWait(run.wait) || run.wait.evaluation !== "host") continue
      const wait = run.wait
      const base = { slug, waitId: wait.waitId, generation: wait.generation }
      const dir = storePorts(store, slug).evidenceDir(run.runId)
      const status = waitEvaluatorStatus(dir, wait)
      if (status.live) {
        results.push({ ...base, result: "live", reason: "evaluator-is-live", ...(status.pid !== null ? { pid: status.pid } : {}) })
        continue
      }
      const registration = detachedWaitRegistration(store.all(slug), dir, wait)
      if (!registration.detached) {
        results.push({ ...base, result: "skipped", reason: registration.reason ?? "not-a-detached-evaluator" })
        continue
      }
      const childEnv = { ...env }
      delete childEnv.CLEO_GOAL_TICK_DEADLINE_MS
      delete childEnv.CLEO_HOOK_PROVIDER
      if (registration.mirror === true) childEnv.OCGOAL_CLEO_WAIT_MIRROR = "1"
      else if (registration.mirror === false) delete childEnv.OCGOAL_CLEO_WAIT_MIRROR
      const started = spawn(store.root, slug, wait, childEnv)
      results.push(started.ok
        ? { ...base, result: "started", reason: "evaluator-was-not-live", pid: started.pid }
        : { ...base, result: "failed", reason: started.error })
    } catch (error) {
      results.push({ slug, waitId: "unknown", generation: 0, result: "failed", reason: why(error) })
    }
  }
  return results
}

/** What status shows of a descriptor wait. */
export type WaitSummary = {
  waitId: string
  generation: number
  kind: string
  target: string
  awaits: string | null
  reason: string
  evaluation: "host" | "model"
  createdAt: number
  nextCheckAt: number
  checks: number
  lastCheckedAt: number | null
  lastError: string | null
  expiresAt: number | null
}

export function waitSummary(wait: GoalExternalWait): WaitSummary {
  const awaits = (wait as { awaits?: unknown }).awaits
  return {
    waitId: wait.waitId,
    generation: wait.generation,
    kind: wait.kind,
    target: waitTarget(wait),
    awaits: Array.isArray(awaits) ? awaits.join(",") : typeof awaits === "string" ? awaits : null,
    reason: wait.reason,
    evaluation: wait.evaluation,
    createdAt: wait.createdAt,
    nextCheckAt: wait.nextCheckAt,
    checks: wait.checks,
    lastCheckedAt: wait.lastCheckedAt ?? null,
    lastError: wait.lastError ?? null,
    expiresAt: wait.expiresAt ?? null,
  }
}

/** A host-evaluated wait nobody is checking: its last check is older than 2 × maxIntervalMs, or (never checked) it is
 *  2 × minIntervalMs past its first due check (for a timer, past its instant). */
export type WaitStall = { waitId: string; generation: number; since: number; note: string; remedy: string }

export function waitStallOf(run: Pick<RunState, "slug" | "status" | "wait">, now = Date.now()): WaitStall | undefined {
  const wait = run.wait
  if (run.status !== "waiting" || !isExternalWait(wait) || wait.evaluation !== "host") return undefined
  const due = wait.lastCheckedAt !== undefined
    ? wait.lastCheckedAt + 2 * wait.cadence.maxIntervalMs
    : Math.max(wait.createdAt, wait.nextCheckAt, waitUntil(wait) ?? 0) + 2 * wait.cadence.minIntervalMs
  if (now <= due) return undefined
  const since = wait.lastCheckedAt ?? wait.createdAt
  const remedy = `cleo-goal await ${run.slug} --wait ${wait.waitId} --generation ${wait.generation}`
  return {
    waitId: wait.waitId,
    generation: wait.generation,
    since,
    note: `no evaluator has checked the ${wait.kind} wait on ${waitTarget(wait)} ${wait.lastCheckedAt !== undefined ? `since ${Math.floor((now - wait.lastCheckedAt) / 60_000)} min ago` : "yet"}; restart one: ${remedy}`,
    remedy,
  }
}
