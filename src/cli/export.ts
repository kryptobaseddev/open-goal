// `ocg export --json`: a deterministic, read-only bundle of every goal folder in
// both store roots (canonical .cleo and legacy .opencode, live and archived).
// It is the oracle CLEO's `cleo goal import` is checked against before any
// goal store is retired: the import must reproduce each bundle byte-for-byte,
// and `ocg export --verify <bundle>` proves a bundle still matches the disk.
//
// Read-only by construction: this module only stats and reads files. The bin
// writes --out, and refuses a path inside any goal store.
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, type Stats } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { parse } from "yaml"
import { checkLockSettled } from "../contract/provider"
import { isTerminal, type RunState } from "../engine/state"
import { LEGACY_ARCHIVE_REL, LEGACY_GOALS_REL, resolveStoreRoots } from "../engine/store-root"
import { why } from "../util/why"
import { RECEIPT_TOKEN_PREFIX } from "../engine/goal-wait"

export const EXPORT_SCHEMA_VERSION = 1
export const EXPORT_FORMAT = "cleo-goal-export"

export const ROOT_KINDS = ["canonical", "canonical-archive", "legacy", "legacy-archive"] as const
export type RootKind = (typeof ROOT_KINDS)[number]

/** The files CLEO imports as goal state; their raw bytes travel in the bundle. */
export const PRIMARY_FILES = ["decisions.jsonl", "goal.yaml", "ledger.jsonl", "run.json"] as const
export type PrimaryFile = (typeof PRIMARY_FILES)[number]

export type RawFile = { base64: string; bytes: number; sha256: string }
/** Any other file, with its raw bytes embedded so a delete after import loses
 *  nothing, or a symlink recorded by its target string (never followed). */
export type ListedFile = ({ path: string } & RawFile) | { path: string; symlink: string }

export type ExportGoal = {
  slug: string
  rootKind: RootKind
  /** Project-relative POSIX folder, e.g. .opencode/goals-archive/cleo-t001. */
  dir: string
  /** null = the file is absent from the folder. */
  primary: Record<PrimaryFile, RawFile | null>
  /** Every other file under the folder, recursively, by POSIX path relative to
   *  it, bytes embedded (evidence/ included). */
  files: ListedFile[]
  /** T428: what the copy is of, so a reader need not decode run.json; only in an export of one goal. */
  head?: ExportHead
}

/** A run as an export of one goal names it. `revision` only rises within one runId; every start makes a new runId. */
export type ExportHead = {
  /** null, like status, startedAt and sessionID, when run.json cannot be read as a run (`damage` says so). */
  runId: string | null
  status: string | null
  revision: number
  startedAt: number | null
  harness: string | null
  sessionID: string | null
  /** What is lost in this copy: its run, the contract it was locked with, or the start of its history. A better older copy should be kept. */
  damage: string | null
  /** The owner's words, verbatim, from the contract the run was locked with. */
  ownerText: string | null
  /** Who ended the run, null while it is open. Only `owner` means the owner gave the goal up; `lead` is an abort run from an agent's shell. */
  endedBy: "owner" | "lead" | "engine" | "session-gone" | "unknown" | null
  endReason: string | null
  /** The history: its lines, those a crash left unreadable (every reader skips them), and whether the run's start is in it. */
  ledger: { lines: number; unreadable: number; started: boolean }
  /** The goal folder this was read from, absolute: another worktree of the project has its own. */
  dir: string
}

export type ExportRoot = {
  kind: RootKind
  dir: string
  exists: boolean
  /** Entries in the store directory that are not goal folders (no goal.yaml):
   *  store-level state such as owner or launch-approval files, bytes embedded
   *  so an import cannot drop them. Omitted from a --slug export. */
  strays?: ListedFile[]
}

export type ExportBundle = {
  schemaVersion: typeof EXPORT_SCHEMA_VERSION
  format: typeof EXPORT_FORMAT
  scope: { slug: string | null }
  roots: ExportRoot[]
  goals: ExportGoal[]
}

export class ExportError extends Error {}

/** An entry that is neither a regular file, a directory nor a symlink. It is
 *  only lstat-ed, never opened: reading a FIFO or a device can block forever. */
export type NonRegularKind = "fifo" | "socket" | "char-device" | "block-device" | "unknown"
export type NonRegularEntry = { path: string; kind: NonRegularKind }

