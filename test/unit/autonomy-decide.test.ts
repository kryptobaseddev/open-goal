import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { BUNDLED_PROVIDER, loadCore, withDecide, withDecideLine } from "../../src/contract/provider"
import { renderSystemBlock } from "../../src/contract/render"
import { type Autonomy, CORE_DIRECTION, ROUTINE_DECISIONS } from "../../src/contract/types"
import { planInterview } from "../../src/engine/interview"

// T299 (owner ruling 2026-12-22): autonomy.decide names the routine decision
// classes a run decides inside the system. The routine list is the ceiling; a
// core-direction class is refused at parse time; absent keeps today's behaviour.

const repo = join(import.meta.dir, "..", "..")
const valid = await Bun.file(join(repo, "test", "fixtures", "valid.goal.yaml")).text()
const withAutonomy = (line: string) => `${valid}\n${line}\n`
const parsed = (line: string) => parseContract(withAutonomy(line), { decisions: [] })
const errors = (line: string) => parsed(line).issues.filter((i) => i.level === "error").map((i) => `${i.path}: ${i.message}`)
const LEGACY: Autonomy = { questions: "defer", on_user_message: "steer", on_interrupt: "pause", amend: [], on_stall: "pause" }
const CORE = Object.keys(CORE_DIRECTION)

describe("T299 AC1: autonomy.decide parses with ceiling semantics", () => {
  test("absent keeps today's behaviour: no decide key, no render line", () => {
    const result = parsed("")
    expect(result.contract!.autonomy).toEqual(LEGACY)
    expect("decide" in result.contract!.autonomy).toBe(false)
    expect(renderSystemBlock(result.contract!, result.lock)).not.toContain("Decided inside the system")
    expect(parsed("autonomy: {decide: []}").contract!.autonomy).toEqual(LEGACY)
  })

  test("a list of routine classes parses in order, deduplicated, beside the other autonomy fields", () => {
    const autonomy = parsed("autonomy: {level: standard, decide: [stuck, flag, stuck, resume]}").contract!.autonomy
    expect(autonomy.decide).toEqual(["stuck", "flag", "resume"])
    expect(autonomy.level).toBe("standard")
    expect(parsed(`autonomy: {decide: [${ROUTINE_DECISIONS.join(", ")}]}`).contract!.autonomy.decide).toEqual([...ROUTINE_DECISIONS])
  })

  test("the classes are rendered for the worker and covered by the lock", () => {
    const result = parsed("autonomy: {decide: [flag, dispute]}")
    const block = renderSystemBlock(result.contract!, result.lock)
    expect(block).toContain("Decided inside the system (owner-set): flag, dispute.")
    expect(block).toContain("a supply blocker and a kind:human criterion still stop for the owner")
    expect(result.lock).not.toBe(parsed("").lock)
  })

  test("a core that drops the field keeps it, its errors and its line from the bundled copy", () => {
    const text = withAutonomy("autonomy: {decide: [flag]}")
    const dropped = BUNDLED_PROVIDER.impl.parseContract(withAutonomy(""), { decisions: [] })
    const kept = withDecide({ ...dropped, lock: "x" }, text, { decisions: [] })
    expect(kept.contract!.autonomy.decide).toEqual(["flag"])
    const refused = withDecide(dropped, withAutonomy("autonomy: {decide: [outcome]}"), { decisions: [] })
    expect(refused.contract).toBeUndefined()
    expect(refused.issues.map((i) => i.path)).toContain("autonomy.decide")
    const block = withDecideLine(renderSystemBlock(dropped.contract!, dropped.lock), kept.contract!)
    expect(block.split("\n").findIndex((l) => l.startsWith("Decided inside the system"))).toBe(block.split("\n").findIndex((l) => l.startsWith("Contract file: ")) - 1)
    expect(withDecideLine(block, kept.contract!)).toBe(block)
  })

  test("the installed core serves the field through the provider", async () => {
    const core = await loadCore().catch(() => undefined)
    if (!core || "reason" in core) return
    const result = core.impl.parseContract(withAutonomy("autonomy: {decide: [flag, stuck]}"), { decisions: [] })
    expect(result.contract!.autonomy.decide).toEqual(["flag", "stuck"])
    expect(core.impl.renderSystemBlock(result.contract!, result.lock)).toContain("Decided inside the system (owner-set): flag, stuck.")
    expect(core.impl.parseContract(withAutonomy("autonomy: {decide: [scope]}"), { decisions: [] }).contract).toBeUndefined()
  })
})

describe("T299 AC2: a class outside the ceiling is refused at parse time with the reason", () => {
  test("every core-direction class is an error that says it is the owner's", () => {
    for (const name of CORE) {
      const found = errors(`autonomy: {decide: [flag, ${name}]}`)
      expect(found).toHaveLength(1)
      expect(found[0]).toContain(`autonomy.decide: "${name}" is a core-direction class (${CORE_DIRECTION[name]}): only the owner decides it, never the run`)
      expect(parsed(`autonomy: {decide: [${name}]}`).contract).toBeUndefined()
    }
  })

  test("an unknown class and a non-list are refused, naming the routine classes", () => {
    expect(errors("autonomy: {decide: [everything]}")[0]).toBe(`autonomy.decide: unknown decision class "everything"; routine classes: ${ROUTINE_DECISIONS.join(", ")}`)
    expect(errors("autonomy: {decide: flag}")[0]).toContain("decide must be a list of flag, block")
  })

  test("the lists are the coordinated T296 classes and are disjoint", () => {
    expect([...ROUTINE_DECISIONS]).toEqual(["flag", "block", "dispute", "stuck", "amend", "supersede", "resume", "complete", "retire"])
    expect(CORE).toEqual(["outcome", "scope", "non-goals", "protect", "invariants", "budget-ceiling", "autonomy-level", "outward", "supply-block", "human-criterion"])
    for (const name of ROUTINE_DECISIONS) expect(CORE).not.toContain(name)
  })
})

describe("T299 AC3: write-goal writes every routine class by default and never a core-direction one", () => {
  test("the rendered template parses with every routine class and no core-direction class", async () => {
    const template = await Bun.file(join(repo, "skills", "write-goal", "assets", "goal.template.yaml")).text()
    const result = parseContract(template, { decisions: [] })
    expect(result.issues.filter((i) => i.level === "error")).toEqual([])
    expect(result.contract!.autonomy.decide).toEqual([...ROUTINE_DECISIONS])
    for (const name of CORE) expect(result.contract!.autonomy.decide).not.toContain(name)
    expect(renderSystemBlock(result.contract!, result.lock)).toContain(`Decided inside the system (owner-set): ${ROUTINE_DECISIONS.join(", ")}.`)
  })

  test("the interview's new draft writes every routine class without asking; other modes write nothing", () => {
    const plan = planInterview({ intent: "make the build green" })
    expect(plan.action).toBe("write-draft")
    expect(plan.defaults).toEqual({ autonomy: { decide: [...ROUTINE_DECISIONS] } })
    expect(plan.directive).toContain(`autonomy.decide: [${ROUTINE_DECISIONS.join(", ")}]`)
    for (const name of CORE) expect(plan.defaults!.autonomy.decide as string[]).not.toContain(name)
    expect(plan.open.map((s) => s.topic)).not.toContain("autonomy")
    const resumed = planInterview({ requested: "continue", goal: { slug: "g", status: "paused" } })
    expect(resumed.action).toBe("resume")
    expect(resumed.defaults).toBeUndefined()
  })
})
