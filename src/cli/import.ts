// T428: `cleo-goal import <file>`: put one goal back from its export (`cleo-goal export --json --slug <slug>`), byte for
// byte. It never overwrites work the export does not hold, and what it replaces is moved aside, never deleted.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, normalize, sep } from "node:path"
import { SLUG_SHAPE } from "../engine/start"
import { canonicalJson, embeddedMismatches, EXPORT_FORMAT, EXPORT_SCHEMA_VERSION, type ExportBundle, type ExportGoal, type ExportHead, exportGoals, exportHead, exportRoots, type ListedFile, PRIMARY_FILES, type RawFile } from "./export"

export type ImportCode = "E_IMPORT_BUNDLE" | "E_IMPORT_NEWER" | "E_IMPORT_ROOT"
export type ImportedGoal = { dir: string; result: "restored" | "same" | "replaced"; head: ExportHead | null; /** Where the replaced folder went. */ replacedTo?: string }
export type ImportResult = { ok: true; slug: string; goals: ImportedGoal[] } | { ok: false; code: ImportCode; reason: string }

const bytes = (file: RawFile) => Buffer.from(file.base64, "base64")
/** A goal's files by path, as one map. */
const filesOf = (goal: ExportGoal): Map<string, ListedFile> =>
  new Map([...PRIMARY_FILES.flatMap((path) => (goal.primary[path] ? [{ path, ...goal.primary[path] }] : [])), ...goal.files].map((file) => [file.path, file]))

/** Why the folder on disk must not be replaced by `goal`; undefined when it holds nothing the export lacks. */
function newerOnDisk(disk: ExportGoal, goal: ExportGoal): string | undefined {
  const [mine, theirs] = [disk.head, goal.head]
  if (mine && theirs) {
    if (mine.runId !== theirs.runId) return `it holds another run (${mine.runId}; the export is of ${theirs.runId}). Archive that goal first (cleo-goal archive)`
    if (mine.revision !== theirs.revision) return mine.revision > theirs.revision ? `run ${mine.runId} is at revision ${mine.revision} there and at ${theirs.revision} in the export` : undefined
  } else if (mine) return `run ${mine.runId} is there and the export holds no run`
  // The same point in the run, or none: only files the export holds whole may be replaced (a ledger may have grown since).
  const held = filesOf(goal)
  for (const [path, file] of filesOf(disk)) {
    const other = held.get(path)
    if (path === "run.json" && !mine) continue
    if (!other) return `${path} is there and not in the export`
    if ("symlink" in file || "symlink" in other ? canonicalJson(file) !== canonicalJson(other) : !bytes(other).subarray(0, file.bytes).equals(bytes(file))) return `${path} there holds something the export does not`
  }
  return undefined
}

const safePath = (path: string) => !!path && !isAbsolute(path) && normalize(path) === path && !path.split(sep).includes("..")