/** The export fails closed when a goal folder or a store root holds a FIFO,
 *  socket or device: the bundle cannot carry its bytes, so it is not lossless.
 *  entries name each one by project-relative POSIX path. */
export class NonRegularEntryError extends ExportError {
  constructor(readonly entries: NonRegularEntry[]) {
    super(`non-regular entries cannot be exported: ${entries.map((e) => `${e.path} (${e.kind})`).join(", ")}`)
  }
}

/** Each kind is checked explicitly; anything else is "unknown" and still fails closed. */
export const nonRegularKind = (stat: Pick<Stats, "isBlockDevice" | "isCharacterDevice" | "isFIFO" | "isSocket">): NonRegularKind =>
  stat.isFIFO()
    ? "fifo"
    : stat.isSocket()
      ? "socket"
      : stat.isCharacterDevice()
        ? "char-device"
        : stat.isBlockDevice()
          ? "block-device"
          : "unknown"

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex")
/** Code-unit order: locale-independent, so the bytes match on every machine. */
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** JSON with every object's keys sorted, two-space indent, trailing newline. */
export function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort)
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {}
      for (const key of Object.keys(v as Record<string, unknown>).sort(byName)) out[key] = sort((v as Record<string, unknown>)[key])
      return out
    }
    return v
  }
  return `${JSON.stringify(sort(value), null, 2)}\n`
}

const rawFile = (path: string): RawFile => {
  const data = readFileSync(path)
  return { base64: data.toString("base64"), bytes: data.length, sha256: sha256(data) }
}

/** Every file under dir, recursively, sorted; skip names at the top level.
 *  A non-regular entry is pushed to special (by base/path) and never read. */
function listFiles(dir: string, base: string, special: NonRegularEntry[], skip: ReadonlySet<string> = new Set(), prefix = ""): ListedFile[] {
  const out: ListedFile[] = []
  for (const name of readdirSync(dir).sort(byName)) {
    // T455: a wait's receipt token is a capability, kept beside the goal and never exported; the run says that one is kept.
    if (!prefix && (skip.has(name) || name.startsWith(RECEIPT_TOKEN_PREFIX))) continue
    const abs = join(dir, name)
    const rel = prefix ? `${prefix}/${name}` : name
    const stat = lstatSync(abs)
    if (stat.isSymbolicLink()) out.push({ path: rel, symlink: readlinkSync(abs) })
    else if (stat.isDirectory()) out.push(...listFiles(abs, base, special, skip, rel))
    else if (stat.isFile()) out.push({ path: rel, ...rawFile(abs) })
    else special.push({ path: `${base}/${rel}`, kind: nonRegularKind(stat) })
  }
  return out
}

/** Who ended `run`, as its last `aborted` ledger line says. */
function endedBy(run: RunState, events: Record<string, unknown>[]): ExportHead["endedBy"] {
  if (!isTerminal(run.status)) return null
  if (run.status === "complete" || run.status === "failed") return "engine"
  const { reason, actorSessionID } = (run.status === "aborted" && events.findLast((event) => event.type === "aborted")) || {}
  if (reason === "session deleted") return "session-gone"
  if (reason === "decider" || reason === "retired by internal decision") return "engine"
  if (reason === "owner") return actorSessionID ? "lead" : "owner"
  return "unknown"
}

/** The bytes of the contract the run in `folder` is locked with, proven by its lock; undefined when no copy is left. */
export function lockedText(folder: string, run: Pick<RunState, "runId" | "lock">): string | undefined {
  const evidence = join(folder, "evidence", run.runId)
  // An amended run is locked with contract-<lock>.yaml, any other with contract.yaml.
  for (const path of [join(evidence, `contract-${run.lock}.yaml`), join(evidence, "contract.yaml"), join(folder, "goal.yaml")])
    try {
      const text = readFileSync(path, "utf8")
      if (checkLockSettled(text, run.lock).ok) return text
    } catch {
      // absent, or not a contract: the next copy may be good
    }
  return undefined
}

/** The owner's words exactly as the contract holds them: the parsed contract trims them. */
export function ownerWords(contract: string): string | null {
  try {
    const intent = parse(contract)?.intent
    const words = typeof intent === "string" ? intent : intent?.verbatim
    return typeof words === "string" ? words : null
  } catch {
    return null
  }
}

