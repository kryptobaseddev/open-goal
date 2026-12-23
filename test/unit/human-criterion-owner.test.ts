import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { BUNDLED_PROVIDER, loadCore, withDecide } from "../../src/contract/provider"
import { formatIssues, lockOf, parseContract } from "../../src/contract/parse"
import { renderSystemBlock } from "../../src/contract/render"

// T278 — the contract names the owner explicitly. A kind:human criterion with
// `owner: true` is the owner's alone; absent, it is routine (the owner may
// still answer it, and so may a decider CLEO accepted from outside the goal's
// lineage). The parser takes only the literal `true`, and a contract that
// predates the field parses exactly as before.

const repo = join(import.meta.dir, "..", "..")
const withCheck = (check: string) => `schema: goal/v1
id: owner-check
title: A sign-off names its owner
intent:
  verbatim: "say whose sign-off this is"
outcome: the sign-off is attributed
non_goals: [anything else]
criteria:
  - id: C1
    statement: a person reviewed the release
    check: ${check}
  - id: C2
    statement: the release note exists
    check: {kind: file, path: RELEASE.md}
verification: {mode: host, max_rejections: 1}
`
const errors = (check: string) =>
  parseContract(withCheck(check), { slug: "owner-check", decisions: [] })
    .issues.filter((i) => i.level === "error")
    .map((i) => `${i.path}: ${i.message}`)

describe("a human check's owner field (T278)", () => {
  test("owner: true is taken, as the literal true, and nothing else is written", () => {
    const parsed = parseContract(withCheck('{kind: human, ask: "Did the owner review the release?", owner: true}'), { slug: "owner-check", decisions: [] })
    expect(parsed.issues.filter((i) => i.level === "error")).toEqual([])
    expect(parsed.contract!.criteria[0]!.check).toEqual({ kind: "human", ask: "Did the owner review the release?", owner: true })
    expect(renderSystemBlock(parsed.contract!, parsed.lock)).toContain("the owner signs off: Did the owner review the release?") // the worker's block is unchanged
  })

  test("false, a string, a number, a mapping and null are refused, naming the field", () => {
    for (const [value, shown] of [["false", "false"], ['"true"', '"true"'], ["1", "1"], ["{named: true}", '{"named":true}'], ["", "null"]] as const) {
      const found = errors(`{kind: human, ask: "Did the owner review the release?"${value === "" ? ", owner:" : `, owner: ${value}`}}`)
      expect(found, value).toEqual([`criteria[0].check.owner: owner must be the literal true or omitted (got ${shown})`])
    }
  })

  test("owner is read on a human check only: on any other kind the key is an error, never dropped", () => {
    expect(errors('{kind: verifier, ask: "Is the release reviewed?", owner: true}')).toEqual(["criteria[0].check.owner: owner is read only on a human check; a verifier check has no owner field"])
    // the second criterion keeps its index in the field's name
    expect(parseContract(withCheck('{kind: human, ask: "Reviewed?"}').replace("{kind: file, path: RELEASE.md}", "{kind: file, path: RELEASE.md, owner: true}"), { slug: "owner-check", decisions: [] }).issues.filter((i) => i.level === "error").map((i) => i.path)).toEqual(["criteria[1].check.owner"])
  })

  test("an old contract without the field parses byte for byte as before: no owner key, the same lock, the same rendering", async () => {
    const old = withCheck('{kind: human, ask: "Did the owner review the release?"}')
    const parsed = parseContract(old, { slug: "owner-check", decisions: [] })
    expect(parsed.contract!.criteria[0]!.check).toStrictEqual({ kind: "human", ask: "Did the owner review the release?" })
    expect("owner" in parsed.contract!.criteria[0]!.check).toBe(false)
    expect(parsed.lock).toBe(lockOf(old))
    // every goal.yaml the repo tracks predates the field: none gains a key, and each still hashes to its lock
    const tracked = execFileSync("git", ["ls-files", "*goal.yaml"], { cwd: repo, encoding: "utf8" }).split("\n").filter(Boolean)
    expect(tracked.length).toBeGreaterThan(20)
    for (const rel of tracked) {
      const text = await Bun.file(join(repo, rel)).text()
      const result = parseContract(text, { decisions: [] })
      for (const c of [...(result.contract?.criteria ?? []), ...(result.contract?.invariants ?? [])]) expect("owner" in c.check, rel).toBe(false)
      expect(result.lock, rel).toBe(lockOf(text))
    }
  })

  test("a core that drops the field keeps `owner: true`, and its error, from the bundled copy (T299's overlay)", async () => {
    const named = withCheck('{kind: human, ask: "Did the owner review the release?", owner: true}')
    const dropped = BUNDLED_PROVIDER.impl.parseContract(withCheck('{kind: human, ask: "Did the owner review the release?"}'), { decisions: [] })
    const kept = withDecide({ ...dropped, lock: "x" }, named, { decisions: [] })
    expect(kept.contract!.criteria[0]!.check).toEqual({ kind: "human", ask: "Did the owner review the release?", owner: true })
    expect(kept.lock).toBe("x") // the lock is the caller's: the overlay adds a field, never a re-hash
    const refused = withDecide(dropped, withCheck('{kind: human, ask: "Did the owner review the release?", owner: "yes"}'), { decisions: [] })
    expect(refused.contract).toBeUndefined()
    expect(refused.issues.map((i) => i.path)).toContain("criteria[0].check.owner")
    // nothing to overlay: the result is returned as it came
    const routine = BUNDLED_PROVIDER.impl.parseContract(withCheck('{kind: human, ask: "Did the owner review the release?"}'), { decisions: [] })
    expect(withDecide(routine, withCheck('{kind: human, ask: "Did the owner review the release?"}'), { decisions: [] })).toBe(routine)
    // and the installed core (2026.12.18) serves the field through the provider
    const core = await loadCore().catch(() => undefined)
    if (!core || "reason" in core) return
    expect(core.impl.parseContract(named, { decisions: [] }).contract!.criteria[0]!.check).toEqual({ kind: "human", ask: "Did the owner review the release?", owner: true })
    expect(core.impl.parseContract(withCheck('{kind: human, ask: "Did the owner review the release?", owner: false}'), { decisions: [] }).contract).toBeUndefined()
  })
})

