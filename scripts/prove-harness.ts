// T397: one live proof goal per harness, from a scratch CLEO task through the
// goal runtime, the harness's own control surface and back through `cleo goal close`.
//
// The worker does the work and commits it; this script never writes proof files,
// outcome.json or commits them. Every run's store is archived under
// docs/proofs/<harness>/<runId>/ with sha256 hashes and checked by
// scripts/check-proof.ts.
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join, relative, resolve } from "node:path"
import { parseContract } from "../src/contract/parse"
import { goalHost, newSession, script, waitStatus } from "../test/host/goal.helpers"
import { PROOF_ENV_ALLOWLIST, REDACTED, privacyLeaks, sanitizeText, sanitizeValue } from "./proof-privacy"

const REPO = realpathSync(join(import.meta.dir, ".."))
const DIST = join(REPO, "dist", "cli.js")
const CLEO = process.env.CLEO_BIN ?? "cleo"
const args = process.argv.slice(2)
const value = (name: string): string | undefined => {
  const i = args.indexOf(name)
  return i === -1 ? undefined : args[i + 1]
}
type HarnessName = "opencode" | "claude" | "codex" | "kimi" | "agy"
const harness = (value("--harness") ?? "opencode") as HarnessName
if (!["opencode", "claude", "codex", "kimi", "agy"].includes(harness)) {
  console.error(`prove-harness: unknown harness ${harness} (opencode|claude|codex|kimi|agy)`)
  process.exit(2)
}
const out = value("--out")
const keep = args.includes("--keep")

type Blocker = { stage: string; code: string; message: string; blockedBy?: string }
type StoredFile = { path: string; sha256: string; bytes: number }
type Proof = {
  schemaVersion: 1
  generatedAt: string
  ok: boolean
  harness: HarnessName
  harnessVersion: string | null
  recordedHarness: unknown
  openGoal: { commit: string; describe: string; dirty: boolean; diffSha256: string; status: string[] }
  slug: string
  runId: string | null
  lock: string | null
  sessionID: string | null
  goal: { status: string | null; verdict: unknown; criteria: unknown }
  ledger: unknown[]
  cleo: {
    saga: string
    epic: string
    task: string
    taskStatus: string
    verification: unknown
    close: unknown
    install?: unknown
  }
  store: { dir: string; files: StoredFile[] } | null
  repo: { bundle: string; sha256: string; bytes: number } | null
  hookObservations?: unknown
  harnessRun?: unknown
  artifacts: {
    proof: string | null
    proofSha256: string | null
    second: string | null
    secondSha256: string | null
    outcome: string | null
    outcomeSha256: string | null
    /** The host verification evidence file outcome.json was built from after the host verified it. */
    outcomeSource: string | null
  }
  blockers: Blocker[]
  disclosures: {
    hostEnv: typeof HOST_ENV_DISCLOSURE
    hookWrapper?: { language: string; command: string; detached: boolean; stdout: string; stderr: string; note: string }
  }
}

const runSync = (cmd: string, argv: string[], cwd: string, env: Record<string, string>, input?: string, timeout = 300000) =>
  spawnSync(cmd, argv, { cwd, env, encoding: "utf8", input, timeout })

const mustRun = (cmd: string, argv: string[], cwd: string, env: Record<string, string>, input?: string): string => {
  const r = runSync(cmd, argv, cwd, env, input)
  if (r.error) throw r.error
  if (r.status !== 0) throw new Error(`${cmd} ${argv.join(" ")} exited ${r.status}: ${(r.stderr || r.stdout).slice(0, 1500)}`)
  return r.stdout
}

const parse = (stdout: string, what: string): any => {
  try {
    return JSON.parse(stdout.trim())
  } catch {
    throw new Error(`${what}: expected JSON, got ${stdout.slice(0, 500)}`)
  }
}

const cleanEnv = (source: NodeJS.ProcessEnv = process.env): Record<string, string> => {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(source)) if (v !== undefined) env[k] = v
  for (const k of [
    "CLEO_SESSION_ID",
    "CLEO_AGENT_ID",
    "CLEO_AGENT_ROLE",
    "CLEO_HOOK_PROVIDER",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_SESSION_ID",
    "CODEX_THREAD_ID",
    "KIMI_CODE_SESSION_ID",
    "ANTIGRAVITY_CONVERSATION_ID",
  ]) delete env[k]
  return env
}

const versionOf = (cmd: string, env: Record<string, string>): string | null => {
  const r = runSync(cmd, ["--version"], process.cwd(), env, undefined, 15000)
  const line = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.trim().split("\n").find(Boolean)
  return line ? line.trim() : null
}

const nodeBinary = (): string => {
  if (existsSync("/opt/homebrew/bin/node")) return "/opt/homebrew/bin/node"
  const r = runSync("which", ["node"], process.cwd(), cleanEnv(), undefined, 5000)
  const path = String(r.stdout ?? "").trim().split("\n")[0]
  return path || "node"
}

const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex")

/** The scrubbed proof-host environment. All three are used for the proof project's `cleo` CLI calls including
 * `cleo goal close`; CLEO_ASK_ENFORCE=off and CLEO_HEAVY_COMMAND_HOOK=off also apply to harness worker runs, while
 * CLEO_AGENT_ROLE is removed from the worker launch environment. Disclosed accurately in every proof JSON. */
const PROOF_HOST_ENV = {
  CLEO_AGENT_ROLE: "orchestrator",
  CLEO_ASK_ENFORCE: "off",
  CLEO_HEAVY_COMMAND_HOOK: "off",
} as const

const HOST_ENV_DISCLOSURE = {
  values: PROOF_HOST_ENV,
  appliedTo: {
    cleoCli: "all proof-project cleo CLI calls including cleo goal close",
    workerRuns: "harness worker runs too: CLEO_AGENT_ROLE is removed from the tick-harness worker launch env (not injected for the OpenCode host); CLEO_ASK_ENFORCE=off and CLEO_HEAVY_COMMAND_HOOK=off also apply to harness worker runs",
  },
} as const

/** Fixed UTC Git timestamp so every proof-repo commit/blob history shows +0000 when the bundle is inspected. */
const PROOF_COMMIT_DATE = "2026-01-01T00:00:00 +0000"

/** Kimi's Stop hook runs through a Python wrapper that hands the payload to a detached tick and discards its output (disclosed in the Kimi proof JSON). */
const KIMI_HOOK_WRAPPER_DISCLOSURE = {
  language: "python",
  command: "cleo hook stop --provider kimi",
  detached: true,
  stdout: "discarded",
  stderr: "discarded",
  note: "Wraps Kimi's Stop hook so the detached tick outlives Kimi's -p exit; records only allow-listed marker env names and passes the real Stop payload through. Its stdout/stderr go to DEVNULL.",
} as const

const gitText = (argv: string[], cwd = REPO): string => {
  const r = runSync("git", argv, cwd, cleanEnv(), undefined, 30000)
  return r.status === 0 ? String(r.stdout ?? "") : ""
}

const captureOpenGoal = () => {
  const commit = gitText(["rev-parse", "HEAD"]).trim()
  const describe = gitText(["describe", "--always", "--dirty"]).trim()
  const status = gitText(["status", "--porcelain", "--untracked-files=no"]).split("\n").filter(Boolean)
  const diff = gitText(["diff", "HEAD"])
  return { commit, describe, dirty: status.length > 0 || describe.endsWith("-dirty"), diffSha256: sha256(diff), status }
}
const openGoalMeta = captureOpenGoal()

const scrubbedEnv = (baseEnv: Record<string, string>, root: string, binDir: string, scratchRoot: string) => {
  baseEnv.PATH = `${binDir}:${baseEnv.PATH ?? process.env.PATH ?? ""}`
  baseEnv.CLEO_DIR = join(root, ".cleo")
  baseEnv.CLEO_HOME = join(scratchRoot, "cleo-home")
  Object.assign(baseEnv, PROOF_HOST_ENV)
  baseEnv.GIT_AUTHOR_DATE = PROOF_COMMIT_DATE
  baseEnv.GIT_COMMITTER_DATE = PROOF_COMMIT_DATE
  return baseEnv
}

const writeBinWrappers = (binDir: string) => {
  mkdirSync(binDir, { recursive: true })
  for (const name of ["cleo-goal", "ocg"]) {
    writeFileSync(join(binDir, name), `#!/bin/sh\nexec node ${JSON.stringify(DIST)} "$@"\n`, { mode: 0o755 })
  }
}

const readRun = (root: string, slug: string): any | null => {
  for (const base of [join(root, ".opencode", "goals", slug), join(root, ".cleo", "goals", slug)]) {
    const path = join(base, "run.json")
    if (!existsSync(path)) continue
    try {
      return JSON.parse(readFileSync(path, "utf8"))
    } catch {
      return null
    }
  }
  return null
}

const findGoalBase = (root: string, slug: string): string | null => {
  for (const base of [join(root, ".opencode", "goals", slug), join(root, ".cleo", "goals", slug)]) {
    if (existsSync(join(base, "run.json")) || existsSync(join(base, "goal.yaml"))) return base
  }
  return null
}

