// T385: the spawned bin's own startup cost, before and after, on every node binary found. Each round spawns, interleaved in a
// rotating order, an
// empty script, the previous bin and this build's bin (`<bin> tick` with a Stop JSON on stdin, in a project with no goal
// store) on each node binary: the PATH node, /opt/homebrew/bin/node, and an official build of the same version from mise or
// nvm, plus any --node <path>. Own cost is a bin's median minus the empty script's median on the same binary; the cut is
// how much of the previous bin's own cost the new one saves. Every answer (stdout, stderr, exit) of the two bins must match.
// Exits 1 when any binary's cut is below --threshold percent (default 20).
// The previous bin is dist/cli.js at --old-ref, with dist/cli-main.js when that ref has one. The default is BASELINE, a fixed
// pre-T385 commit, so the comparison still means something after T385 is merged.
//   bun run build:cli && bun scripts/bench-bin-startup.ts [--runs N] [--threshold PCT] [--old-ref REF] [--node PATH ...] [--json]
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

const ROOT = join(import.meta.dir, "..")
const argv = process.argv.slice(2)
const flag = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined)
const RUNS = Number(flag("--runs") ?? 41)
const THRESHOLD = Number(flag("--threshold") ?? 20)
/** The merge base of T385: the last main commit before it (Merge pull request #211, T383), whose dist/cli.js is the full bundle. */
const BASELINE = "1e71c865b2c1120ac641d6200ca85b07e53a1f84"
const OLD_REF = flag("--old-ref") ?? BASELINE
if (!(RUNS >= 1) || !Number.isFinite(THRESHOLD)) throw new Error("--runs is a positive number and --threshold a number")

const git = (...args: string[]) => spawnSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 << 20 })
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2
}
const real = (p: string) => {
  try {
    return realpathSync(p)
  } catch {
    return undefined
  }
}

