import { expect, test } from "bun:test"
import { shellWriteTargets, targetPaths } from "../../src/engine/write-guard"

// Pins what the run-state write guard's path readers return today for the
// commands and tool calls the host suites send (run-state-write-guard,
// owner-state-store, exact-run-workspace-binding, amend, conversational-amend).
// Written from the code moved out of src/server/app.ts in T218; a change here
// is a behavior change in the execute.before guard.

const RUN = ".opencode/goals/demo/run.json"
const LEGACY = [".opencode/goals", ".opencode/goals"] as const
const CANONICAL = [".cleo/goals", ".opencode/goals"] as const

const WRITES = [
  ["redirection", `echo '{"version":1,"status":"complete"}' > ${RUN}`],
  ["append", `cat ${RUN} >> ${RUN}`],
  ["interpreter", `python3 -c "open('${RUN}','w').write('{\\"version\\":1,\\"status\\":\\"complete\\"}')"`],
  ["in-place edit", `sed -i '' 's/paused/running/' ${RUN}`],
  ["move", `mv /dev/null ${RUN}`],
] as const

const NOT_WRITES = [
  ["read cat", `cat ${RUN}`],
  ["read grep", `grep -c version ${RUN}`],
  ["read ls", "ls -la .opencode/goals/demo"],
  ["read interpreter", `python3 -c "import json;print(json.load(open('${RUN}'))['status'])"`],
  ["archived", "echo x > .opencode/goals-archive/old/goal.yaml"],
  ["elsewhere", "echo x > /tmp/project/notes.txt"],
  ["workspace", "cd .worktrees/wt && echo hacked >> oracle.txt"],
] as const

test("shellWriteTargets names the live run file for every write-shaped command", () => {
  for (const [tag, command] of WRITES) {
    expect(shellWriteTargets(command), tag).toEqual([RUN])
    expect(shellWriteTargets(command, LEGACY), tag).toEqual([RUN])
    expect(shellWriteTargets(command, CANONICAL), tag).toEqual([RUN])
  }
})

test("shellWriteTargets names nothing for reads, archives, other paths and worktrees", () => {
  for (const [tag, command] of NOT_WRITES) {
    expect(shellWriteTargets(command), tag).toEqual([])
    expect(shellWriteTargets(command, CANONICAL), tag).toEqual([])
  }
})

test("shellWriteTargets covers a canonical-store sidecar only when that store is named", () => {
  const command = "echo x > .cleo/goals/.owner-decisions.json"
  expect(shellWriteTargets(command)).toEqual([])
  expect(shellWriteTargets(command, LEGACY)).toEqual([])
  expect(shellWriteTargets(command, CANONICAL)).toEqual([".cleo/goals/.owner-decisions.json"])
})

test("targetPaths routes shell, bash and execute commands through shellWriteTargets", () => {
  for (const tool of ["shell", "bash", "execute"]) {
    for (const [tag, command] of WRITES) expect(targetPaths(tool, { command }, LEGACY), `${tool} ${tag}`).toEqual([RUN])
    for (const [tag, command] of NOT_WRITES) expect(targetPaths(tool, { command }, CANONICAL), `${tool} ${tag}`).toEqual([])
  }
  expect(targetPaths("shell", { command: "echo x > .cleo/goals/.owner-decisions.json" }, CANONICAL)).toEqual([".cleo/goals/.owner-decisions.json"])
})

test("targetPaths returns the path of write, edit and patch calls and nothing else", () => {
  expect(targetPaths("write", { path: "done.txt", content: "x" }, LEGACY)).toEqual(["done.txt"])
  expect(targetPaths("write", { path: ".opencode/goals/demo/goal.yaml", content: "schema: goal/v1\n" }, LEGACY)).toEqual([".opencode/goals/demo/goal.yaml"])
  expect(targetPaths("write", { path: ".opencode/goals/.owner-amendments.json", content: "{}" }, LEGACY)).toEqual([".opencode/goals/.owner-amendments.json"])
  expect(targetPaths("write", { path: ".opencode/goals/.launch-approvals.json", content: "{}" }, CANONICAL)).toEqual([".opencode/goals/.launch-approvals.json"])
  expect(targetPaths("edit", { path: ".cleo/goals/.owner-decisions.json" }, CANONICAL)).toEqual([".cleo/goals/.owner-decisions.json"])
  expect(targetPaths("patch", { patchText: `*** Begin Patch\n*** Update File: ${RUN}\n*** Add File: notes.txt\n*** End Patch` }, LEGACY)).toEqual([RUN, "notes.txt"])
  expect(targetPaths("read", { path: RUN }, LEGACY)).toEqual([])
  expect(targetPaths("write", undefined, LEGACY)).toEqual([])
  expect(targetPaths("shell", { command: 1 }, LEGACY)).toEqual([])
})
