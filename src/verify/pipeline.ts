// Completion is decided here, never by the worker. Order: contract integrity →
// host-run checks → independent verifier (with quotes the host re-reads) →
// owner sign-off for human criteria.
import { existsSync, readFileSync } from "node:fs"
import type { Check, Contract, Criterion } from "../contract/types"
import { isHostCheck } from "../contract/types"
import { checkLock, type ContractProvider, type LockSkew } from "../contract/provider"
import type { RunState } from "../engine/state"
import { changedSince, isRepo, matchesAny, storeExcludePaths, worktreeBlob, type GitEnv } from "../util/git"
import { runShell, tail, type ShellResult } from "../util/shell"
import { decidedPassRow } from "../engine/flag-decision"
import { bindingNote, captureFileDigests, demotionReason, inside, staleBindings, type StaleBinding } from "./evidence"

/** T214: the rows of a run's ledger that can decide a recorded human pass. T297: `outcome` reads a `criterion-decided` line. */
export type LedgerRow = { type: string; criterion?: string; runId?: string; outcome?: unknown }

/**
 * T179: both sides of a host/verifier disagreement, kept verbatim. The old
 * code replaced the host result with a verifier fail, so the verdict could not
 * say what the host had actually observed.
 */
export type Dispute = { host: string; verifier: string; verdict: "not_proven" | "contradicted"; reason?: string }

export type CheckResult = {
  id: string
  pass: boolean
  by: "host" | "verifier" | "verifier-fallback" | "human" | "disputed" | "decider"
  detail: string
  raw?: unknown
  /** T178: sha256 of every file the verdict cited, captured when it was proven. */
  evidence?: { files: Record<string, string>; at?: number }
  /** T179: present only when the host passed and the verifier did not. */
  dispute?: Dispute
}

export type VerifierVerdict = { id: string; verdict: "proven" | "not_proven" | "contradicted"; reason?: string; evidence: Array<{ path: string; quote: string }> }
export type VerifierRun = (input: { contract: Contract; state: RunState; criteria: Criterion[]; host: CheckResult[] }) => Promise<{ verdicts: VerifierVerdict[]; by?: "verifier" | "verifier-fallback"; error?: string }>

export type VerifyOutcome = {
  passed: boolean
  needsHuman: string[]
  results: CheckResult[]
  integrity: string[]
  lines: string[]
  /** T178: previously proven criteria whose cited bytes moved this round. */
  demotions?: StaleBinding[]
  /** T179: required criteria the host and verifier disagree about. */
  disputed?: string[]
  /** T276: the run's lock is reproduced only by the other contract provider. */
  lockSkew?: LockSkew
}

