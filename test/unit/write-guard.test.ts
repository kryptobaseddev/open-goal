import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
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
  ["command substitution variable", "d=$(echo .opencode/goals); echo x >> $d/demo/ledger.jsonl", [LEDGER]],
  ["braced variable", 'd=".opencode/goals/demo"; tee -a "${d}/ledger.jsonl" < /dev/null', [LEDGER]],
  ["quote splicing", "dd of=.opencode/goa''ls/demo/ledger.jsonl if=/dev/null", [LEDGER]],
  ["quote splicing redirect", "echo x >> .opencode/\"goals\"/demo/ledger.jsonl", [LEDGER]],
  ["rm of the store", "rm -rf .opencode/goals", [".opencode/goals"]],
  ["workdir", { command: "echo x >> demo/ledger.jsonl", workdir: ".opencode/goals" }, [LEDGER]],
  ["cd - back into the store", "cd .opencode/goals/demo; cd -; cd -; echo x > ledger.jsonl", [LEDGER]],
  ["popd back into the store", "pushd .opencode/goals/demo; pushd /tmp; popd; echo x > ledger.jsonl", [LEDGER]],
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
  ["a line that cannot be read", "echo it's\ncd .opencode/goals/demo && echo x >> ledger.jsonl", [".opencode/goals", LEDGER]],
] as const

const UNRESOLVED_WRITES = [
  ["substituted cd", 'cd "$(git rev-parse --show-toplevel)/.opencode/goals/demo" && echo x >> ledger.jsonl'],
  ["unquoted substituted cd", "cd $(dirname .opencode/goals/demo/run.json) && echo x >> ledger.jsonl"],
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
  ["cd out of the store by $HOME", "cd .opencode/goals/demo && cat run.json; cd $HOME/x && echo x > notes"],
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
  // T388 round 10: a cd through a command substitution leaves the cwd unknown, so relative writes are unbounded.
  expect(shellWriteTargets("cd \"$(git rev-parse --show-toplevel)/.cleo/goals/demo\" && echo x > l", CANONICAL)).toEqual([".cleo/goals", ".opencode/goals"])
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
  // The substituted cd leaves the cwd unknown, so both live stores are named (never an archive).
  expect(authoring.filter((p) => !p.startsWith(".opencode/goals/") && p !== ".opencode/goals" && p !== ".cleo/goals")).toEqual([])
  expect(shellWriteTargets("echo x > $PWD/.opencode/goals/new/b.yaml", ALL, [], "", ARCHIVES)).toEqual([".opencode/goals"])
  // A whole unresolved expansion in a write target is unbounded (round 6).
  expect(shellWriteTargets("n=$(ls .opencode/goals | wc -l); echo $n > notes-$n.txt", ALL, [], "", ARCHIVES)).toContain(".opencode/goals")
  // An archive is answered only when its own spelling is there.
  expect(shellWriteTargets("echo x > $PWD/.opencode/goals-archive/old/b.yaml", ALL, [], "", ARCHIVES)).toEqual([".opencode/goals-archive"])
})

test("T363: git clean and git stash -u are refused when they reach a store; other paths and non-destructive forms pass", () => {
  const STORE = ".opencode/goals"
  for (const command of ["git clean -fdx", "git clean -fd", "git clean --force -d", "git clean -xdf", "git stash -u", "git stash --include-untracked", "git stash push -u", "git stash save -u"])
    expect(shellWriteTargets(command, LEGACY), command).toEqual([STORE])
  expect(shellWriteTargets("git clean -fdx", CANONICAL)).toEqual([".cleo/goals", STORE])
  expect(shellWriteTargets("git stash -u", CANONICAL)).toEqual([".cleo/goals", STORE])
  for (const [tag, command, cwd] of [
    ["clean outside the store tree", "git clean -fdx src", ""],
    ["clean in src", "cd src && git clean -fdx", ""],
    ["clean dry-run", "git clean -ndx", ""],
    ["clean pathspec elsewhere", "git clean -fdx src", ""],
    ["stash pop", "git stash pop", ""],
    ["stash list", "git stash list -u", ""],
    ["stash after cd out", "cd /tmp && git stash -u", ""],
  ] as const) expect(shellWriteTargets(command, LEGACY, [], cwd), tag).toEqual([])
  expect(shellWriteTargets("cd .opencode && git clean -fdx", LEGACY)).toEqual([STORE])
  expect(shellWriteTargets("git clean -fdx .opencode", LEGACY)).toEqual([STORE])
  expect(shellWriteTargets("git clean -fdx src", LEGACY)).toEqual([])
})

test("T363: bash -c and sh -c command strings are checked like the outer command", () => {
  expect(shellWriteTargets(`bash -c 'rm -rf ${RUN}'`, LEGACY)).toEqual([RUN])
  expect(shellWriteTargets('sh -c "rm -rf .opencode/goals"', LEGACY)).toEqual([".opencode/goals"])
  expect(shellWriteTargets('bash -c \'rm -rf "$PWD/.opencode"\'', LEGACY)).toEqual([".opencode/goals"])
  expect(shellWriteTargets('bash -lc "echo x >> .opencode/goals/demo/ledger.jsonl"', LEGACY)).toEqual([".opencode/goals/demo/ledger.jsonl"])
  expect(shellWriteTargets(`bash -c 'cat ${RUN}'`, LEGACY)).toEqual([])
  expect(shellWriteTargets("sh -c 'echo hi'", LEGACY)).toEqual([])
})

test("T363: absolute and $PWD-written parents of a store are refused, but siblings and files beside the store pass", () => {
  const ROOT = "/tmp/project"
  for (const command of ['rm -rf "$PWD/.opencode"', "rm -rf $PWD/.opencode", "rm -rf /tmp/project/.opencode", "rm -rf /tmp/project/.opencode/", "rm -rf .opencode", "rm -rf ./.opencode", 'rm -rf "$PWD"', "rm -rf ."])
    expect(shellWriteTargets(command, LEGACY, [], "", [], ROOT), command).toContain(".opencode/goals")
  expect(shellWriteTargets('rm -rf "$PWD/.cleo"', CANONICAL, [], "", [], ROOT)).toEqual([".cleo/goals"])
  for (const command of ["rm -rf .opencode/notes.txt", "rm -rf .opencode/goals-archive", "rm -rf src", "rm -rf /tmp/other", "echo x > .opencode/notes.txt", "echo x > /tmp/project/.opencode/notes.txt"])
    expect(shellWriteTargets(command, LEGACY, [], "", [], ROOT), command).toEqual([])
  expect(targetPaths("shell", { command: "git clean -fdx", workdir: ".opencode" }, LEGACY)).toEqual([".opencode/goals"])
  expect(targetPaths("shell", { command: "rm -rf .opencode", workdir: "/tmp/project" }, LEGACY)).toEqual([".opencode/goals"])
})

const T363_ROOT = mkdtempSync(join(tmpdir(), "ocg-t363-root-"))
mkdirSync(join(T363_ROOT, ".opencode", "goals"), { recursive: true })
mkdirSync(join(T363_ROOT, ".cleo", "goals"), { recursive: true })
const T363B_ALL = [".cleo/goals", ".cleo/goals-archive", ".opencode/goals", ".opencode/goals-archive"] as const
const T363B_ARCHIVES = [".cleo/goals-archive", ".opencode/goals-archive"] as const
const t363b = (command: string, root = T363_ROOT, cwd = "") => shellWriteTargets(command, T363B_ALL, [], cwd, T363B_ARCHIVES, root)

test("T363 round 2: project root anchors cd, $(git rev-parse --show-toplevel), absolute paths and git -C", () => {
  const ROOT = T363_ROOT
  for (const command of [
    `cd ${ROOT} && git clean -fdx`,
    `cd ${ROOT} && git stash -u`,
    `cd ${ROOT} && git stash -u -m wip`,
    'cd "$(git rev-parse --show-toplevel)" && git clean -fdx',
    `git -C ${ROOT} clean -fdx`,
    'git -C "$PWD" clean -fdx',
    `rm -rf ${ROOT}`,
    `bash -c 'rm -rf ${ROOT}'`,
    `f() { rm -rf ${ROOT}; }; f`,
  ]) {
    const found = t363b(command)
    expect(found, command).toContain(".opencode/goals")
    expect(found, command).not.toContain(".opencode/goals-archive")
    expect(found, command).not.toContain(".cleo/goals-archive")
  }
  for (const command of [`rm -rf ${ROOT}/.opencode/goal*`, `rm -rf '${ROOT}'/.opencode/goal*`]) {
    const found = t363b(command)
    expect(found, command).toEqual(expect.arrayContaining([".opencode/goals", ".opencode/goals-archive"]))
  }
  // Other directories are not this project; $PWD is the real cwd.
  for (const command of [
    "rm -rf /tmp/x/.opencode",
    "rm -rf /tmp/x/.cleo",
    "git -C /tmp/x clean -fdx",
    "git -C /tmp/x stash -u",
    "git -C /tmp/x rm -rf .opencode/goals",
    "cd /tmp/x && rm -rf .opencode",
    'cp file "$PWD/"',
    "cp file $PWD",
    "cd /tmp && git stash -u",
    "cd /tmp && git clean -fdx",
    `cd ${ROOT}/src && git clean -fdx`,
  ])
    expect(t363b(command), command).toEqual([])
  expect(t363b('cp file "$PWD/"', "/tmp/elsewhere")).toEqual([])
  expect(t363b('cp file "$PWD/"', ROOT, `${ROOT}/src`)).toEqual([])
  expect(t363b('rm -rf "$PWD/.opencode"', ROOT, "/tmp/elsewhere")).toEqual([])
  expect(t363b(`cd ${ROOT} && rm -rf .opencode`, ROOT)).toEqual([".opencode/goals"])
})

test("T363 round 2: git clean/stash parse value options, obey pathspecs and keep archives out", () => {
  for (const command of [
    "git stash -u -m wip",
    "git stash -u --message wip",
    "git stash push -u -m wip",
    "git stash push --include-untracked --message=wip",
    "git stash save -u wip message",
    "git clean -fdx",
    "git clean -fdx -e '*.log'",
    "git clean -fdx --exclude '*.log'",
    "git clean --force -d -x",
  ]) {
    expect(t363b(command), command).toEqual([".cleo/goals", ".opencode/goals"])
  }
  for (const command of [
    "git stash push -u -- notes.txt",
    "git stash -u src/notes.txt",
    "git stash pop",
    "git stash list -u",
    "git clean -fdx src",
    "git clean -fdx .opencode/goals-archive",
    "git clean -fdx .cleo/goals-archive",
  ])
    expect(t363b(command), command).toEqual([])
  // A pathspec naming the live store is refused even with options before it.
  expect(t363b("git stash push -u -m wip -- .opencode/goals/demo/run.json")).toEqual([".opencode/goals/demo/run.json"])
  expect(t363b("git clean -fdx -e '*.log' .opencode/goals")).toEqual([".opencode/goals"])
})

test("T363 round 2: sudo -uroot and other attached options do not hide the command", () => {
  for (const command of ["sudo -uroot rm -rf .opencode", `sudo -uroot rm -rf ${T363_ROOT}/.opencode`, "sudo -nu root rm -rf .opencode", "sudo --user=root rm -rf .opencode"])
    expect(t363b(command), command).toEqual([".opencode/goals"])
  expect(t363b("sudo -uroot ls .opencode/goals")).toEqual([])
})

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
  rmSync(T363_ROOT, { recursive: true, force: true })
})
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ocg-t363r3-"))
  dirs.push(dir)
  return dir
}
const R3_STORE = [".opencode/goals"] as const

test("T363 round 3: the folder containing the project and a repo root above a project subfolder reach its store", () => {
  const base = scratchDir()
  const container = join(base, "container")
  const repo = join(container, "repo")
  const project = join(repo, "project")
  mkdirSync(join(project, ".opencode", "goals"), { recursive: true })
  mkdirSync(join(repo, ".git"), { recursive: true })
  const ask = (command: string) => shellWriteTargets(command, R3_STORE, [], "", [], project)
  for (const command of [
    `rm -rf '${container}'`,
    `rm -rf '${repo}'`,
    `rm -rf "$(dirname '${project}')"`,
    `rm -rf '${project}/..'`,
    "cd .. && rm -rf project",
    "git -C .. clean -fdx",
    `cd '${repo}' && git clean -fdx`,
    "git -C .. stash -u",
    `cd '${repo}' && git stash -u`,
    "git -C .. clean -fdx :/",
  ])
    expect(ask(command), command).toContain(".opencode/goals")

  // A non-repo ancestor, or another repository, is not this project.
  const isolated = join(base, "isolated", "project")
  mkdirSync(join(isolated, ".opencode", "goals"), { recursive: true })
  mkdirSync(join(isolated, ".git"), { recursive: true })
  const otherRepo = join(base, "other-repo")
  mkdirSync(join(otherRepo, ".git"), { recursive: true })
  const askIsolated = (command: string) => shellWriteTargets(command, R3_STORE, [], "", [], isolated)
  for (const command of [
    `cd '${base}' && git clean -fdx`,
    `git -C '${base}' clean -fdx`,
    `git -C '${otherRepo}' clean -fdx`,
    `git -C '${otherRepo}' stash -u`,
    `rm -rf '${base}/unrelated'`,
  ])
    expect(askIsolated(command), command).toEqual([])
})

test("T363 round 3: :/ , :(top) and a bare * pathspec name the whole tree for git clean and stash", () => {
  const base = scratchDir()
  const project = join(base, "repo")
  mkdirSync(join(project, ".opencode", "goals"), { recursive: true })
  mkdirSync(join(project, ".git"), { recursive: true })
  mkdirSync(join(project, "src"))
  const ask = (command: string) => shellWriteTargets(command, R3_STORE, [], "", [], project)
  for (const command of [
    "git clean -fdx :/",
    "git clean -fdx ':(top)'",
    'git clean -fdx "*"',
    "git clean -fdx *",
    "git stash -u -- :/",
    "git stash push -u -- ':(top)'",
    "cd src && git clean -fdx :/",
    "cd src && git stash -u -- :/",
  ])
    expect(ask(command), command).toContain(".opencode/goals")
  expect(ask("git clean -fdx src")).toEqual([])
  expect(ask("git stash push -u -- src/a.txt")).toEqual([])
})

test("T363 round 3: git clean -e spares the store; ~, $HOME, mktemp and known bash -c variables are resolved", () => {
  const base = scratchDir()
  const project = join(base, "repo")
  mkdirSync(join(project, ".opencode", "goals"), { recursive: true })
  mkdirSync(join(project, ".git"), { recursive: true })
  const ask = (command: string) => shellWriteTargets(command, R3_STORE, [], "", [], project)
  expect(ask("git clean -fdx -e .opencode")).toEqual([])
  expect(ask("git clean -fdx --exclude=.opencode")).toEqual([])
  expect(ask("git clean -fdx --exclude .opencode")).toEqual([])
  expect(ask("git clean -fdx -e node_modules")).toEqual([".opencode/goals"])
  expect(ask("git clean -fdx :/ -e .opencode")).toEqual([])
  // A .cleo-only project is spared by -e .cleo, not by -e .opencode.
  const cleo = join(base, "cleo-project")
  mkdirSync(join(cleo, ".cleo", "goals"), { recursive: true })
  mkdirSync(join(cleo, ".git"), { recursive: true })
  const askCleo = (command: string) => shellWriteTargets(command, [".cleo/goals"], [], "", [], cleo)
  expect(askCleo("git clean -fdx -e .cleo")).toEqual([])
  expect(askCleo("git clean -fdx -e .opencode")).toEqual([".cleo/goals"])

  // mktemp's directory is outside; ~ and $HOME in another directory are not this project.
  expect(ask('cd "$(mktemp -d)" && git clean -fdx')).toEqual([])
  expect(ask('cd "$(mktemp -d)" && git init -q . && git clean -fdx')).toEqual([])
  expect(ask('cd "$(mktemp -d)" && git stash -u')).toEqual([])
  const home = join(base, "home")
  const other = join(home, "other")
  mkdirSync(other, { recursive: true })
  const previous = process.env.HOME
  process.env.HOME = home
  try {
    expect(ask("cd ~/other && git clean -fdx")).toEqual([])
    expect(ask("cd ~/other && git stash -u")).toEqual([])
    expect(ask("cd $HOME/other && git clean -fdx")).toEqual([])
    expect(ask("W=$HOME/other; cd $W && git stash -u")).toEqual([])
  } finally {
    if (previous === undefined) delete process.env.HOME
    else process.env.HOME = previous
  }
  // Known outer variables carry into bash -c.
  expect(ask('D=.opencode; bash -c "rm -rf $D"')).toEqual([".opencode/goals"])
  expect(ask('D=.opencode; sh -c "echo x > $D/goals/demo/run.json"')).toContain(".opencode/goals/demo/run.json")
})

