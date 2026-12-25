// Re-checks every committed proof under docs/proofs/*.json:
// - store archive exists, every file matches its sha256/bytes and SHA256SUMS, and no unlisted file is present;
// - the scratch git repository bundle is archived, hashed and listed, and its refs are readable;
// - the ledger sequence matches the run's stage even for red proofs (a complete run needs >=2 turns/admits,
//   >=2 claims, >=2 verify-starts, complete after the last verify-start; a continuation-blocked run needs its
//   first turn, claim, verify-start and continuation-unsupported, and no complete);
// - outcome.json (for a complete run) is built from the archived host verification evidence after the host
//   verified, matches that verdict and the contract checks, and is absent for unfinished runs;
// - hook observations carry only allow-listed env key names with redacted values, and AGY/Claude/Codex live
//   hook checks run for every proof at the close stage, not only ok:true;
// - committed text artifacts contain no absolute home path;
// - for ok:true, the task export is done and cleo goal close completed the task.
// Exits 1 if any proof is invalid or still red (ok:false, e.g. blocked by T401/T15833).
import { createHash } from "node:crypto"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { parseContract } from "../src/contract/parse"
import { PROOF_ENV_ALLOWLIST, REDACTED, privacyLeaks } from "./proof-privacy"

const REPO = resolve(join(import.meta.dir, ".."))
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex")
const ALLOWED_ENV_KEYS = new Set<string>(PROOF_ENV_ALLOWLIST)
const BINARY_ARCHIVE = /\.(?:gz|bundle|db|db-wal|db-shm|sqlite)$/

type StoredFile = { path: string; sha256: string; bytes: number }

const listFiles = (dir: string, prefix = ""): string[] => {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...listFiles(join(dir, entry.name), rel))
    else out.push(rel)
  }
  return out.sort()
}

type SafeJson<T = any> = { ok: true; value: T } | { ok: false; error: string }
const safeJson = (text: string): SafeJson => {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

const readJson = (path: string): SafeJson => {
  try {
    return safeJson(readFileSync(path, "utf8"))
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

const parseLedger = (text: string): { ok: true; events: any[] } | { ok: false; error: string } => {
  const events: any[] = []
  const lines = text.split("\n")
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (!line.trim()) continue
    const parsed = safeJson(line)
    if (!parsed.ok) return { ok: false, error: `line ${i + 1}: ${parsed.error}` }
    if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value) || typeof parsed.value.type !== "string") {
      return { ok: false, error: `line ${i + 1}: expected a JSON object with a string type` }
    }
    events.push(parsed.value)
  }
  return { ok: true, events }
}

const outcomeEvidenceFor = (check: any): Record<string, unknown> | null => {
  switch (check?.kind) {
    case "file":
    case "contains":
      return { kind: check.kind, paths: [String(check.path)] }
    case "absent":
      return { kind: "absent", paths: Array.isArray(check.paths) && check.paths.length ? check.paths.map(String) : ["."] }
    case "diff":
      return { kind: "diff", paths: (check.paths ?? []).map(String) }
    default:
      return null
  }
}

