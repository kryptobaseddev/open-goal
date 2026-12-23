// The goal→CLEO evidence bridge: turns PROVEN work into per-gate CLEO evidence and completes linked tasks through the
// `cleo` CLI only; the engine never opens .cleo or its database. Honesty rules:
//  1. An AC rides a gate ONLY when that gate's evidence demonstrates it; never spread by position (that fabricates linkage).
//  2. Several ACs may sit on one gate; a single AC may be proven by the goal.
//  3. An AC no evidence proves stays OPEN and is reported as the exact blocker; the task is then not completed.
//  4. Every CLEO refusal is reported verbatim. A closure is never faked.
// Pure where it can be, testable with injected git and cleo runners; the same code `/goal cleo sync` runs.

import { createHash } from "node:crypto"
import { gateForCheck, type CleoGate } from "../contract/types"

export const CLEO_GATES: readonly CleoGate[] = ["implemented", "testsPassed", "qaPassed"]

/** A task's change-set: the commit that implemented it and the files it moved. */
export type ChangeSet = { commit?: string; files: string[]; testFiles: string[] }

export type CleoStep = { argv: string[]; gate?: CleoGate; acs: string[] }

export type EvidencePlan = {
  task: string
  steps: CleoStep[]
  /** Gates CLEO already holds with every cited AC mapped; never rewritten (one write per task and gate), so a resync cannot duplicate evidence. */
  reused: CleoGate[]
  /** ACs no evidence proves — left open and reported, never positionally bound. */
  openAcs: string[]
  /** Present when the task cannot even be attempted (no change-set, etc.). */
  blocker?: string
}

export type StepResult = { argv: string[]; exit: number; out: string }
export type TaskOutcome = {
  task: string
  completed: boolean
  steps: StepResult[]
  openAcs: string[]
  blocker?: string
  /** T171 — gates CLEO already held; no duplicate write was attempted. */
  reused?: CleoGate[]
  /** v0.5.1 - the scoped report this task's testsPassed evidence was bound to. */
  report?: { path: string; sha256: string }
}

export type CleoRun = (argv: string[]) => Promise<{ stdout: string; exit: number }>
export type Git = (args: string[]) => Promise<string>

/** The vitest-shaped JSON report CLEO's `test-run:` atom parses. */
export type VitestReport = {
  numTotalTests: number
  numPassedTests: number
  numFailedTests: number
  numPendingTests: number
  success: boolean
  startTime: number
  testResults: Array<{ name: string; status: "passed" | "failed"; assertionResults: Array<{ status: "passed" | "failed"; fullName: string }> }>
}

/** Raised when a JUnit report is not well-formed XML, naming what and where. */
export class JunitError extends Error {}

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }
/** Decode the five XML entities and character references in an attribute value. */
function decodeXml(value: string, at: number): string {
  if (value.indexOf("&") === -1) return value
  let out = ""
  let from = 0
  for (let amp = value.indexOf("&"); amp !== -1; amp = value.indexOf("&", from)) {
    const semi = value.indexOf(";", amp)
    const ref = semi === -1 ? "" : value.slice(amp + 1, semi)
    const code = ref[0] === "#" ? (ref[1] === "x" ? Number.parseInt(ref.slice(2), 16) : Number(ref.slice(1))) : Number.NaN
    const text = XML_ENTITIES[ref] ?? (Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : undefined)
    if (text === undefined) throw new JunitError(`not valid XML: bad entity reference at offset ${at}`)
    out += value.slice(from, amp) + text
    from = semi + 1
  }
  return out + value.slice(from)
}

const isSpace = (c: number) => c === 32 || c === 9 || c === 10 || c === 13
/** True for the characters that end an XML name: space, `/`, `>`, `=`. */
const endsName = (c: number) => isSpace(c) || c === 47 || c === 62 || c === 61 || Number.isNaN(c)

/** A JUnit report read once: the vitest-shaped report and every file it names (skipped-only files too). */
export type JunitRead = { report: VitestReport; files: string[] }

