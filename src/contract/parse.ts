// Parses and validates goal.yaml. Every rule here is one the write-goal skill
// relies on to tell a loop-verifiable goal from a wish.
import { createHash } from "node:crypto"
import { parse as parseYamlPortable, parseDocument } from "yaml"
import { type AdrDecision, adrIssues, loadAdrDecisions } from "./adr-guard"
import { why } from "../util/why"
import {
  AMEND_CLASSES,
  AUTONOMY_LEVEL_POLICY,
  AUTONOMY_LEVELS,
  CORE_DIRECTION,
  DELEGABLE_ACTS,
  ROUTINE_DECISIONS,
  CHECK_KINDS,
  CLEO_GATES,
  type AmendClass,
  type StepRef,
  type AutonomyLevel,
  type DecisionClass,
  type DelegableAct,
  type CleoGate,
  type CleoTaskLink,
  type GoalAcRef,
  gateForCheck,
  HOST_KINDS,
  type LaunchDirective,
  PRIORITIES,
  SCHEMA,
  type Assumption,
  type Autonomy,
  type Budget,
  type Check,
  type Contract,
  type Criterion,
  type Issue,
  type Priority,
  type Step,
  type VerificationMode,
  type Workstream,
} from "./types"

/** `unread` (T431): the path of every value in the file that the contract does not hold, so nothing the owner wrote is dropped without a word. */
export type ParseResult = { contract?: Contract; issues: Issue[]; lock: string; unread?: string[] }

export type ParseOptions = {
  slug?: string
  tolerateUnknownBudgetKeys?: boolean
  /** Project root holding the ADR projection (`docs/adr/decisions.json`); absent ⇒ cwd. A root with no projection changes nothing. */
  projectRoot?: string
  /** T180 — decisions to check instead of the on-disk projection (tests, or a caller that already loaded them). */
  decisions?: readonly AdrDecision[]
  /** Sink for the portable YAML parser's warnings; absent ⇒ process.emitWarning. Bun's built-in parser emits none. */
  onWarning?: (message: string) => void
}

const VAGUE = [
  "fast",
  "faster",
  "quick",
  "quickly",
  "robust",
  "clean",
  "cleaner",
  "better",
  "properly",
  "proper",
  "nice",
  "good",
  "efficient",
  "scalable",
  "intuitive",
  "user-friendly",
  "seamless",
  "seamlessly",
  "optimal",
  "optimized",
  "improved",
  "reasonable",
  "appropriate",
  "correctly",
  "works",
]
const ACTIVITY = /^(keep|continue|improve|investigate|explore|work on|look into|try to|help|refactor as needed|clean up)\b/i
/** The three CLEO `satisfies:` AC-reference forms a `proves:` entry may take: `T123#AC2`, `T123#<uuid>`, `T123#AC2@<14-digit pin>`. */
export const AC_REF = /^T\d+#(?:AC\d{1,4}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:@\d{14})?$/

export const lockOf = (text: string) => createHash("sha256").update(text).digest("hex")

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const str = (v: unknown) => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "")
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(str).filter(Boolean) : typeof v === "string" && v.trim() ? [v.trim()] : [])

/** "90m", "3h", "1h30m", "45s", "2d" → ms. A bare number means minutes. */
export function parseDuration(value: unknown): number | undefined {
  if (typeof value === "number") return value > 0 ? value * 60_000 : undefined
  const text = str(value).toLowerCase().replace(/\s+/g, "")
  if (!text) return undefined
  const units: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 }
  let total = 0
  let matched = ""
  for (const part of text.matchAll(/(\d+(?:\.\d+)?)([dhms])/g)) {
    total += Number(part[1]) * units[part[2]!]!
    matched += part[0]
  }
  return matched === text && total > 0 ? Math.round(total) : undefined
}

/** "3M", "400k", "1.5m", 250000 → tokens. */
export function parseCount(value: unknown): number | undefined {
  if (typeof value === "number") return value > 0 ? Math.round(value) : undefined
  const match = /^(\d+(?:\.\d+)?)\s*([kmb])?$/i.exec(str(value))
  if (!match) return undefined
  const scale = { k: 1e3, m: 1e6, b: 1e9 }[(match[2] ?? "").toLowerCase() as "k" | "m" | "b"] ?? 1
  const n = Math.round(Number(match[1]) * scale)
  return n > 0 ? n : undefined
}

function vagueWords(text: string): string[] {
  if (/\d/.test(text)) return []
  const lower = ` ${text.toLowerCase()} `
  return VAGUE.filter((word) => new RegExp(`[^a-z-]${word.replace("-", "\\-")}[^a-z-]`).test(lower))
}

