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

// T247: targets read as the shell runs the command (quotes spliced, cd followed, VAR= substituted).
const LEDGER = ".opencode/goals/demo/ledger.jsonl"
const RESOLVED_WRITES = [
  ["cd then relative", "cd .opencode/goals/demo && echo x >> ledger.jsonl", [LEDGER]],
  ["cd in steps", "cd .opencode; cd goals/demo; echo x > ledger.jsonl", [LEDGER]],
  ["cd .. back in", "cd .opencode/goals-archive && echo x > ../goals/demo/ledger.jsonl", [LEDGER]],
  ["variable", "d=.opencode/goals; echo x >> $d/demo/ledger.jsonl", [LEDGER]],
  ["braced variable", 'd=".opencode/goals/demo"; tee -a "${d}/ledger.jsonl" < /dev/null', [LEDGER]],
  ["quote splicing", "dd of=.opencode/goa''ls/demo/ledger.jsonl if=/dev/null", [LEDGER]],
  ["quote splicing redirect", "echo x >> .opencode/\"goals\"/demo/ledger.jsonl", [LEDGER]],
  ["rm of the store", "rm -rf .opencode/goals", [".opencode/goals"]],
  ["workdir", { command: "echo x >> demo/ledger.jsonl", workdir: ".opencode/goals" }, [LEDGER]],
  ["cd - back into the store", "cd .opencode/goals/demo; cd -; cd -; echo x > ledger.jsonl", [LEDGER]],
  ["popd back into the store", "pushd .opencode/goals/demo; pushd /tmp; popd; echo x > ledger.jsonl", [LEDGER]],
  ["cd after if/then", "if true; then cd .opencode/goals/demo; echo x > zz.txt; fi", [".opencode/goals/demo/zz.txt"]],
  ["cd in a brace group", "{ cd .opencode/goals/demo; echo x > run.json; }", [RUN]],
  ["rm in a for loop", "for f in a; do rm -rf .opencode/goals; done", [".opencode/goals"]],
  ["while body", "while false; do echo x > .opencode/goals/demo/ledger.jsonl; done", [LEDGER]],
  ["cp -t", "cp -t .opencode/goals/demo notes.txt", [".opencode/goals/demo"]],
  ["mv -t", "mv -t .opencode/goals/demo notes.txt", [".opencode/goals/demo"]],
  ["install --target-directory", "install --target-directory=.opencode/goals/demo notes.txt", [".opencode/goals/demo"]],
  ["rsync's destination is its last operand (-t keeps times)", "rsync -avt /tmp/x/ .opencode/goals/demo", [".opencode/goals/demo"]],
  ["ln -t", "ln -st .opencode/goals/demo /tmp/x", [".opencode/goals/demo"]],
  ["arithmetic shift is no heredoc", "x=$((1<<2))\ncd .opencode/goals/demo && echo x >> ledger.jsonl", [LEDGER]],
  ["arithmetic command", "(( y = 1 << 2 )); echo x >> .opencode/goals/demo/ledger.jsonl", [LEDGER]],
  ["apostrophe in a comment", "# don't stop\ncd .opencode/goals/demo && echo x >> ledger.jsonl", [LEDGER]],
  ["apostrophe in a heredoc body", "cat > /tmp/n <<EOF\nit's a note\nEOF\ncd .opencode/goals/demo && echo x >> ledger.jsonl", [LEDGER]],
  ["a line that cannot be read", "echo it's\ncd .opencode/goals/demo && echo x >> ledger.jsonl", [LEDGER]],
] as const

const UNRESOLVED_WRITES = [
  ["substituted cd", 'cd "$(git rev-parse --show-toplevel)/.opencode/goals/demo" && echo x >> ledger.jsonl'],
  ["unquoted substituted cd", "cd $(dirname .opencode/goals/demo/run.json) && echo x >> ledger.jsonl"],
  ["substituted variable", "d=$(echo .opencode/goals); echo x >> $d/demo/ledger.jsonl"],
  ["a line that cannot be read, naming the store", "echo it's .opencode/goals\necho done"],
  ["the store behind a substituted variable", "root=$(git rev-parse --show-toplevel); echo x > $root/.opencode/goals/demo/zz1"],
  ["the store behind an environment variable", "echo x > $PWD/.opencode/goals/demo/zz2"],
] as const

