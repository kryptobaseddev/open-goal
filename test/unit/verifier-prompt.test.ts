import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { verifierPrompt } from "../../src/verify/verifier-prompt"
import fixture from "../fixtures/verifier-prompt-inprocess.json"

// T210: the verifier's prompt moved out of runVerifier (src/server/app.ts) into src/verify/verifier-prompt.ts, and the Stop
// tick builds its prompt with the same function. The fixture was captured from the old code itself: the line-building block
// of runVerifier at main 310a148, lifted verbatim and evaluated on these inputs. So "equal to the fixture" is "byte for byte
// what the in-process path built before", and the tick path is those lines minus the goal_verdict instruction.

const TOOL_INSTRUCTION = "Then call goal_verdict exactly once with one entry per criterion above: verdict proven, not_proven or contradicted; a one-line reason; and for proven, evidence items with the file path (relative to the project root) and a verbatim quote of at least one full line. Do not answer in prose instead of calling the tool. If the tool is unavailable or fails, "
const TICK_LAST = 'Use read, glob and grep to inspect the repository. Then reply with ONLY a fenced json block as your final message: ```json {"verdicts":[{"id":"C1","verdict":"proven","reason":"...","evidence":[{"path":"relative/path","quote":"verbatim line"}]}]} ```'

describe("the verifier's prompt is built in one place for both paths (T210)", () => {
  test("the fixture is what it says it is: captured from runVerifier at 310a148", () => {
    expect(fixture.capturedFrom).toBe("src/server/app.ts at 310a148, runVerifier")
    expect(fixture.cases.length).toBeGreaterThanOrEqual(3)
  })

  for (const c of fixture.cases) {
    test(`the in-process path builds exactly the lines runVerifier built before: ${c.name}`, () => {
      // verdictTool absent, and verdictTool true: the same bytes either way
      expect(verifierPrompt(c.input as Parameters<typeof verifierPrompt>[0])).toEqual(c.lines)
      expect(verifierPrompt({ ...(c.input as Parameters<typeof verifierPrompt>[0]), verdictTool: true })).toEqual(c.lines)
      expect(c.lines.join("\n")).toContain("call goal_verdict exactly once")
    })

    test(`the tick path builds the same lines minus the goal_verdict instruction: ${c.name}`, () => {
      const lines = verifierPrompt({ ...(c.input as Parameters<typeof verifierPrompt>[0]), verdictTool: false })
      // every line but the last is the same bytes
      expect(lines.slice(0, -1)).toEqual(c.lines.slice(0, -1))
      // the last keeps the tool to use and the sanctioned answer, and drops only the instruction to call the tool
      expect(lines.at(-1)).toBe(TICK_LAST)
      expect(c.lines.at(-1)).toBe(`Use read, glob and grep to inspect the repository. ${TOOL_INSTRUCTION}${TICK_LAST.slice("Use read, glob and grep to inspect the repository. Then ".length)}`)
      expect(lines.join("\n")).not.toContain("goal_verdict")
      expect(lines.join("\n")).toContain("```json")
    })
  }

  test("runVerifier calls the moved builder and builds no line of the prompt itself", () => {
    const source = readFileSync(join(import.meta.dir, "../../src/server/app.ts"), "utf8")
    expect(source.match(/verifierPrompt\(/g)).toHaveLength(1)
    expect(source).toContain("const lines = verifierPrompt({ contract, criteria, host, claim: state.claim, digest, digestRel, readRoots })")
    // the moved sentences are gone from the engine: they live in the builder alone
    for (const moved of ["You are an independent completion verifier.", "Criteria to judge:", "Host check results (trusted):", "Repository history digest (host-provided and authoritative"]) expect(source).not.toContain(moved)
    // and the engine still hands the child the lines, and the digest copy, as before
    expect(source).toContain("lines.join(\"\\n\")")
    expect(source).toContain(`git-history-turn-\${state.turn}-`)
  })
})
