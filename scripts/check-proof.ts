// Re-checks every committed proof under docs/proofs/*.json:
// - store archive exists, every file matches its sha256/bytes and SHA256SUMS, and no unlisted file is present;
// - ledger sequence: start, then at least two ticks/turns, >=2 claims, >=2 verify-starts, complete;
// - for ok:true, the task export is done and cleo goal close completed the task;
// - hook observations carry redacted env values and, for AGY, two live invocations with a real `continue` decision.
// Exits 1 if any proof is invalid or still red (ok:false, e.g. blocked by T401/T15833).
import { createHash } from "node:crypto"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join, resolve } from "node:path"

const REPO = resolve(join(import.meta.dir, ".."))
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex")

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

const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"))

const checkProof = (path: string): string[] => {
  const errors: string[] = []
  const proof = readJson(path)
  const harness = String(proof.harness ?? "?")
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
  // Work artifacts and their hashes.
  for (const [key, file] of [["proofSha256", "proof.txt"], ["secondSha256", "second.txt"], ["outcomeSha256", "outcome.json"]] as const) {
    const expected = proof.artifacts?.[key]
    if (expected) {
      const p = join(dir, file)
      if (!existsSync(p)) errors.push(`work artifact missing from store: ${file}`)
      else if (sha256(readFileSync(p)) !== expected) errors.push(`work artifact hash mismatch: ${file}`)
    }
  }
  // Ledger sequence.
  const ledgerPath = join(dir, "ledger.jsonl")
  const runPath = join(dir, "run.json")
  const taskPath = join(dir, "cleo-task.json")
  if (!existsSync(ledgerPath) || !existsSync(runPath) || !existsSync(taskPath)) {
    errors.push("store missing ledger.jsonl, run.json or cleo-task.json")
    return errors
  }
  const events = readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
  const run = readJson(runPath)
  const taskExport = readJson(taskPath)
  if (proof.runId && run.runId !== proof.runId) errors.push(`runId mismatch: proof ${proof.runId} vs run ${run.runId}`)
  const start = events.find((e) => e.type === "start")
  if (!start) errors.push("ledger has no start")
  else if (start.runId !== run.runId) errors.push("ledger start runId differs from run.json")
  const progressTurns = events.filter((e) => e.type === "turn" || e.type === "admit").length
  const claims = events.filter((e) => e.type === "claim").length
  const verifyStarts = events.filter((e) => e.type === "verify-start").length
  const completes = events.filter((e) => e.type === "complete").length
  const task = taskExport?.data?.task
  if (proof.ok) {
    if (proof.blockers.length) errors.push("ok:true proof still has blockers")
    if (progressTurns < 2) errors.push(`expected at least two ticks/turns in ledger, found ${progressTurns}`)
    if (claims < 2) errors.push(`expected at least two claims (one per turn), found ${claims}`)
    if (verifyStarts < 2) errors.push(`expected at least two verify-start events, found ${verifyStarts}`)
    if (completes < 1) errors.push("ledger has no complete")
    if (events.some((e) => e.type === "continuation-unsupported")) errors.push("ok:true proof has continuation-unsupported in ledger")
    if (run.status !== "complete" || run.verdict?.passed !== true) errors.push(`run.json is not complete/passed: ${run.status} ${JSON.stringify(run.verdict)}`)
    if (proof.cleo?.taskStatus !== "done" || task?.status !== "done") errors.push(`task is not done in proof/task export: ${proof.cleo?.taskStatus}/${task?.status}`)
    if (proof.cleo?.close?.completion?.completed !== true) errors.push("cleo goal close did not record completion")
  } else {
    if (!proof.blockers.length) errors.push("ok:false proof has no named blocker")
    if (run.verdict?.passed === true) {
      if (task?.status === "done") errors.push("blocked proof claims task done")
    }
  }
  // Hook observations.
  const obsPath = join(dir, "hook-observations.jsonl")
  if (harness !== "opencode") {
    if (!existsSync(obsPath)) errors.push("hook-observations.jsonl missing")
    else {
      const observations = readFileSync(obsPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
      if (!observations.length) errors.push("hook observations empty")
      for (const o of observations) {
        const vals = Object.values(o.env ?? {})
        if (!vals.length || vals.some((v) => v !== "<redacted>")) errors.push("hook observation env values are not all redacted")
        if (!Array.isArray(o.stdinKeys) || !o.stdinKeys.length) errors.push("hook observation has no stdin keys")
      }
      const provider = harness === "agy" ? "antigravity" : harness === "claude" ? "claude-code" : harness
      if (!observations.every((o) => o.provider === provider)) errors.push(`hook observation provider mismatch (expected ${provider})`)
      if (proof.ok && harness === "agy") {
        if (observations.length < 2) errors.push("AGY needs two live hook invocations (one per turn)")
        if (!observations.some((o) => o.decision === "continue")) errors.push("AGY hook never emitted a real live continue decision")
        if (!observations.every((o) => o.hookCwd === ".agents")) errors.push("AGY hook cwd was not .agents")
        if (!observations.every((o) => (o.envKeys ?? []).includes("ANTIGRAVITY_CONVERSATION_ID"))) errors.push("AGY hook env did not carry ANTIGRAVITY_CONVERSATION_ID")
      }
      if (proof.ok && (harness === "claude" || harness === "codex")) {
        if (observations.length < 2) errors.push(`${harness} needs two live hook invocations`)
        if (!observations.some((o) => o.decision === "block")) errors.push(`${harness} hook never emitted the native continuation block`)
      }
    }
  } else if (proof.ok && (run.harness?.name !== "opencode" || proof.recordedHarness?.name !== "opencode")) {
    errors.push("OpenCode run did not record harness opencode")
  }
  if (proof.ok) {
    const expected = harness === "agy" ? "antigravity" : harness
    if (run.harness?.name !== expected) errors.push(`run harness is ${JSON.stringify(run.harness)}; expected ${expected}`)
  }
  return errors
}

const args = process.argv.slice(2)
const files = args.length ? args.map((a) => resolve(a)) : readdirSync(join(REPO, "docs", "proofs")).filter((f) => f.endsWith(".json")).sort().map((f) => join(REPO, "docs", "proofs", f))
let failed = 0
let red = 0
for (const file of files) {
  const proof = readJson(file)
  const errors = checkProof(file)
  if (errors.length) {
    failed++
    console.log(`FAIL ${proof.harness}: ${errors.join("; ")}`)
  } else if (!proof.ok) {
    red++
    console.log(`BLOCKED ${proof.harness}: ${proof.blockers.map((b: any) => `${b.stage}/${b.code}${b.blockedBy ? ` (${b.blockedBy})` : ""}`).join(", ")} — store/hashes/ledger verified`)
  } else {
    console.log(`PASS ${proof.harness}: store/hashes verified, ledger start -> ${proof.ledger?.filter((e: any) => e.type === "turn" || e.type === "admit").length} ticks/turns -> claims -> verify -> complete -> close; hook observations valid`)
  }
}
console.log(`${files.length} proof(s): ${files.length - failed - red} pass, ${red} blocked, ${failed} fail`)
if (failed || red) process.exitCode = 1
