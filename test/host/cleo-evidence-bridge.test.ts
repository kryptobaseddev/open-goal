import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gitText, judgeJunit, mergeJudged, scopedCleoReport, testBatches } from "../../src/server/cleo-host"
import {
  acsByGateFromProves,
  cleoRefusal,
  deriveChangeSet,
  executePlan,
  JunitError,
  junitToVitestJson,
  planEvidence,
  readJunit,
  runBridge,
  sha256Hex,
  statusPaths,
  namesTask,
  suggestLinkedTasks,
  taskCommits,
  type CleoRun,
} from "../../src/engine/cleo-bridge"

// v0.5.0 — the goal→CLEO evidence bridge. These are the honesty guarantees the
// CLEO maintainer asked for (mbx 01M530W19PFBY97GZ8QRYC7FVJ):
//   * an AC is attached ONLY to the gate whose evidence proves it — never
//     spread across gates by position;
//   * an AC no evidence proves stays OPEN and is reported, so the task is not
//     completed on a fabricated linkage;
//   * a refusal from CLEO is reported verbatim and stops that task;
//   * several tasks are processed independently — one refusal fakes nothing for
//     the others.

const JUNIT = `<?xml version="1.0"?>
<testsuites>
  <testsuite name="test/a.test.ts" tests="2" failures="0" errors="0" skipped="0">
    <testcase name="one" classname="a"></testcase>
    <testcase name="two" classname="a"></testcase>
  </testsuite>
  <testsuite name="test/b.test.ts" tests="1" failures="1" errors="0" skipped="0">
    <testcase name="three" classname="b"><failure message="boom">x</failure></testcase>
  </testsuite>
</testsuites>`

const gitOf = (map: Record<string, string>) => async (args: string[]) => {
  const key = args.join(" ")
  return map[key] ?? ""
}