function parseCheck(raw: unknown, path: string, issues: Issue[]): Check | undefined {
  if (!isRecord(raw)) {
    issues.push({ level: "error", path, message: "check is required: say how this criterion is proven (a command, a file test, a search, or a verifier question)" })
    return undefined
  }
  const kind = str(raw.kind)
  if (!(CHECK_KINDS as readonly string[]).includes(kind)) {
    issues.push({ level: "error", path: `${path}.kind`, message: `unknown check kind "${kind}"; use one of ${CHECK_KINDS.join(", ")}` })
    return undefined
  }
  // T278: `owner` names the owner's personal sign-off of a kind:human check. Only the literal `true` is
  // taken; any other value (false, a string, a number, null) is refused by field, never silently dropped,
  // and on any other check kind the key is refused too: nothing would read it.
  if (raw.owner !== undefined) {
    if (kind !== "human") issues.push({ level: "error", path: `${path}.owner`, message: `owner is read only on a human check; a ${kind} check has no owner field` })
    else if (raw.owner !== true) issues.push({ level: "error", path: `${path}.owner`, message: `owner must be the literal true or omitted (got ${JSON.stringify(raw.owner) ?? String(raw.owner)})` })
  }
  const need = (field: string, value: string) => {
    if (!value) issues.push({ level: "error", path: `${path}.${field}`, message: `${kind} check needs ${field}` })
    return value
  }
  switch (kind) {
    case "command": {
      const expect = isRecord(raw.expect) ? raw.expect : {}
      // An unimplemented expectation key is an error, never dropped: dropping it would pass while proving nothing.
      const supported = ["exit", "stdout_contains", "stdout_regex"] as const
      for (const key of Object.keys(expect))
        if (!(supported as readonly string[]).includes(key))
          issues.push({ level: "error", path: `${path}.expect.${key}`, message: `unknown expectation "${key}"; supported: ${supported.join(", ")}` })
      const out: Check = {
        kind,
        run: need("run", str(raw.run)),
        expect: {
          ...(expect.exit !== undefined ? { exit: Number(expect.exit) } : {}),
          ...(str(expect.stdout_contains) ? { stdout_contains: str(expect.stdout_contains) } : {}),
          ...(str(expect.stdout_regex) ? { stdout_regex: str(expect.stdout_regex) } : {}),
        },
        ...(raw.timeout !== undefined ? { timeout: Number(raw.timeout) } : {}),
        ...(raw.runs !== undefined ? { runs: Math.max(1, Math.min(10, Number(raw.runs) || 1)) } : {}),
        ...(raw.live === true ? { live: true } : {}),
      }
      // A newline in a command is usually a YAML folded-scalar accident; multi-line shell is legal, so warn only.
      if (typeof out.run === "string" && out.run.includes("\n"))
        issues.push({ level: "warning", path: `${path}.run`, message: "command check spans lines: YAML folded scalars (>-) keep literal newlines before more-indented lines, and the host shell will execute each line separately — keep the command on one line unless the newlines are intentional, and rehearse the stored command before claiming" })
      if (out.expect && out.expect.exit === undefined && !out.expect.stdout_contains && !out.expect.stdout_regex) out.expect.exit = 0
      if (out.expect?.stdout_regex) {
        try {
          new RegExp(out.expect.stdout_regex)
        } catch {
          issues.push({ level: "error", path: `${path}.expect.stdout_regex`, message: "not a valid regular expression" })
        }
      }
      if (out.timeout !== undefined && !(out.timeout > 0)) issues.push({ level: "error", path: `${path}.timeout`, message: "timeout must be a positive number of seconds" })
      return out
    }
    case "file":
      return { kind, path: need("path", str(raw.path)), exists: raw.exists !== false }
    case "contains": {
      const text = str(raw.text)
      const regex = str(raw.regex)
      if (!text && !regex) issues.push({ level: "error", path, message: "contains check needs text or regex" })
      return { kind, path: need("path", str(raw.path)), ...(text ? { text } : {}), ...(regex ? { regex } : {}) }
    }
    case "absent":
      return { kind, pattern: need("pattern", str(raw.pattern)), ...(strings(raw.paths).length ? { paths: strings(raw.paths) } : {}) }
    case "diff": {
      const paths = strings(raw.paths)
      if (!paths.length) issues.push({ level: "error", path: `${path}.paths`, message: "diff check needs at least one path" })
      return { kind, paths }
    }
    default:
      return { kind: kind as "verifier" | "human", ask: need("ask", str(raw.ask)), ...(kind === "human" && raw.owner === true ? { owner: true as const } : {}) }
  }
}

function parseCriteria(raw: unknown, path: string, prefix: "C" | "I", issues: Issue[]): Criterion[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((item, index) => {
    const at = `${path}[${index}]`
    if (!isRecord(item)) {
      issues.push({ level: "error", path: at, message: "must be a mapping with id, statement and check" })
      return []
    }
    const id = str(item.id)
    if (!new RegExp(`^${prefix}\\d+$`).test(id)) issues.push({ level: "error", path: `${at}.id`, message: `id must look like ${prefix}1, ${prefix}2, …` })
    const statement = str(item.statement)
    if (!statement) issues.push({ level: "error", path: `${at}.statement`, message: "statement is required" })
    const vague = vagueWords(statement)
    if (vague.length) issues.push({ level: "warning", path: `${at}.statement`, message: `vague without a number: ${vague.join(", ")} — state the threshold that proves it` })
    const check = parseCheck(item.check, `${at}.check`, issues)
    if (prefix === "I" && check && !(HOST_KINDS as readonly string[]).includes(check.kind))
      issues.push({ level: "error", path: `${at}.check.kind`, message: "invariants must be host-checkable (command, file, contains, absent or diff)" })
    if (!check) return []
    // T278: a human criterion belongs to the owner by name only (owner: true, checked in parseCheck). Without
    // the field it is routine, and the contract linter says so: a warning, never an error, so the contract
    // still parses and its lock is unchanged.
    if (prefix === "C" && check.kind === "human" && check.owner === undefined)
      issues.push({ level: "warning", path: `${at}.check.owner`, message: "this human criterion is routine: the owner, a CLEO decider or a lead outside the goal's lineage may settle it; owner: true reserves it for the owner" })
    // The precise per-criterion CLEO binding: bare AC, uuid, or pinned AC.
    const provesRaw = strings(item.proves)
    for (const ref of provesRaw) if (!AC_REF.test(ref)) issues.push({ level: "error", path: `${at}.proves`, message: `AC reference must be one of T123#AC2, T123#<uuid> or T123#AC2@<14-digit pin> (got "${ref}")` })
    const proves = provesRaw.filter((ref) => AC_REF.test(ref))
    return [{ id, statement, essential: prefix === "I" ? true : item.essential !== false, check, ...(proves.length ? { proves: proves as GoalAcRef[] } : {}) }]
  })
}

