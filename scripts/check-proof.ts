// Re-checks every committed proof under docs/proofs/*.json:
// - store archive exists, every file matches its sha256/bytes and SHA256SUMS, and no unlisted file is present;
// - the scratch git repository bundle is archived, hashed and listed, its refs are readable, and every object in
//   its history is scanned for owner home paths, per-user temp paths and sensitive env key names;
// - the compressed CLEO database is integrity-valid, has no commits-table rows and leaks no owner identity/email/path;
// - every committed text artifact carries no home/temp path or sensitive env key name;
// - proof JSON inline copies match the archived files (ledger.jsonl, run.json, cleo-task.json, hook observations,
//   proof-facts.json), so flipping a top-level field is detected;
// - the ledger sequence matches the run's supported blocker stage (complete/close or continuation), and a blocker at
//   any other stage is FAIL because it has no sequence rules;
// - outcome.json (for a complete run) is built from the archived host verification evidence after the host
//   verified, matches that verdict and the contract checks, and is absent for unfinished runs;
// - hook observations carry only allow-listed env key names with redacted values, and AGY/Claude/Codex live
//   hook checks run for every proof at the close stage, not only ok:true;
// - disclosures record the close environment and Kimi's stdout-discarding hook wrapper;
// - for ok:true, the task export is done and cleo goal close completed the task.
// Exits 1 if any proof is invalid or still red (ok:false, e.g. blocked by T401/T15833).
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir, userInfo } from "node:os"
import { basename, join, resolve } from "node:path"
import { gunzipSync } from "node:zlib"
import { parseContract } from "../src/contract/parse"
import { PROOF_ENV_ALLOWLIST, REDACTED, privacyLeaks } from "./proof-privacy"

const REPO = resolve(join(import.meta.dir, ".."))
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex")
const ALLOWED_ENV_KEYS = new Set<string>(PROOF_ENV_ALLOWLIST)
const BINARY_ARCHIVE = /\.(?:gz|bundle|db|db-wal|db-shm|sqlite)$/
const outText = (value: unknown) => (Buffer.isBuffer(value) || value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : String(value ?? ""))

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

const ownerIdentityTokens = (): string[] => {
  const tokens = new Set<string>()
  try {
    const home = homedir()
    if (home) tokens.add(basename(home))
  } catch {}
  try {
    const user = userInfo().username
    if (user) tokens.add(user)
  } catch {}
  for (const key of ["user.name", "user.email"]) {
    const r = Bun.spawnSync(["git", "config", key], { cwd: REPO, stdout: "pipe", stderr: "pipe" })
    const v = outText(r.stdout).trim()
    if (v) tokens.add(v)
  }
  return [...tokens].filter((t) => t.length >= 3)
}