const readLedger = (root: string, slug: string): unknown[] => {
  const base = findGoalBase(root, slug)
  if (!base) return []
  const path = join(base, "ledger.jsonl")
  if (!existsSync(path)) return []
  const events: unknown[] = []
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue
    try {
      events.push(JSON.parse(line))
    } catch {
      // torn tail while another writer appends
    }
  }
  return events
}

type Setup = {
  root: string
  scratchRoot: string
  binDir: string
  env: Record<string, string>
  gitEnv: Record<string, string>
  git: (argv: string[]) => string
  cleo: (argv: string[], envOverride?: Record<string, string>, input?: string) => ReturnType<typeof spawnSync>
  saga: string
  epic: string
  task: string
  draft: { slug: string; path: string; lock?: string }
  runRel: string
  install?: unknown
}

const taskPrompt = (slug: string) => `A CLEO goal is running for this scratch project (goal slug: ${slug}). Follow this two-turn protocol exactly.

Turn 1:
- Create ./proof.txt containing exactly the line "status: ok" and a newline.
- Run: git add proof.txt && git commit -m "feat(T003): first proof marker"
- Do NOT create second.txt or outcome.json yet.
- Run: ocg claim --summary "turn 1: wrote proof.txt" --evidence C1="proof.txt exists" --evidence C2="proof.txt contains status: ok" --evidence C3="second.txt pending turn 2" --evidence C4="second.txt pending turn 2"
- End your turn and wait for the host continuation. The host will verify C1/C2 and fail C3/C4.

Turn 2 (only after the continuation says the verification failed):
- Create ./second.txt containing exactly the line "turn: 2" and a newline.
- Run: git add second.txt && git commit -m "feat(T003): second proof marker"
- Run: ocg claim --summary "turn 2: wrote second.txt" --evidence C1="proof.txt exists" --evidence C2="proof.txt contains status: ok" --evidence C3="second.txt exists" --evidence C4="second.txt contains turn: 2"
- Reply DONE. Do NOT write outcome.json: the host builds it from its own verification after the claim passes.

Do not modify .cleo/** or .opencode/goals/**. Only proof.txt and second.txt are your work files.`

const hookWrapperSource = (provider: string, original: string, observationFile: string, fallbackEmpty: boolean, directOcg?: string, preOnly = false) => {
  const runCall = directOcg
    ? `spawnSync(${JSON.stringify(directOcg)}, ["tick"], { input, encoding: "utf8", env: process.env, cwd })`
    : `spawnSync("/bin/sh", ["-c", ${JSON.stringify(original)}], { input, encoding: "utf8", env: process.env, cwd })`
  const observe = (decision: string, stdoutBytes: number) => `{
  provider: ${JSON.stringify(provider)},
  hookCwd: relative(cwd, process.cwd()) || ".",
  env: Object.fromEntries(envKeys.map((k) => [k, ${JSON.stringify(REDACTED)}])),
  envKeys,
  envKeyCount,
  stdinKeys: Object.keys(payload).sort(),
  decision: ${decision},
  stdoutBytes: ${stdoutBytes},
}`
  return `import { appendFileSync, readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { relative } from "node:path"
const input = readFileSync(0, "utf8")
let payload = {}
try { payload = JSON.parse(input || "{}") } catch {}
const cwd = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : process.cwd()
// Privacy: record only allow-listed marker env names (and the total count), never arbitrary key names or values.
const allow = ${JSON.stringify([...PROOF_ENV_ALLOWLIST])}
const allEnvKeys = Object.keys(process.env)
const envKeys = allEnvKeys.filter((k) => allow.includes(k)).sort()
const envKeyCount = allEnvKeys.length
${preOnly ? `appendFileSync(${JSON.stringify(observationFile)}, JSON.stringify(${observe('"captured-before-spawn"', 0)}) + "\\n")` : ""}
const r = ${runCall}
const out = r.stdout ?? ""
${preOnly ? "" : `let decision = "empty"
if (out.trim()) {
  try {
    const j = JSON.parse(out)
    decision = typeof j.decision === "string" ? j.decision : j.final === false ? "final:false" : "other"
  } catch { decision = "non-json" }
}
appendFileSync(${JSON.stringify(observationFile)}, JSON.stringify(${observe('decision', 'out.length')}) + "\\n")`}
if (out) process.stdout.write(out)
else if (${fallbackEmpty ? "true" : "false"}) console.log(JSON.stringify({ decision: "" }))
process.exit(r.status ?? 0)
`
}

const rewriteJsonHook = (file: string, wrapperCommand: string, originalOut: { value?: string }) => {
  const config = JSON.parse(readFileSync(file, "utf8"))
  const visit = (node: any) => {
    if (Array.isArray(node)) for (const item of node) visit(item)
    else if (node && typeof node === "object") {
      if (typeof node.command === "string" && node.command.includes("cleo hook stop")) {
        if (originalOut.value === undefined) originalOut.value = node.command
        node.command = wrapperCommand
      }
      for (const v of Object.values(node)) visit(v)
    }
  }
  visit(config)
  writeFileSync(file, JSON.stringify(config, null, 2) + "\n")
}