export async function runHostCheck(check: Check, root: string, base: string | undefined, shell = runShell, env?: GitEnv): Promise<{ pass: boolean; detail: string; raw?: unknown }> {
  switch (check.kind) {
    case "command": {
      const runs: ShellResult[] = []
      for (let i = 0; i < (check.runs ?? 1); i++) {
        const result = await shell(check.run, root, check.timeout ?? 300)
        runs.push(result)
        const why = failure(check, result)
        if (why) return { pass: false, detail: `run ${i + 1}/${check.runs ?? 1}: ${why}\n${tail(result.stdout + (result.stderr ? `\n[stderr]\n${result.stderr}` : ""))}`, raw: runs }
      }
      const last = runs.at(-1)!
      return { pass: true, detail: `exit ${last.exit} in ${(last.ms / 1000).toFixed(1)}s${(check.runs ?? 1) > 1 ? ` ×${check.runs}` : ""}`, raw: runs }
    }
    case "file": {
      const path = inside(root, check.path)
      if (!path) return { pass: false, detail: `${check.path} is outside the project` }
      const exists = existsSync(path)
      const want = check.exists !== false
      return { pass: exists === want, detail: `${check.path} ${exists ? "exists" : "does not exist"}` }
    }
    case "contains": {
      const path = inside(root, check.path)
      if (!path || !existsSync(path)) return { pass: false, detail: `${check.path} not found` }
      const text = readFileSync(path, "utf8")
      const ok = check.text ? text.includes(check.text) : new RegExp(check.regex!, "m").test(text)
      return { pass: ok, detail: ok ? `${check.path} contains the expected ${check.text ? "text" : "pattern"}` : `${check.path} lacks ${check.text ? `"${check.text}"` : `/${check.regex}/`}` }
    }
    case "absent": {
      const paths = check.paths?.length ? check.paths : ["."]
      const quoted = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
      // T182: goal state is not evidence — the same resolved exclusion set the
      // fingerprint uses, so a criterion can never be satisfied (or broken) by
      // a run.json or ledger line.
      const excludes = storeExcludePaths(root).map((rel) => quoted(`:(exclude)${rel}`)).join(" ")
      const cmd = isRepo(root, env)
        ? `git grep -n -I -E -e ${quoted(check.pattern)} -- ${paths.map(quoted).join(" ")} ${excludes}`
        : `grep -rnIE --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=goals -e ${quoted(check.pattern)} ${paths.map(quoted).join(" ")}`
      const result = await shell(cmd, root, 120)
      // T212: a search that was stopped did not search. Its empty output is not
      // "no matches", and a negative status means no process exited at all.
      if (result.stopped) return { pass: false, detail: result.stopped }
      if (result.exit < 0 || result.exit > 1) return { pass: false, detail: `search failed (exit ${result.exit}): ${tail(result.stderr, 3)}` }
      const matches = result.stdout.trim().split("\n").filter(Boolean)
      return { pass: matches.length === 0, detail: matches.length ? `${matches.length} match(es) remain, e.g.\n${matches.slice(0, 5).join("\n")}` : "no matches" }
    }
    case "diff": {
      const changed = changedSince(root, base, env).filter((f) => matchesAny(f, check.paths))
      return { pass: changed.length === 0, detail: changed.length ? `changed since start: ${changed.slice(0, 10).join(", ")}` : "unchanged since start" }
    }
    default:
      return { pass: false, detail: `${check.kind} is not a host check` }
  }
}

function failure(check: Extract<Check, { kind: "command" }>, result: ShellResult): string | undefined {
  // T212: a stopped command is not a verdict about the command. Its status and
  // output are empty by construction and must not be compared with what the
  // check expects.
  if (result.stopped) return result.stopped
  if (result.timedOut) return `timed out after ${check.timeout ?? 300}s`
  const e = check.expect ?? { exit: 0 }
  if (e.exit !== undefined && result.exit !== e.exit) return `exit ${result.exit}, expected ${e.exit}`
  if (e.stdout_contains && !result.stdout.includes(e.stdout_contains)) return `output lacks "${e.stdout_contains}"`
  if (e.stdout_regex && !new RegExp(e.stdout_regex, "m").test(result.stdout)) return `output does not match /${e.stdout_regex}/`
  return undefined
}

const collapse = (s: string) => s.replace(/\s+/g, " ").trim()

/** T108: JUnit/XML bytes carry entity escapes (`&#10;`, `&quot;`, `&lt;`). A
 * verifier that quotes the *decoded* line it read (a newline, a quote mark) did
 * not match the raw XML, so a correct round was rejected as "quoted text not
 * found" — the live C5 failure. Decode both sides before comparing. */
export function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (m, h) => { try { return String.fromCodePoint(parseInt(h, 16)) } catch { return m } })
    .replace(/&#(\d+);/g, (m, d) => { try { return String.fromCodePoint(Number(d)) } catch { return m } })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
}

/** The host re-reads every quote the verifier cites; an unverifiable quote is no
 * evidence. A quote may match the raw bytes or their entity-decoded equivalent,
 * so both the raw junit and a plain-text renderer of the same line are accepted. */
export function checkQuotes(root: string, verdict: VerifierVerdict): { ok: boolean; why?: string } {
  if (verdict.verdict !== "proven") return { ok: false, why: verdict.reason ?? verdict.verdict }
  if (!verdict.evidence.length) return { ok: false, why: "verifier cited no evidence" }
  for (const item of verdict.evidence) {
    const path = inside(root, item.path)
    if (!path || !existsSync(path)) return { ok: false, why: `cited file ${item.path} does not exist` }
    if (!item.quote || collapse(item.quote).length < 8) return { ok: false, why: `quote from ${item.path} is too short to check` }
    const raw = readFileSync(path, "utf8")
    const hit = (hay: string, needle: string) => collapse(hay).includes(collapse(needle))
    if (!hit(raw, item.quote) && !hit(decodeEntities(raw), decodeEntities(item.quote)))
      return { ok: false, why: `quoted text not found in ${item.path} (raw or entity-decoded)` }
  }
  return { ok: true }
}

