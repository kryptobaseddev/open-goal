// T428: a harness session takes over a goal from the session that held it. The old harness need not be there: a run is a
// file, and its Stops follow `run.bound`. The run keeps its id, criteria, evidence, ledger, turns and usage; only the
// holder and what belongs to the holder's process (transcript cursor, terminal driver, pending prompt) change.
import { dirname, join } from "node:path"
import { missingCapabilities, unsupportedCapability } from "./capabilities"
import type { HarnessAdapter } from "./harness"
import { lockedContract } from "./locked-contract"
import { nothingToStart, settleWaits } from "../contract/step-order"
import { waitGeneration } from "./goal-wait"
import { holdFile } from "./lineage-store"
import { processAlive } from "./owner-reviews"
import { heldSteps } from "./prerequisites"
import { restsOnOrder } from "./unblock"
import { account, atWork, isActive, isTerminal, opencodeDriven, resumeRunState, setStatus, type RunState, isUnheld, pausedByEngine, pauseSaid } from "./state"
import type { LedgerInput, Store } from "./store"
import { verifyingTickGone } from "./tick"

/** A holder that wrote to its run this recently may still be working: it is replaced only when the caller names it. */
export const HOLDER_QUIET_MS = 30 * 60_000

export type TakeoverCode =
  | "E_TAKEOVER_NO_GOAL"
  | "E_TAKEOVER_FINISHED"
  | "E_TAKEOVER_HOLDER_LIVE"
  | "E_TAKEOVER_HOLDER_CHANGED"
  | "E_TAKEOVER_SESSION_BUSY"
  | "E_TAKEOVER_VERIFYING"
  | "E_TAKEOVER_AMENDMENT"
  | "E_TAKEOVER_OPENCODE"
  | "E_TAKEOVER_CONTRACT"
  | "E_TAKEOVER_CAPABILITY"
  | "E_TAKEOVER_STALE"

export type Holder = { harness: string; sessionID: string; lastSeenAt: number }

export type TakeoverResult =
  | { ok: false; code: TakeoverCode; reason: string; holder?: Holder }
  | {
      ok: true
      run: RunState
      from: Holder
      /** False when the caller already held the goal and nothing had to change. */
      changed: boolean
      /** The goal was stopped for a technical reason and runs again. */
      resumed: boolean
      /** Who had stopped it and why, when it runs again. */
      lifted?: string
      /** Time no session worked on the goal, left out of its wall budget. */
      idleMs: number
      /** What this harness cannot do for the goal, one sentence each. */
      limits: string[]
    }

export type TakeoverRequest = {
  store: Pick<Store, "slugs" | "readRun" | "writeRun" | "ledger" | "recent" | "all" | "readContract" | "locate" | "roots">
  slug: string
  adapter: HarnessAdapter
  sessionID: string
  /** The holder the caller means to replace. */
  from?: string
  /** An accepted amendment is being written, so the run is not settled. */
  amending?: boolean
  /** An amendment waits for the owner's decision: why the goal may move but not run. */
  review?: string
  now?: number
}

/** The session that holds a run, and when it last wrote to it. */
export function holderOf(run: RunState): Holder {
  return {
    harness: run.bound?.harness ?? run.harness?.name ?? "unknown",
    sessionID: run.bound?.sessionID ?? run.sessionID,
    lastSeenAt: Math.max(run.updatedAt ?? 0, run.bound?.at ?? 0),
  }
}

/** Every goal here that has not finished; a run record that cannot be read is skipped. */
export function openRuns(store: Pick<Store, "slugs" | "readRun">): RunState[] {
  return store.slugs().flatMap((slug) => {
    try {
      const run = store.readRun(slug)
      return run && !isTerminal(run.status) ? [run] : []
    } catch {
      return []
    }
  })
}

/** How long one take-over waits for another of the same goal. */
const LOCK_WAIT_MS = 10_000

/** T461: what the last take-over said in its run but not in the ledger: it was killed after it wrote the one and before it wrote the other. Read under the
 *  take-over lock, or a take-over that is still at work would look like a killed one. */
