// The independent verifier's prompt, built in one place for both paths (T210): the in-process child session
// (src/server/app.ts runVerifier, where goal_verdict is the agent's one extra tool) and the Stop tick's detached read-only
// run (src/cli/tick-verification.ts, which has no such tool, so there the fenced JSON block is the only answer shape). The
// lines moved here from runVerifier unchanged; with `verdictTool` true, or absent, they are byte for byte what it built.
import type { Contract } from "../contract/types"
import type { RunState } from "../engine/state"

export type VerifierPromptInput = {
  contract: Pick<Contract, "outcome">
  criteria: Contract["criteria"]
  /** The host's own results, trusted; one line each. */
  host: Array<{ id: string; pass: boolean; detail: string }>
  /** The worker's claim (untrusted); absent, its lines are left out. */
  claim: RunState["claim"]
  /** The host-provided git digest: the verifier has no shell. */
  digest: string
  /** Where a quotable copy of the digest sits inside the project, when one was saved. */
  digestRel: string | undefined
  /** Contract-listed extra read-only roots, absolute. */
  readRoots: string[]
  /**
   * Whether the path offers the goal_verdict tool. True (or absent) keeps the instruction to call it, with the fenced block
   * as the fallback; false leaves that instruction out, so the fenced JSON block is the only answer shape (the Stop tick).
   */
  verdictTool?: boolean
}

const FINAL_ANSWER = 'reply with ONLY a fenced json block as your final message: ```json {"verdicts":[{"id":"C1","verdict":"proven","reason":"...","evidence":[{"path":"relative/path","quote":"verbatim line"}]}]} ```'
const CALL_THE_TOOL =
  "Then call goal_verdict exactly once with one entry per criterion above: verdict proven, not_proven or contradicted; a one-line reason; and for proven, evidence items with the file path (relative to the project root) and a verbatim quote of at least one full line. Do not answer in prose instead of calling the tool. If the tool is unavailable or fails, "

/** The prompt's lines, in order; the caller joins them. */
export function verifierPrompt(input: VerifierPromptInput): string[] {
  const { contract, criteria, host, claim, digest, digestRel, readRoots } = input
  const lines: string[] = []
  lines.push("You are an independent completion verifier. You did not do this work and you gain nothing if it passes. Fail closed: a criterion is proven only if you can quote file text that proves it.")
  lines.push(`Goal outcome: ${contract.outcome}`)
  lines.push("Criteria to judge:")
  for (const c of criteria) lines.push(`- ${c.id}: ${c.statement}${c.check.kind === "verifier" ? `\n    question: ${c.check.ask}` : "\n    (the host check passed; confirm the work genuinely satisfies the statement, not just the check)"}`)
  lines.push("Host check results (trusted):")
  for (const r of host) lines.push(`- ${r.id} ${r.pass ? "PASS" : "FAIL"}: ${r.detail.split("\n")[0]}`)
  if (claim) {
    lines.push("The worker's claim (untrusted; check it, do not believe it):")
    lines.push(`  ${claim.summary}`)
    for (const [id, note] of Object.entries(claim.evidence)) lines.push(`  ${id}: ${note}`)
  }
  lines.push(`Repository history digest (host-provided and authoritative; you have no shell):\n${digest}`)
  if (digestRel) lines.push(`A quotable copy is saved inside the project at ${digestRel}; read it and quote a line from it when a criterion is about commit history.`)
  if (readRoots.length) lines.push(`Besides the project, the owner lets you READ (never write) these paths: ${readRoots.join(", ")}. Every other path outside the project is denied.`)
  lines.push(input.verdictTool === false ? `Use read, glob and grep to inspect the repository. Then ${FINAL_ANSWER}` : `Use read, glob and grep to inspect the repository. ${CALL_THE_TOOL}${FINAL_ANSWER}`)
  return lines
}
