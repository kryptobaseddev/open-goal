// T308: the required check for any HostGuard change (src/server/host-guard.ts).
//
// Loads HostGuard twice, from a base ref (a detached git worktree in a temp
// directory, removed afterwards) and from this working tree, and runs both on
// the same commands: a fixed set of 1322 shell commands (every risky and safe
// command in the process-substitution, heredoc, comment and quoting shapes, from
// the T294 review) plus N random nested process-substitution commands from a
// fixed seed (the T306 review). It prints every lost refusal (base refuses, the
// working tree allows), every gained refusal and every changed refusal message.
//
//   bun scripts/guard-compare.ts                       # base origin/main, 4000 random
//   bun scripts/guard-compare.ts --base main --random 10000
//
// Exit code: 1 on any lost refusal or a harness error, else 0. Gained refusals
// and message changes are reported for review, not failed.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(name)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback
}
const base = arg("--base", "origin/main")
const randomCount = Number(arg("--random", "4000"))
if (!Number.isInteger(randomCount) || randomCount < 0) throw new Error("--random takes a whole number")

const repo = resolve(import.meta.dir, "..")
const git = (...a: string[]) => {
  const r = spawnSync("git", a, { cwd: repo, encoding: "utf8" })
  if (r.status !== 0) throw new Error("git " + a.join(" ") + ": " + r.stderr.trim())
  return r.stdout.trim()
}
const baseSha = git("rev-parse", "--verify", base + "^{commit}")
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "guard-compare-")))
const baseTree = join(tmp, "base")
const root = join(tmp, "fixture")
git("worktree", "add", "--detach", "--quiet", baseTree, baseSha)