type YamlParse = (text: string, onWarning?: (message: string) => void) => unknown
/** Bun's built-in parser inside OpenCode (unchanged behaviour); the portable `yaml` package on plain Node (the npm bin). */
const bunYaml = (globalThis as { Bun?: { YAML?: { parse: YamlParse } } }).Bun?.YAML
const parseYaml: YamlParse = (text, onWarning) => {
  if (bunYaml) return bunYaml.parse(text)
  if (!onWarning) return parseYamlPortable(text)
  // T307: what yaml's parse() does, with its warnings handed to the caller instead of process.emitWarning.
  const doc = parseDocument(text, { logLevel: "error" })
  for (const warning of doc.warnings) onWarning(warning.message)
  if (doc.errors.length) throw doc.errors[0]
  return doc.toJS()
}

export function parseContract(text: string, options: ParseOptions = {}): ParseResult {
  const issues: Issue[] = []
  const lock = lockOf(text)
  let raw: unknown
  try {
    raw = parseYaml(text, options.onWarning)
  } catch (error) {
    issues.push({ level: "error", path: "", message: `not valid YAML: ${why(error)}${yamlHint(text)}` })
    return { issues, lock }
  }
  if (!isRecord(raw)) {
    issues.push({ level: "error", path: "", message: "goal.yaml must be a mapping" })
    return { issues, lock }
  }

  // T431: YAML reads "- No data loss: the old path stays readable" as a mapping, and strings() would drop the owner's rule. Such
  // an entry is read back as the text it stands for, from a parse that keeps every scalar as written. cleocode's
  // packages/core/src/goal/contract/parse.ts does the same (T16639); the two must agree.
  let written: unknown
  const texts = (value: unknown, ...path: string[]): string[] => {
    if (!Array.isArray(value) || !value.some(isRecord)) return strings(value)
    written ??= parseDocument(text, { schema: "failsafe", logLevel: "error" }).toJS()
    let list = written
    for (const key of path) list = isRecord(list) ? list[key] : undefined
    return strings(value.map((entry, i) => (isRecord(entry) ? asSentence(Array.isArray(list) ? list[i] : undefined) : entry)))
  }
  const err = (path: string, message: string) => issues.push({ level: "error", path, message })
  const warn = (path: string, message: string) => issues.push({ level: "warning", path, message })

  if (raw.schema !== SCHEMA) err("schema", `schema must be "${SCHEMA}"`)
  const id = str(raw.id)
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) err("id", "id must be a kebab-case slug (a-z, 0-9, hyphens)")
  else if (options.slug && id !== options.slug) err("id", `id "${id}" must match its directory name "${options.slug}"`)
  const title = str(raw.title)
  if (!title) err("title", "title is required")
  else if (title.length > 80) warn("title", "keep the title under 80 characters; it is shown in the sidebar")

  const intent = isRecord(raw.intent) ? str(raw.intent.verbatim) : str(raw.intent)
  if (!intent) err("intent.verbatim", "record the owner's own words verbatim; they stay the authoritative source")

  const outcome = str(raw.outcome)
  if (!outcome) err("outcome", "outcome is required: one end state that will be true when the goal is done")
  else {
    if (ACTIVITY.test(outcome)) warn("outcome", "reads as an activity; state the end state that becomes true instead")
    const vague = vagueWords(outcome)
    if (vague.length) warn("outcome", `vague without a number: ${vague.join(", ")}`)
  }

  const nonGoals = texts(raw.non_goals, "non_goals")
  if (!nonGoals.length) err("non_goals", "list at least one non-goal so the loop does not fill the vacuum")

  const criteria = parseCriteria(raw.criteria, "criteria", "C", issues)
  if (!Array.isArray(raw.criteria) || !raw.criteria.length) err("criteria", "at least one criterion is required")
  else if (!criteria.some((c) => c.essential)) err("criteria", "at least one criterion must be essential")
  else if (!criteria.some((c) => c.essential && (HOST_KINDS as readonly string[]).includes(c.check.kind)))
    warn("criteria", "no essential criterion is host-checkable; completion will rest on the verifier and the owner")
  const invariants = parseCriteria(raw.invariants, "invariants", "I", issues)

  const ids = new Set<string>()
  for (const item of [...criteria, ...invariants]) {
    if (ids.has(item.id)) err(item.id, `duplicate id ${item.id}`)
    ids.add(item.id)
  }

  const assumptions: Assumption[] = (Array.isArray(raw.assumptions) ? raw.assumptions : []).flatMap((item: unknown, index: number) => {
    if (!isRecord(item)) return []
    const aid = str(item.id) || `A${index + 1}`
    if (!/^A\d+$/.test(aid)) err(`assumptions[${index}].id`, "id must look like A1, A2, …")
    const status = str(item.status) || "assumed"
    if (!["assumed", "confirmed", "vetoed"].includes(status)) err(`assumptions[${index}].status`, "status must be assumed, confirmed or vetoed")
    return [{ id: aid, text: str(item.text), ...(str(item.rationale) ? { rationale: str(item.rationale) } : {}), ...(typeof item.reversible === "boolean" ? { reversible: item.reversible } : {}), status: status as Assumption["status"] }]
  })

  const plan: Step[] = (Array.isArray(raw.plan) ? raw.plan : []).flatMap((item: unknown, index: number) => {
    if (!isRecord(item)) return []
    const sid = str(item.id)
    if (!/^S\d+$/.test(sid)) err(`plan[${index}].id`, "id must look like S1, S2, …")
    const waits = (item.waits_for === undefined || item.waits_for === null ? [] : Array.isArray(item.waits_for) ? item.waits_for : [item.waits_for]).flatMap((ref: unknown, i: number): StepRef[] => {
      const [goal, step, run] = isRecord(ref) ? [str(ref.goal), str(ref.step), str(ref.run)] : ["", "", ""]
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(goal) || !/^S\d+$/.test(step)) err(`plan[${index}].waits_for[${i}]`, "must name a step of another goal: {goal: its-id, step: S1}")
      else if (goal === id) err(`plan[${index}].waits_for[${i}]`, "names a step of this goal; use depends_on")
      else return [{ goal, step, ...(run ? { run } : {}) }]
      return []
    })
    return [{ id: sid, title: str(item.title), proves: strings(item.proves), depends_on: strings(item.depends_on), ...(waits.length ? { waits_for: waits } : {}) }]
  })
  const stepIds = new Set(plan.map((s) => s.id))
  for (const step of plan) {
    for (const ref of step.proves) if (!criteria.some((c) => c.id === ref)) err(`plan.${step.id}.proves`, `unknown criterion ${ref}`)
    for (const ref of step.depends_on) if (!stepIds.has(ref)) err(`plan.${step.id}.depends_on`, `unknown step ${ref}`)
    if (!step.title) err(`plan.${step.id}.title`, "step title is required")
  }
  if (hasCycle(plan)) err("plan", "step dependencies form a cycle")

  // D9: the budget block had the same fail-open shape as D6 — an unknown key
  // such as `max_turns` was silently dropped, leaving no budget at all and a
  // mysterious 200-turn backstop. Every key is now either recognised or named
  // in an error.
  const BUDGET_KEYS = ["turns", "wall", "tokens", "cost_usd"] as const
  if (raw.budget !== undefined && !isRecord(raw.budget)) err("budget", `budget must be a mapping with ${BUDGET_KEYS.join(", ")}`)
  const budgetRaw = isRecord(raw.budget) ? raw.budget : {}
  for (const key of Object.keys(budgetRaw)) {
    if ((BUDGET_KEYS as readonly string[]).includes(key)) continue
    // The default is a hard error (D9: a typo must not silently remove the
    // budget). The repair path opts in to tolerating metadata keys so a
    // contract locked under an older, laxer validator can still be read and
    // amended forward instead of bricking its run.
    if (options.tolerateUnknownBudgetKeys) continue
    err(`budget.${key}`, `unknown key; allowed: ${BUDGET_KEYS.join(", ")}`)
  }
  const budget: Budget = {}
  if (budgetRaw.turns !== undefined) {
    const turns = Number(budgetRaw.turns)
    if (Number.isInteger(turns) && turns > 0) budget.turns = turns
    else err("budget.turns", "turns must be a positive integer")
  }
  if (budgetRaw.wall !== undefined) {
    const wallMs = parseDuration(budgetRaw.wall)
    if (wallMs) budget.wallMs = wallMs
    else err("budget.wall", 'wall must be a duration such as "90m" or "3h"')
  }
  if (budgetRaw.tokens !== undefined) {
    const tokens = parseCount(budgetRaw.tokens)
    if (tokens) budget.tokens = tokens
    else err("budget.tokens", 'tokens must be a count such as 400k or "3M"')
  }
  if (budgetRaw.cost_usd !== undefined) {
    const cost = Number(budgetRaw.cost_usd)
    if (cost > 0) budget.cost_usd = cost
    else err("budget.cost_usd", "cost_usd must be a positive number")
  }

  const autonomyRaw = isRecord(raw.autonomy) ? raw.autonomy : {}
  const pick = <T extends string>(path: string, value: unknown, allowed: readonly T[], fallback: T): T => {
    const v = str(value)
    if (!v) return fallback
    if ((allowed as readonly string[]).includes(v)) return v as T
    err(path, `must be one of ${allowed.join(", ")}`)
    return fallback
  }
  // The owner-set ceiling: a flag may narrow it, never widen it; absent keeps per-flag behaviour.
  let level: AutonomyLevel | undefined
  const levelRaw = str(autonomyRaw.level)
  if (levelRaw) {
    if ((AUTONOMY_LEVELS as readonly string[]).includes(levelRaw)) level = levelRaw as AutonomyLevel
    else err("autonomy.level", `must be one of ${AUTONOMY_LEVELS.join(", ")}`)
  }
  const explicitStall = str(autonomyRaw.on_stall)
    ? pick("autonomy.on_stall", autonomyRaw.on_stall, ["pause", "continue"] as const, "pause")
    : undefined
  let explicitAmend: AmendClass[] | undefined
  if (autonomyRaw.amend !== undefined) {
    explicitAmend = []
    if (!Array.isArray(autonomyRaw.amend)) err("autonomy.amend", `amend must be a list of ${AMEND_CLASSES.join(", ")}`)
    else for (const value of autonomyRaw.amend) {
      const v = str(value)
      if (v && (AMEND_CLASSES as readonly string[]).includes(v)) { if (!explicitAmend.includes(v as AmendClass)) explicitAmend.push(v as AmendClass) }
      else err("autonomy.amend", `unknown change class "${String(value)}"; allowed: ${AMEND_CLASSES.join(", ")}`)
    }
  }
  // Owner act classes delegated to a non-worker lead; owner-set, so no agent amendment can change it.
  const delegate: DelegableAct[] = []
  if (autonomyRaw.delegate !== undefined) {
    if (!Array.isArray(autonomyRaw.delegate)) err("autonomy.delegate", `delegate must be a list of ${DELEGABLE_ACTS.join(", ")}`)
    else for (const value of autonomyRaw.delegate) {
      const v = str(value)
      if (v && (DELEGABLE_ACTS as readonly string[]).includes(v)) { if (!delegate.includes(v as DelegableAct)) delegate.push(v as DelegableAct) }
      else err("autonomy.delegate", `unknown owner act class "${String(value)}"; delegable: ${DELEGABLE_ACTS.join(", ")}`)
    }
  }
  // Routine decision classes the run decides itself; a core-direction class is refused with the reason, never dropped.
  const decide: DecisionClass[] = []
  if (autonomyRaw.decide !== undefined) {
    if (!Array.isArray(autonomyRaw.decide)) err("autonomy.decide", `decide must be a list of ${ROUTINE_DECISIONS.join(", ")}`)
    else for (const value of autonomyRaw.decide) {
      const v = str(value)
      if ((ROUTINE_DECISIONS as readonly string[]).includes(v)) { if (!decide.includes(v as DecisionClass)) decide.push(v as DecisionClass) }
      else if (Object.hasOwn(CORE_DIRECTION, v)) err("autonomy.decide", `"${v}" is a core-direction class (${CORE_DIRECTION[v]}): only the owner decides it, never the run; routine classes: ${ROUTINE_DECISIONS.join(", ")}`)
      else err("autonomy.decide", `unknown decision class "${String(value)}"; routine classes: ${ROUTINE_DECISIONS.join(", ")}`)
    }
  }
  // Least confidence an internal decision needs, in [0.5, 1): a coin flip would let a guess pass, and 1 is unreachable.
  const decideThreshold = typeof autonomyRaw.decide_threshold === "number" || typeof autonomyRaw.decide_threshold === "string" ? Number(autonomyRaw.decide_threshold) : NaN
  if (autonomyRaw.decide_threshold !== undefined && !(decideThreshold >= 0.5 && decideThreshold < 1))
    err("autonomy.decide_threshold", `decide_threshold must be a number from 0.5 (inclusive) to below 1 (got ${String(autonomyRaw.decide_threshold)})`)
  // T297 AC6: the owner's standing launch directive. It cites an answer the
  // owner already gave CLEO, so each of its keys is read strictly and refused
  // by name: the engine re-proves what is cited, and a silently dropped or
  // defaulted key would be cited as the owner's word. Absent, the contract
  // parses as before.
  const LAUNCH_KEYS = ["decision", "question", "option"] as const
  let launch: LaunchDirective | undefined
  if (autonomyRaw.launch !== undefined) {
    if (!isRecord(autonomyRaw.launch)) err("autonomy.launch", `launch must be a mapping with ${LAUNCH_KEYS.slice(0, 2).join(", ")} and an optional ${LAUNCH_KEYS[2]}`)
    else {
      let sound = true
      for (const key of Object.keys(autonomyRaw.launch)) {
        if ((LAUNCH_KEYS as readonly string[]).includes(key)) continue
        sound = false
        err(`autonomy.launch.${key}`, `unknown key; allowed: ${LAUNCH_KEYS.join(", ")}`)
      }
      const decision = typeof autonomyRaw.launch.decision === "string" ? autonomyRaw.launch.decision.trim() : ""
      if (!decision) { sound = false; err("autonomy.launch.decision", "decision is required: the id of the CLEO decision that holds the owner's answer") }
      const question = typeof autonomyRaw.launch.question === "string" ? autonomyRaw.launch.question.trim() : ""
      if (!question) { sound = false; err("autonomy.launch.question", "question is required: the exact question the owner answered") }
      const option = autonomyRaw.launch.option === undefined ? undefined : typeof autonomyRaw.launch.option === "string" ? autonomyRaw.launch.option.trim() : ""
      if (option === "") { sound = false; err("autonomy.launch.option", "option must be a non-empty string: the exact option the owner chose") }
      if (sound) launch = { decision, question, ...(option !== undefined ? { option } : {}) }
    }
  }
  const ceiling = level ? AUTONOMY_LEVEL_POLICY[level] : undefined
  // Narrowing is allowed and named; widening is not possible through a level.
  for (const c of explicitAmend ?? []) if (ceiling && !ceiling.amend.includes(c)) warn("autonomy.amend", `"${c}" is outside autonomy.level ${level}; it is not granted`)
  if (ceiling && explicitStall === "continue" && ceiling.on_stall === "pause") warn("autonomy.on_stall", `autonomy.level ${level} keeps the stall pause; "continue" is not granted`)
  const amend: AmendClass[] = ceiling
    ? explicitAmend === undefined ? [...ceiling.amend] : explicitAmend.filter((c) => ceiling.amend.includes(c))
    : explicitAmend ?? []
  const onStall: "pause" | "continue" = ceiling
    ? ceiling.on_stall === "continue" && explicitStall !== "pause" ? "continue" : "pause"
    : explicitStall ?? "pause"
  const autonomy: Autonomy = {
    questions: pick("autonomy.questions", autonomyRaw.questions, ["defer", "allow"] as const, "defer"),
    on_user_message: pick("autonomy.on_user_message", autonomyRaw.on_user_message, ["steer", "pause"] as const, "steer"),
    on_interrupt: pick("autonomy.on_interrupt", autonomyRaw.on_interrupt, ["pause", "resume-on-message"] as const, "pause"),
    ...(level ? { level } : {}),
    amend,
    on_stall: onStall,
    ...(autonomyRaw.visit_new_projects === true ? { visit_new_projects: true } : {}),
    ...(autonomyRaw.continue_past_budget === true ? { continue_past_budget: true } : {}),
    ...(delegate.length ? { delegate } : {}),
    ...(decide.length ? { decide } : {}),
    ...(autonomyRaw.decide_threshold !== undefined && decideThreshold >= 0.5 && decideThreshold < 1 ? { decide_threshold: decideThreshold } : {}),
    ...(launch ? { launch } : {}),
  }
  const verificationRaw = isRecord(raw.verification) ? raw.verification : {}
  const mode = pick<VerificationMode>("verification.mode", verificationRaw.mode, ["host", "host+verifier", "strict"] as const, "host+verifier")
  const maxRejections = verificationRaw.max_rejections === undefined ? 3 : Number(verificationRaw.max_rejections)
  if (!(Number.isInteger(maxRejections) && maxRejections >= 1 && maxRejections <= 10)) err("verification.max_rejections", "max_rejections must be an integer from 1 to 10")
  const verifierRead = strings(verificationRaw.read)
  if (verificationRaw.read !== undefined && !Array.isArray(verificationRaw.read)) err("verification.read", "read must be a list of folders the verifier may read")
  for (const path of verifierRead) if (/[*?[\]{}]/.test(path)) err("verification.read", `"${path}" must be a plain folder or file path, not a glob`)
  // Verifier model/effort kept verbatim; the engine validates at run time and falls back, so a bad value never blocks a launch.
  const verifierModel = str(verificationRaw.model)
  const verifierEffort = str(verificationRaw.effort)
  // Optional root-relative run workspace: no absolute path, ".." or glob; the host also requires a git work tree.
  const workspace = str(raw.workspace)
  if (workspace && (workspace.startsWith("/") || workspace.split("/").includes("..") || /[*?[\]{}]/.test(workspace)))
    err("workspace", `"${workspace}" must be a plain folder inside the project (no absolute path, ".." or glob)`)

  const scopeRaw = isRecord(raw.scope) ? raw.scope : {}
  const stopRaw = isRecord(raw.stop) ? raw.stop : {}
  const executionRaw = isRecord(raw.execution) ? raw.execution : {}

  // D7: a stop rule phrased as the inverse of continuing ("SHALL NOT continue
  // past X") reads as a stop but encodes a continue. The rule must be phrased
  // positively. This is a WARNING, never an error: a contract that parses today
  // must keep parsing, and the contradiction only needs to be visible at review.
  const inverseStop = /\b(?:shall|must|will)\s+not\s+(?:continue|proceed|keep\s+going|go\s+on)\b|\b(?:do\s+not|don['’]t)\s+continue\b/i
  const stopWhen = str(stopRaw.when).trim()
  if (stopWhen && inverseStop.test(stopWhen))
    warn("stop.when", `stop rule reads as the inverse of continuing: "${stopWhen.slice(0, 160)}" — phrase it positively ("SHALL continue past X") and list what stops the run`)
  for (const [index, entry] of (Array.isArray(stopRaw.escalate_when) ? stopRaw.escalate_when : []).entries()) {
    const rule = str(entry).trim()
    if (rule && inverseStop.test(rule))
      warn(`stop.escalate_when[${index}]`, `escalation rule reads as the inverse of continuing: "${rule.slice(0, 160)}" — phrase it positively ("SHALL continue past X") and list what stops the run`)
  }

  if (issues.some((i) => i.level === "error")) return { issues, lock }
  // Warn only (read-only, no store access) when the outcome or stop rules conflict with the project's accepted ADRs.
  const decisions = options.decisions ?? loadAdrDecisions(options.projectRoot ?? process.cwd())
  if (decisions.length) {
    const fields = [
      { path: "outcome", text: outcome },
      ...(stopWhen ? [{ path: "stop.when", text: stopWhen }] : []),
      ...(Array.isArray(stopRaw.escalate_when) ? stopRaw.escalate_when : []).flatMap((entry: unknown, index: number) => {
        const rule = str(entry).trim()
        return rule ? [{ path: `stop.escalate_when[${index}]`, text: rule }] : []
      }),
    ]
    issues.push(...adrIssues(fields, decisions))
  }
  // Supersession pointer "<slug>@<lock-prefix>": validated here, enforced only at /goal start.
  const supersedes = str(raw.supersedes)
  if (supersedes && !/^[a-z0-9][a-z0-9-]{0,63}@[0-9a-f]{8,64}$/.test(supersedes))
    err("supersedes", "must look like \"<slug>@<lock-prefix>\" (the predecessor slug and the first bytes of its run lock)")
  // T061: optional priority, low/medium/high; absent is valid (sorts last).
  const rawPriority = str((raw as Record<string, unknown>).priority)
  if (rawPriority && !PRIORITIES.includes(rawPriority as Priority))
    err("priority", `priority must be one of low, medium, high (or omitted) — got "${rawPriority}"`)

  // Optional CLEO linkage: task ids or {id, acs}; saga/epics only name the rollup scope. Absent ⇒ no CLEO behaviour.
  const cleoTasks: CleoTaskLink[] = []
  let cleoSaga: string | undefined
  const cleoEpics: string[] = []
  if (raw.cleo !== undefined) {
    if (!isRecord(raw.cleo)) err("cleo", "cleo must be a mapping with a tasks list")
    else {
      const sagaRaw = str(raw.cleo.saga)
      if (sagaRaw && !/^[A-Z]{1,4}\d+$/.test(sagaRaw)) err("cleo.saga", `saga id must look like T123 (got "${sagaRaw}")`)
      else if (sagaRaw) cleoSaga = sagaRaw
      const epicsRaw = raw.cleo.epics
      if (epicsRaw !== undefined && !Array.isArray(epicsRaw)) err("cleo.epics", "epics must be a list of epic ids")
      for (const [index, entry] of (Array.isArray(epicsRaw) ? epicsRaw : []).entries()) {
        const epicId = str(entry)
        if (!/^[A-Z]{1,4}\d+$/.test(epicId)) { err(`cleo.epics[${index}]`, `epic id must look like T123 (got "${epicId}")`); continue }
        if (cleoEpics.includes(epicId)) { err(`cleo.epics[${index}]`, `duplicate epic ${epicId}`); continue }
        cleoEpics.push(epicId)
      }
      const tasksRaw = raw.cleo.tasks
      if (tasksRaw !== undefined && !Array.isArray(tasksRaw)) err("cleo.tasks", "tasks must be a list of task ids")
      const seen = new Set<string>()
      for (const [index, entry] of (Array.isArray(tasksRaw) ? tasksRaw : []).entries()) {
        const at = `cleo.tasks[${index}]`
        const taskId = str(typeof entry === "string" ? entry : isRecord(entry) ? entry.id : "")
        if (!/^[A-Z]{1,4}\d+$/.test(taskId)) { err(at, `task id must look like T123 (got "${taskId}")`); continue }
        if (seen.has(taskId)) { err(at, `duplicate task ${taskId}`); continue }
        seen.add(taskId)
        const acsRaw = isRecord(entry) && isRecord((entry as Record<string, unknown>).acs) ? (entry as Record<string, unknown>).acs as Record<string, unknown> : undefined
        const acs: Partial<Record<CleoGate, string[]>> = {}
        if (acsRaw) {
          // `acs` is deprecated in favour of `proves:`; still read for compatibility, with a warning.
          warn(`${at}.acs`, "cleo.tasks[].acs is deprecated - declare the binding on the criterion instead, e.g. proves: [\"T123#AC2\"]; the acs map is still read for compatibility")
          for (const [gate, value] of Object.entries(acsRaw)) {
            if (!(CLEO_GATES as readonly string[]).includes(gate)) { err(`${at}.acs.${gate}`, `unknown gate "${gate}"; allowed: ${CLEO_GATES.join(", ")}`); continue }
            const aliases = strings(value).map((a) => a.toUpperCase())
            if (!aliases.length) { err(`${at}.acs.${gate}`, "list at least one AC alias (AC1, AC2, …)"); continue }
            for (const alias of aliases) if (!/^AC\d+$/.test(alias)) err(`${at}.acs.${gate}`, `AC alias must look like AC1 (got "${alias}")`)
            acs[gate as CleoGate] = aliases
          }
        }
        cleoTasks.push({ id: taskId, ...(Object.keys(acs).length ? { acs } : {}) })
      }
    }
  }

  // A `proves:` on a task `cleo.tasks` does not name is dead (the bridge never visits it), so flag it now.
  const linkedTaskIds = new Set(cleoTasks.map((t) => t.id))
  // Only a goal that declares a CLEO block is held to the map: without one the
  // refs are inert, and a contract that predates the block must still parse.
  for (const [section, list] of (raw.cleo !== undefined ? [["criteria", criteria], ["invariants", invariants]] as const : []))
    for (const [index, criterion] of list.entries()) {
      const at = `${section}[${index}]`
      for (const ref of criterion.proves ?? []) {
        const refTask = ref.split("#")[0]!
        if (!linkedTaskIds.has(refTask))
          err(`${at}.proves`, `${ref} names ${refTask}, which cleo.tasks does not declare — add it to cleo.tasks or the bridge can never write that evidence`)
        if (!gateForCheck(criterion.check))
          warn(`${at}.proves`, `${ref} is bound to a ${criterion.check.kind} check, whose evidence proves no CLEO gate (diff passes when paths are UNCHANGED; a verifier/human verdict is not implemented/testsPassed evidence) — it will stay open`)
      }
      // A gate-provable criterion with no binding is allowed, but when the goal
      // declares CLEO tasks the owner almost always wants it recorded: warn.
      if (cleoTasks.length && !criterion.proves?.length && gateForCheck(criterion.check))
        warn(`${at}.proves`, `declares no CLEO AC, so this criterion's evidence is not written to any of ${cleoTasks.map((t) => t.id).join(", ")} — add proves: ["T123#AC1"] if it should be`)
    }
  // Optional workstreams: one linked CLEO task, a named worker and a checkable return; the task must be in `cleo.tasks`.
  const workstreams: Workstream[] = []
  const rawWorkstreams = (raw as Record<string, unknown>).workstreams
  if (rawWorkstreams !== undefined) {
    if (!Array.isArray(rawWorkstreams)) err("workstreams", "workstreams must be a list")
    else {
      const seenIds = new Set<string>()
      for (const [index, entry] of rawWorkstreams.entries()) {
        const at = `workstreams[${index}]`
        if (!isRecord(entry)) { err(at, "workstream must be a mapping"); continue }
        const item = entry as Record<string, unknown>
        const wsId = str(item.id).trim()
        if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(wsId)) { err(`${at}.id`, "id must be a lowercase kebab-case handle"); continue }
        if (seenIds.has(wsId)) { err(`${at}.id`, `duplicate workstream id "${wsId}"`); continue }
        seenIds.add(wsId)
        const wsTitle = str(item.title).trim()
        if (!wsTitle) err(`${at}.title`, "title is required")
        const task = str(item.task).trim()
        if (!/^[A-Z]{1,4}\d+$/.test(task)) err(`${at}.task`, `task must be a CLEO task id like T169 (got "${task}")`)
        else if (!cleoTasks.some((t) => t.id === task)) err(`${at}.task`, `${task} must also be declared in cleo.tasks so the workstream maps to this goal's saga`)
        const worker = str(item.worker).trim()
        // The named address IS the owner's consent to send outward; a wildcard
        // would let a goal broadcast work nobody agreed to receive.
        if (!/^[a-z0-9][a-z0-9-]{1,39}@[a-z0-9][a-z0-9.-]{1,63}$/.test(worker)) err(`${at}.worker`, "worker must be an explicit agent@host address; wildcards are not allowed")
        const doneWhen = str(item.done_when).trim()
        if (!doneWhen) err(`${at}.done_when`, "done_when is required: say what the worker must return")
        const gates: CleoGate[] = []
        if (item.gates !== undefined) {
          if (!Array.isArray(item.gates)) err(`${at}.gates`, "gates must be a list")
          else for (const value of item.gates as unknown[]) {
            const gate = str(value)
            if (!(CLEO_GATES as readonly string[]).includes(gate)) err(`${at}.gates`, `unknown gate "${gate}"; allowed: ${CLEO_GATES.join(", ")}`)
            else if (!gates.includes(gate as CleoGate)) gates.push(gate as CleoGate)
          }
        }
        workstreams.push({ id: wsId, title: wsTitle, task, worker, done_when: doneWhen, ...(gates.length ? { gates } : {}) })
      }
    }
  }

  const contract: Contract = {
    schema: SCHEMA,
    id,
    title,
    ...(rawPriority ? { priority: rawPriority as Priority } : {}),
    ...(supersedes ? { supersedes } : {}),
    intent: { verbatim: intent },
    outcome,
    ...(str(raw.why) ? { why: str(raw.why) } : {}),
    scope: { in: texts(scopeRaw.in, "scope", "in"), out: texts(scopeRaw.out, "scope", "out") },
    non_goals: nonGoals,
    constraints: texts(raw.constraints, "constraints"),
    criteria,
    invariants,
    ...(workspace ? { workspace } : {}),
  ...(cleoTasks.length || cleoSaga || cleoEpics.length ? { cleo: { ...(cleoSaga ? { saga: cleoSaga } : {}), ...(cleoEpics.length ? { epics: cleoEpics } : {}), tasks: cleoTasks } } : {}),
    ...(workstreams.length ? { workstreams } : {}),
    protect: texts(raw.protect, "protect"),
    assumptions,
    plan,
    budget,
    stop: { ...(str(stopRaw.when) ? { when: str(stopRaw.when) } : {}), escalate_when: texts(stopRaw.escalate_when, "stop", "escalate_when") },
    autonomy,
    verification: { mode, max_rejections: maxRejections, read: verifierRead, ...(verifierModel ? { model: verifierModel } : {}), ...(verifierEffort ? { effort: verifierEffort } : {}) },
    execution: str(executionRaw.agent) ? { agent: str(executionRaw.agent) } : {},
    meta: isRecord(raw.meta) ? raw.meta : {},
  }
  const unread = unreadKeys(raw, contract)
  return { contract, issues, lock, ...(unread.length ? { unread } : {}) }
}

