// Restart recovery: before any surface registers, prove each run.json, apply the pure restartDecision and mirror every run into memory; no Bun, no OpenCode.
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { checkLockSettled, parseContract } from "../contract/provider"
import { M, type EngineMessage } from "../server/messages"
import type { AmendmentStore } from "./amendments"
import { isHarnessIdentity } from "./harness-identity"
import { restartDecision } from "./interrupt-policy"
import { initialRun, isActive, isTerminal, opencodeDriven, setStatus, type RunState } from "./state"
import { applyLineage, type Lineage } from "./lineage-store"
import { announceAfterWrite, type Store } from "./store"

export type RecoveryHost = {
  store: Pick<Store, "slugs" | "readContract" | "readRun" | "writeRun" | "ledger" | "readRunRaw" | "recent" | "locate" | "keepCorruptRun">
  /** The engine's run map, keyed by session — the same object, never a copy. */
  runs: Map<string, RunState>
  /** The owner amendment review store itself: its sidecar is read once per slug. */
  amendmentReviews: Pick<AmendmentStore, "all">
  /** Runs whose owner-accepted amendment was committed during startup recovery. */
  recoveredAmendmentRuns: Set<string>
  /** Runs a clean restart decided to resume; admitted after setup completes. */
  pendingResumes: RunState[]
  /** T214: the lineage lines a record loaded here may carry into the engine: what it witnessed for its run, or nothing. */
  lineageOf?: (run: RunState) => Lineage | undefined
  notice(sessionID: string | undefined, message: EngineMessage): void
}

/** Running goals from a previous process: gathers the facts and applies the pure `restartDecision` (resume a clean restart, pause on any change). */
export function recoverRuns(host: RecoveryHost) {
  for (const slug of host.store.slugs()) {
    const recovered = recoverRunState(host, slug)
    let state = recovered.state
    const intact = recovered.intact
    if (!state) continue
    // T214: who launched and worked it is the engine's own record, never this one's.
    if (host.lineageOf) applyLineage(state, host.lineageOf(state))
    // A paused run whose accepted amendment was recovered at startup is judged as active, under every restart guard; other paused runs stay the owner's.
    const acceptedBeforeRestart = state.status === "paused" && host.recoveredAmendmentRuns.has(state.runId)
    // T348: a run driven by a Stop-tick harness is never resumed or paused by the OpenCode engine; it is only mirrored.
    // A harnessless run is tick-driven when its latest turn line is a tick's (older v0.9.4- runs).
    const driven = opencodeDriven(state, state.harness ? [] : host.store.recent(slug, 500))
    if ((isActive(state.status) || acceptedBeforeRestart) && driven) {
      let disk: { lock: string; text: string } | undefined
      try { disk = host.store.readContract(slug) } catch { disk = undefined }
      // T279: a lock only the other contract provider reproduces is skew, not an edit.
      const diskLock = disk && checkLockSettled(disk.text, state.lock).ok ? state.lock : disk?.lock
      const decision = restartDecision({
        status: acceptedBeforeRestart ? "running" : state.status,
        lock: state.lock,
        ...(diskLock ? { diskLock } : {}),
        runIntact: intact,
        interruptedWrite: host.amendmentReviews.all().some((p) => p.slug === slug && p.runId === state!.runId && p.status === "executing"),
      })
      if (decision.action === "resume") {
        // resumeRestarted admits only an active run: lift the amendment's pause.
        if (acceptedBeforeRestart) setStatus(state, "running", "owner accepted an amendment")
        const reason = acceptedBeforeRestart ? "an owner-accepted amendment was committed before the restart" : decision.reason
        // The row is written before the event that announces it; a refused write announces nothing.
        const written = host.store.writeRun(state).written
        announceAfterWrite((event) => host.store.ledger(slug, event), written, [{ type: "recovered", status: "resumed", reason }])
        if (written) host.pendingResumes.push(state)
        else state = host.store.readRun(slug) ?? state
      } else if (decision.action === "pause") {
        setStatus(state, "paused", `host restarted; ${decision.reason}`)
        const written = host.store.writeRun(state).written
        announceAfterWrite((event) => host.store.ledger(slug, event), written, [{ type: "recovered", status: "paused", code: decision.code, reason: decision.reason }])
        if (!written) state = host.store.readRun(slug) ?? state
      }
    }
    // Mirror every goal, terminal included, so a re-attaching TUI reads disk truth after a reload. `runs` is keyed by session and one
    // session can own several goals over time, so a terminal sibling must never shadow the live run (status, contract, provenance).
    const held = host.runs.get(state.sessionID)
    if (held && held.runId !== state.runId && !isTerminal(held.status) && isTerminal(state.status)) {
      host.store.ledger(state.slug, { type: "recovery-shadow-avoided", sessionID: state.sessionID, kept: held.slug, ignored: state.slug })
      continue
    }
    host.runs.set(state.sessionID, state)
  }
}