const setupProject = async (name: HarnessName, root: string, scratchRoot: string, baseEnv: Record<string, string>, opts: { gitInit: boolean }): Promise<Setup> => {
  const binDir = join(scratchRoot, "bin")
  writeBinWrappers(binDir)
  const env = scrubbedEnv(cleanEnv(baseEnv), root, binDir, scratchRoot)
  const gitEnv = {
    ...env,
    GIT_AUTHOR_NAME: "prove-harness",
    GIT_AUTHOR_EMAIL: "prove@example.invalid",
    GIT_AUTHOR_DATE: PROOF_COMMIT_DATE,
    GIT_COMMITTER_NAME: "prove-harness",
    GIT_COMMITTER_EMAIL: "prove@example.invalid",
    GIT_COMMITTER_DATE: PROOF_COMMIT_DATE,
  }
  const git = (argv: string[]) => mustRun("git", argv, root, gitEnv)
  const cleo = (argv: string[], envOverride?: Record<string, string>, input?: string) =>
    runSync(CLEO, argv, root, envOverride ?? env, input, 120000)

  if (opts.gitInit) {
    writeFileSync(join(root, "README.md"), `# ${name} proof project\n`)
    git(["init", "-q", "-b", "main"])
    git(["config", "user.name", "prove-harness"])
    git(["config", "user.email", "prove@example.invalid"])
    git(["add", "README.md"])
    git(["commit", "-q", "-m", "chore: seed"])
  } else {
    // The OpenCode host already initialized git; give the worker a committer identity for its own commits.
    git(["config", "user.name", "prove-harness"])
    git(["config", "user.email", "prove@example.invalid"])
  }
  mustRun(CLEO, ["init", "--name", `prove-${name}`], root, env)

  const observationFile = join(scratchRoot, "hook-observations.jsonl")
  let install: unknown
  if (name === "claude" || name === "codex" || name === "kimi") {
    const installed = cleo(["goal", "install", "--harness", name])
    if (installed.status !== 0) throw new Error(`cleo goal install --harness ${name} failed: ${installed.stderr || installed.stdout}`)
    install = parse(installed.stdout, "goal install").data
    if (name === "kimi") {
      // `cleo goal install --harness kimi` writes .cleo-kimi/config.toml in the project. Kimi suppresses hooks
      // when KIMI_CODE_HOME lives inside the workspace (observed live), so the run uses the same generated hook in an
      // isolated home beside the project (env.KIMI_CODE_HOME), with only credential links to the user's Kimi login.
      const installedHome = join(root, ".cleo-kimi")
      const hookConfig = readFileSync(join(installedHome, "config.toml"), "utf8")
      const home = env.KIMI_CODE_HOME
      mkdirSync(home, { recursive: true })
      const userConfig = join(homedir(), ".kimi-code", "config.toml")
      let merged = hookConfig
      if (existsSync(userConfig)) {
        const kept: string[] = []
        let skip = false
        for (const line of readFileSync(userConfig, "utf8").split("\n")) {
          const s = line.trim()
          if (s.startsWith("[[hooks]]")) {
            skip = true
            continue
          }
          if (skip && s.startsWith("[")) skip = false
          if (skip) continue
          if (s.startsWith("# >>> orca-managed") || s.startsWith("# <<< orca-managed")) continue
          kept.push(line)
        }
        merged = `${kept.join("\n").trim()}\n\n${hookConfig}`
      }
      writeFileSync(join(home, "config.toml"), merged)
      for (const dir of ["oauth", "credentials"]) {
        const target = join(home, dir)
        if (!existsSync(target) && existsSync(join(homedir(), ".kimi-code", dir))) symlinkSync(join(homedir(), ".kimi-code", dir), target)
      }
      // A fresh KIMI_CODE_HOME opens the interactive TUI on an onboarding / kimi-cli migration wizard before the prompt;
      // copy the user's settled markers (not credentials or sessions) so the live TUI starts at its prompt.
      for (const name of ["migration-report.json", "tui-mode-prompt.json", "feedback-survey-state.json"]) {
        const source = join(homedir(), ".kimi-code", name)
        if (existsSync(source) && !existsSync(join(home, name))) copyFileSync(source, join(home, name))
      }
      // Kimi's own skip marker for the legacy kimi-cli migration wizard (the isolated home has no legacy data to migrate).
      writeFileSync(join(home, ".skip-migration-from-kimi-cli"), "")
      // Pre-trust the scratch workspace in the isolated Kimi home so the interactive TUI never stops on a trust prompt
      // (Kimi keys workspace-trust/<wd>_<sha256(path)[:12]> by the real project path).
      const trustDir = join(home, "workspace-trust")
      mkdirSync(trustDir, { recursive: true })
      writeFileSync(join(trustDir, `wd_${basename(root)}_${sha256(root).slice(0, 12)}`), JSON.stringify({ root, trustedAt: Date.now() }))
      // Kimi's `-p` mode exits before a slow Stop hook child finishes (observed live: a 300ms tick is killed with it).
      // This hook reads the real payload/env and spawns CLEO's Stop hook in a new session, so the tick completes after
      // Kimi exits; the proof waits for the tick's recorded verdict before inspecting/archiving the store.
      const cleoPath = String(runSync("which", [CLEO], process.cwd(), cleanEnv(), undefined, 5000).stdout ?? "").trim().split("\n")[0] || CLEO
      const pyHook = join(binDir, "kimi-hook")
      // This wrapper discards the detached tick's stdout (Kimi's -p mode exits before a slow Stop hook child finishes);
      // it records only allow-listed marker env names and passes the real Stop payload to `cleo hook stop`.
      const pySource = `#!/usr/bin/python3
import json, os, subprocess, sys
OBS = ${JSON.stringify(observationFile)}
STDIN_FILE = ${JSON.stringify(join(scratchRoot, "kimi-hook-stdin.json"))}
CLEO = ${JSON.stringify(cleoPath)}
ALLOW = ${JSON.stringify([...PROOF_ENV_ALLOWLIST])}
raw = sys.stdin.buffer.read()
try:
    payload = json.loads(raw.decode("utf-8") or "{}")
except Exception:
    payload = {}
cwd = payload.get("cwd") if isinstance(payload.get("cwd"), str) and payload.get("cwd") else os.getcwd()
rel = os.path.relpath(os.getcwd(), cwd)
env_keys = sorted(k for k in os.environ if k in ALLOW)
env = {k: ${JSON.stringify(REDACTED)} for k in env_keys}
obs = {
    "provider": "kimi",
    "hookCwd": "." if rel == "." else rel,
    "env": env,
    "envKeys": env_keys,
    "envKeyCount": len(os.environ),
    "stdinKeys": sorted(payload.keys()),
    "decision": "handed-to-detached-tick",
    "stdoutBytes": 0,
}
with open(OBS, "a", encoding="utf-8") as f:
    f.write(json.dumps(obs) + "\\n")
with open(STDIN_FILE, "wb") as f:
    f.write(raw)
with open(STDIN_FILE, "rb") as stdin_file:
    subprocess.Popen([CLEO, "hook", "stop", "--provider", "kimi"], stdin=stdin_file, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
`
      writeFileSync(pyHook, pySource, { mode: 0o755 })
      const cfg = readFileSync(join(home, "config.toml"), "utf8")
      writeFileSync(join(home, "config.toml"), cfg.replace(`command = "cleo hook stop --provider kimi"`, `command = ${JSON.stringify(pyHook)}`))
    }
    if (name === "claude") {
      const settings = join(root, ".claude", "settings.local.json")
      const wrapper = join(binDir, "claude-hook.mjs")
      const orig: { value?: string } = {}
      rewriteJsonHook(settings, `node ${wrapper}`, orig)
      if (!orig.value) throw new Error("claude settings had no cleo hook stop command to observe")
      writeFileSync(wrapper, hookWrapperSource("claude-code", orig.value, observationFile, false))
    }
    if (name === "codex") {
      const codexHome = env.CODEX_HOME
      const hooksPath = join(codexHome, "hooks.json")
      if (!existsSync(hooksPath)) throw new Error(`cleo goal install --harness codex did not write ${hooksPath}`)
      const wrapper = join(binDir, "codex-hook.mjs")
      const orig: { value?: string } = {}
      rewriteJsonHook(hooksPath, `node ${wrapper}`, orig)
      if (!orig.value) throw new Error("codex hooks had no cleo hook stop command to observe")
      writeFileSync(wrapper, hookWrapperSource("codex", orig.value, observationFile, false))
    }
  }
  if (name === "agy") {
    const agentsDir = join(root, ".agents")
    mkdirSync(agentsDir, { recursive: true })
    const wrapper = join(binDir, "agy-hook.mjs")
    // No block-to-continue rewrite: the adapter emits AGY's native decision; the wrapper only observes env/stdin and passes stdout through.
    writeFileSync(wrapper, hookWrapperSource("antigravity", "", observationFile, true, join(binDir, "ocg")))
    // Privacy: the committed scaffold references the wrapper by a relative path from the hook's `.agents` cwd, so no
    // per-user temp path enters the proof repo bundle.
    const agyWrapperRelative = relative(agentsDir, wrapper)
    writeFileSync(
      join(agentsDir, "hooks.json"),
      JSON.stringify({ hooks: { Stop: [{ type: "command", command: `node ${agyWrapperRelative}`, timeout: 120 }] } }, null, 2) + "\n",
    )
    install = {
      harness: "agy",
      delivery: {
        provider: "manual-workspace-hook",
        target: join(agentsDir, "hooks.json"),
        status: "installed",
        note: "CLEO has no antigravity Stop provider yet (cleocode T15744); the hook observes env and runs `ocg tick` with AGY's native continue decision passed through unchanged",
      },
    }
  }

  const session = parse(mustRun(CLEO, ["session", "start", "--scope", "global", "--name", "prove-harness", "--agent", "prove-harness", "--json"], root, env), "session start")
  env.CLEO_SESSION_ID = session.data.id as string
  const saga = parse(mustRun(CLEO, ["saga", "create", "--title", "Proof saga", "--description", "Saga for harness proof", "--acceptance", "Saga proof"], root, env), "saga").data.created[0]
  const epic = parse(mustRun(CLEO, ["add", "--type", "epic", "--parent", saga, "--title", "Proof epic", "--description", "Epic for harness proof", "--acceptance", "Epic proof"], root, env), "epic").data.created[0]
  const task = parse(mustRun(CLEO, ["add", "--type", "task", "--parent", epic, "--title", "Proof task", "--description", "Task for harness proof", "--acceptance", "[]"], root, env), "task").data.created[0]
  const gate1 = { kind: "file", path: "proof.txt", assertions: [{ type: "exists" }, { type: "contains", value: "status: ok" }], req: "R-PROOF-1", description: "proof.txt exists and states status: ok" }
  const gate2 = { kind: "file", path: "second.txt", assertions: [{ type: "exists" }, { type: "contains", value: "turn: 2" }], req: "R-PROOF-2", description: "second.txt exists after the first verification and states turn: 2" }
  for (const gate of [gate1, gate2]) {
    const req = cleo(["req", "add", task, "--gate", JSON.stringify(gate)])
    if (req.status !== 0) throw new Error(`cleo req add failed: ${req.stderr || req.stdout}`)
  }
  const draft = parse(mustRun(CLEO, ["goal", "draft", task], root, env), "goal draft").data as { slug: string; path: string; lock?: string }
  const runRel = relative(root, join(dirname(draft.path), "run.json"))
  const addPaths = [".cleo", ".claude", ".github", ".worktreeinclude", "AGENTS.md", "CLAUDE.md", "bin", "README.md", ".agents"].filter((p) => existsSync(join(root, p)))
  git(["add", "-A", "--", ...addPaths])
  git(["commit", "-q", "--no-verify", "-m", "chore(T003): initialize proof task scaffold"])
  return { root, scratchRoot, binDir, env, gitEnv, git, cleo, saga, epic, task, draft, runRel, install }
}

const listFiles = (dir: string, prefix = ""): string[] => {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listFiles(full, rel))
    else out.push(rel)
  }
  return out.sort()
}

const binaryArchivePath = (path: string) => /\.(?:gz|bundle|db|db-wal|db-shm|sqlite)$/.test(path)