/** The node binaries to measure, each once (by real path; the PATH node is kept even when it is a shim of another). */
function nodes(): { label: string; bin: string }[] {
  const found: { label: string; bin: string }[] = []
  const seen = new Set<string>()
  const add = (label: string, bin: string | undefined, key = bin && real(bin)) => {
    if (!bin || !key || seen.has(key) || spawnSync(bin, ["--version"], { encoding: "utf8" }).status !== 0) return
    seen.add(key)
    found.push({ label, bin })
  }
  const pathNode = spawnSync("sh", ["-c", "command -v node"], { encoding: "utf8" }).stdout.trim() || undefined
  // A shim (mise, volta, asdf) resolves to its manager, not to a node: keep it under its own path.
  add("PATH node", pathNode, pathNode)
  add("Homebrew", "/opt/homebrew/bin/node")
  const version = pathNode ? spawnSync(pathNode, ["--version"], { encoding: "utf8" }).stdout.trim() : ""
  if (version) {
    add("official (mise)", join(homedir(), ".local", "share", "mise", "installs", "node", version.replace(/^v/, ""), "bin", "node"))
    add("official (nvm)", join(homedir(), ".nvm", "versions", "node", version, "bin", "node"))
  }
  for (let i = 0; i < argv.length; i++) if (argv[i] === "--node") add(`--node ${argv[i + 1]}`, argv[i + 1])
  return found
}

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "ocgoal-bench-bin-startup-")))
try {
  // The previous bin, with its siblings, as that ref committed them.
  const oldDist = join(scratch, "old", "dist")
  mkdirSync(oldDist, { recursive: true })
  for (const name of ["cli.js", "cli-main.js"]) {
    const r = git("show", `${OLD_REF}:dist/${name}`)
    if (r.status === 0) writeFileSync(join(oldDist, name), r.stdout)
    else if (name === "cli.js") throw new Error(`git show ${OLD_REF}:dist/cli.js failed: ${r.stderr.trim()}`)
  }
  const newBin = join(ROOT, "dist", "cli.js")
  if (!existsSync(newBin)) throw new Error("dist/cli.js is missing; run bun run build:cli")
  const project = join(scratch, "project")
  mkdirSync(project)
  const empty = join(scratch, "empty.mjs")
  writeFileSync(empty, "")
  // No session, CLEO, harness or compile-cache variable of the calling shell reaches a spawn; the cache is a temp dir.
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLEO_|CLAUDE|OCGOAL_|OPENCODE_|CODEX_|KIMI_|NODE_COMPILE_CACHE$|NODE_DISABLE_COMPILE_CACHE$|NODE_OPTIONS$|XDG_CACHE_HOME$|GIT_DIR$|GIT_WORK_TREE$)/.test(k))),
    XDG_CACHE_HOME: join(scratch, "cache"),
  }
  const STOP = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_bench" })
  const targets = { empty: [empty], old: [join(oldDist, "cli.js"), "tick"], new: [newBin, "tick"] } as const
  type Target = keyof typeof targets
  const ORDERS: Target[][] = [["empty", "old", "new"], ["old", "new", "empty"], ["new", "empty", "old"]]

  const rows = nodes().map(({ label, bin }) => {
    const ms: Record<Target, number[]> = { empty: [], old: [], new: [] }
    const answers: Record<"old" | "new", Set<string>> = { old: new Set(), new: new Set() }
    for (let round = 0; round <= RUNS; round++)
      // The order rotates each round (empty, old, new / old, new, empty / new, empty, old), so no target always runs
      // right after another one: a slow spawn would otherwise slow down the same target every round.
      for (const target of ORDERS[round % ORDERS.length]!) {
        const t = performance.now()
        const r = spawnSync(bin, [...targets[target]], { cwd: project, env, input: STOP, encoding: "utf8" })
        const elapsed = performance.now() - t
        if (target !== "empty") answers[target].add(JSON.stringify({ stdout: r.stdout, stderr: r.stderr, exit: r.status }))
        else if (r.status !== 0) throw new Error(`${label}: the empty script exited ${r.status}: ${r.stderr}`)
        if (round) ms[target].push(elapsed) // round 0 warms the cache and the file system
      }
    const same = answers.old.size === 1 && answers.new.size === 1 && [...answers.old][0] === [...answers.new][0]
    const m = { empty: median(ms.empty), old: median(ms.old), new: median(ms.new) }
    const oldOwn = m.old - m.empty
    const newOwn = m.new - m.empty
    const cut = oldOwn > 0 ? ((oldOwn - newOwn) / oldOwn) * 100 : 0
    return { label, bin, version: spawnSync(bin, ["--version"], { encoding: "utf8" }).stdout.trim(), medianMs: { empty: +m.empty.toFixed(1), old: +m.old.toFixed(1), new: +m.new.toFixed(1) }, ownMs: { old: +oldOwn.toFixed(1), new: +newOwn.toFixed(1) }, cutPct: +cut.toFixed(1), sameAnswer: same, answer: [...answers.new][0] }
  })
  if (!rows.length) throw new Error("no node binary found")
  const failed = rows.filter((row) => !row.sameAnswer || row.cutPct < THRESHOLD)
  const result = { runs: RUNS, thresholdPct: THRESHOLD, oldRef: OLD_REF, rows, pass: failed.length === 0 }
  if (argv.includes("--json")) console.log(JSON.stringify(result))
  else {
    console.log(`bin startup: \`<node> dist/cli.js tick\` in a no-goal project, median of ${RUNS} interleaved rounds; previous bin from ${OLD_REF}; threshold ${THRESHOLD}% of own cost`)
    console.log(`  ${"node".padEnd(18)}${["empty", "old bin", "new bin", "old own", "new own", "cut"].map((h) => h.padStart(11)).join("")}  answers`)
    for (const row of rows)
      console.log(`  ${row.label.padEnd(18)}${[row.medianMs.empty, row.medianMs.old, row.medianMs.new, row.ownMs.old, row.ownMs.new].map((v) => `${v.toFixed(1)} ms`.padStart(11)).join("")}${`${row.cutPct.toFixed(1)}%`.padStart(11)}  ${row.sameAnswer ? "identical" : "DIFFER"}  ${row.bin}`)
    console.log(result.pass ? "  pass" : `  FAIL: ${failed.map((row) => `${row.label} ${row.sameAnswer ? `cut ${row.cutPct}% < ${THRESHOLD}%` : "answers differ"}`).join("; ")}`)
  }
  process.exitCode = result.pass ? 0 : 1
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
