// The legacy launch-approval sidecar, `.launch-approvals.json`: where it lives,
// how it is read, written and cleared, and whether a session's approval is
// still inside its TTL. `OWNER_STATE_FILES` in owner-state.ts names the file;
// this module is its format. Moved out of app.ts unchanged (T221, slice 5 of
// docs/research/app-split-plan.md); `bindLegacyLaunchForm` stays in app.ts.
// `root` and `roots` replace `this.root` and `this.store.roots`.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { ownerStatePath, ownerStateReadPaths } from "./owner-state"
import type { StoreRoots } from "./store-root"

export type LegacyLaunchApproval = { at: number; label: string; slug?: string; lock?: string; fresh?: false; formID?: string }

export type ApprovalStore = { root: string; roots: StoreRoots }

// T068: launch approvals persist across plugin/server restarts inside the
// TTL — in-memory state died with the process, so a legitimately approved
// launch refused after a restart (live: two restarts voided one). The
// sidecar lives beside the project's owner-state records (T185: resolved
// through the store); a file there never matches a slug (directories with
// goal.yaml only).
export function approvalsFile({ root, roots }: ApprovalStore) {
  return ownerStatePath(root, roots, ".launch-approvals.json")
}
export function readLaunchApprovals({ root, roots }: ApprovalStore): Record<string, LegacyLaunchApproval> {
  const all: Record<string, LegacyLaunchApproval> = {}
  // T185: a pre-flip approval is still honored; the resolved file wins.
  for (const file of [...ownerStateReadPaths(root, roots, ".launch-approvals.json")].reverse()) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"))
      if (typeof parsed === "object" && parsed) Object.assign(all, parsed as Record<string, LegacyLaunchApproval>)
    } catch {
      // absent or unreadable: no approval from this source
    }
  }
  return all
}
export function writeLaunchApproval(at: ApprovalStore, sessionID: string, approval: LegacyLaunchApproval) {
  const all = readLaunchApprovals(at)
  all[sessionID] = approval
  mkdirSync(dirname(approvalsFile(at)), { recursive: true })
  writeFileSync(approvalsFile(at), JSON.stringify(all, null, 2))
}
export function clearLaunchApproval(at: ApprovalStore, sessionID: string) {
  const all = readLaunchApprovals(at)
  if (!(sessionID in all)) return
  delete all[sessionID]
  mkdirSync(dirname(approvalsFile(at)), { recursive: true })
  writeFileSync(approvalsFile(at), JSON.stringify(all, null, 2))
}
/** The approval state for a session: fresh on disk, else none. */
export function launchApproval(at: ApprovalStore, sessionID: string, ttlMs: number): LegacyLaunchApproval | undefined {
  const disk = readLaunchApprovals(at)[sessionID]
  if (disk && Date.now() - disk.at <= ttlMs) return disk
  return undefined
}
