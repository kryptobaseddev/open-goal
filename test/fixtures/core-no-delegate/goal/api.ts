// T257: a goal/v1 seam like @cleocode/core 2026.12.15 to .17: the API version
// and the four exports match, but autonomy.delegate is dropped on parse and
// never rendered.
import { formatIssues, lockOf, type ParseOptions, parseContract } from "../../../../src/contract/parse"
import { renderSystemBlock } from "../../../../src/contract/render"
import type { Contract } from "../../../../src/contract/types"

export const GOAL_API_VERSION = 1
const strip = (contract: Contract): Contract => {
  const { delegate: _, ...autonomy } = contract.autonomy
  return { ...contract, autonomy }
}
export const contract = {
  parseContract: (text: string, options?: ParseOptions) => {
    const result = parseContract(text, options)
    return result.contract ? { ...result, contract: strip(result.contract) } : result
  },
  lockOf,
  formatIssues,
  renderSystemBlock: (c: Contract, lock: string, goalsRel?: string) => renderSystemBlock(strip(c), lock, goalsRel),
}