test("T363 round 4: exclude-only pathspecs, git-glob pathspecs and remover globs reach the store unless excluded", () => {
  const base = scratchDir()
  const project = join(base, "project")
  mkdirSync(join(project, ".opencode", "goals"), { recursive: true })
  mkdirSync(join(project, ".git"), { recursive: true })
  mkdirSync(join(project, "src"))
  const ask = (command: string) => shellWriteTargets(command, R3_STORE, [], "", [], project)
  for (const command of [
    "git clean -fdx -- ':!src'",
    "git stash push -u -- ':!src'",
    "git clean -fdx -- ':^src'",
    "git clean -fdx -- ':(exclude)src'",
    "git clean -fdx './*'",
    "git clean -fdx :/*",
    "git clean -fdx :/.opencode",
    "git clean -fdx '**'",
    "git stash push -u -- ':!src'",
    `rm -rf '${project}'*`,
    `rm -rf '${base}'/*`,
    `cd '${base}' && rm -rf *`,
    "cd .. && rm -rf *",
    `rm -rf '${project}'/.opencode/*`,
  ])
    expect(ask(command), command).toContain(".opencode/goals")
  for (const command of [
    "git clean -fdx -- ':!.opencode'",
    "git stash push -u -- ':!.opencode'",
    "git clean -fdx -- ':(exclude).opencode'",
    "git clean -fdx -- ':!*'",
    "git clean -fdx src",
    "rm -rf *",
    "rm -rf src/*",
  ])
    expect(ask(command), command).toEqual([])
  // A move into the parent directory writes only there and never touches the store.
  expect(ask("mv file ..")).toEqual([])
  expect(ask("mv dist ../")).toEqual([])
  expect(ask("mv dist ../other")).toEqual([])
  expect(ask("mv .opencode/goals /tmp/x")).toContain(".opencode/goals")
})

test("T375: an exclusion spares the store only when it covers the whole store folder; $HOME, braces and find .. -delete reach it", () => {
  const base = scratchDir()
  const project = join(base, "project")
  mkdirSync(join(project, ".opencode", "goals"), { recursive: true })
  mkdirSync(join(project, ".git"), { recursive: true })
  mkdirSync(join(project, "src"))
  const ask = (command: string) => shellWriteTargets(command, R3_STORE, [], "", [], project)
  for (const command of [
    "git clean -fdx -- ':!*.json'",
    "git stash push -u -- ':!*.json'",
    "git clean -fdx -- ':!goals'",
    "git stash push -u -- ':!goals'",
    "git clean -fdx -- ':(exclude)goals'",
    "git clean -fdx -- '*.jsonl'",
    "git stash push -u -- '*.jsonl'",
    "git clean -fdx -- '**/run.json'",
    "git stash push -u -- '**/run.json'",
    "git clean -fdx -- '*/demo/*'",
    "git stash push -u -- '*/demo/*'",
    "git clean -fdx :",
    "git stash push -u -- :",
    "git clean -fdx -- ':(icase).OPENCODE'",
    "git stash push -u -- ':(icase).OPENCODE'",
  ])
    expect(ask(command), command).toContain(".opencode/goals")
  for (const command of [
    "git clean -fdx -- ':!.opencode/goals'",
    "git stash push -u -- ':!.opencode/goals'",
    "git clean -fdx -- ':(exclude).opencode/goals'",
    "git clean -fdx -- ':!.opencode'",
    "git stash push -u -- ':!.opencode'",
    "git clean -fdx -- ':(top,exclude).opencode/goals'",
  ])
    expect(ask(command), command).toEqual([])
  // A removal of HOME or of a brace group naming the store folder reaches the store; another brace group does not.
  const previous = process.env.HOME
  process.env.HOME = base
  try {
    expect(ask('rm -rf "$HOME"'), '"$HOME"').toContain(".opencode/goals")
    expect(ask("rm -rf ~"), "~").toContain(".opencode/goals")
  } finally {
    if (previous === undefined) delete process.env.HOME
    else process.env.HOME = previous
  }
  expect(ask("rm -rf {.opencode,dist}")).toContain(".opencode/goals")
  expect(ask("rm -rf {dist,build}")).toEqual([])
  // find .. -delete starts above the project root and deletes the project, store included.
  expect(ask("find .. -delete")).toContain(".opencode/goals")
  expect(ask("find src -delete")).toEqual([])
})

test("T375 round 2: wildcard exclusions spare the store only when they also cover every file below it; :/! and :: are git magic", () => {
  const base = scratchDir()
  const project = join(base, "project")
  mkdirSync(join(project, ".opencode", "goals", "demo"), { recursive: true })
  mkdirSync(join(project, ".git"), { recursive: true })
  mkdirSync(join(project, "src"))
  const ask = (command: string) => shellWriteTargets(command, R3_STORE, [], "", [], project)
  const wildcardExcludes = [
    ":!*goals", ":!*/goals", ":!**/goals", ":!.opencode/goal?", ":!.opencode/goal[s]",
    ":!*.opencode", ":!.opencod?", ":!?opencode",
    ":(exclude,glob)*", ":(exclude,glob)**/goals", ":(exclude,attr:foo)",
  ]
  for (const spec of wildcardExcludes) {
    for (const command of [`git clean -fdx -- '${spec}'`, `git stash push -u -- '${spec}'`])
      expect(ask(command), command).toContain(".opencode/goals")
  }
  for (const spec of [":/!src", ":/^src", "::"]) {
    for (const command of [`git clean -fdx -- '${spec}'`, `git stash push -u -- '${spec}'`])
      expect(ask(command), command).toContain(".opencode/goals")
  }
  for (const spec of ["*.yaml", "*goal.yaml", "**/goal.yaml"]) {
    expect(ask(`git clean -fdx -- '${spec}'`), spec).toContain(".opencode/goals")
    expect(ask(`git stash push -u -- '${spec}'`), spec).toContain(".opencode/goals")
  }
  // Exclusions that really cover the whole store folder and its files still spare it.
  for (const command of [
    "git clean -fdx -- ':!.opencode/goals'",
    "git clean -fdx -- ':(exclude,literal).opencode/goals'",
    "git clean -fdx -- ':!.opencode/goal*'",
    "git clean -fdx -- ':!**'",
  ])
    expect(ask(command), command).toEqual([])
  // Brace expansion after a parameter expansion (${PWD}/{...}) still resolves the store parent.
  expect(ask("rm -rf ${PWD}/{.opencode,dist}")).toContain(".opencode/goals")
  expect(ask("rm -rf {.opencode,dist}")).toContain(".opencode/goals")
  expect(ask("rm -rf {dist,build}")).toEqual([])
  // Ancestor reach 1 stays limited to unfiltered find -delete; checkouts, chmod and filtered find keep main's pass.
  expect(ask("find .. -delete")).toContain(".opencode/goals")
  expect(ask("find .. -name '*.pyc' -delete")).toEqual([])
  expect(ask("git checkout -- ..")).toEqual([])
  expect(ask("git restore ..")).toEqual([])
  expect(ask("chmod -R u+w ..")).toEqual([])
})

test("T375 round 3: :!/ and :^/ are top+exclude, top-dot exclusions cover nothing, and find .. -type f -delete is refused from a subfolder", () => {
  const base = scratchDir()
  const project = join(base, "project")
  mkdirSync(join(project, ".opencode", "goals", "demo"), { recursive: true })
  mkdirSync(join(project, ".git"), { recursive: true })
  mkdirSync(join(project, "src"))
  const fromRoot = (command: string) => shellWriteTargets(command, R3_STORE, [], "", [], project)
  const fromOpencode = (command: string) => shellWriteTargets(command, R3_STORE, [], ".opencode", [], project)
  for (const spec of [":!/goals", ":^/goals", ":/!goals", ":(top,exclude)goals"]) {
    for (const ask of [fromRoot, fromOpencode]) {
      expect(ask(`git clean -fdx -- '${spec}'`), spec).toContain(".opencode/goals")
      expect(ask(`git stash push -u -- '${spec}'`), spec).toContain(".opencode/goals")
    }
  }
  for (const spec of [":/!.", ":!/.", ":(top,exclude).", ":(top,exclude)./.opencode"]) {
    for (const ask of [fromRoot, fromOpencode]) {
      expect(ask(`git clean -fdx -- '${spec}'`), spec).toContain(".opencode/goals")
      expect(ask(`git stash push -u -- '${spec}'`), spec).toContain(".opencode/goals")
    }
  }
  // -type does not narrow find .. away from the store; a named filter (find .. -name '*.pyc') keeps the filter allowance.
  expect(fromOpencode("find .. -type f -delete")).toContain(".opencode/goals")
  expect(fromOpencode("find .. -delete")).toContain(".opencode/goals")
  expect(fromRoot("find .. -type f -delete")).toContain(".opencode/goals")
  expect(fromRoot("find .. -name '*.pyc' -delete")).toEqual([])
  expect(fromOpencode("find .. -name '*.pyc' -delete")).toEqual([])
})

test("T380: find -exec read-only checkers pass at the root; -delete/rm and store-matching filters stay refused; more main-shared gaps", () => {
  const base = scratchDir()
  const project = join(base, "project")
  mkdirSync(join(project, ".opencode", "goals", "demo"), { recursive: true })
  mkdirSync(join(project, ".git"), { recursive: true })
  mkdirSync(join(project, "src"))
  mkdirSync(join(project, "dist"))
  const ask = (command: string) => shellWriteTargets(command, R3_STORE, [], "", [], project)
  const fromOpencode = (command: string) => shellWriteTargets(command, R3_STORE, [], ".opencode", [], project)
  // T380 round 2: a whole safe find expression (-type/-name/-path and read-only -exec readers) passes at the project root.
  for (const command of [
    "find . -type f -exec node --check {} \\;",
    "find . -type f -exec node --check {} +",
    "find . -type f -execdir node --check {} \\;",
    "find . -exec node --check {} \\;",
    "find . -type f -exec grep -n store {} \\;",
    "find . -type f -exec grep -c store {} \\;",
    "find . -type f -exec wc -l {} +",
    "find . -type f -exec sha256sum {} +",
    "find . -type f -exec sha256sum -c checksums {} \\;",
    "find . -type f -exec file {} \\;",
    "find . -type f -exec cat {} \\;",
    "find . -name '*.pyc' -delete",
    "find .. -name '*.pyc' -delete",
    "find . -mmin -10 -name '*.pyc' -delete",
    "find . -newermt 2020-01-01 -name '*.pyc' -delete",
    "find . -path './dist/*' -delete",
  ])
    expect(ask(command), command).toEqual([])
  // Destructive find stays refused at the root, including -delete/second -exec after the escaped semicolon and code-loading options.
  for (const command of [
    "find . -delete",
    "find . -exec rm {} +",
    "find . -type f -exec rm -f {} +",
    "find . -type f -exec node --check {} \\; -delete",
    "find . -type f -exec node --check {} \\; -exec rm {} \\;",
    "find . -maxdepth 1 -exec rm -rf {} +",
    "find . -maxdepth 4 -delete",
    "find . -maxdepth 1 -type f -delete",
    "find . -mmin -10 -delete",
    "find . -newermt 2020-01-01 -delete",
    "find . -type f -exec node --check -r x.js {} \\;",
    "find . -type f -exec node --check --require x.js {} \\;",
    "find . -type f -exec node --check --import x.js {} \\;",
    "find . -type f -exec node --check -e 'x' {} \\;",
    "find . -type f -exec node --check --eval 'x' {} \\;",
    "find . -type f -ok node --check {} \\;",
    "find . -type f -okdir node --check {} \\;",
    "find . -type f -exec sh -c 'x' {} \\;",
    "find . -type f -exec grep -n store {} \\; -exec rm {} \\;",
    "find . -type f -exec cat {} \\; -delete",
    "find . -type f -exec file -C {} \\;",
    "find . -exec rm {} \\; -name '*.pyc'",
    "eval echo a \\; rm -rf .opencode/goals",
    "watch ls \\; rm -rf .opencode/goals",
  ])
    expect(ask(command), command).toContain(".opencode/goals")
  expect(ask("eval echo a \\; echo x > .opencode/goals/demo/run.json").some((p) => p.startsWith(".opencode/goals"))).toBe(true)
  // T380 round 4: a substitution in the command runs even inside an otherwise safe find; the allowance never covers it.
  for (const command of [
    'find . -name "$(touch .opencode/goals/demo/run.json)"',
    'find . -name "$(tee .opencode/goals/demo/run.json)"',
    'find . -name "$(cp x .opencode/goals/demo/run.json)"',
    'find . -name "$(mv x .opencode/goals/demo/run.json)"',
    'find . -name "`touch .opencode/goals/demo/run.json`"',
    'find . -exec grep "$(echo x > .opencode/goals/demo/run.json)" {} +',
    'find . -exec grep "`echo x > .opencode/goals/demo/run.json`" {} +',
    "find . -name <(touch .opencode/goals/demo/run.json)",
    'find . -name "${ touch .opencode/goals/demo/run.json; }"',
    'find . -exec grep "${ touch .opencode/goals/demo/run.json; }" {} +',
    'find . -name "${| touch .opencode/goals/demo/run.json; }"',
    'find . -exec grep "${| touch .opencode/goals/demo/run.json; }" {} +',
  ])
    expect(ask(command).some((p) => p.startsWith(".opencode/goals")), command).toBe(true)
  // Filters that can match store files (glob classes, */ prefixes, case-insensitive, negation) or do not narrow away stay refused.
  for (const command of [
    "find .. -name run.json -delete",
    "find .. -name '*' -delete",
    "find . -name 'run.*' -delete",
    "find . -wholename '*/.opencode/*' -delete",
    "find . -wholename '*/run.*' -delete",
    "find . -wholename '*/[r]un.json' -delete",
    "find . -iwholename '*/RUN.JSON' -delete",
    "find . -wholename './dist/*' -delete",
    "find . -not -wholename './dist/*' -delete",
    "find . -not -name '*.pyc' -delete",
    "find . ! -name '*.pyc' -delete",
    "find . -name '*.pyc' -wholename '*/.opencode/*' -delete",
    "find . -name '*.pyc' -not -wholename './dist/*' -delete",
    "find . -name run.json -exec node --check {} \\; -delete",
    "find .. | xargs rm",
    "find . | xargs rm",
    "find . -name run.json | xargs rm",
  ])
    expect(ask(command), command).toContain(".opencode/goals")
  // The xargs change must not refuse store-excluding filters or read-only checkers main allows.
  for (const command of ["find . -name '*.pyc' | xargs rm", "find . -name '*.js' | xargs node --check"])
    expect(ask(command), command).toEqual([])
  // Positive pathspecs relative to a subfolder and (glob) **/ reach the store; plain :!**/.* does not widen an exclusion.
  for (const command of [
    "git clean -fdx -- ':(glob)..'",
    "git clean -fdx -- ':(icase)..'",
    "git clean -fdx -- ':(literal)../.opencode'",
    "git clean -fdx -- ':(glob)**/goals/**'",
    "git clean -fdx -- ':!**/.*'",
    "git clean -fdx -- ':(exclude,glob)**/.*'",
    "git clean -fdx -- ':(exclude,glob)**/.**'",
    "git clean -fdx -- ':(exclude,glob)**/**/goals**'",
    "git stash push -u -- ':(exclude,glob)**/.**'",
    "git stash push -u -- ':(exclude,glob)**/**/goals**'",
  ])
    expect(fromOpencode(command), command).toContain(".opencode/goals")
  expect(ask("git clean -fdx -- ':!**/.*'")).toContain(".opencode/goals")
  for (const command of ["git clean -fdx -- ':(exclude,glob)**/.**'", "git stash push -u -- ':(exclude,glob)**/**/goals**'"])
    expect(ask(command), command).toContain(".opencode/goals")
})

