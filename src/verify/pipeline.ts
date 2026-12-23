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
import type { HumanAct, HumanDecisionProof } from "../engine/human-decision"
import { why } from "../util/why"
import { bindingNote, captureFileDigests, demotionReason, inside, staleBindings, type StaleBinding } from "./evidence"

/** T214: the rows of a run's ledger that can decide a recorded human pass. T297: `outcome` reads a `criterion-decided` line. T278: `source` and `decision` name a word routed through CLEO (`ocg approve|reject`). */
export type LedgerRow = { type: string; criterion?: string; runId?: string; outcome?: unknown; source?: unknown; decision?: unknown }

/** Both sides of a host/verifier disagreement, kept verbatim so the verdict says what the host observed. */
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

/** T278: what verification re-verifies through the cleo CLI for a word routed through CLEO: the decision its ledger line names, the act, and the criterion as the contract states it. */
export type HumanDecisionCheck = { decisionId: string; act: HumanAct; criterion: Criterion }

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
      // Goal state is not evidence: exclude the fingerprint's resolved store paths so no run.json or ledger line satisfies or breaks a criterion.
      const excludes = storeExcludePaths(root).map((rel) => quoted(`:(exclude)${rel}`)).join(" ")
      const cmd = isRepo(root, env)
        ? `git grep -n -I -E -e ${quoted(check.pattern)} -- ${paths.map(quoted).join(" ")} ${excludes}`
        : `grep -rnIE --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=goals -e ${quoted(check.pattern)} ${paths.map(quoted).join(" ")}`
      const result = await shell(cmd, root, 120)
      // A stopped search did not search: its empty output is not "no matches".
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
  // A stopped command is no verdict: its empty status and output must not be compared with the expectation.
  if (result.stopped) return result.stopped
  if (result.timedOut) return `timed out after ${check.timeout ?? 300}s`
  const e = check.expect ?? { exit: 0 }
  if (e.exit !== undefined && result.exit !== e.exit) return `exit ${result.exit}, expected ${e.exit}`
  if (e.stdout_contains && !result.stdout.includes(e.stdout_contains)) return `output lacks "${e.stdout_contains}"`
  if (e.stdout_regex && !new RegExp(e.stdout_regex, "m").test(result.stdout)) return `output does not match /${e.stdout_regex}/`
  return undefined
}

const collapse = (s: string) => s.replace(/\s+/g, " ").trim()

/** Decode JUnit/XML entity escapes so a verifier quoting the decoded line still matches the raw bytes; decode both sides before comparing. */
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

