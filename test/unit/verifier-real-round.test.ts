import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { gitDigest } from "../../src/util/git"
import { parseFallbackVerdicts } from "../../src/verify/verifier-transcript"
import { verifierPrompt } from "../../src/verify/verifier-prompt"
import { CLAUDE_RUNNER, CODEX_RUNNER, claudeVerifierRun, codexVerifierRun, type ReadOnlyAgentRun } from "../../src/verify/runner"

// T210: ONE REAL ROUND PER HARNESS, OPT-IN AND FOR THE OWNER TO RUN. Unlike every other verifier test, these spawn the real
// `claude` and `codex` with a prompt, and a prompt to a real CLI spends model credits. That is the owner's decision, so:
//   - both are skipped unless the real CLI is on PATH AND OCGOAL_REAL_VERIFIER=1 is set;
//   - neither the builder nor any agent run them; no live round was run while this change was written. The runners are
//     proved against stub CLIs that speak each tool's documented output shape (test/unit/verifier-runner.test.ts).
// To run one, by file name:   OCGOAL_REAL_VERIFIER=1 bun test test/unit/verifier-real-round.test.ts
// It asks for one verifier criterion on a one-file temp project and asserts only that the round completes and its answer
// parses as a verdict. What it got is written to verifier-round.json in that project, whose path it prints.

const ON = process.env.OCGOAL_REAL_VERIFIER === "1"
const PROOF_LINE = `status: confirmed by a real verifier round, written at ${new Date().toISOString()}`
const CRITERION = `schema: goal/v1
id: real-round
title: one real verifier round
intent:
  verbatim: "see one real round complete and parse"
outcome: proof.txt carries a status line
non_goals: [anything else]
criteria:
  - id: C1
    statement: proof.txt SHALL carry a status line saying the work is confirmed
    check: {kind: verifier, ask: "Does proof.txt carry a status line saying the work is confirmed?"}
`

async function round(runner: ReadOnlyAgentRun, label: string) {
  const root = mkdtempSync(join(tmpdir(), "ocgoal-real-verifier-round-"))
  writeFileSync(join(root, "proof.txt"), `${PROOF_LINE}\n`)
  mkdirSync(join(root, ".opencode", "goals"), { recursive: true }) // a project root, as the tick requires
  const { contract } = parseContract(CRITERION, { slug: "real-round" })
  const criteria = contract!.criteria
  const prompt = verifierPrompt({ contract: contract!, criteria, host: [], claim: undefined, digest: await gitDigest(root), digestRel: undefined, readRoots: [], verdictTool: false }).join("\n")
  const result = await runner({ prompt, cwd: root, readRoots: [], budgetMs: 240_000, env: { ...process.env } })
  const verdicts = parseFallbackVerdicts([{ type: "assistant", role: "assistant", parts: [{ type: "text", text: result.text }] }], new Set(criteria.map((c) => c.id)))
  const file = join(root, "verifier-round.json")
  writeFileSync(file, `${JSON.stringify({ runner: label, ...result, verdicts }, null, 2)}\n`)
  console.log(`real verifier round on ${label}: done ${result.done}${result.cause ? ` (${result.cause})` : ""}; ${verdicts.length} verdict(s); recorded in ${file}`)
  return { result, verdicts }
}

describe.skipIf(!ON || !Bun.which("claude"))("a real Claude Code verifier round (opt-in: OCGOAL_REAL_VERIFIER=1; it spends model credits)", () => {
  test("completes, and its answer parses as a verdict", async () => {
    const { result, verdicts } = await round(claudeVerifierRun, CLAUDE_RUNNER)
    expect(result.done).toBe("completed")
    expect(verdicts.length).toBeGreaterThan(0)
  }, 300_000)
})

describe.skipIf(!ON || !Bun.which("codex"))("a real Codex verifier round (opt-in: OCGOAL_REAL_VERIFIER=1; it spends model credits)", () => {
  test("completes, and its answer parses as a verdict", async () => {
    const { result, verdicts } = await round(codexVerifierRun, CODEX_RUNNER)
    expect(result.done).toBe("completed")
    expect(verdicts.length).toBeGreaterThan(0)
  }, 300_000)
})
