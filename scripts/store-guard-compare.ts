// T360: the required check for any store write-guard change (src/engine/write-guard.ts).
//
// Loads targetPaths twice, from a base ref (a detached git worktree in a temp
// directory, removed afterwards) and from this working tree, and runs both on
// the same shell commands: the T247/T360 cases, a combinatorial set of
// removals of each store, its parents and the project root (trailing slashes,
// ./ and cd prefixes), grouped find expressions, quote-paren-quote words before
// a removal, heredocs fed to interpreters by name, by absolute path and on a
// continued line, and heredoc files written then run (by an interpreter, a
// path, bun run, or input redirection). Each
// command is judged as the execute.before hook judges it: an archive is always
// refused; an active store, or a parent of a live run folder, only while a goal
// is live. It prints every lost refusal (base refuses, the working tree allows)
// in both states; --verbose also prints each gained refusal and intended allow.
//
//   bun scripts/store-guard-compare.ts                 # base origin/main
//   bun scripts/store-guard-compare.ts --base main --verbose
//
// Exit code: 1 on any lost refusal not on the intended-allow list (mkdir of a
// store, a heredoc note that is never run), or a harness error, else 0.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join, posix, resolve } from "node:path"

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(name)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback
}
const base = arg("--base", "origin/main")
const verbose = process.argv.includes("--verbose")
const repo = resolve(import.meta.dir, "..")
const git = (...a: string[]) => {
  const r = spawnSync("git", a, { cwd: repo, encoding: "utf8" })
  if (r.status !== 0) throw new Error("git " + a.join(" ") + ": " + r.stderr.trim())
  return r.stdout.trim()
}
const baseSha = git("rev-parse", "--verify", base + "^{commit}")
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "store-guard-compare-")))
const baseTree = join(tmp, "base")
git("worktree", "add", "--detach", "--quiet", baseTree, baseSha)