const STILL_PASS = [
  ["cd elsewhere", "cd /tmp && echo x > notes.txt"],
  ["cd into a worktree", "cd .worktrees/wt && echo x >> ledger.jsonl"],
  ["echo to /tmp", "echo hello > /tmp/out.txt"],
  ["git", "git add -A && git commit -m 'note .opencode/goals/demo' && git log -- .opencode/goals/demo/ledger.jsonl"],
  ["read the ledger", `cat ${LEDGER}`],
  ["read after cd", "cd .opencode/goals/demo && cat ledger.jsonl | wc -l > /tmp/count"],
  ["variable elsewhere", "d=/tmp/work; mkdir -p $d && echo x > $d/a"],
  ["unknown variable not naming a store", "echo x > $TMPDIR/out.txt"],
  ["subshell cd ends", "(cd .opencode/goals/demo && cat ledger.jsonl); echo x > notes.txt"],
  ["unknown variable after cd into the store", "cd .opencode/goals/demo && cat run.json > $TMPDIR/a"],
  ["cd - out of the store", "cd .opencode/goals/demo && cat run.json; cd - >/dev/null; echo x > notes"],
  ["popd out of the store", "pushd .opencode/goals/demo && cat run.json; popd; echo x > notes"],
  ["substituted variable as a prefix", "tmp=$(mktemp -d); mkdir -p $tmp/.opencode/goals/demo && echo x > \"$tmp/.opencode/goals/demo/run.json\""],
  ["heredoc note naming such commands", "cat > /tmp/note.md <<'EOF'\ncd .opencode/goals/demo\necho x > ledger.jsonl\nrm -rf .opencode/goals\nEOF"],
  ["comment naming such commands", "echo ok # then cd .opencode/goals/demo && echo x > ledger.jsonl"],
  ["rsync -rt reading the store", "rsync -rt .opencode/goals/ /tmp/b/"],
  ["a temporary directory prefix", "echo x > $TMPDIR/.opencode/goals/demo/zz && echo y > $TMP/a"],
  ["cd out of the store by substitution", 'cd .opencode/goals/demo && cat run.json; cd "$(git rev-parse --show-toplevel)" && echo x > notes'],
  ["cd out of the store by $HOME", "cd .opencode/goals/demo && cat run.json; cd $HOME/x && echo x > notes"],
  ["bare cd out of the store", "cd .opencode/goals/demo && cat run.json; cd && echo x > notes"],
  ["a store made in a mktemp directory", "tmp=$(mktemp -d); cd $tmp && mkdir -p .cleo/goals .opencode/goals/demo"],
] as const

test("T247: cd-relative, variable and quote-spliced writes into a goal store are named", () => {
  for (const [tag, call, expected] of RESOLVED_WRITES) {
    const input = typeof call === "string" ? { command: call } : call
    expect(targetPaths("shell", input, LEGACY), tag).toEqual([...expected])
    expect(targetPaths("shell", input, CANONICAL), tag).toEqual([...expected])
  }
  expect(shellWriteTargets("cd .cleo/goals/demo && echo x >> ledger.jsonl", CANONICAL)).toEqual([".cleo/goals/demo/ledger.jsonl"])
})

test("T247: a write target that cannot be resolved is answered with the store it spells", () => {
  for (const [tag, command] of UNRESOLVED_WRITES) expect(shellWriteTargets(command), tag).toEqual([".opencode/goals"])
  expect(shellWriteTargets('cd "$(git rev-parse --show-toplevel)" && echo x > .opencode/goals/demo/zz'), "the store spelled after a substituted cd").toContain(".opencode/goals")
  expect(shellWriteTargets("cd \"$(git rev-parse --show-toplevel)/.cleo/goals/demo\" && echo x > l", CANONICAL)).toEqual([".cleo/goals"])
})