/** The line of text behind a mapping with one key and one text, or "" for any other mapping. */
function asSentence(entry: unknown): string {
  const [pair, more] = isRecord(entry) ? Object.entries(entry) : []
  return !pair || more || typeof pair[1] !== "string" ? "" : `${pair[0]}: ${pair[1]}`.trim()
}

/** Read under another name (`wall`), or as text where the contract holds a mapping. */
const READ_OTHERWISE = /^(?:budget\.wall|intent|cleo\.tasks\[\d+\])$/
/** Lists of mappings: an entry that is plain text is not read. */
const MAPPINGS_ONLY = /^(?:assumptions|plan)\[\d+\]$/

/** The paths of every value in the file that the parsed contract does not hold. An entry YAML read as a mapping is held when its text is in the list. */
function unreadKeys(value: unknown, kept: unknown, path = ""): string[] {
  const nested = (v: unknown): v is object => typeof v === "object" && v !== null
  if (value === null || value === undefined || value === false || value === "") return []
  if (!nested(value)) {
    if (READ_OTHERWISE.test(path)) return []
    if (MAPPINGS_ONLY.test(path)) return [path]
    // One text may stand for a list of one; an entry of a list of texts is always read, unless it is `true`.
    const lost = nested(kept) ? !Array.isArray(kept) || kept.length === 0 : kept === undefined && !path.endsWith("]")
    return lost || (value === true && kept !== true && path.endsWith("]")) ? [path] : []
  }
  if (Object.keys(value).length === 0) return []
  if (!nested(kept) || Array.isArray(value) !== Array.isArray(kept)) return [path]
  // Assumptions and steps written as plain text are not in the kept list, so what follows them stands earlier there.
  if (Array.isArray(value) && Array.isArray(kept) && (path === "assumptions" || path === "plan")) {
    let next = 0
    return value.flatMap((item, i) => unreadKeys(item, isRecord(item) ? kept[next++] : undefined, `${path}[${i}]`))
  }
  const held = new Map<string, unknown>(Object.entries(kept))
  return Object.entries(value).flatMap(([key, item]) => {
    const pairs = Array.isArray(kept) && isRecord(item) ? Object.entries(item) : []
    const name = pairs.length === 1 && !nested(pairs[0]![1]) ? pairs[0]![0] : undefined
    if (name && [...held.values()].some((v) => typeof v === "string" && v.startsWith(`${name}:`))) return []
    return unreadKeys(item, held.get(key), Array.isArray(value) ? `${path}[${key}]` : path ? `${path}.${key}` : key)
  })
}