const checkProof = (path: string): string[] => {
  const errors: string[] = []
  try {
    let rawProof = ""
    try {
      rawProof = readFileSync(path, "utf8")
    } catch (error) {
      return [`proof JSON is unreadable: ${error instanceof Error ? error.message : String(error)}`]
    }
    for (const leak of privacyLeaks(rawProof)) errors.push(`proof JSON ${leak}`)
    const proofRead = safeJson(rawProof)
    if (!proofRead.ok) return [`proof JSON is invalid: ${proofRead.error}`]
    const proof = proofRead.value
    const harness = String(proof?.harness ?? "?")
    if (!Array.isArray(proof.blockers)) errors.push("blockers must be an array")
    if (!proof.openGoal || typeof proof.openGoal.commit !== "string") errors.push("missing openGoal metadata")
    else {
      const g = proof.openGoal
      const commit = Bun.spawnSync(["git", "rev-parse", "--verify", `${g.commit}^{commit}`], { cwd: REPO, stdout: "pipe", stderr: "pipe" })
      if (commit.exitCode !== 0) errors.push(`openGoal.commit ${g.commit} is not a commit in this repository`)
      if (typeof g.describe !== "string" || !g.describe.includes(g.commit.slice(0, 7))) errors.push("openGoal.describe does not name the recorded commit")
      if (typeof g.diffSha256 !== "string" || !/^[0-9a-f]{64}$/.test(g.diffSha256)) errors.push("openGoal.diffSha256 missing")
      if (g.dirty === false && g.diffSha256 !== sha256("")) errors.push("openGoal honest dirty=false but diffSha256 is not the empty diff hash")
    }
    if (!proof.store) {
      if (proof.ok) errors.push("ok:true proof has no archived store")
      return errors
    }
    const dir = join(REPO, proof.store.dir)
    if (!existsSync(dir)) {
      errors.push(`store directory missing: ${proof.store.dir}`)
      return errors
    }
    const actual = listFiles(dir).filter((p) => p !== "SHA256SUMS")
    const listed: StoredFile[] = Array.isArray(proof.store.files) ? proof.store.files : []
    const listedByPath = new Map(listed.map((f) => [f.path, f]))
    for (const p of actual) {
      const bytes = readFileSync(join(dir, p))
      const f = listedByPath.get(p)
      if (!f) errors.push(`store file not listed in proof: ${p}`)
      else {
        if (f.bytes !== bytes.length) errors.push(`byte count mismatch for ${p}`)
        if (f.sha256 !== sha256(bytes)) errors.push(`sha256 mismatch for ${p}`)
      }
      if (!BINARY_ARCHIVE.test(p)) {
        for (const leak of privacyLeaks(bytes.toString("utf8"))) errors.push(`store file ${p} ${leak}`)
      }
    }
    for (const f of listed) if (!actual.includes(f.path)) errors.push(`listed store file missing: ${f.path}`)
    const sumsPath = join(dir, "SHA256SUMS")
    if (!existsSync(sumsPath)) errors.push("SHA256SUMS missing")
    else {
      const sums = new Map(
        readFileSync(sumsPath, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const [hash, ...rest] = line.split(/\s+/)
            return [rest.join(" "), hash]
          }),
      )
      for (const p of actual) if (sums.get(p) !== listedByPath.get(p)?.sha256) errors.push(`SHA256SUMS mismatch for ${p}`)
      for (const p of sums.keys()) if (!actual.includes(p!)) errors.push(`SHA256SUMS lists missing file ${p}`)
    }
    // Scratch git repository bundle.
    let bundleHeads = ""
    if (!proof.repo || typeof proof.repo !== "object") errors.push("proof.repo bundle metadata missing")
    else {
      const bundleName = typeof proof.repo.bundle === "string" ? proof.repo.bundle : ""
      if (!bundleName) errors.push("proof.repo.bundle missing")
      else {
        const bundlePath = join(dir, bundleName)
        if (!existsSync(bundlePath)) errors.push(`archived git bundle missing: ${bundleName}`)
        else {
          const bytes = readFileSync(bundlePath)
          if (proof.repo.bytes !== bytes.length) errors.push(`bundle byte count mismatch: ${bundleName}`)
          if (proof.repo.sha256 !== sha256(bytes)) errors.push(`bundle sha256 mismatch: ${bundleName}`)
          if (!listedByPath.has(bundleName) || !actual.includes(bundleName)) errors.push(`bundle ${bundleName} is not listed in store files/SHA256SUMS`)
          const heads = Bun.spawnSync(["git", "bundle", "list-heads", bundlePath], { cwd: dir, stdout: "pipe", stderr: "pipe" })
          if (heads.exitCode !== 0) errors.push(`git bundle list-heads failed for ${bundleName}: ${String(heads.stderr ?? "").trim().slice(0, 300)}`)
          else {
            bundleHeads = String(heads.stdout ?? "").trim()
            if (!bundleHeads) errors.push(`archived git bundle ${bundleName} contains no refs`)
          }
        }
      }
    }
    // Work artifacts and their hashes.
    for (const [key, file] of [["proofSha256", "proof.txt"], ["secondSha256", "second.txt"], ["outcomeSha256", "outcome.json"]] as const) {
      const expected = proof.artifacts?.[key]
      if (expected) {
        const p = join(dir, file)
        if (!existsSync(p)) errors.push(`work artifact missing from store: ${file}`)
        else if (sha256(readFileSync(p)) !== expected) errors.push(`work artifact hash mismatch: ${file}`)
      }
    }
    // Ledger sequence, run and task export.
    const ledgerPath = join(dir, "ledger.jsonl")
    const runPath = join(dir, "run.json")
    const taskPath = join(dir, "cleo-task.json")
    if (!existsSync(ledgerPath) || !existsSync(runPath) || !existsSync(taskPath)) {
      errors.push("store missing ledger.jsonl, run.json or cleo-task.json")
      return errors
    }
    const ledgerRead = parseLedger(readFileSync(ledgerPath, "utf8"))
    if (!ledgerRead.ok) {
      errors.push(`ledger.jsonl is not valid JSON: ${ledgerRead.error}`)
      return errors
    }
    const runRead = readJson(runPath)
    if (!runRead.ok) {
      errors.push(`run.json is not valid JSON: ${runRead.error}`)
      return errors
    }
    const taskRead = readJson(taskPath)
    if (!taskRead.ok) errors.push(`cleo-task.json is not valid JSON: ${taskRead.error}`)
    const events = ledgerRead.events
    const run = runRead.value
    const taskExport = taskRead.ok ? taskRead.value : null
    if (proof.runId && run.runId !== proof.runId) errors.push(`runId mismatch: proof ${proof.runId} vs run ${run.runId}`)
    const startIndex = events.findIndex((e) => e?.type === "start")
    if (startIndex === -1) errors.push("ledger has no start")
    else if (events[startIndex]?.runId !== run.runId) errors.push("ledger start runId differs from run.json")
    const progressTypes = new Set(["turn", "admit", "claim", "verify-start", "complete"])
    const firstProgress = events.findIndex((e) => progressTypes.has(e?.type))
    if (startIndex !== -1 && firstProgress !== -1 && firstProgress < startIndex) errors.push("ledger progress appears before start")
    const progressTurns = events.filter((e) => e?.type === "turn" || e?.type === "admit").length
    const claims = events.filter((e) => e?.type === "claim").length
    const verifyStarts = events.filter((e) => e?.type === "verify-start").length
    const completes = events.filter((e) => e?.type === "complete").length
    const task = taskExport?.data?.task
    const blockers: any[] = Array.isArray(proof.blockers) ? proof.blockers : []
    const closeStage = blockers.some((b) => b?.stage === "close")
    const continuationStage = blockers.some((b) => b?.stage === "continuation")
    const runComplete = run.status === "complete" && run.verdict?.passed === true
    const completeStage = proof.ok === true || runComplete || closeStage
    const claimIdx = events.flatMap((e, i) => (e?.type === "claim" ? [i] : []))
    const verifyIdx = events.flatMap((e, i) => (e?.type === "verify-start" ? [i] : []))
    if (completeStage) {
      if (!runComplete) errors.push(`complete-stage proof run is not complete/passed: ${run.status} ${JSON.stringify(run.verdict)}`)
      if (progressTurns < 2) errors.push(`expected at least two turns/admits in ledger, found ${progressTurns}`)
      if (claims < 2) errors.push(`expected at least two claims (one per turn), found ${claims}`)
      if (verifyStarts < 2) errors.push(`expected at least two verify-start events, found ${verifyStarts}`)
      if (completes !== 1) errors.push(`expected exactly one complete event, found ${completes}`)
      if (events.some((e) => e?.type === "continuation-unsupported")) errors.push("complete-stage proof has continuation-unsupported in ledger")
      for (let i = 0; i < Math.min(2, claimIdx.length, verifyIdx.length); i++) {
        if (claimIdx[i]! >= verifyIdx[i]!) errors.push(`claim ${i + 1} does not precede verify-start ${i + 1}`)
      }
      const completeIdx = events.findIndex((e) => e?.type === "complete")
      const lastVerify = verifyIdx.length ? verifyIdx[verifyIdx.length - 1]! : -1
      if (completeIdx !== -1 && lastVerify !== -1 && completeIdx <= lastVerify) errors.push("complete does not follow the last verify-start")
    } else if (continuationStage) {
      if (progressTurns < 1) errors.push(`continuation-blocked proof expected at least one turn/admit, found ${progressTurns}`)
      if (claims < 1) errors.push(`continuation-blocked proof expected at least one claim, found ${claims}`)
      if (verifyStarts < 1) errors.push(`continuation-blocked proof expected at least one verify-start, found ${verifyStarts}`)
      if (completes !== 0) errors.push(`continuation-blocked proof has ${completes} complete event(s)`)
      if (!events.some((e) => e?.type === "continuation-unsupported")) errors.push("continuation-blocked proof has no continuation-unsupported in ledger")
      if (runComplete) errors.push("continuation-blocked run is complete/passed")
      if (claimIdx.length && verifyIdx.length && claimIdx[0]! >= verifyIdx[0]!) errors.push("first claim does not precede first verify-start")
    }
    // Outcome: built from the host verdict after verification for complete runs, absent before completion.
    const outcomePath = join(dir, "outcome.json")
    if (runComplete) {
      if (!existsSync(outcomePath)) errors.push("complete run has no archived outcome.json")
      else {
        const outcomeRead = readJson(outcomePath)
        if (!outcomeRead.ok) errors.push(`outcome.json is invalid JSON: ${outcomeRead.error}`)
        else {
          const outcome = outcomeRead.value
          if (outcome?.schema !== "goal-outcome/v1") errors.push("outcome.json schema is not goal-outcome/v1")
          if (outcome?.goal !== proof.slug) errors.push(`outcome.json goal ${JSON.stringify(outcome?.goal)} differs from proof slug ${proof.slug}`)
          if (proof.runId && outcome?.runId !== proof.runId) errors.push(`outcome.json runId ${JSON.stringify(outcome?.runId)} differs from proof runId ${proof.runId}`)
          if (outcome?.lock !== run.lock) errors.push("outcome.json lock differs from run.json lock")
          if (!/^[0-9a-f]{7,64}$/.test(String(outcome?.headCommit ?? ""))) errors.push("outcome.json headCommit is missing or not a commit hash")
          else if (bundleHeads && !bundleHeads.includes(String(outcome.headCommit))) errors.push(`outcome.json headCommit ${outcome.headCommit} is not a head in the archived git bundle`)
          const source = proof.artifacts?.outcomeSource
          if (typeof source !== "string" || !source) errors.push("proof.artifacts.outcomeSource is missing")
          else {
            const sourcePath = join(dir, source)
            if (!existsSync(sourcePath)) errors.push(`outcome source verification missing from store: ${source}`)
            else {
              const verdictRead = readJson(sourcePath)
              if (!verdictRead.ok) errors.push(`outcome source ${source} is invalid JSON: ${verdictRead.error}`)
              else {
                const verdict = verdictRead.value?.outcome ?? verdictRead.value
                if (verdict?.passed !== true) errors.push(`outcome source ${source} is not a passing host verdict`)
                const verdictResults: any[] = Array.isArray(verdict?.results) ? verdict.results : []
                const outcomeResults: any[] = Array.isArray(outcome?.results) ? outcome.results : []
                if (!outcomeResults.length) errors.push("outcome.json has no results")
                if (outcomeResults.length !== verdictResults.length) errors.push(`outcome.json result count ${outcomeResults.length} differs from host verdict ${verdictResults.length}`)
                const verdictById = new Map(verdictResults.map((r) => [String(r?.id), r]))
                for (const r of outcomeResults) {
                  const v = verdictById.get(String(r?.id))
                  if (!v) {
                    errors.push(`outcome.json result ${String(r?.id)} is absent from host verdict ${source}`)
                    continue
                  }
                  if (r.pass !== v.pass) errors.push(`outcome.json ${r.id} pass ${r.pass} differs from host verdict ${v.pass}`)
                  if (r.by !== v.by) errors.push(`outcome.json ${r.id} by ${r.by} differs from host verdict ${v.by}`)
                  if ((r.detail ?? null) !== (v.detail ?? null)) errors.push(`outcome.json ${r.id} detail differs from host verdict`)
                }
              }
            }
          }
          const goalPath = join(dir, "goal.yaml")
          if (!existsSync(goalPath)) errors.push("archived goal.yaml missing; cannot check outcome evidence")
          else {
            try {
              const contract = parseContract(readFileSync(goalPath, "utf8"), { slug: proof.slug }).contract
              if (!contract) errors.push("archived goal.yaml did not parse")
              else {
                const criteria = new Map<string, any>(
                  [...(contract.criteria ?? []), ...((contract.invariants ?? []) as any[])].map((c: any) => [String(c.id), c]),
                )
                for (const r of Array.isArray(outcome?.results) ? outcome.results : []) {
                  const criterion = criteria.get(String(r?.id))
                  if (!criterion) {
                    errors.push(`outcome.json result ${String(r?.id)} has no criterion in the contract`)
                    continue
                  }
                  const expected = outcomeEvidenceFor(criterion.check)
                  if (!expected) errors.push(`criterion ${String(r.id)} check kind ${String(criterion.check?.kind)} has no goal-outcome evidence mapping`)
                  else if (JSON.stringify(expected) !== JSON.stringify(r?.evidence)) errors.push(`outcome.json ${String(r.id)} evidence does not match the contract check`)
                }
              }
            } catch (error) {
              errors.push(`archived goal.yaml could not be parsed: ${error instanceof Error ? error.message : String(error)}`)
            }
          }
        }
      }
    } else if (existsSync(outcomePath)) {
      errors.push("outcome.json exists for a run that did not complete and pass")
    }
    if (proof.ok) {
      if (blockers.length) errors.push("ok:true proof still has blockers")
      if (proof.cleo?.taskStatus !== "done" || task?.status !== "done") errors.push(`task is not done in proof/task export: ${proof.cleo?.taskStatus}/${task?.status}`)
      if (proof.cleo?.close?.completion?.completed !== true) errors.push("cleo goal close did not record completion")
    } else {
      if (!blockers.length) errors.push("ok:false proof has no named blocker")
      if (closeStage) {
        if (!proof.cleo || typeof proof.cleo !== "object") errors.push("close-stage proof has no cleo record")
        else if (!proof.cleo.close || typeof proof.cleo.close !== "object") errors.push("close-stage proof has no cleo.close attempt record")
        if (proof.cleo?.close?.completion?.completed === true) errors.push("blocked close-stage proof claims close completion")
      }
      if (run.verdict?.passed === true && task?.status === "done") errors.push("blocked proof claims task done")
    }
    // Hook observations: allow-listed env key names only, all values redacted; live checks run at close stage too.
    const obsPath = join(dir, "hook-observations.jsonl")
    if (harness !== "opencode") {
      if (!existsSync(obsPath)) errors.push("hook-observations.jsonl missing")
      else {
        const lines = readFileSync(obsPath, "utf8").split("\n").filter(Boolean)
        const observations: any[] = []
        for (let i = 0; i < lines.length; i++) {
          const parsed = safeJson(lines[i]!)
          if (!parsed.ok) errors.push(`hook observation line ${i + 1} is invalid JSON: ${parsed.error}`)
          else if (!parsed.value || typeof parsed.value !== "object") errors.push(`hook observation line ${i + 1} is not an object`)
          else observations.push(parsed.value)
        }
        if (!observations.length) errors.push("hook observations empty")
        for (const o of observations) {
          const env = o.env && typeof o.env === "object" && !Array.isArray(o.env) ? o.env : {}
          const envKeys = Object.keys(env)
          const vals = Object.values(env)
          if (!envKeys.length) errors.push("hook observation has no allow-listed env keys")
          if (vals.some((v) => v !== REDACTED)) errors.push("hook observation env values are not all redacted")
          const declared = Array.isArray(o.envKeys) ? o.envKeys : []
          for (const key of [...envKeys, ...declared.map(String)]) {
            if (!ALLOWED_ENV_KEYS.has(key)) errors.push(`hook observation exposes env key outside allowlist: ${key}`)
          }
          if (JSON.stringify([...declared].map(String).sort()) !== JSON.stringify([...envKeys].sort())) errors.push("hook observation envKeys does not match env keys")
          if (!Number.isInteger(o.envKeyCount) || o.envKeyCount < envKeys.length) errors.push("hook observation envKeyCount is missing or smaller than allow-listed keys")
          if (!Array.isArray(o.stdinKeys) || !o.stdinKeys.length) errors.push("hook observation has no stdin keys")
        }
        const provider = harness === "agy" ? "antigravity" : harness === "claude" ? "claude-code" : harness
        if (!observations.every((o) => o.provider === provider)) errors.push(`hook observation provider mismatch (expected ${provider})`)
        if (completeStage && harness === "agy") {
          if (observations.length < 2) errors.push("AGY needs two live hook invocations (one per turn)")
          if (!observations.some((o) => o.decision === "continue")) errors.push("AGY hook never emitted a real live continue decision")
          if (!observations.every((o) => o.hookCwd === ".agents")) errors.push("AGY hook cwd was not .agents")
          if (!observations.every((o) => (o.envKeys ?? []).includes("ANTIGRAVITY_CONVERSATION_ID"))) errors.push("AGY hook env did not carry ANTIGRAVITY_CONVERSATION_ID")
        }
        if (completeStage && (harness === "claude" || harness === "codex")) {
          if (observations.length < 2) errors.push(`${harness} needs two live hook invocations`)
          if (!observations.some((o) => o.decision === "block")) errors.push(`${harness} hook never emitted the native continuation block`)
        }
      }
    } else if ((completeStage || proof.ok) && (run.harness?.name !== "opencode" || proof.recordedHarness?.name !== "opencode")) {
      errors.push("OpenCode run did not record harness opencode")
    }
    if (completeStage || proof.ok) {
      const expected = harness === "agy" ? "antigravity" : harness
      if (run.harness?.name !== expected) errors.push(`run harness is ${JSON.stringify(run.harness)}; expected ${expected}`)
    }
  } catch (error) {
    errors.push(`check-proof crashed on malformed artifact: ${error instanceof Error ? error.message : String(error)}`)
  }
  return errors
}

