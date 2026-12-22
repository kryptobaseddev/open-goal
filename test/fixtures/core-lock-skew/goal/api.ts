// T276: a goal/v1 seam like a future @cleocode/core whose lock algorithm
// differs from the bundled copy's; parse and render are the bundled ones.
import { createHash } from "node:crypto"
import { formatIssues, type ParseOptions, parseContract } from "../../../../src/contract/parse"
import { renderSystemBlock } from "../../../../src/contract/render"

export const GOAL_API_VERSION = 1
const lockOf = (text: string) => createHash("sha256").update(`lock/v2\n${text}`).digest("hex")
export const contract = {
  parseContract: (text: string, options?: ParseOptions) => ({ ...parseContract(text, options), lock: lockOf(text) }),
  lockOf,
  formatIssues,
  renderSystemBlock,
}