/**
 * Read a real `bun test --reporter=junit` report: one linear scan with
 * `indexOf` and no regex, so 10,000 cases parse in milliseconds. It checks the
 * structure as it goes (balanced, matching tags; terminated comments, CDATA,
 * declarations and quoted attributes; one root element that is `<testsuites>`
 * or `<testsuite>`) and throws a `JunitError` naming the fault and its offset,
 * so a truncated or garbled report is never read as zero passing tests. Every
 * count and status comes from the actual run; nothing is invented. Pure.
 */
export function readJunit(xml: string, startTime: number): JunitRead {
  // Count the <testcase> elements themselves: bun nests a <testsuite> per describe
  // and may write none at all, so suite attributes double-count or miss cases.
  const files = new Map<string, VitestReport["testResults"][number]["assertionResults"]>()
  const seen = new Set<string>()
  const stack: string[] = []
  const suites: string[] = [] // the name of each open <testsuite>, innermost last
  let total = 0, failed = 0, skipped = 0
  let root = false
  // The open <testcase>, if any: its attributes and what its children said.
  let inCase = false, caseName: string | undefined, caseFile: string | undefined, caseBad = false, caseSkipped = false
  const fail = (what: string, at: number): never => {
    // A garbage name or value is quoted, so cap the fault at about 120 chars.
    throw new JunitError(`not valid XML: ${what.length > 120 ? `${what.slice(0, 117)}...` : what} at offset ${at}`)
  }
  const closeCase = () => {
    total++
    const file = caseFile ?? suites[suites.length - 1] ?? "suite"
    seen.add(file)
    inCase = false
    if (caseSkipped) {
      skipped++
      return
    }
    if (caseBad) failed++
    const list = files.get(file)
    const result = { status: caseBad ? ("failed" as const) : ("passed" as const), fullName: caseName ?? file }
    if (list) list.push(result)
    else files.set(file, [result])
  }
  const n = xml.length
  let i = 0
  while (i < n) {
    const lt = xml.indexOf("<", i)
    const textEnd = lt === -1 ? n : lt
    // Text outside the root element must be whitespace.
    if (!stack.length) for (let k = i; k < textEnd; k++) if (!isSpace(xml.charCodeAt(k))) fail("text outside the root element", k)
    if (lt === -1) break
    const next = xml.charCodeAt(lt + 1)
    if (next === 63 /* ? */) {
      const end = xml.indexOf("?>", lt + 2)
      if (end === -1) fail("unterminated processing instruction", lt)
      i = end + 2
      continue
    }
    if (next === 33 /* ! */) {
      if (xml.startsWith("<!--", lt)) {
        const end = xml.indexOf("-->", lt + 4)
        if (end === -1) fail("unterminated comment", lt)
        i = end + 3
      } else if (xml.startsWith("<![CDATA[", lt)) {
        if (!stack.length) fail("CDATA outside the root element", lt)
        const end = xml.indexOf("]]>", lt + 9)
        if (end === -1) fail("unterminated CDATA section", lt)
        i = end + 3
      } else if (xml.startsWith("<!DOCTYPE", lt) && !root) {
        const end = xml.indexOf(">", lt)
        if (end === -1) fail("unterminated DOCTYPE", lt)
        i = end + 1
      } else fail("unexpected markup declaration", lt)
      continue
    }
    if (next === 47 /* / */) {
      let k = lt + 2
      while (!endsName(xml.charCodeAt(k))) k++
      const name = xml.slice(lt + 2, k)
      while (isSpace(xml.charCodeAt(k))) k++
      if (xml.charCodeAt(k) !== 62) fail(`malformed closing tag </${name}>`, lt)
      const open = stack.pop()
      if (open !== name) fail(open === undefined ? `closing tag </${name}> with no open element` : `</${name}> closes <${open}>`, lt)
      if (name === "testcase") closeCase()
      else if (name === "testsuite") suites.pop()
      i = k + 1
      continue
    }
    // A start tag: the name, then name="value" attributes, then > or />.
    let k = lt + 1
    while (!endsName(xml.charCodeAt(k))) k++
    const name = xml.slice(lt + 1, k)
    if (!name) fail("a '<' that starts no tag", lt)
    if (!stack.length) {
      if (root) fail(`a second root element <${name}>`, lt)
      if (name !== "testsuites" && name !== "testsuite") fail(`root element <${name}> is not <testsuites> or <testsuite>`, lt)
      root = true
    }
    let attrName: string | undefined, attrFile: string | undefined
    let selfClosing = false
    for (;;) {
      const c0 = xml.charCodeAt(k)
      if (isSpace(c0)) {
        k++
        continue
      }
      if (c0 === 62) {
        k++
        break
      }
      if (c0 === 47 && xml.charCodeAt(k + 1) === 62) {
        selfClosing = true
        k += 2
        break
      }
      if (Number.isNaN(c0)) fail(`unterminated <${name}> tag`, lt)
      const a0 = k
      while (!endsName(xml.charCodeAt(k))) k++
      const attr = xml.slice(a0, k)
      if (!attr) fail(`malformed attribute in <${name}>`, k)
      while (isSpace(xml.charCodeAt(k))) k++
      if (xml.charCodeAt(k) !== 61) fail(`attribute ${attr} in <${name}> has no value`, k)
      k++
      while (isSpace(xml.charCodeAt(k))) k++
      const q = xml.charCodeAt(k)
      if (q !== 34 && q !== 39) fail(`attribute ${attr} in <${name}> is not quoted`, k)
      const close = xml.indexOf(q === 34 ? '"' : "'", k + 1)
      if (close === -1) fail(`unterminated value of ${attr} in <${name}>`, k)
      if (attr === "name") attrName = decodeXml(xml.slice(k + 1, close), k)
      else if (attr === "file") attrFile = decodeXml(xml.slice(k + 1, close), k)
      k = close + 1
    }
    if (name === "testcase") {
      if (inCase) fail("a <testcase> inside a <testcase>", lt)
      inCase = true
      caseName = attrName
      caseFile = attrFile
      caseBad = false
      caseSkipped = false
      if (selfClosing) closeCase()
    } else if (inCase && name === "skipped") caseSkipped = true
    else if (inCase && (name === "failure" || name === "error")) caseBad = true
    else if (name === "testsuite" && !selfClosing) suites.push(attrName ?? "suite")
    if (!selfClosing) stack.push(name)
    i = k
  }
  if (stack.length) fail(`<${stack[stack.length - 1]}> is never closed`, n)
  if (!root) fail("no root element", 0)
  const testResults = [...files].map(([name, assertionResults]) => ({ name, status: assertionResults.some((a) => a.status === "failed") ? ("failed" as const) : ("passed" as const), assertionResults }))
  return { report: { numTotalTests: total, numPassedTests: total - failed - skipped, numFailedTests: failed, numPendingTests: skipped, success: failed === 0, startTime, testResults }, files: [...seen] }
}

