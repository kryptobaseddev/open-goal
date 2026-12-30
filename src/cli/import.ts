// T428: `cleo-goal import <file>`: put one goal back from its export (`cleo-goal export --json --slug <slug>`), byte for
// byte. It never replaces newer work or another run, and what it replaces is moved aside, never deleted. The new folder is
// written whole beside the store first; an import stopped between the two renames is finished with `import --finish`.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, isAbsolute, join, normalize, sep } from "node:path"
import { SLUG_SHAPE } from "../engine/start"
import { why } from "../util/why"
import { canonicalJson, embeddedMismatches, EXPORT_FORMAT, EXPORT_SCHEMA_VERSION, type ExportBundle, type ExportGoal, type ExportHead, exportHead, exportRoots, type ListedFile, PRIMARY_FILES, type RawFile, readGoalFolder, type RootKind, runIn } from "./export"

export type ImportCode = "E_IMPORT_BUNDLE" | "E_IMPORT_NEWER" | "E_IMPORT_ROOT" | "E_IMPORT_DAMAGED" | "E_IMPORT_NONE" | "E_IMPORT_RUNNING"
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

/** One name for every spelling a disk may take for the same file: macOS and Windows ignore case, macOS also the Unicode form. */
const fold = (path: string) => path.normalize("NFD").toUpperCase().toLowerCase().normalize("NFD")

