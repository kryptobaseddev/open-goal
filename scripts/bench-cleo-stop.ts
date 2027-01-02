// T374: what one CLEO Stop costs end to end, against the 100x target set over @cleocode/goal 0.13.1, whose Stop was the
// spawned bin. One git repository with WORKTREES linked worktrees holds a GOALS-goal store; each case puts the store in
// one state, and before every timed run every goal folder is put back to that state: its goal.yaml, run.json and ledger.jsonl
// and nothing else. No stat probe or tree cache is kept from an earlier Stop (T339, T342, T346), so a Stop that records a turn
// reads git across every worktree, as one does whenever the probe misses. The probe-hit case (active-probed) is the one
// exception: each path primes the probe with one Stop of its own, in the same process kind and environment it is timed in (the
// probe key hashes cwd, PATH, HOME and the git variables), and the bench fails unless every sample of that case answered from
// it. Every sample's answer and the target run's status and turn afterwards are checked against the case, for every path of
// this build and for CLEO; 0.13.1's answers are only recorded. Median of RUNS runs per path, after one untimed warm-up.
// Cases, all for a Stop from session ses_bench:
//   no-goal        every goal is finished
//   other-session  the live goals are bound to other sessions (whose own Stops have arrived)
//   active-turn    the newest live goal is bound to this session; nothing changed: a turn is recorded (git reads every tree)
//   active-probed  the same Stop, with the stat probe a priming Stop kept (T339, T342) restored: answered without git
//   budget-held    that goal is budget_limited with its budget-stop lines written: the tick holds read-only
//   would-pause    that goal has two no-progress turns; this Stop pauses it as stalled
// Paths:
//   bin            node dist/cli.js tick, Stop JSON on stdin (the whole process, as a dispatcher spawning it pays)
//   fresh          a fresh node process: import dist/tick.js plus one tick() call, timed inside that process
//   warm           tick() from dist/tick.js already imported (in this bench's bun process)
//   probe          a fresh node process: import dist/status.js plus activeGoalForSession (T355); when it answers
//                  "none" CLEO skips the tick, else the import of dist/tick.js plus tick() is added. n/a when the
//                  status export has no activeGoalForSession (T355 not merged); --status-js <file> points at another build
//   cleo           the installed CLEO CLI's Stop hook end to end: `cleo hook stop --provider claude-code` (--cleo <bin>,
//                  default the cleo on PATH), with this build's dist/cli.js first on PATH as cleo-goal, run with a temp
//                  HOME and CLEO_HOME so it reads and writes nothing of the machine's own CLEO state
//   0.13.1 bin     the same Stop through @cleocode/goal@0.13.1's bin, installed with npm into a temp dir (or --baseline-dir),
//                  with npm's user config set to /dev/null and an empty cache in that dir, so no ~/.npmrc (or token) is read
// Speedup is the 0.13.1 bin median over the path's median.
// --store opencode (default) pins the store to .opencode/goals with .cleo/goal-store.json: CLEO 2026.12.19's Stop dispatcher
// ticks only a directory with .opencode/goals (hasGoalWorkspace). --store cleo keeps the canonical .cleo/goals.
//   bun run build:all && bun scripts/bench-cleo-stop.ts [--quick] [--runs N] [--json] [--store opencode|cleo]
//     [--status-js <file>] [--baseline-dir <dir>] [--cleo <bin>]
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../src/contract/parse"
import { initialRun, type RunState } from "../src/engine/state"
import { Store } from "../src/engine/store"
import { measuredFingerprint } from "../src/util/git"

const ROOT = join(import.meta.dir, "..")
const argv = process.argv.slice(2)
const flag = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined)
const QUICK = argv.includes("--quick")
const RUNS = Number(flag("--runs") ?? (QUICK ? 3 : 20))
const GOALS = QUICK ? 4 : 20
const WORKTREES = QUICK ? 4 : 170
const BASELINE = "0.13.1"
const TICK_JS = join(ROOT, "dist", "tick.js")
const STATUS_JS = flag("--status-js") ?? join(ROOT, "dist", "status.js")
const SESSION = "ses_bench"
const { tick } = (await import(TICK_JS)) as typeof import("../src/cli/tick")

