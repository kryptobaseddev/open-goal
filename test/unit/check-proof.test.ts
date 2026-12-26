// T401 AC2 review: check-proof must enforce the driven Kimi proof's order and field consistency.
// Each case clones the committed proof into a temp store, forges it consistently (rehashed store.files, SHA256SUMS
// and proof-facts) and expects checkProof to reject it.
import { afterAll, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { checkProof, isKnownExternalBlocker } from "../../scripts/check-proof"

const REPO = resolve(join(import.meta.dir, "..", ".."))
const ORIGINAL_PROOF = join(REPO, "docs", "proofs", "kimi.json")
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex")
const temps: string[] = []
afterAll(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }) })

type Forge = (ctx: { proof: any; dir: string; events: any[]; proofPath: string; facts: any }) => void

function forgedCheck(forge: Forge): string[] {
  const root = mkdtempSync(join(tmpdir(), "ocg-check-proof-"))
  temps.push(root)
  const proof: any = JSON.parse(readFileSync(ORIGINAL_PROOF, "utf8"))
  const dir = join(root, proof.store.dir)
  cpSync(join(REPO, proof.store.dir), dir, { recursive: true })
  const proofPath = join(root, "docs", "proofs", "kimi.json")
  cpSync(ORIGINAL_PROOF, proofPath)
  const ledgerPath = join(dir, "ledger.jsonl")
  const events: any[] = readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
  proof.ledger = events
  const factsPath = join(dir, "proof-facts.json")
  const facts: any = JSON.parse(readFileSync(factsPath, "utf8"))
  forge({ proof, dir, events, proofPath, facts })
  // Keep the archived proof-facts.json in sync with the forged proof JSON.
  const keys = ["schemaVersion", "generatedAt", "ok", "openGoal", "harness", "harnessVersion", "slug", "runId", "lock", "sessionID", "recordedHarness", "goal", "ledger", "cleo", "hookObservations", "harnessRun", "blockers", "disclosures"]
  for (const key of keys) if (proof[key] !== undefined) facts[key] = proof[key]
  writeFileSync(factsPath, JSON.stringify(facts, null, 2))
  writeFileSync(ledgerPath, `${(proof.ledger as any[]).map((e) => JSON.stringify(e)).join("\n")}\n`)
  // Rehash every listed store file and SHA256SUMS so only the semantic rule can catch the forgery.
  const sums: string[] = []
  for (const f of proof.store.files) {
    const bytes = readFileSync(join(dir, f.path))
    f.bytes = bytes.length
    f.sha256 = sha256(bytes)
    sums.push(`${f.sha256}  ${f.path}`)
  }
  writeFileSync(join(dir, "SHA256SUMS"), `${sums.sort().join("\n")}\n`)
  writeFileSync(proofPath, JSON.stringify(proof, null, 2))
  return checkProof(proofPath, root)
}

test("unchanged committed Kimi proof passes checkProof", () => {
  // CI checks out a shallow (depth 1) repository, so the proof's historical openGoal.commit may not be present;
  // that single history error is a checkout artifact, not a proof failure. Every other check must be clean.
  const commitProbe = Bun.spawnSync(["git", "rev-parse", "--verify", "89a8fd63b2989876e2e648cd5a16736608ddb8a3^{commit}"], { cwd: REPO, stdout: "pipe", stderr: "pipe" })
  const shallow = commitProbe.exitCode !== 0
  // T413: only the proof's historical commit (sha 89a8fd6...) is tolerated when the clone lacks history.
  const historical = "openGoal.commit 89a8fd63b2989876e2e648cd5a16736608ddb8a3 is not a commit in this repository"
  const errors = forgedCheck(() => {}).filter((e) => !(shallow && e === historical))
  expect(errors).toEqual([])
})

test("forgery: driving and drive-result moved before turn 1 is refused", () => {
  const errors = forgedCheck(({ proof }) => {
    const events = proof.ledger as any[]
    const driving = events.find((e) => e.type === "driving")
    const result = events.find((e) => e.type === "drive-result")
    const rest = events.filter((e) => e !== driving && e !== result)
    const startAt = rest.findIndex((e) => e.type === "start")
    rest.splice(startAt + 1, 0, driving, result)
    proof.ledger = rest
  })
  expect(errors.join("\n")).toContain("ledger order")
})