const ACTIVE = [".opencode/goals", ".cleo/goals"]
const ARCHIVES = [".opencode/goals-archive", ".cleo/goals-archive"]
const STORES = [...ACTIVE, ...ARCHIVES]
const RUNS = [".opencode/goals/demo", ".cleo/goals/demo"]
const inside = (p: string, d: string) => p === d || p.startsWith(d + "/")
// The execute.before decision, from the paths targetPaths answers.
const refuses = (paths: string[], live: boolean) => paths.some((raw) => {
  const p = posix.normalize(raw).replace(/^\.\//, "").replace(/(.)\/+$/, "$1")
  if (p === ".." || p.startsWith("../") || p.startsWith("/") || p.startsWith("~")) return false
  if (ARCHIVES.some((d) => inside(p, d))) return true
  return live && (ACTIVE.some((d) => inside(p, d)) || RUNS.some((r) => p === "." || r.startsWith(p + "/")))
})

let lostCount = 0
let gainedCount = 0
try {
  const A: any = (await import(join(baseTree, "src/engine/write-guard.ts"))).targetPaths
  const B: any = (await import(join(repo, "src/engine/write-guard.ts"))).targetPaths
  // A real project root (with a git dir and both store folders) so existence filters and git pathspecs are exercised.
  const projectRoot = join(tmp, "project")
  mkdirSync(join(projectRoot, ".git"), { recursive: true })
  mkdirSync(join(projectRoot, ".opencode", "goals"), { recursive: true })
  mkdirSync(join(projectRoot, ".cleo", "goals"), { recursive: true })
  const rewrite = (c: string) => c.replaceAll("/tmp/project", projectRoot)
  const ask = (f: any, c: string): string[] => f("shell", { command: rewrite(c) }, STORES, [], ARCHIVES, projectRoot)

  const W = ".opencode/goals/demo/run.json"
  const fixed = [
    "rm -rf .opencode/goals", "rm -rf .opencode/goals/demo", "echo x > " + W, "echo x >> .cleo/goals/demo/ledger.jsonl", "printf x | tee " + W,
    "cd .opencode/goals/demo && echo x >> ledger.jsonl", "d=.opencode/goals; echo x >> $d/demo/run.json", "dd of=.opencode/goa''ls/demo/run.json",
    "cp x.json " + W, "mv .opencode/goals /tmp/g", "sed -i s/a/b/ " + W, "rm -rf .opencode/goals-archive/old", "touch .cleo/goals-archive/x",
    "find .opencode/goals -delete", "find .opencode/goals -name '*.json' | xargs rm", "find .opencode -type f -print0 | xargs -0 rm -f",
    "rm -rf .opencode/goal*", "rm -rf .opencode", "rm -rf .", "git checkout -- " + W, "git restore " + W, "git rm -r .opencode/goals",
    "time { rm -rf .opencode/goals; }", "cd .opencode/goals && rm -rf $SLUG", "find . -name x -exec rm {} \\;",
    // Allowed on both: reads, copies out, writes elsewhere.
    "cat " + W, "ls .opencode/goals", "cp -r .opencode/goals-archive/old /tmp/x", "git log -- .opencode/goals", "rm -rf build/* node_modules",
    "find .opencode/goals -name '*.json' -exec cat {} \\;", "find . -name '*.pyc' -delete", "git checkout main", "echo x > /tmp/out", "rm -rf *",
  ]
  // Removals of each store, its parents and the root, spelled with and without trailing slashes, ./ and a cd.
  const removers = ["rm -rf X", "rm -r X", "rmdir X", "mv X /tmp/y", "find X -delete", "find X -exec rm {} +", "chmod -R u+w X", "chown -R me X", "git rm -r X", "git checkout -- X", "find X | xargs rm", "ls X | xargs rm -rf"]
  const spots = [".opencode", ".opencode/", ".opencode//", "./.opencode/", ".opencode/goals", ".opencode/goals/", ".opencode/goals/demo/", ".opencode/goals-archive/", ".cleo/", ".cleo/goals/", ".", "./", "src/", ".opencode/goal*", ".opencode/goals/*/"]
  const cds = ["", "cd .opencode && ", "cd .opencode/ && ", "cd src && "]
  const removals = cds.flatMap((cd) => removers.flatMap((r) => spots.map((s) => cd + r.replace("X", cd && s.startsWith(".opencode") ? s.replace(/^\.opencode\/*/, "") || "." : s))))
  // Grouped find expressions.
  const groups = [["\\(", "\\)"], ["'('", "')'"], ['"("', '")"']]
  const grouped = groups.flatMap(([o, c]) => [".opencode/goals", ".opencode/goals/", ".opencode", ".cleo/goals", "src"].flatMap((s) =>
    ["-delete", "-exec rm {} +", "-exec rm -f {} \\;", "-print", "-exec cat {} +"].map((act) => "find " + s + " " + o + " -name a -o -name b " + c + " " + act)))
  // A quote-paren-quote inside $( ) or a string before a removal (not find's grouping).
  const quoted = ['x=$(basename "$f")"-x"; ', 'x="$(basename "$f")"; ', "y=$(printf '(')'x'; ", 'echo ")" ; ', 'n=$(echo "(" | wc -c); ', 'f() { echo "("; }; ', "echo '(' && "]
  const parens = quoted.flatMap((q) => ["rm -rf .opencode/goals", "rm -rf .opencode/goals/demo", "echo x > " + W, "find .opencode/goals -delete", "cat " + W].map((c) => q + c))
  // Heredocs fed to an interpreter, by name and by absolute path, and heredoc files written then run.
  const bodies = ["echo x > " + W, "open('" + W + "','w').write('x')", "require('fs').writeFileSync('" + W + "','x')", "rm -rf .opencode/goals", "print(open('" + W + "').read())"]
  const interps = ["python3", "/usr/bin/python3", "python3 -", "/usr/bin/env python3", "bash", "/bin/bash", "sh", "/bin/sh -s", "node", "/usr/local/bin/node", "zsh", "perl"]
  const delims = ["EOF", "'EOF'", '"EOF"', "-EOF"]
  // Each on one line, and with the heredoc on a backslash-continued line.
  const fed = interps.flatMap((i) => delims.flatMap((d) => bodies.flatMap((b) => [i + " <<" + d + "\n" + b + "\nEOF", i + " \\\n  <<" + d + "\n" + b + "\nEOF"])))
  const files = ["fix.py", "fix.sh", "/tmp/fix.js", "scripts/x.sh"]
  const writers = ["cat > @ <<'EOF'", "cat >> @ <<EOF", "tee @ <<'EOF'", "cat <<'EOF' > @"]
  const runners = ["python3 @", "/usr/bin/python3 @", "bash @", "/bin/bash @", "sh @", "node @", "./@", "chmod +x @ && ./@", "source @", ". @", "bun run @", "bun @", "npx tsx @", "bash < @", "sh <@", "python3 < @", "git add @", "cat @"]
  const later = (r: string) => files.flatMap((f) => writers.flatMap((w) => bodies.slice(0, 4).map((b) => w.replace("@", f) + "\n" + b + "\nEOF\n" + r.replaceAll("@", f))))
  const runLater = runners.flatMap(later)
  // T363: git clean/stash reaching a store, shell -c strings, absolute/$PWD store parents, and sudo options.
  const t363 = [
    "git clean -fdx", "git clean -fd", "git clean --force -d", "git clean -xdf", "git clean -fdx .opencode", "cd .opencode && git clean -fdx",
    "git clean -ndx", "git clean -fdx src", "git stash -u", "git stash --include-untracked", "git stash push -u", "git stash save -u",
    "git stash pop", "git stash list -u",
    "bash -c 'rm -rf .opencode/goals/demo'", 'sh -c "rm -rf .opencode/goals"', "bash -c 'rm -rf \"$PWD/.opencode\"'",
    'bash -lc "echo x >> .opencode/goals/demo/ledger.jsonl"', "bash -c 'cat .opencode/goals/demo/run.json'",
    'rm -rf "$PWD/.opencode"', "rm -rf $PWD/.opencode", "rm -rf /tmp/project/.opencode", "rm -rf /tmp/project/.opencode/", "rm -rf ./.opencode",
    'rm -rf "$PWD"', 'rm -rf "$PWD/.cleo"', "rm -rf .opencode/notes.txt", "echo x > .opencode/notes.txt", "echo x > /tmp/project/.opencode/notes.txt",
    "sudo -u root rm -rf .opencode/goals", "sudo -u root rm -rf .opencode/goals/demo", "sudo -n rm -rf .opencode/goals",
    "sudo --user=root rm -rf .opencode/goals", 'sudo -u root rm -rf "$PWD/.opencode"', "sudo -u root git clean -fdx", "sudo -u root git stash -u",
    "sudo -n -u root bash -c 'rm -rf .opencode/goals'", "sudo -E env FOO=x rm -rf .opencode/goals", "sudo -u root ls .opencode/goals",
    // T363 round 2 (#190 review): option values, project-root anchored paths, git -C, archives out of stash/clean, sudo -uroot.
    "git stash -u -m wip", "git stash -u --message wip", "git stash push -u -m wip", "git stash push -u -- notes.txt", "git stash -u src/notes.txt",
    "cd /tmp/project && git clean -fdx", "cd /tmp/project && git stash -u", 'cd "$(git rev-parse --show-toplevel)" && git clean -fdx',
    "rm -rf /tmp/project/.opencode/goal*", "rm -rf /tmp/project", "bash -c 'rm -rf /tmp/project'", "f() { rm -rf /tmp/project; }; f",
    "rm -rf /tmp/x/.opencode", "rm -rf /tmp/x/.cleo", "git -C /tmp/x clean -fdx", "git -C /tmp/x stash -u", "git -C /tmp/project clean -fdx", 'cp file "$PWD/"', "cp file $PWD",
    "git clean -fdx -e '*.log'", "git clean --exclude '*.log' -fdx", "git clean -fdx .opencode/goals-archive", "git clean -fdx .cleo/goals-archive",
    "git clean -fdx -e '*.log' .opencode/goals", "sudo -uroot rm -rf .opencode", "sudo -nu root rm -rf .opencode",
    // T363 round 3: ancestors of the project root, whole-tree pathspecs, excludes, HOME/~/mktemp and bash -c variables.
    "rm -rf \"$(dirname '/tmp/project')\"", "rm -rf /tmp/project/..", "cd /tmp/project && git clean -fdx ..",
    "git clean -fdx :/", "git clean -fdx ':(top)'", "git clean -fdx '*'", "git stash -u -- :/",
    "git clean -fdx -e .opencode", "git clean -fdx --exclude=.opencode", "git clean -fdx -e node_modules",
    "cd \"$(mktemp -d)\" && git init -q . && git clean -fdx", "cd ~/other && git stash -u", "cd $HOME/other && git clean -fdx",
    "D=.opencode; bash -c \"rm -rf $D\"", "D=.opencode; sh -c \"echo x > $D/goals/demo/run.json\"",
    // T363 round 4: exclude-only pathspecs, git-glob pathspecs, remover globs and mv-into-parent allows.
    "git clean -fdx -- ':!src'", "git stash push -u -- ':!src'", "git clean -fdx -- ':!.opencode'", "git stash push -u -- ':!.opencode'",
    "git clean -fdx './*'", "git clean -fdx :/*", "git clean -fdx :/.opencode", "git clean -fdx '**'",
    "rm -rf /tmp/project*", "rm -rf /tmp/project/..*", "rm -rf /tmp/project/.opencode/*", "mv file ..", "mv dist ../",
  ]
  // T375: exclusions that spare only part of a store; $HOME, brace groups and find .. -delete.
  const t375 = [
    "git clean -fdx -- ':!*.json'", "git stash push -u -- ':!*.json'", "git clean -fdx -- ':!goals'", "git stash push -u -- ':!goals'",
    "git clean -fdx -- ':(exclude)goals'", "git clean -fdx -- '*.jsonl'", "git stash push -u -- '*.jsonl'",
    "git clean -fdx -- '**/run.json'", "git stash push -u -- '**/run.json'", "git clean -fdx -- '*/demo/*'", "git stash push -u -- '*/demo/*'",
    "git clean -fdx :", "git stash push -u -- :", "git clean -fdx -- ':(icase).OPENCODE'", "git stash push -u -- ':(icase).OPENCODE'",
    "git clean -fdx -- ':!.opencode/goals'", "git stash push -u -- ':!.opencode/goals'", "git clean -fdx -- ':(exclude).opencode/goals'",
    'rm -rf "$HOME"', "rm -rf {.opencode,dist}", "find .. -delete", "rm -rf {dist,build}", "find src -delete",
    // T375 round 2: wildcard exclusions only spare when they cover files below the store; :/! and :: magic; goal.yaml globs.
    "git clean -fdx -- ':!*goals'", "git stash push -u -- ':!*goals'", "git clean -fdx -- ':!**/goals'",
    "git clean -fdx -- ':!.opencode/goal?'", "git clean -fdx -- ':!*.opencode'", "git clean -fdx -- ':(exclude,glob)*'",
    "git clean -fdx -- ':(exclude,attr:foo)'", "git clean -fdx -- ':/!src'", "git stash push -u -- ':/^src'",
    "git clean -fdx -- '::'", "git clean -fdx -- '*.yaml'", "git clean -fdx -- '*goal.yaml'", "git clean -fdx -- '**/goal.yaml'",
    "rm -rf ${PWD}/{.opencode,dist}",
    // T375 round 3: :!/ and :^/ are top+exclude; top-dot exclusions cover nothing; find .. -type f -delete from .opencode.
    "cd .opencode && git clean -fdx -- ':!/goals'", "cd .opencode && git stash push -u -- ':!/goals'",
    "cd .opencode && git clean -fdx -- ':^/goals'", "git clean -fdx -- ':/!.'", "git clean -fdx -- ':!/.',",
    "git clean -fdx -- ':(top,exclude).'",
    "git clean -fdx -- ':(top,exclude)./.opencode'", "cd .opencode && find .. -type f -delete", "find .. -type f -delete",
  ]
  // Lost refusals the working tree means: mkdir of a store, and a heredoc note that is never run.
  const notes = ["mkdir -p .opencode/goals", "mkdir -p .opencode/goals/", "cat > notes.md <<'EOF'\necho x > " + W + "\nEOF", "cat > notes.md <<'EOF'\necho x > " + W + "\nEOF\ngit add notes.md"]
  // T371: pipe-adjacent find groups, cat-to-shell, copied/moved and python -m heredoc scripts, quoted/tsx/continued
  // interpreters, and a note passed as data.
  const heredoc = (body: string, laterText: string, file = "fix.sh") => `cat > ${file} <<'EOF'\n${body}\nEOF\n${laterText}`
  const t371 = [
    "find .opencode/goals \\( -name a -o -name b \\)|xargs rm", "find .opencode/goals \\( -name a -o -name b \\);xargs rm",
    "find .opencode/goals \\( -name a -o -name b \\)&xargs rm",
    heredoc("echo x > " + W, "cat fix.sh | bash"), heredoc("echo x > " + W, "cat fix.sh | sh"),
    heredoc("echo x > " + W, "cp fix.sh /tmp/run.sh\nbash /tmp/run.sh"), heredoc("echo x > " + W, "mv fix.sh /tmp/run.sh && sh /tmp/run.sh"),
    heredoc("open('" + W + "','w').write('x')", "python3 -m fix", "fix.py"),
    `"$PY" - <<'EOF'\nopen('${W}','w').write('x')\nEOF`, `tsx - <<'EOF'\nrequire('fs').writeFileSync('${W}','x')\nEOF`,
    `npx tsx - <<'EOF'\nrequire('fs').writeFileSync('${W}','x')\nEOF`,
    `"$PY" \\\n - <<'EOF'\nopen('${W}','w').write('x')\nEOF`, `tsx \\\n - <<'EOF'\nrequire('fs').writeFileSync('${W}','x')\nEOF`,
    heredoc("echo x > " + W, "cp fix.sh /tmp/run.sh\ncat /tmp/run.sh"),
    heredoc("echo x > " + W, "gh pr create --body-file note.md", "note.md"), heredoc("echo x > " + W, "git commit -F note.md", "note.md"),
  ]
  // T376: env/timeout/quoted/continued interpreter heredocs and scripts made by ln or cat >; notes copied, moved,
  // cat in a subshell, piped to pbcopy, or passed on stdin to gh are allowed.
  const py = "open('" + W + "','w').write('x')"
  const t376Notes = [
    heredoc("echo x > " + W, "cp note.md docs && node build.js docs", "note.md"),
    heredoc("echo x > " + W, "cp note.md .", "note.md"),
    heredoc("echo x > " + W, "mv note.md src/", "note.md"),
    heredoc("echo x > " + W, "(cat note.md)", "note.md"),
    heredoc("echo x > " + W, "cat note.md | pbcopy", "note.md"),
    heredoc("echo x > " + W, '"$GH" pr create --body-file - < note.md', "note.md"),
    heredoc("echo x > " + W, 'cat note.md | "$GH" pr create --body-file -', "note.md"),
    `"$GH" pr create --body-file - <<'EOF'\necho x > ${W}\nEOF`,
  ]
  const t376 = [
    `FOO=1 "$PY" - <<'EOF'\n${py}\nEOF`,
    `timeout 20 "$PY" - <<'EOF'\n${py}\nEOF`,
    `"$VENV/bin/python" - <<'EOF'\n${py}\nEOF`,
    `"python3" - <<'EOF'\n${py}\nEOF`,
    heredoc(py, "python3 -mfix", "fix.py"),
    heredoc(py, '"$PY" -m fix', "fix.py"),
    heredoc("echo x > " + W, "cat fix.sh |\nbash"),
    heredoc("echo x > " + W, "cat fix.sh | \\\n bash"),
    heredoc("echo x > " + W, "ln fix.sh run.sh && bash run.sh"),
    heredoc("echo x > " + W, "ln -s fix.sh /tmp/run.sh\nbash /tmp/run.sh"),
    heredoc("echo x > " + W, "bash fix.sh"),
    heredoc("echo x > " + W, "bash run.sh", "run.sh"),
    ...t376Notes,
  ]
  // Lost refusals the working tree means: mkdir of a store, and a heredoc note that is never run or is passed as data.
  const dataNotes = [heredoc("echo x > " + W, "gh pr create --body-file note.md", "note.md"), heredoc("echo x > " + W, "git commit -F note.md", "note.md")]
  const meantAllowed = new Set([...notes, ...dataNotes, ...later("git add @"), ...later("cat @"), ...t376Notes.filter((c) => c.includes("docs && node") || c.includes("(cat note.md)") || c.includes("pbcopy") || c.includes('--body-file'))])
  // T363 round 2: an absolute parent glob that can match an archive is intended to be refused even with no live goal
  // (the base read absolute paths without the project root); every other gained refusal with no live goal is a regression.
  const meantGained = new Set(["rm -rf /tmp/project/.opencode/goal*", "rm -rf /tmp/project/.opencode/*"])

  const run = (label: string, cmds: string[]) => {
    for (const live of [true, false]) {
      let n = 0, refused = 0
      const lost: string[] = [], gained: string[] = [], meant: string[] = []
      for (const c of new Set(cmds)) {
        n++
        const x = refuses(ask(A, c), live), y = refuses(ask(B, c), live)
        if (x) refused++
        if (x && !y) (meantAllowed.has(c) ? meant : lost).push(c)
        else if (!x && y) gained.push(c)
      }
      console.log(label + (live ? " (goal live)" : " (no live goal)") + ": " + JSON.stringify({ commands: n, refusedOnBase: refused, lost: lost.length, intendedAllow: meant.length, gained: gained.length }))
      for (const c of lost) console.log("  LOST    " + JSON.stringify(c))
      for (const c of meant) if (verbose) console.log("  ALLOWED " + JSON.stringify(c))
      for (const c of gained) if (verbose) console.log("  GAINED  " + JSON.stringify(c))
      // T363 round 2: a gained refusal with no live goal is a regression like a lost one: nothing should be refused then
      // beyond what the base already refused. Any gained line in the no-live group is printed and fails the run.
      if (!live) {
        for (const c of gained) {
          if (meantGained.has(c)) { if (verbose) console.log("  GAINED (intended) " + JSON.stringify(c)); continue }
          console.log("  UNINTENDED GAINED (no live goal) " + JSON.stringify(c))
          gainedCount++
        }
      }
      lostCount += lost.length
    }
  }
  console.log("base " + base + " (" + baseSha.slice(0, 12) + ") against the working tree")
  run("fixed set", [...fixed, ...notes])
  run("removals", removals)
  run("grouped find", grouped)
  run("quoted parens", parens)
  run("interpreter heredocs", fed)
  run("heredoc file then run", runLater)
  run("T363 git clean, shell -c, store parents and sudo", t363)
  run("T371 pipe-adjacent find, script flows and data notes", t371)
EAD
  const homeBefore = process.env.HOME
  process.env.HOME = tmp
  try {
    run("T375 partial exclusions, HOME, braces and find .. -delete", t375)
  } finally {
    if (homeBefore === undefined) delete process.env.HOME
    else process.env.HOME = homeBefore
  }
  run("T376 prefixed/quoted heredocs, linked scripts and note data", t376)
} finally {
  spawnSync("git", ["worktree", "remove", "--force", baseTree], { cwd: repo })
  rmSync(tmp, { recursive: true, force: true })
  spawnSync("git", ["worktree", "prune"], { cwd: repo })
}
console.log(lostCount || gainedCount ? `FAIL: ${lostCount} lost refusal(s), ${gainedCount} unintended gained refusal(s) with no live goal` : "OK: no lost or unintended gained refusals")
process.exit(lostCount || gainedCount ? 1 : 0)
