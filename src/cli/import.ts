// T428: `cleo-goal import <file>`: put one goal back from its export (`cleo-goal export --json --slug <slug>`), byte for
// byte. It never replaces newer work or another run, and what it replaces is moved aside, never deleted. The new folder is
// written whole beside the store first; an import stopped between the two renames is finished with `import --finish`.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, normalize, sep } from "node:path"
import { SLUG_SHAPE } from "../engine/start"
import { why } from "../util/why"
import { canonicalJson, embeddedMismatches, EXPORT_FORMAT, EXPORT_SCHEMA_VERSION, type ExportBundle, type ExportGoal, type ExportHead, exportHead, exportRoots, type ListedFile, PRIMARY_FILES, type RawFile, readGoalFolder, type RootKind, runIn } from "./export"

export type ImportCode = "E_IMPORT_BUNDLE" | "E_IMPORT_NEWER" | "E_IMPORT_ROOT" | "E_IMPORT_NONE"
export type ImportedGoal = {
  dir: string
  result: "restored" | "same" | "replaced"
  head: ExportHead | null
  /** Where the replaced folder went. */
  replacedTo?: string
  /** Files the replaced folder had and the export does not; they are kept only there. */
  onlyInReplaced?: string[]
}
export type ImportResult = { ok: true; slug: string; goals: ImportedGoal[] } | { ok: false; code: ImportCode; reason: string }

type Root = ReturnType<typeof exportRoots>[number]

const bytes = (file: RawFile) => Buffer.from(file.base64, "base64")
/** A goal's files by path, as one map. */
const filesOf = (goal: ExportGoal): Map<string, ListedFile> =>
  new Map([...PRIMARY_FILES.flatMap((path) => (goal.primary[path] ? [{ path, ...goal.primary[path] }] : [])), ...goal.files].map((file) => [file.path, file]))
const contentOf = (goal: ExportGoal | undefined) => (goal ? canonicalJson([...filesOf(goal).values()]) : "")
const runOf = (goal: ExportGoal) => (goal.primary["run.json"] ? runIn(bytes(goal.primary["run.json"]).toString("utf8")) : undefined)

/** Why the folder on disk must not be replaced by `goal`. */
function newerOnDisk(disk: ExportGoal, goal: ExportGoal): string | undefined {
  const [mine, theirs] = [runOf(disk), runOf(goal)]
  if (mine && theirs) {
    if (mine.runId !== theirs.runId) return `it holds another run (${mine.runId}; the export is of ${theirs.runId}). Archive that goal first (cleo-goal archive)`
    const [here, there] = [mine.revision ?? 0, theirs.revision ?? 0]
    if (here !== there) return here > there ? `run ${mine.runId} is at revision ${here} there and at ${there} in the export` : undefined
  } else if (mine) return `run ${mine.runId} is there and the export holds no run`
  // The same point in the run, or no run to compare: only files the export holds whole may be replaced (a ledger may have grown since).
  const held = filesOf(goal)
  for (const [path, file] of filesOf(disk)) {
    const other = held.get(path)
    if (path === "run.json" && !mine) continue
    if (!other) return `${path} is there and not in the export`
    if ("symlink" in file || "symlink" in other ? canonicalJson(file) !== canonicalJson(other) : !bytes(other).subarray(0, file.bytes).equals(bytes(file))) return `${path} there holds something the export does not`
  }
  return undefined
}

/** What is wrong with the paths a bundle names: every one must stay inside the goal folder, links included. */
function unsafePath(goal: ExportGoal): string | undefined {
  const files = filesOf(goal)
  return [...files.keys()].find((path) => {
    if (!path || isAbsolute(path) || normalize(path) !== path || path.split(sep).includes("..")) return true
    const parts = path.split(sep)
    return parts.some((_, i) => i > 0 && files.has(parts.slice(0, i).join(sep)))
  })
}

/** The goal folder on disk, also one that lost its goal.yaml; undefined when nothing is there. */
function onDisk(root: Root, slug: string): ExportGoal | "not-a-folder" | undefined {
  const stat = lstatSync(join(root.abs, slug), { throwIfNoEntry: false })
  if (!stat) return undefined
  return stat.isDirectory() ? readGoalFolder(root, slug, [], false) : "not-a-folder"
}

/** Why `goal` must not be put at `root` now, or what is there. */
function check(roots: Map<RootKind, Root>, root: Root, goal: ExportGoal): { refusal: string } | { disk: ExportGoal | undefined; same: boolean } {
  const disk = onDisk(root, goal.slug)
  if (disk === "not-a-folder") return { refusal: "it is a link or a file, not a goal folder" }
  if (disk && contentOf(disk) === contentOf(goal)) return { disk, same: true }
  const newer = disk ? newerOnDisk(disk, goal) : undefined
  if (newer) return { refusal: newer }
  // A goal that was archived since must not come back beside its archive, nor an archived copy beside the live goal.
  const run = runOf(goal)
  for (const other of roots.values()) {
    if (!run || other.kind.endsWith("-archive") === root.kind.endsWith("-archive")) continue
    const copy = onDisk(other, goal.slug)
    const held = copy && copy !== "not-a-folder" ? runOf(copy) : undefined
    if (held?.runId === run.runId && (held.revision ?? 0) >= (run.revision ?? 0)) return { refusal: `run ${run.runId} is in ${other.rel}/${goal.slug} (${held.status}, revision ${held.revision ?? 0})` }
  }
  return { disk, same: false }
}