describe("the goal→CLEO evidence bridge (v0.5.0)", () => {
  test("junitToVitestJson is a faithful transform of a real run", () => {
    const report = junitToVitestJson(JUNIT, 123)
    expect(report.numTotalTests).toBe(3)
    expect(report.numPassedTests).toBe(2)
    expect(report.numFailedTests).toBe(1)
    expect(report.success).toBe(false)
    expect(report.startTime).toBe(123)
    expect(report.testResults.map((r) => r.status)).toEqual(["passed", "failed"])
    expect(report.testResults[1]!.assertionResults[0]).toEqual({ status: "failed", fullName: "three" })
  })

  test("an AC is bound only where the caller DECLARES it; an undeclared AC stays open", () => {
    const plan = planEvidence({
      task: "T081",
      acs: ["AC2", "AC3", "AC4"],
      typedAcs: ["AC5"],
      acsByGate: { testsPassed: ["AC2", "AC3"], qaPassed: ["AC4"] },
      changeSet: { commit: "abc123", files: ["src/a.ts", "test/a.test.ts"], testFiles: ["test/a.test.ts"] },
      reportPath: ".opencode/cleo-reports/report-1.json",
    })
    expect(plan.openAcs).toEqual([]) // AC5 is covered by the task's own typed gate
    const byGate = Object.fromEntries(plan.steps.map((s) => [s.gate, s]))
    // implemented was NOT declared here → no implemented step is invented
    expect(byGate.implemented).toBeUndefined()
    expect(byGate.testsPassed!.argv).toEqual(["verify", "T081", "--gate", "testsPassed", "--evidence", "test-run:.opencode/cleo-reports/report-1.json;satisfies:T081#AC2;satisfies:T081#AC3"])
    expect(byGate.qaPassed!.argv[5]).toBe("tool:typecheck;satisfies:T081#AC4")
  })

  test("an AC no gate can prove is reported open, and the task is never completed", async () => {
    const plan = planEvidence({
      task: "T081",
      acs: ["AC2", "AC3", "AC4"],
      acsByGate: { testsPassed: ["AC2"] }, // AC3, AC4 left unclaimed on purpose
      changeSet: { commit: "abc", files: ["src/a.ts"], testFiles: [] },
      reportPath: ".opencode/cleo-reports/r.json",
    })
    expect(plan.openAcs).toEqual(["AC3", "AC4"])
    const calls: string[][] = []
    const run: CleoRun = async (argv) => {
      calls.push(argv)
      return { stdout: '{"success":true}', exit: 0 }
    }
    const outcome = await executePlan(plan, run)
    expect(outcome.completed).toBe(false)
    expect(outcome.blocker).toContain("AC3, AC4")
    // only the declared verify ran; `complete` was NEVER called
    expect(calls.map((c) => c[0])).toEqual(["verify"])
  })

  test("a gate with no evidence to point at refuses instead of inventing one", async () => {
    const noChange = planEvidence({ task: "T080", acs: [], acsByGate: { implemented: ["AC1"] } })
    expect(noChange.blocker).toContain("no change-set")
    const noReport = planEvidence({
      task: "T080",
      acs: ["AC1"],
      acsByGate: { testsPassed: ["AC1"] },
      changeSet: { commit: "abc", files: ["src/a.ts"], testFiles: ["test/a.test.ts"] },
    })
    expect(noReport.blocker).toContain("no scoped test report")
  })

  test("a CLEO refusal is reported verbatim and stops the task (no complete)", async () => {
    const plan = planEvidence({
      task: "T080",
      acs: ["AC1"],
      acsByGate: { testsPassed: ["AC1"] },
      changeSet: { commit: "abc", files: ["src/a.ts"], testFiles: ["test/a.test.ts"] },
      reportPath: "r.json",
    })
    const calls: string[][] = []
    const run: CleoRun = async (argv) => {
      calls.push(argv)
      return { stdout: '{"success":false,"error":{"message":"testsPassed rests on a stale tree"}}', exit: 1 }
    }
    const outcome = await executePlan(plan, run)
    expect(outcome.completed).toBe(false)
    expect(outcome.blocker).toBe("cleo verify refused: testsPassed rests on a stale tree")
    expect(calls.map((c) => c[0])).toEqual(["verify"])
    expect(cleoRefusal("not json at all")).toBe("not json at all")
  })

  test("the happy path runs the declared gates and completes LAST", async () => {
    const plan = planEvidence({
      task: "T080",
      acs: ["AC1"],
      acsByGate: { implemented: ["AC1"], testsPassed: ["AC1"], qaPassed: ["AC1"] },
      changeSet: { commit: "abc", files: ["src/a.ts", "test/a.test.ts"], testFiles: ["test/a.test.ts"] },
      reportPath: "r.json",
    })
    const calls: string[][] = []
    const run: CleoRun = async (argv) => {
      calls.push(argv)
      return { stdout: '{"success":true}', exit: 0 }
    }
    const outcome = await executePlan(plan, run)
    expect(outcome.completed).toBe(true)
    expect(calls.map((c) => c[0])).toEqual(["verify", "verify", "verify", "complete"])
    expect(calls.at(-1)).toEqual(["complete", "T080"])
  })

  test("a typed REQ gate is executed before the write, because its pass must be cached first", () => {
    const plan = planEvidence({ task: "T081", acs: ["AC2"], typedAcs: ["AC5"], runTyped: true, acsByGate: { testsPassed: ["AC2"] }, changeSet: { commit: "c", files: ["f"], testFiles: [] }, reportPath: "r.json" })
    expect(plan.steps[0]!.argv).toEqual(["verify", "T081", "--run"])
    expect(plan.openAcs).toEqual([])
  })

  test("two tasks are independent: one completes, the other reports its own blocker", async () => {
    const run: CleoRun = async (argv) => {
      const task = argv[1]
      if (argv[0] === "complete" && task === "T999") return { stdout: '{"success":false,"error":{"message":"T999 failed verification gates"}}', exit: 1 }
      return { stdout: '{"success":true}', exit: 0 }
    }
    const ok = await executePlan(planEvidence({ task: "T080", acs: ["AC1"], acsByGate: { qaPassed: ["AC1"] } }), run)
    const bad = await executePlan(planEvidence({ task: "T999", acs: ["AC1"], acsByGate: { qaPassed: ["AC1"] } }), run)
    expect(ok.completed).toBe(true)
    expect(bad.completed).toBe(false)
    expect(bad.blocker).toContain("T999 failed verification gates")
  })

  test("deriveChangeSet uses the referencing commit and git show; an explicit commit wins", async () => {
    const git = gitOf({
      "log --all --no-merges -i --grep T081 --format=%H%x00%s%x00%b%x01": "deadbeef\0feat(T081): a\x01\ncafef00d\0fix(T081): b\x01\n",
      "ls-files -z --full-name": "src/engine/a.ts\0test/host/a.test.ts\0README.md\0test/unit/only.test.ts\0",
      "show --name-only -z --format= deadbeef": "src/engine/a.ts\0test/host/a.test.ts\0README.md\0",
      "show --name-only -z --format= facefeed": "test/unit/only.test.ts\0",
    })
    expect(await deriveChangeSet("T081", git)).toEqual({ commit: "deadbeef", files: ["src/engine/a.ts", "test/host/a.test.ts", "README.md"], testFiles: ["test/host/a.test.ts"] })
    expect(await deriveChangeSet("T080", git, "facefeed")).toEqual({ commit: "facefeed", files: ["test/unit/only.test.ts"], testFiles: ["test/unit/only.test.ts"] })
    expect(await deriveChangeSet("T999", gitOf({}))).toEqual({ files: [], testFiles: [] })
  })

  test("suggestLinkedTasks reads the project's type(T###) commit convention", () => {
    expect(suggestLinkedTasks(["feat(T081): integrate", "docs(T081): record", "fix(T090): ship readable", "chore: no task"]).sort()).toEqual(["T081", "T090"])
    expect(suggestLinkedTasks(["chore: release v0.4.9"])).toEqual([])
  })

  test("proves maps each AC to the gate whose evidence demonstrates it — by check kind, never by position", () => {
    const map = acsByGateFromProves(
      [
        { check: { kind: "command", run: "bun test test/host/amend.test.ts" }, proves: ["T081#AC2", "T081#AC3"] },
        { check: { kind: "command", run: "bun run typecheck" }, proves: ["T081#AC4"] },
        { check: { kind: "file", path: "src/x.ts" }, proves: ["T081#AC1"] },
        { check: { kind: "command", run: "bun test other.test.ts" }, proves: ["T082#AC2"] },
      ],
      "T081",
    )
    expect(map).toEqual({ testsPassed: ["AC2", "AC3"], qaPassed: ["AC4"], implemented: ["AC1"] })
    // A diff check is a guard that passes when paths are UNCHANGED, and a
    // verifier/human verdict alone never satisfies implemented or testsPassed:
    // those ACs stay OPEN (agreed with the CLEO maintainer).
    expect(
      acsByGateFromProves(
        [
          { check: { kind: "diff", paths: ["src"] }, proves: ["T081#AC5"] },
          { check: { kind: "verifier", ask: "x?" }, proves: ["T081#AC6"] },
          { check: { kind: "human", ask: "y?" }, proves: ["T081#AC7"] },
        ],
        "T081",
      ),
    ).toEqual({})
    expect(acsByGateFromProves([], "T081")).toEqual({})
  })

  test("runBridge binds the scoped report's sha256 to the outcome, and refuses a red report", async () => {
    const run: CleoRun = async (argv) => {
      if (argv[0] === "done") return { stdout: JSON.stringify({ data: { acMapping: [{ alias: "AC1", mapped: false }], typedGates: [] } }), exit: 0 }
      return { stdout: '{"success":true}', exit: 0 }
    }
    const git = gitOf({ "log --all --no-merges -i --grep T500 --format=%H%x00%s%x00%b%x01": "abc\0fix(T500): x\x01", "ls-files -z --full-name": "src/a.ts\0test/a.test.ts\0", "show --name-only -z --format= abc": "src/a.ts\0test/a.test.ts\0", "status --porcelain=v1 -z --untracked-files=all": "" })
    const links = new Map([["T500", { id: "T500", acs: { testsPassed: ["AC1"] } }]])
    const report = { reportPath: ".opencode/cleo-reports/r.json", reportSha256: sha256Hex("{}"), passed: true, total: 1, failed: 0 }
    const ok = await runBridge({ tasks: ["T500"], links, runCleo: run, git, report: async () => report })
    expect(ok[0]!.completed).toBe(true)
    // the outcome carries the report sha256 BESIDE its path (the GoalOutcome emitter's input)
    expect(ok[0]!.report).toEqual({ path: report.reportPath, sha256: report.reportSha256 })
    const red = await runBridge({ tasks: ["T500"], links, runCleo: run, git, report: async () => ({ ...report, passed: false, failed: 1 }) })
    expect(red[0]!.completed).toBe(false)
    expect(red[0]!.blocker).toContain("refusing to record testsPassed evidence on a red run")
    // T329 AC2: a report that names why it is red is quoted, never "0/N failed".
    const exitOnly = await runBridge({ tasks: ["T500"], links, runCleo: run, git, report: async () => ({ ...report, passed: false, reason: "bun test exited 1; 1 of 2 selected files did not report (boom.test.ts)" }) })
    expect(exitOnly[0]!.blocker).toContain("did not pass (bun test exited 1; 1 of 2 selected files did not report (boom.test.ts))")
    expect(exitOnly[0]!.blocker).not.toContain("0/1 failed")
    expect(sha256Hex("{}")).toHaveLength(64)
  })

  // T171 — one evidence write per (task, gate), and no closure without proof.

  test("a gate CLEO already proves (with its ACs mapped) is REUSED, never rewritten", async () => {
    const plan = planEvidence({
      task: "T171",
      acs: [],
      acsByGate: { implemented: ["AC1"], testsPassed: ["AC2"], qaPassed: ["AC3"] },
      provenGates: ["implemented", "qaPassed"],
      mappedAcs: ["AC1", "AC3"],
      changeSet: { commit: "abc", files: ["src/a.ts", "test/a.test.ts"], testFiles: ["test/a.test.ts"] },
      reportPath: "r.json",
    })
    expect(plan.reused).toEqual(["implemented", "qaPassed"])
    expect(plan.steps.map((s) => s.gate)).toEqual(["testsPassed"])
    const calls: string[][] = []
    const run: CleoRun = async (argv) => {
      calls.push(argv)
      return { stdout: '{"success":true}', exit: 0 }
    }
    const outcome = await executePlan(plan, run)
    expect(outcome.completed).toBe(true)
    expect(outcome.reused).toEqual(["implemented", "qaPassed"])
    // exactly one gate write for this task, then complete
    expect(calls.map((c) => [c[0]!, c[3] ?? ""])).toEqual([["verify", "testsPassed"], ["complete", ""]])
  })

  test("a proven gate whose AC is NOT mapped is written again, so the satisfies link is not lost", () => {
    const plan = planEvidence({
      task: "T171",
      acs: ["AC2"],
      acsByGate: { testsPassed: ["AC2"] },
      provenGates: ["testsPassed"],
      mappedAcs: [],
      changeSet: { commit: "abc", files: ["test/a.test.ts"], testFiles: ["test/a.test.ts"] },
      reportPath: "r.json",
    })
    expect(plan.reused).toEqual([])
    expect(plan.steps.map((s) => s.gate)).toEqual(["testsPassed"])
    expect(plan.steps[0]!.argv.join(" ")).toContain("satisfies:T171#AC2")
  })

  test("the same AC cited by several criteria is written once", () => {
    const map = acsByGateFromProves(
      [
        { check: { kind: "command", run: "bun test test/a.test.ts" }, proves: ["T171#AC2", "T171#AC2"] },
        { check: { kind: "command", run: "bun test test/b.test.ts" }, proves: ["T171#AC2", "T171#AC3"] },
      ],
      "T171",
    )
    expect(map).toEqual({ testsPassed: ["AC2", "AC3"] })
  })

  test("the same evidence applied to several tasks is written once PER TASK, never deduped across them", async () => {
    const calls: string[][] = []
    const run: CleoRun = async (argv) => {
      calls.push(argv)
      return { stdout: '{"success":true}', exit: 0 }
    }
    const changeSet = { commit: "abc", files: ["src/a.ts"], testFiles: [] }
    for (const task of ["T911", "T912"]) {
      const plan = planEvidence({ task, acs: ["AC1"], acsByGate: { implemented: ["AC1"] }, changeSet })
      const outcome = await executePlan(plan, run)
      expect(outcome.completed).toBe(true)
    }
    const writes = calls.filter((c) => c[0] === "verify")
    expect(writes).toHaveLength(2)
    expect(writes[0]!.join(" ")).toContain("satisfies:T911#AC1")
    expect(writes[1]!.join(" ")).toContain("satisfies:T912#AC1")
  })

  test("no evidence atom at all ⇒ the task is refused, `complete` never runs", async () => {
    const plan = planEvidence({ task: "T171", acs: [] })
    expect(plan.steps).toEqual([])
    expect(plan.reused).toEqual([])
    const calls: string[][] = []
    const run: CleoRun = async (argv) => {
      calls.push(argv)
      return { stdout: '{"success":true}', exit: 0 }
    }
    const outcome = await executePlan(plan, run)
    expect(outcome.completed).toBe(false)
    expect(outcome.blocker).toContain("refusing to close a task without proof")
    expect(calls).toEqual([])
  })

  test("runBridge reads CLEO's gate state from `done --plan` and does not duplicate a proven gate", async () => {
    const calls: string[][] = []
    const run: CleoRun = async (argv) => {
      calls.push(argv)
      if (argv[0] === "done")
        return {
          stdout: JSON.stringify({
            data: {
              gates: [
                { gate: "implemented", required: true, passed: true },
                { gate: "testsPassed", required: true, passed: false },
                { gate: "qaPassed", required: true, passed: true },
              ],
              acMapping: [
                { alias: "AC1", mapped: true },
                { alias: "AC2", mapped: false },
                { alias: "AC3", mapped: true },
              ],
              typedGates: [],
            },
          }),
          exit: 0,
        }
      return { stdout: '{"success":true}', exit: 0 }
    }
    const git = gitOf({ "log --all --no-merges -i --grep T171 --format=%H%x00%s%x00%b%x01": "abc\0fix(T171): x\x01", "ls-files -z --full-name": "src/a.ts\0test/a.test.ts\0", "show --name-only -z --format= abc": "src/a.ts\0test/a.test.ts\0", "status --porcelain=v1 -z --untracked-files=all": "" })
    const links = new Map([["T171", { id: "T171", acs: { implemented: ["AC1"], testsPassed: ["AC2"], qaPassed: ["AC3"] } }]])
    const report = { reportPath: "r.json", reportSha256: sha256Hex("{}"), passed: true, total: 1, failed: 0 }
    const outcomes = await runBridge({ tasks: ["T171"], links, runCleo: run, git, report: async () => report })
    expect(outcomes[0]!.completed).toBe(true)
    expect(outcomes[0]!.reused).toEqual(["implemented", "qaPassed"])
    const writes = calls.filter((c) => c[0] === "verify")
    expect(writes.map((c) => c[3])).toEqual(["testsPassed"])
  })
})

