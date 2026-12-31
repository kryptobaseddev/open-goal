// The one goal start (no Bun, OpenCode or ctx) shared by the in-process engine and the bin, same checks in the same order,
// and nothing journaled as started until the run's row is on disk. Admission, in order: slug shape; one live goal per
// session and one live run per goal (memory and disk); the locked contract; kickoff triage; harness needs; the supersedes
// pointer; the workspace; rehearsal of every command check; the lock re-check; the run; last, supersession (which
// re-checks its predecessor before writing). Every admission refusal precedes supersession, so a refused start leaves the
// project as found. Accepted limit: commitStart can still refuse after a predecessor was archived (a live run found, or a
// refused write, just before the row). The in-process engine keeps its richer kickoff (workstreams, handoff, CLEO, prompt).
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { contractProvider } from "../contract/provider"
import { settleWaits } from "../contract/step-order"
import type { Contract } from "../contract/types"
import { fingerprint, headCommit, topLevel } from "../util/git"
import { runId } from "../util/ids"
import { runShell } from "../util/shell"
import { runHostCheck } from "../verify/pipeline"
import { missingCapabilities, unsupportedCapability } from "./capabilities"
import type { HarnessAdapter } from "./harness"
import { decideInterviewMode } from "./interview"
import { kickoffTriage, triageRefusal } from "./kickoff-admission"
import type { TriageTarget } from "./kickoff-triage"
import type { LaunchRequest } from "./launches"
import { projectInventory } from "./inventory"
import { loadContract, type ContractCache } from "./locked-contract"
import { continuedRun, resolveParentRun } from "./parent-run"
import { heldSteps } from "./prerequisites"
import { initialRun, isTerminal, setStatus, type ParentRun, type RunState, type StartProvenance } from "./state"
import type { LedgerInput, Store } from "./store"

/**
 * Who asked for the start. It is recorded on the run's first ledger line and
 * audited, not enforced: the runtime's bin cannot tell an owner's terminal from
 * a worker's shell, and `cleo goal start`, where standing is known, is the
 * surface that refuses a worker (design note O1).
 */
export type StartActor = { sessionID?: string; agent?: string }

export type StartSurface = "command" | "tool" | "cleo"

/** What the caller brings to a start: the project, the runs it holds, and the store. */
export type StartPorts = {
  /** The project root. The goal folders live here; a contract may bind a workspace below it. */
  root: string
  /** The live runs the caller holds, by session. Read only here: a superseded predecessor is dropped by the caller, through the hook. */
  runs: ReadonlyMap<string, RunState>
  store: Store
  /** The engine's per-slug contract cache, passed by reference. */
  cache: ContractCache
  /**
   * Parity only: the in-process engine's pending launch requests, so the kickoff
   * triage of a direct start reads the same inventory goal_prepare_launch does.
   * The runtime's bin keeps no launch store and passes none; admission is
   * otherwise identical without it.
   */
  launches?: () => LaunchRequest[]
  /** T214: records that the engine witnessed the run a commit writes, so who launched it and who works it is the engine's own record from the first moment of the run. */
  witness?: (state: RunState) => void
  /** T264: writes the run's delegation host record (start commit, origin, prefix; src/engine/attribution-store.ts writeStartRecord) once its row is written, so a delegated act can be judged on a run either caller started. */
  hostRecord?: (state: RunState, exec: string) => void
  /** T398: every running goal on the machine the parent session drives (parent-run.ts runsDrivenInLineage), for a parent whose goal is not in this project; absent: none. */
  parentRuns?: (parentSessionID: string) => RunState[]
}