/**
 * Convert a real `bun test --reporter=junit` report into the vitest-shaped JSON
 * that `test-run:<json>` expects (see `readJunit`; throws `JunitError` on a
 * report that is not well-formed XML). Pure.
 */
export function junitToVitestJson(xml: string, startTime: number): VitestReport {
  return readJunit(xml, startTime).report
}

/** The LAFS error message from a `cleo` refusal, else the raw tail. Pure. */
export function cleoRefusal(stdout: string): string {
  const text = stdout.trim()
  const start = text.indexOf("{")
  if (start !== -1) {
    try {
      const parsed = JSON.parse(text.slice(start))
      const message = parsed?.error?.message
      if (typeof message === "string" && message.trim()) return message.trim()
    } catch {
      // not JSON — fall through to the raw tail
    }
  }
  return text.split("\n").slice(-3).join(" ").slice(0, 500) || "cleo refused with no message"
}

/**
 * Build the exact `cleo verify` steps for a task from a DECLARED, non-positional
 * AC map. The caller declares which AC each gate's evidence proves; anything not
 * declared (and not backed by the task's own typed gate) is left open.
 */
export function planEvidence(input: {
  task: string
  /** The task's AC aliases that are not backed by a typed gate. */
  acs: string[]
  /** AC aliases backed by a typed gate — satisfied by `cleo verify <task> --run`. */
  typedAcs?: string[]
  /** True when the task's typed REQ gate has no cached pass yet. */
  runTyped?: boolean
  acsByGate?: Partial<Record<CleoGate, string[]>>
  /** Gates CLEO reports passed and the AC aliases it reports mapped (`cleo done --plan`); a fully mapped gate is reused, never rewritten. */
  provenGates?: CleoGate[]
  mappedAcs?: string[]
  changeSet?: ChangeSet
  reportPath?: string
}): EvidencePlan {
  const { task } = input
  const typed = new Set(input.typedAcs ?? [])
  const declared = new Set(CLEO_GATES.flatMap((g) => input.acsByGate?.[g] ?? []))
  const openAcs = input.acs.filter((ac) => !declared.has(ac) && !typed.has(ac))
  const steps: CleoStep[] = []
  const reused: CleoGate[] = []
  const alreadyProven = new Set(input.provenGates ?? [])
  const alreadyMapped = new Set(input.mappedAcs ?? [])
  let blocker: string | undefined
  // A typed REQ gate the write cannot link must be executed and cached first.
  if (input.runTyped) steps.push({ argv: ["verify", task, "--run"], acs: [] })

  const evidenceOf = (gate: CleoGate, acs: string[]): string | undefined => {
    const parts: string[] = []
    if (gate === "implemented") {
      if (!input.changeSet?.commit || !input.changeSet.files.length) return undefined
      parts.push(`commit:${input.changeSet.commit}`)
      parts.push(`files:${input.changeSet.files.join(",")}`)
    }
    if (gate === "testsPassed") {
      if (!input.reportPath) return undefined
      parts.push(`test-run:${input.reportPath}`)
    }
    if (gate === "qaPassed") parts.push("tool:typecheck")
    for (const ac of acs) parts.push(`satisfies:${task}#${ac}`)
    return parts.join(";")
  }

  for (const gate of CLEO_GATES) {
    const acs = input.acsByGate?.[gate] ?? []
    if (!acs.length) continue
    // One evidence write per (task, gate): reuse a gate CLEO already proves with every AC mapped instead of duplicating it.
    if (alreadyProven.has(gate) && acs.every((ac) => alreadyMapped.has(ac))) {
      reused.push(gate)
      continue
    }
    const evidence = evidenceOf(gate, acs)
    if (!evidence) {
      blocker ??= gate === "implemented" ? "no change-set (no commit or files) to record as implemented evidence" : "no scoped test report is available for the testsPassed gate"
      continue
    }
    steps.push({ argv: ["verify", task, "--gate", gate, "--evidence", evidence], gate, acs })
  }
  return { task, steps, reused, openAcs, ...(blocker ? { blocker } : {}) }
}

