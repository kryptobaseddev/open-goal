import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type * as Api from "../../src/cli/status-api"
import type * as Src from "../../src/cli/status"
// CLEO's own record types (the @cleocode/core devDependency's @cleocode/contracts).
import type { Task, TaskRecord } from "@cleocode/contracts"

// T290: dist/status.d.ts is the hand-kept src/cli/status-api.d.ts, self-contained
// so a NodeNext consumer resolves it. The pins below fail `bun run typecheck` when
// it drifts from the source types; the test type-checks a consumer of the packed package.

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
export const pins: [
  Equal<Api.GoalStatusJson, Src.GoalStatusJson>,
  Equal<Api.GoalRuntimeStatus, Src.GoalRuntimeStatus>,
  Equal<Api.GoalStateJson, Src.GoalStateJson>,
  Equal<Api.GoalPlanStep, Src.GoalPlanStep>,
  Equal<Api.GoalProgress, Src.GoalProgress>,
  Equal<Api.GoalHold, Src.GoalHold>,
  Equal<Api.StopHookStatus, Src.StopHookStatus>,
  Equal<Api.ReadStatusOptions, Src.ReadStatusOptions>,
  Equal<typeof Api.readStatus, typeof Src.readStatus>,
  Equal<typeof Api.readStatusForGoal, typeof Src.readStatusForGoal>,
  Equal<InstanceType<typeof Api.GoalStateError>, InstanceType<typeof Src.GoalStateError>>,
  Equal<typeof Api.GOAL_STATE_SCHEMA, typeof Src.GOAL_STATE_SCHEMA>,
  Equal<typeof Api.STATUS_SCHEMA_VERSION, typeof Src.STATUS_SCHEMA_VERSION>,
  Equal<Api.CleoReader, Src.CleoReader>,
  Equal<Api.CleoTaskRecord, Src.CleoTaskRecord>,
  Equal<Api.CleoEvidenceAtom, Src.CleoEvidenceAtom>,
  Equal<Api.CleoSagaMember, Src.CleoSagaMember>,
  Equal<Api.CleoSagaCounts, Src.CleoSagaCounts>,
  Equal<Api.CleoRollup, Src.CleoRollup>,
  Equal<Api.ActiveGoal, Src.ActiveGoal>,
  Equal<Api.ActiveGoalOptions, Src.ActiveGoalOptions>,
  Equal<typeof Api.activeGoalForSession, typeof Src.activeGoalForSession>,
] = [true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true]

// T292: what CLEO holds in-process must assign to the reader's shapes as it is
// (verification and gates may be null; plain interfaces, no index signatures).
interface PlainCounts {
  total: number
  done: number
  active: number
  blocked: number
  pending: number
  completionPct: number
}
interface PlainMember {
  epicId: string
  addedAt: string
}
export function assigns(task: Task, record: TaskRecord, counts: PlainCounts, member: PlainMember) {
  const fromTask: Api.CleoTaskRecord = task
  const fromRecord: Api.CleoTaskRecord = record
  const nullVerification: Api.CleoTaskRecord = { ...record, verification: null }
  const srcTask: Src.CleoTaskRecord = task
  const srcRecord: Src.CleoTaskRecord = record
  const sagaCounts: Api.CleoSagaCounts = counts
  const srcCounts: Src.CleoSagaCounts = counts
  const sagaMember: Api.CleoSagaMember = member
  const reader: Api.CleoReader = {
    task: async () => task,
    tasks: () => [record],
    children: () => [task, record],
    sagaMembers: () => [member],
    rollup: () => counts,
  }
  return [fromTask, fromRecord, nullVerification, srcTask, srcRecord, sagaCounts, srcCounts, sagaMember, reader]
}

const ROOT = join(import.meta.dir, "..", "..")
const scratch = mkdtempSync(join(tmpdir(), "ocgoal-status-types-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

test("dist/status.d.ts is the self-contained declaration and imports nothing", () => {
  const dts = readFileSync(join(ROOT, "dist", "status.d.ts"), "utf8")
  expect(dts).toBe(readFileSync(join(ROOT, "src", "cli", "status-api.d.ts"), "utf8"))
  expect(dts).not.toMatch(/\bfrom\s*["']|\bimport\s*\(|\/\/\/\s*<reference/)
})

test("no published declaration names a file outside dist, whose source a consumer's tsc would check", () => {
  for (const name of readdirSync(join(ROOT, "dist")).filter((file) => file.endsWith(".d.ts"))) {
    const named = [...readFileSync(join(ROOT, "dist", name), "utf8").matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\bpath\s*=\s*)["']([^"']+)["']/g)].map((match) => match[1]!)
    expect(named.filter((path) => path !== "./status.js"), name).toEqual([])
  }
})

test("a NodeNext consumer of the packed package type-checks against @cleocode/goal/status and /tick, and neither is any", () => {
  const packed = spawnSync("npm", ["pack", "--ignore-scripts", "--pack-destination", scratch], { cwd: ROOT, encoding: "utf8" })
  expect(packed.status).toBe(0)
  const tarball = readdirSync(scratch).find((name) => name.endsWith(".tgz"))!
  const consumer = join(scratch, "consumer")
  const installed = join(consumer, "node_modules", "@cleocode", "goal")
  mkdirSync(installed, { recursive: true })
  expect(spawnSync("tar", ["-xzf", join(scratch, tarball), "--strip-components=1", "-C", installed]).status).toBe(0)
  writeFileSync(join(consumer, "package.json"), JSON.stringify({ type: "module" }))
  writeFileSync(join(consumer, "tsconfig.json"), JSON.stringify({ compilerOptions: { module: "nodenext", moduleResolution: "nodenext", target: "es2022", strict: true, noEmit: true, types: [] }, files: ["consumer.ts"] }))
  writeFileSync(
    join(consumer, "consumer.ts"),
    [
      'import { GoalStateError, readStatus, type GoalRuntimeStatus, type GoalStateJson } from "@cleocode/goal/status"',
      'const live: GoalRuntimeStatus = await readStatus("/project")',
      'const one: GoalStateJson = await readStatus("/project", { slug: "g" })',
      "const version: 1 = live.schemaVersion",
      'const schema: "open-goal.status/v1" = one.schema',
      'const code: "E_STATUS" | "E_STATE_CORRUPT" = new GoalStateError("E_STATUS", "x").code',
      "// @ts-expect-error a slug read has no schemaVersion (fails if readStatus were any)",
      "one.schemaVersion",
      "// @ts-expect-error readStatus needs the project root",
      "await readStatus()",
      'import { tick, type TickOptions } from "@cleocode/goal/tick"',
      'const options: TickOptions = { projectRoot: "/project", env: {}, log: (line) => void line.length }',
      'const said: string = await tick("{}", options)',
      "// @ts-expect-error tick needs its options (fails if tick were any)",
      'await tick("{}")',
      "export { version, schema, code, said }",
      "",
    ].join("\n"),
  )
  const tsc = spawnSync("node", [join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", consumer], { cwd: consumer, encoding: "utf8" })
  expect(tsc.stdout + tsc.stderr).toBe("")
  expect(tsc.status).toBe(0)
})