// T327 AC1: bun nests a <testsuite> per describe and may write no <testsuite>
// at all. Either shape of a red run must stay red, with every case counted once.
describe("junitToVitestJson reads bun's real shapes (T327)", () => {
  const NESTED = `<testsuites name="bun test" tests="4" failures="1" skipped="2">
  <testsuite name="d.test.ts" file="d.test.ts" tests="4" failures="1" skipped="2">
    <testsuite name="A" file="d.test.ts" tests="1" failures="0" skipped="0">
      <testcase name="a1" classname="A" file="d.test.ts" />
    </testsuite>
    <testsuite name="B" file="d.test.ts" tests="1" failures="1" skipped="0">
      <testcase name="b1" classname="B" file="d.test.ts">
        <failure type="AssertionError" message="boom">boom</failure>
      </testcase>
    </testsuite>
    <testcase name="sk" classname="" file="d.test.ts">
      <skipped />
    </testcase>
    <testcase name="td" classname="" file="d.test.ts">
      <skipped message="TODO" />
    </testcase>
  </testsuite>
</testsuites>`
  const BARE = `<testsuites>
  <testcase name="one" />
  <testcase name="two"><failure message="boom">x</failure></testcase>
  <testcase name="three"><error message="crash">x</error></testcase>
</testsuites>`

  test("nested describe suites: each case counted once, skipped cases pending", () => {
    const r = junitToVitestJson(NESTED, 1)
    expect([r.numTotalTests, r.numPassedTests, r.numFailedTests, r.numPendingTests, r.success]).toEqual([4, 1, 1, 2, false])
    expect(r.testResults).toEqual([{ name: "d.test.ts", status: "failed", assertionResults: [{ status: "passed", fullName: "a1" }, { status: "failed", fullName: "b1" }] }])
  })

  test("no <testsuite> wrapper: a red run is never reported as passing", () => {
    const r = junitToVitestJson(BARE, 1)
    expect([r.numTotalTests, r.numPassedTests, r.numFailedTests, r.numPendingTests, r.success]).toEqual([3, 1, 2, 0, false])
    expect(junitToVitestJson(BARE.replace(/<failure[\s\S]*?<\/failure>|<error[\s\S]*?<\/error>/g, ""), 1).success).toBe(true)
  })
})