/** The run a run.json holds; undefined when it is not readable as one. */
export function runIn(text: string): RunState | undefined {
  try {
    const run = JSON.parse(text)
    return typeof run?.runId === "string" ? run : undefined
  } catch {
    return undefined
  }
}

/** The head of the goal in `folder`; undefined for a goal that never ran. */
export function exportHead(folder: string): ExportHead | undefined {
  const read = (file: string) => {
    try {
      return readFileSync(join(folder, file), "utf8")
    } catch {
      return ""
    }
  }
  if (!existsSync(join(folder, "run.json"))) return undefined
  const run = runIn(read("run.json"))
  const contract = run && lockedText(folder, run)
  const lines = read("ledger.jsonl").split("\n").filter(Boolean)
  const events = lines.flatMap((line) => {
    try {
      return [JSON.parse(line) as Record<string, unknown>]
    } catch {
      return []
    }
  })
  const ledger = { lines: lines.length, unreadable: lines.length - events.length, started: run !== undefined && events.some((event) => event.type === "start" && event.runId === run.runId) }
  const dir = resolve(folder)
  if (!run) return { runId: null, status: null, revision: 0, startedAt: null, harness: null, sessionID: null, damage: "run.json cannot be read as a run", ownerText: null, endedBy: null, endReason: null, ledger, dir }
  const ownerText = contract === undefined ? null : ownerWords(contract)
  return {
    runId: run.runId,
    status: run.status,
    revision: run.revision ?? 0,
    startedAt: run.createdAt,
    harness: run.bound?.harness ?? run.harness?.name ?? null,
    sessionID: run.bound?.sessionID ?? run.sessionID,
    damage: ownerText === null ? "no readable copy of the contract the run was locked with is left" : ledger.started ? null : `ledger.jsonl does not hold the start of run ${run.runId}`,
    ownerText,
    endedBy: endedBy(run, events),
    endReason: isTerminal(run.status) ? (run.reason ?? null) : null,
    ledger,
    dir,
  }
}

const isGoalFolder = (abs: string) => {
  const stat = lstatSync(abs)
  return stat.isDirectory() && existsSync(join(abs, "goal.yaml"))
}

/** The four store roots of a project, in bundle order. An active store pinned
 *  to the legacy path (.cleo/goal-store.json) is reported once, as legacy. */
export function exportRoots(root: string): { kind: RootKind; abs: string; rel: string }[] {
  const roots = resolveStoreRoots(root)
  const all = [
    { kind: "canonical" as const, abs: roots.goals, rel: roots.goalsRel },
    { kind: "canonical-archive" as const, abs: roots.archive, rel: roots.archiveRel },
    { kind: "legacy" as const, abs: roots.legacy.goals, rel: LEGACY_GOALS_REL },
    { kind: "legacy-archive" as const, abs: roots.legacy.archive, rel: LEGACY_ARCHIVE_REL },
  ]
  const legacy = new Set([roots.legacy.goals, roots.legacy.archive])
  return all.filter((r) => r.kind.startsWith("legacy") || !legacy.has(r.abs))
}

/** One goal folder, whatever is left in it. */
export function readGoalFolder({ kind, abs, rel }: { kind: RootKind; abs: string; rel: string }, slug: string, special: NonRegularEntry[], withHead: boolean): ExportGoal {
  const folder = join(abs, slug)
  const primary = {} as Record<PrimaryFile, RawFile | null>
  for (const file of PRIMARY_FILES) {
    const path = join(folder, file)
    primary[file] = existsSync(path) && lstatSync(path).isFile() ? rawFile(path) : null
  }
  // A primary name that is not a regular file (a symlink, a directory) is
  // not raw state; it stays in files so the mismatch is visible.
  const skip = new Set<string>(PRIMARY_FILES.filter((file) => primary[file] !== null))
  const head = withHead ? exportHead(folder) : undefined
  return { slug, rootKind: kind, dir: `${rel}/${slug}`, primary, files: listFiles(folder, `${rel}/${slug}`, special, skip), ...(head ? { head } : {}) }
}