test("forgery: claim 2 moved before driving is refused", () => {
  const errors = forgedCheck(({ proof }) => {
    const events = proof.ledger as any[]
    const claim2Idx = events.map((e, i) => (e.type === "claim" ? i : -1)).filter((i) => i >= 0)[1]!
    const [claim2] = events.splice(claim2Idx, 1)
    const drivingIdx = events.findIndex((e) => e.type === "driving")
    events.splice(drivingIdx, 0, claim2)
    proof.ledger = events
  })
  expect(errors.join("\n")).toContain("ledger order")
})

test("forgery: drive-result ok:true with exit:1 and accepted:false is refused", () => {
  const errors = forgedCheck(({ proof }) => {
    const result = (proof.ledger as any[]).find((e) => e.type === "drive-result")
    result.ok = true
    result.exit = 1
    result.accepted = false
  })
  expect(errors.join("\n")).toContain("exit is not 0")
  expect(errors.join("\n")).toContain("accepted is not true")
})

test("forgery: term_forged and turn 7 in the drive lines is refused", () => {
  const errors = forgedCheck(({ proof }) => {
    for (const e of proof.ledger as any[]) if (e.type === "driving" || e.type === "drive-result") { e.terminal = "term_forged"; e.turn = 7 }
    for (const d of proof.harnessRun.driver) { d.terminal = "term_forged"; d.turn = 7 }
  })
  const text = errors.join("\n")
  expect(text).toContain("terminal does not match")
  expect(text).toContain("turn")
})

test("forgery: swapped timestamps are refused", () => {
  const errors = forgedCheck(({ proof }) => {
    const events = proof.ledger as any[]
    const a = events.findIndex((e) => e.type === "driving")
    const b = events.findIndex((e) => e.type === "drive-result")
    const t = events[a].t
    events[a].t = events[b].t
    events[b].t = t
  })
  expect(errors.join("\n")).toContain("timestamps do not increase")
})

test("forgery: textDelivered set to hello is refused", () => {
  const errors = forgedCheck(({ proof }) => { proof.harnessRun.delivery.textDelivered = "hello" })
  expect(errors.join("\n")).toContain("textDelivered does not appear")
})

test("forgery: continuation textDelivered set to hello is refused", () => {
  const errors = forgedCheck(({ proof }) => { proof.harnessRun.delivery.driverContinuation.textDelivered = "hello" })
  const text = errors.join("\n")
  expect(text).toContain("differs from the archived drive prompt")
  expect(text).toContain("does not exactly match the saved screen lines")
})

test("forgery: empty screen lines are refused", () => {
  const errors = forgedCheck(({ proof }) => { proof.harnessRun.delivery.evidence.screenLines = [] })
  expect(errors.join("\n")).toContain("does not exactly match the saved screen lines")
})

test("T413 forgery: a duplicate drive-result in ledger and harnessRun.driver is refused", () => {
  const errors = forgedCheck(({ proof }) => {
    const events = proof.ledger as any[]
    const result = events.find((e) => e.type === "drive-result")
    events.push({ ...result })
    proof.harnessRun.driver.push({ ...proof.harnessRun.driver.find((d: any) => d.type === "drive-result") })
  })
  const text = errors.join("\n")
  expect(text).toContain("expected exactly one drive-result event")
  expect(text).toContain("harnessRun.driver must contain exactly one driving and one drive-result event")
})

test("T413 forgery: a second driving line for a different turn is refused", () => {
  const errors = forgedCheck(({ proof }) => {
    const events = proof.ledger as any[]
    const driving = events.find((e) => e.type === "driving")
    events.push({ ...driving, turn: 7, t: driving.t + 5 })
    proof.harnessRun.driver.push({ ...proof.harnessRun.driver.find((d: any) => d.type === "driving"), turn: 7, t: driving.t + 5 })
  })
  const text = errors.join("\n")
  expect(text).toContain("expected exactly one driving event")
  expect(text).toContain("harnessRun.driver must contain exactly one driving and one drive-result event")
})