const CASES = ["no-goal", "other-session", "active-turn", "active-probed", "budget-held", "would-pause"] as const
type Case = (typeof CASES)[number]
const PATHS = ["bin", "fresh", "warm", "probe", "cleo", "baseline"] as const
const STORE = flag("--store") ?? "opencode"
if (STORE !== "opencode" && STORE !== "cleo") throw new Error("--store is opencode or cleo")
type Path = (typeof PATHS)[number]

const CONTRACT = (slug: string) =>
  `schema: goal/v1\nid: ${slug}\ntitle: Goal ${slug}\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: the file exists\n    check: {kind: file, path: f}\nbudget: {turns: 100}\n`

// No session, CLEO or harness variable of the shell running the bench reaches a tick or CLEO.
const host = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLEO_|CLAUDE|OCGOAL_|OPENCODE_|CODEX_|KIMI_|GIT_DIR$|GIT_WORK_TREE$)/.test(k)))
const gitEnv = { ...host, GIT_AUTHOR_NAME: "b", GIT_AUTHOR_EMAIL: "b@b", GIT_COMMITTER_NAME: "b", GIT_COMMITTER_EMAIL: "b@b" }
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" })
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
}
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2
}
/** What a tick printed: nothing (no goal to tick), a hold, a continuation block, or something else. */
const kind = (stdout: string) => (!stdout.trim() ? "empty" : stdout.includes('"decision":"block"') ? "block" : stdout.trim() === '{"final":false}' ? "hold" : "other")

/** @cleocode/goal@BASELINE's bin: from --baseline-dir when it holds it, else npm installs it into dir; undefined with a reason when npm fails. */
function baselineBin(dir: string): { bin?: string; reason?: string } {
  const at = (d: string) => join(d, "node_modules", "@cleocode", "goal", "dist", "cli.js")
  const given = flag("--baseline-dir")
  if (given && existsSync(at(given))) return { bin: at(given) }
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "package.json"), "{}\n")
  // A public package: no user config (so no ~/.npmrc token) and a cache of its own.
  const npmEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^npm_config_/i.test(k))), npm_config_userconfig: "/dev/null", npm_config_cache: join(dir, "npm-cache") }
  const r = spawnSync("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", "--no-save", `@cleocode/goal@${BASELINE}`], { cwd: dir, env: npmEnv, encoding: "utf8" })
  if (r.status !== 0 || !existsSync(at(dir))) return { reason: `npm install @cleocode/goal@${BASELINE} failed (${r.status ?? r.error?.message}): ${(r.stderr ?? "").trim().split("\n").at(-1)}` }
  return { bin: at(dir) }
}