/** Build the bundle. Reads only; never creates or touches a goal folder. */
export function exportGoals(root: string, options: { slug?: string } = {}): ExportBundle {
  const slug = options.slug
  if (slug !== undefined && (!slug || slug.includes("/") || slug.includes("\\") || slug === "." || slug === ".."))
    throw new ExportError(`invalid --slug "${slug}"`)
  const roots: ExportRoot[] = []
  const goals: ExportGoal[] = []
  const special: NonRegularEntry[] = []
  for (const { kind, abs, rel } of exportRoots(root)) {
    const exists = existsSync(abs) && lstatSync(abs).isDirectory()
    const names = exists ? readdirSync(abs).sort(byName) : []
    const folders = names.filter((name) => isGoalFolder(join(abs, name)))
    if (slug === undefined) {
      const goalSet = new Set(folders)
      roots.push({ kind, dir: rel, exists, strays: exists ? listFiles(abs, rel, special, goalSet) : [] })
    } else roots.push({ kind, dir: rel, exists })
    for (const name of folders) {
      if (slug !== undefined && name !== slug) continue
      goals.push(readGoalFolder({ kind, abs, rel }, name, special, slug !== undefined))
    }
  }
  if (special.length) throw new NonRegularEntryError(special)
  return { schemaVersion: EXPORT_SCHEMA_VERSION, format: EXPORT_FORMAT, scope: { slug: slug ?? null }, roots, goals }
}

const SETTLE_MS = 25
const SETTLE_TRIES = 200
/** A temporary file younger than this belongs to a write in progress; an older one was left by a crash and is exported like any file. */
const WRITING_MS = 2_000

/** T428: the export of a store that may be in use: read until two reads a moment apart agree, so no half-made change is in it. */
export function exportSettled(root: string, options: { slug?: string } = {}): string {
  let last: string | undefined
  let error: unknown
  for (let i = 0; i < SETTLE_TRIES; i++) {
    let text: string | undefined
    try {
      const bundle = exportGoals(root, options)
      const writing = bundle.goals.some((goal) => goal.files.some(({ path }) => path.endsWith(".tmp") && Date.now() - lstatSync(join(root, goal.dir, path)).mtimeMs < WRITING_MS))
      if (!writing) text = canonicalJson(bundle)
    } catch (caught) {
      // A file listed and then renamed away is a change in progress; anything else is an answer.
      if ((caught as NodeJS.ErrnoException)?.code !== "ENOENT") throw caught
      error = caught
    }
    if (text !== undefined && text === last) return text
    last = text
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SETTLE_MS)
  }
  throw new ExportError(`the goal store kept changing while it was read${error ? ` (${why(error)})` : ""}; try again`)
}

export type Mismatch = { where: string; reason: string }
export type VerifyResult = { ok: boolean; goals: number; mismatches: Mismatch[] }

const goalKey = (g: { rootKind: string; slug: string }) => `${g.rootKind}/${g.slug}`

/** Every embedded payload must decode to bytes that match its own sha256 and
 *  size: a bundle that cannot restore a byte is not a lossless bundle. */
export function embeddedMismatches(bundle: ExportBundle): Mismatch[] {
  const mismatches: Mismatch[] = []
  const checkRaw = (where: string, raw: unknown) => {
    if (!raw || typeof raw !== "object" || "symlink" in raw) return
    const r = raw as Partial<RawFile>
    if (typeof r.base64 !== "string") return void mismatches.push({ where, reason: "embedded bytes are missing" })
    const data = Buffer.from(r.base64, "base64")
    if (data.toString("base64") !== r.base64 || sha256(data) !== r.sha256 || data.length !== r.bytes) mismatches.push({ where, reason: "embedded bytes do not match their sha256 or size" })
  }
  for (const goal of bundle.goals) {
    for (const file of PRIMARY_FILES) checkRaw(`${goalKey(goal)}/${file}`, goal.primary?.[file])
    for (const file of goal.files ?? []) checkRaw(`${goalKey(goal)}/${file.path}`, file)
  }
  for (const r of bundle.roots) for (const file of r.strays ?? []) checkRaw(`${r.kind}:${file.path}`, file)
  return mismatches
}

/**
 * Check a bundle against the disk: each embedded file must hash to its own
 * sha256, and a fresh export of the same scope must equal the bundle goal by
 * goal and root by root. Any difference is a mismatch; ok is true only when
 * there are none.
 */