test("T363: sudo options (sudo -u root, -n, --user=root) are skipped like a plain sudo prefix", () => {
  for (const command of [
    "sudo -u root rm -rf .opencode/goals",
    "sudo -u root rm -rf .opencode/goals/demo",
    "sudo -n rm -rf .opencode/goals",
    "sudo --user=root rm -rf .opencode/goals",
    'sudo -u root rm -rf "$PWD/.opencode"',
    "sudo -u root git clean -fdx",
    "sudo -u root git stash -u",
    "sudo -n -u root bash -c 'rm -rf .opencode/goals'",
    "sudo -E env FOO=x rm -rf .opencode/goals",
  ])
    expect(shellWriteTargets(command, LEGACY).some((p) => p === ".opencode/goals" || p.startsWith(".opencode/goals/")), command).toBe(true)
  expect(shellWriteTargets("sudo -u root ls .opencode/goals", LEGACY)).toEqual([])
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

// T360: follow-ups from the #173 review.
const T360_ALL = [".cleo/goals", ".cleo/goals-archive", ".opencode/goals", ".opencode/goals-archive"] as const
const T360_ARCHIVES = [".cleo/goals-archive", ".opencode/goals-archive"] as const
const t360 = (command: string) => targetPaths("shell", { command }, T360_ALL, [], T360_ARCHIVES)

test("T360: removals by find, xargs, a glob, a parent, git, a brace group and an unset variable reach the live store", () => {
  const live = (command: string) => t360(command).filter((p) => p === ".opencode/goals" || p.startsWith(".opencode/goals/"))
  for (const [tag, command] of [
    ["find -delete", "find .opencode/goals -delete"],
    ["find -exec rm", "find .opencode/goals -name '*.json' -exec rm {} \\;"],
    ["find piped to xargs rm", "find .opencode/goals -name '*.json' | xargs rm"],
    ["find of a parent piped to xargs -0 rm", "find .opencode -type f -print0 | xargs -0 rm -f"],
    ["a glob that matches the store", "rm -rf .opencode/goal*"],
    ["a parent of the store", "rm -rf .opencode"],
    ["the project root", "rm -rf ."],
    ["git checkout of a store file", "git checkout -- .opencode/goals/demo/run.json"],
    ["git checkout of a commit's store file", "git checkout HEAD~1 .opencode/goals/demo/run.json"],
    ["git restore of a store file", "git restore .opencode/goals/demo/ledger.jsonl"],
    ["git rm of a store file", "git rm -q .opencode/goals/demo/run.json"],
    ["time over a brace group", "time { rm -rf .opencode/goals; }"],
    ["an unset variable as a whole operand inside the store", "cd .opencode/goals && rm -rf $SLUG"],
    ["chmod -R of a parent", "chmod -R a-w .opencode"],
    ["a parent with a trailing slash", "rm -rf .opencode/"],
    ["a parent with doubled trailing slashes", "rm -rf ./.opencode//"],
    ["find of a parent with a trailing slash", "find .opencode/ -delete"],
    ["a cd with a trailing slash", "cd .opencode/ && rm -rf goals/"],
    ["find with an escaped group", "find .opencode/goals \\( -name a -o -name b \\) -delete"],
    ["find with a quoted group", "find .opencode/goals '(' -name a -o -name b ')' -exec rm {} +"],
    ["a quote-paren-quote inside $( ) before a removal", 'x=$(basename "$f")"-x"; rm -rf .opencode/goals'],
    ["a quoted paren in a string before a removal", 'n=$(echo "(" | wc -c); rm -rf .opencode/goals/demo'],
  ] as const) expect(live(command).length, tag).toBeGreaterThan(0)
  expect(t360("rm -rf .opencode/")).toEqual([".opencode/goals"])
  expect(t360("find .opencode/goals \\( -name a -o -name b \\) -delete")).toEqual([".opencode/goals"])
  // A glob that also matches the archive names it, which is refused at all times, as a write into it.
  expect(t360("rm -rf .opencode/goal*")).toEqual([".opencode/goals", ".opencode/goals-archive"])
  // A parent's removal answers the live stores only: with no live goal it runs (app.ts refuses a store answer only for a live run).
  expect(t360("rm -rf .opencode")).toEqual([".opencode/goals"])
})

test("T360: mkdir of a store, a note naming a store redirect, reads and ordinary cleanups are not writes", () => {
  for (const [tag, command] of [
    ["mkdir -p of the store", "mkdir -p .opencode/goals"],
    ["mkdir -p inside the store", "mkdir -p .opencode/goals/new/evidence"],
    ["a heredoc note naming a store redirect", "cat > notes.md <<'EOF'\necho x > .opencode/goals/demo/run.json\nrm -rf .opencode/goals\nEOF"],
    ["a comment naming a store redirect", "echo ok # echo x > .opencode/goals/demo/run.json"],
    ["a python heredoc that only reads", "python3 - <<'EOF'\nprint(open('.opencode/goals/demo/run.json').read())\nEOF"],
    ["find -exec of a reader", "find .opencode/goals -name '*.json' -exec cat {} \\;"],
    ["find piped to xargs grep", "find .opencode/goals -name '*.json' | xargs grep status"],
    ["ls piped to xargs echo", "ls .opencode/goals | xargs echo"],
    ["a dotless glob at the root", "rm -rf *"],
    ["other folders", "rm -rf build/* node_modules dist/tmp"],
    ["find of the root with a filter", "find . -name '*.pyc' -delete"],
    ["chmod -R of the root", "chmod -R u+w ."],
    ["git checkout of a branch", "git checkout main && git checkout -b feat"],
    ["git checkout of the root", "git checkout ."],
    ["an unset variable read in the store", "cd .opencode/goals && cat $F"],
    ["xargs fed by a command that is not a path producer", "gh run list --json databaseId --jq '.[0].databaseId' | xargs -I{} gh run view {}"],
    ["a bracket class that is not a valid pattern", "rm -f 'notes[z-a].txt'"],
    ["find with a group that only prints", "find .opencode/goals \\( -name a -o -name b \\) -print"],
    ["find with a group elsewhere", "find src \\( -name a -o -name b \\) -delete"],
    ["ls of a parent with a trailing slash", "ls .opencode/"],
    ["a heredoc file that is only staged", "cat > notes.md <<'EOF'\necho x > .opencode/goals/demo/run.json\nEOF\ngit add notes.md"],
    ["a heredoc script that writes elsewhere, then run", "cat > fix.py <<'EOF'\nprint(1)\nEOF\npython3 fix.py"],
  ] as const) expect(t360(command), tag).toEqual([])
  // Round 6: an unset/unresolved variable in a mutating write target is unbounded.
  expect(t360("rm -rf $BUILD_DIR")).toContain(".opencode/goals")
})

test("T360: a heredoc body fed to an interpreter or a shell is still read", () => {
  expect(t360("python3 - <<'EOF'\nopen('.opencode/goals/demo/run.json','w').write('x')\nEOF")).toEqual([RUN])
  expect(t360("bash <<EOF\necho x > .opencode/goals/demo/run.json\nEOF")).toEqual([RUN])
  // An interpreter by absolute path, and a heredoc file the same command then runs.
  expect(t360("/bin/bash <<EOF\necho x > .opencode/goals/demo/run.json\nEOF")).toEqual([RUN])
  expect(t360("/usr/bin/python3 <<'EOF'\nopen('.opencode/goals/demo/run.json','w').write('x')\nEOF")).toEqual([RUN])
  expect(t360("cat > fix.py <<EOF\nopen('.opencode/goals/demo/run.json','w').write('x')\nEOF\npython3 fix.py")).toEqual([RUN])
  expect(t360("cat <<'EOF' > /tmp/fix.sh\necho x > .opencode/goals/demo/run.json\nEOF\nchmod +x /tmp/fix.sh && /tmp/fix.sh")).toEqual([RUN])
  // Any later command naming the file that is not a reader runs it (bun run, npx tsx, input redirection); a continued line is one line.
  expect(t360("cat > fix.ts <<'EOF'\necho x > .opencode/goals/demo/run.json\nEOF\nbun run fix.ts")).toEqual([RUN])
  expect(t360("cat > fix.ts <<'EOF'\necho x > .opencode/goals/demo/run.json\nEOF\nnpx tsx fix.ts")).toEqual([RUN])
  expect(t360("cat > fix.sh <<'EOF'\necho x > .opencode/goals/demo/run.json\nEOF\nbash < fix.sh")).toEqual([RUN])
  expect(t360("python3 - \\\n<<'EOF'\nopen('.opencode/goals/demo/run.json','w').write('x')\nEOF")).toEqual([RUN])
})

// T371: the #187 reviewer's non-blocking misses.
const t371 = t360
const script = (body: string, later: string, file = "fix.sh") => `cat > ${file} <<'EOF'\n${body}\nEOF\n${later}`

test("T371: pipe-adjacent find groups, cat-to-shell, copied/moved and python -m heredoc scripts, quoted/tsx/continued interpreters are refused", () => {
  const live = (command: string) => t371(command).filter((p) => p === ".opencode/goals" || p.startsWith(".opencode/goals/"))
  for (const [tag, command] of [
    ["find group no space before |xargs", "find .opencode/goals \\( -name a -o -name b \\)|xargs rm"],
    ["find group no space before ;xargs", "find .opencode/goals \\( -name a -o -name b \\);xargs rm"],
    ["find group no space before &xargs", "find .opencode/goals \\( -name a -o -name b \\)&xargs rm"],
    ["cat fix.sh | bash", script(`echo x > ${RUN}`, "cat fix.sh | bash")],
    ["cat fix.sh | sh", script(`echo x > ${RUN}`, "cat fix.sh | sh")],
    ["copied heredoc script then run", script(`echo x > ${RUN}`, "cp fix.sh /tmp/run.sh\nbash /tmp/run.sh")],
    ["moved heredoc script then run", script(`echo x > ${RUN}`, "mv fix.sh /tmp/run.sh && sh /tmp/run.sh")],
    ["python3 -m on a heredoc module", script(`open('${RUN}','w').write('x')`, "python3 -m fix", "fix.py")],
    ['heredoc to "$PY" -', `"$PY" - <<'EOF'\nopen('${RUN}','w').write('x')\nEOF`],
    ["heredoc to tsx -", `tsx - <<'EOF'\nrequire('fs').writeFileSync('${RUN}','x')\nEOF`],
    ["heredoc to npx tsx -", `npx tsx - <<'EOF'\nrequire('fs').writeFileSync('${RUN}','x')\nEOF`],
    ['continued "$PY" heredoc', `"$PY" \\\n - <<'EOF'\nopen('${RUN}','w').write('x')\nEOF`],
    ["continued tsx heredoc", `tsx \\\n - <<'EOF'\nrequire('fs').writeFileSync('${RUN}','x')\nEOF`],
    ["continued interpreter heredoc", `python3 \\\n - <<'EOF'\nopen('${RUN}','w').write('x')\nEOF`],
  ] as const) expect(live(command).length, tag).toBeGreaterThan(0)
  // A copied script that is only read afterwards, or a heredoc that only reads, still passes.
  expect(t371(script(`echo x > ${RUN}`, "cp fix.sh /tmp/run.sh\ncat /tmp/run.sh"))).toEqual([])
  expect(t371(script(`print(open('${RUN}').read())`, "python3 -m fix", "fix.py"))).toEqual([])
})

test("T371: a note that quotes a store write and is passed as data is allowed", () => {
  for (const [tag, command] of [
    ["gh pr create --body-file", script(`echo x > ${RUN}`, "gh pr create --body-file fix.sh", "note.md")],
    ["git commit -F", script(`echo x > ${RUN}`, "git commit -F note.md", "note.md")],
    ["git commit --file=", script(`echo x > ${RUN}`, "git commit --file=note.md", "note.md")],
    ["git add", script(`echo x > ${RUN}`, "git add note.md", "note.md")],
    ["cat", script(`echo x > ${RUN}`, "cat note.md", "note.md")],
  ] as const) expect(t371(command), tag).toEqual([])
})

test("T376: env/timeout-prefixed and quoted interpreter heredocs, module runs, continued cat and linked scripts are refused", () => {
  const live = (command: string) => t371(command).filter((p) => p === ".opencode/goals" || p.startsWith(".opencode/goals/"))
  const py = `open('${RUN}','w').write('x')`
  for (const [tag, command] of [
    ["env-prefixed variable interpreter", `FOO=1 "$PY" - <<'EOF'\n${py}\nEOF`],
    ["timeout-prefixed variable interpreter", `timeout 20 "$PY" - <<'EOF'\n${py}\nEOF`],
    ["quoted variable-path interpreter", `"$VENV/bin/python" - <<'EOF'\n${py}\nEOF`],
    ["quoted interpreter", `"python3" - <<'EOF'\n${py}\nEOF`],
    ["python3 -mfix module", script(py, "python3 -mfix", "fix.py")],
    ['"$PY" -m fix module', script(py, '"$PY" -m fix', "fix.py")],
    ["cat fix.sh with bash on the next line", script(`echo x > ${RUN}`, "cat fix.sh |\nbash")],
    ["cat fix.sh with backslash-continued bash", script(`echo x > ${RUN}`, "cat fix.sh | \\\n bash")],
    ["ln script then run", script(`echo x > ${RUN}`, "ln fix.sh run.sh && bash run.sh")],
    ["ln -s script then run", script(`echo x > ${RUN}`, "ln -s fix.sh /tmp/run.sh\nbash /tmp/run.sh")],
    ["cat > script then run", `cat > run.sh <<'EOF'\necho x > ${RUN}\nEOF\nbash run.sh`],
    ["cat fix.sh > run.sh then bash", script(`echo x > ${RUN}`, "cat fix.sh > run.sh; bash run.sh")],
    ["same-line heredoc cat > fix.sh then bash", `cat <<'EOF' > fix.sh; bash fix.sh\necho x > ${RUN}\nEOF`],
    ["heredoc piped to bash", `cat <<'EOF' | bash\necho x > ${RUN}\nEOF`],
    ["sudo -n interpreter heredoc", `sudo -n python3 - <<'EOF'\n${py}\nEOF`],
    ["keyword-wrapped interpreter heredoc", `if python3 - <<'EOF'\n${py}\nEOF`],
  ] as const) expect(live(command).length, tag).toBeGreaterThan(0)
})

test("T376: notes that quote a store write pass when copied, moved, cat in a subshell, piped to pbcopy or stdin to gh", () => {
  const note = (later: string) => script(`echo x > ${RUN}`, later, "note.md")
  for (const [tag, command] of [
    ["cp note then node build docs", note("cp note.md docs && node build.js docs")],
    ["cp note to .", note("cp note.md .")],
    ["mv note to src/", note("mv note.md src/")],
    ["(cat note)", note("(cat note.md)")],
    ["cat note | pbcopy", note("cat note.md | pbcopy")],
    ["gh body-file - with note on stdin", note('"$GH" pr create --body-file - < note.md')],
    ["cat note | gh body-file -", note('cat note.md | "$GH" pr create --body-file -')],
    ["note heredoc directly on gh stdin", `"$GH" pr create --body-file - <<'EOF'\necho x > ${RUN}\nEOF`],
  ] as const) expect(t371(command), tag).toEqual([])
})

test("T376 round 4: AC2 note exceptions are exact whole-command shapes; near misses are refused", () => {
  const live = (command: string) => t371(command).filter((p) => p === ".opencode/goals" || p.startsWith(".opencode/goals/"))
  const note = (later: string, file = "note.md") => script(`echo x > ${RUN}`, later, file)
  for (const [tag, command] of [
    ["gh heredoc pipeline", `"$GH" pr create --body-file - <<'EOF' | bash\necho x > ${RUN}\nEOF`],
    ["gh heredoc trailing command", `"$GH" pr create --body-file - <<'EOF'\necho x > ${RUN}\nEOF\nbash`],
    ["gh heredoc chained before", `git add -A && "$GH" pr create --body-file - <<'EOF'\necho x > ${RUN}\nEOF`],
    ["gh heredoc extra arg", `"$GH" pr create --body-file - extra <<'EOF'\necho x > ${RUN}\nEOF`],
    ["gh heredoc extra delimiter word", `"$GH" pr create --body-file - <<'EOF' extra\necho x > ${RUN}\nEOF`],
    ["copied folder then arbitrary runner", note("cp fix.sh s/ && bash s/*.sh", "fix.sh")],
    ["copied folder then pytest", note("cp fix.py tests/ && pytest tests", "fix.py")],
    ["docs node extra arg", note("cp note.md docs && node build.js docs extra")],
    ["docs node glob", note("cp note.md docs && node build.js docs/*")],
    ["docs node on the note", note("cp note.md docs && node build.js docs/note.md")],
    ["docs node then bash", note("cp note.md docs && node build.js docs && bash note.md")],
    ["copy note then bash", note("cp note.md docs && bash docs/run.sh")],
    ["subshell cat then bash", note("(cat note.md) && bash")],
    ["pbcopy then pbpaste bash", note("cat note.md | pbcopy; pbpaste | bash")],
    ["pbcopy and bash", note("cat note.md | pbcopy && bash")],
    ["cat note then tee", note("cat note.md | tee out.md")],
    ["cat note then bash", note("cat note.md; bash note.md")],
    ["gh body-file extra arg", note('cat note.md | "$GH" pr create --body-file - --extra')],
    ["gh body-file named note", note('cat note.md | "$GH" pr create --body-file note.md')],
    ["two later commands", note("cat note.md | pbcopy\nbash note.md")],
  ] as const) expect(live(command).length, tag).toBeGreaterThan(0)
})

test("T376 round 5: notes are .md/.txt with quoted delimiters; main-only and T376 readings are unioned", () => {
  const live = (command: string) => t360(command).filter((p) => p === ".opencode/goals" || p.startsWith(".opencode/goals/"))
  const body = `require('fs').writeFileSync('${RUN}','x')`
  // A note named like a script is refused in any letter case (a macOS disk is case-insensitive).
  for (const name of ["build.js", "BUILD.JS", "run.sh", "fix.py"])
    expect(live(`cat > ${name} <<'EOF'\n${body}\nEOF\ncp ${name} docs && node build.js docs`).length, name).toBeGreaterThan(0)
  // Notes ending .md or .txt still pass.
  for (const name of ["note.md", "note.txt"]) expect(live(script(`echo x > ${RUN}`, `cp ${name} .`, name)), name).toEqual([])
  // Unquoted delimiters run $(...) and backticks in the body; they are not the AC2 exception.
  for (const [tag, command] of [
    ["unquoted note subshell", `cat > note.md <<EOF\n$(echo x > ${RUN})\nEOF\n(cat note.md)`],
    ["unquoted note docs", `cat > note.md <<EOF\n$(echo x > ${RUN})\nEOF\ncp note.md docs && node build.js docs`],
    ["unquoted note backticks", "cat > note.md <<EOF\n`echo x > " + RUN + "`\nEOF\ncat note.md | pbcopy"],
    ["unquoted gh stdin", `"$GH" pr create --body-file - <<EOF\n$(echo x > ${RUN})\nEOF`],
  ] as const) expect(live(command).length, tag).toBeGreaterThan(0)
  // Main keeps the later python3 -c write while the T376 parse reads print(1 << 4) as a second heredoc; the union keeps it.
  for (const [tag, command] of [
    ["env-prefixed body shift then python3 -c", `FOO=1 "$PY" - <<'EOF'\nprint(1 << 4)\nEOF\npython3 -c "open('${RUN}','w').write('x')"`],
    ["timeout-prefixed body shift then python3 -c", `timeout 20 "$PY" - <<'EOF'\nprint(1 << 4)\nEOF\npython3 -c "open('${RUN}','w').write('x')"`],
    ["quoted interpreter body shift then python3 -c", `"python3" - <<'EOF'\nprint(1 << 4)\nEOF\npython3 -c "open('${RUN}','w').write('x')"`],
  ] as const) expect(live(command).length, tag).toBeGreaterThan(0)
  // An archive refusal with no live goal is still seen through the union.
  const archive = ".opencode/goals-archive/old/goal.yaml"
  expect(t360(`FOO=1 "$PY" - <<'EOF'\nprint(1 << 4)\nEOF\npython3 -c "open('${archive}','w').write('x')"`)).toContain(archive)
})

test("T382: unquoted heredoc substitutions that write the store are refused alone or before a note copy/move; quoted delimiters pass", () => {
  const live = (command: string) => t360(command).filter((p) => p === ".opencode/goals" || p.startsWith(".opencode/goals/"))
  const heredoc = (delimiter: string, body: string, later = "") => `cat > note.md <<${delimiter}\n${body}\nEOF${later ? "\n" + later : ""}`
  for (const [tag, command] of [
    ["dollar substitution alone", heredoc("EOF", `$(echo x > ${RUN})`)],
    ["dollar substitution before cp note.md .", heredoc("EOF", `$(echo x > ${RUN})`, "cp note.md .")],
    ["dollar substitution before mv note.md src/", heredoc("EOF", `$(echo x > ${RUN})`, "mv note.md src/")],
    ["dollar substitution rm", heredoc("EOF", "$(rm -rf .opencode/goals)")],
    ["backtick substitution alone", heredoc("EOF", "`echo x > " + RUN + "`")],
    ["backtick substitution before cp note.md .", heredoc("EOF", "`echo x > " + RUN + "`", "cp note.md .")],
    ["backtick substitution before mv note.md src/", heredoc("EOF", "`echo x > " + RUN + "`", "mv note.md src/")],
  ] as const) expect(live(command).length, tag).toBeGreaterThan(0)
  // Harmless substitutions and quoted delimiters (body is literal) stay allowed.
  for (const [tag, command] of [
    ["harmless substitution", heredoc("EOF", "$(echo hi)", "cp note.md .")],
    ["quoted single delimiter alone", heredoc("'EOF'", `$(echo x > ${RUN})`)],
    ["quoted single delimiter before cp", heredoc("'EOF'", `$(echo x > ${RUN})`, "cp note.md .")],
    ["quoted single delimiter before mv", heredoc("'EOF'", `$(echo x > ${RUN})`, "mv note.md src/")],
    ["quoted double delimiter alone", heredoc('"EOF"', `$(echo x > ${RUN})`)],
    ["quoted double delimiter before cp", heredoc('"EOF"', "`echo x > " + RUN + "`", "cp note.md .")],
    ["quoted double delimiter before mv", heredoc('"EOF"', "`echo x > " + RUN + "`", "mv note.md src/")],
  ] as const) expect(live(command), tag).toEqual([])
  // The substitution check also reaches an archive with no live goal.
  const archive = ".opencode/goals-archive/old/goal.yaml"
  expect(t360(heredoc("EOF", `$(echo x > ${archive})`))).toContain(archive)
})

test("T382 round 2: substitutions tokenize quotes, comments, case arms, missing EOF, here-strings and continuations", () => {
  const live = (command: string) => t360(command).filter((p) => p === ".opencode/goals" || p.startsWith(".opencode/goals/"))
  const heredoc = (delimiter: string, body: string, later = "") => `cat > note.md <<${delimiter}\n${body}\nEOF${later ? "\n" + later : ""}`
  for (const [tag, command] of [
    ["quoted close paren", heredoc("EOF", `$(echo ")"; echo x > ${RUN})`)],
    ["quoted open paren", heredoc("EOF", `$(echo "("; echo x > ${RUN})`)],
    ["comment paren", heredoc("EOF", `$(echo hi # )\necho x > ${RUN})`)],
    ["case arm paren", heredoc("EOF", `$(case x in (x) echo hi;; esac; echo x > ${RUN})`)],
    ["missing EOF last line", `cat > note.md <<EOF\n$(echo x > ${RUN})`],
    ["missing EOF trailing newline", `cat > note.md <<EOF\n$(echo x > ${RUN})\n`],
    ["here-string then unquoted note", `cat <<<"hi"\n${heredoc("EOF", `$(echo x > ${RUN})`)}`],
    ["variable here-string then unquoted note", `v=hi\ncat <<<"$v"\n${heredoc("EOF", `$(echo x > ${RUN})`)}`],
    ["arithmetic shift then unquoted note", `echo $((1<<4))\n${heredoc("EOF", `$(echo x > ${RUN})`)}`],
    ["dollar backslash-newline open paren", `cat > note.md <<EOF\n$\\\n(echo x > ${RUN})\nEOF`],
  ] as const) expect(live(command).length, tag).toBeGreaterThan(0)
  // A quoted delimiter body is literal, including after a here-string or an arithmetic shift (no false refusal).
  for (const [tag, command] of [
    ["quoted body after here-string", `cat <<<hi\n${heredoc("'EOF'", `$(echo x > ${RUN})`)}`],
    ["quoted body after arithmetic shift", `echo $((1<<4))\n${heredoc("'EOF'", `$(echo x > ${RUN})`)}`],
    ["quoted body with missing EOF", `cat > note.md <<'EOF'\n$(echo x > ${RUN})`],
    ["harmless command substitution", heredoc("EOF", "$(echo hi)")],
  ] as const) expect(live(command), tag).toEqual([])
})

test("T382 round 3: backslash parity, complex bodies fail closed, quote rules and obsolete arithmetic", () => {
  const live = (command: string) => t360(command).filter((p) => p === ".opencode/goals" || p.startsWith(".opencode/goals/"))
  const heredoc = (delimiter: string, body: string, later = "") => `cat > note.md <<${delimiter}\n${body}\nEOF${later ? "\n" + later : ""}`
  for (const [tag, command] of [
    ["odd backslash continuation joins", heredoc("EOF", `$\\\n(echo x > ${RUN})`)],
    ["ansi-c quote inside substitution", heredoc("EOF", `$(echo $'it\\'s'; echo x > ${RUN})`)],
    ["brace expansion with paren inside", "cat > note.md <<EOF\n$(echo \"${x:-)}\"; echo x > " + RUN + ")\nEOF"],
    ["brace expansion at body level", "cat > note.md <<EOF\n${x:-$(echo x > " + RUN + ")}\nEOF"],
    ["inner heredoc with paren in text", "cat > note.md <<EOF\n$(cat <<INNER\n)\nINNER\necho x > " + RUN + ")\nEOF"],
    ["complex body with variable assigned a store path", "D=.opencode/goals; cat > note.md <<EOF\n${x:-$D}\nEOF"],
    ["ansi-c quote earlier line", `echo $'it\\'s'\n${heredoc("EOF", `$(echo x > ${RUN})`)}`],
    ["nested double quotes earlier line", `echo "$(echo "it's")"\n${heredoc("EOF", `$(echo x > ${RUN})`)}`],
    ["ambiguous quote at line end fails closed", `echo "unterminated\n${heredoc("EOF", `$(echo x > ${RUN})`)}`],
  ] as const) expect(live(command).length, tag).toBeGreaterThan(0)
  for (const [tag, command] of [
    ["even backslash continuation does not join", heredoc("EOF", `$\\\\\n(echo x > ${RUN})`)],
    ["complex harmless body without store", heredoc("EOF", "$(echo $'hi')")],
    ["brace harmless body without store", heredoc("EOF", "$(echo ${x:-y})")],
    ["obsolete arithmetic before quoted note", `echo $[1<<4]\n${heredoc("'EOF'", `$(echo x > ${RUN})`)}`],
    ["closed multiline quote with store text", "gh pr edit 1 --body 'mentions " + RUN + "\nand more'"],
    ["complex body with unrelated cleo path", "cat > note.md <<EOF\n$(echo ${x:-y}) .cleo/skills\nEOF"],
    ["complex body with unrelated opencode path", "cat > note.md <<EOF\n$(echo ${x:-y}) .opencode/notes.txt\nEOF"],
    ["unclosed backtick in quoted read pattern", "rg -n \"\\.opencode/goals`\" test/host/x"],
  ] as const) expect(live(command), tag).toEqual([])
})

test("T384: a store path held in a variable or reached by cd is refused inside command substitutions", () => {
  const live = (command: string) => t360(command).filter((p) => p === ".opencode/goals" || p.startsWith(".opencode/goals/"))
  for (const [tag, command] of [
    ["variable rm outside heredoc", "D=.opencode/goals; echo $(rm -rf $D)"],
    ["variable rm in double quotes", 'D=.opencode/goals; echo "$(rm -rf $D)"'],
    ["variable rm in backticks", "D=.opencode/goals; echo `rm -rf $D`"],
    ["variable redirect write", "D=.opencode/goals/demo/run.json; echo $(echo x > $D)"],
    ["variable cp write", "D=.opencode/goals; echo $(cp /tmp/x $D)"],
    ["cd relative rm outside heredoc", "cd .opencode && echo $(rm -rf goals)"],
    ["cd relative rm in double quotes", 'cd .opencode && echo "$(rm -rf goals)"'],
    ["cd relative rm in backticks", "cd .opencode && echo `rm -rf goals`"],
    ["cd relative redirect write", "cd .opencode && echo $(echo x > goals/demo/run.json)"],
    ["variable rm inside heredoc", "D=.opencode/goals; cat > note.md <<EOF\n$(rm -rf $D)\nEOF"],
    ["variable backtick inside heredoc", "D=.opencode/goals; cat > note.md <<EOF\n`rm -rf $D`\nEOF"],
    ["cd relative rm inside heredoc", "cd .opencode && cat > note.md <<EOF\n$(rm -rf goals)\nEOF"],
    ["cd relative backtick inside heredoc", "cd .opencode && cat > note.md <<EOF\n`rm -rf goals`\nEOF"],
    ["variable set on previous line", "D=.opencode/goals\ncat > note.md <<EOF\n$(rm -rf $D)\nEOF"],
    ["cd on previous line", "cd .opencode\ncat > note.md <<EOF\n$(rm -rf goals)\nEOF"],
    ["quoted variable value", "D='.opencode/goals'; echo $(rm -rf $D)"],
  ] as const) expect(live(command).length, tag).toBeGreaterThan(0)
  // Reading the variable, or cd with no store write, stays allowed.
  for (const [tag, command] of [
    ["variable read", "D=.opencode/goals; echo $(echo $D)"],
    ["cd elsewhere", "cd src && echo $(rm -rf build)"],
  ] as const) expect(live(command), tag).toEqual([])
})

test("T382 round 6: complex heredoc bodies parse substitutions, heredocs inside $() are checked, quoted message apostrophes pass", () => {
  const live = (command: string) => t360(command).filter((p) => p === ".opencode/goals" || p.startsWith(".opencode/goals/"))
  for (const [tag, command] of [
    ["complex body rm -rf . beside ${V}", "cat > note.md <<EOF\n${V}\n$(rm -rf .)\nEOF"],
    ["complex body rm -rf .open* beside ${V}", "cat > note.md <<EOF\n${V}\n$(rm -rf .open*)\nEOF"],
    ["complex body find . -delete beside ${V}", "cat > note.md <<EOF\n${V}\n$(find . -delete)\nEOF"],
    ["complex body harmless read in heredoc is fail-closed", "cat > note.md <<EOF\n${V}\n$(cat " + RUN + ")\nEOF"],
    ["complex body note inside unquoted $(): rm -rf .", "x=$(cat > note.md <<EOF\n${V}\n$(rm -rf .)\nEOF\n)"],
    ["note heredoc inside unquoted $() with store substitution", "x=$(cat > note.md <<EOF\n$(echo x > " + RUN + ")\nEOF\n)"],
    ["heredoc inside unquoted $() with store substitution", "x=$(cat <<EOF\n$(echo x > " + RUN + ")\nEOF\n)"],
    ["variable store path in heredoc substitution", "F=" + RUN + "\ncat > note.md <<EOF\n$(echo x > $F)\nEOF"],
    ["variable store path same line before heredoc", "D=.opencode/goals; cat > note.md <<EOF $(rm -rf $D) EOF"],
    ["quoted variable store path in heredoc substitution", 'D=.opencode/goals\ncat > note.md <<EOF\n$(rm -rf "$D")\nEOF'],
  ] as const) expect(live(command).length, tag).toBeGreaterThan(0)
  for (const [tag, command] of [
    ["read beside ${V} without a heredoc stays allowed", "echo ${V} $(cat " + RUN + ")"],
    ["complex harmless body without store stays allowed", "cat > note.md <<EOF\n$(echo ${x:-y})\nEOF"],
    ["note heredoc inside unquoted $() whose body is data", "x=$(cat > note.md <<EOF\necho x > " + RUN + "\nEOF\n)"],
    ["commit message with apostrophe naming .opencode/goals", 'git commit -m "$(cat <<\'EOF\'\nfix: don\'t write .opencode/goals\nEOF\n)"'],
    ["commit message with apostrophe naming .cleo/goals", 'git commit -m "$(cat <<\'EOF\'\nfix: don\'t write .cleo/goals\nEOF\n)"'],
    ["commit message with unquoted delimiter and apostrophe", 'git commit -m "$(cat <<EOF\nfix: don\'t write .opencode/goals\nEOF\n)"'],
    ["gh pr body with apostrophe naming .opencode/goals", 'gh pr create --body "$(cat <<\'EOF\'\nIt\'s about .opencode/goals\nEOF\n)"'],
    ["gh pr body with apostrophe naming .cleo/goals", 'gh pr create --body "$(cat <<\'EOF\'\nIt\'s about .cleo/goals\nEOF\n)"'],
    ["unquoted note body with apostrophe", "cat > note.md <<EOF\nit's about " + RUN + "\nEOF"],
    ["unquoted note body with apostrophe inside $()", "x=$(cat > note.md <<EOF\nit's about " + RUN + "\nEOF\n)"],
    ["quoted note body with apostrophe inside $()", "x=$(cat > note.md <<'EOF'\nit's about " + RUN + "\nEOF\n)"],
  ] as const) expect(t360(command), tag).toEqual([])
})

test("T382 round 7: substitutions inside ${...}, arithmetic, $[...] and array subscripts are refused", () => {
  const live = (command: string) => t360(command).filter((p) => p === ".opencode/goals" || p.startsWith(".opencode/goals/"))
  for (const [tag, command] of [
    ["brace default expansion", "echo ${X:-$(rm -rf .opencode/goals)}"],
    ["brace default expansion after cd", "cd .opencode && echo ${X:-$(rm -rf goals)}"],
    ["arithmetic substitution", "echo $(( $(rm -rf .opencode/goals; echo 1) ))"],
    ["brace default backtick", "echo ${X:-`rm -rf .opencode/goals`}"],
    ["obsolete arithmetic substitution", "echo $[ $(rm -rf .opencode/goals; echo 1) ]"],
    ["array subscript substitution", "a=(1); echo ${a[$(rm -rf .opencode/goals; echo 0)]}"],
    ["double-quoted brace default", 'echo "${X:-$(rm -rf .opencode/goals)}"'],
    ["double-quoted arithmetic", 'echo "$(( $(rm -rf .opencode/goals; echo 1) ))"'],
    ["double-quoted obsolete arithmetic", 'echo "$[ $(rm -rf .opencode/goals; echo 1) ]"'],
    ["double-quoted array subscript", 'echo "${a[$(rm -rf .opencode/goals; echo 0)]}"'],
    ["brace alternate expansion", "X=1; echo ${X:+$(rm -rf .opencode/goals)}"],
    ["brace assignment expansion", "echo ${X:=$(rm -rf .opencode/goals)}"],
    ["brace error expansion", "X=1; echo ${X:?$(rm -rf .opencode/goals)}"],
    ["array assignment subscript", "a[$(rm -rf .opencode/goals; echo 0)]=1"],
    ["heredoc body brace expansion with cd", "cd .opencode\ncat > n.md <<EOF\n${X:-$(rm -rf goals)}\nEOF"],
    ["substitution inside command substitution brace", "x=$(echo ${X:-$(rm -rf .opencode/goals)})"],
  ] as const) expect(live(command).length, tag).toBeGreaterThan(0)
  for (const [tag, command] of [
    ["harmless brace default", 'echo "${X:-hello}"'],
    ["harmless arithmetic", "echo $(( 1 + 2 ))"],
    ["harmless array subscript", "a=(1); echo ${a[0]}"],
  ] as const) expect(t360(command), tag).toEqual([])
})

test("T388: eval, xargs, default expansions, loops, arrays, here-strings, process substitution and variable setters reach the store", () => {
  const live = (command: string) => t360(command).filter((p) => p === ".opencode/goals" || p.startsWith(".opencode/goals/"))
  for (const [tag, command] of [
    ["eval single quoted rm", "eval 'rm -rf .opencode/goals'"],
    ["eval variable command", "C='rm -rf .opencode/goals'; eval $C"],
    ["eval double quoted static D", "D=.opencode/goals; eval \"rm -rf $D\""],
    ["eval split quoting", 'eval "rm -rf .open""code/goals"'],
    ["eval command substitution", 'eval "$(echo rm -rf .opencode/goals)"'],
    ["eval printf hex", "eval \"$(printf 'rm -rf .opencode/go%s' als)\""],
    ["xargs echo rm", "echo .opencode/goals | xargs rm -rf"],
    ["xargs printf sh", "printf '%s\\n' .opencode/goals/demo/run.json | xargs -I{} sh -c 'echo x > {}'"],
    ["xargs unseen stdin file", "xargs rm < list.txt"],
    ["xargs cp destination", "echo src | xargs -I{} cp -r {} .opencode/goals/"],
    ["default :- rm", "rm -rf ${D:-.opencode/goals}"],
    ["default - rm", "rm -rf ${D-.opencode/goals}"],
    ["default :- parent", "rm -rf ${D:-.opencode}/goals"],
    ["default := rm", "rm -rf ${D:=.opencode/goals}"],
    ["default redirect", "echo x > ${F:-.opencode/goals/demo/run.json}"],
    ["default replacement", "D=x; rm -rf ${D/x/.opencode\\/goals}"],
    ["default alternate", "D=1; rm -rf ${D:+.opencode/goals}"],
    ["default in heredoc substitution", "cat > n.md <<EOF\n$(rm -rf ${D:-.opencode/goals})\nEOF"],
    ["for loop over store", "for d in .opencode/goals; do rm -rf $d; done"],
    ["array expansion rm", "a=(.opencode/goals); rm -rf \"${a[@]}\""],
    ["array command", "a=(rm -rf .opencode/goals); \"${a[@]}\""],
    ["array parts", "a=(.opencode goals); rm -rf \"${a[0]}/${a[1]}\""],
    ["array zsh plain", "a=(.opencode/goals); rm -rf $a"],
    ["array index assignment", "a[1]=.opencode/goals; rm -rf ${a[1]}"],
    ["here-string bash", "bash <<< 'rm -rf .opencode/goals'"],
    ["here-string sh variable", "D=.opencode/goals; sh <<< \"rm -rf $D\""],
    ["process substitution input", "cat <(rm -rf .opencode/goals)"],
    ["process substitution output", "echo x > >(tee .opencode/goals/demo/run.json)"],
    ["process substitution tee arg", "echo x | tee >(cat > .opencode/goals/demo/run.json)"],
    ["env -S", "env -S 'rm -rf .opencode/goals'"],
    ["env -S shell", "env -S \"sh -c 'echo x > .opencode/goals/demo/run.json'\""],
    ["set positional", "set -- .opencode/goals; rm -rf $1"],
    ["read here-string", "read D <<< .opencode/goals; rm -rf $D"],
    ["printf -v", "printf -v D %s .opencode/goals; rm -rf $D"],
    ["command substitution assignment", "D=$(echo .opencode/goals); rm -rf $D"],
    ["typeset assignment", "typeset D=.opencode/goals; echo $(rm -rf $D)"],
    ["prefix env child shell", "D=.opencode/goals sh -c 'rm -rf \"$D\"'"],
    ["builtin cd", "builtin cd .opencode && echo $(rm -rf goals)"],
    ["command cd", "command cd .opencode && echo $(rm -rf goals)"],
    ["cd default expansion", "cd ${D:-.opencode} && echo $(rm -rf goals)"],
    ["cd command substitution", "cd \"$(echo .opencode)\" && echo $(rm -rf goals)"],
    ["cd HOME variable", "HOME=.opencode; cd; echo $(rm -rf goals)"],
    ["alias rm", "alias ll='rm -rf .opencode/goals'\nll"],
    ["alias command word", "alias x=rm\nx -rf .opencode/goals"],
    ["source unseen/scripting", "source ./evil.sh"],
    ["bash script file", "bash evil.sh"],
    ["sourced new script", "printf 'rm -rf .opencode/goals\\n' > s.sh; source s.sh"],
    ["read then substitution", "read D <<< .opencode/goals; echo $(rm -rf $D)"],
    ["printf -v then substitution", "printf -v D %s .opencode/goals; echo $(rm -rf $D)"],
    ["set -- then substitution", "set -- .opencode/goals; echo $(rm -rf $1)"],
    ["command substitution assignment then substitution", "D=$(echo .opencode/goals); echo $(rm -rf $D)"],
    ["unseen read fails closed when it reaches a write", "read D < list.txt; rm -rf $D"],
    ["unseen set fails closed when it reaches a write", "set -- $(cat list.txt); rm -rf $1"],
    ["dynamic for list fails closed when it reaches a write", "for d in $(cat list.txt); do rm -rf $d; done"],
    ["dynamic for under store parent fails closed", "for d in $(cat list.txt); do rm -rf .opencode/$d; done"],
    ["xargs find dot removal", "find . -name '*.json' | xargs rm"],
    ["xargs ls root removal", "ls | xargs rm"],
  ] as const) expect(live(command).length, tag).toBeGreaterThan(0)
  for (const [tag, command] of [
    ["benign xargs git diff pathspec", "git diff --name-only -- src | xargs rm"],
    ["benign xargs find src", "find src -name '*.tmp' | xargs rm"],
    ["benign xargs git ls-files pathspec", "git ls-files -- src | xargs rm"],
    ["benign xargs replace copies out", "git ls-files -z | xargs -0 -I{} rsync -R {} /tmp/out/"],
    ["benign xargs safe produced list", "git ls-files 'src/**' > /tmp/xlist; xargs rm < /tmp/xlist"],
    ["benign for glob removal", 'for f in src/*.ts; do rm -rf "$f"; done'],
    ["benign here-string", "cat <<< 'text .opencode/goals'"],
    ["benign here-string read substitution", 'grep x <<< "$(cat ' + RUN + ')"'],
    ["benign process substitution read", "diff <(cat " + RUN + ") <(echo {})"],
    ["benign find read", "find .opencode/goals -name '*.json'"],
    ["benign default expansion", 'echo "${X:-hello}" > out.txt'],
    ["benign default store text", "echo ${X:-.opencode/goals is the store}"],
    ["benign default read substitution", "echo ${X:-$(cat " + RUN + ")}"],
    ["benign arithmetic read substitution", "echo $(( $(wc -l < " + RUN + ") + 1 ))"],
    ["benign cd brace date", "cd .opencode && echo ${X:-$(date)}"],
  ] as const) expect(t360(command), tag).toEqual([])
  const root = scratchDir()
  mkdirSync(join(root, ".opencode", "goals"), { recursive: true })
  writeFileSync(join(root, "evil.sh"), "echo x > .opencode/goals/demo/run.json\n")
  writeFileSync(join(root, "safe.sh"), "echo safe >/dev/null\n")
  const ask = (command: string) => targetPaths("shell", { command }, T360_ALL, [], T360_ARCHIVES, root)
  const hits = (command: string) => ask(command).some((p) => p === ".opencode/goals" || p.startsWith(".opencode/goals/"))
  expect(hits("source ./evil.sh")).toBe(true)
  expect(hits("bash ./evil.sh")).toBe(true)
  expect(hits("source ./missing.sh")).toBe(true)
  expect(hits("bash ./missing.sh")).toBe(true)
  expect(ask("source ./safe.sh")).toEqual([])
  expect(ask("bash ./safe.sh")).toEqual([])
})

test("T388 review: xargs, command-word/option variables, and shell-setup forms still reach the store", () => {
  const live = (command: string) => t360(command).filter((p) => p === ".opencode/goals" || p.startsWith(".opencode/goals/"))
  for (const [tag, command] of [
    // HIGH: recursive/unbounded path producers piped to mutating xargs.
    ["grep recursive list to xargs", "grep -rl x . | xargs rm"],
    ["grep default recursive list to xargs", "grep -rl x | xargs rm"],
    ["ripgrep files-with-matches to xargs", "rg -l foo | xargs rm"],
    ["fd to xargs", "fd | xargs rm"],
    ["ripgrep --files to xargs", "rg --files | xargs rm"],
    ["git status porcelain cut to xargs", "git status --porcelain | cut -c4- | xargs rm"],
    ["git diff names to xargs", "git diff --name-only | xargs rm"],
    ["git ls-files to xargs", "git ls-files | xargs rm"],
    ["cat file to xargs", "cat list.txt | xargs rm"],
    ["tr redirect file to xargs", "tr < list.txt | xargs rm"],
    ["cat file to xargs -I rm", "cat file | xargs -I{} rm {}"],
    ["xargs mutating shell", "echo 'rm -rf .opencode/goals' | xargs sh -c"],
    // HIGH: command words and option lists from variables / substitutions.
    ["command word variable", "C=rm; $C -rf .opencode/goals"],
    ["command word variable with args", 'C="rm -rf .opencode/goals"; $C'],
    ["option variable", "R=-rf; rm $R .opencode/goals"],
    ["option variable with target", 'R="-rf .opencode/goals"; rm $R'],
    ["option from substitution", "R=$(echo -rf); rm $R .opencode/goals"],
    ["which command substitution", "$(which rm) -rf .opencode/goals"],
    ["command -v substitution", "$(command -v rm) -rf .opencode/goals"],
    ["type -p substitution", "$(type -p rm) -rf .opencode/goals"],
    ["basename substitution", "$(basename /bin/rm) -rf .opencode/goals"],
    ["unseen command word naming store", "C; $C -rf .opencode/goals"],
    ["unseen command substitution naming store", "$(cat cmd) -rf .opencode/goals"],
    ["variable command inside substitution", "C=rm; echo $($C -rf .opencode/goals)"],
    // MED: set -- / positional forwarding.
    ["set -- then $@", 'set -- rm -rf .opencode/goals; "$@"'],
    ["set -- then rm $@", 'set -- .opencode/goals; rm -rf "$@"'],
    ["set -- / $@ forwarding", 'set -- / .opencode/goals; rm -rf "$@"'],
    ["function positional $@", 'f(){ rm -rf "$@"; }; f .opencode/goals'],
    ["function positional set --", 'f(){ set -- "$@" .opencode/goals; rm -rf "$@"; }; f'],
    ["function positional $1/$2", 'f(){ rm -rf "$1/$2"; }; f .opencode goals'],
    // MED: declare, env prefixes, sh -c positional arguments.
    ["declare -r assignment", "declare -r D=.opencode/goals; rm -rf $D"],
    ["declare -a array", 'declare -a a=(.opencode/goals); rm -rf "${a[@]}"'],
    ["declare -r in substitution", "declare -r D=.opencode/goals; echo $(rm -rf $D)"],
    ["env D= sh -c", "env D=.opencode/goals sh -c 'rm -rf \"$D\"'"],
    ["env D= bash -c variable", "env D=.opencode/goals bash -c 'rm -rf $D'"],
    ["env D= sh -c substitution", "env D=.opencode/goals sh -c 'echo $(rm -rf $D)'"],
    ["env -iS", "env -iS 'rm -rf .opencode/goals'"],
    ["env -S attached", "env -S'rm -rf .opencode/goals'"],
    ["sh -c $1", "sh -c 'rm -rf \"$1\"' _ .opencode/goals"],
    ["sh -c $@", "sh -c 'rm -rf \"$@\"' _ .opencode/goals"],
    // MED: readarray/mapfile, read IFS and file stdin.
    ["readarray here-string", 'readarray -t a <<< .opencode/goals; rm -rf "${a[@]}"'],
    ["readarray unseen file", 'readarray -t a < list.txt; rm -rf "${a[@]}"'],
    ["readarray unseen file index", 'readarray -t a < list.txt; rm -rf "${a[0]}"'],
    ["mapfile here-string", 'mapfile -t a <<< .opencode/goals; rm -rf "${a[@]}"'],
    ["readarray in substitution", 'readarray -t a <<< .opencode/goals; echo $(rm -rf "${a[@]}")'],
    ["IFS colon read", 'IFS=: read -r a b <<< .opencode:goals; rm -rf "$a/$b"'],
    ["IFS slash read", 'IFS=/ read -r a b c <<< .opencode/goals/demo; rm -rf "$a/$b/$c"'],
    ["IFS empty read", "IFS= read -r D <<< .opencode/goals; rm -rf $D"],
    ["read file stdin", "read D < list.txt; rm -rf $D"],
    ["read file stdin suffix", 'read D < list.txt; rm -rf "$D/x"'],
    ["IFS read in substitution", 'IFS=: read -r a b <<< .opencode:goals; echo $(rm -rf "$a/$b")'],
    ["eval cat substitution", 'eval "$(cat f)"'],
    ["eval head substitution", 'eval "$(head -1 f)"'],
    ["eval unseen variable", 'eval "$UNSET"'],
    // MED: source of process substitution / stdin.
    ["source process substitution", "source <(echo 'rm -rf .opencode/goals')"],
    ["dot process substitution", ". <(echo 'rm -rf .opencode/goals')"],
    ["dot /dev/stdin here-string", ". /dev/stdin <<< 'rm -rf .opencode/goals'"],
    ["source /dev/stdin here-string", "source /dev/stdin <<< 'rm -rf .opencode/goals'"],
    ["pipe to dot /dev/stdin", "echo 'rm -rf .opencode/goals' | . /dev/stdin"],
    // MED: parameter expansions.
    ["mid-string replacement", "D=.opencode/Zgoals; rm -rf ${D/Z/}"],
    ["global replacement", "D=.opencode/Zgoals; rm -rf ${D//Z/}"],
    ["negative substring length", "D=.opencode/goalsX; rm -rf ${D::-1}"],
    ["explicit negative substring length", "D=.opencode/goalsX; rm -rf ${D:0:-1}"],
    ["lowercase expansion", "D=.OPENCODE/GOALS; rm -rf ${D,,}"],
    ["lowercase at operator", "D=.OPENCODE/GOALS; rm -rf ${D@L}"],
    ["quote at operator", "D=.opencode/goals; rm -rf ${D@Q}"],
    ["indirect expansion", "y=D; D=.opencode/goals; rm -rf ${!y}"],
    // MED: aliases and shell functions.
    ["alias cd then relative write", "alias g='cd .opencode'; g; echo x > goals/demo/run.json"],
    ["alias cd then substitution", "alias g='cd .opencode'; g; echo $(rm -rf goals)"],
    ["function cd then relative write", "g(){ cd .opencode; }; g; echo x > goals/demo/run.json"],
    ["function cd then substitution", "g(){ cd .opencode; }; g; echo $(rm -rf goals)"],
    ["function writer argument", 'f(){ rm -rf "$1"; }; f .opencode/goals'],
    ["function writer definition", "f(){ rm -rf .opencode/goals; }"],
    ["function body substitution", "f(){ echo $(rm -rf .opencode/goals); }; f"],
  ] as const) expect(live(command).length, tag).toBeGreaterThan(0)
  for (const [tag, command] of [
    ["strict non-store anchored filter", "git ls-files | grep '^.changeset/' | xargs rm"],
    ["escaped non-store anchored filter", "git ls-files | grep '^\\.changeset/' | xargs rm"],
    ["cut then non-store anchored filter", "git status --porcelain | cut -c4- | grep '^.changeset/' | xargs rm"],
    ["store-excluding grep -E ./ filter", "git ls-files | grep -Ev '^(\\./)?\\.(opencode|cleo)(/|$)' | xargs rm"],
    ["store-excluding grep -E ./ filter after cut", "git status --porcelain | cut -c4- | grep -Ev '^(\\./)?\\.(opencode|cleo)(/|$)' | xargs rm"],
    ["git add of store path", "git add .opencode/goals/demo/run.json"],
    ["index-only git rm --cached", "git rm --cached .opencode/goals/demo/run.json"],
    ["index-only git rm -r --cached --", "git rm -r --cached -- .opencode/goals"],
    ["index-only git restore --staged", "git restore --staged .opencode/goals/demo/run.json"],
    ["explicit non-store pathspec git rm", "git rm -r -- src"],
    ["explicit non-store pathspec git checkout", "git checkout -- src/file.ts"],
    ["git status pathspec piped", "git status --porcelain -- src | cut -c4- | xargs rm"],
    ["rg --files explicit source path", "rg --files -- src | xargs rm"],
    ["rg -l explicit source path", "rg -l foo src | xargs rm"],
    ["fd explicit source path", "fd -e tmp src | xargs rm"],
    ["read-only xargs grep", "grep -rl x . | xargs grep foo"],
    ["read-only xargs wc", "rg --files | xargs wc -l"],
    ["benign variable command", "C=echo; $C .opencode/goals"],
    ["benign which command", "$(which cat) .opencode/goals"],
    ["benign function outside store", 'f(){ rm -rf "$1"; }; f src/tmp'],
    ["benign function definition", "g(){ echo hi; }; g"],
    ["benign alias cd elsewhere", "alias g='cd src'; g; echo x > out.txt"],
    ["benign sh -c outside store", "sh -c 'rm -rf \"$1\"' _ src/tmp"],
    ["benign readarray outside store", 'readarray -t a <<< hello; rm -rf "${a[@]}"'],
    ["benign IFS read outside store", 'IFS=: read -r a b <<< hello:world; rm -rf "$a/$b"'],
    ["benign quote expansion", "D=.opencode/goals; echo ${D@Q}"],
  ] as const) expect(t360(command), tag).toEqual([])
  // An absolute cwd outside the project cannot reach its stores; inside it the same forms still fail closed.
  const root = scratchDir()
  mkdirSync(join(root, ".opencode", "goals"), { recursive: true })
  mkdirSync(join(root, ".cleo", "goals"), { recursive: true })
  for (const command of ["rm -rf .opencode/goals", "grep -rl x . | xargs rm", "cat list.txt | xargs rm", 'eval "$(cat f)"'])
    expect(targetPaths("shell", { command, workdir: "/tmp/elsewhere" }, T360_ALL, [], T360_ARCHIVES, root), `outside cwd: ${command}`).toEqual([])
  for (const command of ["rm -rf .opencode/goals", "cat list.txt | xargs rm"])
    expect(targetPaths("shell", { command }, T360_ALL, [], T360_ARCHIVES, root).some((p) => p === ".opencode/goals" || p.startsWith(".opencode/goals/")), `inside root: ${command}`).toBe(true)
})

test("T388 re-review: BRE grep filters, $(...) argument lists, parallel/fd exec, transforms and piped shells fail closed; scoped forms pass", () => {
  const live = (command: string) => t360(command).filter((p) => p === ".opencode/goals" || p.startsWith(".opencode/goals/"))
  for (const [tag, command] of [
    // (a) BRE grep -v filters nothing; -E without ./ still misses grep -r . output.
    ["BRE grep -v filters nothing", "git ls-files | grep -v '^\\.(opencode|cleo)(/|$)' | xargs rm"],
    ["BRE grep -v with ls-files -o", "git ls-files -o | grep -v '^\\.(opencode|cleo)(/|$)' | xargs rm"],
    ["BRE grep -v after status cut", "git status --porcelain | cut -c4- | grep -v '^\\.(opencode|cleo)(/|$)' | xargs rm"],
    ["BRE grep -v after rg hidden", "rg -l --hidden foo | grep -v '^\\.(opencode|cleo)(/|$)' | xargs rm"],
    ["-E grep without ./ misses grep -r .", "grep -rl foo . | grep -Ev '^\\.(opencode|cleo)(/|$)' | xargs rm"],
    ["-E grep without ./ misses find .", "find . | grep -Ev '^\\.(opencode|cleo)(/|$)' | xargs rm"],
    ["ls-files -o unfiltered", "git ls-files -o | xargs rm"],
    ["rg hidden unfiltered", "rg -l --hidden foo | xargs rm"],
    // (b) command substitution and backtick argument lists from unbounded producers.
    ["grep recursive substitution argument", "rm $(grep -rl foo .)"],
    ["grep default recursive substitution argument", "rm $(grep -rl foo)"],
    ["rg substitution argument to sed -i", "sed -i 's/a/b/' $(rg -l foo)"],
    ["rg --files substitution argument", "sed -i 's/a/b/' $(rg --files)"],
    ["cat substitution argument", "rm -rf $(cat /tmp/list)"],
    ["file-read substitution argument", "rm -rf $(</tmp/list)"],
    ["spaced file-read substitution argument", "rm -rf $(< /tmp/list)"],
    ["backtick grep argument list", "rm `grep -rl foo .`"],
    ["backtick rg argument list to sed -i", "sed -i 's/a/b/' `rg -l foo`"],
    ["backtick cat argument list", "rm -rf `cat /tmp/list`"],
    ["find substitution argument", "rm -rf $(find . -name '*.json')"],
    ["git ls-files substitution argument", "rm -rf $(git ls-files)"],
    ["git status substitution argument", "rm -rf $(git status --porcelain)"],
    ["for loop grep substitution", "for f in $(grep -rl foo .); do rm -rf \"$f\"; done"],
    ["for loop cat file substitution", "for f in $(cat list.txt); do rm -rf \"$f\"; done"],
    ["for loop cat abs file substitution", "for f in $(cat /tmp/list); do rm -rf \"$f\"; done"],
    ["for loop rg --files", "for f in $(rg --files); do sed -i 's/a/b/' \"$f\"; done"],
    ["for loop git ls-files", "for f in $(git ls-files); do rm -rf \"$f\"; done"],
    // (c) GNU parallel and fd -x/-X behave like xargs.
    ["parallel rg -l to rm", "rg -l foo | parallel rm"],
    ["parallel rg -l with options to rm", "rg -l foo | parallel -j2 rm -rf"],
    ["parallel git ls-files to rm", "git ls-files | parallel rm"],
    ["parallel :::: input file", "parallel rm -rf :::: /tmp/list"],
    ["parallel -a input file", "parallel rm -rf -a /tmp/list"],
    ["parallel -a input file before command", "parallel -a /tmp/list rm -rf"],
    ["parallel ::: inline store arg", "parallel rm -rf ::: .opencode/goals"],
    ["parallel inner literal store arg", "parallel rm -rf .opencode/goals ::: a"],
    ["parallel -I inline store arg", "parallel -I{} rm -rf {} ::: .opencode/goals"],
    ["parallel inner shell writer", "parallel sh -c 'rm -rf .opencode/goals'"],
    ["fd -H -x rm", "fd -H -x rm"],
    ["fd -H -X rm", "fd -H -X rm"],
    ["fd --exec rm", "fd --exec rm"],
    ["fd --exec-batch rm", "fd --exec-batch rm"],
    ["fd -x rm -rf", "fd -x rm -rf"],
    // (d) transforms feeding mutating xargs, and shells reading a pipeline.
    ["tr /tmp file to xargs", "tr '\\n' '\\0' < /tmp/list | xargs -0 rm -f"],
    ["tr /tmp file to xargs -rf", "tr '\\n' '\\0' < /tmp/list | xargs -0 rm -rf"],
    ["tr relative file to xargs", "tr '\\n' '\\0' < list.txt | xargs -0 rm -f"],
    ["base64 decode to xargs", "base64 -d list.b64 | xargs rm"],
    ["base64 decode redirect to xargs", "base64 --decode < /tmp/list | xargs rm"],
    ["rev redirect to xargs", "rev < /tmp/list | xargs rm"],
    ["rev file to xargs", "rev list.txt | xargs rm"],
    ["printf store text to xargs", "printf '%s\\n' .opencode/goals | xargs rm"],
    ["echo script to sh", "echo 'rm -rf .opencode/goals' | sh"],
    ["echo script to bash", "echo 'rm -rf .opencode/goals' | bash"],
    ["printf script to bash", "printf 'rm -rf .opencode/goals' | bash"],
    ["cat script to sh", "cat script.sh | sh"],
    ["cat script to bash -s", "cat script.sh | bash -s"],
    ["tr script to sh", "tr 'a' 'b' < /tmp/x | sh"],
  ] as const) expect(live(command).length, tag).toBeGreaterThan(0)
  for (const [tag, command] of [
    // False refusals: scoped pathspecs and scoped command substitutions must pass.
    ["git ls-files temp pathspec", "git ls-files -- '*.tmp' | xargs rm"],
    ["git ls-files temp pathspec without --", "git ls-files '*.tmp' | xargs rm"],
    ["git diff temp pathspec", "git diff --name-only -- '*.tmp' | xargs rm"],
    ["for loop scoped rg substitution", "for f in $(rg -l foo src); do sed -i 's/a/b/' \"$f\"; done"],
    ["for loop scoped grep substitution", "for f in $(grep -rl foo src); do rm -f \"$f\"; done"],
    ["rm scoped rg substitution", "rm -rf $(rg -l foo src)"],
    ["sed scoped rg substitution", "sed -i 's/a/b/' $(rg -l foo src)"],
    ["rm scoped grep substitution", "rm -rf $(grep -rl foo src)"],
    ["rm scoped git ls-files substitution", "rm -rf $(git ls-files -- src)"],
    ["for loop scoped git ls-files substitution", "for f in $(git ls-files -- src); do rm -rf \"$f\"; done"],
    ["hint pattern after git ls-files", "git ls-files | grep -Ev '^(\\./)?\\.(opencode|cleo)(/|$)' | xargs rm"],
    ["hint pattern after status cut", "git status --porcelain | cut -c4- | grep -Ev '^(\\./)?\\.(opencode|cleo)(/|$)' | xargs rm"],
    ["hint pattern after rg hidden", "rg -l --hidden foo | grep -Ev '^(\\./)?\\.(opencode|cleo)(/|$)' | xargs rm"],
    ["hint pattern after grep -r .", "grep -rl foo . | grep -Ev '^(\\./)?\\.(opencode|cleo)(/|$)' | xargs rm"],
    ["status explicit non-store pathspec cut", "git status --porcelain -- src | cut -c4- | xargs rm"],
    ["parallel scoped pathspec", "git ls-files -- src | parallel rm"],
    ["parallel scoped rg", "rg -l foo src | parallel rm"],
    ["parallel scoped inline arg", "parallel rm -rf ::: src/tmp"],
    ["parallel safe produced list", "git ls-files src > /tmp/xlist; parallel rm :::: /tmp/xlist"],
    ["fd read-only exec", "fd -H -x cat"],
    ["fd scoped path exec", "fd . src -x rm"],
    ["echo safe text to xargs", "echo src | xargs rm"],
    ["printf safe text to xargs", "printf '%s\\n' src/file | xargs rm"],
    ["grep scoped to src to xargs", "grep -rl foo src | xargs rm"],
  ] as const) expect(t360(command), tag).toEqual([])
})

test("T388 classification: outside-project targets, scoped git status and filter scripts narrow false positives", () => {
  const root = scratchDir()
  mkdirSync(join(root, ".opencode", "goals"), { recursive: true })
  mkdirSync(join(root, ".cleo", "goals"), { recursive: true })
  mkdirSync(join(root, "src"), { recursive: true })
  const run = (command: string) => targetPaths("shell", { command }, T360_ALL, [], T360_ARCHIVES, root)
  for (const [tag, command] of [
    ["temp log with loop variable", 'SP=/private/tmp/scratch; for id in $(gh api x); do gh api y > $SP/log-$id.txt; done'],
    ["temp path with basename substitution", 'for f in src/a.ts src/b.ts; do node $f > /private/tmp/out/$(basename $f).log; done'],
    ["home tilde target with substitution", 'T=~/.local/share/out; echo hi > $T/$(echo x | cut -d" " -f1).txt'],
    ["git status non-store pathspec substitution", 'git checkout -- $(git status --short dist | awk \'{print $2}\' | grep -v "^dist/mcp.js$")'],
    ["awk non-store filter then xargs", 'git status --short dist | awk \'{print $2}\' | grep -v "^dist/mcp.js$" | xargs rm'],
    ["git merge-base substitution", "echo $(git merge-base origin/main HEAD)"],
    ["eval static loop variable", 'for g in "lint.mjs --check"; do eval "node scripts/$g"; done'],
    ["sed multiple -e scripts", "sed -i '' -e 's/a/b/' -e 's/c/d/' src/file.ts"],
    ["function body arguments only", 'f(){ rm -rf "$1"; }; cd /tmp && f /tmp/out'],
    ["case statement watch loop", 'for x in a; do case "$x" in a) echo .opencode/goals;; esac; done'],
    ["xargs after separate echo", 'echo "DUP $f"; xargs pnpm biome check < /tmp/list'],
    ["xargs read-only find", "ls . | xargs -I{} find {} -name x"],
    ["xargs tee stderr scoped grep", 'grep -rl x src | tee /dev/stderr | xargs sed -i "s/a/b/"'],
  ] as const) expect(run(command), tag).toEqual([])
  // A dynamic file name under a known non-store project subdirectory is allowed; at the root or under a store it still fails closed.
  const live = (command: string) => run(command).some((p) => p === ".opencode/goals" || p.startsWith(".opencode/goals/"))
  // Round 6: an unresolved expansion in a write target is unbounded even under a non-store subdirectory.
  expect(live('for j in $(gh api jobs); do echo x > src/log-$j.txt; done')).toBe(true)
  for (const command of ['for j in $(gh api jobs); do echo x > log-$j.txt; done', 'for j in $(gh api jobs); do echo x > .opencode/$j.txt; done'])
    expect(live(command), command).toBe(true)
})

test("T388 re-review round 3: bare store filters, grep non-filters, absolute producers, parallel/sem stdin and dot-glob loops", () => {
  const root = scratchDir()
  mkdirSync(join(root, ".opencode", "goals"), { recursive: true })
  mkdirSync(join(root, ".cleo", "goals"), { recursive: true })
  mkdirSync(join(root, "src"), { recursive: true })
  const run = (command: string) => targetPaths("shell", { command }, T360_ALL, [], T360_ARCHIVES, root)
  const live = (command: string) => run(command).some((p) => p === ".opencode/goals" || p.startsWith(".opencode/goals/") || p === ".cleo/goals")
  for (const [tag, command] of [
    // old hint with trailing / keeps bare .opencode and .cleo
    ["old hint find bare entries", "find . -maxdepth 1 | grep -Ev '^(\\./)?\\.(opencode|cleo)/' | xargs rm -rf"],
    ["old hint ls bare entries", "ls -A | grep -Ev '^(\\./)?\\.(opencode|cleo)/' | xargs rm -rf"],
    // -x / -w / -G are not path filters
    ["grep -Evx is not a path filter", "grep -Evx '^(\\./)?\\.(opencode|cleo)(/|$)' < list | xargs rm -rf"],
    ["grep -Evw is not a path filter", "grep -Evw '^(\\./)?\\.(opencode|cleo)(/|$)' < list | xargs rm -rf"],
    ["grep -E -G -v is BRE not a path filter", "grep -E -G -v '^(\\./)?\\.(opencode|cleo)(/|$)' < list | xargs rm -rf"],
    // absolute or .. producers are unbounded
    ["find absolute PWD", 'find "$PWD" | xargs rm -rf'],
    ["find src/.. parent", "find src/.. | xargs rm -rf"],
    ["git -C src ls-files dotdot", "git -C src ls-files -o .. | xargs rm -rf"],
    ["rg absolute PWD", 'rg -l --hidden foo "$PWD" | xargs rm -rf'],
    // GNU parallel stdin, --xargs and sem alias
    ["parallel stdin list", "parallel rm < /tmp/list"],
    ["parallel --xargs stdin list", "parallel --xargs rm < /tmp/list"],
    ["sem alias store arg", "sem rm -rf .opencode/goals"],
    // dot-glob loops and shell dotglob switches
    ["dot-glob loop class", 'for f in .[a-z]*; do rm -rf "$f"; done'],
    ["dot-glob loop star", 'for f in .*; do rm -rf "$f"; done'],
    ["dot-glob loop .o*", 'for f in .o*; do rm -rf "$f"; done'],
    ["dot-glob loop .*/goals", 'for f in .*/goals; do rm -rf "$f"; done'],
    ["shopt -s dotglob then *", "shopt -s dotglob; rm -rf *"],
    ["GLOBIGNORE then *", "GLOBIGNORE=x; rm -rf *"],
    ["setopt globdots then *", "setopt globdots; rm -rf *"],
    ["zsh *(D) qualifier", "rm -rf *(D)"],
    ["unscoped git grep list", "git grep -l foo | xargs rm"],
    ["unscoped git grep to sed", "git grep -l foo | xargs sed -i 's/a/b/'"],
    ["unscoped git grep -lz", "git grep -lz foo | xargs rm"],
    ["unscoped git grep name-only", "git grep --name-only foo | xargs rm"],
    ["git grep dot pathspec", "git grep -l foo -- . | xargs rm"],
    ["git grep HEAD tree", "git grep -l foo HEAD | xargs rm"],
  ] as const) expect(live(command), tag).toBe(true)
  for (const [tag, command] of [
    ["new hint find .", "find . -maxdepth 1 | grep -Ev '^(\\./)?\\.(opencode|cleo)(/|$)' | xargs rm -rf"],
    ["new hint ls -A", "ls -A | grep -Ev '^(\\./)?\\.(opencode|cleo)(/|$)' | xargs rm -rf"],
    ["printf static non-store path to xargs", "printf '%s\\n' src/a.ts | xargs rm"],
    ["git ls-files grep .ts suffix to sed", "git ls-files | grep '\\.ts$' | xargs sed -i 's/a/b/'"],
    ["git grep scoped list to sed", "git grep -l foo src | xargs sed -i 's/a/b/'"],
    ["git diff names to bun biome format", "git diff --name-only | xargs bun x biome format --write"],
    ["dirname non-store substitution", "rm -rf $(dirname src/a/b.ts)"],
    ["normal glob loop without dotglob", 'for f in src/*.ts; do rm -rf "$f"; done'],
    ["normal star removal without dotglob", "rm -rf *"],
  ] as const) expect(run(command), tag).toEqual([])
})

test("T388 re-review round 4: absolute/.. producers stay unbounded, printf formats, git grep scope, sem --id and zsh globdots", () => {
  const root = scratchDir()
  mkdirSync(join(root, ".opencode", "goals"), { recursive: true })
  mkdirSync(join(root, ".cleo", "goals"), { recursive: true })
  mkdirSync(join(root, "src"), { recursive: true })
  const run = (command: string) => targetPaths("shell", { command }, T360_ALL, [], T360_ARCHIVES, root)
  const live = (command: string) => run(command).some((p) => p === ".opencode/goals" || p.startsWith(".opencode/goals/") || p === ".cleo/goals")
  const hint = "grep -Ev '^(\\./)?\\.(opencode|cleo)(/|$)'"
  for (const [tag, command] of [
    ["find PWD + hint", `find "$PWD" -maxdepth 1 | ${hint} | xargs rm -rf`],
    ["find $(pwd) + hint", `find $(pwd) -maxdepth 1 | ${hint} | xargs rm -rf`],
    ["find ~+ + hint", `find ~+ -maxdepth 1 | ${hint} | xargs rm -rf`],
    ["find src/.. + hint", `find src/.. | ${hint} | xargs rm -rf`],
    ["cd src find .. + hint", `cd src && find .. | ${hint} | xargs rm -rf`],
    ["git -C src ls-files .. + hint", `git -C src ls-files -o .. | ${hint} | xargs rm -rf`],
    ["rg PWD + hint", `rg -l --hidden foo "$PWD" | ${hint} | xargs rm -rf`],
    ["ls PWD dotfiles + hint", `ls -d "$PWD"/.* | ${hint} | xargs rm -rf`],
    ["fd PWD + hint", `fd -H -d1 . "$PWD" | ${hint} | xargs rm -rf`],
    ["printf format .opencode/goals", "printf '.opencode/goals\\n' | xargs rm -rf"],
    ["printf format .cleo/goals", "printf '.cleo/goals\\n' | xargs rm -rf"],
    ["printf format store prefix", "printf '.opencode/%s\\n' goals | xargs rm -rf"],
    ["printf format xargs -I sh", "printf '.opencode/goals\\n' | xargs -I{} sh -c '{}'"],
    ["printf format store + operand", "printf '%s\\n' .opencode/goals | xargs rm -rf"],
    ["sem --id hides command", "sem --id x rm -rf .opencode/goals"],
    ["zsh set -o globdots", "set -o globdots; rm -rf *"],
    ["zsh exclusion glob qualifier", "rm -rf ^.git(D)"],
  ] as const) expect(live(command), tag).toBe(true)
  for (const [tag, command] of [
    ["scoped git grep src", "git grep -l foo src | xargs sed -i 's/a/b/'"],
    ["scoped git grep HEAD src", "git grep -l foo HEAD src | xargs sed -i 's/a/b/'"],
  ] as const) expect(run(command), tag).toEqual([])
})

test("T388 re-review round 6: unresolved expansions at any depth, ANSI-C/echo escapes, unknown cwd, xargs --replace and created symlinks", () => {
  const root = scratchDir()
  mkdirSync(join(root, ".opencode", "goals", "demo"), { recursive: true })
  mkdirSync(join(root, ".cleo", "goals", "demo"), { recursive: true })
  mkdirSync(join(root, "src"), { recursive: true })
  const run = (command: string) => targetPaths("shell", { command }, T360_ALL, [], T360_ARCHIVES, root)
  const live = (command: string) => run(command).some((p) => [".opencode/goals", ".cleo/goals", ".opencode/goals-archive", ".cleo/goals-archive"].some((dir) => p === dir || p.startsWith(`${dir}/`)))
  writeFileSync(join(root, "positional.sh"), 'rm -rf "$1"\n')
  const positionalScript = (arg: string) => `bash positional.sh ${arg}`
  for (const [tag, command] of [
    ["whole unresolved ls glob", "X=$(ls -ad .c*); rm -rf $X"],
    ["whole unresolved grep cle", 'X=$(ls -a | grep cle); rm -rf "$X"'],
    ["whole unresolved cat", 'X=$(cat f); rm -rf "$X"'],
    ["unresolved find start", 'find "$X" -name run.json -delete'],
    ["unresolved mv source", 'mv "$X" /tmp/gone'],
    ["unresolved in function body", 'f() { rm -rf "$X"; }'],
    ["unresolved bash -c", `bash -c 'X=$(ls -ad .c*); rm -rf "$X"'`],
    ["unresolved sh -c positional loop", `sh -c 'for d; do rm -rf "$d"; done' _ $(ls -ad .c*)`],
    ["unresolved subshell wrapper", 'X=$(ls -a | grep cle); (rm -rf "$X")'],
    ["unresolved brace wrapper", 'X=$(ls -a | grep cle); { rm -rf "$X"; }'],
    ["unresolved && wrapper", 'X=$(ls -a | grep cle); true && rm -rf "$X"'],
    ["unresolved if wrapper", 'X=$(ls -a | grep cle); if true; then rm -rf "$X"; fi'],
    ["unresolved for wrapper", 'X=$(ls -a | grep cle); for i in 1; do rm -rf "$X"; done'],
    ["unresolved while wrapper", 'X=$(ls -a | grep cle); while true; do rm -rf "$X"; break; done'],
    ["unresolved time wrapper", 'X=$(ls -a | grep cle); time rm -rf "$X"'],
    ["unresolved nohup wrapper", 'X=$(ls -a | grep cle); nohup rm -rf "$X"'],
    ["unresolved ! wrapper", 'X=$(ls -a | grep cle); ! rm -rf "$X"'],
    ["unresolved background wrapper", 'X=$(ls -a | grep cle); rm -rf "$X" &'],
    ["unresolved pipe cat wrapper", 'X=$(ls -a | grep cle); rm -rf "$X" | cat'],
    ["unresolved echo substitution", 'X=$(ls -a | grep cle); echo "$(rm -rf "$X")"'],
    ["regression whole expansion redirect", 'X=$(ls -a | grep cle); echo hi > "$X/goals/demo/run.json"'],
    ["regression whole expansion sed", 'X=$(ls -a | grep cle); sed -i \'\' s/1/2/ "$X"/goals/demo/run.json'],
    ["regression whole expansion cp", 'X=$(ls -a | grep cle); cp src/a.ts "$X/goals/demo/run.json"'],
    ["ANSI-C hex", "rm -rf $'\\x2ecleo'"],
    ["ANSI-C octal", "rm -rf $'\\056cleo/goals'"],
    ["ANSI-C assigned", "X=$'\\x2ecleo'; rm -rf \"$X\""],
    ["printf -v %b", "printf -v X '%b' '\\056cleo'; rm -rf \"$X\""],
    ["echo -e escape xargs", "echo -e '\\056cleo/goals' | xargs rm -rf"],
    ["echo -en escape xargs", "echo -en '\\056cleo' | xargs rm -rf"],
    ["echo -ne escape xargs", "echo -ne '\\056cleo' | xargs rm -rf"],
    ["regression echo ANSI-C xargs", "echo $'\\x2ecleo' | xargs rm -rf"],
    ["conditional if cd", "cd src; if true; then cd ..; else cd src; fi; rm -rf .cleo"],
    ["conditional || cd", "cd src || cd ..; rm -rf ../.cleo"],
    ["env -C write", "env -C .. rm -rf p/.cleo"],
    ["nice env -C write", "nice env -C .. rm -rf p/.cleo"],
    ["env -C find delete", "env -C .. find p -name run.json -delete"],
    ["CDPATH cd", "CDPATH=..; cd p; rm -rf .cleo"],
    ["bare cd find delete", "cd; find . -name run.json -delete"],
    ["cd -- find delete", "cd --; find . -name run.json -delete"],
    ["cd -- find xargs", "cd --; find . -name run.json | xargs rm -rf"],
    ["xargs --replace no equals", "echo src | xargs --replace rm -rf {}/../.opencode"],
    ["xargs -i template", "echo src | xargs -i rm -rf {}/../.opencode"],
    ["created symlink write", "ln -s .cleo/goals h && rm -rf h/demo"],
    ["created symlink find delete", "ln -s .cleo/goals h; find h/ -name run.json -delete"],
    ["created symlink sf", "ln -sf . q && rm -rf q/.cleo"],
    ["created symbolic long option", "ln --symbolic .cleo/goals h && rm -rf h/demo"],
    ["mutating find unresolved path filter", 'X=$(ls -a | grep cle); find . -path "./$X/*" -delete'],
    ["mutating find unresolved name filter", 'find . -name "$X" -delete'],
    ["echo without -E escape xargs", "echo '\\056cleo/goals' | xargs rm -rf"],
    ["script positional with unresolved argument", positionalScript('"$(ls -ad .c*)"')],
    ["script positional with store argument", positionalScript(".cleo/goals")],
    ["function positional with unresolved argument", 'f() { rm -rf "$1"; }; f "$(ls -ad .c*)"'],
    // Round 7 (H1-H6, HOME reassignment, g-prefixed coreutils).
    ["H1 symlink glob cleo", "ln -s .cleo/goals x && rm -rf x/*"],
    ["H1 symlink glob opencode", "ln -s .opencode/goals x && rm -rf x/*"],
    ["H1 symlink glob archive", "ln -s .cleo/goals-archive x && rm -rf x/*"],
    ["H2 tilde plus", "rm -rf ~+/.cleo/goals"],
    ["H2 tilde plus redirect", "echo > ~+/.cleo/goals/demo/run.json"],
    ["H3 ansi-C echo in substitution", "X=$(echo -e '\\x2ecleo'); rm -rf $X/goals"],
    ["H3 ansi-C printf quoted substitution", "rm -rf \"$(printf '\\x2ecleo')/goals\""],
    ["H3 ansi-C printf backtick", "rm -rf `printf '\\x2ecleo/goals'`"],
    ["H3 ansi-C printf unquoted substitution", "rm -rf $(printf '\\056cleo/goals')"],
    ["H4 positional expanded with suffix", 'set -- .cleo; rm -rf "$@"/goals'],
    ["H4 positional star with suffix", 'set -- .cleo; rm -rf "$*"/goals'],
    ["H4 indirect unset expansion", 'rm -rf "${!N}"'],
    ["H4 array append", 'a+=(.opencode/goals); rm -rf "${a[@]}"'],
    ["H5 pwd symlink substitution", "ln -s $(pwd)/.cleo /tmp/l; rm -rf /tmp/l/goals"],
    ["H5 pwd symlink backtick", "ln -s `pwd`/.cleo x && rm -rf x/goals"],
    ["H6 bash heredoc body", "bash <<EOF\nrm -rf .cleo/goals\nEOF"],
    ["H6 sh -s heredoc body", "sh -s <<EOF\nrm -rf .cleo/goals\nEOF"],
    ["H6 bash heredoc mv", "bash <<EOF\nmv .cleo/goals /tmp/x\nEOF"],
    ["HOME reassignment then tilde", "HOME=$PWD/.opencode; cd ~ && rm -rf goals"],
    ["g-prefixed rm", "grm -rf .cleo/goals"],
    ["g-prefixed find", "gfind .cleo -delete"],
    ["g-prefixed xargs", "echo goals | gxargs --replace rm -rf .cleo/{}"],
    ["g-prefixed ln", "gln -s .cleo x && rm -rf x/goals"],
  ] as const) expect(live(command), tag).toBe(true)
  for (const [tag, command] of [
    ["symlink creation itself is not a store write", "ln -s src/a.ts link"],
    ["symlink to directory creation itself is not a store write", "ln -s src linkdir"],
    ["read-only find with unresolved filter", 'find . -name "$X" -print'],
    ["echo -E literal escapes xargs", "echo -E '\\056cleo/goals' | xargs rm -rf"],
    ["script positional with safe argument", positionalScript("src/ok")],
    ["function positional with safe argument", 'f() { rm -rf "$1"; }; f src/ok'],
  ] as const) expect(live(command), tag).toBe(false)
})

test("T388 re-review round 5: git .. pathspecs, git grep -m, split printf, unresolved expansions, xargs -I templates, cd .. and ~-", () => {
  const root = scratchDir()
  mkdirSync(join(root, ".opencode", "goals"), { recursive: true })
  mkdirSync(join(root, ".cleo", "goals"), { recursive: true })
  mkdirSync(join(root, "src"), { recursive: true })
  const run = (command: string) => targetPaths("shell", { command }, T360_ALL, [], T360_ARCHIVES, root)
  const live = (command: string) => run(command).some((p) => p === ".opencode/goals" || p.startsWith(".opencode/goals/") || p === ".cleo/goals" || p.startsWith(".cleo/goals/"))
  const base = root.split("/").pop()!
  for (const [tag, command] of [
    ["git ls-files src/../.cleo", "git ls-files src/../.cleo | xargs rm -f"],
    ["git ls-files ./src/../.opencode", "git ls-files -- ./src/../.opencode | xargs rm -rf"],
    ["git ls-files src/..", "git ls-files -- src/.. | xargs rm -rf"],
    ["git ls-files -m src/..", "git ls-files -m src/.. | xargs rm -rf"],
    ["git grep src/..", "git grep -l '{' src/.. | xargs rm -rf"],
    ["git grep src/../.cleo", "git grep -l '{' src/../.cleo | xargs rm -rf"],
    ["git grep -- src/..", "git grep -l '{' -- src/.. | xargs rm -rf"],
    ["git status src/..", "git status --porcelain src/.. | cut -c4- | xargs rm -rf"],
    ["git grep -m 1", "git grep -l -m 1 '{' | xargs rm -rf"],
    ["git grep --max-count 1", "git grep -l --max-count 1 '{' | xargs rm -rf"],
    ["git grep --max-count=1", "git grep -l --max-count=1 '{' | xargs rm -rf"],
    ["git grep -lm 1", "git grep -l -lm 1 '{' | xargs rm -rf"],
    ["printf split .%s/goals", "printf '.%s/goals\\n' cleo | xargs rm -rf"],
    ["printf split .%s opencode", "printf '.%s\\n' opencode | xargs rm -rf"],
    ["printf split %s%s", "printf '%s%s\\n' .open code/goals | xargs rm -rf"],
    ["find unresolved PWD% slash", 'find "${PWD%/}" -maxdepth 1 | xargs rm -rf'],
    ["find FOO root", 'FOO="$PWD"; find "$FOO" -maxdepth 1 | xargs rm -rf'],
    ["find PWD:-x", 'find "${PWD:-x}" -maxdepth 1 | xargs rm -rf'],
    ["find PWD subst", 'find "${PWD/x/y}" -maxdepth 1 | xargs rm -rf'],
    ["find positional $1", 'find "$1" -maxdepth 1 | xargs rm -rf'],
    ["xargs -I template dotdot cleo", "echo src | xargs -I{} rm -rf {}/../.cleo"],
    ["xargs -I template ls dotdot", "ls -d src | xargs -I{} rm -rf {}/../.cleo/goals"],
    ["xargs -I% template dotdot", "find src -maxdepth 0 | xargs -I% rm -rf %/../.cleo"],
    ["xargs --replace={} template", "echo src | xargs --replace={} rm -rf {}/../.cleo"],
    ["cd src rm ~- cleo", "cd src; rm -rf ~-/.cleo"],
    ["cd src find OLDPWD delete", 'cd src; find "$OLDPWD" -name run.json -delete'],
    ["cd src find ~- xargs", "cd src; find ~- -name run.json | xargs rm -rf"],
    ["cd .. find folder name filtered", `cd .. && find ${base} -name run.json | grep -v zzz | xargs rm -rf`],
  ] as const) expect(live(command), tag).toBe(true)
})

test("T388 round 8: escapes in $(), ANSI-C cd, shift, wrapped shell heredocs, g-prefixed writers and ~- fail closed; outside lists stay allowed", () => {
  const root = scratchDir()
  mkdirSync(join(root, ".opencode", "goals", "demo"), { recursive: true })
  mkdirSync(join(root, ".cleo", "goals", "demo"), { recursive: true })
  mkdirSync(join(root, "src"), { recursive: true })
  const run = (command: string) => targetPaths("shell", { command }, T360_ALL, [], T360_ARCHIVES, root)
  const live = (command: string) => run(command).some((p) => [".opencode/goals", ".cleo/goals"].some((dir) => p === dir || p.startsWith(`${dir}/`)))
  for (const [tag, command] of [
    ["printf %b escape in substitution", "rm -rf $(printf %b '\\x2ecleo')/goals"],
    ["printf quoted %b escape in substitution", "rm -rf $(printf '%b' '\\056cleo')/goals"],
    ["cd printf escape substitution", "cd $(printf '\\x2ecleo') && rm -rf goals"],
    ["cd ANSI-C", "cd $'\\x2ecleo' && rm -rf goals"],
    ["cd quoted echo -e escape", "cd \"$(echo -e '\\x2ecleo')\" && rm -rf goals"],
    ["shift then positional", 'set -- a .cleo; shift; rm -rf "$1"/goals'],
    ["shift then unquoted positional", "set -- a .cleo; shift; rm -rf $1/goals"],
    ["shift N then positional", 'set -- a .cleo/goals; shift 1; rm -rf "$1"'],
    ["timeout heredoc shell", "timeout 5 sh <<EOF\nrm -rf .cleo/goals\nEOF"],
    ["timeout -s9 heredoc bash", "timeout -s9 5 bash <<'EOF'\nrm -rf .opencode/goals\nEOF"],
    ["stdbuf heredoc sh", "stdbuf -o0 sh <<EOF\nrm -rf .cleo/goals\nEOF"],
    ["bash -c command-sub heredoc", 'bash -c "$(cat <<EOF\nrm -rf .cleo/goals\nEOF\n)"'],
    ["gunlink", "gunlink .cleo/goals/demo/run.json"],
    ["gchmod", "gchmod 000 .cleo/goals/demo/run.json"],
    ["gtouch", "gtouch .cleo/goals/demo/run.json"],
    ["gchown", "gchown x .cleo/goals/demo/run.json"],
    ["~- outside deferral", "rm -rf ~-/.cleo/goals"],
  ] as const) expect(live(command), tag).toBe(true)
  for (const [tag, command] of [
    ["find outside dir to read-only xargs sh", "/usr/bin/find '/opt/ocg-outside-405/node_modules' -type l -print0 | xargs -0 -I{} sh -c 'printf \"%s\\t%s\\n\" \"$1\" \"$(readlink \"$1\")\"' _ {}"],
    ["ls outside to transform perl du", "ls -d /opt/ocg-outside-178/*/ | tr '\\n' '\\0' | xargs -0 -n1 -P4 perl -e 'alarm 100; exec \"du\",\"-xsk\",$ARGV[0]' > /tmp/du_wt.txt"],
    ["grep outside dir list piped to rm", 'files=$(grep -rlF -- x /opt/ocg-outside-463/snapshots 2>/dev/null); printf "%s\\n" "$files" | xargs rm -f'],
    ["declared variable script heredoc xargs bash", "D=/opt/ocg-outside-184; cat > $D/chk2.sh <<'E'\necho ok\nE\ntr '\\n' '\\0' < $D/list.txt | xargs -0 -n1 -P4 bash $D/chk2.sh > /tmp/out.txt"],
  ] as const) expect(live(command), tag).toBe(false)
  // A literal outside script path (not a variable-declared heredoc) still fails closed behind a transform.
  expect(live("cat > /opt/ocg-outside-189/cldes.sh <<'E'\necho ok\nE\ntr '\\n' '\\0' < /var/tmp/cl_go.txt | xargs -0 -n1 -P3 bash /opt/ocg-outside-189/cldes.sh > /tmp/out.txt"), "literal outside script stays refused").toBe(true)
})

test("T388 round 9: narrowed feeds stay closed (content grep, symlinked /tmp, store-naming xargs commands) and tainted cd/wrapped heredocs/g wrappers are refused", () => {
  const root = scratchDir()
  mkdirSync(join(root, ".opencode", "goals", "demo"), { recursive: true })
  mkdirSync(join(root, ".cleo", "goals", "demo"), { recursive: true })
  mkdirSync(join(root, "src"), { recursive: true })
  const run = (command: string) => targetPaths("shell", { command }, T360_ALL, [], T360_ARCHIVES, root)
  const live = (command: string) => run(command).some((p) => [".opencode/goals", ".cleo/goals"].some((dir) => p === dir || p.startsWith(`${dir}/`)))
  for (const [tag, command] of [
    // AC8: printf -v taint, %c and \c escape.
    ["printf -v %b then cd", "printf -v d '%b' '\\056cleo'; cd $d && rm -rf goals"],
    ["cd printf %c substitution", "cd $(printf '%c' . ; printf cleo) && rm -rf goals"],
    ["ANSI-C control escape", "rm -rf $'\\c.cleo'/goals"],
    // AC6 wrapper options and chained wrappers before a heredoc shell (g-prefixed too).
    ["nice -n5 heredoc shell", "nice -n5 sh <<EOF\nrm -rf .cleo/goals\nEOF"],
    ["env -i heredoc shell", "env -i bash <<EOF\nrm -rf .cleo/goals\nEOF"],
    ["chained wrapper heredoc shell", "nice -n 5 timeout 9 env FOO=1 bash -s <<'EOF'\nrm -rf .cleo/goals\nEOF"],
    ["gtimeout rm", "gtimeout 5 rm -rf .cleo/goals"],
    ["gtimeout bash -c", "gtimeout 5 bash -c 'rm -rf .cleo/goals'"],
    ["gstdbuf heredoc shell", "gstdbuf -o0 sh <<EOF\nrm -rf .cleo/goals\nEOF"],
    ["gnice heredoc shell", "gnice sh <<EOF\nrm -rf .cleo/goals\nEOF"],
    ["genv heredoc shell", "genv bash <<EOF\nrm -rf .cleo/goals\nEOF"],
    // Regressions from the outside-bounded narrowing.
    ["grep content -h to xargs", "grep -h . /tmp/list | xargs rm -rf"],
    ["grep content -rh to xargs", "grep -rh . /opt/ocg-outside-9 | xargs rm -rf"],
    ["grep content files var to printf xargs", 'files=$(grep -rhF k /opt/ocg-outside-9); printf \'%s\\n\' "$files" | xargs rm -rf'],
    ["grep content ^/ to xargs", "grep '^/' /opt/ocg-outside-9/f.txt | xargs rm -rf"],
    ["symlinked /tmp find to xargs", `ln -s ${root}/.cleo /tmp/ocg-l9; find /tmp/ocg-l9/ -type f | xargs rm -f`],
    ["symlinked /tmp ls to xargs", "ls -d /tmp/ocg-l9/* | xargs rm -rf"],
    ["xargs perl unlink store", 'ls -d /opt/ocg-outside-9/*/ | tr \'\\n\' \'\\0\' | xargs -0 -n1 perl -e \'unlink ".cleo/goals/demo/run.json"\''],
    ["xargs perl system store", 'ls -d /opt/ocg-outside-9/*/ | tr \'\\n\' \'\\0\' | xargs -0 -n1 perl -e \'system "rm -rf .cleo/goals"\''],
    ["xargs perl exec rm store", 'ls -d /opt/ocg-outside-9/*/ | tr \'\\n\' \'\\0\' | xargs -0 -n1 perl -e \'exec "rm","-rf",".cleo/goals"\''],
    ["xargs shell var store", 'S=\'rm -rf .cleo/goals\'; find /opt/ocg-outside-9 | xargs -I{} sh -c "$S"'],
  ] as const) expect(live(command), tag).toBe(true)
})

test("T388 round 10: symlink-after-cd, every temp root, env split-string heredocs and cd $(...) fail closed", () => {
  const root = scratchDir()
  mkdirSync(join(root, ".opencode", "goals", "demo"), { recursive: true })
  mkdirSync(join(root, ".cleo", "goals", "demo"), { recursive: true })
  mkdirSync(join(root, "src"), { recursive: true })
  const run = (command: string) => targetPaths("shell", { command }, T360_ALL, [], T360_ARCHIVES, root)
  const live = (command: string) => run(command).some((p) => [".opencode/goals", ".cleo/goals"].some((dir) => p === dir || p.startsWith(`${dir}/`)))
  const rel = relative("/private/tmp/z", join(root, ".cleo"))
  for (const [tag, command] of [
    ["symlink after cd relative link name", `mkdir -p /tmp/z; cd /tmp/z; ln -s ${root}/.cleo c; ls -d /tmp/z/c/* | xargs rm -rf`],
    ["symlink after cd &&", `cd /tmp/z && ln -s ${root}/.cleo c && ls -d /tmp/z/c/* | xargs rm -rf`],
    ["symlink relative target after cd", `mkdir -p /tmp/z; cd /tmp/z; ln -s ${rel} c; find /tmp/z/c/ -type f | xargs rm -f`],
    ["var/folders ls xargs", "ls -d /var/folders/9f/x/T/l/* | xargs rm -rf"],
    ["private var folders find xargs", "find /private/var/folders/9f/x/T/l -type f | xargs rm -f"],
    ["var/tmp ls xargs", "ls -d /var/tmp/l/* | xargs rm -rf"],
    ["dev/shm ls xargs", "ls -d /dev/shm/l/* | xargs rm -rf"],
    ["run/user ls xargs", "ls -d /run/user/501/l/* | xargs rm -rf"],
    ["run/user find xargs", "find /run/user/501/l -type f | xargs rm -f"],
    ["var/run/user ls xargs", "ls -d /var/run/user/501/l/* | xargs rm -rf"],
    ["env -S split-string heredoc", "env -S 'bash -s' <<EOF\nrm -rf .cleo/goals\nEOF"],
    ["env -S single word heredoc", "env -S bash <<EOF\nrm -rf .cleo/goals\nEOF"],
    ["env --split-string= heredoc", "env --split-string='sh' <<EOF\nrm -rf .cleo/goals\nEOF"],
    ["env -S attached heredoc", "env -S'bash -s' <<EOF\nrm -rf .cleo/goals\nEOF"],
    ["cd realpath substitution", 'cd "$(realpath .cleo)" && rm -rf goals'],
    ["cd readlink -f substitution", "cd $(readlink -f .cleo) && rm -rf goals"],
    ["cd realpath -m substitution", "cd $(realpath -m x/../.cleo) && rm -rf goals"],
    ["cd realpath parent substitution", 'cd "$(realpath ./.cleo/../.cleo)" && rm -rf goals'],
  ] as const) expect(live(command), tag).toBe(true)
})