/** Restore the goal of a one-goal export into this project. Checked whole before anything is written. */
export function importGoal(root: string, text: string, now = Date.now()): ImportResult {
  const refuse = (code: ImportCode, reason: string): ImportResult => ({ ok: false, code, reason })
  let bundle: ExportBundle
  try {
    bundle = JSON.parse(text)
  } catch {
    return refuse("E_IMPORT_BUNDLE", "the file is not JSON")
  }
  const slug = bundle?.scope?.slug
  if (bundle?.format !== EXPORT_FORMAT || bundle.schemaVersion !== EXPORT_SCHEMA_VERSION || !slug || !SLUG_SHAPE.test(slug) || !Array.isArray(bundle.goals) || !bundle.goals.length || bundle.goals.some((goal) => goal.slug !== slug || !goal.primary || !Array.isArray(goal.files)))
    return refuse("E_IMPORT_BUNDLE", "the file is not an export of one goal (cleo-goal export --json --slug <slug>)")
  const damaged = embeddedMismatches({ ...bundle, roots: [] })
  if (damaged.length) return refuse("E_IMPORT_BUNDLE", `the export is damaged: ${damaged[0]!.where}: ${damaged[0]!.reason}`)
  const unsafe = bundle.goals.flatMap((goal) => [...filesOf(goal).keys()]).find((path) => !safePath(path))
  if (unsafe !== undefined) return refuse("E_IMPORT_BUNDLE", `the export names a file outside the goal: ${unsafe}`)

  const roots = new Map(exportRoots(root).map((entry) => [entry.kind, entry]))
  const onDisk = new Map(exportGoals(root, { slug }).goals.map((goal) => [goal.rootKind, goal]))
  const work: Array<{ goal: ExportGoal; dir: string; rel: string; result: ImportedGoal["result"] }> = []
  for (const goal of bundle.goals) {
    const target = roots.get(goal.rootKind)
    if (!target) return refuse("E_IMPORT_ROOT", `this project keeps no ${goal.rootKind} goal folder (.cleo/goal-store.json); nothing was restored`)
    const dir = join(target.abs, slug)
    const disk = onDisk.get(goal.rootKind)
    const same = !!disk && canonicalJson([...filesOf(disk).values()]) === canonicalJson([...filesOf(goal).values()])
    const newer = disk && !same ? newerOnDisk(disk, goal.head ? goal : { ...goal, ...headOf(goal) }) : undefined
    if (newer) return refuse("E_IMPORT_NEWER", `${target.rel}/${slug} was left as it is: ${newer}`)
    work.push({ goal, dir, rel: `${target.rel}/${slug}`, result: same ? "same" : existsSync(dir) ? "replaced" : "restored" })
  }

  const goals: ImportedGoal[] = []
  for (const { goal, dir, rel, result } of work) {
    let replacedTo: string | undefined
    if (result !== "same") {
      const stage = join(dirname(dirname(dir)), `.goal-import-${slug}-${process.pid}-${now}`)
      try {
        // Links last, so no file is ever written through one.
        for (const file of [...filesOf(goal).values()].sort((a, b) => Number("symlink" in a) - Number("symlink" in b))) {
          const path = join(stage, file.path)
          mkdirSync(dirname(path), { recursive: true })
          if ("symlink" in file) symlinkSync(file.symlink, path)
          else writeFileSync(path, bytes(file), { mode: 0o600, flush: true })
        }
        mkdirSync(dirname(dir), { recursive: true })
        if (result === "replaced") {
          const archive = roots.get(goal.rootKind.startsWith("legacy") ? "legacy-archive" : "canonical-archive")!
          replacedTo = join(archive.abs, ".replaced", `${slug}-${now}`)
          mkdirSync(dirname(replacedTo), { recursive: true })
          renameSync(dir, replacedTo)
        }
        try {
          renameSync(stage, dir)
        } catch (error) {
          if (replacedTo) renameSync(replacedTo, dir)
          throw error
        }
      } finally {
        rmSync(stage, { recursive: true, force: true })
      }
    }
    goals.push({ dir: rel, result, head: exportHead(dir, slug) ?? null, ...(replacedTo ? { replacedTo } : {}) })
  }
  return { ok: true, slug, goals }
}

/** The head of an export written before exports had one. */
function headOf(goal: ExportGoal): { head?: ExportHead } {
  const raw = goal.primary["run.json"]
  if (!raw) return {}
  try {
    const run = JSON.parse(bytes(raw).toString("utf8"))
    return typeof run?.runId === "string" ? { head: { runId: run.runId, status: run.status, revision: run.revision ?? 0, startedAt: run.createdAt, harness: null, sessionID: run.sessionID, ownerText: null, endedBy: null, endReason: null, dir: "" } } : {}
  } catch {
    return {}
  }
}

export const readBundle = (path: string) => readFileSync(path === "-" ? 0 : path, "utf8")