test("T247: commands that do not write a goal store still pass", () => {
  for (const [tag, command] of STILL_PASS) {
    expect(shellWriteTargets(command), tag).toEqual([])
    expect(shellWriteTargets(command, CANONICAL), tag).toEqual([])
  }
})

test("T247: shell writes into an archive are named when the archives are covered, as storePathKind guards them for edit, write and patch", () => {
  const WITH_ARCHIVES = [".cleo/goals", ".cleo/goals-archive", ".opencode/goals", ".opencode/goals-archive"] as const
  expect(shellWriteTargets("echo x > .opencode/goals-archive/old/goal.yaml", WITH_ARCHIVES)).toEqual([".opencode/goals-archive/old/goal.yaml"])
  expect(shellWriteTargets("cd .cleo/goals-archive/old && echo x > goal.yaml", WITH_ARCHIVES)).toEqual([".cleo/goals-archive/old/goal.yaml"])
  expect(shellWriteTargets("cat .opencode/goals-archive/old/goal.yaml > /tmp/g", WITH_ARCHIVES)).toEqual([])
})

test("T247: an unresolved target is answered only with the store its spelling names, never an archive it does not name", () => {
  const ALL = [".cleo/goals", ".cleo/goals-archive", ".opencode/goals", ".opencode/goals-archive"] as const
  const ARCHIVES = [".cleo/goals-archive", ".opencode/goals-archive"] as const
  // Goal authoring with no live goal: the live-store answer is refused only when that store has a live run (app.ts).
  const authoring = shellWriteTargets('cd "$(git rev-parse --show-toplevel)" && mkdir -p .opencode/goals/new2 && echo x > .opencode/goals/new2/goal.yaml', ALL, [], "", ARCHIVES)
  expect(authoring).toContain(".opencode/goals")
  expect(authoring.filter((p) => !p.startsWith(".opencode/goals/") && p !== ".opencode/goals")).toEqual([])
  expect(shellWriteTargets("echo x > $PWD/.opencode/goals/new/b.yaml", ALL, [], "", ARCHIVES)).toEqual([".opencode/goals"])
  // A dynamic variable inside a file name adds nothing to the spelling.
  expect(shellWriteTargets("n=$(ls .opencode/goals | wc -l); echo $n > notes-$n.txt", ALL, [], "", ARCHIVES)).toEqual([])
  // An archive is answered only when its own spelling is there.
  expect(shellWriteTargets("echo x > $PWD/.opencode/goals-archive/old/b.yaml", ALL, [], "", ARCHIVES)).toEqual([".opencode/goals-archive"])
})

test("T247: a copy OUT of an archive is a read; a copy into it is a write", () => {
  const ALL = [".cleo/goals", ".cleo/goals-archive", ".opencode/goals", ".opencode/goals-archive"] as const
  const ARCHIVES = [".cleo/goals-archive", ".opencode/goals-archive"] as const
  for (const command of ["cp -r .opencode/goals-archive/old /tmp/x", "cp .cleo/goals-archive/old/goal.yaml notes.yaml && rsync -a .opencode/goals-archive/ /tmp/b/"])
    expect(targetPaths("shell", { command }, ALL, [], ARCHIVES), command).toEqual([])
  expect(targetPaths("shell", { command: "cp /tmp/x .opencode/goals-archive/old/goal.yaml" }, ALL, [], ARCHIVES)).toEqual([".opencode/goals-archive/old/goal.yaml"])
  // The live store keeps its documented copy-out limit: a cp source there is still read as a write by the pattern pass.
  expect(targetPaths("shell", { command: "cp .opencode/goals/demo/run.json /tmp/x" }, ALL, [], ARCHIVES)).toEqual([RUN])
})