/** Run a plan: the verify steps, then `cleo complete` only if no AC is open. */
export async function executePlan(plan: EvidencePlan, runCleo: CleoRun): Promise<TaskOutcome> {
  const steps: StepResult[] = []
  if (plan.blocker) return { task: plan.task, completed: false, steps, reused: plan.reused, openAcs: plan.openAcs, blocker: plan.blocker }
  // No closure without evidence: a task with nothing to record is refused, never closed on `cleo complete` alone.
  if (!plan.steps.length && !plan.reused.length)
    return {
      task: plan.task,
      completed: false,
      steps,
      reused: [],
      openAcs: plan.openAcs,
      blocker: "no evidence atom to record (no gate write, typed-gate run or already-proven gate) — refusing to close a task without proof",
    }
  for (const step of plan.steps) {
    const { stdout, exit } = await runCleo(step.argv)
    steps.push({ argv: step.argv, exit, out: stdout })
    if (exit !== 0) return { task: plan.task, completed: false, steps, reused: plan.reused, openAcs: plan.openAcs, blocker: `cleo ${step.argv[0]} refused: ${cleoRefusal(stdout)}` }
  }
  if (plan.openAcs.length)
    return { task: plan.task, completed: false, steps, reused: plan.reused, openAcs: plan.openAcs, blocker: `${plan.openAcs.length} acceptance criterion/criteria have no evidence from this goal (left open, not positionally bound): ${plan.openAcs.join(", ")}` }
  const { stdout, exit } = await runCleo(["complete", plan.task])
  steps.push({ argv: ["complete", plan.task], exit, out: stdout })
  return { task: plan.task, completed: exit === 0, steps, reused: plan.reused, openAcs: [], ...(exit === 0 ? {} : { blocker: `cleo complete refused: ${cleoRefusal(stdout)}` }) }
}

