import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { initialRun, modelCan, ownerCan, setStatus } from "../../src/engine/state"

// T193 (cleocode T14712): a flagged goal waits for the owner's review, but the
// worker can still record progress notes; nothing else is unlocked.
const contract = parseContract(readFileSync(join(import.meta.dir, "..", "fixtures", "valid.goal.yaml"), "utf8")).contract!

describe("needs_review keeps progress recording (T193)", () => {
  test("progress is allowed while needs_review; claim, block, flag, wait and amend stay refused", () => {
    const s = initialRun(contract, { sessionID: "ses", runId: "r1", lock: "x".repeat(64) })
    setStatus(s, "needs_review", "C1 flagged contradictory")
    expect(modelCan(s, "progress")).toBeUndefined()
    for (const action of ["claim", "block", "flag", "wait", "amend"] as const) expect(modelCan(s, action)).toMatch(/owner must resume/)
  })

  test("other stopped states still refuse progress", () => {
    for (const status of ["paused", "blocked", "budget_limited"] as const) {
      const s = initialRun(contract, { sessionID: "ses", runId: "r1", lock: "x".repeat(64) })
      setStatus(s, status)
      expect(modelCan(s, "progress")).toMatch(/owner must resume/)
    }
  })

  test("bless follows the rebase guard: refused while verifying or terminal", () => {
    const s = initialRun(contract, { sessionID: "ses", runId: "r1", lock: "x".repeat(64) })
    setStatus(s, "needs_review")
    expect(ownerCan(s, "bless")).toBeUndefined()
    setStatus(s, "verifying")
    expect(ownerCan(s, "bless")).toMatch(/verifying/)
    setStatus(s, "complete")
    expect(ownerCan(s, "bless")).toMatch(/complete/)
  })
})
