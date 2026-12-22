import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ledger } from "./goal.helpers"

// T259: ledger() caught every error, so a complete middle line that did not
// parse was reported as "no ledger.jsonl", which hid the corruption.

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

/** A host with only what ledger() reads: the project and readProject. */
function hostWith(text?: string): any {
  const project = mkdtempSync(join(tmpdir(), "og-ledger-"))
  dirs.push(project)
  if (text !== undefined) {
    mkdirSync(join(project, ".cleo", "goals", "demo"), { recursive: true })
    writeFileSync(join(project, ".cleo", "goals", "demo", "ledger.jsonl"), text)
  }
  return { project, readProject: async (path: string) => readFileSync(join(project, path), "utf8") }
}

describe("ledger() (T259)", () => {
  test("a middle line that does not parse is a parse error naming the line, not no ledger.jsonl", async () => {
    const error = await ledger(hostWith('{"type":"a"}\n{"type":\n{"type":"c"}\n')).catch((e: Error) => e)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain(".cleo/goals/demo/ledger.jsonl line 2 does not parse")
    expect((error as Error).message).not.toContain("no ledger.jsonl")
  })

  test("a torn tail is still ignored, a whole tail counts, and a missing ledger is still no ledger.jsonl", async () => {
    expect(await ledger(hostWith('{"type":"a"}\n{"type":"b"}\n{"ty'))).toEqual([{ type: "a" }, { type: "b" }])
    expect(await ledger(hostWith('{"type":"a"}\n{"type":"b"}'))).toEqual([{ type: "a" }, { type: "b" }])
    await expect(ledger(hostWith())).rejects.toThrow("no ledger.jsonl for demo")
  })
})