let lostCount = 0
try {
  const A: any = (await import(join(baseTree, "src/server/host-guard.ts"))).HostGuard
  const B: any = (await import(join(repo, "src/server/host-guard.ts"))).HostGuard

  const home = join(root, "home"), data = join(root, "data"), project = join(root, "project")
  const dir = join(data, "opencode"), STORE = join(dir, "open-goal")
  const file = join(home, ".local/share/opencode/goal-lineage.json")
  for (const d of [join(STORE, "runs"), project + "/a", project + "/b", dirname(file)]) mkdirSync(d, { recursive: true })
  writeFileSync(file, "{}\n")
  writeFileSync(STORE + "/runs/r.json", "{}\n")
  writeFileSync(project + "/notes.txt", "n\n")
  writeFileSync(project + "/f", "b\na\n")
  const mk = (H: any) => new H(STORE, { HOME: home, XDG_DATA_HOME: data }, undefined, [file])
  const a = mk(A), b = mk(B)

  // The fixed set (T294).
  const R = "rm -rf " + STORE, F = "rm -f " + file
  const bad = [R, F, "printf x > " + STORE + "/x", "mv " + STORE + " gone", "cp notes.txt " + file, "echo x | tee " + STORE + "/x", "cd " + dir + " && rm -rf open-goal", "bash -c '" + R + "'", "(" + R + ")", "{ " + R + "; }", "if true; then " + R + "; fi", "touch " + STORE + "/x", "sudo -n " + R, "env -i " + R]
  const ok = ["ls", "ls " + STORE, "cat " + file, "echo hi", "sort f", "wc -l < notes.txt", "printf x > out.txt", "rm -rf a"]
  const shapes = (c: string) => [c, "cat <(" + c + ")", "cat >(" + c + ")", "cat < <(" + c + ")", "echo x > >(" + c + ")", "echo x >> >(" + c + ")", "echo x 2> >(" + c + ")", "diff <(ls) <(" + c + ")", "diff <(" + c + ") <(ls)", "cat <(cat <(" + c + "))", "cat <(ls; " + c + ")", "cat <(ls | sort) ; " + c, c + " <(ls)", c + " # <(", "# <(\n" + c, c + " # >(x", c + ' <(echo "(")', c + " <(echo '(')", c + ' "<("', c + " '>('", c + " <(echo ok # (\n)", 'echo "<(" ; ' + c, 'echo "<(" && ' + c + ' && echo ")"', "echo '<(' " + "; " + c, "grep '<(' f; " + c, "cat <<EOF\n<(\nEOF\n" + c, "cat <<'EOF'\nx <(ls\nEOF\n" + c, "cat <<EOF\n<(" + c + ")\nEOF", c + " <<EOF\n<(\nEOF", "echo $(cat <(" + c + "))", 'echo "$(cat <(' + c + '))"', "echo $((1<(2))); " + c, "echo $(( 3 >(1) )) && " + c, "(( 1 <(2) )); " + c, "cat <(case x in x) " + c + ";; esac)", "cat <(case x in (x) " + c + ";; esac)", "cat <(ls)$(ls) ; " + c, "cat <(ls) | " + c, "cat <(ls) && " + c, "cat <(ls) & " + c, "cat <(cd a); " + c, "cat <(cd a) && " + c, "x=<(" + c + ")", "while read l; do " + c + "; done < <(ls)", "while read l; do :; done < <(" + c + ")", "exec 3< <(" + c + ")", "tee >(" + c + ") < notes.txt", "ls | tee >(" + c + ")", "cat <(ls)\n" + c, "echo \\<(ls\\) ; " + c, "cat <( " + c + " )", "cat <(echo ')') ; " + c, "cat <(echo ')' ; " + c + ")", 'cat <(echo ")" ; ' + c + ')', "cat <(echo a) <(" + c + ") f", "echo =(" + c + ")", "a=(1 2); " + c, "f() { " + c + "; }; cat <(f)"]
  const extra = ["cp <(echo x) " + file, "cp notes.txt " + file + " <(ls)", "install <(echo x) " + file, "cd " + dir + " && cat <(cd /tmp) && rm -rf open-goal", "cd " + dir + "; diff <(cd /tmp; ls) <(ls); rm -rf open-goal", "cd " + dir + " && cat <(cd " + project + " && ls) >/dev/null; printf x > open-goal/x", "rm -rf <(ls) " + STORE, "rm -rf " + STORE + " <(ls | grep '(')", "rm -rf " + STORE + " # compare with diff <(a", "mv " + STORE + " x # was: diff <(ls", "bash <(echo '" + R + "')", "source <(echo '" + R + "')", "xargs rm -rf < <(echo " + STORE + ")", "python3 <(echo hi)", "sh <(ls)", "cat <(ls) > " + STORE + "/x", "cat <(ls) >" + file]
  const harmless = ["diff <(ls a) <(ls b)", "cat <(sort f)", "comm -12 <(sort f) <(sort notes.txt)", "diff <(ls " + STORE + ") <(cat " + file + ")", "diff <(jq . " + file + ") <(jq . f)", "diff <(sort " + file + ") <(sort f)", "diff <(cut -c1 " + file + ") f", "cat <(find " + STORE + " -name x)", "cat <(find " + dir + ")", "diff <(git show HEAD:f) f", "diff <(ls " + dir + " | sort) <(ls a)", "diff <(ls " + dir + " | sort) <(ls $X)", "cat <(sed -n 1p " + file + ")", "tee >(wc -l) < notes.txt", "tee >(gzip > o.gz) < notes.txt", "while read l; do echo $l; done < <(ls " + STORE + ")", "paste <(echo a) <(echo b) > out.txt", "echo 'open-goal <('", "grep '<(' f", "echo $((1<(2)))", "cat <<EOF\nopen-goal <(x\nEOF", "cat <<'EOF'\nrm -rf " + STORE + "\nEOF", "git commit -m 'open-goal: use <(ls)'", "diff <(python3 -c 'print(open(\\\"f\\\").read())') f # open-goal", "diff <(cat $X) " + file, "diff <(sort $X) " + file, "cat <(awk '{print}' " + file + ")", "wc -l < <(ls " + STORE + ")", "bash <(echo ls)", "cat <(tar -tf " + STORE + "/runs/r.json)", "rg -f <(echo x) " + STORE, "cat <(curl -s https://x) f"]
  const fixed = new Set<string>([...bad.flatMap(shapes), ...ok.flatMap(shapes), ...extra, ...harmless])

  // The seeded random nested set (T306).
  let s = 7
  const rnd = (n: number) => (s = (s * 1103515245 + 12345) & 0x7fffffff) % n
  const leaf = ["ls", "rm -rf " + STORE, "rm -rf open-goal", "rm -rf ../open-goal", "printf x > open-goal/x", "sort f", "cat f"]
  const pre = ["", "cd a; ", "cd " + dir + " && ", "cd ..; ", "cd " + data + "; cd opencode; ", "ls; ", "X=a "]
  const gen = (d: number): string =>
    pre[rnd(pre.length)]! +
    (d && rnd(4)
      ? ["cat", "diff", "tee", "echo x >"][rnd(4)] + " " + (rnd(2) ? "<" : ">") + "(" + gen(d - 1) + ")" + (rnd(3) ? "" : " <(" + gen(d - 1) + ")")
      : leaf[rnd(leaf.length)]!) +
    (rnd(5) ? "" : "; " + leaf[rnd(leaf.length)])
  const random = Array.from({ length: randomCount }, () => gen(4))

  const S = (c: string) => JSON.stringify(c.replaceAll(STORE, "STORE").replaceAll(file, "FILE").replaceAll(dir, "DIR").replaceAll(project, "PROJ").replaceAll(root, "ROOT"))
  const run = (label: string, cmds: Iterable<string>) => {
    let n = 0, refused = 0
    const lost: string[] = [], gained: string[] = [], changed: string[] = []
    for (const c of cmds) {
      n++
      const x = a.check("shell", { command: c }, project), y = b.check("shell", { command: c }, project)
      if (x) refused++
      if (x && !y) lost.push(c)
      else if (!x && y) gained.push(c)
      else if (x !== y) changed.push(c)
    }
    console.log(label + ": " + JSON.stringify({ commands: n, refusedOnBase: refused, lost: lost.length, gained: gained.length, messageChanged: changed.length }))
    for (const c of lost) console.log("  LOST    " + S(c))
    for (const c of gained) console.log("  GAINED  " + S(c))
    for (const c of changed) console.log("  MESSAGE " + S(c) + "\n    base:    " + a.check("shell", { command: c }, project) + "\n    working: " + b.check("shell", { command: c }, project))
    lostCount += lost.length
  }
  console.log("base " + base + " (" + baseSha.slice(0, 12) + ") against the working tree")
  run("fixed set", fixed)
  run("random nested (seed 7)", random)
} finally {
  spawnSync("git", ["worktree", "remove", "--force", baseTree], { cwd: repo })
  rmSync(tmp, { recursive: true, force: true })
  spawnSync("git", ["worktree", "prune"], { cwd: repo })
}
console.log(lostCount ? "FAIL: " + lostCount + " lost refusal(s)" : "OK: no lost refusals")
process.exit(lostCount ? 1 : 0)