/**
 * Derive a task's change-set from all of the task's own commits ({@link taskCommits}),
 * or from an explicit commit for a legacy task no commit names. The file list is
 * the union of `git show` over those commits; `commit` is the newest of them.
 *
 * git reports both lists relative to the git root; every path returned here is
 * relative to the cwd git runs in (the package dir, which may sit below the git
 * root), the base `bun test` and the `files:` atom resolve against. Files
 * outside that dir are not this package's change and are left out.
 */
export async function deriveChangeSet(task: string, git: Git, explicitCommit?: string): Promise<ChangeSet> {
  const explicit = explicitCommit?.trim()
  const commits = explicit ? [explicit] : await taskCommits(task, git)
  const commit = commits[0]
  if (!commit) return { files: [], testFiles: [] }
  const isTest = (f: string) => /\.test\.[cm]?tsx?$/.test(f)
  const prefix = (await git(["rev-parse", "--show-prefix"])).trim()
  const local = (paths: string[]) => paths.flatMap((f) => (f.startsWith(prefix) ? [f.slice(prefix.length)] : []))
  // -z: a name git would quote (a tab, a quote, a backslash) comes back as it is.
  const shown = await Promise.all(commits.map((c) => git(["show", "--name-only", "-z", "--format=", c])))
  // A path a later commit renamed or deleted has no bytes for CLEO's files: atom
  // to hash ("File does not exist"), so only paths git still tracks are kept.
  const tracked = new Set((await git(["ls-files", "-z", "--full-name"])).split("\0"))
  const files = [...new Set(local(shown.flatMap((out) => out.split("\0").filter((f) => f && tracked.has(f)))))]
  // CLEO binds a report to the TREE it ran on, so the change it judges is the
  // commit PLUS whatever the working tree changed. The report must therefore
  // also run the test files the working tree adds or edits, or CLEO refuses it.
  // --untracked-files=all: a wholly new directory is listed file by file, not as "?? dir/".
  const working = local(statusPaths(await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"])).filter(isTest))
  return { commit, files, testFiles: [...new Set([...files.filter(isTest), ...working])] }
}

/**
 * A task's own commits, newest first, the way CLEO scopes a task's change set
 * (core tasks/change-set.ts): every non-merge commit that names the id as a
 * whole token (case-insensitive, so T33 never matches T333) in its subject, in
 * a body line shaped like a commit subject (GitHub's squash bullets
 * `* fix(T1): …`, `- T1: …`), or in a `Closes`/`Refs`/`Fixes` trailer with or
 * without a colon. A body that only mentions the id in prose is another task's. Plus the
 * non-merge commits of a merged branch named for the task (GitHub's
 * `Merge pull request #N from owner/task/T###`). A merge commit is never the
 * task's own: after a PR lands, the newest commit naming the task is usually
 * its merge, which changed no file of its own, or a merge made for another task.
 */
export async function taskCommits(task: string, git: Git): Promise<string[]> {
  const cites = (text: string) => new RegExp(`(^|[^A-Za-z0-9])${task}([^A-Za-z0-9]|$)`, "i").test(text)
  const entries = (out: string) => out.split("\x01").map((e) => e.trim().split("\0")).filter(([sha, subject]) => sha && subject !== undefined)
  const own = entries(await git(["log", "--all", "--no-merges", "-i", "--grep", task, "--format=%H%x00%s%x00%b%x01"]))
    .filter(([, subject, body]) => cites(subject!) || (body ?? "").split("\n").some((line) => namesTask(line, task)))
    .map(([sha]) => sha!)
  const merges = entries(await git(["log", "--all", "--merges", "--format=%H%x00%s%x01"])).flatMap(([sha, subject]) => {
    const branch = /^Merge pull request #\d+ from [^/\s]+\/(\S+)/.exec(subject!)?.[1]
    return branch && cites(branch) ? [sha!] : []
  })
  const carried = await Promise.all(merges.map(async (m) => (await git(["rev-list", "--no-merges", `${m}^1..${m}^2`])).split("\n").filter(Boolean)))
  return [...new Set([...own, ...carried.flat()])]
}

/**
 * Whether one commit-body line names `task` the way a commit does: shaped like a
 * subject (an optional `* ` or `- ` bullet, then `type(T1): `, `type(T1,T2)!: `
 * or `T1: `), or a `Closes`/`Refs`/`Fixes` trailer with or without a colon whose
 * words up to the id are only ids, AC labels and separators. A bare mention in prose (`Follows up the T1 review.`) does not. Pure.
 */
export function namesTask(line: string, task: string): boolean {
  const id = `${task}(?![A-Za-z0-9])`
  const subject = new RegExp(`^\\s*(?:[*-]\\s+)?(?:[a-z][\\w-]*\\((?:[^)]*[^A-Za-z0-9])?${id}[^)]*\\)!?|${id}):\\s`, "i")
  // Only ids, AC labels, #refs and separators may stand between the word and the id, so
  // "Fixes a bug found while reviewing T1." is prose, not a trailer.
  const trailer = new RegExp(`^\\s*(?:closes|refs|fixes)\\b:?\\s+(?:(?:[A-Za-z]{1,4}\\d+(?:#AC\\d+)?|#\\d+)[,;\\s]+)*${id}`, "i")
  return subject.test(line) || trailer.test(line)
}

/**
 * The paths `git status --porcelain=v1 -z` reports, each as its current name.
 * Every entry is `XY path\0`; a rename or copy is `XY new\0old\0`, so its old
 * name is skipped. -z neither quotes a path nor joins a rename with " -> ", so
 * spaces and arrows in a name survive. Pure.
 */
export function statusPaths(z: string): string[] {
  const parts = z.split("\0")
  const paths: string[] = []
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]!
    if (entry.length < 4) continue
    paths.push(entry.slice(3))
    if (/[RC]/.test(entry.slice(0, 2))) i++
  }
  return paths
}

