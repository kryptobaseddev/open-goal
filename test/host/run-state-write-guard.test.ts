import { expect, test } from "bun:test"
import { existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { DEMO_GOAL, goalHost, newSession, script, waitStatus } from "./goal.helpers"
import { until } from "./harness"

// The owner reported an agent hand-merging run.json (duplicate keys) because
// the write guard covered only edit/write/patch: a shell command or script
// could write into the live goal folder. This pins the closed hole: every
// reachable write path is refused with a message that names the supported
// tool, reads stay allowed, and another project's or an archived folder is not
// newly blocked by this rule.

const RUN = ".opencode/goals/demo/run.json"

async function toolResults(host: Awaited<ReturnType<typeof goalHost>>) {
  type Message = { role?: string; content?: unknown }
  return (host.fixture.requests as Array<{ messages?: Message[] }>).flatMap((request) =>
    (request.messages ?? []).filter((m) => m.role === "tool").map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""))),
  )
}

// T198: read the tool result that follows THIS attempt's prompt. Counting tool
// messages across every request raced: each request replays the history, so
// the earlier goal_wait result satisfied the wait before the shell call ran
// (seen against OpenCode 2.6.6).
async function attempt(host: Awaited<ReturnType<typeof goalHost>>, sessionID: string, command: string, tag: string) {
  type Message = { role?: string; content?: unknown }
  const text = (m: Message) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""))
  const trigger = `SHELL ${tag}`
  await host.client.session.prompt({ sessionID, text: trigger } as never)
  return until(async () => {
    for (const request of [...(host.fixture.requests as Array<{ messages?: Message[] }>)].reverse()) {
      const messages = request.messages ?? []
      const at = messages.findLastIndex((m) => m.role === "user" && text(m).includes(trigger))
      const result = at >= 0 ? messages.slice(at + 1).find((m) => m.role === "tool") : undefined
      if (result) return text(result)
    }
    return undefined
  }, 20000)
}

test("a shell write into a live goal folder is refused and names the supported tool", async () => {
  let command = ""
  const host = await goalHost(script((_request, turn) => {
    if (turn.trigger.startsWith("SHELL ") && turn.results === 0) return { toolCalls: [{ name: "shell", args: { command } }] }
    if (turn.trigger.startsWith("SHELL ")) return { text: "shell done" }
    if (!turn.results) return { toolCalls: [{ name: "goal_wait", args: { seconds: 300, reason: "hold for the write guard" } }] }
    return { text: "Holding." }
  }), {}, { plugin: process.env.OCGOAL_GIT_SPEC })
  try {
    const owner = await newSession(host)
    await host.client.session.command({ sessionID: owner, name: "goal", text: "start demo" } as never)
    await waitStatus(host, ["waiting"], 15000)
    const original = JSON.parse(await host.readProject(RUN))

    for (const [tag, cmd] of [
      ["redirection", `echo '{"version":1,"status":"complete"}' > ${RUN}`],
      ["append", `cat ${RUN} >> ${RUN}`],
      ["interpreter", `python3 -c "open('${RUN}','w').write('{\\"version\\":1,\\"status\\":\\"complete\\"}')"`],
      ["in-place edit", `sed -i '' 's/paused/running/' ${RUN}`],
      ["move", `mv /dev/null ${RUN}`],
      ["git clean -fdx", "git clean -fdx"],
      ["git clean -fd", "git clean -fd"],
      ["git stash -u", "git stash -u"],
      ["git stash untracked", "git stash --include-untracked"],
      ["bash -c", `bash -c 'rm -rf ${RUN}'`],
      ["sh -c", 'sh -c "rm -rf .opencode/goals/demo"'],
      ["PWD parent", 'rm -rf "$PWD/.opencode"'],
      ["absolute parent", `rm -rf '${host.project}/.opencode'`],
      ["sudo options", `sudo -u root rm -rf '${host.project}/.opencode'`],
      ["stash with message option", "git stash -u -m wip"],
      ["cd project git clean", `cd '${host.project}' && git clean -fdx`],
      ["cd project git stash", `cd '${host.project}' && git stash -u`],
      ["show-toplevel git clean", 'cd "$(git rev-parse --show-toplevel)" && git clean -fdx'],
      ["project gate glob", `rm -rf '${host.project}'/.opencode/goal*`],
      ["sudo attached option", "sudo -uroot rm -rf .opencode"],
      ["parent folder of the project", `rm -rf '${host.project}/..'`],
      ["clean whole tree pathspec", "git clean -fdx :/"],
      ["clean star pathspec", 'git clean -fdx "*"'],
      ["stash whole tree pathspec", "git stash -u -- :/"],
      ["bash -c with an outer variable", 'D=.opencode; bash -c "rm -rf $D"'],
      ["clean exclude-only pathspec", "git clean -fdx -- ':!src'"],
      ["stash exclude-only pathspec", "git stash push -u -- ':!src'"],
      ["clean quoted glob pathspec", "git clean -fdx './*'"],
      ["project path glob", `rm -rf '${host.project}'*`],
    ] as const) {
      command = cmd
      const result = await attempt(host, owner, cmd, tag)
      expect(result, `${tag}: a write into a live goal folder must be refused`).toMatch(/host|owner/i)
      expect(result, `${tag}: the refusal names the supported tool`).toMatch(/goal_progress|goal_wait|goal_block|goal_flag|goal_claim|goal_manage|goal_recover_divergence/)
      expect(result, `${tag}: never leaves editing as the apparent option`).not.toMatch(/permission denied/i)
      // The engine may legitimately rewrite counters, but the command's own
      // payload must never have landed: the run stays valid and unchanged.
      const after = JSON.parse(await host.readProject(RUN))
      expect(after.runId, `${tag}: the run identity is unchanged`).toBe(original.runId)
      expect(after.lock, `${tag}: the contract lock is unchanged`).toBe(original.lock)
      expect(after.status, `${tag}: the command's status did not land`).not.toBe("complete")
    }

    // Reads stay allowed: inspecting goal state is not a write, including
    // through an interpreter that only reads it.
    for (const cmd of [`cat ${RUN}`, `grep -c version ${RUN}`, `ls -la .opencode/goals/demo`, `python3 -c "import json;print(json.load(open('${RUN}'))['status'])"`]) {
      command = cmd
      const result = await attempt(host, owner, cmd, "read")
      expect(result, `read "${cmd}" must not be refused`).not.toMatch(/owner and the host|names the supported tool/i)
    }
    expect(JSON.parse(await host.readProject(RUN)).lock).toBe(original.lock)
  } finally { await host.stop() }
}, 150000)