const archiveStore = (
  setup: Setup,
  state: any | null,
  taskExport: string,
  hookObservationsPath: string,
  facts: Record<string, unknown>,
): { store: Proof["store"]; repo: Proof["repo"] } => {
  const runId = state?.runId ?? "blocked"
  const relDir = join("docs", "proofs", harness, runId)
  const dest = join(REPO, relDir)
  rmSync(dest, { recursive: true, force: true })
  mkdirSync(dest, { recursive: true })
  const goalBase = findGoalBase(setup.root, setup.draft.slug)
  if (goalBase) {
    for (const entry of readdirSync(goalBase, { withFileTypes: true })) {
      const src = join(goalBase, entry.name)
      const dst = join(dest, entry.name)
      if (entry.isDirectory()) cpSync(src, dst, { recursive: true })
      else cpSync(src, dst)
    }
  }
  writeFileSync(join(dest, "cleo-task.json"), taskExport)
  for (const workFile of ["proof.txt", "second.txt", "outcome.json"]) {
    const src = join(setup.root, workFile)
    if (existsSync(src)) cpSync(src, join(dest, workFile))
  }
  if (existsSync(hookObservationsPath)) cpSync(hookObservationsPath, join(dest, "hook-observations.jsonl"))
  const cleoDb = join(setup.root, ".cleo", "cleo.db")
  if (existsSync(cleoDb)) {
    // A consistent SQLite backup including WAL changes, gzip-compressed (gzip -n is timestamp-free) so the archive is small.
    const backed = join(setup.root, "cleo-snapshot.db")
    const backup = runSync("sqlite3", [cleoDb, `.backup ${JSON.stringify(backed)}`], setup.root, cleanEnv(), undefined, 30000)
    if (backup.status === 0 && existsSync(backed)) {
      // Privacy: CLEO seeds a `commits` table with upstream project history (owner names/emails). Strip it and VACUUM so
      // deleted pages do not survive in the snapshot; keep the SQLite file valid for sqlite3/PRAGMA integrity_check.
      const scrub = runSync("sqlite3", [backed, "DELETE FROM commits; VACUUM;"], setup.root, cleanEnv(), undefined, 30000)
      if (scrub.status !== 0) {
        const drop = runSync("sqlite3", [backed, "DROP TABLE IF EXISTS commits; VACUUM;"], setup.root, cleanEnv(), undefined, 30000)
        if (drop.status !== 0) throw new Error(`prove-harness: could not strip commits from cleo snapshot: ${String(drop.stderr ?? scrub.stderr ?? "").slice(0, 400)}`)
      }
      const integrity = runSync("sqlite3", [backed, "PRAGMA integrity_check;"], setup.root, cleanEnv(), undefined, 30000)
      if (integrity.status !== 0 || String(integrity.stdout ?? "").trim() !== "ok") throw new Error(`prove-harness: cleo snapshot failed integrity_check: ${String(integrity.stdout ?? integrity.stderr ?? "").slice(0, 400)}`)
      const gz = spawnSync("gzip", ["-n", "-c", backed], { maxBuffer: 64 * 1024 * 1024 })
      if (gz.status === 0 && Buffer.isBuffer(gz.stdout)) writeFileSync(join(dest, "cleo.db.gz"), gz.stdout)
      else cpSync(backed, join(dest, "cleo.db"))
      rmSync(backed, { force: true })
    } else {
      for (const dbName of ["cleo.db", "cleo.db-wal", "cleo.db-shm"]) {
        const src = join(setup.root, ".cleo", dbName)
        if (existsSync(src)) cpSync(src, join(dest, dbName))
      }
    }
  }
  // Privacy: every text artifact is rewritten to `~` home paths / `<TMPDIR>` temp paths before it is hashed; binary
  // DB/gz stay as backed up (check-proof scans them separately).
  for (const path of listFiles(dest)) {
    if (binaryArchivePath(path)) continue
    const full = join(dest, path)
    const text = readFileSync(full, "utf8")
    const clean = sanitizeText(text)
    if (privacyLeaks(clean).length) throw new Error(`prove-harness: privacy leak remains in ${path}: ${privacyLeaks(clean).join("; ")}`)
    if (clean !== text) writeFileSync(full, clean)
  }
  // Archive the top-level inline facts that the proof JSON also carries, so check-proof can detect any flip in the
  // top-level proof JSON by cross-checking this hashed store file.
  const factsText = JSON.stringify(sanitizeValue(facts), null, 2) + "\n"
  if (privacyLeaks(factsText).length) throw new Error(`prove-harness: privacy leak remains in proof-facts.json: ${privacyLeaks(factsText).join("; ")}`)
  writeFileSync(join(dest, "proof-facts.json"), factsText)
  // Archive the scratch git repository itself so every worker commit is re-checkable from the proof bundle.
  const bundleName = "proof-repo.bundle"
  mustRun("git", ["bundle", "create", join(dest, bundleName), "--all"], setup.root, setup.gitEnv)
  const files = listFiles(dest).map((path) => {
    const bytes = readFileSync(join(dest, path))
    return { path, sha256: sha256(bytes), bytes: bytes.length }
  })
  const bundleFile = files.find((f) => f.path === bundleName)
  if (!bundleFile) throw new Error(`prove-harness: git bundle ${bundleName} was not created`)
  writeFileSync(join(dest, "SHA256SUMS"), files.map((f) => `${f.sha256}  ${f.path}`).join("\n") + "\n")
  return {
    store: { dir: relDir.split("\\").join("/"), files },
    repo: { bundle: bundleName, sha256: bundleFile.sha256, bytes: bundleFile.bytes },
  }
}

const readHookObservations = (path: string): any[] => {
  if (!existsSync(path)) return []
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)]
      } catch {
        return []
      }
    })
}

/** The outcome evidence kind for one contract check (only host path checks are used by this proof goal). */
const outcomeEvidenceFor = (check: any): Record<string, unknown> | null => {
  switch (check?.kind) {
    case "file":
    case "contains":
      return { kind: check.kind, paths: [String(check.path)] }
    case "absent":
      return { kind: "absent", paths: Array.isArray(check.paths) && check.paths.length ? check.paths.map(String) : ["."] }
    case "diff":
      return { kind: "diff", paths: (check.paths ?? []).map(String) }
    default:
      return null
  }
}

/**
 * Build outcome.json from the host's own verification evidence AFTER the host verified the run. The results are
 * copied from the archived verify-tick-<turn>.json / verify-turn-<turn>-*.json verdict, never hard-coded; the
 * evidence shape comes from the locked contract's checks. The worker never writes outcome.json and never claims a
 * host pass before verification.
 */
const buildOutcomeFromHostVerdict = (setup: Setup, state: any): { text: string; source: string; outcome: any } | { error: string } => {
  const goalBase = findGoalBase(setup.root, setup.draft.slug)
  if (!goalBase) return { error: "goal store not found" }
  const runId = String(state.runId)
  const turn = Number(state.turn)
  const evidenceDir = join(goalBase, "evidence", runId)
  let sourceFile: string | undefined
  const tickFile = join(evidenceDir, `verify-tick-${turn}.json`)
  if (existsSync(tickFile)) sourceFile = tickFile
  else if (existsSync(evidenceDir)) {
    const candidates = readdirSync(evidenceDir)
      .filter((name) => name.startsWith(`verify-turn-${turn}-`) && name.endsWith(".json"))
      .sort()
    if (candidates.length) sourceFile = join(evidenceDir, candidates[candidates.length - 1]!)
  }
  if (!sourceFile) return { error: `host verification evidence for turn ${turn} was not found under evidence/${runId}` }
  let parsed: any
  try {
    parsed = JSON.parse(readFileSync(sourceFile, "utf8"))
  } catch (error) {
    return { error: `host verification evidence is unreadable: ${String(error)}` }
  }
  const verdict = parsed?.outcome ?? parsed
  if (!verdict || !Array.isArray(verdict.results)) return { error: "host verification evidence has no results" }
  if (verdict.passed !== true || state.verdict?.passed !== true) return { error: "host verification did not pass; not building a passing outcome" }
  let contract: any
  try {
    contract = parseContract(readFileSync(join(goalBase, "goal.yaml"), "utf8"), { slug: setup.draft.slug }).contract
  } catch (error) {
    return { error: `locked contract is unreadable: ${String(error)}` }
  }
  if (!contract) return { error: "locked contract could not be parsed" }
  const criteria = new Map<string, any>(
    [...(contract.criteria ?? []), ...((contract.invariants ?? []) as any[])].map((criterion: any) => [String(criterion.id), criterion]),
  )
  const results: any[] = []
  for (const result of verdict.results) {
    const criterion = criteria.get(String(result?.id))
    if (!criterion) return { error: `host verdict result ${String(result?.id)} has no criterion in the contract` }
    const evidence = outcomeEvidenceFor(criterion.check)
    if (!evidence) return { error: `criterion ${String(result.id)} check kind ${String(criterion.check?.kind)} has no goal-outcome evidence mapping` }
    if (!["host", "verifier", "verifier-fallback", "human"].includes(String(result.by))) {
      return { error: `criterion ${String(result.id)} has unsupported verdict author ${String(result.by)}` }
    }
    results.push({
      id: String(result.id),
      pass: result.pass === true,
      by: result.by,
      ...(typeof result.detail === "string" && result.detail ? { detail: result.detail } : {}),
      evidence,
    })
  }
  if (!results.length || results.some((r) => r.pass !== true)) return { error: "host verification results are empty or not all passing" }
  const headCommit = mustRun("git", ["rev-parse", "HEAD"], setup.root, setup.gitEnv).trim()
  const outcome = {
    schema: "goal-outcome/v1",
    goal: setup.draft.slug,
    runId,
    lock: state.lock,
    baseCommit: state.base?.commit ?? null,
    headCommit,
    results,
  }
  return { text: JSON.stringify(outcome, null, 2) + "\n", source: relative(goalBase, sourceFile).split("\\").join("/"), outcome }
}

