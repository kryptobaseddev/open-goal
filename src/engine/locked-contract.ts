// The locked-contract reads: load a goal's contract into the engine's cache,
// resolve the contract a run is locked to, and detect a disk goal.yaml that
// diverges from it. Pure apart from the store and evidence reads: no host
// effect, no Bun runtime call. Moved out of app.ts unchanged (T219, slice 3 of
// docs/research/app-split-plan.md).
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { checkLockSettled, formatIssues, parseContract } from "../contract/provider"
import type { Contract } from "../contract/types"
import type { RunState } from "./state"
import type { Store } from "./store"

export type LoadedContract = { contract: Contract; lock: string; text: string }
/** The engine's per-slug contract cache, passed by reference. */
export type ContractCache = Map<string, LoadedContract>
/** The store reads the contract rules take. */
export type ContractStoreReader = Pick<Store, "readContract" | "locate" | "roots" | "ledger" | "recent">

export function loadContract(store: ContractStoreReader, cache: ContractCache, slug: string): LoadedContract | { error: string } {
  const read = store.readContract(slug)
  if (!read) return { error: `no goal named "${slug}" (expected ${store.roots.goalsRel}/${slug}/goal.yaml)` }
  if (!read.contract) return { error: `goal.yaml for "${slug}" is invalid:\n${formatIssues(read.issues)}` }
  const value = { contract: read.contract, lock: read.lock, text: read.text }
  cache.set(slug, value)
  return value
}

/** T163/D9 repair: a generation locked under an older, laxer validator can
 *  become unreadable when the validator tightens (for example a free-text
 *  `budget.rationale` key). The strict parser stays the default; this helper
 *  is used only to form the "prior" side of a repair amendment so the owner
 *  can stage a valid generation instead of hand-editing goal.yaml. It
 *  tolerates unknown `budget.*` keys and nothing else. */
export function priorContract(text: string, slug: string): Contract | undefined {
  const strict = parseContract(text, { slug })
  if (strict.contract) return strict.contract
  return parseContract(text, { slug, tolerateUnknownBudgetKeys: true }).contract
}

export function lockedContract(store: ContractStoreReader, cache: ContractCache, state: RunState): Contract | undefined {
  const cached = cache.get(state.slug)
  if (cached && cached.lock === state.lock) return cached.contract
  // The locked contract is the one the run started with; if the file changed,
  // keep using the locked copy from the evidence of the run start.
  const locked = store.readContract(state.slug)
  if (locked?.contract && reproduces(store, state, locked.text)) {
    cache.set(state.slug, { contract: locked.contract, lock: state.lock, text: locked.text })
    return locked.contract
  }
  const currentSnapshot = join(store.locate(state.slug), "evidence", state.runId, `contract-${state.lock}.yaml`)
  const snapshot = existsSync(currentSnapshot) ? currentSnapshot : join(store.locate(state.slug), "evidence", state.runId, "contract.yaml")
  if (existsSync(snapshot)) {
    const raw = readFileSync(snapshot, "utf8")
    const parsed = parseContract(raw, { slug: state.slug })
    const ok = reproduces(store, state, raw)
    if (parsed.contract && ok) return parsed.contract
    // T124/B: the locked snapshot may predate a validator tightening (D10),
    // so the strict parse fails on metadata such as `budget.rationale`. This
    // snapshot is only ever the PRIOR side of a recovery diff — the contract
    // that runs is always parsed strictly — so fall back to the tolerant
    // loader, which accepts unknown `budget.*` keys and nothing else.
    if (ok) {
      const tolerant = priorContract(raw, state.slug)
      if (tolerant) return tolerant
    }
  }
  return undefined
}

/** T279: the text reproduces the run's lock under either contract provider
 *  (checkLock); a lock only the other provider reproduces is skew, journalled
 *  once per run: RunState.lockSkew, or the ledger when the row was not saved. */
function reproduces(store: ContractStoreReader, state: RunState, text: string): boolean {
  const check = checkLockSettled(text, state.lock)
  const core = check.skew?.core
  if (check.skew && state.lockSkew !== core) {
    state.lockSkew = core
    if (!store.recent(state.slug, 5000).some((e) => e.type === "contract-lock-skew" && e.runId === state.runId && e.core === core))
      store.ledger(state.slug, { type: "contract-lock-skew", runId: state.runId, ...check.skew, source: "engine" })
  }
  return check.ok
}

/** T279/T283: the contract provider that wrote the run's current lock: the
 *  amendment of this run that wrote it when that commit recorded its provider,
 *  else the one the start ledger event names (T276), if any. */
export function lockProviderOf(store: Pick<Store, "recent">, state: Pick<RunState, "slug" | "runId" | "lock">): string | undefined {
  const ledger = store.recent(state.slug, 5000)
  const at = ledger.findLastIndex((e) => e.type === "start" && e.runId === state.runId)
  if (at < 0) return undefined
  // T287: the run's rows end at the next start row; a later run's amendment never names this run's lock.
  const next = ledger.findIndex((e, i) => i > at && e.type === "start")
  const amended = ledger.slice(at + 1, next < 0 ? undefined : next).findLast((e) => e.type === "amended" && e.newLock === state.lock)?.contractProvider
  const provider = typeof amended === "string" ? amended : ledger[at]!.contractProvider
  return typeof provider === "string" ? provider : undefined
}

/** The exact supported recovery call for a divergent generation. */
export function recoveryCall(slug: string, lock: string): string {
  return `goal_recover_divergence {"slug":"${slug}","expectedLock":"${lock}"}`
}

/** T106: the disk contract differing from its locked generation is a
 * distinct, detectable cause. Read the locked snapshot versus the disk bytes
 * — never infer it from the presence of a pending proposal. */
export function divergenceOf(store: Pick<Store, "readContract">, state: RunState): { diskLock: string; diskText: string } | undefined {
  const disk = store.readContract(state.slug)
  // Differing bytes are a divergence even when the disk copy does not parse:
  // recovery must at least be reachable so it can name an invalid edit
  // instead of reporting "nothing to recover" while staging refuses.
  if (!disk || checkLockSettled(disk.text, state.lock).ok) return undefined
  return { diskLock: disk.lock, diskText: disk.text }
}

/** T106: name the real cause, both hashes and the exact recovery call so no
 * unauthorizing answer is retried and no round is lost to discovery. */
export function divergenceRefusal(state: RunState, disk: { diskLock: string }): string {
  return [
    `The disk goal.yaml of "${state.slug}" differs from its locked generation, so no amendment answer can be applied.`,
    `Locked SHA256 ${state.lock}; disk SHA256 ${disk.diskLock}.`,
    `Run ${recoveryCall(state.slug, state.lock)} and choose Adopt disk version or Restore locked version (Leave unchanged changes nothing).`,
    "No earlier proposal, byte match or owner message is counted as acceptance.",
  ].join(" ")
}
