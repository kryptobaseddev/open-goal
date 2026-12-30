import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BUNDLED_PROVIDER, type ContractImpl, coreProvider, CORE_GOAL_API_VERSION, unreadNote } from "../../src/contract/provider"

// T431: YAML reads "- No data loss: the old path stays readable" as a mapping. The parser dropped it without a word, so an owner's
// rule was never in force. It is read back as its text, also when an older core serves, and what cannot be read is named.

const ROOT = join(import.meta.dir, "../..")
const scratch = mkdtempSync(join(tmpdir(), "ocg-t431-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const goal = (more: string, nonGoals = "[z]") =>
  `schema: goal/v1\nid: g\ntitle: g\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: ${nonGoals}\ncriteria:\n  - id: C1\n    statement: s\n    check: {kind: file, path: "ok.txt"}\n${more}`

const COLONS = goal(`scope:
  in:
    - Reports: the weekly one
  out:
    - Exports: all of them
constraints:
  - Never change the API: other teams use it
  - plain
  - Port: 0080
  - "Quoted: as one text"
protect:
  - src/a: b
stop:
  escalate_when:
    - A step needs the owner: the production migration.
`, "\n  - Speed: not now\n")

/** A core from before the fix: it drops every entry with a colon and names nothing. */
const oldCore: ContractImpl = {
  ...BUNDLED_PROVIDER.impl,
  parseContract: (text, options) => {
    const { contract, issues, lock } = BUNDLED_PROVIDER.impl.parseContract(text, options)
    if (!contract) return { issues, lock }
    const drop = (list: string[]) => list.filter((entry) => !entry.includes(": ") || entry.startsWith("Quoted"))
    const non_goals = drop(contract.non_goals)
    if (!non_goals.length) return { issues: [...issues, { level: "error", path: "non_goals", message: "list at least one non-goal" }], lock }
    return { issues, lock, contract: { ...contract, non_goals, constraints: drop(contract.constraints), protect: drop(contract.protect), scope: { in: drop(contract.scope.in), out: drop(contract.scope.out) }, stop: { ...contract.stop, escalate_when: drop(contract.stop.escalate_when) } } }
  },
}
const providers = [BUNDLED_PROVIDER, coreProvider({ GOAL_API_VERSION: CORE_GOAL_API_VERSION, contract: oldCore }, "2026.12.26")!]

for (const { name, impl } of providers)
  describe(`rules with a colon, served by ${name}`, () => {
    test("every list of texts keeps them, as written", () => {
      for (const text of [COLONS, COLONS.replace("  - Speed: not now", "  - Speed: not now\n  - plain non-goal")]) {
        const { contract, unread } = impl.parseContract(text, { decisions: [] })
        expect(unread).toBeUndefined()
        expect(contract!.non_goals[0]).toBe("Speed: not now")
        expect(contract!.constraints).toEqual(["Never change the API: other teams use it", "plain", "Port: 0080", "Quoted: as one text"])
        expect(contract!.protect).toEqual(["src/a: b"])
        expect(contract!.scope).toEqual({ in: ["Reports: the weekly one"], out: ["Exports: all of them"] })
        expect(contract!.stop.escalate_when).toEqual(["A step needs the owner: the production migration."])
      }
    })

    test("the three goals of this repository that lost a rule show it to the agent", () => {
      for (const [path, rule] of [
        [".opencode/goals/agnostic-goal-store", "No data loss: the legacy path stays readable; a move is opt-in and dry-run first"],
        [".opencode/goals/harness-identity", "The field is optional and additive: schemaVersion 1 stays, and old runs without it still parse"],
        [".opencode/goals-archive/ocg-tick-and-loop-decision", "decide() is pure: no filesystem, no network, no OpenCode types, so it can be tested and reused without a host"],
      ] as const) {
        const { contract, lock } = impl.parseContract(readFileSync(join(ROOT, path, "goal.yaml"), "utf8"), { decisions: [] })
        expect(contract!.constraints, path).toContain(rule)
        expect(impl.renderSystemBlock(contract!, lock)).toContain(rule)
      }
    })

    test("what is not read is named, and a contract that is read whole names nothing", () => {
      const { contract, unread } = impl.parseContract(goal(`constraints:
  - {one: a, two: b}
  - Nested:
      deeper: x
  - true
constraint: [misspelt]
assumptions:
  - just a text
  - {id: A2, text: known, reversible: false, note: lost}
budget: {turns: 5, wall: 3h}
`), { decisions: [] })
      expect(contract!.constraints).toEqual([])
      expect(unread).toEqual(["constraints[0]", "constraints[1]", "constraints[2]", "constraint", "assumptions[0]", "assumptions[1].note"])
      expect(impl.parseContract(goal("budget: {turns: 5, wall: 3h}\n"), { decisions: [] }).unread).toBeUndefined()
    })
  })

test("start and take-over tell the agent what is not read, and give it the rule with the colon", () => {
  const dir = join(scratch, ".cleo", "goals", "g")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "goal.yaml"), goal("constraints:\n  - Never change the API: other teams use it\nconstraint: [misspelt]\n"))
  const env = { PATH: process.env.PATH ?? "", HOME: scratch, CLAUDE_CONFIG_DIR: join(scratch, "claude"), OCGOAL_CLEO_BIN: join(scratch, "none") }
  const bin = (args: string[], more: Record<string, string>) => spawnSync("node", [join(ROOT, "dist/cli.js"), ...args], { cwd: scratch, env: { ...env, ...more }, encoding: "utf8" })
  const started = bin(["start", "g", "--session", "s", "--json"], { CLEO_HOOK_PROVIDER: "codex" })
  expect(JSON.parse(started.stdout)).toMatchObject({ ok: true, unread: ["constraint"] })
  expect(started.stderr).toContain(unreadNote(["constraint"]))
  const taken = JSON.parse(bin(["takeover", "g", "--from", "s"], { CLAUDE_CODE_SESSION_ID: "n", CLEO_HOOK_PROVIDER: "claude-code" }).stdout)
  expect(taken.limits).toContain(unreadNote(["constraint"]))
  expect(taken.brief).toContain("Never change the API: other teams use it")
}, 60_000)