export async function verifyClaim(contract: Contract, state: RunState, deps: { root: string; contractText: string; verifier?: VerifierRun; shell?: typeof runShell; onProgress?: (activity: RunState["activity"]) => void; environment?: string[]; loadCore?: () => Promise<ContractProvider>; /** T214: whether the store is out of the worker's reach where this verification runs. The caller declares it from its own adapter, never from the run record: that is in the same file a worker on an unguarded harness can write. Absent means no guard. */ guarded?: boolean; /** T214: the run's ledger, oldest first. The last owner word on a criterion within THIS run decides whether its recorded human pass counts. */ ledger?: () => LedgerRow[]; /** T214: what THIS PROCESS saw the owner decide on a criterion of this run: the typed command, the form, the TUI or a parent's act, each journaled as it was given. The only approval verification honours. Absent means none can be shown. */ receipts?: (criterionId: string) => "approve" | "reject" | undefined ; /** T278: re-verifies through the cleo CLI the decision a word routed through CLEO names (a ledger approve or reject line with `source: "ocg"` and a `decision`), with a bounded timeout. Asked only for such a word on a recorded human pass or fail; absent means none can be proven here, so none is honoured. Verification never writes. */ decision?: (check: HumanDecisionCheck) => Promise<HumanDecisionProof>; /** T283: the contract provider that wrote the run's current lock (lockProviderOf). */ lockProvider?: () => string | undefined; /** T307: the environment git runs in for diff, absent and protect checks; absent means this process's. */ env?: GitEnv; /** T210: why no verifier can run here, naming the harness; written on each criterion the verifier was asked about. Absent means the caller said nothing, and the bare text is used. */ verifierUnavailable?: string }): Promise<VerifyOutcome> {
  const { root } = deps
  const integrity: string[] = []
  const lock = await checkLock(deps.contractText, state.lock, deps.loadCore)
  // With only one lock provider able to check, a mismatch is no proof of an edit when the ledger names another provider as the current lock's writer.
  const started = !lock.ok && lock.sole ? deps.lockProvider?.() : undefined
  if (!lock.ok)
    integrity.push(
      started && started !== lock.sole
        ? `the run's lock could not be reproduced by the installed contract provider (${lock.sole}): the run's current lock was written under ${started}, which did not load here, and its lock algorithm may differ, or the contract was edited. Reinstall ${started.replace(/^cleocode-core@/, "@cleocode/core@")}; otherwise the owner re-locks with /goal amend confirm or aborts and starts fresh; a worker must never edit .opencode/goals/.`
        : "goal.yaml changed since the run started: the contract is sha256-locked for this run. The owner re-locks an amended contract with /goal amend confirm (audit-trailed, generation-bound) or aborts and starts fresh; a worker must never edit .opencode/goals/.",
    )
  if (contract.protect.length) {
    // An owner-blessed path is exempt only while it holds the exact blessed blob, so a later edit is caught again.
    const blessed = (f: string) => !!state.blessed?.some((b) => b.path === f && worktreeBlob(root, f, deps.env) === b.blob)
    const touched = changedSince(root, state.base.commit, deps.env).filter((f) => matchesAny(f, contract.protect) && !blessed(f))
    if (touched.length) integrity.push(`protected paths were modified: ${touched.slice(0, 10).join(", ")}. Restore them; do not change the oracle to make it pass.`)
  }

  const results: CheckResult[] = []
  // A verifier proof binds the bytes it quoted: before anything re-runs, demote every proven verifier criterion whose cited files moved.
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
  // An owner-approved criterion is final even against host re-checks: a stale check must never stomp an explicit sign-off.
  // A human pass is honoured only with a receipt the engine journaled, and only where the worker cannot write the store
  // (else it could grant itself a pass by writing run.json). The caller says which: the run's own `harness` field cannot, being in the same file.
  const guarded = deps.guarded === true
  const signedOff = (id: string) => state.criteria[id]?.status === "pass" && state.criteria[id]?.by === "human"
  // The ledger is the audit: the owner's last word on a criterion within THIS
  // run. The scan starts at this run's start event, however long the ledger, and
  // a word that names another run is not this run's.
  const events = deps.ledger?.() ?? []
  const start = events.findIndex((e) => e.type === "start" && e.runId === state.runId)
  const mine = start < 0 ? [] : events.slice(start)
  const lastWord = (id: string) => mine.findLast((e) => (e.type === "approve" || e.type === "reject") && e.criterion === id && (e.runId === undefined || e.runId === state.runId))
  // An approval counts only when THIS process saw it: both files are writable by an unguarded worker, so a restarted process asks the owner again.
  const seen = (id: string) => deps.receipts?.(id)
  // T278: a word may be routed through CLEO instead of given in this process:
  // `ocg approve|reject` writes it with `source: "ocg"` and the decision it
  // verified (src/engine/human-decision.ts). The files are still no proof on
  // their own (a worker on an unguarded harness writes them), so the engine
  // re-verifies the named decision through its own cleo runner. Proven, the
  // word stands exactly like the owner's: with or without a write guard or a
  // receipt this process saw, on a tick harness too, because the proof is
  // CLEO's record. Not proven, it is not honoured, and the verdict names the
  // decision. Verification reads only; it writes nothing.
  const routed = (id: string): { decisionId: string; act: HumanAct } | undefined => {
    const word = lastWord(id)
    const decisionId = typeof word?.decision === "string" ? word.decision.trim() : ""
    return word?.source === "ocg" && decisionId ? { decisionId, act: word.type as HumanAct } : undefined
  }
  const isRouted = (id: string) => lastWord(id)?.source === "ocg"
  const humanFailed = (id: string) => state.criteria[id]?.status === "fail" && state.criteria[id]?.by === "human"
  const unproven = (why: string): HumanDecisionProof => ({ proven: false, why })
  const proofs = new Map<string, HumanDecisionProof>()
  for (const c of [...contract.criteria, ...contract.invariants]) {
    const route = routed(c.id)
    if (!route || !(signedOff(c.id) || humanFailed(c.id))) continue
    const check: HumanDecisionCheck = { ...route, criterion: c }
    // Only a kind:human criterion can be settled by a decision; anything else is refused without a cleo call.
    proofs.set(
      c.id,
      c.check.kind !== "human"
        ? unproven(`${c.id} is a ${c.check.kind} check, which a CLEO decision cannot settle`)
        : !deps.decision
          ? unproven("the decision was not re-verified on this path")
          : await Promise.resolve()
              .then(() => deps.decision!(check))
              .catch((error: unknown) => unproven(`the cleo CLI could not be asked (${why(error)})`)),
    )
  }
  const routedFinal = (id: string) => proofs.get(id)?.proven === true && routed(id)?.act === "approve"
  const ownerFinal = (id: string) => {
    if (!signedOff(id) || lastWord(id)?.type !== "approve") return false
    return isRouted(id) ? routedFinal(id) : guarded && seen(id) === "approve"
  }
  /** T278: the verdict text for a criterion whose last word is routed through CLEO and whose record is a human pass or fail. It names the decision, honoured or not. */
  const routedDetail = (id: string): string => {
    const route = routed(id)
    const proof = proofs.get(id)
    const approved = route?.act === "approve"
    if (proof?.proven && approved && signedOff(id)) return `approved through CLEO decision ${route!.decisionId} by ${proof.decider} (${proof.recorder})`
    if (proof?.proven && !approved && humanFailed(id)) return `rejected through CLEO decision ${route!.decisionId} by ${proof.decider} (${proof.recorder})`
    if (!proof?.proven) return `${approved ? "A human pass" : "A rejection"} routed through CLEO decision ${route?.decisionId ?? "(none)"} is not honoured: ${proof ? proof.why : "the decision was not re-verified on this path"}`
    return `CLEO decision ${route!.decisionId} is proven as ${approved ? "an approval" : "a rejection"} by ${proof.decider}, but ${id} is recorded as ${state.criteria[id]?.status}${signedOff(id) ? " by a human" : ""}: the record and the decision disagree, so the pass is not honoured`
  }
  /** Why a recorded human pass is not honoured; undefined when it is honoured, or when none is recorded. */
  const notHonoured = (id: string): string | undefined => {
    if (!signedOff(id) || ownerFinal(id)) return undefined
    const word = lastWord(id)
    // T278: a routed word is judged by its decision alone, whatever the guard or the receipts say.
    if (word?.source === "ocg") return routed(id) ? routedDetail(id) : "a human pass is not honoured: its last recorded word says it was routed through CLEO but names no decision"
    if (!guarded) return "a human pass is not honoured on this path: it has no write guard, so the record could be the worker's own. Sign it off on OpenCode, or with a phase-C signature."
    if (seen(id) === "reject" || word?.type === "reject") return "a human pass is not honoured: the owner's last recorded decision on this criterion in this run is a rejection"
    if (!word) return "a human pass is not honoured without a journaled approval of this criterion in this run"
    if (seen(id) === undefined) return "a human pass is not honoured without an approval this engine process saw the owner give: it was recorded before a restart, or written by someone else. Approve it again."
    return undefined
  }
  // A decider pass is honoured only for a flag-decidable criterion, with the run's `criterion-decided` line, on a guarded harness; never for invariants or human criteria.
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
  // An owner-approved or honoured decider pass is final: re-verification never re-runs a child that could stomp it.
  const toVerify = (contract.verification.mode === "host" ? [] : [...semantic, ...strictExtra]).filter((c) => !ownerFinal(c.id) && !deciderFinal(c.id))
  for (const c of [...semantic, ...strictExtra]) {
    if (results.some((r) => r.id === c.id)) continue
    if (ownerFinal(c.id)) results.push({ id: c.id, pass: true, by: "human", detail: "approved by the owner (final)" })
    else if (deciderFinal(c.id)) results.push(deciderPassed(c.id))
  }
  if (toVerify.length) {
    if (!deps.verifier) {
      for (const c of toVerify) results.push({ id: c.id, pass: false, by: "verifier", detail: deps.verifierUnavailable ?? "verifier unavailable; failing closed" })
    } else {
      const run = await deps.verifier({ contract, state, criteria: toVerify, host: results }).catch((error) => ({ verdicts: [] as VerifierVerdict[], by: "verifier" as const, error: String(error) }))
      for (const c of toVerify) {
        const v = run.verdicts.find((x) => x.id === c.id)
        const checked = v ? checkQuotes(root, v) : { ok: false, why: run.error ? `verifier failed: ${run.error}` : "verifier returned no verdict" }
        const prior = results.findIndex((r) => r.id === c.id)
        const by: CheckResult["by"] = run.by === "verifier-fallback" ? "verifier-fallback" : "verifier"
        // A proven verdict is bound to the bytes the host just re-read; the digests ride in the result.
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
          // Host passed but the verifier says not proven: a disagreement for the owner, recorded as `disputed`, not a plain fail.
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
    // T278: a recorded pass or fail whose last word is routed through CLEO names that decision, honoured or not.
    const throughCleo = routed(c.id) !== undefined && (signedOff(c.id) || humanFailed(c.id))
    results.push({ id: c.id, pass: ownerFinal(c.id), by: "human", detail: throughCleo ? routedDetail(c.id) : ownerFinal(c.id) ? "approved by the owner" : (notHonoured(c.id) ?? "awaiting owner sign-off") })
  }

  const required = new Set([...contract.criteria.filter((c) => c.essential).map((c) => c.id), ...contract.invariants.map((c) => c.id)])
  const failed = results.filter((r) => required.has(r.id) && !r.pass && r.by !== "human")
  // A disagreement is a question for the owner, not a fail; `passed` cannot be true while one is open.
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
  // A recorded decider pass that was not honoured is named, never silently skipped.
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