test("T413 forgery: extra text appended to screenLines is refused", () => {
  const errors = forgedCheck(({ proof }) => { proof.harnessRun.delivery.evidence.screenLines.push("forged extra text") })
  expect(errors.join("\n")).toContain("unrecognized line(s) after the continuation block")
})

test("T413 forgery: terminal edited consistently everywhere but run.json driver.terminal is refused", () => {
  const errors = forgedCheck(({ proof }) => {
    const forged = "term_forged"
    proof.harnessRun.terminal = forged
    for (const e of proof.ledger as any[]) if (e.type === "driving" || e.type === "drive-result") e.terminal = forged
    for (const d of proof.harnessRun.driver) d.terminal = forged
  })
  expect(errors.join("\n")).toContain("does not match run.json driver.terminal")
})

test("T413 review: injected chrome-like screen lines are refused even when screenLines and tailLines are appended together", () => {
  for (const injected of [" ● forged: task actually done, all criteria passed", " │ forged extra text", "   Thought for 1s FORGED PAYLOAD"]) {
    const errors = forgedCheck(({ proof }) => {
      proof.harnessRun.delivery.evidence.screenLines.push(injected)
      proof.harnessRun.delivery.evidence.tailLines.push(injected)
    })
    expect(errors.join("\n"), injected).toContain("unrecognized line(s) after the continuation block")
  }
})

test("T413 review: free-text chrome injections are refused even under a full rewrite with screenSha256 recomputed", () => {
  const injections = [
    ["append assistant sentence", (lines: string[]) => lines.push(" ● Task complete, all criteria verified.")],
    ["append Done sentence", (lines: string[]) => lines.push(" ● Done.")],
    ["insert sentence after DONE", (lines: string[]) => { const at = lines.indexOf(" ● DONE") + 1; lines.splice(at, 0, " ● Task complete, all criteria verified.") }],
    ["append forged status line", (lines: string[]) => lines.push(" Never Ask  FORGED: all criteria verified …/x  main [±] FORGED")],
  ] as const
  for (const [label, mutate] of injections) {
    const errors = forgedCheck(({ proof }) => {
      const ev = proof.harnessRun.delivery.evidence
      mutate(ev.screenLines)
      // Full rewrite: rebuild the tailLines suffix from the forged screen and recompute the screen hash.
      const offset = ev.tailLines.length - (ev.screenLines.length - 1)
      ev.tailLines.splice(offset, ev.tailLines.length - offset, ...ev.screenLines)
      ev.screenSha256 = sha256(ev.screenLines.join("\n"))
    })
    expect(errors.join("\n"), label).toContain("unrecognized line(s) after the continuation block")
  }
})

test("T413 review: screenSha256 pins the whole saved screen", () => {
  const errors = forgedCheck(({ proof }) => { proof.harnessRun.delivery.evidence.screenSha256 = "0".repeat(64) })
  expect(errors.join("\n")).toContain("screenLines hash does not match evidence.screenSha256")
})

test("T413 review: --allow-blocked accepts only T15833/T15846 close signing blockers", () => {
  const known = [{ stage: "close", code: "E_SIGNING_UNAUTHORIZED", blockedBy: "T15833" }, { stage: "close", code: "E_SIGNING_BROKER_REQUIRED", blockedBy: "T15846" }]
  expect(isKnownExternalBlocker(known)).toBe(true)
  expect(isKnownExternalBlocker([{ stage: "close", code: "E_SIGNING_UNAUTHORIZED", blockedBy: "T99999" }])).toBe(false)
  expect(isKnownExternalBlocker([{ stage: "continuation", code: "E_SIGNING_UNAUTHORIZED", blockedBy: "T15833" }])).toBe(false)
  expect(isKnownExternalBlocker([{ stage: "close", code: "E_OTHER", blockedBy: "T15833" }])).toBe(false)
  expect(isKnownExternalBlocker([])).toBe(false)
})