function lostLines(run: RunState, store: Pick<Store, "all">): LedgerInput[] {
  if (!run.takeoverLines?.length) return []
  const there = new Set(store.all(run.slug).map((e) => `${e.type} ${e.takeoverAt}`))
  return run.takeoverLines.filter((line) => !there.has(`${line.type} ${line.takeoverAt}`)).map((line) => ({ ...line, recovered: true }))
}

/** Move the goal to the calling session, or say why not. Nothing is written on a refusal. One take-over of a goal at a time (T461). */
export function takeOver(request: TakeoverRequest): TakeoverResult {
  const held = holdFile(join(dirname(request.store.locate(request.slug)), `.${request.slug}.takeover.lock`), LOCK_WAIT_MS)
  if (held === "busy") return { ok: false, code: "E_TAKEOVER_STALE", reason: `another take-over of goal "${request.slug}" is at work right now; nothing was changed. Try again` }
  try {
    return takeOverAlone(request, held !== undefined)
  } finally {
    held?.release()
  }
}

/** `locked`: false where no lock file can be made; what a killed take-over left out then stays for a later one. */
function takeOverAlone(request: TakeoverRequest, locked: boolean): TakeoverResult {
  const { store, slug, adapter, sessionID, from } = request
  const now = request.now ?? Date.now()
  const run = store.readRun(slug)
  if (!run) return { ok: false, code: "E_TAKEOVER_NO_GOAL", reason: `no run of goal "${slug}" here` }
  const holder = holderOf(run)
  const refuse = (code: TakeoverCode, reason: string): TakeoverResult => ({ ok: false, code, reason, holder })
  if (isTerminal(run.status)) return refuse("E_TAKEOVER_FINISHED", `goal "${slug}" is ${run.status}; there is nothing left to continue`)
  if (request.amending) return refuse("E_TAKEOVER_AMENDMENT", "an accepted amendment is being written to this goal; try again when it is done")

  const inOpencode = opencodeDriven(run, run.harness ? [] : store.recent(slug, 500))
  if (inOpencode && run.writtenBy && processAlive(run.writtenBy.pid))
    return refuse("E_TAKEOVER_OPENCODE", `OpenCode (process ${run.writtenBy.pid}) still runs goal "${slug}" and keeps it in memory; hand it over there with /goal rebind ${slug} ${sessionID} ${adapter.name}, or close that OpenCode first`)

  const same = !inOpencode && holder.sessionID === sessionID
  if (from !== undefined && from !== holder.sessionID) return refuse("E_TAKEOVER_HOLDER_CHANGED", `goal "${slug}" is held by ${holder.harness} session ${holder.sessionID}, not by ${from}; nothing was changed`)
  const quietMs = Math.max(0, now - holder.lastSeenAt)
  if (!same && from === undefined && quietMs < HOLDER_QUIET_MS && !isUnheld(run))
    return refuse("E_TAKEOVER_HOLDER_LIVE", `${holder.harness} session ${holder.sessionID} wrote to goal "${slug}" ${Math.floor(quietMs / 60_000)} min ago and may still be working. If that session has ended, or you mean to replace it: cleo-goal takeover ${slug} --from ${holder.sessionID}`)

  // One session drives one goal: its Stop could not tell two apart.
  const other = openRuns(store).find((held) => held.slug !== slug && holderOf(held).sessionID === sessionID)
  if (other) return refuse("E_TAKEOVER_SESSION_BUSY", `this session already holds goal "${other.slug}"; take "${slug}" over from another session`)

  if (run.status === "verifying" && !verifyingTickGone(run.verifyTick ?? {}, now, run.updatedAt, process.pid))
    return refuse("E_TAKEOVER_VERIFYING", `goal "${slug}" is being verified right now; try again when the verdict is written`)
  const contract = lockedContract(store, new Map(), run)
  if (!contract) return refuse("E_TAKEOVER_CONTRACT", `the contract goal "${slug}" was locked with cannot be read here; restore the goal from its export first`)
  const unmet = missingCapabilities(adapter, contract)
  const forbidden = unmet.find((need) => need.capability === "humanApproval")
  if (forbidden) return refuse("E_TAKEOVER_CAPABILITY", unsupportedCapability(adapter, forbidden))

  // A changed contract the owner has not decided yet keeps the goal stopped, as it does for `cleo-goal resume`.
  const resumed = pausedByEngine(run) && !request.review
  const lifted = resumed ? pauseSaid(run) : undefined
  // A goal nobody worked on spends no wall time: the clock stops at the holder's last write.
  const idleMs = isActive(run.status) && run.activeSince !== null && quietMs >= HOLDER_QUIET_MS ? quietMs : 0
  const limits = unmet.map((need) => unsupportedCapability(adapter, need))
  if (request.review) limits.push(request.review)
  // T446: the step of another goal it rested for is done.
  const held = heldSteps(store, contract, run)
  const ready = run.status === "waiting" && restsOnOrder(run) && !nothingToStart(contract, run, held)
  const lost = locked ? lostLines(run, store) : []
  if (same && !resumed && !idleMs && !ready) {
    for (const event of lost) store.ledger(slug, event)
    return { ok: true, run, from: holder, changed: false, resumed, idleMs, limits }
  }

  atWork(run)
  if (idleMs) {
    account(run, holder.lastSeenAt)
    run.activeSince = now
    run.updatedAt = now
  } else account(run, now)
  if (resumed) resumeRunState(run, now)
  if (ready) {
    run.waitGeneration = waitGeneration(run) + 1
    run.wait = undefined
    run.orderRest = undefined
    run.activity = undefined
    setStatus(run, "running", undefined, now)
  }
  settleWaits(contract, run, held)
  const identity = adapter.identity()
  const events: LedgerInput[] = []
  if (!same) {
    run.bound = { harness: identity.name, sessionID, at: now }
    run.harness = identity
    run.workers = [...new Set([...(run.workers ?? []), holder.sessionID, sessionID])].filter((id) => id !== run.sessionID)
    // These belong to the old holder's process. The next Stop reads its own transcript and binds its own terminal.
    run.transcript = undefined
    run.driver = undefined
    run.pending = undefined
    events.push(
      { type: "rebound", runId: run.runId, fromSessionID: holder.sessionID, toSessionID: sessionID, harness: identity.name, fromHarness: holder.harness, by: "agent", actorSessionID: sessionID, source: "ocg-takeover", turn: run.turn, idleMs, named: from !== undefined },
      { type: "harness", name: identity.name, version: identity.version, capabilities: identity.capabilities, source: "takeover", from: holder.harness, sessionID, runId: run.runId },
    )
  }
  if (resumed || ready || (same && idleMs)) events.push({ type: "resumed", by: "agent", source: "ocg-takeover", lock: run.lock, turn: run.turn, idleMs, ...(lifted ? { lifted } : {}) })
  // Written with the run, so a kill before the ledger is written loses none of them.
  run.takeoverLines = [...(locked ? lost : run.takeoverLines ?? []), ...events.map((event) => ({ ...event, takeoverAt: now }))]
  const written = store.writeRun(run)
  if (!written.written) {
    // T435: whoever won the race holds it now; the holder read at the start would send the loser after the wrong session.
    const current = store.readRun(slug)
    const now = current ? holderOf(current) : holder
    if (now.sessionID !== holder.sessionID)
      return { ok: false, code: "E_TAKEOVER_HOLDER_CHANGED", holder: now, reason: `${now.harness} session ${now.sessionID} took goal "${slug}" over at the same moment and holds it now; nothing was changed here. Leave it there, or ask that session first; to replace it all the same: cleo-goal takeover ${slug} --from ${now.sessionID}` }
    return { ok: false, code: "E_TAKEOVER_STALE", holder: now, reason: `the run changed while it was being taken over (${written.reason}); nothing was changed and ${now.harness} session ${now.sessionID} still holds it. Read it again, then try again` }
  }
  for (const event of run.takeoverLines.filter((line) => locked || line.takeoverAt === now)) store.ledger(slug, event)
  return { ok: true, run, from: holder, changed: true, resumed, ...(lifted ? { lifted } : {}), idleMs, limits }
}