export type StartRequest = {
  slug: string
  /** The session that will do the work: the harness's own id for it. */
  sessionID: string
  /** T263: the launching lead's session, when CLEO_SESSION_ID or --parent names one, so the lead keeps parent standing. */
  parentSessionID?: string
  /** T398: --parent-run, checked here after the rehearsal (E_PARENT_RUN when it is not a running goal the parent drives); absent: inherited or resolved. Kept only with a parent session. */
  parentRunId?: string
  /** T398 (R1): set by `ocg start` (cli/ocg.ts): a bin start never inherits the goal's previous run's lead run (parent-run.ts continuedRun); it always resolves fresh. */
  bin?: true
  source: StartSurface
  adapter: Pick<HarnessAdapter, "capabilities" | "identity" | "driver" | "continuationError">
  actor?: StartActor
  /** T277: who started it, for whom, under which delegation, from where; recorded on the run and its start line. */
  provenance?: StartProvenance
  /** The lock a launch review showed the owner; a contract changed since then refuses the start. */
  expectedLock?: string
  /** T439: live goals with the same words this start may run beside, each named. */
  alongside?: readonly string[]
  /** The owner's explicit acknowledgement that a live predecessor is superseded. */
  acknowledgeSupersede?: boolean
  /** Called when a live predecessor the caller holds was superseded, so the caller drops it. */
  onPredecessorSuperseded?: (predecessor: RunState) => void
  /** Whether the caller is going away (a host reload); a start never completes then. */
  interrupted?: () => boolean
  /** Rehearsal progress, for a surface that shows it. */
  onProgress?: (progress: StartProgress) => void
  shell?: typeof runShell
  now?: () => number
}

export type RehearsalRow = { id: string; pass: boolean; unrunnable: boolean; ms: number; detail: string }

/** Where the rehearsal is, in the shape the in-process engine's launch activity takes. */
export type StartProgress = { phase: "rehearsal" | "check"; since: number; detail: string; checkId?: string; completed: number; total: number }

/** A start admitted, not yet written. */
export type StartAdmitted = {
  ok: true
  contract: Contract
  lock: string
  text: string
  /** Where checks run: the project root, or the contract's workspace. */
  exec: string
  state: RunState
  rehearsal: RehearsalRow[]
  /** T439: unfinished goals that are alike and do not block this one. */
  similar: TriageTarget[]
}

/** Stable code per refusal kind, so a caller that cannot read prose (`ocg start --json`) can branch on it; never derived from the reason text. */
export type StartRefusalCode =
  | "E_SLUG"
  | "E_SESSION_BUSY"
  | "E_GOAL_LIVE"
  | "E_CONTRACT"
  | "E_LOCK"
  | "E_TRIAGE"
  | "E_CAPABILITY"
  | "E_SUPERSEDES"
  | "E_WORKSPACE"
  | "E_REHEARSAL"
  | "E_INTERRUPTED"
  | "E_WRITE_REFUSED"
  | "E_PARENT_RUN"

export type StartRefused = {
  ok: false
  code: StartRefusalCode
  reason: string
  /** A live predecessor needs the owner's acknowledgement; the caller asks, in its own way. */
  supersedeAck?: { predecessor: string; status: string }
}

/** The shape of a goal's id: a path can never be one. */
export const SLUG_SHAPE = /^[a-z0-9][a-z0-9-]*$/

