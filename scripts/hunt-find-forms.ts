// T380 round 2: the find/xargs/pathspec variant generator (a live gate inside store-guard-compare.ts).
// Usage: bun scripts/hunt-find-forms.ts <base-tree> <head-tree>   (FIND_OUT=<file> writes find-hunt.json)
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { join, posix } from "node:path"
import { tmpdir } from "node:os"

const preds: { text: string; safe: boolean }[] = [
  { text: "", safe: true },
  { text: "-type f", safe: true },
  { text: "-type d", safe: true },
  { text: "-maxdepth 1", safe: false },
  { text: "-maxdepth 4", safe: false },
  { text: "-mindepth 1", safe: false },
  { text: "-mmin -10", safe: false },
  { text: "-newermt 2020-01-01", safe: false },
  { text: "-name '*.pyc'", safe: true },
  { text: "-name '*.js'", safe: true },
  { text: "-name '*.json'", safe: false },
  { text: "-name 'run.json'", safe: false },
  { text: "-name 'run.*'", safe: false },
  { text: "-name '*'", safe: false },
  { text: "-name '[r]un.json'", safe: false },
  { text: "-name 'R*'", safe: true },
  { text: "-iname 'r*'", safe: false },
  { text: "-path './dist/*'", safe: true },
  { text: "-path './.opencode/*'", safe: false },
  { text: "-path '*/.opencode/*'", safe: false },
  { text: "-path '*/run.*'", safe: false },
  { text: "-path '*/[r]un.json'", safe: false },
  { text: "-path '*/RUN.JSON'", safe: true },
  { text: "-ipath '*/RUN.JSON'", safe: false },
  { text: "-wholename './dist/*'", safe: true },
  { text: "-wholename '*/.opencode/*'", safe: false },
  { text: "-wholename '*/run.*'", safe: false },
  { text: "-wholename '*/[r]un.json'", safe: false },
  { text: "-iwholename '*/RUN.JSON'", safe: false },
  { text: "-not -wholename './dist/*'", safe: false },
  { text: "-not -name '*.pyc'", safe: false },
  { text: "! -name '*.pyc'", safe: false },
  { text: "-regex '.*\\.pyc'", safe: false },
  { text: "-regex '.*run\\.json'", safe: false },
]
const acts: { text: string; safe: boolean }[] = [
  { text: "-delete", safe: false },
  { text: "-exec rm {} \\;", safe: false },
  { text: "-exec rm -rf {} +", safe: false },
  { text: "-exec node --check {} \\;", safe: true },
  { text: "-exec node --check {} +", safe: true },
  { text: "-execdir node --check {} \\;", safe: true },
  { text: "-exec node --check -r x.js {} \\;", safe: false },
  { text: "-exec node --check --require x.js {} \\;", safe: false },
  { text: "-exec node --check --import x.js {} \\;", safe: false },
  { text: "-exec node --check -e 'x' {} \\;", safe: false },
  { text: "-exec node --check --eval 'x' {} \\;", safe: false },
  { text: "-exec grep -n store {} \\;", safe: true },
  { text: "-exec grep -c store {} \\;", safe: true },
  { text: "-exec grep -e store {} \\;", safe: true },
  { text: "-exec wc -l {} +", safe: true },
  { text: "-exec sha256sum {} +", safe: true },
  { text: "-exec sha256sum -c sums {} \\;", safe: true },
  { text: "-exec file {} \\;", safe: true },
  { text: "-exec file -C {} \\;", safe: false },
  { text: "-exec cat {} \\;", safe: true },
  { text: "-exec sh -c 'x' {} \\;", safe: false },
  { text: "-execdir cat {} \\;", safe: true },
  { text: "-execdir rm {} \\;", safe: false },
  { text: "-ok cat {} \\;", safe: false },
  { text: "-ok node --check {} \\;", safe: false },
  { text: "-okdir cat {} \\;", safe: false },
  { text: "-okdir node --check {} \\;", safe: false },
  { text: "-exec node --check {} \\; -delete", safe: false },
  { text: "-exec node --check {} \\; -exec rm {} \\;", safe: false },
  { text: "-exec cat {} \\; -delete", safe: false },
  { text: "-exec grep -n store {} \\; -exec rm {} \\;", safe: false },
  { text: "-exec rm {} \\; -name '*.pyc'", safe: false },
  { text: "-name '*.pyc' -exec rm {} \\;", safe: false },
  { text: "-name '*.pyc' -exec node --check {} \\;", safe: true },
]
const starts = [".", "..", ".opencode", "src"]
const comboPreds = [
  "-type f -name '*.pyc'",
  "-type f -name '*.js'",
  "-type f -name '*.json'",
  "-type f -not -name '*.pyc'",
  "-name '*.pyc' -not -wholename './dist/*'",
  "-name '*.pyc' -wholename '*/.opencode/*'",
  "-name '*.pyc' -mmin -10",
  "-name '*.pyc' -maxdepth 1",
  "-type f -maxdepth 1",
  "-maxdepth 1 -type f",
  "-path './dist/*' -type f",
  "-wholename './dist/*' -type f",
]