export function verifyBundle(root: string, text: string): VerifyResult {
  let bundle: ExportBundle
  try {
    bundle = JSON.parse(text)
  } catch {
    return { ok: false, goals: 0, mismatches: [{ where: "bundle", reason: "not valid JSON" }] }
  }
  if (!bundle || bundle.format !== EXPORT_FORMAT || bundle.schemaVersion !== EXPORT_SCHEMA_VERSION || !Array.isArray(bundle.goals) || !Array.isArray(bundle.roots))
    return { ok: false, goals: 0, mismatches: [{ where: "bundle", reason: `not a ${EXPORT_FORMAT} v${EXPORT_SCHEMA_VERSION} bundle` }] }
  const mismatches = embeddedMismatches(bundle)
  const slug = bundle.scope?.slug ?? undefined
  let fresh: ExportBundle
  try {
    fresh = exportGoals(root, slug === undefined ? {} : { slug })
    // A bundle written before heads existed (T428) is not a mismatch.
    for (const goal of fresh.goals) {
      const head = bundle.goals.find((g) => goalKey(g) === goalKey(goal))?.head
      if (goal.head && !head) delete goal.head
      // The same goal restored in another directory is the same goal.
      else if (goal.head && head) goal.head.dir = head.dir
    }
  } catch (error) {
    // A FIFO, socket or device on disk is named one mismatch per entry, never read.
    const disk =
      error instanceof NonRegularEntryError
        ? error.entries.map((e) => ({ where: e.path, reason: `${e.kind} on disk is not a regular file; the export refuses it` }))
        : [{ where: "disk", reason: why(error) }]
    return { ok: false, goals: bundle.goals.length, mismatches: [...mismatches, ...disk] }
  }
  const index = (goals: ExportGoal[]) => new Map(goals.map((g) => [goalKey(g), g]))
  const want = index(bundle.goals)
  const have = index(fresh.goals)
  for (const [key, goal] of want) {
    const disk = have.get(key)
    if (!disk) {
      mismatches.push({ where: key, reason: "goal folder is missing on disk" })
      continue
    }
    for (const file of PRIMARY_FILES) {
      const a = goal.primary?.[file] ?? null
      const b = disk.primary[file]
      if (canonicalJson(a) !== canonicalJson(b)) mismatches.push({ where: `${key}/${file}`, reason: !a ? "present on disk, absent in bundle" : !b ? "absent on disk" : "bytes differ" })
    }
    const files = (list: ListedFile[] = []) => new Map(list.map((f) => [f.path, canonicalJson(f)]))
    const fa = files(goal.files)
    const fb = files(disk.files)
    // canonicalJson of an entry carries its base64, so this compares bytes, not only digests.
    for (const [path, entry] of fa) if (fb.get(path) !== entry) mismatches.push({ where: `${key}/${path}`, reason: fb.has(path) ? "bytes differ" : "file is missing on disk" })
    for (const path of fb.keys()) if (!fa.has(path)) mismatches.push({ where: `${key}/${path}`, reason: "file on disk is not in the bundle" })
    if (canonicalJson({ ...goal, primary: null, files: null }) !== canonicalJson({ ...disk, primary: null, files: null })) mismatches.push({ where: key, reason: "goal metadata differs" })
  }
  for (const key of have.keys()) if (!want.has(key)) mismatches.push({ where: key, reason: "goal folder on disk is not in the bundle" })
  if (canonicalJson(bundle.roots) !== canonicalJson(fresh.roots)) mismatches.push({ where: "roots", reason: "store roots or their non-goal entries differ" })
  if (!mismatches.length && canonicalJson(bundle) !== canonicalJson(fresh)) mismatches.push({ where: "bundle", reason: "bundle differs from a fresh export" })
  return { ok: mismatches.length === 0, goals: bundle.goals.length, mismatches }
}

/** --out may not land inside any goal store: the export never writes goal state. */
export function assertOutsideStores(root: string, out: string) {
  const target = resolve(root, out)
  let probe = dirname(target)
  while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe)
  const real = join(realpathSync(probe), target.slice(probe.length))
  for (const { abs, rel } of exportRoots(root)) {
    const store = existsSync(abs) ? realpathSync(abs) : abs
    if (real === store || real.startsWith(`${store}/`) || target === abs || target.startsWith(`${abs}/`))
      throw new ExportError(`--out ${out} is inside the goal store ${rel}; write the bundle elsewhere`)
  }
  return target
}