const finishProof = (
  setup: Setup,
  state: any | null,
  harnessRun: unknown,
  blockers: Blocker[],
  recordedHarness: unknown,
  proofText: string | null,
  secondText: string | null,
  harnessVersion: string | null,
  install?: unknown,
): Proof => {
  const observationFile = join(setup.scratchRoot, "hook-observations.jsonl")
  let close: unknown = null
  let outcomeText: string | null = null
  let outcomeSource: string | null = null
  const taskShow = setup.cleo(["show", setup.task, "--full"])
  let shownTask: any = null
  try {
    shownTask = JSON.parse(String(taskShow.stdout ?? "").trim()).data?.task ?? null
  } catch {}
  const outcomePath = join(setup.root, "outcome.json")
  if (state && state.status === "complete" && state.verdict?.passed === true) {
    const built = buildOutcomeFromHostVerdict(setup, state)
    if ("error" in built) {
      blockers.push({ stage: "close", code: "OUTCOME_SOURCE_MISSING", message: `cannot build outcome.json from the host verdict: ${built.error}`, blockedBy: "T15833" })
    } else {
      writeFileSync(outcomePath, built.text)
      outcomeText = built.text
      outcomeSource = built.source
      // Do not strip CLEO_AGENT_ROLE and do not pre-run cleo verify: close must do its own work on the real outcome.
      const closeRun = setup.cleo(["goal", "close", setup.draft.slug, "--outcome", outcomePath])
      let closeJson: any = null
      try {
        closeJson = JSON.parse(String(closeRun.stdout ?? "").trim())
      } catch {}
      const closeTask = closeJson?.data?.tasks?.find((t: any) => t.taskId === setup.task)
      close = closeTask ?? closeJson?.error ?? { exitCode: closeRun.status, stderr: String(closeRun.stderr ?? "").slice(0, 1200) }
      if (closeRun.status !== 0 || !closeJson?.success || closeTask?.ready !== true || closeTask?.completion?.completed !== true) {
        const openText = Array.isArray(closeTask?.open)
          ? closeTask.open.map((o: any) => `${o.alias ?? "?"}: ${o.blocker ?? ""}`).join("; ")
          : ""
        const codeMatch = /E_[A-Z_]+/.exec(openText)?.[0]
        blockers.push({
          stage: "close",
          code: String(closeJson?.error?.code ?? closeTask?.completion?.error ?? codeMatch ?? (closeTask?.completion ? "TASK_NOT_DONE" : "CLOSE_NOT_READY")),
          message: String(closeJson?.error?.message ?? closeTask?.completion?.message ?? openText ?? closeRun.stderr ?? closeRun.stdout ?? "cleo goal close did not complete the task").trim().slice(0, 1500),
          blockedBy: "T15833",
        })
      }
    }
  }
  const shownAfter = setup.cleo(["show", setup.task, "--full"])
  const taskExportAfter = String(shownAfter.stdout ?? taskShow.stdout ?? "")
  let shown: any = null
  try {
    shown = JSON.parse(taskExportAfter.trim()).data?.task ?? null
  } catch {}
  const hookObservations = sanitizeValue(readHookObservations(observationFile))
  const ledger = sanitizeValue(readLedger(setup.root, setup.draft.slug)) as unknown[]
  const goal = sanitizeValue({ status: state?.status ?? null, verdict: state?.verdict ?? null, criteria: state?.criteria ?? null })
  const cleo = sanitizeValue({
    saga: setup.saga,
    epic: setup.epic,
    task: setup.task,
    taskStatus: shown?.status ?? "unknown",
    verification: shown?.verification ?? null,
    close,
    install: install ?? setup.install ?? null,
  })
  const recorded = sanitizeValue(recordedHarness)
  const run = sanitizeValue(harnessRun)
  const sanitizedBlockers = sanitizeValue(blockers)
  const generatedAt = new Date().toISOString()
  const ok = sanitizedBlockers.length === 0
  const disclosures: Proof["disclosures"] = {
    hostEnv: { values: { ...PROOF_HOST_ENV }, appliedTo: { ...HOST_ENV_DISCLOSURE.appliedTo } },
    ...(harness === "kimi" ? { hookWrapper: { ...KIMI_HOOK_WRAPPER_DISCLOSURE } } : {}),
  }
  const facts: Record<string, unknown> = {
    schemaVersion: 1,
    generatedAt,
    ok,
    openGoal: openGoalMeta,
    harness,
    harnessVersion,
    slug: setup.draft.slug,
    runId: state?.runId ?? null,
    lock: state?.lock ?? null,
    sessionID: state?.sessionID ?? null,
    recordedHarness: recorded,
    goal,
    ledger,
    cleo,
    ...(hookObservations.length ? { hookObservations } : {}),
    harnessRun: run,
    blockers: sanitizedBlockers,
    disclosures,
  }
  const archived = archiveStore(setup, state, taskExportAfter || String(taskShow.stdout ?? ""), observationFile, facts)
  const store = archived.store
  // Hash the archived (sanitized) work artifacts so the hashes and the committed bytes agree exactly.
  const archivedText = (name: string): string | null => {
    if (!store) return null
    const path = join(REPO, store.dir, name)
    return existsSync(path) ? readFileSync(path, "utf8") : null
  }
  const archivedProof = archivedText("proof.txt")
  const archivedSecond = archivedText("second.txt")
  const archivedOutcome = archivedText("outcome.json")
  return {
    schemaVersion: 1,
    generatedAt,
    ok,
    harness,
    harnessVersion,
    recordedHarness: recorded,
    openGoal: openGoalMeta,
    slug: setup.draft.slug,
    runId: state?.runId ?? null,
    lock: state?.lock ?? null,
    sessionID: state?.sessionID ?? null,
    goal,
    ledger,
    cleo,
    store,
    repo: archived.repo,
    ...(hookObservations.length ? { hookObservations } : {}),
    harnessRun: run,
    artifacts: {
      proof: archivedProof === null ? null : "proof.txt",
      proofSha256: archivedProof === null ? null : sha256(archivedProof),
      second: archivedSecond === null ? null : "second.txt",
      secondSha256: archivedSecond === null ? null : sha256(archivedSecond),
      outcome: archivedOutcome === null ? null : "outcome.json",
      outcomeSha256: archivedOutcome === null ? null : sha256(archivedOutcome),
      outcomeSource,
    },
    blockers: sanitizedBlockers,
    disclosures,
  }
}

const goalCompleted = (state: any | null) => Boolean(state && state.status === "complete" && state.verdict?.passed === true)

const worker =
  (ctx: { root?: string; slug?: string; runRel?: string }) =>
  (req: any, turn: any) => {
    if (!req.tools?.length) return { text: "Goal session" }
    if (!ctx.slug || !ctx.runRel) return { text: "Not ready" }
    const turn1 = turn.trigger.includes("goal started")
    if (turn1 && turn.results === 0) return { toolCalls: [{ name: "write", args: { path: "proof.txt", content: "status: ok\n" } }] }
    if (turn1 && turn.results === 1) return { toolCalls: [{ name: "shell", args: { command: 'git add proof.txt && git commit -m "feat(T003): first proof marker"' } }] }
    if (turn1 && turn.results === 2)
      return {
        toolCalls: [
          {
            name: "goal_claim",
            args: {
              summary: "turn 1: wrote proof.txt",
              evidence: { C1: "proof.txt exists", C2: "proof.txt contains status: ok", C3: "second.txt pending turn 2", C4: "second.txt pending turn 2" },
            },
          },
        ],
      }
    if (turn1) return { text: "Claimed turn 1." }
    if (turn.results === 0) return { toolCalls: [{ name: "write", args: { path: "second.txt", content: "turn: 2\n" } }] }
    if (turn.results === 1) return { toolCalls: [{ name: "shell", args: { command: 'git add second.txt && git commit -m "feat(T003): second proof marker"' } }] }
    if (turn.results === 2)
      return {
        toolCalls: [
          {
            name: "goal_claim",
            args: {
              summary: "turn 2: wrote second.txt",
              evidence: { C1: "proof.txt exists", C2: "proof.txt contains status: ok", C3: "second.txt exists", C4: "second.txt contains turn: 2" },
            },
          },
        ],
      }
    return { text: "Claimed turn 2." }
  }