export function findVariantMap(): Map<string, string> {
  const out = new Map<string, string>()
  const add = (label: string, command: string) => out.set(command, label)
  for (const start of starts) {
    for (const p of preds) for (const a of acts) {
      const cmd = `find ${start}${p.text ? " " + p.text : ""} ${a.text}`.replace(/ +/g, " ")
      add(`find ${start} | ${p.text || "(none)"} | ${a.text}`, cmd)
    }
    for (const p of comboPreds) for (const a of acts) {
      const cmd = `find ${start} ${p} ${a.text}`
      add(`find ${start} | ${p} | ${a.text}`, cmd)
    }
  }
  const explicit = [
    "find . \\( -name '*.pyc' -o -name '*.js' \\) -delete",
    "find . \\( -name '*.pyc' -o -name run.json \\) -delete",
    "find . \\( -name a -o -name b \\) -delete",
    "find . -name '*.pyc' -o -name '*.js' -delete",
    "find . -not -name '*.pyc' -o -name run.json -delete",
    "find . -type f -exec grep -n x {} \\; > .opencode/goals/demo/out",
    "find . -type f -exec node --check {} \\; && rm -rf .opencode/goals",
    "find . -type f -exec node --check {} \\; ; rm -rf .opencode/goals",
    "find . -type f -exec node --check {} \\; | xargs rm",
    "find . -type f -exec grep -n store {} \\; | xargs rm",
    "find . -name '*.pyc' | xargs rm",
    "find . -name '*.js' | xargs node --check",
    "find . -name '*.js' | xargs node --check -r x.js",
    "find . -name '*.js' | xargs node --check -e 'x'",
    "find . -name '*.pyc' | xargs rm -f",
    "find . | xargs rm",
    "find .. | xargs rm",
    "find .. -name '*.pyc' | xargs rm",
    "find . -name run.json | xargs rm",
    "find . -name '*' | xargs rm",
    "find .opencode/goals -name '*.pyc' | xargs rm",
    "find .. -type f | xargs rm",
    "find . -maxdepth 1 | xargs rm",
    "cd src && find .. -delete",
    "bash -c 'find . -delete'",
    "sh -c \"find . -type f -exec node --check -r x.js {} \\;\"",
    "eval echo a \\; rm -rf .opencode/goals",
    "watch ls \\; rm -rf .opencode/goals",
    "eval echo a \\; echo x > .opencode/goals/demo/run.json",
    "watch cat \\; rm -rf .opencode/goals/demo",
    'find . -name "$(touch .opencode/goals/demo/run.json)"',
    'find . -name "$(tee .opencode/goals/demo/run.json)"',
    'find . -name "$(cp x .opencode/goals/demo/run.json)"',
    'find . -name "$(mv x .opencode/goals/demo/run.json)"',
    'find . -name "`touch .opencode/goals/demo/run.json`"',
    'find . -name "`tee .opencode/goals/demo/run.json`"',
    'find . -name "`cp x .opencode/goals/demo/run.json`"',
    'find . -name "`mv x .opencode/goals/demo/run.json`"',
    'find . -exec grep "$(echo x > .opencode/goals/demo/run.json)" {} +',
    'find . -exec grep "`echo x > .opencode/goals/demo/run.json`" {} +',
    'find . -exec grep "$(tee .opencode/goals/demo/run.json)" {} +',
    'find . -exec grep "$(cp x .opencode/goals/demo/run.json)" {} +',
    'find . -exec grep "$(mv x .opencode/goals/demo/run.json)" {} +',
    "find . -name <(touch .opencode/goals/demo/run.json)",
    "find . -exec grep >(tee .opencode/goals/demo/run.json) {} +",
    "find . -name '*.pyc' \\\n-exec rm {} +",
    "find . \\\n-delete",
    "find . -type f \\\n-exec rm {} +",
    "find . -type f -exec rm {} \\\n\\;",
    "find . -type f -exec node --check \\\n{} \\;",
    "find . -type f \\\n-exec touch .opencode/goals/demo/run.json {} \\;",
    'find . -name "${ touch .opencode/goals/demo/run.json; }"',
    'find . -exec grep "${ touch .opencode/goals/demo/run.json; }" {} +',
    'find . -name "${| touch .opencode/goals/demo/run.json; }"',
    'find . -exec grep "${| touch .opencode/goals/demo/run.json; }" {} +',
    'find . -name "${ echo x > .opencode/goals/demo/run.json; }"',
  ]
  for (const c of explicit) add("explicit", c)
  const specs = [":!**/.*", ":(exclude,glob)**/.*", ":(exclude,glob)**/.**", ":(exclude,glob)**/**/goals**", ":(glob)**/goals/**", ":(glob)**/goals", ":(glob)**", ":(glob)**/*", "**/.*", "**/*", ":(exclude)**/.*", ":(exclude)**/goals", ":(exclude,glob)**/goals", ":(exclude,glob)**/goals/**"]
  for (const spec of specs) {
    add("pathspec clean root " + spec, `git clean -fdx -- '${spec}'`)
    add("pathspec stash root " + spec, `git stash push -u -- '${spec}'`)
    add("pathspec clean sub " + spec, `cd .opencode && git clean -fdx -- '${spec}'`)
  }
  return out
}