/** What is wrong with the paths a bundle names: every one must stay inside the goal folder, links included. */
function unsafePath(goal: ExportGoal): string | undefined {
  const paths = [...filesOf(goal).keys()]
  const files = new Set(paths.map(fold))
  return paths.find((path) => {
    if (!path || isAbsolute(path) || normalize(path) !== path || path.split(sep).includes("..")) return true
    const parts = path.split(sep)
    return parts.some((_, i) => i > 0 && files.has(fold(parts.slice(0, i).join(sep))))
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

const READY = /^\.goal-import-ready-(canonical|canonical-archive|legacy|legacy-archive)-(\d+)-(\d+)-([a-z0-9][a-z0-9-]*)$/
/** An import has long ended after this, even if another process now has its number. */
const IMPORTING_MS = 10 * 60_000

type Stage = { root: Root; path: string; slug: string; goal: ExportGoal; running: boolean }

/** The whole goal folders that imports wrote and did not put in place. */
function stages(root: string): Stage[] {
  return exportRoots(root).flatMap((store) => {
    const parent = dirname(store.abs)
    if (!existsSync(parent)) return []
    return readdirSync(parent).flatMap((name) => {
      const [, kind, pid, at, slug] = READY.exec(name) ?? []
      if (kind !== store.kind || !slug) return []
      const goal = { ...readGoalFolder({ ...store, abs: parent }, name, [], false), slug }
      return [{ root: store, path: join(parent, name), slug, goal, running: Date.now() - Number(at) < IMPORTING_MS && alive(Number(pid)) }]
    })
  })
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

const revisionOf = (goal: ExportGoal) => runOf(goal)?.revision ?? 0
/** The newest stage per place that may still be put there; with the refusals of the others. */
function waiting(root: string, slug?: string): { ready: Stage[]; refusal?: string } {
  const roots = new Map(exportRoots(root).map((entry) => [entry.kind, entry]))
  const ready = new Map<string, Stage>()
  let refusal: string | undefined
  for (const stage of stages(root)) {
    if ((slug !== undefined && stage.slug !== slug) || existsSync(join(stage.root.abs, stage.slug))) continue
    const checked = check(roots, stage.root, stage.goal)
    if ("refusal" in checked) {
      refusal = checked.refusal
      continue
    }
    const key = `${stage.root.kind}/${stage.slug}`
    const other = ready.get(key)
    if (!other || revisionOf(stage.goal) > revisionOf(other.goal)) ready.set(key, stage)
  }
  return { ready: [...ready.values()], ...(refusal ? { refusal } : {}) }
}

/** Imports that stopped, or still are, between moving the old folder away and putting the new one in place. */
export function interruptedImports(root: string): Array<{ slug: string; running: boolean; command: string; message: string }> {
  return waiting(root).ready.map(({ slug, running }) => {
    const command = `cleo-goal import --finish ${slug}`
    return { slug, running, command, message: running ? `an import of goal "${slug}" is running; try again in a moment` : `an import of goal "${slug}" was stopped half way; nothing is lost. Finish it with: ${command}` }
  })
}

/** A free place for a folder that is moved aside. */
function asidePath(roots: Map<RootKind, Root>, kind: RootKind, slug: string, now: number): { root: Root; path: string } {
  const archive = roots.get(kind.startsWith("legacy") ? "legacy-archive" : "canonical-archive") ?? roots.get("legacy-archive")!
  for (let n = 0; ; n++) {
    const root = { ...archive, abs: join(archive.abs, ".replaced", n ? `${now}-${n}` : String(now)) }
    if (existsSync(join(root.abs, slug))) continue
    mkdirSync(root.abs, { recursive: true })
    return { root, path: join(root.abs, slug) }
  }
}

/** Move the stages aside that the goal now in place has overtaken, so none is offered later. */
function clearStages(root: string, placed: ExportGoal, now: number): void {
  const roots = new Map(exportRoots(root).map((entry) => [entry.kind, entry]))
  for (const stage of stages(root)) {
    if (stage.running || stage.slug !== placed.slug || stage.root.kind !== placed.rootKind || runOf(stage.goal)?.runId !== runOf(placed)?.runId || revisionOf(stage.goal) > revisionOf(placed)) continue
    try {
      renameSync(stage.path, asidePath(roots, stage.root.kind, stage.slug, now).path)
    } catch {
      // another import moved it
    }
  }
}

/** Put the folder of an interrupted import in place, checked like any import. */
export function finishImport(root: string, slug: string, now = Date.now()): ImportResult {
  const { ready, refusal } = waiting(root, slug)
  if (ready.some((stage) => stage.running)) return { ok: false, code: "E_IMPORT_RUNNING", reason: `the import of goal "${slug}" is still running` }
  const goals: ImportedGoal[] = []
  for (const { root: target, path, goal } of ready) {
    const dir = join(target.abs, slug)
    try {
      mkdirSync(target.abs, { recursive: true })
      renameSync(path, dir)
    } catch (error) {
      // Another --finish was quicker.
      if (existsSync(dir)) continue
      throw error
    }
    clearStages(root, goal, now)
    goals.push({ dir: `${target.rel}/${slug}`, result: "restored", head: exportHead(dir) ?? null })
  }
  if (goals.length) return { ok: true, slug, goals }
  return refusal ? { ok: false, code: "E_IMPORT_NEWER", reason: `the stopped import of goal "${slug}" is out of date and was left where it is: ${refusal}` } : { ok: false, code: "E_IMPORT_NONE", reason: `no import of goal "${slug}" waits to be finished here` }
}

/** Restore the goal of a one-goal export into this project. Checked whole before anything is written. `moved` is for tests. */
export function importGoal(root: string, text: string, options: { now?: number; /** Replace a good goal with a damaged copy. */ damaged?: boolean; staged?: () => void; checked?: () => void; moved?: () => void } = {}): ImportResult {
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
    const stage = join(dirname(target.abs), `.goal-import-ready-${goal.rootKind}-${process.pid}-${now}-${slug}`)
    let keep = false
    try {
      // Links last, so that nothing is ever written through one.
      for (const file of [...filesOf(goal).values()].sort((a, b) => Number("symlink" in a) - Number("symlink" in b))) {
        const path = join(partial, file.path)
        mkdirSync(dirname(path), { recursive: true })
        if ("symlink" in file) symlinkSync(file.symlink, path)
        else writeFileSync(path, bytes(file), { mode: 0o600, flush: true })
      }
      const written = { ...readGoalFolder({ ...target, abs: dirname(partial) }, basename(partial), [], false), slug }
      if (contentOf(written) !== contentOf(goal)) return refuse("E_IMPORT_BUNDLE", "this disk cannot hold the export exactly (two of its names are one here); nothing was restored")
      options.staged?.()
      // The goal may have moved on while the copy was written: look again right before the swap.
      const checked = check(roots, target, goal)
      if ("refusal" in checked) return refuse("E_IMPORT_NEWER", `${target.rel}/${slug} was left as it is: ${checked.refusal}`)
      if (checked.same) {
        done("same")
        continue
      }
      const damage = exportHead(partial)?.damage
      if (checked.disk && damage && !options.damaged && !exportHead(dir)?.damage)
        return refuse("E_IMPORT_DAMAGED", `${target.rel}/${slug} was left as it is: the export is damaged (${damage}) and the goal there is not. --damaged replaces it all the same`)
      mkdirSync(target.abs, { recursive: true })
      renameSync(partial, stage)
      options.checked?.()
      // T436: another import may have been quicker since the check. The same goal in place is what was asked for; anything else stays.
      const overtaken = (): ImportResult | "same" => {
        const now = check(roots, target, goal)
        if (!("refusal" in now) && now.same) return "same"
        return "refusal" in now || now.disk
          ? refuse("E_IMPORT_NEWER", `another import put ${target.rel}/${slug} in place at the same moment; it was left as it is${"refusal" in now ? ` (${now.refusal})` : ""}. Read the goal's status before you import again`)
          : refuse("E_IMPORT_RUNNING", `another import is moving ${target.rel}/${slug} right now; nothing was changed here. Try again in a moment`)
      }
      if (!checked.disk) {
        try {
          renameSync(stage, dir)
        } catch (error) {
          if (!existsSync(dir)) throw error
          const other = overtaken()
          if (other !== "same") return other
          done("same")
          continue
        }
        clearStages(root, goal, now)
        done("restored")
        continue
      }
      const { root: replaced, path: replacedTo } = asidePath(roots, goal.rootKind, slug, now)
      try {
        renameSync(dir, replacedTo)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        const other = overtaken()
        if (other !== "same") return other
        done("same")
        continue
      }
      // Nobody can write to it by its name any more. A write that came in since the check wins: put it back.
      if (contentOf(readGoalFolder(replaced, slug, [], false)) !== contentOf(checked.disk) && !existsSync(dir)) {
        renameSync(replacedTo, dir)
        const other = overtaken()
        if (other === "same") {
          done("same")
          continue
        }
        return refuse("E_IMPORT_NEWER", `${target.rel}/${slug} was left as it is: it was written to during the import; export it and compare`)
      }
      keep = true
      options.moved?.()
      try {
        renameSync(stage, dir)
      } catch (error) {
        if (existsSync(dir)) {
          keep = false
          const other = overtaken()
          if (other !== "same") return other
          done("same", { replacedTo })
          continue
        }
        throw new Error(`the restored goal could not be put in place (${why(error)}); it is whole at ${stage}, and the folder it replaces at ${replacedTo}`)
      }
      clearStages(root, goal, now)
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