function hasCycle(plan: Step[]): boolean {
  const deps = new Map(plan.map((s) => [s.id, s.depends_on]))
  const state = new Map<string, 1 | 2>()
  const visit = (id: string): boolean => {
    if (state.get(id) === 2) return false
    if (state.get(id) === 1) return true
    state.set(id, 1)
    for (const next of deps.get(id) ?? []) if (deps.has(next) && visit(next)) return true
    state.set(id, 2)
    return false
  }
  return plan.some((s) => visit(s.id))
}

/** Bun's YAML errors carry no position; point at the likeliest culprit. */
function yamlHint(text: string): string {
  const lines = text.split("\n")
  for (let i = 0; i < lines.length; i++) {
    const value = /^\s*(?:- )?[A-Za-z_][\w-]*:\s+([^'"\[{|>#].*)$/.exec(lines[i]!)?.[1]
    if (value && /:\s/.test(value)) return ` (line ${i + 1} has an unquoted value containing ": " — wrap the value in single quotes)`
  }
  return ""
}

export const formatIssues = (issues: Issue[]) => {
  const lines = issues.map((i) => `${i.level === "error" ? "✗" : "!"} ${i.path || "goal.yaml"}: ${i.message}`)
  // A contract with warnings is still valid; say so, so an advisory never looks like a failure.
  if (!issues.some((i) => i.level === "error")) lines.push(`✓ goal.yaml is valid${issues.length ? " (with warnings)" : ""}`)
  return lines.join("\n")
}