const args = process.argv.slice(2)
const files = args.length ? args.map((a) => resolve(a)) : readdirSync(join(REPO, "docs", "proofs")).filter((f) => f.endsWith(".json")).sort().map((f) => join(REPO, "docs", "proofs", f))
let failed = 0
let red = 0
for (const file of files) {
  const proofRead = readJson(file)
  const proof = proofRead.ok ? proofRead.value : null
  const label = proof?.harness ?? file
  const errors = proofRead.ok ? checkProof(file) : [`proof JSON is invalid: ${proofRead.error}`]
  if (errors.length) {
    failed++
    console.log(`FAIL ${label}: ${errors.join("; ")}`)
  } else if (!proof.ok) {
    red++
    console.log(`BLOCKED ${proof.harness}: ${proof.blockers.map((b: any) => `${b.stage}/${b.code}${b.blockedBy ? ` (${b.blockedBy})` : ""}`).join(", ")} — store/hashes/bundle/ledger sequence/outcome+observations verified`)
  } else {
    console.log(`PASS ${proof.harness}: store/hashes/bundle/ledger sequence/outcome+observations verified; close completed the task; hooks valid`)
  }
}
console.log(`${files.length} proof(s): ${files.length - failed - red} pass, ${red} blocked, ${failed} fail`)
if (failed || red) process.exitCode = 1