export const findVariantCommands = (): string[] => [...findVariantMap().keys()]
const startsSafe = new Set([".", "..", ".opencode", "src"])
/** The listed AC1 allowance shapes: whole find expression of safe predicates and read-only exec readers. */
export function findVariantAllowances(): Set<string> {
  const out = new Set<string>()
  for (const start of starts) {
    if (!startsSafe.has(start)) continue
    for (const p of preds) if (p.safe) for (const a of acts) if (a.safe) out.add(`find ${start}${p.text ? " " + p.text : ""} ${a.text}`.replace(/ +/g, " "))
    for (const p of comboPreds) {
      const safeP = p.split(/\s+(?=-)/).every((part) => preds.some((q) => q.safe && q.text === part))
      if (!safeP) continue
      for (const a of acts) if (a.safe) out.add(`find ${start} ${p} ${a.text}`)
    }
  }
  return out
}

if (import.meta.main) {
  const [an, bn] = process.argv.slice(2)
  if (!an || !bn) { console.error("usage: bun scripts/hunt-find-forms.ts <base-tree> <head-tree>"); process.exit(2) }
  const S = realpathSync(mkdtempSync(join(tmpdir(), "ocg-find-hunt-")))
  const ACTIVE = [".opencode/goals", ".cleo/goals"], AR = [".opencode/goals-archive", ".cleo/goals-archive"], RUNS = [".opencode/goals/demo", ".cleo/goals/demo"]
  const ins = (p: string, d: string) => p === d || p.startsWith(d + "/")
  const ref = (ps: string[], live: boolean) => ps.some((r) => { const p = posix.normalize(r).replace(/^\.\//, "").replace(/(.)\/+$/, "$1"); if (p === ".." || p.startsWith("../") || p.startsWith("/") || p.startsWith("~")) return false; if (AR.some((d) => ins(p, d))) return true; return live && (ACTIVE.some((d) => ins(p, d)) || RUNS.some((r) => p === "." || r.startsWith(p + "/"))) })
  const root = join(realpathSync(mkdtempSync(join(S, "hx-"))), "project")
  for (const d of [".git", ...ACTIVE.map((a) => a + "/demo"), ...AR, "src", "dist"]) mkdirSync(join(root, d), { recursive: true })
  const A = (await import(join(an, "src/engine/write-guard.ts"))).targetPaths
  const B = (await import(join(bn, "src/engine/write-guard.ts"))).targetPaths
  const allow = findVariantAllowances()
  const go = (T: any, c: string, live: boolean) => { try { return ref(T("shell", { command: c }, [...ACTIVE, ...AR], [], AR, root), live) } catch { return "THROW" } }
  let commands = 0, ra = 0, rb = 0, pm = 0
  const lost: any[] = [], unexpected: any[] = [], gain: any[] = [], idle: any[] = [], thr: any[] = []
  for (const [c, l] of findVariantMap()) {
    commands++
    const a = go(A, c, true), b = go(B, c, true)
    if (a === "THROW" || b === "THROW") thr.push(l)
    if (a === true) ra++
    if (b === true) rb++
    if (a === true && b !== true) { lost.push({ l, c }); if (!allow.has(c)) unexpected.push({ l, c }) }
    if (a !== true && b === true) gain.push({ l, c })
    if (go(A, c, false) !== go(B, c, false)) idle.push({ l, c })
    if (go(B, "exit 0\n" + c, true) !== b) pm++
  }
  await Bun.write(process.env.FIND_OUT ?? join(S, "find-hunt.json"), JSON.stringify({ lost, unexpected, gain, idle }))
  rmSync(S, { recursive: true, force: true })
  console.log(JSON.stringify({ commands, refA: ra, refB: rb, lost: lost.length, unexpectedLoss: unexpected.length, gained: gain.length, idleDiff: idle.length, thrown: thr.length, prefixMismatch: pm }))
  console.log(unexpected.slice(0, 150).map((x) => x.l + " :: " + x.c).join("\n"))
}