/** Never silently trust a malformed or duplicate-key run.json: repair only what its ledger and evidence prove, else refuse and leave it to the owner. */
export function recoverRunState(host: RecoveryHost, slug: string): { state?: RunState; intact: boolean } {
  const raw = host.store.readRunRaw(slug)
  if (!raw) return { intact: true }
  let parsed: RunState | undefined
  try {
    const value = JSON.parse(raw.text)
    parsed = value?.version === 1 ? (value as RunState) : undefined
  } catch { parsed = undefined }
  if (parsed && !raw.duplicates.length) return { state: parsed, intact: true }

  const reason = raw.duplicates.length
    ? `run.json carried duplicate keys (${raw.duplicates.join(", ")}); JSON keeps the last value silently`
    : "run.json is not valid JSON"
  host.store.ledger(slug, { type: "run-state-corruption", duplicateKeys: raw.duplicates, reason })

  const repaired = repairRunState(host, slug, raw.text, raw.duplicates)
  if (repaired) return { state: repaired, intact: false }
  host.store.ledger(slug, { type: "run-state-unprovable", duplicateKeys: raw.duplicates, reason,
    detail: "the run's own ledger/evidence cannot prove its runId, lock and session; owner decision required" })
  return { intact: false }
}

/** Prove the run's identity from its own bytes: the ledger's last start event
 * plus the locked contract snapshot. Nothing is taken from the corrupt file. */
export function repairRunState(host: RecoveryHost, slug: string, text: string, duplicates: string[]): RunState | undefined {
  const start = host.store.recent(slug, 5000).filter((e) => e.type === "start" && typeof e.runId === "string" && typeof e.sessionID === "string" && typeof e.lock === "string").at(-1)
  if (!start) return undefined
  const runId = String(start.runId), sessionID = String(start.sessionID), lock = String(start.lock)
  const snapshot = join(host.store.locate(slug), "evidence", runId, `contract-${lock}.yaml`)
  const plain = join(host.store.locate(slug), "evidence", runId, "contract.yaml")
  const source = existsSync(snapshot) ? snapshot : existsSync(plain) ? plain : undefined
  if (!source) return undefined
  const snapshotText = readFileSync(source, "utf8")
  const parsed = parseContract(snapshotText, { slug })
  // T283: checkLockSettled, so a snapshot only the other contract provider reproduces is skew, not unprovable.
  if (!parsed.contract || !checkLockSettled(snapshotText, lock).ok) return undefined

  const kept = host.store.keepCorruptRun(slug, text)
  const lastTurn = host.store.recent(slug, 5000).filter((e) => e.type === "turn" && typeof e.turn === "number").at(-1)
  const state = initialRun(parsed.contract, { sessionID, runId, lock, ...(typeof start.commit === "string" ? { commit: start.commit } : {}), ...(isHarnessIdentity(start.harness) ? { harness: start.harness } : {}) })
  state.turn = Number(lastTurn?.turn ?? 0)
  for (const id of Object.keys(state.criteria)) {
    const recorded = host.store.recent(slug, 5000).findLast((e) => e.type === "criterion" && e.criterion === id) as any
    if (recorded?.status) state.criteria[id] = { status: recorded.status, rejections: 0, ...(recorded.by ? { by: recorded.by } : {}) }
  }
  setStatus(state, "paused", "run state was repaired from its own ledger and evidence; resume when ready")
  announceAfterWrite((event) => host.store.ledger(slug, event), host.store.writeRun(state).written, [{ type: "run-state-repaired", kept, runId, lock, sessionID, duplicateKeys: duplicates, turn: state.turn }])
  host.notice(sessionID, M.runStateRepaired(slug, kept))
  return state
}