/** The real path, or the path itself when it does not resolve. */
export const canonical = (p: string) => {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

/** Whether a rehearsal's failure is the shell's own (exit 126/127, or a shell diagnostic), never a tool's stderr. */
const unrunnableSignature = (result: { raw?: unknown }): { unrunnable: boolean; exit: number | undefined; stderr: string } => {
  const last = Array.isArray(result.raw) ? (result.raw as unknown[]).at(-1) as { exit?: number; stderr?: string } | undefined : undefined
  const unrunnable = Number(last?.exit) === 126 || Number(last?.exit) === 127 || /\b(zsh|bash|sh|dash):(\d+:)?\s.*(permission denied|command not found|no such file or directory)/i.test(String(last?.stderr ?? ""))
  return { unrunnable, exit: last?.exit, stderr: String(last?.stderr ?? "") }
}

/**
 * Admit a start: every check the host applies, in its order, before a run
 * exists. Refusals are the host's own words. Every refusal here comes before
 * the one step that does work, superseding a predecessor, which is the last
 * step and re-checks the predecessor first. commitStart's own refusals come
 * after it.
 * @returns The admitted start, or the refusal.
 */
export async function admitStart(ports: StartPorts, request: StartRequest): Promise<StartAdmitted | StartRefused> {
  const { slug, sessionID, store, runs } = { ...request, store: ports.store, runs: ports.runs }
  const refuse = (code: StartRefusalCode, reason: string, supersedeAck?: StartRefused["supersedeAck"]): StartRefused => ({ ok: false, code, reason, ...(supersedeAck ? { supersedeAck } : {}) })
  // The id is a path segment of the goal folder and every ledger/evidence path, so it is checked before the store is touched.
  if (!SLUG_SHAPE.test(slug)) return refuse("E_SLUG", `Refused: "${slug}" is not a goal id. Use lower-case letters, digits and dashes, starting with a letter or a digit.`)
  // One live goal per session, and one live run per goal, both in what the caller holds and on disk.
  const current = runs.get(sessionID)
  if (current && !isTerminal(current.status))
    return refuse(
      "E_SESSION_BUSY",
      current.slug === slug
        ? `Launch refused: the existing run ${current.runId} for "${current.slug}" is ${current.status}; no new run was started and the existing run is unchanged. Continue or manage that goal in the Composer; do not abort it just to retry launch.`
        : `Launch refused: this session owns "${current.slug}" (${current.status}); that run is unchanged. Manage it or request a fresh-session launch for "${slug}" rather than aborting a working goal.`,
    )
  const live = (slug: string): RunState | undefined => {
    for (const run of runs.values()) if (run.slug === slug && !isTerminal(run.status)) return run
    const disk = store.readRun(slug)
    return disk && !isTerminal(disk.status) ? disk : undefined
  }
  for (const other of store.slugs()) {
    const onDisk = store.readRun(other)
    // a run this session started through the other caller, which the caller's own records do not show
    if (onDisk && !isTerminal(onDisk.status) && onDisk.sessionID === sessionID && onDisk !== current)
      return refuse("E_SESSION_BUSY", `Launch refused: this session already owns "${onDisk.slug}" (${onDisk.status}), a run started outside this engine; no new run was started and that run is unchanged.`)
  }
  const elsewhere = live(slug)
  // Callers read the result by prefix (`Goal "` means a run was created), so a refusal begins with `Refused`.
  if (elsewhere && elsewhere.sessionID !== sessionID) return refuse("E_GOAL_LIVE", `Refused: goal "${slug}" is already ${elsewhere.status} in another session (${elsewhere.sessionID}).`)
  const loaded = loadContract(store, ports.cache, slug)
  if ("error" in loaded) return refuse("E_CONTRACT", loaded.error)
  const { contract, lock, text } = loaded
  if (request.expectedLock && lock !== request.expectedLock) return refuse("E_LOCK", "Refused: contract changed after launch review; review the new locked bytes before starting.")
  // The inventory triage that gates goal_prepare_launch gates every direct start; a supersedes pointer excludes its predecessor, and only a live goal with the same words blocks (T439).
  const assessment = kickoffTriage(projectInventory(store, runs.values(), ports.launches ? { launches: ports.launches() } : {}), slug, contract, { named: true, ...(request.alongside ? { alongside: request.alongside } : {}) })
  store.ledger(slug, { type: "kickoff-triage", surface: `start:${request.source}`, decision: assessment.decision, mode: decideInterviewMode({ triage: assessment }).mode, sessionID, ...(assessment.targets.length ? { targets: assessment.targets } : {}), ...(assessment.similar ? { similar: assessment.similar } : {}), ...(request.alongside?.length ? { alongside: request.alongside } : {}) })
  if (assessment.decision !== "new")
    return refuse("E_TRIAGE", `${triageRefusal(assessment)}${request.bin ? ` To run it beside ${assessment.targets.length > 1 ? "them" : "that goal"} on purpose, start it with ${assessment.targets.map((target) => `--alongside ${target.slug}`).join(" ")}.` : ""}`)
  // A harness need this adapter cannot meet refuses the start before any work (supersession, rehearsal).
  for (const need of missingCapabilities(request.adapter, contract)) {
    store.ledger(slug, { type: "capability-unsupported", lock, harness: request.adapter.identity().name, capability: need.capability, neededBy: need.neededBy, remedy: need.remedy })
    return refuse("E_CAPABILITY", unsupportedCapability(request.adapter, need))
  }
  // Only the supersedes pointer is checked here (resolves, matches the lock, predecessor terminal or acknowledged); superseding is last, so a refused start never archives it.
  let supersession: { oldSlug: string; lockPrefix: string; predecessorRun: RunState | undefined } | undefined
  if (contract.supersedes) {
    const [oldSlug, lockPrefix] = contract.supersedes.split("@") as [string, string]
    const predecessorRun = store.readRun(oldSlug)
    const predecessorArchived = !predecessorRun && store.archivedSlugs().includes(oldSlug)
    if (!predecessorRun && !predecessorArchived) return refuse("E_SUPERSEDES", `Refused: supersedes points at "${oldSlug}", but no such goal exists here (live or archived).`)
    const predecessorLock = predecessorRun?.lock ?? ""
    if (predecessorRun && !predecessorLock.startsWith(lockPrefix!)) return refuse("E_SUPERSEDES", `Refused: supersedes references ${oldSlug}@${lockPrefix}, but its run lock is ${predecessorLock.slice(0, 12)}… — the predecessor changed since the pointer was written; update the pointer.`)
    if (predecessorRun && !isTerminal(predecessorRun.status) && !request.acknowledgeSupersede)
      return refuse("E_SUPERSEDES", `Refused: "${oldSlug}" is still ${predecessorRun.status}. Superseding a live predecessor forks the audit trail — abort it first, or start with /goal start ${slug} acknowledge-supersede to record your explicit acknowledgment.`, { predecessor: oldSlug, status: predecessorRun.status })
    supersession = { oldSlug, lockPrefix, predecessorRun }
  }
  // Rehearse every command check before locking: an unrunnable one (shell exit 126/127 or a zsh:/bash: diagnostic) refuses; a red one is the baseline.
  const commandChecks = [...contract.criteria, ...contract.invariants].filter((c) => c.check.kind === "command")
  // The workspace must be a git work-tree root inside the project: checks, the protect base and the fingerprint all depend on git.
  const workspace = contract.workspace?.trim()
  const exec = workspace && workspace !== "." ? resolve(ports.root, workspace) : ports.root
  if (exec !== ports.root && canonical(topLevel(exec) ?? "") !== canonical(exec))
    return refuse("E_WORKSPACE", `Refused to start "${slug}": workspace "${contract.workspace}" is not a git work-tree root inside the project. Use a linked worktree (e.g. .worktrees/<slug>) or omit workspace. Fix the contract and /goal start again.`)
  const rehearsal: RehearsalRow[] = []
  const shell = request.shell ?? runShell
  request.onProgress?.({ phase: "rehearsal", since: request.now?.() ?? Date.now(), detail: `Rehearsing ${commandChecks.length} command checks before run creation.`, completed: 0, total: commandChecks.length })
  for (const c of commandChecks) {
    const started = request.now?.() ?? Date.now()
    request.onProgress?.({ phase: "check", since: started, detail: `Rehearsing ${c.id} (${rehearsal.length + 1}/${commandChecks.length}); no run yet.`, checkId: c.id, completed: rehearsal.length, total: commandChecks.length })
    const result = await runHostCheck(c.check, exec, headCommit(exec), shell)
    if (request.interrupted?.()) return refuse("E_INTERRUPTED", "Launch admission interrupted by host reload; no run created. Inspect the receipt and prepare a new review.")
    const signature = unrunnableSignature(result)
    rehearsal.push({ id: c.id, pass: result.pass, unrunnable: signature.unrunnable, ms: (request.now?.() ?? Date.now()) - started, detail: result.detail.slice(0, 400) })
    request.onProgress?.({ phase: "rehearsal", since: request.now?.() ?? Date.now(), detail: `Rehearsed ${c.id}: ${signature.unrunnable ? "unrunnable" : result.pass ? "pass" : "red baseline"} (${rehearsal.length}/${commandChecks.length}).`, completed: rehearsal.length, total: commandChecks.length })
    if (signature.unrunnable) {
      store.ledger(slug, { type: "rehearsal-refused", id: c.id, exit: signature.exit, detail: result.detail.split("\n").slice(0, 3).join(" | ").slice(0, 300) })
      const diagnostic = signature.stderr.split("\n").find((l) => /permission denied|command not found|no such file/i.test(l)) ?? `exit ${signature.exit}`
      return refuse("E_REHEARSAL", `Refused to start "${slug}": the check command for ${c.id} cannot run — ${diagnostic.trim()}. Command checks must be runnable from the project root; keep each on ONE line (YAML folded scalars keep newlines before indented lines) and rehearse the stored command. Fix goal.yaml and /goal start again.`)
    }
  }
  // Await the fingerprint before the last interrupt and lock checks, so nothing awaits between those checks and the commit.
  const startFingerprint = await fingerprint(exec)
  if (request.interrupted?.()) return refuse("E_INTERRUPTED", "Launch admission interrupted by host reload; no run created. Inspect the receipt and prepare a new review.")
  if (request.expectedLock) {
    const again = loadContract(store, ports.cache, slug)
    if ("error" in again || again.lock !== request.expectedLock) return refuse("E_LOCK", "Refused: contract changed during launch rehearsal; no run created. Prepare a new review.")
  }
  // The seam names the producer: the adapter knows its own identity, so the
  // run and the adapter can never disagree.
  const state = initialRun(contract, { sessionID, runId: runId(), lock, commit: headCommit(exec), harness: request.adapter.identity() })
  // T453: the first step may come after a step of another goal.
  settleWaits(contract, state, heldSteps(store, contract, state))
  // T401: a start under a declared continuation driver binds the run to its terminal now, not at the first Stop.
  if (request.adapter.driver) state.driver = { ...request.adapter.driver, at: state.createdAt }
  // T263 round 2: one self-parent guard shared by the bin and the in-process start: a session is never its own parent.
  if (request.parentSessionID && request.parentSessionID !== sessionID) state.parentSessionID = request.parentSessionID
  // T398: and which run of the parent it was, judged here, after every await: --parent-run, checked; else, outside
  // the bin, for a continuation of the goal's previous run from a session that worked it, that run's lead run; else the parent session's one running goal, here and
  // on the machine together. Several or none is recorded as such, with no id, so no session match stands in for it later.
  if (state.parentSessionID) {
    const parent = state.parentSessionID
    const local = [...runs.values(), ...store.slugs().flatMap((other) => store.readRun(other) ?? [])]
    const machine = () => ports.parentRuns?.(parent) ?? []
    const previous = [...runs.values()].find((run) => run.slug === slug) ?? store.readRun(slug) ?? store.readRun(slug, { archived: true })
    const inherited = !request.bin && request.parentRunId === undefined ? continuedRun(parent, previous) : undefined
    const resolved = inherited ? undefined : resolveParentRun(parent, local, machine, slug, request.parentRunId)
    if (resolved && !resolved.ok) return refuse("E_PARENT_RUN", `Refused to start "${slug}": ${resolved.reason}; no run was created.`)
    state.parentRun = inherited ?? (resolved as { parentRun: ParentRun }).parentRun
  }
  state.fingerprint = startFingerprint
  // Supersede the predecessor (terminal, archived, ledgered) after re-reading and re-checking it with no await before the write; if it changed meanwhile, refuse and leave it.
  if (supersession) {
    const { oldSlug, lockPrefix, predecessorRun } = supersession
    const changed = (what: string) =>
      refuse("E_SUPERSEDES", `Refused: "${oldSlug}", which this goal supersedes, ${what} while the start was rehearsed; nothing was superseded and no run was created. Inspect "${oldSlug}" and /goal start ${slug} again.`)
    const now = store.readRun(oldSlug)
    if (predecessorRun) {
      if (!now) return changed(store.archivedSlugs().includes(oldSlug) ? "was archived" : "disappeared")
      if (now.runId !== predecessorRun.runId) return changed(`was restarted (run ${now.runId})`)
      if (!now.lock.startsWith(lockPrefix)) return changed("was amended")
      if (isTerminal(predecessorRun.status) && !isTerminal(now.status)) return changed(`is ${now.status} again`)
      if (!isTerminal(now.status) && !request.acknowledgeSupersede) return changed(`is ${now.status}`)
      const liveState = [...runs.values()].find((r) => r.slug === oldSlug)
      // The write goes through a copy: the caller's run is changed only once the row is on disk.
      const next = setStatus({ ...(liveState ?? now) }, "superseded", `superseded by ${slug}`)
      if (!store.writeRun(next).written) return changed("advanced")
      store.ledger(oldSlug, { type: "superseded-by", by: slug, atLock: lock, acknowledged: !!request.acknowledgeSupersede })
      if (liveState) {
        Object.assign(liveState, next)
        request.onPredecessorSuperseded?.(liveState)
      }
      store.archive(oldSlug)
    } else {
      if (now) return changed("came back live")
      store.ledger(oldSlug, { type: "superseded-by", by: slug, atLock: lock, acknowledged: !!request.acknowledgeSupersede, note: "predecessor was already archived" })
    }
    store.ledger(slug, { type: "supersession", of: oldSlug, atLock: lockPrefix, acknowledged: !!request.acknowledgeSupersede })
  }
  return { ok: true, contract, lock, text, exec, state, rehearsal, similar: assessment.similar ?? [] }
}

/** What the caller adds to the run's first ledger line, and the events that follow it. */
export type StartCommitExtra = { startFields?: Record<string, unknown>; events?: LedgerInput[] }

export type StartCommit = { ok: true } | { ok: false; code: Extract<StartRefusalCode, "E_GOAL_LIVE" | "E_WRITE_REFUSED">; reason: string }

/**
 * Write an admitted start: the run's row first, and only then everything that
 * announces it. The row replaces an existing one only when that run is
 * finished (a restart), and a live run found just before the write refuses the
 * start. A refused write refuses the start outright, before any event is
 * journaled: a start is never reported, or recorded, that did not happen.
 */
export function commitStart(ports: StartPorts, admitted: StartAdmitted, request: Pick<StartRequest, "sessionID" | "source" | "actor" | "provenance">, extra: StartCommitExtra = {}): StartCommit {
  const { state, lock, text, rehearsal } = admitted
  const { store } = ports
  // The store is read again here, not trusted from admission: another start
  // may have landed in between.
  const existing = store.readRun(state.slug)
  if (request.provenance) state.provenance = request.provenance
  if (existing && !isTerminal(existing.status))
    return { ok: false, code: "E_GOAL_LIVE", reason: `Refused: goal "${state.slug}" is already ${existing.status} in another session (${existing.sessionID}); no new run was started and that run is unchanged.` }
  // The row is written before anything that announces it (T233).
  const written = store.writeRun(state, existing ? { replace: true } : {}).written
  if (!written) return { ok: false, code: "E_WRITE_REFUSED", reason: `Refused: the run record for "${state.slug}" on disk is a newer generation than this start; nothing was started. Inspect it, or reload, and start again.` }
  // T214: with the row, the engine's own record of who launched this run and who works it.
  ports.witness?.(state)
  ports.hostRecord?.(state, admitted.exec)
  // The contract exactly as it was locked, for the audit (src/engine/locked-contract.ts reads it).
  store.evidence(state.slug, state.runId, "contract", { lock, text })
  const snapshot = join(store.locate(state.slug), "evidence", state.runId, "contract.yaml")
  mkdirSync(dirname(snapshot), { recursive: true })
  writeFileSync(snapshot, text)
  if (rehearsal.length) {
    store.evidence(state.slug, state.runId, "rehearsal", { at: Date.now(), results: rehearsal })
    store.ledger(state.slug, { type: "rehearsal", turn: 0, baseline: rehearsal.map((r) => ({ id: r.id, pass: r.pass })) })
  }
  const start: LedgerInput = {
    type: "start",
    runId: state.runId,
    sessionID: request.sessionID,
    source: request.source,
    lock,
    commit: state.base.commit,
    ...(state.parentSessionID ? { parentSessionID: state.parentSessionID } : {}),
    ...(state.parentRun ? { parentRun: state.parentRun } : {}),
    ...(state.harness ? { harness: state.harness } : {}),
    // T345: when the run was sealed to its harness session at start, the start line names that bound session too.
    ...(state.bound ? { boundSessionID: state.bound.sessionID, boundHarness: state.bound.harness } : {}),
    ...(request.actor?.sessionID ? { actorSessionID: request.actor.sessionID } : {}),
    ...(request.actor?.agent ? { agent: request.actor.agent } : {}),
    ...(state.provenance ? { provenance: state.provenance } : {}),
    authority: "guardrail",
    // T276: which contract provider wrote the lock, so a later lock skew is traceable.
    contractProvider: contractProvider(),
    ...extra.startFields,
  }
  for (const event of [start, ...(extra.events ?? [])]) store.ledger(state.slug, event)
  return { ok: true }
}
