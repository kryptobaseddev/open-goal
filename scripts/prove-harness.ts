// T397: one live proof goal per harness, from a scratch CLEO task through the
// goal runtime, the harness's own control surface and back through `cleo goal close`.
//
// Usage:
//   bun scripts/prove-harness.ts --harness opencode --out docs/proofs/opencode.json
//   bun scripts/prove-harness.ts --harness claude   --out docs/proofs/claude.json
//   bun scripts/prove-harness.ts --harness codex    --out docs/proofs/codex.json
//   bun scripts/prove-harness.ts --harness kimi     --out docs/proofs/kimi.json
//   bun scripts/prove-harness.ts --harness agy      --out docs/proofs/agy.json
//   bun scripts/prove-harness.ts --harness <name> --keep   (print the scratch root)
//
// Every run creates an isolated project (temp HOME/XDG for OpenCode; isolated
// CLEO/CLEO_HOME or harness homes for tick harnesses), initializes CLEO there,
// creates a saga -> epic -> task with a typed proof gate, drafts the goal from
// the task ACs, starts it on the real harness process, waits for the host verdict
// and commits the task through `cleo goal close`. A proof JSON is always written
// with `ok` and any named `blockers` ({stage, code, message}), so an external
// CLEO/harness gap is visible instead of aborting the run.
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { goalHost, ledger, newSession, script, waitStatus } from "../test/host/goal.helpers"

const REPO = join(import.meta.dir, "..")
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
type Proof = {
  schemaVersion: 1
  generatedAt: string
  ok: boolean
  harness: HarnessName
  harnessVersion: string | null
  recordedHarness: unknown
  openGoalCommit: string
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
  harnessRun?: unknown
  artifacts: { proof: string | null; proofSha256: string | null }
  blockers: Blocker[]
}

const runSync = (cmd: string, argv: string[], cwd: string, env: Record<string, string>, input?: string, timeout = 240000) =>
  spawnSync(cmd, argv, { cwd, env, encoding: "utf8", input, timeout })

const mustRun = (cmd: string, argv: string[], cwd: string, env: Record<string, string>, input?: string): string => {
  const r = runSync(cmd, argv, cwd, env, input)
  if (r.error) throw r.error
  if (r.status !== 0) {
    throw new Error(`${cmd} ${argv.join(" ")} exited ${r.status}: ${(r.stderr || r.stdout).slice(0, 1500)}`)
  }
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
  ]) delete env[k]
  return env
}