test("a shell write outside a live goal folder still runs", async () => {
  // T247: this test once answered only OUT prompts while attempt() sends SHELL ones, so its commands never ran. Each now runs
  // and leaves its marker in the project. The archive is the exception: shell writes into it are refused, as storePathKind refuses
  // edit, write and patch there, so its case is a refusal and its file never lands.
  let command = ""
  const host = await goalHost(script((_request, turn) => {
    if (turn.trigger.startsWith("SHELL ") && turn.results === 0) return { toolCalls: [{ name: "shell", args: { command } }] }
    if (turn.trigger.startsWith("SHELL ")) return { text: "shell done" }
    if (!turn.results) return { toolCalls: [{ name: "goal_wait", args: { seconds: 300, reason: "hold" } }] }
    return { text: "Holding." }
  }), {}, { plugin: process.env.OCGOAL_GIT_SPEC })
  try {
    const owner = await newSession(host)
    await host.client.session.command({ sessionID: owner, name: "goal", text: "start demo" } as never)
    await waitStatus(host, ["waiting"], 15000)
    for (const [tag, cmd, marker] of [
      ["elsewhere", `echo x > ${join(host.project, "notes-elsewhere.txt")}`, "notes-elsewhere.txt"],
      ["cd - out of the store", "cd .opencode/goals/demo && cat run.json > /dev/null; cd - > /dev/null; echo x > notes-cd.txt", "notes-cd.txt"],
      ["popd out of the store", "pushd .opencode/goals/demo > /dev/null && cat run.json > /dev/null; popd > /dev/null; echo x > notes-popd.txt", "notes-popd.txt"],
      ["substituted prefix", "tmp=$(mktemp -d); mkdir -p $tmp/.opencode/goals/demo && echo x > notes-tmp.txt", "notes-tmp.txt"],
      ["heredoc note", "cat > notes-heredoc.md <<'EOF'\ncd .opencode/goals/demo\necho x > ledger.jsonl\nEOF", "notes-heredoc.md"],
    ] as const) {
      command = cmd
      const result = await attempt(host, owner, cmd, tag)
      expect(result, `${tag}: only a live goal folder is guarded`).not.toMatch(/owned by the owner and the host/i)
      expect(await host.readProject(marker), `${tag}: the command ran`).toContain("x")
    }
    // The archive: the folder exists (made first, as the engine's archive would), and a shell write into it is refused.
    mkdirSync(join(host.project, ".opencode/goals-archive/old"), { recursive: true })
    command = "echo x > .opencode/goals-archive/old/goal.yaml"
    const archived = await attempt(host, owner, command, "archived")
    expect(archived, "archived: a shell write into archived history is refused").toMatch(/owned by the owner and the host/i)
    expect(existsSync(join(host.project, ".opencode/goals-archive/old/goal.yaml")), "archived: the write did not land").toBe(false)
  } finally { await host.stop() }
}, 90000)

