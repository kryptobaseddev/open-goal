// The goal-side store-migration surface: which store is the migration source,
// the dry-run plan or its refusal text, the human plan summary and the confirmed
// move. Moved out of app.ts unchanged (T221, slice 5 of
// docs/research/app-split-plan.md); `migrateStore`, which raises the owner
// decision, stays in app.ts. `root` and `roots` replace `this.root` and
// `this.store.roots`.
import { Store } from "./store"
import { LEGACY_ARCHIVE_REL, LEGACY_GOALS_REL, resolveStoreRoots, type StoreRoots } from "./store-root"
import { executeStoreMigration, migrationPlanDigest, planStoreMigration, StoreMigrationError, type StoreMigrationPlan } from "./store-migration"

export type MigrationStore = { root: string; roots: StoreRoots }

/** The legacy store is the migration SOURCE; the resolved store is the
 *  target. A project whose active store IS the legacy one has nothing to
 *  move, and is told so instead of guessing. */
export function migrationRoots({ root, roots }: MigrationStore): { source: StoreRoots; target: StoreRoots } {
  return {
    source: resolveStoreRoots(root, { goalsDir: LEGACY_GOALS_REL, archiveDir: LEGACY_ARCHIVE_REL }),
    target: roots,
  }
}

/** Dry run over the ONE planner in store-migration.ts (never a second one).
 *  Read-only: the plan's `writes` is the literal 0 and no path is created. */
export function storeMigrationPlan(at: MigrationStore): { plan: StoreMigrationPlan } | { refusal: string } {
  const { source, target } = migrationRoots(at)
  if (source.goalsRel === target.goalsRel && source.archiveRel === target.archiveRel)
    return { refusal: `This project keeps its goals in ${source.goalsRel}/, so there is no legacy store to migrate. Nothing was read or written.` }
  try {
    return { plan: planStoreMigration(new Store(at.root, source), target) }
  } catch (error) {
    if (!(error instanceof StoreMigrationError)) throw error
    return { refusal: `No migration is possible: ${error.message}. Nothing was written.` }
  }
}

/** A human plan summary for /goal migrate; the RPC returns the plan object. */
export function describeMigrationPlan(plan: StoreMigrationPlan): string {
  const lines = [
    `Store migration plan (dry run, writes ${plan.writes}): ${plan.totals.migratable} of ${plan.totals.goals} goal folder(s) move from ${plan.source.goals}/ into ${plan.target.goals}/.`,
    ...plan.goals.map((goal) => `- ${goal.archived ? "archived" : "live"} ${goal.slug}: ${goal.migratable ? "move" : `skip — ${goal.reason ?? "not migratable"}`}`),
    "The legacy copy is never deleted; live, unreadable and conflicting runs are skipped.",
    "Run `/goal migrate confirm` and answer the native owner decision to move exactly these folders.",
  ]
  return lines.join("\n")
}

/** The confirmed move. Re-plans and refuses if the bytes differ from the
 *  reviewed plan, so a folder that changed after review is never copied. */
export function migrateStoreLocked(at: MigrationStore, reviewedDigest: string): { ok: boolean; message: string } {
  const planned = storeMigrationPlan(at)
  if ("refusal" in planned) return { ok: false, message: planned.refusal }
  if (!reviewedDigest || reviewedDigest !== migrationPlanDigest(planned.plan))
    return { ok: false, message: "The store changed since that migration review, so those bytes were not moved. Run /goal migrate again and confirm the fresh plan." }
  try {
    const { source, target } = migrationRoots(at)
    const result = executeStoreMigration(new Store(at.root, source), target, { confirm: true })
    const bytes = result.moved.reduce((sum, goal) => sum + goal.bytes, 0)
    const skipped = result.skipped.length ? ` Skipped: ${result.skipped.map((goal) => `${goal.slug} (${goal.reason})`).join(", ")}.` : ""
    return { ok: true, message: `Moved ${result.writes} goal folder(s) (${bytes} bytes, re-hashed) into ${result.target.goals}/; the legacy copies are retained.${skipped}` }
  } catch (error) {
    return { ok: false, message: `The migration did not complete: ${error instanceof Error ? error.message : String(error)}. The legacy store is untouched.` }
  }
}