// T327 AC1: bun leaves a file that fails to load out of its JUnit report, so the
// XML of a red run can read green. The run's exit status decides as well.
test("scopedCleoReport: a run whose exit is red is never passed, even when its XML reads green", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocgoal-scoped-report-"))
  try {
    writeFileSync(join(root, "ok.test.ts"), `import { test } from "bun:test"\ntest("ok", () => {})\n`)
    writeFileSync(join(root, "boom.test.ts"), `throw new Error("load failure")\n`)
    const green = await scopedCleoReport(root, ["ok.test.ts"])
    expect([green?.passed, green?.total, green?.failed]).toEqual([true, 1, 0])
    const red = await scopedCleoReport(root, ["ok.test.ts", "boom.test.ts"])
    expect(red?.passed).toBe(false)
    // T329 AC2: red only by its exit, and it says so.
    expect(red?.failed).toBe(0)
    expect(red?.reason).toMatch(/^bun test exited [1-9]\d*; 1 of 2 selected files did not report \(boom\.test\.ts\)$/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// T329 AC1: a report that is not well-formed JUnit XML, or names no test case
// for the files selected, is red with its reason, never passed with 0 tests.
describe("an unreadable or empty JUnit report is red with a reason (T329)", () => {
  const GREEN = `<?xml version="1.0"?><testsuites><testsuite name="a.test.ts"><testcase name="one" file="a.test.ts" /></testsuite></testsuites>`
  test.each([
    ["", "no root element"],
    ["not xml at all", "text outside the root element"],
    ["<testsuites><testcase name=\"a\" file=\"a.test.ts\">", "<testcase> is never closed"],
    ["<testsuites><testsuite name=\"x\"></testsuites>", "</testsuites> closes <testsuite>"],
    ["<testsuites></testsuites><testsuites></testsuites>", "a second root element <testsuites>"],
    ["<html><body /></html>", "root element <html> is not <testsuites> or <testsuite>"],
    ["<testsuites><testcase name=a /></testsuites>", "attribute name in <testcase> is not quoted"],
    ["<testsuites><testcase name=\"a /></testsuites>", "unterminated value of name in <testcase>"],
    ["<testsuites><testcase name=\"a&b;\" /></testsuites>", "bad entity reference"],
    ["<testsuites><!-- cut", "unterminated comment"],
    ["<testsuites>1 < 2</testsuites>", "a '<' that starts no tag"],
  ])("%p is rejected: %s", (xml, what) => {
    expect(() => readJunit(xml, 1)).toThrow(JunitError)
    expect(() => junitToVitestJson(xml, 1)).toThrow(what)
    const { report, reason } = judgeJunit("/r", ["a.test.ts"], xml, { exit: 0 })
    expect([report.success, report.numTotalTests]).toEqual([false, 0])
    expect(reason).toStartWith("bun's JUnit report is not valid XML: ")
    expect(reason).toContain(what)
  })

  test("well-formed XML with no test case, while files were selected, is red", () => {
    const { report, reason } = judgeJunit("/r", ["a.test.ts", "b.test.ts"], '<?xml version="1.0"?>\n<testsuites name="bun test" tests="0" />\n', { exit: 0 })
    expect(report.success).toBe(false)
    expect(reason).toBe("bun's JUnit report has no test cases for the 2 selected file(s)")
  })

  test("a green report with exit 0 stays green with no reason; entities, CDATA and comments are read", () => {
    expect(judgeJunit("/r", ["./a.test.ts"], GREEN, { exit: 0 })).toEqual({ report: expect.objectContaining({ success: true, numTotalTests: 1 }) })
    const r = readJunit(`<!-- x --><testsuites><testcase name="a &amp; &quot;b&quot; &#x3c;c&#62;" file='f.test.ts'><system-out><![CDATA[<not a tag>]]></system-out></testcase><testcase name="s" file="g.test.ts"><skipped/></testcase></testsuites>`, 1)
    expect(r.report.testResults).toEqual([{ name: "f.test.ts", status: "passed", assertionResults: [{ status: "passed", fullName: 'a & "b" <c>' }] }])
    expect(r.files).toEqual(["f.test.ts", "g.test.ts"])
  })

  // T329 AC2: red only by its exit, the reason says so rather than "0/N failed".
  test("a run red only by its exit names the exit, the files that did not report, or the timeout", () => {
    expect(judgeJunit("/r", ["a.test.ts"], GREEN, { exit: 3 }).reason).toBe("bun test exited 3 with no failing test in its report")
    expect(judgeJunit("/r", ["a.test.ts", "test/b.test.ts"], GREEN, { exit: 1 }).reason).toBe("bun test exited 1; 1 of 2 selected files did not report (test/b.test.ts)")
    expect(judgeJunit("/r", ["a.test.ts"], GREEN, { exit: 143, timedOut: true }).reason).toBe("bun test timed out with no failing test in its report")
    expect(judgeJunit("/r", ["a.test.ts"], GREEN, { exit: 1, stopped: "budget" }).reason).toBe("bun test was stopped (budget) with no failing test in its report")
    expect(judgeJunit("/r", ["a.test.ts", "b.test.ts"], GREEN.replace("<testcase name=\"one\" file=\"a.test.ts\" />", '<testcase name="one" file="a.test.ts"><failure /></testcase>'), { exit: 1 }).reason).toBe("1/1 failed; 1 of 2 selected files did not report (b.test.ts)")
    const failing = GREEN.replace("<testcase name=\"one\" file=\"a.test.ts\" />", '<testcase name="one" file="a.test.ts"><failure message="x" /></testcase>')
    expect(judgeJunit("/r", ["a.test.ts"], failing, { exit: 1 }).reason).toBe("1/1 failed")
  })
})

// T329 AC2 (review of #150): bun writes no XML when no selected file loads or
// it is killed mid-run. That is a red report whose reason names the exit, the
// signal or timeout, and the files that did not report, never "no report".
test("judgeJunit: a missing report is red with the exit, the signal and the unloaded files", () => {
  expect(judgeJunit("/r", ["a.test.ts", "b.test.ts"], undefined, { exit: 1 }).reason).toBe("bun wrote no JUnit report; bun test exited 1; 2 of 2 selected files did not report (a.test.ts, b.test.ts)")
  expect(judgeJunit("/r", ["a.test.ts"], undefined, { exit: 128, signal: "SIGKILL" }).reason).toBe("bun wrote no JUnit report; bun test was killed by SIGKILL")
  expect(judgeJunit("/r", ["a.test.ts"], undefined, { exit: 137 }).reason).toBe("bun wrote no JUnit report; bun test was killed by SIGKILL (exit 137)")
  expect(judgeJunit("/r", ["a.test.ts"], undefined, { exit: 124, timedOut: true }).reason).toBe("bun wrote no JUnit report; bun test timed out")
  const missing = judgeJunit("/r", ["a.test.ts"], undefined, { exit: 0 })
  expect([missing.report.success, missing.reason]).toEqual([false, "bun wrote no JUnit report; bun test exited 0"])
})

test("judgeJunit: quoted fault text is capped at about 120 characters", () => {
  const { reason } = judgeJunit("/r", ["a.test.ts"], `<${"x".repeat(300_000)} />`, { exit: 0 })
  expect(reason).toStartWith("bun's JUnit report is not valid XML: root element <xxx")
  expect(reason!.length).toBeLessThan(220)
  const many = Array.from({ length: 50 }, (_, i) => `test/a-long-directory-name/file-${i}.test.ts`)
  expect(judgeJunit("/r", many, undefined, { exit: 1 }).reason!.length).toBeLessThan(220)
})

// T329 (review of #150): a test file the change deleted is not run. With only
// deleted files there is no report (CLEO's testsPassed proof can be reused).
test("scopedCleoReport: a deleted test file is not run; deleted-only means no report", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocgoal-scoped-deleted-"))
  try {
    writeFileSync(join(root, "ok.test.ts"), `import { test } from "bun:test"\ntest("ok", () => {})\n`)
    expect(await scopedCleoReport(root, ["gone.test.ts"])).toBeUndefined()
    const mixed = await scopedCleoReport(root, ["ok.test.ts", "gone.test.ts"])
    expect([mixed?.passed, mixed?.total, mixed?.reason]).toEqual([true, 1, undefined])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("runBridge: with no scoped report, CLEO's held testsPassed proof is reused", async () => {
  const run: CleoRun = async (argv) => {
    if (argv[0] === "done") return { stdout: JSON.stringify({ data: { acMapping: [{ alias: "AC1", mapped: true }], gates: [{ gate: "testsPassed", passed: true }], typedGates: [] } }), exit: 0 }
    return { stdout: '{"success":true}', exit: 0 }
  }
  const git = gitOf({ "log --all --no-merges -i --grep T501 --format=%H%x00%s%x00%b%x01": "abc\0fix(T501): x\x01", "show --name-only -z --format= abc": "test/gone.test.ts\0", "status --porcelain=v1 -z --untracked-files=all": "" })
  const links = new Map([["T501", { id: "T501", acs: { testsPassed: ["AC1"] } }]])
  const [outcome] = await runBridge({ tasks: ["T501"], links, runCleo: run, git, report: (files) => scopedCleoReport(mkdtempSync(join(tmpdir(), "ocgoal-gone-")), files) })
  expect(outcome!.blocker).toBeUndefined()
  expect(outcome!.reused).toEqual(["testsPassed"])
  expect(outcome!.completed).toBe(true)
})

test("scopedCleoReport: a single file that throws on load, and a killed bun, are red with a reason", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocgoal-scoped-noxml-"))
  try {
    writeFileSync(join(root, "boom.test.ts"), `throw new Error("load failure")\n`)
    writeFileSync(join(root, "kill.test.ts"), `import { test } from "bun:test"\ntest("killed", () => { process.kill(process.pid, "SIGKILL") })\n`)
    const boom = await scopedCleoReport(root, ["boom.test.ts"])
    expect([boom?.passed, boom?.total, boom?.failed]).toEqual([false, 0, 0])
    // T333: the sentinel beside it still reports, so bun writes XML and the file is named as not reporting.
    expect(boom?.reason).toMatch(/^bun test exited [1-9]\d*; 1 of 1 selected files did not report \(boom\.test\.ts\)$/)
    // T329: a file that exits early did load; it is worded as not reporting.
    writeFileSync(join(root, "exit.test.ts"), `import { test } from "bun:test"\ntest("exits", () => { process.exit(3) })\n`)
    const early = await scopedCleoReport(root, ["exit.test.ts"])
    expect(early?.passed).toBe(false)
    expect(early?.reason).toMatch(/bun test exited 3/)
    expect(early?.reason).not.toContain("did not load")
    const killed = await scopedCleoReport(root, ["kill.test.ts"])
    expect([killed?.passed, killed?.total]).toEqual([false, 0])
    expect(killed?.reason).toMatch(/^bun wrote no JUnit report; bun test was killed by SIGKILL/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// T329 AC3: one linear scan. 10,000 cases in one file took about 2.6 s before
// (a copied array per case and a backwards search per case); the bound is 200 ms.
test("readJunit parses a 10,000-case report in under 200 ms", () => {
  const cases: string[] = []
  for (let c = 0; c < 10_000; c++)
    cases.push(c % 50 === 7 ? `<testcase name="case ${c} &amp; more" file="test/big.test.ts" time="0.001"><failure type="AssertionError" message="boom">expected 1 &lt; 2</failure></testcase>` : c % 33 === 0 ? `<testcase name="case ${c}" file="test/big.test.ts"><skipped /></testcase>` : `<testcase name="case ${c}" file="test/big.test.ts" time="0.001" />`)
  const xml = `<?xml version="1.0"?>\n<testsuites name="bun test">\n<testsuite name="test/big.test.ts" file="test/big.test.ts">\n${cases.join("\n")}\n</testsuite>\n</testsuites>\n`
  readJunit(xml, 1) // warm up
  const times: number[] = []
  let report = readJunit(xml, 1).report
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now()
    report = readJunit(xml, 1).report
    times.push(performance.now() - t0)
  }
  expect([report.numTotalTests, report.numFailedTests, report.numPendingTests]).toEqual([10_000, 200, 298])
  expect(Math.min(...times)).toBeLessThan(200)
})

// T331: a staged, uncommitted rename is read as its new path, never "a -> b".
const renameRepo = (files: Record<string, string>) => {
  const root = mkdtempSync(join(tmpdir(), "ocgoal-rename-"))
  const sh = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" })
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`)
  }
  sh("init", "-q")
  for (const [name, body] of Object.entries(files)) writeFileSync(join(root, name), body)
  sh("add", "-A")
  sh("commit", "-q", "-m", "test(T502): add the test")
  return { root, sh, git: (args: string[]) => gitText(root, args) }
}
const FAILING = `import { expect, test } from "bun:test"\ntest("fails", () => { expect(1).toBe(2) })\n`

describe("deriveChangeSet reads staged renames by their new name (T331)", () => {
  test("statusPaths: a rename or copy yields its new name, and its old name is skipped", () => {
    expect(statusPaths("R  b.test.ts\0a.test.ts\0 M src/x.ts\0C  c d.test.ts\0e -> f.test.ts\0?? new.test.ts\0")).toEqual(["b.test.ts", "src/x.ts", "c d.test.ts", "new.test.ts"])
    expect(statusPaths("")).toEqual([])
  })

  test("a staged rename selects the new path", async () => {
    const { root, sh, git } = renameRepo({ "a.test.ts": FAILING })
    try {
      sh("mv", "a.test.ts", "b.test.ts")
      expect((await deriveChangeSet("T502", git)).testFiles).toEqual(["b.test.ts"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("a rename with a space and an arrow in the path selects the new path", async () => {
    const { root, sh, git } = renameRepo({ "old name.test.ts": FAILING })
    try {
      sh("mv", "old name.test.ts", "new -> name.test.ts")
      expect((await deriveChangeSet("T502", git)).testFiles).toEqual(["new -> name.test.ts"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("runBridge: a held testsPassed proof does not complete a task whose renamed test fails", async () => {
    const { root, sh, git } = renameRepo({ "a.test.ts": FAILING })
    try {
      sh("mv", "a.test.ts", "b.test.ts")
      const run: CleoRun = async (argv) => {
        if (argv[0] === "done") return { stdout: JSON.stringify({ data: { acMapping: [{ alias: "AC1", mapped: true }], gates: [{ gate: "testsPassed", passed: true }], typedGates: [] } }), exit: 0 }
        return { stdout: '{"success":true}', exit: 0 }
      }
      const links = new Map([["T502", { id: "T502", acs: { testsPassed: ["AC1"] } }]])
      const [outcome] = await runBridge({ tasks: ["T502"], links, runCleo: run, git, report: (files) => scopedCleoReport(root, files) })
      expect(outcome!.completed).toBe(false)
      expect(outcome!.blocker).toContain("refusing to record testsPassed evidence on a red run")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// T332: a test in a wholly untracked directory, and a committed test whose name git would quote, are selected.
describe("deriveChangeSet sees untracked directories and quoted names (T332)", () => {
  const heldProof: CleoRun = async (argv) => {
    if (argv[0] === "done") return { stdout: JSON.stringify({ data: { acMapping: [{ alias: "AC1", mapped: true }], gates: [{ gate: "testsPassed", passed: true }], typedGates: [] } }), exit: 0 }
    return { stdout: '{"success":true}', exit: 0 }
  }
  const links = new Map([["T502", { id: "T502", acs: { testsPassed: ["AC1"] } }]])

  test("a test file in a wholly untracked new directory is selected", async () => {
    const { root, git } = renameRepo({ "a.ts": "export {}\n" })
    try {
      mkdirSync(join(root, "newdir", "deep"), { recursive: true })
      writeFileSync(join(root, "newdir", "deep", "x.test.ts"), FAILING)
      expect((await deriveChangeSet("T502", git)).testFiles).toEqual(["newdir/deep/x.test.ts"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("runBridge: a failing test in an untracked new directory blocks a task with a held proof", async () => {
    const { root, git } = renameRepo({ "a.ts": "export {}\n" })
    try {
      mkdirSync(join(root, "newdir"))
      writeFileSync(join(root, "newdir", "x.test.ts"), FAILING)
      const [outcome] = await runBridge({ tasks: ["T502"], links, runCleo: heldProof, git, report: (files) => scopedCleoReport(root, files) })
      expect(outcome!.completed).toBe(false)
      expect(outcome!.blocker).toContain("refusing to record testsPassed evidence on a red run")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("a committed test file with a tab and a quote in its name is selected", async () => {
    const name = 'tab\there "q".test.ts'
    const { root, git } = renameRepo({ [name]: FAILING })
    try {
      const change = await deriveChangeSet("T502", git)
      expect([change.files, change.testFiles]).toEqual([[name], [name]])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("runBridge: a failing committed test with a tab in its name blocks a task with a held proof", async () => {
    const { root, git } = renameRepo({ "tab\there.test.ts": FAILING })
    try {
      const [outcome] = await runBridge({ tasks: ["T502"], links, runCleo: heldProof, git, report: (files) => scopedCleoReport(root, files) })
      expect(outcome!.completed).toBe(false)
      expect(outcome!.blocker).toContain("refusing to record testsPassed evidence on a red run")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// T333: the task's own non-merge commits, all of them; a merge that names the task is not one.
describe("deriveChangeSet reads every commit of the task's own, never a merge (T333)", () => {
  const PASSING = `import { test } from "bun:test"\ntest("ok", () => {})\n`
  const heldProof: CleoRun = async (argv) => {
    if (argv[0] === "done") return { stdout: JSON.stringify({ data: { acMapping: [{ alias: "AC1", mapped: true }], gates: [{ gate: "testsPassed", passed: true }], typedGates: [] } }), exit: 0 }
    return { stdout: '{"success":true}', exit: 0 }
  }
  const links = new Map([["T600", { id: "T600", acs: { testsPassed: ["AC1"] } }]])
  /** main; task/T600 adds a failing test, then edits src only; main moves; a PR merge names T600. */
  const mergedRepo = () => {
    const { root, sh, git } = renameRepo({ "base.ts": "export {}\n" })
    sh("checkout", "-q", "-b", "task/T600")
    writeFileSync(join(root, "a.test.ts"), FAILING)
    sh("add", "-A")
    sh("commit", "-q", "-m", "test(T600): add the test")
    writeFileSync(join(root, "src.ts"), "export const x = 1\n")
    sh("add", "-A")
    sh("commit", "-q", "-m", "feat(t600): the code")
    writeFileSync(join(root, "untagged.ts"), "export {}\n")
    sh("add", "-A")
    sh("commit", "-q", "-m", "chore: no id, but on the task's branch")
    sh("checkout", "-q", "-")
    writeFileSync(join(root, "other.test.ts"), PASSING)
    writeFileSync(join(root, "six.ts"), "export {}\n")
    sh("add", "-A")
    sh("commit", "-q", "-m", "fix(T6000): another task; T60 too")
    sh("merge", "-q", "--no-ff", "-m", "Merge pull request #9 from owner/task/T600\n\nT600", "task/T600")
    return { root, sh, git }
  }

  test("every own commit is selected, a merge naming the task is not, and T6000 is not T600", async () => {
    const { root, git } = mergedRepo()
    try {
      const head = (await git(["rev-parse", "HEAD"])).trim()
      const commits = await taskCommits("T600", git)
      expect(commits).not.toContain(head)
      expect(commits).toHaveLength(3)
      const change = await deriveChangeSet("T600", git)
      expect(change.commit).not.toBe(head)
      expect(change.files.sort()).toEqual(["a.test.ts", "src.ts", "untagged.ts"])
      expect(change.testFiles).toEqual(["a.test.ts"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("runBridge: after a merge that names the task, its failing test blocks a task with a held proof", async () => {
    const { root, git } = mergedRepo()
    try {
      const [outcome] = await runBridge({ tasks: ["T600"], links, runCleo: heldProof, git, report: (files) => scopedCleoReport(root, files) })
      expect(outcome!.completed).toBe(false)
      expect(outcome!.blocker).toContain("refusing to record testsPassed evidence on a red run")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// T333 AC2: a selection too long for one command line runs in batches, never E2BIG.
describe("a huge test selection is batched (T333)", () => {
  test("testBatches: 20,000 long paths are cut under the limit, every one once, in order", () => {
    const args = Array.from({ length: 20_000 }, (_, i) => `'test/a-fairly-long-directory-name-for-the-argument-list/file-${i}.test.ts'`)
    const batches = testBatches(args, 64 * 1024)
    expect(batches.length).toBeGreaterThan(1)
    expect(batches.flat()).toEqual(args.map((_, i) => i))
    for (const b of batches) expect(b.map((i) => args[i]!.length + 1).reduce((n, x) => n + x, 0)).toBeLessThanOrEqual(64 * 1024)
    expect(testBatches(["x".repeat(10)], 4)).toEqual([[0]])
  })

  test("mergeJudged sums the batches and names each red one", () => {
    const r = (total: number, failed: number) => ({ numTotalTests: total, numPassedTests: total - failed, numFailedTests: failed, numPendingTests: 0, success: !failed, startTime: 1, testResults: [] })
    expect(mergeJudged([{ report: r(2, 0) }, { report: r(3, 1), reason: "1/3 failed" }])).toEqual({ report: { ...r(5, 1), success: false }, reason: "batch 2 of 2: 1/3 failed" })
  })

  test("scopedCleoReport: a long selection runs in batches; one failing file makes the whole report red", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocgoal-batches-"))
    try {
      const dir = "d".repeat(200)
      mkdirSync(join(root, dir))
      const files = Array.from({ length: 1000 }, (_, i) => `${dir}/f${i}.test.ts`)
      for (const f of files) writeFileSync(join(root, f), `import { test } from "bun:test"\ntest("ok", () => {})\n`)
      writeFileSync(join(root, files[999]!), FAILING)
      // About 210 KB of file names: past Linux's 128 KiB limit on one argument.
      const report = await scopedCleoReport(root, files)
      expect([report?.passed, report?.total, report?.failed]).toEqual([false, 1000, 1])
      expect(report?.reason).toMatch(/^batch \d+ of \d+: 1\/\d+ failed$/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// Review of #154: gone paths stay out of files:, a body mention is not the task's,
// an empty batch is not red, and a name in one batch never matches another's path.
describe("review of #154 (T333)", () => {
  const PASSING = `import { test } from "bun:test"\ntest("ok", () => {})\n`

  test("a path a later commit renamed or deleted is left out of files: and the selection", async () => {
    const { root, sh, git } = renameRepo({ "keep.ts": "export {}\n" })
    try {
      writeFileSync(join(root, "old.ts"), "export const a = 1\n")
      writeFileSync(join(root, "gone.test.ts"), PASSING)
      sh("add", "-A")
      sh("commit", "-q", "-m", "feat(T700): add")
      sh("mv", "old.ts", "new.ts")
      sh("rm", "-q", "gone.test.ts")
      sh("commit", "-q", "-m", "refactor(T700): rename and drop")
      expect(await deriveChangeSet("T700", git)).toMatchObject({ files: ["new.ts"], testFiles: [] })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("a commit for another task that only mentions the id in its body is not the task's; a Closes: trailer is", async () => {
    const { root, sh, git } = renameRepo({ "keep.ts": "export {}\n" })
    try {
      const commit = (file: string, message: string) => {
        writeFileSync(join(root, file), "export {}\n")
        sh("add", "-A")
        sh("commit", "-q", "-m", message)
        return Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root }).stdout.toString().trim()
      }
      const own = commit("own.ts", "fix(T214): the task's own")
      commit("other.ts", "fix(T278): another task\n\nFollows up the T214 review.")
      const closes = commit("closes.ts", "chore: tidy\n\nCloses: T214 AC1")
      expect(await taskCommits("T214", git)).toEqual([closes, own])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("scopedCleoReport: a batch of files with no test cases is green beside a passing batch, red when all are", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocgoal-empty-batch-"))
    try {
      writeFileSync(join(root, "ok.test.ts"), PASSING)
      writeFileSync(join(root, "none.test.ts"), "export const x = 1\n")
      writeFileSync(join(root, "none2.test.ts"), "export const y = 1\n")
      const mixed = await scopedCleoReport(root, ["ok.test.ts", "none.test.ts"], 1)
      expect([mixed?.passed, mixed?.total, mixed?.reason]).toEqual([true, 1, undefined])
      // The sentinel's own case is subtracted and never reaches the report.
      expect(readFileSync(join(root, mixed!.reportPath), "utf8")).not.toContain("ocgoal-sentinel")
      const empty = await scopedCleoReport(root, ["none.test.ts", "none2.test.ts"], 1)
      expect(empty?.passed).toBe(false)
      expect(empty?.reason).toBe("bun's JUnit report has no test cases for the selected file(s) in any of 2 batches")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("scopedCleoReport: a file name that ends another batch's path is run once", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocgoal-suffix-batch-"))
    try {
      mkdirSync(join(root, "sub"))
      writeFileSync(join(root, "x.test.ts"), PASSING)
      writeFileSync(join(root, "sub", "x.test.ts"), PASSING)
      const report = await scopedCleoReport(root, ["sub/x.test.ts", "x.test.ts"], 1)
      expect([report?.passed, report?.total]).toEqual([true, 2])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// Round 3 of #154: a missing report is red unless bun says it ran 0 tests, and
// GitHub's squash bodies and colon-less trailers name the task.
describe("review of #154, round 3 (T333)", () => {
  test("scopedCleoReport: a batch with a failing test and a process.exit(0) test is red, not empty", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocgoal-exit0-batch-"))
    try {
      writeFileSync(join(root, "fail.test.ts"), FAILING)
      writeFileSync(join(root, "exit.test.ts"), `import { test } from "bun:test"\ntest("exits", () => { process.exit(0) })\n`)
      writeFileSync(join(root, "ok.test.ts"), `import { test } from "bun:test"\ntest("ok", () => {})\n`)
      // 40 characters: './fail.test.ts' and './exit.test.ts' share a batch, ok.test.ts gets its own.
      const report = await scopedCleoReport(root, ["fail.test.ts", "exit.test.ts", "ok.test.ts"], 40)
      expect(report?.passed).toBe(false)
      expect(report?.reason).toStartWith("batch 1 of 2: bun wrote no JUnit report; bun test exited 0")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("scopedCleoReport: a file that prints bun's \"Ran 0 tests\" line and exits 0 does not hide a failing test in its batch", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocgoal-spoof-batch-"))
    try {
      writeFileSync(join(root, "fail.test.ts"), FAILING)
      writeFileSync(join(root, "spoof.test.ts"), `console.log("Ran 0 tests across 1 file.")\nprocess.exit(0)\n`)
      writeFileSync(join(root, "ok.test.ts"), `import { test } from "bun:test"\ntest("ok", () => {})\n`)
      // 40 characters: './spoof.test.ts' and './fail.test.ts' share a batch, ok.test.ts gets its own.
      const report = await scopedCleoReport(root, ["spoof.test.ts", "fail.test.ts", "ok.test.ts"], 40)
      expect(report?.passed).toBe(false)
      expect(report?.reason).toStartWith("batch 1 of 2:")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("namesTask: subject-shaped body lines and Closes/Refs/Fixes trailers, never prose", () => {
    for (const line of ["* fix(T900): one", "- test(T900): two", "feat(T899,T900)!: both", "T900: fix it", "Closes T900", "Closes: T900 AC1,AC2", "Refs T900", "fixes: T899, T900", "Closes: T899 AC1, AC2, T900 AC3", "Fixes #12, T900"])
      expect([line, namesTask(line, "T900")]).toEqual([line, true])
    for (const line of ["Follows up the T900 review.", "* note that T900 was slow", "fix(T9000): no", "fix(T90): no", "Closes T9000", "Fixes a bug found while reviewing T900.", "Refs the T900 review"])
      expect([line, namesTask(line, "T900")]).toEqual([line, false])
  })

  test("taskCommits: GitHub's squash bullets and colon-less trailers count; a prose mention does not", async () => {
    const { root, sh, git } = renameRepo({ "keep.ts": "export {}\n" })
    try {
      const commit = (file: string, message: string) => {
        writeFileSync(join(root, file), "export {}\n")
        sh("add", "-A")
        sh("commit", "-q", "-m", message)
        return Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root }).stdout.toString().trim()
      }
      const squash = commit("a.ts", "Read the task's own commits (#154)\n\n* fix(T214): the change\n\n* test(T214): the test")
      const dash = commit("b.ts", "Tidy up\n\n- T214: the change")
      const closes = commit("c.ts", "Tidy more\n\nCloses T214")
      const fixes = commit("d.ts", "Tidy again\n\nFixes: T214 AC2")
      commit("e.ts", "fix(T278): another task\n\nFollows up the T214 review.")
      commit("f.ts", "chore: notes\n\n* note that T214 was slow")
      expect(await taskCommits("T214", git)).toEqual([fixes, closes, dash, squash])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