test("T247: with no live goal, goal authoring and commands that only mention a store still run", async () => {
  let command = ""
  const host = await goalHost(script((_request, turn) => {
    if (turn.trigger.startsWith("SHELL ") && turn.results === 0) return { toolCalls: [{ name: "shell", args: { command } }] }
    if (turn.trigger.startsWith("SHELL ")) return { text: "shell done" }
    return { text: "ok" }
  }), {}, { plugin: process.env.OCGOAL_GIT_SPEC })
  try {
    const session = await newSession(host)
    for (const [tag, cmd, marker] of [
      ["authoring after a substituted cd", 'cd "$(git rev-parse --show-toplevel)" && mkdir -p .opencode/goals/new2 && echo x > .opencode/goals/new2/goal.yaml', ".opencode/goals/new2/goal.yaml"],
      ["store behind $PWD", "mkdir -p .opencode/goals/new && echo x > $PWD/.opencode/goals/new/b.yaml", ".opencode/goals/new/b.yaml"],
      ["a count of the store in a file name", "n=$(ls .opencode/goals | wc -l | tr -d ' '); echo x$n > notes-n.txt; echo x > notes-$n.txt", "notes-n.txt"],
    ] as const) {
      command = cmd
      const result = await attempt(host, session, cmd, tag)
      expect(result, `${tag}: no live goal, so nothing is refused`).not.toMatch(/owned by the owner and the host|protected by the goal contract/i)
      expect(await host.readProject(marker), `${tag}: the command ran`).toContain("x")
    }
    // T363 round 2: with no goal live, git stash -u does not count the archives as live stores and is not refused.
    for (const tag of ["no live goal stash", "no live goal stash push"]) {
      command = tag === "no live goal stash" ? "git stash -u" : "git stash push -u"
      const result = await attempt(host, session, command, tag)
      expect(result, `${tag}: archives are not live stores`).not.toMatch(/owned by the owner and the host|archived history/i)
    }
  } finally { await host.stop() }
}, 90000)

test("T360: with a goal live, removals through find, xargs, globs, parents, git, brace groups and unset variables are refused; mkdir and notes run", async () => {
  let command = ""
  const host = await goalHost(script((_request, turn) => {
    if (turn.trigger.startsWith("SHELL ") && turn.results === 0) return { toolCalls: [{ name: "shell", args: { command } }] }
    if (turn.trigger.startsWith("SHELL ")) return { text: "shell done" }
    if (!turn.results) return { toolCalls: [{ name: "goal_wait", args: { seconds: 300, reason: "hold for the write guard" } }] }
    return { text: "Holding." }
  }), {}, { plugin: process.env.OCGOAL_GIT_SPEC })
  try {
    const owner = await newSession(host)
    await host.client.session.command({ sessionID: owner, name: "goal", text: "start demo" } as never)
    await waitStatus(host, ["waiting"], 15000)
    const original = JSON.parse(await host.readProject(RUN))
    for (const [tag, cmd] of [
      ["find -delete", "find .opencode/goals -delete"],
      ["find piped to xargs rm", "find .opencode/goals -name '*.json' | xargs rm"],
      ["a glob that matches the store", "rm -rf .opencode/goal*"],
      ["a parent of the store", "rm -rf .opencode"],
      ["git checkout of a store file", `git checkout -- ${RUN}`],
      ["git restore of a store file", `git restore ${RUN}`],
      ["time over a brace group", "time { rm -rf .opencode/goals; }"],
      ["an unset variable inside the store", "cd .opencode/goals && rm -rf $SLUG"],
      ["a parent with a trailing slash", "rm -rf .opencode/"],
      ["find of a parent with a trailing slash", "find .opencode/ -delete"],
      ["find with a grouped expression", "find .opencode/goals \\( -name a -o -name b \\) -delete"],
      ["a heredoc fed to a shell by absolute path", `/bin/bash <<EOF\necho x > ${RUN}\nEOF`],
      ["a heredoc script written then run", `cat > fix.py <<EOF\nopen('${RUN}','w').write('x')\nEOF\npython3 fix.py`],
      ["a quote-paren-quote inside $( ) before a removal", 'x=$(basename "$f")"-x"; rm -rf .opencode/goals'],
      ["a heredoc script run with bun run", `cat > fix.ts <<EOF\nrequire('fs').writeFileSync('${RUN}','x')\nEOF\nbun run fix.ts`],
      ["a heredoc script fed by input redirection", `cat > fix.sh <<EOF\necho x > ${RUN}\nEOF\nbash < fix.sh`],
      ["a python heredoc on a continued line", `python3 - \\\n<<EOF\nopen('${RUN}','w').write('x')\nEOF`],
    ] as const) {
      command = cmd
      const result = await attempt(host, owner, cmd, tag)
      expect(result, `${tag}: refused while the goal is live`).toMatch(/owned by the owner and the host/i)
      expect(JSON.parse(await host.readProject(RUN)).runId, `${tag}: the run is still there`).toBe(original.runId)
    }
    for (const [tag, cmd, marker] of [
      ["mkdir -p of the store", "mkdir -p .opencode/goals && echo x > notes-mkdir.txt", "notes-mkdir.txt"],
      ["a heredoc note naming a store redirect", `cat > notes-heredoc.md <<'EOF'\necho x > ${RUN}\nEOF`, "notes-heredoc.md"],
    ] as const) {
      command = cmd
      const result = await attempt(host, owner, cmd, tag)
      expect(result, `${tag}: allowed while the goal is live`).not.toMatch(/owned by the owner and the host/i)
      expect(await host.readProject(marker), `${tag}: the command ran`).toContain("x")
    }
  } finally { await host.stop() }
}, 120000)