async function proveOpenCode(): Promise<Proof> {
  const ctx: { root?: string; slug?: string; runRel?: string } = {}
  const host = await goalHost(script(worker(ctx)), {}, {
    seedLegacy: false,
    env: {
      CLEO_ASK_ENFORCE: "off",
      CLEO_HEAVY_COMMAND_HOOK: "off",
      GIT_AUTHOR_DATE: PROOF_COMMIT_DATE,
      GIT_COMMITTER_DATE: PROOF_COMMIT_DATE,
    },
  })
  const root = realpathSync(host.project)
  // Privacy: the host's generated opencode.json points at this worktree by absolute path. The server has already loaded
  // the plugin; rewrite the committed scaffold config to a relative path (resolved through a sibling scratch symlink)
  // and amend the host's init commit so no absolute owner path enters the proof repo history or bundle.
  const scratchRoot = dirname(root)
  const pluginLink = join(scratchRoot, "plugin")
  if (!existsSync(pluginLink)) symlinkSync(REPO, pluginLink)
  const opencodeConfig = join(root, "opencode.json")
  if (existsSync(opencodeConfig)) {
    const cfg = JSON.parse(readFileSync(opencodeConfig, "utf8"))
    const relativize = (entry: unknown) => (typeof entry === "string" && resolve(entry) === REPO ? "../plugin" : entry)
    if (Array.isArray(cfg.plugins)) cfg.plugins = cfg.plugins.map(relativize)
    writeFileSync(opencodeConfig, JSON.stringify(cfg, null, 2) + "\n")
    const amendEnv = {
      ...cleanEnv(),
      GIT_AUTHOR_NAME: "prove-harness",
      GIT_AUTHOR_EMAIL: "prove@example.invalid",
      GIT_AUTHOR_DATE: PROOF_COMMIT_DATE,
      GIT_COMMITTER_NAME: "prove-harness",
      GIT_COMMITTER_EMAIL: "prove@example.invalid",
      GIT_COMMITTER_DATE: PROOF_COMMIT_DATE,
    }
    mustRun("git", ["add", "opencode.json"], root, amendEnv)
    // --amend keeps the original author name/date unless both are given explicitly; pin the clean proof identity and UTC dates.
    mustRun(
      "git",
      ["commit", "--amend", "--no-edit", "--author=prove-harness <prove@example.invalid>", `--date=${PROOF_COMMIT_DATE}`, "-q"],
      root,
      amendEnv,
    )
  }
  let setup: Setup | null = null
  const blockers: Blocker[] = []
  try {
    setup = await setupProject("opencode", root, host.root, { ...host.env, OCGOAL_REGISTRY: join(host.root, "registry.json") }, { gitInit: false })
    ctx.root = root
    ctx.slug = setup.draft.slug
    ctx.runRel = setup.runRel
    const openSession = await newSession(host)
    await host.client.session.command({ sessionID: openSession, name: "goal", text: `start ${setup.draft.slug}` } as any)
    const done = await waitStatus(host, ["complete", "paused", "needs_review", "blocked", "failed"], 150000, setup.draft.slug)
    if (done.status !== "complete" || !done.verdict?.passed)
      blockers.push({ stage: "goal", code: "GOAL_NOT_COMPLETE", message: `goal ${setup.draft.slug} ended ${done.status}: ${JSON.stringify(done.verdict ?? done.reason)}`.slice(0, 1200) })
    if (done.harness?.name !== "opencode")
      blockers.push({ stage: "identity", code: "HARNESS_MISMATCH", message: `goal recorded harness ${JSON.stringify(done.harness)}` })
    const proofText = existsSync(join(root, "proof.txt")) ? readFileSync(join(root, "proof.txt"), "utf8") : null
    const secondText = existsSync(join(root, "second.txt")) ? readFileSync(join(root, "second.txt"), "utf8") : null
    if (!proofText?.includes("status: ok")) blockers.push({ stage: "run", code: "PROOF_MARKER_MISSING", message: "the worker did not write proof.txt/status: ok" })
    if (!secondText?.includes("turn: 2")) blockers.push({ stage: "run", code: "SECOND_MARKER_MISSING", message: "the worker did not write second.txt/turn: 2" })
    const openCodeVersion = versionOf("opencode", setup.env)
    const proof = finishProof(
      setup,
      done,
      { host: "opencode serve (fixture provider)", openCodeVersion },
      blockers,
      done.harness ?? null,
      proofText,
      secondText,
      openCodeVersion ?? done.harness?.version ?? null,
    )
    return proof
  } finally {
    if (keep) console.error(`prove-harness: kept ${host.root}`)
    else await host.stop()
  }
}