const READY = /^\.goal-import-ready-(canonical|canonical-archive|legacy|legacy-archive)-(\d+)-([a-z0-9][a-z0-9-]*)$/

/** Imports that stopped after the old folder was moved away and before the new one was in place. */
export function interruptedImports(root: string): Array<{ slug: string; stage: string; target: string; command: string }> {
  return exportRoots(root).flatMap(({ kind, abs }) => {
    const parent = dirname(abs)
    if (!existsSync(parent)) return []
    return readdirSync(parent).flatMap((name) => {
      const found = READY.exec(name)
      if (!found || found[1] !== kind) return []
      const target = join(abs, found[3]!)
      return existsSync(target) ? [] : [{ slug: found[3]!, stage: join(parent, name), target, command: `cleo-goal import --finish ${found[3]}` }]
    })
  })
}

/** Put the folder of an interrupted import in place. */
export function finishImport(root: string, slug: string): ImportResult {
  const waiting = interruptedImports(root).filter((entry) => entry.slug === slug)
  if (!waiting.length) return { ok: false, code: "E_IMPORT_NONE", reason: `no import of goal "${slug}" waits to be finished here` }
  const goals = waiting.map(({ stage, target }) => {
    if (!existsSync(target)) {
      mkdirSync(dirname(target), { recursive: true })
      renameSync(stage, target)
    }
    return { dir: target, result: "restored" as const, head: exportHead(target) ?? null }
  })
  return { ok: true, slug, goals }
}

/** Restore the goal of a one-goal export into this project. Checked whole before anything is written. `moved` is for tests. */
export function importGoal(root: string, text: string, options: { now?: number; staged?: () => void; moved?: () => void } = {}): ImportResult {
  const now = options.now ?? Date.now()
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
  const unsafe = bundle.goals.map(unsafePath).find((path) => path !== undefined)
  if (unsafe !== undefined) return refuse("E_IMPORT_BUNDLE", `the export names a path that is not safely inside the goal: ${unsafe}`)

  const roots = new Map(exportRoots(root).map((entry) => [entry.kind, entry]))
  for (const goal of bundle.goals) {
    const target = roots.get(goal.rootKind)
    if (!target) return refuse("E_IMPORT_ROOT", `this project keeps no ${goal.rootKind} goal folder (.cleo/goal-store.json); nothing was restored`)
    const checked = check(roots, target, goal)
    if ("refusal" in checked) return refuse("E_IMPORT_NEWER", `${target.rel}/${slug} was left as it is: ${checked.refusal}`)
  }

  const goals: ImportedGoal[] = []
  for (const goal of bundle.goals) {
    const target = roots.get(goal.rootKind)!
    const dir = join(target.abs, slug)
    const done = (result: ImportedGoal["result"], more: Partial<ImportedGoal> = {}) => goals.push({ dir: `${target.rel}/${slug}`, result, head: exportHead(dir) ?? null, ...more })
    const partial = join(dirname(target.abs), `.goal-import-partial-${process.pid}-${now}-${slug}`)
    const stage = join(dirname(target.abs), `.goal-import-ready-${goal.rootKind}-${now}-${slug}`)
    let keep = false
    try {
      for (const file of filesOf(goal).values()) {
        const path = join(partial, file.path)
        mkdirSync(dirname(path), { recursive: true })
        if ("symlink" in file) symlinkSync(file.symlink, path)
        else writeFileSync(path, bytes(file), { mode: 0o600, flush: true })
      }
      options.staged?.()
      // The goal may have moved on while the copy was written: look again right before the swap.
      const checked = check(roots, target, goal)
      if ("refusal" in checked) return refuse("E_IMPORT_NEWER", `${target.rel}/${slug} was left as it is: ${checked.refusal}`)
      if (checked.same) {
        done("same")
        continue
      }
      mkdirSync(target.abs, { recursive: true })
      renameSync(partial, stage)
      if (!checked.disk) {
        renameSync(stage, dir)
        done("restored")
        continue
      }
      const archive = roots.get(goal.rootKind.startsWith("legacy") ? "legacy-archive" : "canonical-archive") ?? roots.get("legacy-archive")!
      const replaced = { ...archive, abs: join(archive.abs, ".replaced", String(now)) }
      const replacedTo = join(replaced.abs, slug)
      mkdirSync(replaced.abs, { recursive: true })
      renameSync(dir, replacedTo)
      // Nobody can write to it by its name any more. A write that came in since the check wins: put it back.
      if (contentOf(readGoalFolder(replaced, slug, [], false)) !== contentOf(checked.disk) && !existsSync(dir)) {
        renameSync(replacedTo, dir)
        return refuse("E_IMPORT_NEWER", `${target.rel}/${slug} was left as it is: it was written to during the import; export it and compare`)
      }
      keep = true
      options.moved?.()
      try {
        renameSync(stage, dir)
      } catch (error) {
        throw new Error(`the restored goal could not be put in place (${why(error)}); it is whole at ${stage}, and the folder it replaces at ${replacedTo}`)
      }
      const held = filesOf(goal)
      const only = [...filesOf(checked.disk).keys()].filter((path) => !held.has(path))
      done("replaced", { replacedTo, ...(only.length ? { onlyInReplaced: only } : {}) })
    } finally {
      rmSync(partial, { recursive: true, force: true })
      // Once the old folder is away, a stage left here is the goal: interruptedImports names it.
      if (!keep) rmSync(stage, { recursive: true, force: true })
    }
  }
  return { ok: true, slug, goals }
}

export const readBundle = (path: string) => readFileSync(path === "-" ? 0 : path, "utf8")