describe("the contract linter warns on a routine human criterion (T278)", () => {
  const ROUTINE = withCheck('{kind: human, ask: "Did the owner review the release?"}')
  const NAMED = withCheck('{kind: human, ask: "Did the owner review the release?", owner: true}')
  const WARNING = { level: "warning", path: "criteria[0].check.owner", message: "this human criterion is routine: the owner, a CLEO decider or a lead outside the goal's lineage may settle it; owner: true reserves it for the owner" }
  const ownerWarnings = (issues: Array<{ level: string; path: string }>) => issues.filter((i) => i.path.endsWith(".check.owner"))

  test("a human check without the field warns at criteria[N].check.owner, and the contract still parses", () => {
    const parsed = parseContract(ROUTINE, { slug: "owner-check", decisions: [] })
    expect(parsed.issues.filter((i) => i.level === "error")).toEqual([])
    expect(ownerWarnings(parsed.issues)).toEqual([WARNING])
    expect(parsed.contract!.criteria[0]!.check).toStrictEqual({ kind: "human", ask: "Did the owner review the release?" })
    // what goal_validate prints: the warning, and the contract valid with warnings
    expect(formatIssues(parsed.issues)).toContain("! criteria[0].check.owner: this human criterion is routine: the owner, a CLEO decider or a lead outside the goal's lineage may settle it; owner: true reserves it for the owner")
    expect(formatIssues(parsed.issues).endsWith("✓ goal.yaml is valid (with warnings)")).toBe(true)
    // the index is the criterion's, in the text's order
    const second = ROUTINE.replace("{kind: file, path: RELEASE.md}", '{kind: human, ask: "Did the owner sign it?"}')
    expect(ownerWarnings(parseContract(second, { slug: "owner-check", decisions: [] }).issues).map((i) => i.path)).toEqual(["criteria[0].check.owner", "criteria[1].check.owner"])
  })

  test("owner: true warns nothing, nor does a check of any other kind", () => {
    expect(ownerWarnings(parseContract(NAMED, { slug: "owner-check", decisions: [] }).issues)).toEqual([])
    const other = withCheck('{kind: verifier, ask: "Is the release reviewed?"}')
    expect(ownerWarnings(parseContract(other, { slug: "owner-check", decisions: [] }).issues)).toEqual([])
  })

  test("the warning changes no byte that the lock covers: the text's lock is the same before and after, and the contract is not refused", () => {
    // the warning is advice on the text as written; the lock hashes the text, so it is the same lock the run would have taken before the linter existed
    expect(parseContract(ROUTINE, { slug: "owner-check", decisions: [] }).lock).toBe(lockOf(ROUTINE))
    expect(parseContract(NAMED, { slug: "owner-check", decisions: [] }).lock).toBe(lockOf(NAMED))
    expect(parseContract(NAMED, { slug: "owner-check", decisions: [] }).lock).not.toBe(lockOf(ROUTINE))
    expect(parseContract(ROUTINE, { slug: "owner-check", decisions: [] }).contract).toBeDefined()
  })

  test("a core that emits no such warning reports it at the same place, with the bundled parser's order kept", async () => {
    const bundled = BUNDLED_PROVIDER.impl.parseContract(ROUTINE, { slug: "owner-check", decisions: [] })
    expect(ownerWarnings(bundled.issues)).toEqual([WARNING])
    // what core (2026.12.18) returns for the same text: everything but the warning
    const coreLike = { ...bundled, issues: bundled.issues.filter((i) => !i.path.endsWith(".check.owner")) }
    const served = withDecide(coreLike, ROUTINE, { slug: "owner-check", decisions: [] })
    expect(served.issues).toEqual(bundled.issues)
    expect(served.issues.map((i) => i.path)).toEqual(bundled.issues.map((i) => i.path))
    // a warning the bundled parser emits later keeps its place behind the owner warning
    const late = `schema: goal/v1\nid: owner-check\ntitle: A sign-off names its owner\nintent:\n  verbatim: "say whose sign-off this is"\noutcome: the sign-off is attributed\nnon_goals: [anything else]\ncriteria:\n  - id: C1\n    statement: a person reviewed the release\n    check: {kind: human, ask: "Reviewed?"}\nverification: {mode: host}\n`
    const lateBundled = BUNDLED_PROVIDER.impl.parseContract(late, { slug: "owner-check", decisions: [] })
    expect(lateBundled.issues.map((i) => i.path)).toEqual(["criteria[0].check.owner", "criteria"])
    const lateCore = { ...lateBundled, issues: lateBundled.issues.slice(1) }
    expect(withDecide(lateCore, late, { slug: "owner-check", decisions: [] }).issues).toEqual(lateBundled.issues)
    // nothing carried and nothing overlaid: the result is returned as it came
    expect(withDecide(coreLike, withCheck('{kind: verifier, ask: "Is the release reviewed?"}'), { slug: "owner-check", decisions: [] })).toBe(coreLike)
    const core = await loadCore().catch(() => undefined)
    if (!core || "reason" in core) return
    expect(ownerWarnings(core.impl.parseContract(ROUTINE, { slug: "owner-check", decisions: [] }).issues)).toEqual([WARNING])
    expect(ownerWarnings(core.impl.parseContract(NAMED, { slug: "owner-check", decisions: [] }).issues)).toEqual([])
  })
})