export async function verifyClaim(contract: Contract, state: RunState, deps: { root: string; contractText: string; verifier?: VerifierRun; shell?: typeof runShell; onProgress?: (activity: RunState["activity"]) => void; environment?: string[]; loadCore?: () => Promise<ContractProvider>; /** T214: whether the store is out of the worker's reach where this verification runs. The caller declares it from its own adapter, never from the run record: that is in the same file a worker on an unguarded harness can write. Absent means no guard. */ guarded?: boolean; /** T214: the run's ledger, oldest first. The last owner word on a criterion within THIS run decides whether its recorded human pass counts. */ ledger?: () => LedgerRow[]; /** T214: what THIS PROCESS saw the owner decide on a criterion of this run: the typed command, the form, the TUI or a parent's act, each journaled as it was given. The only approval verification honours. Absent means none can be shown. */ receipts?: (criterionId: string) => "approve" | "reject" | undefined ; /** T283: the contract provider that wrote the run's current lock (lockProviderOf). */ lockProvider?: () => string | undefined; /** T307: the environment git runs in for diff, absent and protect checks; absent means this process's. */ env?: GitEnv }): Promise<VerifyOutcome> {
  const { root } = deps
  const integrity: string[] = []
  const lock = await checkLock(deps.contractText, state.lock, deps.loadCore)
  // T279: with core missing or broken only one provider could check. When the
  // ledger names another provider (a core) as the one that wrote the current
  // lock (T283: the amendment that wrote it, else the start), its lock algorithm
  // may differ, so the mismatch is not proof of an edit; otherwise it is a changed contract.
  const started = !lock.ok && lock.sole ? deps.lockProvider?.() : undefined
  if (!lock.ok)
    integrity.push(
      started && started !== lock.sole
        ? `the run's lock could not be reproduced by the installed contract provider (${lock.sole}): the run's current lock was written under ${started}, which did not load here, and its lock algorithm may differ, or the contract was edited. Reinstall ${started.replace(/^cleocode-core@/, "@cleocode/core@")}; otherwise the owner re-locks with /goal amend confirm or aborts and starts fresh; a worker must never edit .opencode/goals/.`
        : "goal.yaml changed since the run started: the contract is sha256-locked for this run. The owner re-locks an amended contract with /goal amend confirm (audit-trailed, generation-bound) or aborts and starts fresh; a worker must never edit .opencode/goals/.",
    )
  if (contract.protect.length) {
    // T193: an owner-blessed path is exempt only while it still holds the exact
    // blob the owner blessed, so a later edit is caught again.
    const blessed = (f: string) => !!state.blessed?.some((b) => b.path === f && worktreeBlob(root, f, deps.env) === b.blob)
    const touched = changedSince(root, state.base.commit, deps.env).filter((f) => matchesAny(f, contract.protect) && !blessed(f))
    if (touched.length) integrity.push(`protected paths were modified: ${touched.slice(0, 10).join(", ")}. Restore them; do not change the oracle to make it pass.`)
  }

  const results: CheckResult[] = []
  // T178: a verifier proof is bound to the bytes it quoted. Before anything
  // re-runs, name every previously proven criterion whose cited files moved —
  // and demote it in the state so the old pass cannot stand for bytes nobody
  // checked. A host check is exempt: it runs again below and re-establishes its
  // own result, so it is never bound to verifier evidence.
  const verifierIDs = new Set(contract.criteria.filter((c) => c.check.kind === "verifier").map((c) => c.id))
  const demotions = staleBindings(root, state.criteria, verifierIDs)
  for (const binding of demotions) {
    const prior = state.criteria[binding.criterion]
    if (!prior) continue
    state.criteria[binding.criterion] = {
      ...prior,
      status: "stale",
      at: Date.now(),
      detail: demotionReason(binding).slice(0, 600),
    }
  }
  // T057: an owner-approved criterion is final against HOST re-checks too —
  // a stale check (the live C15 needle case) must never stomp an explicit
  // sign-off. The owner outranks every automated re-verification.
  // T214: a pass recorded by a human is honoured only with a receipt the engine
  // journaled for it, and only where the worker cannot write the store. Without
  // that a worker on a harness with no write guard could grant itself a pass by
  // writing run.json, and the host would take it as the owner's word. The caller
  // says whether the worker can write the store: the run's own `harness` field
  // cannot say it, because that field is in the same file.
  const guarded = deps.guarded === true
  const signedOff = (id: string) => state.criteria[id]?.status === "pass" && state.criteria[id]?.by === "human"
  // The ledger is the audit: the owner's last word on a criterion within THIS
  // run. The scan starts at this run's start event, however long the ledger, and
  // a word that names another run is not this run's.
  const events = deps.ledger?.() ?? []
  const start = events.findIndex((e) => e.type === "start" && e.runId === state.runId)
  const mine = start < 0 ? [] : events.slice(start)
  const lastWord = (id: string) => mine.findLast((e) => (e.type === "approve" || e.type === "reject") && e.criterion === id && (e.runId === undefined || e.runId === state.runId))
  // T214: and an approval counts only when THIS process saw the owner give it.
  // Both files above can be written by a worker on another harness that shares
  // the project and has no write guard, so they are not proof on their own: a
  // forged pass with a forged approve line, verified once on OpenCode, used to
  // complete the goal. A process that has just restarted holds no receipt, so a
  // pass recorded before it is not honoured and the owner is asked again.
  const seen = (id: string) => deps.receipts?.(id)
  const ownerFinal = (id: string) => signedOff(id) && guarded && seen(id) === "approve" && lastWord(id)?.type === "approve"
  /** Why a recorded human pass is not honoured; undefined when it is honoured, or when none is recorded. */
  const notHonoured = (id: string): string | undefined => {
    if (!signedOff(id) || ownerFinal(id)) return undefined
    if (!guarded) return "a human pass is not honoured on this path: it has no write guard, so the record could be the worker's own. Sign it off on OpenCode, or with a phase-C signature."
    const word = lastWord(id)
    if (seen(id) === "reject" || word?.type === "reject") return "a human pass is not honoured: the owner's last recorded decision on this criterion in this run is a rejection"
    if (!word) return "a human pass is not honoured without a journaled approval of this criterion in this run"
    if (seen(id) === undefined) return "a human pass is not honoured without an approval this engine process saw the owner give: it was recorded before a restart, or written by someone else. Approve it again."
    return undefined
  }
  // T297: a pass the internal decider gave a routine flag is honoured only
  // for a criterion the flag path may decide, only with the run's own
  // `criterion-decided` line AND only where the worker cannot write the store
  // (T214): on an unguarded harness both files are the worker's to write, so
  // neither is proof there. Never for an invariant or a human criterion: the
  // flag path decides neither, so such a record was written by hand.
  const decidable = new Set(contract.criteria.filter((c) => c.check.kind !== "human").map((c) => c.id))
  const recordedDecider = (id: string) => state.criteria[id]?.status === "pass" && state.criteria[id]?.by === "decider"
  const deciderFinal = (id: string) => decidable.has(id) && recordedDecider(id) && guarded && decidedPassRow(mine, id, state.runId) !== undefined
  /** Why a recorded decider pass is not honoured; undefined when it is honoured, or when none is recorded. */
  const deciderNotHonoured = (id: string): string | undefined => {
    if (!recordedDecider(id) || deciderFinal(id)) return undefined
    if (!decidable.has(id)) return "a pass recorded as decided internally is not honoured: the flag path never decides this criterion (an invariant or a kind:human criterion), so the record was written by hand"
    if (decidedPassRow(mine, id, state.runId) === undefined) return "a pass recorded as decided internally is not honoured: this run's ledger holds no criterion-decided line for it"
    return "a pass recorded as decided internally is not honoured on this path: it has no write guard, so the record could be the worker's own"
  }
  const deciderPassed = (id: string): CheckResult => ({ id, pass: true, by: "decider", detail: state.criteria[id]?.detail || "decided internally" })
  const checkable = [...contract.criteria, ...contract.invariants].filter((c) => isHostCheck(c.check))
  for (const [index, c] of checkable.entries()) {
    if (ownerFinal(c.id)) {
      results.push({ id: c.id, pass: true, by: "human", detail: "approved by the owner (final)" })
      continue
    }
    if (deciderFinal(c.id)) {
      results.push(deciderPassed(c.id))
      continue
    }
    // T063: the tracer shows live per-criterion progress through the checks
    state.activity = { kind: "verifying", since: state.activity?.since ?? Date.now(), detail: `check ${c.id} · ${index + 1}/${checkable.length}` }
    deps.onProgress?.(state.activity)
    const r = await runHostCheck(c.check, root, state.base.commit, deps.shell, deps.env)
    results.push({ id: c.id, pass: r.pass, by: "host", detail: r.detail, raw: r.raw })
  }

  const semantic = contract.criteria.filter((c) => c.check.kind === "verifier")
  const strictExtra = contract.verification.mode === "strict" ? contract.criteria.filter((c) => isHostCheck(c.check) && results.find((r) => r.id === c.id)?.pass) : []
  // T051: an owner-approved criterion (pass by:human) is final — the owner
  // outranks the verifier, so re-verification must respect it permanently
  // instead of re-running a child that can stomp an explicit sign-off.
  // T297: a criterion the internal decider passed (and verification honours) is not re-judged either.
  const toVerify = (contract.verification.mode === "host" ? [] : [...semantic, ...strictExtra]).filter((c) => !ownerFinal(c.id) && !deciderFinal(c.id))
  for (const c of [...semantic, ...strictExtra]) {
    if (results.some((r) => r.id === c.id)) continue
    if (ownerFinal(c.id)) results.push({ id: c.id, pass: true, by: "human", detail: "approved by the owner (final)" })
    else if (deciderFinal(c.id)) results.push(deciderPassed(c.id))
  }
  if (toVerify.length) {
    if (!deps.verifier) {
      for (const c of toVerify) results.push({ id: c.id, pass: false, by: "verifier", detail: "verifier unavailable; failing closed" })
    } else {
      const run = await deps.verifier({ contract, state, criteria: toVerify, host: results }).catch((error) => ({ verdicts: [] as VerifierVerdict[], by: "verifier" as const, error: String(error) }))
      for (const c of toVerify) {
        const v = run.verdicts.find((x) => x.id === c.id)
        const checked = v ? checkQuotes(root, v) : { ok: false, why: run.error ? `verifier failed: ${run.error}` : "verifier returned no verdict" }
        const prior = results.findIndex((r) => r.id === c.id)
        const by: CheckResult["by"] = run.by === "verifier-fallback" ? "verifier-fallback" : "verifier"
        // T178: a proven verdict is bound to the exact bytes the host just
        // re-read. The digests ride in the result so the state can hold them.
        const evidence = checked.ok && v ? { files: captureFileDigests(root, v.evidence.map((e) => e.path)), at: Date.now() } : undefined
        const entry: CheckResult = {
          id: c.id,
          pass: checked.ok,
          by,
          detail: checked.ok ? `proven with ${v!.evidence.length} quote(s)${run.by === "verifier-fallback" ? " (parsed fallback verdict)" : ""}${bindingNote(evidence!.files)}` : checked.why ?? "not proven",
          ...(evidence ? { evidence } : {}),
          raw: v,
        }
        if (prior >= 0) {
          const hostSide = results[prior]!
          // T179: the host ran its check and passed; the verifier then said the
          // criterion is not proven. That is a disagreement between two honest
          // machines — record both sides as `disputed` and let the owner decide,
          // instead of folding it into a plain verifier fail.
          if (v && (v.verdict === "not_proven" || v.verdict === "contradicted")) {
            results[prior] = {
              id: c.id,
              pass: false,
              by: "disputed",
              detail: `host passed but the verifier says ${v.verdict}${v.reason ? `: ${v.reason}` : ""}`,
              dispute: { host: hostSide.detail, verifier: entry.detail, verdict: v.verdict, ...(v.reason ? { reason: v.reason } : {}) },
              raw: v,
            }
            continue
          }
          // strict mode: the verifier must agree with the passing host check
          if (!checked.ok) results[prior] = { ...entry, detail: `host passed but verifier disagrees: ${entry.detail}` }
        } else results.push(entry)
      }
    }
  }

  const needsHuman = contract.criteria.filter((c) => c.check.kind === "human" && !ownerFinal(c.id)).map((c) => c.id)
  for (const c of contract.criteria.filter((c) => c.check.kind === "human")) {
    // T214: a recorded pass counts only when it is honoured; otherwise the line says why.
    results.push({ id: c.id, pass: ownerFinal(c.id), by: "human", detail: ownerFinal(c.id) ? "approved by the owner" : (notHonoured(c.id) ?? "awaiting owner sign-off") })
  }

  const required = new Set([...contract.criteria.filter((c) => c.essential).map((c) => c.id), ...contract.invariants.map((c) => c.id)])
  const failed = results.filter((r) => required.has(r.id) && !r.pass && r.by !== "human")
  // T179: a host/verifier disagreement is not a plain fail — it is a question
  // for the owner. `passed` still cannot be true while one is open.
  const disputed = results.filter((r) => r.by === "disputed" && required.has(r.id)).map((r) => r.id)
  // T178: a demoted criterion only blocks when this round did not re-prove it.
  const reProven = new Set(results.filter((r) => r.pass).map((r) => r.id))
  const staleOpen = demotions.filter((d) => !reProven.has(d.criterion))
  const passed = integrity.length === 0 && failed.length === 0 && needsHuman.filter((id) => required.has(id)).length === 0 && disputed.length === 0 && staleOpen.length === 0

  const lines: string[] = []
  // The environment is not a criterion: it is context a human needs to judge a
  // verdict. A version bump or a HEAD move between turns is named here instead
  // of silently standing behind a "pass" stamped on the previous tree.
  for (const line of deps.environment ?? []) lines.push(line)
  for (const i of integrity) lines.push(`INTEGRITY: ${i}`)
  // T179: name BOTH sides of every disagreement before the ordinary failures.
  for (const r of results) {
    if (r.by !== "disputed" || !r.dispute) continue
    const c = [...contract.criteria, ...contract.invariants].find((x) => x.id === r.id)
    const host = r.dispute.host.replace(/\n/g, "\n      ")
    const verifier = r.dispute.verifier.replace(/\n/g, "\n      ")
    lines.push(
      `${r.id} DISPUTED ${required.has(r.id) ? "" : "(optional) "}[host × verifier] ${c?.statement ?? ""}\n    host passed: ${host}\n    verifier said ${r.dispute.verdict}${r.dispute.reason ? `: ${r.dispute.reason}` : ""}: ${verifier}`,
    )
  }
  // T178: the old proof is gone by name, not silently carried forward.
  const named = new Set<string>()
  for (const binding of staleOpen) {
    if (named.has(binding.criterion)) continue
    named.add(binding.criterion)
    const c = [...contract.criteria, ...contract.invariants].find((x) => x.id === binding.criterion)
    lines.push(`${binding.criterion} STALE ${required.has(binding.criterion) ? "" : "(optional) "}[verifier] ${c?.statement ?? ""}\n    ${demotionReason(binding)}. Re-prove it against the current bytes.`)
  }
  for (const r of results) {
    if (r.pass || r.by === "disputed") continue
    const c = [...contract.criteria, ...contract.invariants].find((x) => x.id === r.id)
    lines.push(`${r.id} ${required.has(r.id) ? "FAILED" : "not met (optional)"} [${r.by}] ${c?.statement ?? ""}\n    ${r.detail.replace(/\n/g, "\n    ")}`)
  }
  // T297: a recorded decider pass that was not honoured is named, never
  // silently skipped: the criterion was checked again as if no pass existed.
  for (const c of [...contract.criteria, ...contract.invariants]) {
    const why = deciderNotHonoured(c.id)
    if (!why) continue
    const again = results.find((r) => r.id === c.id)
    lines.push(
      `${c.id} DECIDER PASS NOT HONOURED ${required.has(c.id) ? "" : "(optional) "}${c.statement}\n    ${why}. ${
        again ? (again.pass ? `Checked again by the ${again.by}: passed.` : `Checked again by the ${again.by}: ${again.detail.split("\n")[0]}`) : "Not checked again this round."
      }`,
    )
  }
  if (!lines.length) lines.push("All required criteria passed.")
  return { passed, needsHuman, results, integrity, lines, demotions, disputed, ...(lock.skew ? { lockSkew: lock.skew } : {}) }
}