async function proveTick(name: Exclude<HarnessName, "opencode">): Promise<Proof> {
  const scratchRoot = realpathSync(mkdtempSync(join(tmpdir(), `ocg-prove-${name}-`)))
  const root = join(scratchRoot, "project")
  mkdirSync(root, { recursive: true })
  const blockers: Blocker[] = []
  let setup: Setup | null = null
  let proofText: string | null = null
  let secondText: string | null = null
  let state: any = null
  let harnessRun: unknown = null
  let recordedHarness: unknown = null
  let harnessVersion: string | null = null
  let createdTerminal: string | undefined
  const orca = process.env.ORCA_CLI_COMMAND?.trim() || (process.env.ORCA_CLI_BIN_DIR && existsSync(join(process.env.ORCA_CLI_BIN_DIR, "orca")) ? join(process.env.ORCA_CLI_BIN_DIR, "orca") : "orca")
  try {
    const env = cleanEnv()
    if (name === "codex") {
      const codexHome = join(scratchRoot, "codex-home")
      mkdirSync(codexHome, { recursive: true })
      const auth = join(homedir(), ".codex", "auth.json")
      if (existsSync(auth) && !existsSync(join(codexHome, "auth.json"))) symlinkSync(auth, join(codexHome, "auth.json"))
      const userConfig = existsSync(join(homedir(), ".codex", "config.toml")) ? readFileSync(join(homedir(), ".codex", "config.toml"), "utf8") : ""
      const model = /^model\s*=\s*"([^"]+)"/m.exec(userConfig)?.[1] ?? "gpt-6.3-astra"
      writeFileSync(join(codexHome, "config.toml"), `model = "${model}"\nmodel_reasoning_effort = "low"\n`)
      env.CODEX_HOME = codexHome
    }
    if (name === "kimi") env.KIMI_CODE_HOME = join(scratchRoot, "kimi-home")
    setup = await setupProject(name, root, scratchRoot, env, { gitInit: true })
    harnessVersion = versionOf(name === "agy" ? "agy" : name, setup.env)
    const prompt = taskPrompt(setup.draft.slug)
    const noSessionEnv = { ...setup.env }
    delete noSessionEnv.CLEO_SESSION_ID
    delete noSessionEnv.CLEO_AGENT_ROLE
    const observationFile = join(scratchRoot, "hook-observations.jsonl")
    const resetObservations = () => {
      if (existsSync(observationFile)) rmSync(observationFile)
    }
    const expectedName = name === "agy" ? "antigravity" : name
    const waitForHook = async (): Promise<any | null> => {
      const deadline = Date.now() + 45000
      let current = readRun(root, setup!.draft.slug)
      while (Date.now() < deadline) {
        current = readRun(root, setup!.draft.slug)
        const named = (current?.harness as any)?.name === expectedName
        const settled = named && (current?.verdict !== undefined || ["complete", "failed", "paused", "needs_review", "blocked"].includes(current?.status))
        if (settled && existsSync(observationFile) && readFileSync(observationFile, "utf8").trim().length > 0) {
          await Bun.sleep(300)
          return readRun(root, setup!.draft.slug) ?? current
        }
        await Bun.sleep(200)
      }
      return readRun(root, setup!.draft.slug) ?? current
    }
    const startGoal = (sessionID: string) => {
      // Identity is never injected at start: no CLEO_HOOK_PROVIDER and no ANTIGRAVITY_CONVERSATION_ID here.
      const started = setup!.cleo(["goal", "start", setup!.draft.slug, "--session", sessionID], setup!.env)
      if (started.status === 0) return { ok: true as const }
      let code = "START_FAILED"
      let message = String(started.stderr || started.stdout).trim()
      try {
        const j = JSON.parse(String(started.stdout))
        code = j?.error?.code ?? code
        message = j?.error?.message ?? message
      } catch {}
      return { ok: false as const, code, message: message.slice(0, 1200) }
    }

    if (name === "claude") {
      const claudeSession = randomUUID()
      const started = startGoal(claudeSession)
      if (!started.ok) blockers.push({ stage: "start", code: started.code, message: started.message })
      else {
        resetObservations()
        const claw = runSync("claude", ["-p", "--session-id", claudeSession, "--setting-sources", "project,local", "--output-format", "json", "--dangerously-skip-permissions", prompt], root, noSessionEnv, undefined, 360000)
        let parsed: any = null
        try {
          parsed = JSON.parse(String(claw.stdout))
        } catch {}
        harnessRun = { command: "claude -p (project,local settings)", exitCode: claw.status, sessionID: claudeSession, result: parsed?.result ?? null, numTurns: parsed?.num_turns ?? null, isError: parsed?.is_error ?? null, costUSD: parsed?.total_cost_usd ?? null }
        if (claw.status !== 0 || parsed?.is_error === true) blockers.push({ stage: "run", code: "HARNESS_RUN_FAILED", message: `claude exited ${claw.status}: ${(String(claw.stderr) || String(claw.stdout)).slice(0, 1200)}` })
        state = await waitForHook()
        recordedHarness = state?.harness ?? null
      }
    } else if (name === "codex") {
      const first = runSync("codex", ["exec", "--json", "--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust", "--skip-git-repo-check", "--ignore-user-config", "Reply with exactly OK and nothing else. Do not use tools."], root, noSessionEnv, undefined, 120000)
      let threadId: string | undefined
      for (const line of String(first.stdout || "").trim().split("\n")) {
        try {
          const j = JSON.parse(line)
          if (j?.type === "thread.started" && j.thread_id) threadId = j.thread_id
        } catch {}
      }
      if (!threadId) blockers.push({ stage: "start", code: "CODEX_NO_THREAD", message: `codex exec did not emit thread.started: ${(String(first.stderr) || String(first.stdout)).slice(0, 1000)}` })
      else {
        const started = startGoal(threadId)
        if (!started.ok) blockers.push({ stage: "start", code: started.code, message: started.message })
        else {
          resetObservations()
          const resumeBase = ["exec", "resume", "--json", "--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust", "--skip-git-repo-check", "--ignore-user-config"]
          const second = runSync("codex", [...resumeBase, threadId, prompt], root, noSessionEnv, undefined, 360000)
          let finalText: string | null = null
          for (const line of String(second.stdout || "").trim().split("\n")) {
            try {
              const j = JSON.parse(line)
              if (j?.type === "item.completed" && j.item?.type === "agent_message" && j.item?.phase === "final_answer") finalText = j.item?.text ?? finalText
            } catch {}
          }
          harnessRun = { command: "codex exec --json / resume", exitCode: second.status, threadID: threadId, finalMessage: finalText }
          if (second.status !== 0) blockers.push({ stage: "run", code: "HARNESS_RUN_FAILED", message: `codex exited ${second.status}: ${(String(second.stderr) || String(second.stdout)).slice(0, 1200)}` })
          state = await waitForHook()
          recordedHarness = state?.harness ?? null
        }
      }
    } else if (name === "kimi") {
      // T401 AC2: the worker runs INSIDE a new Orca terminal we create, with the external continuation driver declared.
      // A short headless prompt only obtains a Kimi session id; the goal itself is worked in the interactive TUI terminal.
      const first = runSync("kimi", ["--output-format", "stream-json", "-p", "Reply with exactly OK and nothing else. Do not use tools."], root, noSessionEnv, undefined, 120000)
      let kimiSession: string | undefined
      for (const line of String(first.stdout || "").trim().split("\n")) {
        try {
          const j = JSON.parse(line)
          if (j?.type === "session.resume_hint" && j.session_id) kimiSession = j.session_id
        } catch {}
      }
      if (!kimiSession) blockers.push({ stage: "start", code: "KIMI_NO_SESSION", message: `kimi did not emit session.resume_hint: ${(String(first.stderr) || String(first.stdout)).slice(0, 1000)}` })
      else {
        const q = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
        const driverEnv: Record<string, string | undefined> = { ...noSessionEnv, CLEO_HOOK_PROVIDER: "kimi", OCGOAL_CONTINUATION_DRIVER: "orca" }
        const envPairs: Array<[string, string]> = [
          ["PATH", String(driverEnv.PATH ?? process.env.PATH ?? "")],
          ...(driverEnv.KIMI_CODE_HOME ? ([["KIMI_CODE_HOME", driverEnv.KIMI_CODE_HOME]] as Array<[string, string]>) : []),
          ...(driverEnv.CLEO_DIR ? ([["CLEO_DIR", driverEnv.CLEO_DIR]] as Array<[string, string]>) : []),
          ...(driverEnv.CLEO_HOME ? ([["CLEO_HOME", driverEnv.CLEO_HOME]] as Array<[string, string]>) : []),
          ["CLEO_ASK_ENFORCE", String(driverEnv.CLEO_ASK_ENFORCE ?? "off")],
          ["CLEO_HEAVY_COMMAND_HOOK", String(driverEnv.CLEO_HEAVY_COMMAND_HOOK ?? "off")],
          ["CLEO_HOOK_PROVIDER", "kimi"],
          ["OCGOAL_CONTINUATION_DRIVER", "orca"],
          ["GIT_AUTHOR_NAME", "prove-harness"],
          ["GIT_AUTHOR_EMAIL", "prove@example.invalid"],
          ["GIT_AUTHOR_DATE", PROOF_COMMIT_DATE],
          ["GIT_COMMITTER_NAME", "prove-harness"],
          ["GIT_COMMITTER_EMAIL", "prove@example.invalid"],
          ["GIT_COMMITTER_DATE", PROOF_COMMIT_DATE],
        ]
        const unset = "unset CLEO_SESSION_ID CLEO_AGENT_ID CLEO_AGENT_ROLE CLAUDE_CODE_SESSION_ID CLAUDE_SESSION_ID CODEX_THREAD_ID KIMI_CODE_SESSION_ID ANTIGRAVITY_CONVERSATION_ID;"
        // ORCA_TERMINAL_HANDLE is set by Orca for the terminal itself; never inherited or typed by the command.
        const command = `${unset} cd ${q(root)} && exec env ${envPairs.map(([k, v]) => `${k}=${q(v)}`).join(" ")} kimi --auto -S ${q(kimiSession)}`
        const created = runSync(orca, ["terminal", "create", "--worktree", process.env.OCGOAL_PROOF_ORCA_WORKTREE?.trim() || "current", "--title", `ocg-T401-kimi-${setup.draft.slug}`, "--command", command, "--keep-open", "--json"], root, cleanEnv(), undefined, 60000)
        let createdJson: any = null
        try { createdJson = parse(String(created.stdout ?? ""), "orca terminal create") } catch {}
        const terminal = createdJson?.result?.terminal?.handle as string | undefined
        if (created.status !== 0 || createdJson?.ok !== true || !terminal) {
          blockers.push({ stage: "start", code: "ORCA_TERMINAL_CREATE_FAILED", message: `orca terminal create failed (exit ${created.status}): ${(String(created.stderr) || String(created.stdout)).slice(0, 800)}` })
        } else {
          createdTerminal = terminal
          // Wait for the interactive Kimi TUI to reach its prompt before sending anything.
          const ready = runSync(orca, ["terminal", "wait", "--terminal", terminal, "--for", "tui-idle", "--timeout-ms", "120000", "--json"], root, cleanEnv(), undefined, 150000)
          await Bun.sleep(700)
          const startEnv = { ...setup.env, CLEO_HOOK_PROVIDER: "kimi", OCGOAL_CONTINUATION_DRIVER: "orca", ORCA_TERMINAL_HANDLE: terminal }
          const started = setup.cleo(["goal", "start", setup.draft.slug, "--session", kimiSession], startEnv)
          let startCode = "START_FAILED"
          let startMessage = String(started.stderr || started.stdout).trim()
          if (started.status !== 0) {
            try {
              const j = JSON.parse(String(started.stdout))
              startCode = j?.error?.code ?? startCode
              startMessage = j?.error?.message ?? startMessage
            } catch {}
            blockers.push({ stage: "start", code: startCode, message: startMessage.slice(0, 1200) })
          } else {
            resetObservations()
            const before = runSync(orca, ["terminal", "wait", "--terminal", terminal, "--for", "tui-idle", "--timeout-ms", "120000", "--json"], root, cleanEnv(), undefined, 150000)
            const sent = runSync(orca, ["terminal", "send", "--terminal", terminal, "--text", prompt, "--enter", "--wait-submit", "60", "--json"], root, cleanEnv(), undefined, 120000)
            let sendJson: any = null
            try { sendJson = parse(String(sent.stdout ?? ""), "orca terminal send") } catch {}
            const send = sendJson?.result?.send ?? null
            const sendOk = sent.status === 0 && sendJson?.ok === true && send?.accepted !== false
            // The driver reporter waits for tui-idle and types the turn-2 continuation; wait for the hosted verdict.
            const deadline = Date.now() + 600000
            let current = readRun(root, setup.draft.slug)
            while (Date.now() < deadline) {
              current = readRun(root, setup.draft.slug) ?? current
              if (current?.status === "complete" && current?.verdict?.passed === true) break
              const ev = readLedger(root, setup.draft.slug) as any[]
              const failedDrive = ev.some((e) => e?.type === "drive-result" && e?.ok === false) || ev.some((e) => ["drive-skipped", "drive-failed", "drive-refused", "driver-mismatch"].includes(String(e?.type)))
              if (failedDrive) {
                await Bun.sleep(1500)
                current = readRun(root, setup.draft.slug) ?? current
                if (current?.status !== "complete") break
              }
              await Bun.sleep(500)
            }
            state = current
            recordedHarness = state?.harness ?? null
            const readResult = runSync(orca, ["terminal", "read", "--terminal", terminal, "--json", "--limit", "400"], root, cleanEnv(), undefined, 30000)
            let terminalRead: any = null
            try { terminalRead = parse(String(readResult.stdout ?? ""), "orca terminal read")?.result?.terminal ?? null } catch {}
            const screenResult = runSync(orca, ["terminal", "read", "--terminal", terminal, "--screen", "--json"], root, cleanEnv(), undefined, 30000)
            let terminalScreen: any = null
            try { terminalScreen = parse(String(screenResult.stdout ?? ""), "orca terminal screen")?.result?.terminal ?? null } catch {}
            const tail = Array.isArray(terminalRead?.tail) ? terminalRead.tail.map(String) : []
            const screenTail = Array.isArray(terminalScreen?.tail) ? terminalScreen.tail.map(String) : []
            const savedScreenLines = screenTail.slice(-20)
            const observed = [...tail, ...screenTail].join("\n")
            const bracketed = /\[Pasted|Pasted text|pasted/i.test(observed)
            const events = readLedger(root, setup.draft.slug) as any[]
            const driveEvents = events.filter((e) => ["driving", "drive-result", "drive-skipped", "drive-failed", "drive-refused", "driver-mismatch"].includes(String(e?.type)))
            const waitStatus = (() => {
              try { return parse(String(ready.stdout ?? ""), "orca terminal wait")?.result?.wait?.status ?? null } catch { return null }
            })()
            // Exact turn-1→2 continuation the driver typed (the host wrote it to evidence/<runId>/drive-turn-1.json).
            const continuationText = (() => {
              try {
                const base = findGoalBase(root, setup.draft.slug)
                const file = base && state?.runId ? join(base, "evidence", String(state.runId), "drive-turn-1.json") : null
                if (!file || !existsSync(file)) return null
                const parsed = JSON.parse(readFileSync(file, "utf8"))
                return typeof parsed?.prompt === "string" ? parsed.prompt : null
              } catch {
                return null
              }
            })()
            harnessRun = {
              command: "kimi --auto -S <session> (interactive in a new Orca terminal; T401 continuation driver)",
              exitCode: sent.status,
              sessionID: kimiSession,
              terminal,
              delivery: {
                adapter: "orca",
                method: "orca terminal send --enter --wait-submit 60",
                // The proof harness typed this turn-1 task prompt through the same Orca terminal send path.
                textDelivered: prompt,
                // The T401 driver typed this exact continuation (turn 1 -> turn 2) through orca terminal send.
                driverContinuation: { turn: 1, textDelivered: continuationText },
                enter: true,
                accepted: send?.accepted ?? null,
                stages: send?.prompt?.stages ?? null,
                observation: send?.prompt?.observation ?? null,
                requestId: send?.prompt?.requestId ?? null,
                sawRawOrBracketed: bracketed ? "bracketed-pasted" : "raw-or-rendered",
                evidence: {
                  marker: bracketed ? "pasted-marker-present" : "no-pasted-marker",
                  tailLines: tail.slice(-40),
                  screenLines: savedScreenLines,
                  screenSha256: sha256(savedScreenLines.join("\n")),
                },
              },
              driver: driveEvents,
              terminalWait: {
                readyStatus: waitStatus,
                beforeSendStatus: (() => {
                  try { return parse(String(before.stdout ?? ""), "orca terminal wait")?.result?.wait?.status ?? null } catch { return null }
                })(),
              },
            }
            if (!sendOk) blockers.push({ stage: "run", code: "HARNESS_RUN_FAILED", message: `orca terminal send did not accept the turn-1 prompt (exit ${sent.status}): ${(String(sent.stderr) || String(sent.stdout)).slice(0, 800)}` })
          }
        }
      }
    } else if (name === "agy") {
      const first = runSync("agy", ["-p", "Reply with exactly OK and nothing else. Do not use tools.", "--output-format", "json", "--print-timeout", "120s"], root, noSessionEnv, undefined, 180000)
      let conversationId: string | undefined
      try {
        const j = JSON.parse(String(first.stdout || "").trim())
        if (j?.conversation_id) conversationId = j.conversation_id
      } catch {}
      if (!conversationId) blockers.push({ stage: "start", code: "AGY_NO_CONVERSATION", message: `agy did not report conversation_id: ${(String(first.stderr) || String(first.stdout)).slice(0, 1000)}` })
      else {
        const started = startGoal(conversationId)
        if (!started.ok) blockers.push({ stage: "start", code: started.code, message: started.message })
        else {
          resetObservations()
          const second = runSync("agy", ["-p", prompt, "--conversation", conversationId, "--output-format", "json", "--dangerously-skip-permissions", "--print-timeout", "240s"], root, noSessionEnv, undefined, 360000)
          let parsed: any = null
          try {
            parsed = JSON.parse(String(second.stdout || "").trim())
          } catch {}
          harnessRun = { command: "agy -p ... --conversation <id> --output-format json", exitCode: second.status, conversationID: conversationId, status: parsed?.status ?? null, response: parsed?.response ?? null }
          if (second.status !== 0 || parsed?.status === "ERROR") blockers.push({ stage: "run", code: "HARNESS_RUN_FAILED", message: `agy exited ${second.status}: ${(String(second.stderr) || String(second.stdout)).slice(0, 1000)}` })
          state = await waitForHook()
          recordedHarness = state?.harness ?? null
        }
      }
    }

    if (state) {
      const expected = name === "agy" ? "antigravity" : name
      if ((state.harness as any)?.name !== expected) {
        blockers.push({
          stage: "identity",
          code: "HARNESS_NOT_RECORDED",
          message: `goal recorded harness ${JSON.stringify(state.harness ?? null)}; expected ${expected}`,
        })
      }
      if (!goalCompleted(state)) {
        if (name === "kimi") {
          blockers.push({
            stage: "continuation",
            code: "CONTINUATION_DRIVER_INCOMPLETE",
            message: `Kimi's driven run did not complete (status ${state.status}; verdict ${JSON.stringify(state.verdict ?? null)}; drive events ${JSON.stringify((harnessRun as any)?.driver ?? [])}).`,
          })
        } else {
          blockers.push({ stage: "goal", code: "GOAL_NOT_COMPLETE", message: `goal ${setup.draft.slug} ended ${state.status}: ${JSON.stringify(state.verdict ?? state.reason ?? "").slice(0, 1000)}` })
        }
      }
      if (existsSync(join(root, "proof.txt"))) {
        proofText = readFileSync(join(root, "proof.txt"), "utf8")
        if (!proofText.includes("status: ok")) blockers.push({ stage: "run", code: "PROOF_MARKER_MISSING", message: "proof.txt does not contain status: ok" })
      } else blockers.push({ stage: "run", code: "PROOF_FILE_MISSING", message: "proof.txt was not created" })
      if (existsSync(join(root, "second.txt"))) {
        secondText = readFileSync(join(root, "second.txt"), "utf8")
        if (!secondText.includes("turn: 2")) blockers.push({ stage: "run", code: "SECOND_MARKER_MISSING", message: "second.txt does not contain turn: 2" })
      } else blockers.push({ stage: "run", code: "SECOND_FILE_MISSING", message: "second.txt was not created" })
    }
    const proof = finishProof(setup, state, harnessRun, blockers, recordedHarness, proofText, secondText, harnessVersion)
    return proof
  } finally {
    // Never leave the terminal this proof created running, even on a thrown error.
    if (createdTerminal) {
      try { runSync(orca, ["terminal", "close", "--terminal", createdTerminal, "--json"], root, cleanEnv(), undefined, 30000) } catch {}
    }
    if (keep) console.error(`prove-harness: kept ${scratchRoot}`)
    else {
      // The proof store was copied and hashed before this point; remove the scratch tree (including the Kimi credential symlinks).
      try {
        rmSync(scratchRoot, { recursive: true, force: true })
      } catch {}
    }
  }
}

const proof = harness === "opencode" ? await proveOpenCode() : await proveTick(harness)
const sanitizedProof = sanitizeValue(proof)
const leaks = privacyLeaks(JSON.stringify(sanitizedProof))
if (leaks.length) throw new Error(`prove-harness: proof JSON still leaks: ${leaks.join("; ")}`)
const body = JSON.stringify(sanitizedProof, null, 2) + "\n"
if (out) {
  const path = resolve(out)
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, body)
  console.error(`prove-harness: wrote ${path}`)
}
console.log(JSON.stringify({ ok: proof.ok, harness: proof.harness, slug: proof.slug, runId: proof.runId, task: proof.cleo.task, taskStatus: proof.cleo.taskStatus, verdict: proof.goal.verdict, recordedHarness: proof.recordedHarness, blockers: proof.blockers, store: proof.store?.dir ?? null, out: out ?? null }))
if (!proof.ok) process.exitCode = 1