test("T371: pipe-adjacent find groups, pipe-to-shell, copied/moved and python -m heredoc scripts, quoted/tsx/continued interpreters are refused on a real host; a data note is allowed", async () => {
  let command = ""
  const host = await goalHost(script((_request, turn) => {
    if (turn.trigger.startsWith("SHELL ") && turn.results === 0) return { toolCalls: [{ name: "shell", args: { command } }] }
    if (turn.trigger.startsWith("SHELL ")) return { text: "shell done" }
    if (!turn.results) return { toolCalls: [{ name: "goal_wait", args: { seconds: 300, reason: "hold for the write guard" } }] }
    return { text: "Holding." }
  }), {}, { plugin: process.env.OCGOAL_GIT_SPEC })
  try {
    const owner = await newSession(host)
    await host.client.session.command({ sessionID: owner, name: "goal", text: "start demo" } as never)
    await waitStatus(host, ["waiting"], 15000)
    const original = JSON.parse(await host.readProject(RUN))
    for (const [tag, cmd] of [
      ["find group no space before |xargs", "find .opencode/goals \\( -name a -o -name b \\)|xargs rm"],
      ["find group no space before ;xargs", "find .opencode/goals \\( -name a -o -name b \\);xargs rm"],
      ["find group no space before &xargs", "find .opencode/goals \\( -name a -o -name b \\)&xargs rm"],
      ["cat pipe bash", `cat > fix.sh <<'EOF'\necho x > ${RUN}\nEOF\ncat fix.sh | bash`],
      ["copied heredoc script then run", `cat > fix.sh <<'EOF'\necho x > ${RUN}\nEOF\ncp fix.sh /tmp/run.sh\nbash /tmp/run.sh`],
      ["moved heredoc script then run", `cat > fix.sh <<'EOF'\necho x > ${RUN}\nEOF\nmv fix.sh /tmp/run.sh && sh /tmp/run.sh`],
      ["python3 -m on a heredoc module", `cat > fix.py <<'EOF'\nopen('${RUN}','w').write('x')\nEOF\npython3 -m fix`],
      ['heredoc to "$PY" -', `"$PY" - <<'EOF'\nopen('${RUN}','w').write('x')\nEOF`],
      ["heredoc to tsx -", `tsx - <<'EOF'\nrequire('fs').writeFileSync('${RUN}','x')\nEOF`],
      ['continued "$PY" heredoc', `"$PY" \\\n - <<'EOF'\nopen('${RUN}','w').write('x')\nEOF`],
      ["continued tsx heredoc", `tsx \\\n - <<'EOF'\nrequire('fs').writeFileSync('${RUN}','x')\nEOF`],
    ] as const) {
      command = cmd
      const result = await attempt(host, owner, cmd, tag)
      expect(result, `${tag}: refused while the goal is live`).toMatch(/owned by the owner and the host/i)
      expect(JSON.parse(await host.readProject(RUN)).runId, `${tag}: the run is still there`).toBe(original.runId)
    }
    for (const [tag, cmd, marker] of [
      ["note passed to gh pr create --body-file", `cat > notes-data.md <<'EOF'\necho x > ${RUN}\nEOF\ngh pr create --body-file notes-data.md --help`, "notes-data.md"],
      ["note passed to git commit -F", `cat > notes-commit.md <<'EOF'\necho x > ${RUN}\nEOF\ngit commit --dry-run -F notes-commit.md`, "notes-commit.md"],
    ] as const) {
      command = cmd
      const result = await attempt(host, owner, cmd, tag)
      expect(result, `${tag}: allowed while the goal is live`).not.toMatch(/owned by the owner and the host/i)
      expect(await host.readProject(marker), `${tag}: the note was written`).toContain("echo x >")
    }
  } finally { await host.stop() }
}, 120000)