// The real path: the probe is keyed on the directory git runs in, and a node process's cwd is always real.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "ocgoal-bench-cleo-stop-")))
try {
  const base = baselineBin(join(scratch, "baseline"))
  const cleoBin = flag("--cleo") ?? (spawnSync("sh", ["-c", "command -v cleo"], { encoding: "utf8" }).stdout.trim() || undefined)
  const probeExport = existsSync(STATUS_JS) && typeof ((await import(STATUS_JS)) as Record<string, unknown>).activeGoalForSession === "function"

  // The repository: one commit, WORKTREES linked worktrees beside it, the goal store inside it.
  // T464: the cleo path gets a repository of its own, built the same way. CLEO's Stop hook writes its database, the goal copy and its
  // lock in .cleo, and a background CLEO process still rewrites the lock after its samples end; in a shared repository that made every
  // later Stop of every other path racy, so no probe was ever kept. The paths of this build are thus measured without CLEO's writes.
  // In a real CLEO project CLEO's hook runs in the same repository and its writes in .cleo can make the probe miss; this bench does not
  // measure that.
  const fixture = async (name: string) => {
  const root = join(scratch, name)
  mkdirSync(root)
  writeFileSync(join(root, "src.txt"), "0\n")
  git(root, "init", "-q", "-b", "main")
  git(root, "add", ".")
  git(root, "commit", "-qm", "seed")
  for (let i = 0; i < WORKTREES; i++) git(root, "worktree", "add", "-q", "--detach", join(scratch, `wt-${name}`, `T${i}`))
  const STOP = JSON.stringify({ hook_event_name: "Stop", session_id: SESSION, cwd: root })
  if (STORE === "opencode") {
    mkdirSync(join(root, ".cleo"))
    writeFileSync(join(root, ".cleo", "goal-store.json"), `${JSON.stringify({ goalsDir: ".opencode/goals", archiveDir: ".opencode/goals-archive" })}\n`)
  }
  // T464: .cleo as `cleo init` leaves it: everything in it but the tracked config is ignored.
  mkdirSync(join(root, ".cleo"), { recursive: true })
  writeFileSync(join(root, ".cleo", ".gitignore"), "*\n!.gitignore\n!goal-store.json\n!project-id\n!project.json\n")
  const store = new Store(root)
  const slugs = Array.from({ length: GOALS }, (_, i) => `goal-${String(i).padStart(2, "0")}`)
  const parsed = slugs.map((slug) => {
    mkdirSync(store.dir(slug), { recursive: true })
    writeFileSync(store.contractPath(slug), CONTRACT(slug))
    return parseContract(CONTRACT(slug), { slug })
  })
  const fingerprint = await measuredFingerprint(root, gitEnv)
  const target = GOALS - 1

  /** Writes every goal's run.json and ledger.jsonl back to the case's state. A quarter of the goals are finished; the
   *  other live ones are bound to their own sessions, each with a tick from that session on its ledger. */
  const reset = (name: Case, probed: Record<string, string>) => {
    for (let i = 0; i < GOALS; i++) {
      const slug = slugs[i]!
      const mine = i === target && name !== "other-session"
      const session = mine ? SESSION : `ses_${i}`
      const run: RunState = initialRun(parsed[i]!.contract!, { sessionID: session, runId: `r${i}`, lock: parsed[i]!.lock, now: 1000 + i })
      run.turn = 2
      run.harness = { name: "claude", version: null, capabilities: null }
      run.bound = { harness: "claude", sessionID: session, at: 1000 + i }
      run.fingerprint = fingerprint
      if (name === "no-goal" || (i % 4 === 0 && i !== target)) run.status = "complete"
      const ledger: Record<string, unknown>[] = [{ type: "start", runId: run.runId }]
      if (!mine) ledger.push({ type: "turn", kind: "tick", turn: 1, boundSessionID: session })
      if (mine && name === "would-pause") run.counters.noProgress = 2
      if (mine && name === "budget-held") {
        run.status = "budget_limited"
        ledger.push(
          { type: "progress", source: "host", kind: "budget_limited", runId: run.runId, turn: run.turn },
          { type: "budget_limited" },
          { type: "summary", status: "budget_limited", turn: run.turn, headline: "budget" },
          { type: "held", runId: run.runId, boundSessionID: session, boundHarness: "claude", boundAt: run.bound.at, status: run.status, turn: run.turn, source: "tick" },
        )
      }
      // Everything a tick left beside goal.yaml goes: the run, the ledger, and the probe and tree caches (T339, T342, T346).
      for (const name of readdirSync(store.dir(slug))) if (name !== "goal.yaml") rmSync(join(store.dir(slug), name), { recursive: true, force: true })
      store.writeRun(run)
      for (const line of ledger) store.ledger(slug, line as Parameters<Store["ledger"]>[1])
      if (mine && name === "active-probed") for (const [file, text] of Object.entries(probed)) writeFileSync(join(store.dir(slug), file), text)
    }
  }
  return { root, STOP, store, slugs, parsed, fingerprint, target, reset, targetDir: () => store.dir(slugs[target]!) }
  }
  const main = await fixture("repo")
  const own = cleoBin !== undefined && STORE === "opencode" ? await fixture("repo-cleo") : main
  const { root, STOP } = main
  /** The repository a path runs in. */
  const fx = (path: Path) => (path === "cleo" ? own : main)
  let probed: Record<string, string> = {}
  /** Whether each active-probed sample through CLEO's hook answered from the probe it primed. */
  const cleoProbeHits: boolean[] = []
  /** How many times the CLEO column's priming Stop kept no probe at all. */
  let cleoPrimedNone = 0

  const stub = join(scratch, "cleo")
  writeFileSync(stub, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(JSON.stringify({ success: false }))})\nprocess.exit(1)\n`)
  chmodSync(stub, 0o755)
  const env = { ...gitEnv, CLEO_HOOK_PROVIDER: "claude-code", OCGOAL_CLEO_BIN: stub }
  // The CLEO path: a temp HOME and CLEO_HOME, the Claude Code project dir, and this build first on PATH as cleo-goal.
  const pathDir = join(scratch, "bin")
  mkdirSync(pathDir)
  symlinkSync(join(ROOT, "dist", "cli.js"), join(pathDir, "cleo-goal"))
  const home = join(scratch, "home")
  mkdirSync(home)
  const cleoEnv = { ...gitEnv, HOME: home, CLEO_HOME: join(home, ".cleo"), CLAUDE_PROJECT_DIR: own.root, PATH: `${pathDir}:${gitEnv.PATH}`, OCGOAL_CLEO_BIN: stub }
  const cleoVersion = (() => {
    if (!cleoBin) return null
    const out = spawnSync(cleoBin, ["--version"], { cwd: root, env: cleoEnv, encoding: "utf8" }).stdout.trim()
    try {
      return String((JSON.parse(out) as { data?: { version?: string } }).data?.version ?? out)
    } catch {
      return out || null
    }
  })()
  const node = (args: string[], input?: string, file = "node", withEnv: Record<string, string | undefined> = env, cwd = root) => {
    const r = spawnSync(file, args, { cwd, env: withEnv, input, encoding: "utf8" })
    if (r.status !== 0) throw new Error(`node ${args.slice(0, 2).join(" ")} exited ${r.status}: ${r.stderr}`)
    return r.stdout
  }
  const inNode = (body: string) => {
    const out = JSON.parse(node(["--input-type=module", "-e", `const t = performance.now(); ${body}; process.stdout.write(JSON.stringify({ ms: performance.now() - t, out, probe }))`])) as { ms: number; out: string; probe?: { state: string } }
    return out
  }
  const tickIn = `(await import(${JSON.stringify(TICK_JS)})).tick(${JSON.stringify(STOP)}, { projectRoot: process.cwd() })`
  /** One sample of a path: its ms and the tick's stdout ("" when the probe skipped it). */
  const sample: Record<Path, () => Promise<{ ms: number; out: string; probe?: string }>> = {
    bin: async () => {
      const t = performance.now()
      const out = node([join(ROOT, "dist", "cli.js"), "tick"], STOP)
      return { ms: performance.now() - t, out }
    },
    fresh: async () => inNode(`let probe; const out = await ${tickIn}`),
    warm: async () => {
      const t = performance.now()
      const out = await tick(STOP, { projectRoot: root, env })
      return { ms: performance.now() - t, out }
    },
    probe: async () => {
      const r = inNode(`const probe = (await import(${JSON.stringify(STATUS_JS)})).activeGoalForSession({ sessionId: ${JSON.stringify(SESSION)}, root: process.cwd() }); const out = probe.state === "none" ? "" : await ${tickIn}`)
      return { ...r, probe: r.probe?.state }
    },
    cleo: async () => {
      const t = performance.now()
      const out = node(["hook", "stop", "--provider", "claude-code"], own.STOP, cleoBin!, cleoEnv, own.root)
      return { ms: performance.now() - t, out }
    },
    baseline: async () => {
      const t = performance.now()
      const out = node([base.bin!, "tick"], STOP)
      return { ms: performance.now() - t, out }
    },
  }
  // CLEO 2026.12.19 runs no tick on a canonical .cleo/goals store, so with --store cleo there is nothing of the tick to time through it.
  const cleoOn = cleoBin !== undefined && STORE === "opencode"
  const available = (path: Path) => (path === "probe" ? probeExport : path === "baseline" ? base.bin !== undefined : path === "cleo" ? cleoOn : true)
  /** What this Stop must answer and leave on the target run, for every path of this build. */
  const EXPECT: Record<Case, { out: string; status: string; turn: number }> = {
    "no-goal": { out: "empty", status: "complete", turn: 2 },
    "other-session": { out: "empty", status: "running", turn: 2 },
    "active-turn": { out: "block", status: "running", turn: 3 },
    "active-probed": { out: "block", status: "running", turn: 3 },
    "budget-held": { out: "hold", status: "budget_limited", turn: 2 },
    "would-pause": { out: "hold", status: "paused", turn: 3 },
  }
  /** Throws unless this sample answered and left the run as the case requires; CLEO turns a hold or an empty tick into no output. */
  const check = (name: Case, path: Path, out: string) => {
    const want = EXPECT[name]
    const answer = kind(out)
    const wantAnswer = path === "cleo" && want.out !== "block" ? "empty" : want.out
    if (answer !== wantAnswer) throw new Error(`${name}/${path}: answered ${answer} (${JSON.stringify(out.slice(0, 200))}), expected ${wantAnswer}`)
    const { store, slugs, target, targetDir } = fx(path)
    const run = store.readRun(slugs[target]!)
    if (run?.status !== want.status || run.turn !== want.turn) throw new Error(`${name}/${path}: left the run ${run?.status} at turn ${run?.turn}, expected ${want.status} at turn ${want.turn}`)
    if (name === "active-probed") {
      // The priming Stop left the probe with no hits; a sample that answered from it leaves exactly one.
      let hits: unknown
      try {
        const text = readFileSync(join(targetDir(), "probe.json"), "utf8")
        hits = (JSON.parse(text.slice(0, text.indexOf("\n") === -1 ? undefined : text.indexOf("\n"))) as { hits?: number }).hits
      } catch {
        hits = undefined
      }
      // T464: through CLEO's hook the probe may miss (CLEO writes in .cleo while the tick runs); that is recorded, not refused.
      if (path === "cleo") cleoProbeHits.push(hits === 1)
      else if (hits !== 1) throw new Error(`active-probed/${path}: the sample did not answer from the primed probe (probe.json hits ${String(hits)}; files ${readdirSync(targetDir()).join(",")})`)
    }
  }

  type Row = { medianMs: Record<Path, number | null>; speedup: Record<Path, number | null>; output: Record<Path, string | null>; probe: string | null; cleoAgrees: boolean | null }
  const results = {} as Record<Case, Row>
  for (const name of CASES) {
    const row: Row = { medianMs: {} as Row["medianMs"], speedup: {} as Row["speedup"], output: {} as Row["output"], probe: null, cleoAgrees: null }
    for (const path of PATHS) {
      if (!available(path)) {
        row.medianMs[path] = null
        row.output[path] = null
        continue
      }
      if (name === "active-probed" && path !== "baseline") {
        // One Stop of this very path keeps the probe it built, in the process and environment the samples run in (a node shim may
        // rewrite PATH, which the probe key hashes); every sample starts from those bytes (no hits yet, inside its 10 minutes).
        probed = {}
        fx(path).reset("active-turn", probed)
        await sample[path]()
        const targetDir = fx(path).targetDir
        probed = Object.fromEntries(readdirSync(targetDir()).filter((n) => n.startsWith("probe")).map((n) => [n, readFileSync(join(targetDir(), n), "utf8")]))
        if (!probed["probe.json"]) {
          if (path !== "cleo") throw new Error(`active-probed/${path}: the priming Stop kept no probe.json`)
          cleoPrimedNone++ // CLEO's writes in .cleo left no probe to answer from (see T464); its samples count as misses below
        }
      }
      const answers = new Set<string>()
      const ms: number[] = []
      for (let i = 0; i <= RUNS; i++) {
        fx(path).reset(name, probed)
        const s = await sample[path]()
        if (path === "baseline") answers.add(kind(s.out))
        else check(name, path, s.out)
        row.output[path] = path === "baseline" ? [...answers].join("/") : kind(s.out)
        if (s.probe) row.probe = s.probe
        if (i) ms.push(s.ms) // the first run is the warm-up
      }
      row.medianMs[path] = +median(ms).toFixed(2)
    }
    // Every sample of every path of this build, and of CLEO, passed check(); CLEO therefore agrees wherever it ran.
    if (row.output.cleo !== null) row.cleoAgrees = true
    for (const path of PATHS) {
      const b = row.medianMs.baseline
      const m = row.medianMs[path]
      row.speedup[path] = b === null || m === null || m === 0 ? null : +(b / m).toFixed(1)
    }
    results[name] = row
  }

  const result = {
    quick: QUICK,
    goals: GOALS,
    worktrees: WORKTREES,
    runs: RUNS,
    node: spawnSync("node", ["--version"], { encoding: "utf8" }).stdout.trim(),
    baseline: { version: BASELINE, available: base.bin !== undefined, ...(base.reason ? { reason: base.reason } : {}) },
    store: STORE === "opencode" ? ".opencode/goals" : ".cleo/goals",
    cleo: { available: cleoOn, bin: cleoBin ?? null, version: cleoVersion, probeHits: cleoOn ? `${cleoProbeHits.filter(Boolean).length}/${cleoProbeHits.length}` : null, primedNone: cleoOn ? cleoPrimedNone : null, ...(cleoBin && !cleoOn ? { reason: "CLEO 2026.12.19 runs no tick on a .cleo/goals store (--store cleo)" } : {}) },
    probe: { available: probeExport, statusJs: STATUS_JS, ...(probeExport ? {} : { reason: "this dist/status.js has no activeGoalForSession export (T355 not merged)" }) },
    cases: results,
  }
  if (argv.includes("--json")) console.log(JSON.stringify(result))
  else {
    const cell = (row: Row, path: Path) => {
      const m = row.medianMs[path]
      if (m === null) return "n/a".padStart(22)
      return `${m.toFixed(1)} ms${path === "baseline" ? "" : ` (${row.speedup[path] ?? "?"}x)`}`.padStart(22)
    }
    console.log(`${GOALS} goals, ${WORKTREES} linked worktrees, median of ${RUNS} runs, node ${result.node}; speedup against @cleocode/goal@${BASELINE}'s bin`)
    if (!base.bin) console.log(`  baseline n/a: ${base.reason}`)
    if (!probeExport) console.log(`  probe n/a: ${result.probe.reason}`)
    console.log(`  store ${result.store}; cleo ${cleoOn ? `${cleoBin} ${cleoVersion}` : `n/a: ${result.cleo.reason ?? "no cleo on PATH"}`}; warm tick() runs in this bench's bun process`)
    // T464: the cleo path runs in a repository of its own; through CLEO's hook its probe may miss, which this counts.
    if (cleoOn) console.log(`  cleo hook: its own repository; active-probed samples that answered from the primed probe: ${result.cleo.probeHits}${cleoPrimedNone ? ` (its priming Stop kept no probe ${cleoPrimedNone} time(s))` : ""}`)
    console.log(`  ${"case".padEnd(14)}${["spawned bin", "fresh import+tick()", "warm tick()", "probe (+tick)", "cleo hook stop", `${BASELINE} bin`].map((h) => h.padStart(22)).join("")}  output`)
    for (const name of CASES) {
      const row = results[name]
      console.log(`  ${name.padEnd(14)}${PATHS.map((p) => cell(row, p)).join("")}  ${row.output.bin}${row.probe ? `, probe ${row.probe}` : ""}${row.output.baseline && row.output.baseline !== row.output.bin ? `, ${BASELINE}: ${row.output.baseline}` : ""}`)
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
