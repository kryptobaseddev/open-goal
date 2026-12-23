// The legacy launch-approval sidecar `.launch-approvals.json`: its location, read/write/clear, and the per-session TTL check.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { ownerStatePath, ownerStateReadPaths } from "./owner-state"
import type { StoreRoots } from "./store-root"

export type LegacyLaunchApproval = { at: number; label: string; slug?: string; lock?: string; fresh?: false; formID?: string }

export type ApprovalStore = { root: string; roots: StoreRoots }

// Approvals persist across restarts inside the TTL; the sidecar sits beside owner-state records and never matches a slug (slugs need goal.yaml).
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