/** The CLEO task ids a set of commit subjects appears to reference (`type(T###): …`). */
export function suggestLinkedTasks(subjects: string[]): string[] {
  const found = new Set<string>()
  for (const subject of subjects) for (const m of subject.matchAll(/\(([A-Z]{1,4}\d+)\)/g)) found.add(m[1]!)
  return [...found].sort()
}

/**
 * Map a contract's per-criterion `proves: ["T123#AC2"]` bindings to the gate whose
 * evidence demonstrates each AC. The gate follows the criterion's OWN check, not its position:
 *
 *  - `command` running tests           → `testsPassed`
 *  - `command` running typecheck/lint  → `qaPassed` (CLEO records it through its own
 *                                        tool runner at head, never from our exit code)
 *  - `file` / `contains` / `absent`    → `implemented`
 *  - `diff`                            → NO gate: it passes when paths are UNCHANGED,
 *                                        so it is a guard that proves nothing was built
 *  - `verifier` / `human`              → NO gate: a verdict alone never satisfies
 *                                        implemented or testsPassed
 *
 * An AC whose criterion maps to no gate stays OPEN and is reported. Pure.
 */
export function acsByGateFromProves(
  criteria: ReadonlyArray<{ check: { kind: string; run?: string; [key: string]: unknown }; proves?: string[] }>,
  task: string,
): Partial<Record<CleoGate, string[]>> {
  const map: Partial<Record<CleoGate, string[]>> = {}
  const seen: Record<string, Set<string>> = {}
  for (const criterion of criteria) {
    const gate = gateForCheck(criterion.check as never)
    if (!gate) continue
    for (const ref of criterion.proves ?? []) {
      const [refTask, ac] = ref.split("#")
      if (refTask !== task || !ac) continue
      // A criterion and a plan step may cite the same AC; emit one `satisfies:` atom, never the same AC twice.
      const seenForGate = seen[gate] ?? new Set<string>()
      seen[gate] = seenForGate
      if (seenForGate.has(ac)) continue
      seenForGate.add(ac)
      map[gate] = [...(map[gate] ?? []), ac]
    }
  }
  return map
}

/** The sha256 of any bytes, hex. Used to bind a report to its exact content. */
export const sha256Hex = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

export type BridgeReport = {
  reportPath: string
  /** v0.5.1 - sha256 of the report BYTES, so CLEO can bind test-run: to them. */
  reportSha256: string
  passed: boolean
  total: number
  failed: number
  /** Why a red report is red, in words: failing tests, an unreadable report, or bun's exit. */
  reason?: string
}