/** Unpack a proof-repo.bundle into a temp clone and scan every object in its history for private data. */
const scanBundle = (bundlePath: string, bundleName: string): string[] => {
  const errors: string[] = []
  const temp = mkdtempSync(join(tmpdir(), "ocg-bundle-check-"))
  try {
    const clone = Bun.spawnSync(["git", "clone", "--quiet", bundlePath, temp], { cwd: REPO, stdout: "pipe", stderr: "pipe" })
    if (clone.exitCode !== 0) return [`git clone of archived bundle ${bundleName} failed: ${outText(clone.stderr).trim().slice(0, 300)}`]
    const listed = Bun.spawnSync(["git", "-C", temp, "cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype)"], { stdout: "pipe", stderr: "pipe" })
    if (listed.exitCode !== 0) return [`git cat-file --batch-all-objects failed for ${bundleName}: ${outText(listed.stderr).trim().slice(0, 300)}`]
    const seen = new Set<string>()
    for (const line of outText(listed.stdout).split("\n")) {
      const [sha, type] = line.trim().split(/\s+/)
      if (!sha || !type) continue
      const cat = Bun.spawnSync(["git", "-C", temp, "cat-file", type, sha], { stdout: "pipe", stderr: "pipe" })
      if (cat.exitCode !== 0) {
        errors.push(`bundle ${bundleName} object ${sha.slice(0, 12)} (${type}) could not be read`)
        continue
      }
      const text = outText(cat.stdout)
      for (const leak of privacyLeaks(text)) {
        const message = `bundle ${bundleName} ${type} ${sha.slice(0, 12)} ${leak}`
        if (!seen.has(message)) {
          seen.add(message)
          errors.push(message)
        }
      }
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
  return errors
}

/** Inspect the archived CLEO SQLite snapshot for commits-table rows, owner identity/email and path/env leaks. */
const scanDatabase = (filePath: string, compressed: boolean): string[] => {
  const errors: string[] = []
  const label = basename(filePath)
  let bytes: Buffer
  try {
    const raw = readFileSync(filePath)
    bytes = compressed ? gunzipSync(raw) : raw
  } catch (error) {
    return [`${label} cannot be decompressed: ${error instanceof Error ? error.message : String(error)}`]
  }
  const text = bytes.toString("utf8")
  for (const leak of privacyLeaks(text)) errors.push(`${label} ${leak}`)
  for (const token of ownerIdentityTokens()) {
    if (text.includes(token)) errors.push(`${label} contains owner identity (${token.slice(0, 40)})`)
  }
  const email = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(text)
  if (email) errors.push(`${label} contains an email address (${email[0]})`)
  const temp = mkdtempSync(join(tmpdir(), "ocg-db-check-"))
  try {
    const dbPath = join(temp, "cleo.db")
    writeFileSync(dbPath, bytes)
    const integrity = Bun.spawnSync(["sqlite3", dbPath, "PRAGMA integrity_check;"], { stdout: "pipe", stderr: "pipe" })
    if (integrity.exitCode !== 0 || outText(integrity.stdout).trim() !== "ok") errors.push(`${label} failed sqlite PRAGMA integrity_check`)
    const hasTable = Bun.spawnSync(["sqlite3", dbPath, "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='commits';"], { stdout: "pipe", stderr: "pipe" })
    if (hasTable.exitCode === 0 && outText(hasTable.stdout).trim() !== "0") {
      const rows = Bun.spawnSync(["sqlite3", dbPath, "SELECT count(*) FROM commits;"], { stdout: "pipe", stderr: "pipe" })
      if (rows.exitCode !== 0 || outText(rows.stdout).trim() !== "0") errors.push(`${label} commits table has ${outText(rows.stdout).trim() || "unknown"} row(s)`)
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
  return errors
}

export const checkProof = (path: string, repoRoot: string = REPO): string[] => {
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
    if (proof?.schemaVersion !== 1) errors.push("proof schemaVersion is not 1")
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
    const dir = join(repoRoot, proof.store.dir)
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
    // Scratch git repository bundle: presence/hash/refs plus history/tree content scans.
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
          if (heads.exitCode !== 0) errors.push(`git bundle list-heads failed for ${bundleName}: ${outText(heads.stderr).trim().slice(0, 300)}`)
          else {
            bundleHeads = outText(heads.stdout).trim()
            if (!bundleHeads) errors.push(`archived git bundle ${bundleName} contains no refs`)
          }
          for (const error of scanBundle(bundlePath, bundleName)) errors.push(error)
        }
      }
    }
    // Archived CLEO DB snapshot: commits-table rows and owner identity/email/path/env leaks.
    const dbGz = join(dir, "cleo.db.gz")
    const dbRaw = join(dir, "cleo.db")
    if (existsSync(dbGz)) for (const error of scanDatabase(dbGz, true)) errors.push(error)
    else if (existsSync(dbRaw)) for (const error of scanDatabase(dbRaw, false)) errors.push(error)
    else errors.push("archived cleo database snapshot (cleo.db.gz) missing")

    // Work artifacts and their hashes (declared fields must match what is actually archived).
    if (!proof.artifacts || typeof proof.artifacts !== "object") errors.push("proof.artifacts missing")
    else {
      for (const [declaredKey, hashKey, file] of [
        ["proof", "proofSha256", "proof.txt"],
        ["second", "secondSha256", "second.txt"],
        ["outcome", "outcomeSha256", "outcome.json"],
      ] as const) {
        const declared = proof.artifacts[declaredKey]
        const expected = proof.artifacts[hashKey]
        const p = join(dir, file)
        if (declared !== null && declared !== file) errors.push(`proof.artifacts.${declaredKey} is not ${file}`)
        if (declared !== null && !expected) errors.push(`proof.artifacts.${hashKey} missing for ${file}`)
        if (expected) {
          if (!existsSync(p)) errors.push(`work artifact missing from store: ${file}`)
          else {
            if (declared === null) errors.push(`work artifact ${file} present but proof.artifacts.${declaredKey} is null`)
            if (sha256(readFileSync(p)) !== expected) errors.push(`work artifact hash mismatch: ${file}`)
          }
        } else if (existsSync(p)) errors.push(`work artifact ${file} exists but proof.artifacts.${declaredKey} is null`)
      }
    }
    // Ledger sequence, run and task export.
    const ledgerPath = join(dir, "ledger.jsonl")
    const runPath = join(dir, "run.json")
    const taskPath = join(dir, "cleo-task.json")
    const factsPath = join(dir, "proof-facts.json")
    if (!existsSync(ledgerPath) || !existsSync(runPath) || !existsSync(taskPath)) {
      errors.push("store missing ledger.jsonl, run.json or cleo-task.json")
      return errors
    }
    if (!existsSync(factsPath)) errors.push("store missing proof-facts.json")
    else {
      const factsRead = readJson(factsPath)
      if (!factsRead.ok) errors.push(`proof-facts.json is invalid JSON: ${factsRead.error}`)
      else {
        const facts = factsRead.value
        const keys = [
          "schemaVersion",
          "generatedAt",
          "ok",
          "openGoal",
          "harness",
          "harnessVersion",
          "slug",
          "runId",
          "lock",
          "sessionID",
          "recordedHarness",
          "goal",
          "ledger",
          "cleo",
          "hookObservations",
          "harnessRun",
          "blockers",
          "disclosures",
        ]
        for (const key of keys) {
          const inProof = proof[key] === undefined ? null : proof[key]
          const inFacts = facts?.[key] === undefined ? null : facts?.[key]
          if (JSON.stringify(inProof) !== JSON.stringify(inFacts)) errors.push(`proof JSON ${key} differs from archived proof-facts.json`)
        }
      }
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
    const task = taskExport?.data?.task
    // Cross-check top-level inline copies directly against archived store sources too.
    if (JSON.stringify(proof.ledger ?? null) !== JSON.stringify(events)) errors.push("proof JSON ledger differs from archived ledger.jsonl")
    // Ledger timestamps must only increase (a swapped or moved timestamp is a forgery).
    let prevT = -Infinity
    for (let i = 0; i < events.length; i++) {
      const t = events[i]?.t
      if (typeof t !== "number" || !Number.isFinite(t)) continue
      if (t < prevT) {
        errors.push(`ledger timestamps do not increase at event ${i}`)
        break
      }
      prevT = t
    }
    if ((proof.runId ?? null) !== (run.runId ?? null)) errors.push(`runId mismatch: proof ${proof.runId} vs run ${run.runId}`)
    if ((proof.lock ?? null) !== (run.lock ?? null)) errors.push("proof JSON lock differs from run.json lock")
    if ((proof.sessionID ?? null) !== (run.sessionID ?? null)) errors.push("proof JSON sessionID differs from run.json sessionID")
    if ((proof.goal?.status ?? null) !== (run.status ?? null)) errors.push("proof JSON goal.status differs from run.json status")
    if (JSON.stringify(proof.goal?.verdict ?? null) !== JSON.stringify(run.verdict ?? null)) errors.push("proof JSON goal.verdict differs from run.json verdict")
    if (JSON.stringify(proof.goal?.criteria ?? null) !== JSON.stringify(run.criteria ?? null)) errors.push("proof JSON goal.criteria differs from run.json criteria")
    if (JSON.stringify(proof.recordedHarness ?? null) !== JSON.stringify(run.harness ?? null)) errors.push("proof JSON recordedHarness differs from run.json harness")
    if (task) {
      if ((proof.cleo?.taskStatus ?? null) !== (task.status ?? null)) errors.push("proof JSON cleo.taskStatus differs from archived cleo-task.json")
      if (JSON.stringify(proof.cleo?.verification ?? null) !== JSON.stringify(task.verification ?? null)) errors.push("proof JSON cleo.verification differs from archived cleo-task.json")
    }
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
    const blockers: any[] = Array.isArray(proof.blockers) ? proof.blockers : []
    if (proof.ok !== (blockers.length === 0)) errors.push("proof.ok does not match whether blockers is empty")
    const closeStage = blockers.some((b) => b?.stage === "close")
    const continuationStage = blockers.some((b) => b?.stage === "continuation")
    const blockerStages = [...new Set(blockers.map((b) => String(b?.stage)))]
    for (const stage of blockerStages) {
      if (!["close", "continuation"].includes(stage)) errors.push(`blocker stage ${stage} has no sequence rules; refusing to mark verified`)
    }
    if (closeStage && continuationStage) errors.push("proof has both close and continuation blockers")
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
      // T401 AC2: a driven Kimi proof is the external-driver sequence:
      // turn 1 -> verify-start 1 -> driving -> drive-result (ok, exit 0, accepted) -> claim 2 -> verify-start 2 -> complete.
      if (harness === "kimi") {
        const hr: any = proof.harnessRun
        const delivery = hr && typeof hr === "object" ? hr.delivery : null
        const evidence = delivery && typeof delivery.evidence === "object" ? delivery.evidence : null
        if (!delivery || typeof delivery.textDelivered !== "string" || !delivery.textDelivered.trim()) errors.push("driven Kimi proof has no harnessRun.delivery.textDelivered")
        if (!delivery || !["raw-or-rendered", "bracketed-pasted"].includes(String(delivery.sawRawOrBracketed))) errors.push("driven Kimi proof does not record whether Kimi saw the text raw or bracketed-pasted")
        // T413: exactly one driving and one drive-result line; a duplicate or a second driving line for another turn is a forgery.
        const allDriving = events.filter((e) => e?.type === "driving")
        const allDriveResults = events.filter((e) => e?.type === "drive-result")
        if (allDriving.length !== 1) errors.push(`driven Kimi proof expected exactly one driving event, found ${allDriving.length}`)
        if (allDriveResults.length !== 1) errors.push(`driven Kimi proof expected exactly one drive-result event, found ${allDriveResults.length}`)
        const drivingIdx = events.findIndex((e) => e?.type === "driving")
        if (drivingIdx === -1) errors.push("driven Kimi proof has no driving event")
        const driveResultIdx = drivingIdx === -1 ? -1 : events.findIndex((e, i) => i > drivingIdx && e?.type === "drive-result" && e?.ok === true)
        if (driveResultIdx === -1) errors.push("driven Kimi proof has no successful drive-result after driving")
        else {
          const result = events[driveResultIdx] as any
          const driving = events[drivingIdx] as any
          const stages: string[] = Array.isArray(result?.stages) ? result.stages.map(String) : []
          if (!stages.includes("input_accepted") && !stages.includes("turn_started")) errors.push("driven Kimi drive-result stages do not show input_accepted or turn_started")
          const turn2Idx = events.findIndex((e, i) => i > driveResultIdx && e?.type === "turn" && Number(e?.turn) >= 2)
          if (turn2Idx === -1) errors.push("driven Kimi proof has no turn 2 after its successful drive-result")
          if (completeIdx !== -1 && !(driveResultIdx < completeIdx)) errors.push("complete does not follow the successful drive-result")
          // Strict order: verify-start 1 < driving < drive-result < claim 2 < verify-start 2.
          const turnOneIdx = events.findIndex((e) => e?.type === "turn" && Number(e?.turn) === 1)
          const verify1 = verifyIdx[0] ?? -1
          const verify2 = verifyIdx[1] ?? -1
          const claim2 = claimIdx[1] ?? -1
          if (turnOneIdx === -1) errors.push("driven Kimi proof has no turn 1 event")
          if (!(turnOneIdx !== -1 && turnOneIdx < verify1 && verify1 < drivingIdx && drivingIdx < driveResultIdx && driveResultIdx < claim2 && claim2 < verify2))
            errors.push("driven Kimi proof ledger order is not verify-start 1 < driving < drive-result < claim 2 < verify-start 2")
          // Result and drive line fields.
          if (result.exit !== 0) errors.push("driven Kimi drive-result exit is not 0")
          if (result.accepted !== true) errors.push("driven Kimi drive-result accepted is not true")
          const terminal = typeof hr?.terminal === "string" ? hr.terminal : ""
          if (!terminal || driving?.terminal !== terminal || result?.terminal !== terminal) errors.push("driven Kimi drive terminal does not match harnessRun.terminal")
          const runTerminal = typeof run?.driver?.terminal === "string" ? run.driver.terminal : ""
          if (!runTerminal || runTerminal !== terminal) errors.push("driven Kimi drive terminal does not match run.json driver.terminal")
          const driveTurn = Number(driving?.turn)
          if (!Number.isInteger(driveTurn) || driveTurn < 1) errors.push("driven Kimi driving turn is not a positive integer")
          if (Number(result?.turn) !== driveTurn) errors.push("driven Kimi drive-result turn differs from the driving turn")
          const verify1Turn = verify1 >= 0 ? Number((events[verify1] as any)?.turn) : NaN
          if (Number.isInteger(driveTurn) && verify1Turn !== driveTurn) errors.push("driven Kimi drive turn differs from verify-start 1 turn")
          const verdictTurn = Number(proof.goal?.verdict?.turn)
          if (Number.isInteger(driveTurn) && !(Number.isInteger(verdictTurn) && verdictTurn === driveTurn + 1)) errors.push("driven Kimi drive turn does not match the verdict turn (final verdict follows the driven turn)")
          // Harness driver copy matches the ledger events and keeps increasing timestamps.
          const driverEvents = Array.isArray(hr?.driver) ? hr.driver : null
          if (!driverEvents || !driverEvents.length) errors.push("driven Kimi proof has no harnessRun.driver events")
          else {
            // T413: the driver copy must hold exactly one driving and one drive-result (no duplicate event).
            const driverDriving = driverEvents.filter((d: any) => d?.type === "driving").length
            const driverResults = driverEvents.filter((d: any) => d?.type === "drive-result").length
            if (driverEvents.length !== 2 || driverDriving !== 1 || driverResults !== 1) errors.push("harnessRun.driver must contain exactly one driving and one drive-result event")
            let prevDriverT = -Infinity
            for (const d of driverEvents) {
              const t = Number(d?.t)
              if (!Number.isFinite(t) || t < prevDriverT) { errors.push("driven Kimi driver event timestamps do not increase"); break }
              prevDriverT = t
            }
            const ledgerDrive = events.filter((e) => e?.type === "driving" || e?.type === "drive-result")
            if (driverEvents.length !== ledgerDrive.length) errors.push("harnessRun.driver event count differs from ledger drive events")
            for (const d of driverEvents) {
              const match = ledgerDrive.find((e) => e?.type === d?.type && Number(e?.t) === Number(d?.t) && e?.turn === d?.turn && e?.terminal === d?.terminal)
              if (!match) { errors.push(`harnessRun.driver ${String(d?.type)} event does not match its ledger event`); break }
            }
          }
          // Continuation text: archived drive prompt and saved screen must equal it.
          const cont = delivery?.driverContinuation
          const contText: string = typeof cont?.textDelivered === "string" ? cont.textDelivered : ""
          if (!contText.trim()) errors.push("driven Kimi proof has no harnessRun.delivery.driverContinuation.textDelivered")
          else {
            if (Number(cont?.turn) !== driveTurn) errors.push("driven Kimi driver continuation turn differs from the drive turn")
            const promptPath = join(dir, "evidence", String(run.runId), `drive-turn-${driveTurn}.json`)
            if (!existsSync(promptPath)) errors.push("driven Kimi proof has no archived drive-turn prompt")
            else {
              const pr = readJson(promptPath)
              if (!pr.ok) errors.push(`archived drive-turn prompt is invalid JSON: ${pr.error}`)
              else {
                if (String(pr.value?.prompt ?? "") !== contText) errors.push("driven Kimi continuation text differs from the archived drive prompt")
                if (Number(pr.value?.turn) !== driveTurn) errors.push("archived drive prompt turn differs from the drive turn")
              }
            }
            const compact = (s: string) => s.replace(/\s+/g, "")
            const screenLines: string[] = Array.isArray(evidence?.screenLines) ? evidence.screenLines.map(String) : []
            const tailLines: string[] = Array.isArray(evidence?.tailLines) ? evidence.tailLines.map(String) : []
            // T413 review: pin the whole saved screen by hash (generated by prove-harness) and to the archived tail's
            // exact suffix; no appended screen text can pass.
            const screenSha = sha256(screenLines.join("\n"))
            if (typeof evidence?.screenSha256 !== "string" || !/^[0-9a-f]{64}$/.test(evidence.screenSha256) || evidence.screenSha256 !== screenSha) {
              errors.push("driven Kimi saved screenLines hash does not match evidence.screenSha256")
            }
            if (screenLines.length > tailLines.length || screenLines.some((line, i) => line !== tailLines[tailLines.length - screenLines.length + i])) {
              errors.push("driven Kimi screenLines is not the exact saved tailLines suffix")
            }
            const screenNorm: string[] = screenLines.map((line: string, i: number) => (i === 0 ? line.replace(/^\s*❯\s?/, "") : line.replace(/^ {3}/, "")))
            const contLines = contText.split("\n")
            // T413: exact/anchored match: the saved screen starts with the continuation block line-for-line, and any
            // trailing terminal chrome must be one of the exact archived forms (not arbitrary text after a marker).
            if (screenNorm.length < contLines.length || contLines.some((line, i) => screenNorm[i] !== line)) {
              errors.push("driven Kimi continuation text does not exactly match the saved screen lines at the top")
            } else {
              // T413 review: no free-text patterns remain. Assistant lines match only the exact archived strings;
              // the Never Ask status line matches its exact fixed fields around a run path token.
              const exactLines = new Set([
                " ● DONE",
                " ● The host passed C1/C2 and failed C3/C4 because second.txt is missing. I’ll add and commit it, then submit the turn 2 claim.",
              ])
              const chrome = /^(?:Thought for \d+s|Thought for \d+s, ran \d+ commands?, edited \d+ files?(?: \+\d+)?|  Worked for \d+(?:s|m \d+s) · done \d{1,2}:\d{2} (?:AM|PM)| ╭─+╮| │ > *│| ╰─+╯| Never Ask {2}K3\.1 Pro thinking: high {2}…\/\S+ {2}main \[±\] +click a group summary to reveal every tool call| {2,}context: \d+% \(\d+(?:\.\d+)?k\/\d+M\)|)$/s
              const extraLines = screenNorm.slice(contLines.length).filter((line) => !exactLines.has(line) && !chrome.test(line))
              if (extraLines.length) errors.push(`driven Kimi saved screen lines have ${extraLines.length} unrecognized line(s) after the continuation block`)
            }
            const tailText = tailLines.map((line: string) => line.replace(/^\s*❯\s?/, "").replace(/^ {3}/, "")).join("\n")
            if (!compact(tailText).includes(compact(delivery.textDelivered))) errors.push("driven Kimi delivery.textDelivered does not appear in the saved tail lines")
            const gsTurn = /<goal_status\s+turn="(\d+)"/.exec(contText)
            if (gsTurn && Number(gsTurn[1]) !== driveTurn) errors.push("continuation goal_status turn differs from the drive turn")
            const verdictTurnMatch = /HOST VERDICT \(turn (\d+)\)/.exec(contText)
            if (verdictTurnMatch && Number(verdictTurnMatch[1]) !== driveTurn) errors.push("continuation host verdict turn differs from the drive turn")
          }
        }
      }
    } else if (continuationStage) {
      if (progressTurns < 1) errors.push(`continuation-blocked proof expected at least one turn/admit, found ${progressTurns}`)
      if (claims < 1) errors.push(`continuation-blocked proof expected at least one claim, found ${claims}`)
      if (verifyStarts < 1) errors.push(`continuation-blocked proof expected at least one verify-start, found ${verifyStarts}`)
      if (completes !== 0) errors.push(`continuation-blocked proof has ${completes} complete event(s)`)
      if (!events.some((e) => e?.type === "continuation-unsupported")) errors.push("continuation-blocked proof has no continuation-unsupported in ledger")
      if (runComplete) errors.push("continuation-blocked run is complete/passed")
      if (claimIdx.length && verifyIdx.length && claimIdx[0]! >= verifyIdx[0]!) errors.push("first claim does not precede first verify-start")
    }
    // Disclosures must be present on every proof.
    if (typeof proof.generatedAt !== "string" || Number.isNaN(Date.parse(proof.generatedAt))) errors.push("proof.generatedAt is missing or not a valid timestamp")
    if (!proof.disclosures || typeof proof.disclosures !== "object") errors.push("proof.disclosures missing")
    else {
      const he = proof.disclosures.hostEnv
      const values = he?.values
      if (
        !he ||
        !values ||
        values.CLEO_AGENT_ROLE !== "orchestrator" ||
        values.CLEO_ASK_ENFORCE !== "off" ||
        values.CLEO_HEAVY_COMMAND_HOOK !== "off" ||
        typeof he.appliedTo?.cleoCli !== "string" ||
        typeof he.appliedTo?.workerRuns !== "string" ||
        !he.appliedTo.workerRuns.includes("CLEO_ASK_ENFORCE=off") ||
        !he.appliedTo.workerRuns.includes("CLEO_HEAVY_COMMAND_HOOK=off")
      ) {
        errors.push("proof.disclosures.hostEnv does not record the proof host/worker environment accurately")
      }
      if (harness === "kimi") {
        const w = proof.disclosures.hookWrapper
        if (!w || typeof w !== "object" || w.command !== "cleo hook stop --provider kimi" || w.detached !== true || w.stdout !== "discarded" || w.stderr !== "discarded") {
          errors.push("Kimi proof.disclosures.hookWrapper does not record the stdout-discarding Python wrapper")
        }
      }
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
        if (JSON.stringify(proof.hookObservations ?? null) !== JSON.stringify(observations)) errors.push("proof JSON hookObservations differ from archived hook-observations.jsonl")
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
    } else if (proof.hookObservations !== undefined) {
      errors.push("OpenCode proof unexpectedly carries hookObservations")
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

// T413 review: --allow-blocked tolerates only the named known external signing blockers (T15833/T15846), never any
// other blocker stage/code/task.
export const isKnownExternalBlocker = (blockers: unknown): boolean => {
  const list = Array.isArray(blockers) ? blockers : []
  const knownTasks = new Set(["T15833", "T15846"])
  const knownCodes = new Set(["E_SIGNING_UNAUTHORIZED", "E_SIGNING_BROKER_REQUIRED"])
  return list.length > 0 && list.every((b: any) => b?.stage === "close" && knownTasks.has(String(b?.blockedBy)) && knownCodes.has(String(b?.code)))
}

if (import.meta.main) {
  // T413: --allow-blocked runs every semantic check (including openGoal.commit) in CI while the known external close
  // blockers stay red; an unrecognized blocker is a failure. Without it, blocked proofs still exit 1.
  const argv = process.argv.slice(2)
  const allowBlocked = argv.includes("--allow-blocked")
  const args = argv.filter((a) => a !== "--allow-blocked")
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
    } else if (!proof.ok && allowBlocked && !isKnownExternalBlocker(proof.blockers)) {
      failed++
      console.log(`FAIL ${label}: blocked by an unknown/non-allow-listed blocker: ${JSON.stringify(proof.blockers)}`)
    } else if (!proof.ok) {
      red++
      console.log(`BLOCKED ${proof.harness}: ${proof.blockers.map((b: any) => `${b.stage}/${b.code}${b.blockedBy ? ` (${b.blockedBy})` : ""}`).join(", ")} — store/hashes/bundle+history/db/ledger sequence/proof-facts/outcome+observations verified`)
    } else {
      console.log(`PASS ${proof.harness}: store/hashes/bundle+history/db/ledger sequence/proof-facts/outcome+observations verified; close completed the task; hooks valid`)
    }
  }
  console.log(`${files.length} proof(s): ${files.length - failed - red} pass, ${red} blocked, ${failed} fail${allowBlocked ? " (--allow-blocked: only T15833/T15846 close blockers tolerated)" : ""}`)
  if (failed || (red && !allowBlocked)) process.exitCode = 1
}
