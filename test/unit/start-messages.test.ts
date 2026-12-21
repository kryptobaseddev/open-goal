import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

// T203 — callers read a start result by its PREFIX. `resolveLaunch`,
// `startClean`, the picker's "start" act and `/goal start` all treat a
// message that begins with `Goal "` as "a run was created". One refusal used
// that prefix (`Goal "x" is already running in another session`), so a launch
// refused because another session owned the goal was journaled as a succeeded
// launch. This guard pins the convention on the two methods those callers
// read: exactly ONE `Goal "` message — the started receipt — and no refusal
// shaped like it. A refusal begins with `Refused` (or `Launch refused`).

const source = readFileSync(join(import.meta.dir, "..", "..", "src", "server", "app.ts"), "utf8")

/** One class method's body: from its declaration line to the next member
 *  declared at the same indentation (comments and the closing brace belong
 *  to the method). */
function methodBody(name: string): string {
  const lines = source.split("\n")
  const start = lines.findIndex((line) => new RegExp(`^\\s*(?:private\\s+)?(?:async\\s+)?${name}\\(`).test(line))
  if (start < 0) throw new Error(`method ${name} was not found in src/server/app.ts`)
  const indent = /^\s*/.exec(lines[start]!)![0]
  const comment = (line: string) => /^\s*(?:\/\/|\/\*|\*)/.test(line)
  let end = start + 1
  while (end < lines.length) {
    const line = lines[end]!
    const blank = line.trim() === ""
    const outside = !blank && !line.startsWith(indent)
    const member = line.startsWith(indent) && !line.startsWith(`${indent} `) && !blank && line.trim() !== "}" && !comment(line)
    if (outside || member) break
    end++
  }
  return lines.slice(start, end).join("\n")
}

/** The expression each `return` hands back (same line). */
const returned = (body: string) => [...body.matchAll(/\breturn\b\s+([^\n]*)/g)].map((m) => m[1]!.trim())

/** Returned expressions that BEGIN with a `Goal "` string literal. */
const goalPrefixed = (body: string) => returned(body).filter((expr) => /^(?:`|")Goal "/.test(expr))

describe("a start message that begins with `Goal \"` is only ever the started receipt (T203)", () => {
  test("startGoalLocked returns exactly one such message, and it is the started receipt", () => {
    const body = methodBody("startGoalLocked")
    expect(body, "the method body was isolated").toContain("started (run")
    const started = goalPrefixed(body)
    expect(started).toHaveLength(1)
    expect(started[0]).toContain("started (run")
  })

  test("startClean returns no such message of its own", () => {
    const body = methodBody("startClean")
    expect(body, "the method body was isolated").toContain("Started clean —")
    expect(goalPrefixed(body)).toEqual([])
  })

  test("the detector sees a refusal shaped like success (it is not vacuous)", () => {
    expect(goalPrefixed(`  return \`Goal "\${slug}" is already \${other.status} in another session.\``)).toHaveLength(1)
    expect(goalPrefixed("  return message")).toEqual([])
    expect(goalPrefixed(`  return \`Refused: goal "\${slug}" is already live.\``)).toEqual([])
  })
})