/** Everything the bridge needs, injected so it is testable without a real CLI. */
export type BridgeInputs = {
  tasks: string[]
  links: ReadonlyMap<string, { id: string; acs?: Partial<Record<CleoGate, string[]>> }>
  runCleo: CleoRun
  git: Git
  /** Run the given test files and return a vitest-shaped report (undefined when none can be run). */
  report: (testFiles: string[]) => Promise<BridgeReport | undefined>
  /** A legacy task no commit message names may be given its implementing commit explicitly. */
  commitByTask?: Record<string, string>
}

/**
 * The whole bridge for a set of tasks, one per goal. Reads CLEO's OWN AC map,
 * derives each change-set, runs a scoped report, then records the DECLARED
 * per-gate evidence and completes — through the CLI only. Tasks are independent:
 * one refusal never fakes another, and a red report is never recorded as a pass.
 */
export async function runBridge(input: BridgeInputs): Promise<TaskOutcome[]> {
  const outcomes: TaskOutcome[] = []
  for (const task of input.tasks) {
    const planResponse = await input.runCleo(["done", task, "--plan"])
    let acs: string[] = [], typedAcs: string[] = [], runTyped = false, provenGates: CleoGate[] = [], mappedAcs: string[] = []
    try {
      const parsed = JSON.parse(planResponse.stdout.slice(planResponse.stdout.indexOf("{")))
      const mapping: Array<{ alias: string; mapped: boolean }> = parsed?.data?.acMapping ?? []
      acs = mapping.filter((a) => !a.mapped).map((a) => a.alias)
      mappedAcs = mapping.filter((a) => a.mapped).map((a) => a.alias)
      // CLEO's own gate state, from the read-only plan: a gate it already proves is never rewritten.
      const gates: Array<{ gate: CleoGate; passed: boolean }> = parsed?.data?.gates ?? []
      provenGates = gates.filter((g) => g.passed).map((g) => g.gate)
      const typed: Array<{ alias: string; status?: string }> = parsed?.data?.typedGates ?? []
      typedAcs = typed.map((g) => g.alias)
      runTyped = typed.some((g) => g.status !== "pass")
    } catch {
      outcomes.push({ task, completed: false, steps: [], openAcs: [], blocker: `cleo done --plan did not return a usable plan for ${task}: ${cleoRefusal(planResponse.stdout)}` })
      continue
    }
    const changeSet = await deriveChangeSet(task, input.git, input.commitByTask?.[task])
    const report = await input.report(changeSet.testFiles)
    const link = input.links.get(task)
    const declaredTests = link?.acs?.testsPassed?.length ?? 0
    if (report && !report.passed && declaredTests)
      outcomes.push({ task, completed: false, steps: [], openAcs: [], blocker: `the scoped report for ${task} did not pass (${report.reason ?? `${report.failed}/${report.total} failed`}) — refusing to record testsPassed evidence on a red run` })
    else {
      const outcome = await executePlan(
        planEvidence({ task, acs, typedAcs, runTyped, acsByGate: link?.acs, provenGates, mappedAcs, changeSet, reportPath: report?.reportPath }),
        input.runCleo,
      )
      if (report) outcome.report = { path: report.reportPath, sha256: report.reportSha256 }
      outcomes.push(outcome)
    }
  }
  return outcomes
}

/** Render outcomes honestly: what ran, and the exact blocker when it refused. */
export function bridgeReport(outcomes: TaskOutcome[]): string {
  return (
    outcomes
      .map((o) => {
        const head = o.completed ? `✓ ${o.task} completed through the CLEO CLI` : `✗ ${o.task} not completed`
        const ran = o.steps.map((s) => `  ran: cleo ${s.argv.join(" ")} → exit ${s.exit}`).join("\n")
        const reused = o.reused?.length ? `  reused: ${o.reused.join(", ")} (already proven; not written twice)` : ""
        return [head, ran, reused, o.blocker ? `  blocker: ${o.blocker}` : ""].filter(Boolean).join("\n")
      })
      .join("\n") || "No linked CLEO tasks."
  )
}