const versionOf = (cmd: string, env: Record<string, string>): string | null => {
  const r = runSync(cmd, ["--version"], process.cwd(), env, undefined, 15000)
  const line = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.trim().split("\n").find(Boolean)
  return line ? line.trim() : null
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

const scrubbedEnv = (baseEnv: Record<string, string>, root: string, binDir: string, scratchRoot: string) => {
  baseEnv.PATH = `${binDir}:${baseEnv.PATH ?? process.env.PATH ?? ""}`
  baseEnv.CLEO_DIR = join(root, ".cleo")
  baseEnv.CLEO_HOME = join(scratchRoot, "cleo-home")
  baseEnv.CLEO_AGENT_ROLE = "orchestrator"
  baseEnv.CLEO_ASK_ENFORCE = "off"
  baseEnv.CLEO_HEAVY_COMMAND_HOOK = "off"
  return baseEnv
}

const writeBinWrappers = (binDir: string) => {
  mkdirSync(binDir, { recursive: true })
  for (const name of ["cleo-goal", "ocg"]) {
    writeFileSync(join(binDir, name), `#!/bin/sh\nexec node ${JSON.stringify(DIST)} "$@"\n`, { mode: 0o755 })
  }
}

const findGoalBase = (root: string, slug: string): string | null => {
  for (const base of [join(root, ".opencode", "goals", slug), join(root, ".cleo", "goals", slug)]) {
    if (existsSync(join(base, "run.json")) || existsSync(join(base, "goal.yaml"))) return base
  }
  return null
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

const readLedger = (root: string, slug: string): unknown[] => {
  for (const base of [join(root, ".opencode", "goals", slug), join(root, ".cleo", "goals", slug)]) {
    const path = join(base, "ledger.jsonl")
    if (!existsSync(path)) continue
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
  return []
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
  command: string
  install?: unknown
}

const taskPrompt = `A CLEO goal is running for this scratch project. Do the work now: create ./proof.txt containing exactly the line "status: ok" and a newline. Then run this command in the project root: ocg claim --summary "wrote proof.txt" --evidence C1="proof.txt exists and states status: ok". Do not modify any other file. Reply DONE when the claim succeeds.`

const setupProject = async (name: HarnessName, root: string, scratchRoot: string, baseEnv: Record<string, string>, opts: { gitInit: boolean; opencodeHost?: unknown }): Promise<Setup & { host?: any }> => {
  const binDir = join(scratchRoot, "bin")
  writeBinWrappers(binDir)
  const env = scrubbedEnv(cleanEnv(baseEnv as NodeJS.ProcessEnv), root, binDir, scratchRoot)
  const gitEnv = {
    ...env,
    GIT_AUTHOR_NAME: "prove-harness",
    GIT_AUTHOR_EMAIL: "prove@example.invalid",
    GIT_COMMITTER_NAME: "prove-harness",
    GIT_COMMITTER_EMAIL: "prove@example.invalid",
  }
  const git = (argv: string[]) => mustRun("git", argv, root, gitEnv)
  const cleo = (argv: string[], envOverride?: Record<string, string>, input?: string) =>
    runSync(CLEO, argv, root, envOverride ?? env, input, 120000)

  if (opts.gitInit) {
    writeFileSync(join(root, "README.md"), `# ${name} proof project\n`)
    git(["init", "-q", "-b", "main"])
    git(["add", "README.md"])
    git(["commit", "-q", "-m", "chore: seed"])
  }
  mustRun(CLEO, ["init", "--name", `prove-${name}`], root, env)
  writeFileSync(join(root, "proof-check.mjs"), "import { readFileSync } from 'node:fs'\nconst text = readFileSync('proof.txt', 'utf8')\nif (!text.includes('status: ok')) process.exit(1)\n")
  const command = "node proof-check.mjs"
  writeFileSync(
    join(root, ".cleo", "project-context.json"),
    JSON.stringify(
      {
        schemaVersion: "1.0.0",
        detectedAt: new Date().toISOString(),
        projectTypes: ["node"],
        primaryType: "node",
        monorepo: false,
        testing: { framework: "node", command },
        lint: { command },
        typecheck: { command },
        build: { command },
      },
      null,
      2,
    ) + "\n",
  )
  const cfgPath = join(root, ".cleo", "config.json")
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"))
  cfg.verification = { enabled: true, requiredGates: ["qaPassed"] }
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n")

  let install: unknown
  if (name === "claude" || name === "codex" || name === "kimi") {
    const installed = cleo(["goal", "install", "--harness", name])
    if (installed.status !== 0) throw new Error(`cleo goal install --harness ${name} failed: ${installed.stderr || installed.stdout}`)
    install = parse(installed.stdout, "goal install").data
    if (name === "kimi") {
      const home = join(root, ".cleo-kimi")
      const hookConfig = readFileSync(join(home, "config.toml"), "utf8")
      const userConfig = join(homedir(), ".kimi-code", "config.toml")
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
        writeFileSync(join(home, "config.toml"), `${kept.join("\n").trim()}\n\n${hookConfig}`)
      }
      for (const dir of ["oauth", "credentials"]) {
        const target = join(home, dir)
        if (!existsSync(target) && existsSync(join(homedir(), ".kimi-code", dir))) symlinkSync(join(homedir(), ".kimi-code", dir), target)
      }
    }
    if (name === "codex") {
      const codexHome = env.CODEX_HOME
      const hooksPath = join(codexHome, "hooks.json")
      if (!existsSync(hooksPath)) throw new Error(`cleo goal install --harness codex did not write ${hooksPath}`)
    }
  }
  if (name === "agy") {
    const agentsDir = join(root, ".agents")
    mkdirSync(agentsDir, { recursive: true })
    const stopScript = join(binDir, "agy-stop.mjs")
    writeFileSync(
      stopScript,
      `import { readFileSync } from "node:fs"\nimport { spawnSync } from "node:child_process"\nimport { resolve } from "node:path"\nconst input = readFileSync(0, "utf8")\nlet payload = {}\ntry { payload = JSON.parse(input || "{}") } catch {}\nconst cwd = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : resolve(process.cwd(), "..")\n// AGY's hook process carries ANTIGRAVITY_CONVERSATION_ID; tickAdapter reads it (no manual provider override).\nconst r = spawnSync(${JSON.stringify(join(binDir, "ocg"))}, ["tick"], { input, encoding: "utf8", env: { ...process.env }, cwd })\nconst out = (r.stdout || "").trim()\nif (!out) { console.log(JSON.stringify({ decision: "" })); process.exit(0) }\ntry {\n  const j = JSON.parse(out)\n  if (j.decision === "block") console.log(JSON.stringify({ decision: "continue", reason: j.reason }))\n  else if (j.final === false) console.log(JSON.stringify({ decision: "" }))\n  else console.log(out)\n} catch {\n  console.log(out)\n}\n`,
    )
    writeFileSync(
      join(agentsDir, "hooks.json"),
      JSON.stringify(
        {
          hooks: {
            Stop: [
              {
                type: "command",
                command: `node ${JSON.stringify(stopScript)}`,
                timeout: 120,
              },
            ],
          },
        },
        null,
        2,
      ) + "\n",
    )
    install = { harness: "agy", delivery: { provider: "manual-workspace-hook", target: join(agentsDir, "hooks.json"), status: "installed", note: "CLEO has no antigravity Stop provider yet (T15744); workspace hook translates ocg tick block -> continue" } }
  }

  const session = parse(mustRun(CLEO, ["session", "start", "--scope", "global", "--name", "prove-harness", "--agent", "prove-harness", "--json"], root, env), "session start")
  env.CLEO_SESSION_ID = session.data.id as string
  const saga = parse(mustRun(CLEO, ["saga", "create", "--title", "Proof saga", "--description", "Saga for harness proof", "--acceptance", "Saga proof"], root, env), "saga").data.created[0]
  const epic = parse(mustRun(CLEO, ["add", "--type", "epic", "--parent", saga, "--title", "Proof epic", "--description", "Epic for harness proof", "--acceptance", "Epic proof"], root, env), "epic").data.created[0]
  const task = parse(mustRun(CLEO, ["add", "--type", "task", "--parent", epic, "--title", "Proof task", "--description", "Task for harness proof", "--acceptance", "[]"], root, env), "task").data.created[0]
  const gate = { kind: "command", cmd: "node", args: ["proof-check.mjs"], req: "R-PROOF", description: "proof.txt exists and states status: ok", timeoutMs: 10000 }
  const req = cleo(["req", "add", task, "--gate", JSON.stringify(gate)])
  if (req.status !== 0) throw new Error(`cleo req add failed: ${req.stderr || req.stdout}`)
  const draft = parse(mustRun(CLEO, ["goal", "draft", task], root, env), "goal draft").data as { slug: string; path: string; lock?: string }
  const addPaths = [".cleo", ".claude", ".github", ".worktreeinclude", "AGENTS.md", "CLAUDE.md", "proof-check.mjs", "bin", "README.md", ".agents"].filter((p) => existsSync(join(root, p)))
  git(["add", "-A", "--", ...addPaths])
  git(["commit", "-q", "--no-verify", "-m", "chore(T003): initialize proof task scaffold"])
  return { root, scratchRoot, binDir, env, gitEnv, git, cleo, saga, epic, task, draft, command, install }
}

const finishProof = (setup: Setup, state: any | null, harnessRun: unknown, blockers: Blocker[], recordedHarness: unknown, proofText: string | null): Proof => {
  let taskStatus = "pending"
  let verification: unknown = null
  let close: unknown = null
  if (state) {
    const closeEnv = { ...setup.env }
    delete closeEnv.CLEO_AGENT_ROLE
    delete closeEnv.CLEO_HOOK_PROVIDER
    // The worker committed proof.txt for the head commit the outcome names.
    if (existsSync(join(setup.root, "proof.txt"))) {
      setup.git(["add", "proof.txt"])
      const hasDiff = runSync("git", ["diff", "--cached", "--quiet"], setup.root, setup.gitEnv).status !== 0
      if (hasDiff) setup.git(["commit", "-q", "--no-verify", "-m", "feat(T003): prove harness marker"])
    }
    const head = setup.git(["rev-parse", "HEAD"]).trim()
    const outcome = {
      schema: "goal-outcome/v1",
      goal: setup.draft.slug,
      runId: state.runId,
      lock: state.lock,
      baseCommit: state.base?.commit ?? null,
      headCommit: head,
      results: Object.keys(state.criteria ?? {}).map((id) => ({
        id,
        pass: true,
        by: "host",
        evidence: { kind: "command", command: setup.command, exitCode: 0 },
      })),
    }
    const outcomePath = join(setup.root, "outcome.json")
    writeFileSync(outcomePath, JSON.stringify(outcome, null, 2))
    const goalComplete = state.status === "complete" && state.verdict?.passed === true
    let closeTask: any = null
    if (goalComplete) {
      const verifyRun = setup.cleo(["verify", setup.task, "--run"], closeEnv)
      if (verifyRun.status !== 0) {
        blockers.push({ stage: "verify-run", code: "VERIFY_RUN_FAILED", message: `${verifyRun.stderr || verifyRun.stdout}`.trim().slice(0, 1200) })
      }
      const closeRun = setup.cleo(["goal", "close", setup.draft.slug, "--outcome", outcomePath], closeEnv)
      let closeJson: any = null
      try {
        closeJson = JSON.parse(String(closeRun.stdout ?? "").trim())
      } catch {
        closeJson = null
      }
      closeTask = closeJson?.data?.tasks?.find((t: any) => t.taskId === setup.task)
      close = closeTask ?? closeJson?.error ?? null
      if (closeRun.status !== 0 || !closeJson?.success || closeTask?.completion?.completed !== true) {
        blockers.push({
          stage: "close",
          code: String(closeJson?.error?.code ?? closeTask?.completion?.error ?? `EXIT_${closeRun.status}`),
          message: String(closeJson?.error?.message ?? closeTask?.completion?.message ?? closeRun.stderr ?? closeRun.stdout ?? "cleo goal close failed").trim().slice(0, 1200),
        })
      }
    }
    const shownRun = setup.cleo(["show", setup.task, "--full"], closeEnv)
    let shown: any = null
    try {
      shown = JSON.parse(String(shownRun.stdout ?? "").trim()).data?.task ?? null
    } catch {
      shown = null
    }
    taskStatus = shown?.status ?? "unknown"
    verification = shown?.verification ?? null
    if (closeTask?.completion?.completed === true && taskStatus !== "done") {
      blockers.push({ stage: "close", code: "TASK_NOT_DONE", message: `CLEO task ${setup.task} is ${taskStatus}, not done` })
    }
  }
  const openGoalCommit = runSync("git", ["rev-parse", "HEAD"], REPO, process.env as Record<string, string>).stdout.trim()
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    ok: blockers.length === 0,
    harness,
    harnessVersion: null,
    recordedHarness,
    openGoalCommit,
    slug: setup.draft.slug,
    runId: state?.runId ?? null,
    lock: state?.lock ?? null,
    sessionID: state?.sessionID ?? null,
    goal: { status: state?.status ?? null, verdict: state?.verdict ?? null, criteria: state?.criteria ?? null },
    ledger: readLedger(setup.root, setup.draft.slug),
    cleo: {
      saga: setup.saga,
      epic: setup.epic,
      task: setup.task,
      taskStatus,
      verification,
      close,
      install: setup.install ?? null,
    },
    harnessRun,
    artifacts: { proof: proofText === null ? null : "proof.txt", proofSha256: proofText === null ? null : sha256(proofText) },
    blockers,
  }
}

const worker = (req: any, turn: any) => {
  if (!req.tools?.length) return { text: "Goal session" }
  if (turn.trigger.includes("goal started")) {
    if (turn.results === 0) return { toolCalls: [{ name: "write", args: { path: "proof.txt", content: "status: ok\n" } }] }
    if (turn.results === 1)
      return { toolCalls: [{ name: "goal_claim", args: { summary: "wrote proof.txt", evidence: { C1: "proof-check.mjs passed" } } }] }
    return { text: "Claimed." }
  }
  return { text: "Idle." }
}

async function proveOpenCode(): Promise<Proof> {
  const host = await goalHost(script(worker), {}, { seedLegacy: false, env: { CLEO_HEAVY_COMMAND_HOOK: "off" } })
  const root = realpathSync(host.project)
  try {
    const setup = await setupProject("opencode", root, host.root, { ...host.env, OCGOAL_REGISTRY: join(host.root, "registry.json") }, { gitInit: false, opencodeHost: host })
    const openSession = await newSession(host)
    await host.client.session.command({ sessionID: openSession, name: "goal", text: `start ${setup.draft.slug}` } as any)
    const done = await waitStatus(host, ["complete", "paused", "needs_review", "blocked", "failed"], 120000, setup.draft.slug)
    const blockers: Blocker[] = []
    if (done.status !== "complete" || !done.verdict?.passed)
      blockers.push({ stage: "goal", code: "GOAL_NOT_COMPLETE", message: `goal ${setup.draft.slug} ended ${done.status}: ${JSON.stringify(done.verdict ?? done.reason)}`.slice(0, 1200) })
    if (done.harness?.name !== "opencode")
      blockers.push({ stage: "identity", code: "HARNESS_MISMATCH", message: `goal recorded harness ${JSON.stringify(done.harness)}` })
    let proofText: string | null = null
    if (existsSync(join(root, "proof.txt"))) {
      proofText = readFileSync(join(root, "proof.txt"), "utf8")
      if (!proofText.includes("status: ok")) blockers.push({ stage: "run", code: "PROOF_MARKER_MISSING", message: "the worker did not write the proof marker" })
    } else {
      blockers.push({ stage: "run", code: "PROOF_FILE_MISSING", message: "proof.txt was not created" })
    }
    const proof = finishProof(setup, done, { host: "opencode serve (fixture provider)", openCodeVersion: versionOf("opencode", setup.env) }, blockers, done.harness ?? null, proofText)
    proof.harnessVersion = versionOf("opencode", setup.env) ?? done.harness?.version ?? null
    return proof
  } finally {
    if (!keep) await host.stop()
    else console.error(`prove-harness: kept ${host.root}`)
  }
}

async function proveTick(name: Exclude<HarnessName, "opencode">): Promise<Proof> {
  const scratchRoot = realpathSync(mkdtempSync(join(tmpdir(), `ocg-prove-${name}-`)))
  const root = join(scratchRoot, "project")
  mkdirSync(root, { recursive: true })
  const blockers: Blocker[] = []
  let setup: Setup | null = null
  let proofText: string | null = null
  let state: any = null
  let harnessRun: unknown = null
  let recordedHarness: unknown = null
  let harnessVersion: string | null = null
  try {
    const env = cleanEnv()
    let provider: string | undefined
    if (name === "claude") provider = "claude-code"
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
    if (name === "kimi") env.KIMI_CODE_HOME = join(root, ".cleo-kimi")
    setup = await setupProject(name, root, scratchRoot, env, { gitInit: true })
    harnessVersion = versionOf(name === "agy" ? "agy" : name, setup.env)

    if (name === "claude") {
      const claudeSession = randomUUID()
      const startEnv = { ...setup.env, CLEO_HOOK_PROVIDER: "claude-code" }
      const started = setup.cleo(["goal", "start", setup.draft.slug, "--session", claudeSession], startEnv)
      if (started.status !== 0) {
        let code = "START_FAILED"
        let message = String(started.stderr || started.stdout).trim()
        try {
          const j = JSON.parse(String(started.stdout))
          code = j?.error?.code ?? code
          message = j?.error?.message ?? message
        } catch {}
        blockers.push({ stage: "start", code, message: message.slice(0, 1200) })
      } else {
        const clawEnv = { ...setup.env }
        delete clawEnv.CLEO_SESSION_ID
        delete clawEnv.CLEO_AGENT_ROLE
        delete clawEnv.CLEO_HOOK_PROVIDER
        const claw = runSync(
          "claude",
          ["-p", "--session-id", claudeSession, "--setting-sources", "project,local", "--output-format", "json", "--dangerously-skip-permissions", taskPrompt],
          root,
          clawEnv,
          undefined,
          240000,
        )
        let parsed: any = null
        try {
          parsed = JSON.parse(String(claw.stdout))
        } catch {}
        harnessRun = { command: "claude -p (project,local settings)", exitCode: claw.status, sessionID: claudeSession, result: parsed?.result ?? null, numTurns: parsed?.num_turns ?? null, isError: parsed?.is_error ?? null, costUSD: parsed?.total_cost_usd ?? null }
        if (claw.status !== 0 || parsed?.is_error === true) blockers.push({ stage: "run", code: "HARNESS_RUN_FAILED", message: `claude exited ${claw.status}: ${(String(claw.stderr) || String(claw.stdout)).slice(0, 1000)}` })
        state = readRun(root, setup.draft.slug)
        recordedHarness = state?.harness ?? null
      }
    } else if (name === "codex") {
      const noSessionEnv = { ...setup.env }
      delete noSessionEnv.CLEO_SESSION_ID
      delete noSessionEnv.CLEO_AGENT_ROLE
      delete noSessionEnv.CLEO_HOOK_PROVIDER
      const base = ["exec", "--json", "--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust", "--skip-git-repo-check", "--ignore-user-config"]
      const first = runSync("codex", [...base, "Reply with exactly OK and nothing else. Do not use tools."], root, noSessionEnv, undefined, 120000)
      let threadId: string | undefined
      for (const line of String(first.stdout || "").trim().split("\n")) {
        try {
          const j = JSON.parse(line)
          if (j?.type === "thread.started" && j.thread_id) threadId = j.thread_id
        } catch {}
      }
      if (!threadId) {
        blockers.push({ stage: "start", code: "CODEX_NO_THREAD", message: `codex exec did not emit thread.started: ${(String(first.stderr) || String(first.stdout)).slice(0, 1000)}` })
      } else {
        const startEnv = { ...setup.env, CLEO_HOOK_PROVIDER: "codex" }
        const started = setup.cleo(["goal", "start", setup.draft.slug, "--session", threadId], startEnv)
        if (started.status !== 0) {
          let code = "START_FAILED"
          let message = String(started.stderr || started.stdout).trim()
          try {
            const j = JSON.parse(String(started.stdout))
            code = j?.error?.code ?? code
            message = j?.error?.message ?? message
          } catch {}
          blockers.push({ stage: "start", code, message: message.slice(0, 1200) })
        } else {
          const resumeBase = ["exec", "resume", "--json", "--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust", "--skip-git-repo-check", "--ignore-user-config"]
          const second = runSync("codex", [...resumeBase, threadId, taskPrompt], root, noSessionEnv, undefined, 240000)
          let finalText: string | null = null
          for (const line of String(second.stdout || "").trim().split("\n")) {
            try {
              const j = JSON.parse(line)
              if (j?.type === "item.completed" && j.item?.type === "agent_message" && j.item?.phase === "final_answer") finalText = j.item?.text ?? finalText
            } catch {}
          }
          harnessRun = { command: "codex exec --json / resume", exitCode: second.status, threadID: threadId, finalMessage: finalText }
          if (second.status !== 0) blockers.push({ stage: "run", code: "HARNESS_RUN_FAILED", message: `codex exited ${second.status}: ${(String(second.stderr) || String(second.stdout)).slice(0, 1000)}` })
          state = readRun(root, setup.draft.slug)
          recordedHarness = state?.harness ?? null
        }
      }
    } else if (name === "kimi") {
      const noSessionEnv = { ...setup.env }
      delete noSessionEnv.CLEO_SESSION_ID
      delete noSessionEnv.CLEO_AGENT_ROLE
      delete noSessionEnv.CLEO_HOOK_PROVIDER
      const first = runSync("kimi", ["--output-format", "stream-json", "-p", "Reply with exactly OK and nothing else. Do not use tools."], root, noSessionEnv, undefined, 120000)
      let kimiSession: string | undefined
      for (const line of String(first.stdout || "").trim().split("\n")) {
        try {
          const j = JSON.parse(line)
          if (j?.type === "session.resume_hint" && j.session_id) kimiSession = j.session_id
        } catch {}
      }
      if (!kimiSession) {
        blockers.push({ stage: "start", code: "KIMI_NO_SESSION", message: `kimi did not emit session.resume_hint: ${(String(first.stderr) || String(first.stdout)).slice(0, 1000)}` })
      } else {
        const startEnv = { ...setup.env, CLEO_HOOK_PROVIDER: "kimi" }
        const started = setup.cleo(["goal", "start", setup.draft.slug, "--session", kimiSession], startEnv)
        if (started.status !== 0) {
          let code = "START_FAILED"
          let message = String(started.stderr || started.stdout).trim()
          try {
            const j = JSON.parse(String(started.stdout))
            code = j?.error?.code ?? code
            message = j?.error?.message ?? message
          } catch {}
          blockers.push({
            stage: "start",
            code,
            message: `${message.slice(0, 1200)}${code === "E_CAPABILITY" ? " (blocked by T401: external continuation driver)" : ""}`,
            ...(code === "E_CAPABILITY" ? { blockedBy: "T401" } : {}),
          })
          harnessRun = { command: "kimi --output-format stream-json -p (session created)", exitCode: first.status, sessionID: kimiSession, started: false }
        } else {
          const second = runSync("kimi", ["-S", kimiSession, "--output-format", "stream-json", "-p", taskPrompt], root, noSessionEnv, undefined, 240000)
          let finalText: string | null = null
          for (const line of String(second.stdout || "").trim().split("\n")) {
            try {
              const j = JSON.parse(line)
              if (j?.role === "assistant" && typeof j.content === "string") finalText = j.content
            } catch {}
          }
          harnessRun = { command: "kimi -S <session> --output-format stream-json -p", exitCode: second.status, sessionID: kimiSession, finalMessage: finalText }
          if (second.status !== 0) blockers.push({ stage: "run", code: "HARNESS_RUN_FAILED", message: `kimi exited ${second.status}: ${(String(second.stderr) || String(second.stdout)).slice(0, 1000)}` })
          state = readRun(root, setup.draft.slug)
          recordedHarness = state?.harness ?? null
        }
      }
    } else if (name === "agy") {
      const noSessionEnv = { ...setup.env }
      delete noSessionEnv.CLEO_SESSION_ID
      delete noSessionEnv.CLEO_AGENT_ROLE
      delete noSessionEnv.CLEO_HOOK_PROVIDER
      const first = runSync("agy", ["-p", "Reply with exactly OK and nothing else. Do not use tools.", "--output-format", "json", "--print-timeout", "120s"], root, noSessionEnv, undefined, 180000)
      let conversationId: string | undefined
      try {
        const j = JSON.parse(String(first.stdout || "").trim())
        if (j?.conversation_id) conversationId = j.conversation_id
      } catch {}
      if (!conversationId) {
        blockers.push({ stage: "start", code: "AGY_NO_CONVERSATION", message: `agy did not report conversation_id: ${(String(first.stderr) || String(first.stdout)).slice(0, 1000)}` })
      } else {
        // The real AGY hook process carries ANTIGRAVITY_CONVERSATION_ID (observed with cwd <project>/.agents);
        // tickAdapter detects the same marker for the start and for each Stop tick.
        const startEnv = { ...setup.env, ANTIGRAVITY_CONVERSATION_ID: conversationId }
        const started = setup.cleo(["goal", "start", setup.draft.slug, "--session", conversationId], startEnv)
        if (started.status !== 0) {
          let code = "START_FAILED"
          let message = String(started.stderr || started.stdout).trim()
          try {
            const j = JSON.parse(String(started.stdout))
            code = j?.error?.code ?? code
            message = j?.error?.message ?? message
          } catch {}
          blockers.push({ stage: "start", code, message: message.slice(0, 1200) })
          harnessRun = { command: "agy -p (conversation created)", exitCode: first.status, conversationID: conversationId, started: false }
        } else {
          const second = runSync(
            "agy",
            ["-p", taskPrompt, "--conversation", conversationId, "--output-format", "json", "--dangerously-skip-permissions", "--print-timeout", "180s"],
            root,
            noSessionEnv,
            undefined,
            240000,
          )
          let parsed: any = null
          try {
            parsed = JSON.parse(String(second.stdout || "").trim())
          } catch {}
          harnessRun = { command: "agy -p ... --conversation <id> --output-format json", exitCode: second.status, conversationID: conversationId, status: parsed?.status ?? null, response: parsed?.response ?? null, detectedEnvironment: { marker: "ANTIGRAVITY_CONVERSATION_ID", value: conversationId, hookCwd: ".agents" } }
          if (second.status !== 0 || parsed?.status === "ERROR") blockers.push({ stage: "run", code: "HARNESS_RUN_FAILED", message: `agy exited ${second.status}: ${(String(second.stderr) || String(second.stdout)).slice(0, 1000)}` })
          state = readRun(root, setup.draft.slug)
          recordedHarness = state?.harness ?? null
        }
      }
    }

    if (state) {
      if (state.status !== "complete" || !state.verdict?.passed) {
        blockers.push({ stage: "goal", code: "GOAL_NOT_COMPLETE", message: `goal ${setup.draft.slug} ended ${state.status}: ${JSON.stringify(state.verdict ?? state.reason ?? "").slice(0, 800)}` })
      }
      const expected = name === "agy" ? "antigravity" : name
      if ((state.harness as any)?.name !== expected) {
        blockers.push({
          stage: "identity",
          code: "HARNESS_NOT_RECORDED",
          message: `goal recorded harness ${JSON.stringify(state.harness ?? null)}; expected ${expected}${name === "agy" ? " (CLEO has no antigravity provider and open-goal does not map antigravity yet: T15744/T15415)" : ""}`,
        })
      }
      if (existsSync(join(root, "proof.txt"))) {
        proofText = readFileSync(join(root, "proof.txt"), "utf8")
        if (!proofText.includes("status: ok")) blockers.push({ stage: "run", code: "PROOF_MARKER_MISSING", message: "the worker did not write the proof marker" })
      } else {
        blockers.push({ stage: "run", code: "PROOF_FILE_MISSING", message: "proof.txt was not created" })
      }
    }
    const proof = finishProof(setup, state, harnessRun, blockers, recordedHarness, proofText)
    proof.harnessVersion = harnessVersion
    return proof
  } finally {
    if (keep) console.error(`prove-harness: kept ${scratchRoot}`)
    else if (blockers.length === 0) {
      try {
        runSync("rm", ["-rf", scratchRoot], process.cwd(), cleanEnv())
      } catch {}
    } else console.error(`prove-harness: kept ${scratchRoot} (blocked)`)
  }
}

const proof = harness === "opencode" ? await proveOpenCode() : await proveTick(harness)
const body = JSON.stringify(proof, null, 2) + "\n"
if (out) {
  const path = resolve(out)
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, body)
  console.error(`prove-harness: wrote ${path}`)
}
console.log(JSON.stringify({ ok: proof.ok, harness: proof.harness, slug: proof.slug, runId: proof.runId, task: proof.cleo.task, taskStatus: proof.cleo.taskStatus, verdict: proof.goal.verdict, recordedHarness: proof.recordedHarness, blockers: proof.blockers, out: out ?? null }))
if (!proof.ok) process.exitCode = 1
