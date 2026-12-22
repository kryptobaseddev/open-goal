#!/usr/bin/env node
// The `cleo-goal` bin (alias `ocg`, "open cleo goal"). Published as
// dist/cli.js (built by scripts/build-cli.mjs) so it runs on plain Node.
//
//   cleo-goal --version             the package version
//   cleo-goal status --json         the live goal, schemaVersion 1 (CLEO's read contract)
//   cleo-goal status --json <slug>  one goal, live, finished or missing (open-goal.status/v1, read-only)
//   cleo-goal start <slug> --session <id> [--json]
//                                   start a validated goal; --json prints one object, {ok, code, reason} on refusal
//   cleo-goal install --project [--spec <npm-or-git spec>] [--json] [--dry-run]
//                                   register the plugin in .opencode/opencode.json
//   cleo-goal export --json [--slug <slug>] [--out <file>]
//                                   a deterministic, read-only bundle of every goal
//                                   folder (live and archived, .cleo and .opencode)
//   cleo-goal export --verify <bundle>
//                                   exit 1 unless the bundle still matches the disk
//   ocg tick    CLEO's Stop dispatcher spawns this with the harness Stop JSON on
//               stdin. JSON ONLY on stdout, logs on stderr, nothing when no goal
//               is live. It records the turn, decides, and runs the verification
//               of a claim.
//   ocg claim   The agent-side claim surface for a harness that has no OCG tools:
//               it records a claim on the live run through OCG's own store, so the
//               next tick can verify it. (OpenCode agents use the goal_claim tool.)
//
// We deliberately do NOT install our own Stop hook in any harness: CLEO's
// dispatcher owns Stop, and a second entry would tick twice.
import { readFileSync, writeFileSync } from "node:fs"
import pkg from "../package.json"
import { InstallError, installProject, PACKAGE_NAME } from "../src/cli/install"
import { cleoRunner } from "../src/cli/cleo-runner"
import { assertOutsideStores, canonicalJson, exportGoals, verifyBundle } from "../src/cli/export"
import { goalStatus, statusRollupInput } from "../src/cli/status"
import { cleoRollupReport, readRollup } from "../src/engine/cleo-rollup"
import { fingerprint } from "../src/util/git"
import { Store } from "../src/engine/store"
import { tick, tickDeadlineAt } from "../src/engine/tick"
import { readTranscriptFrom } from "../src/engine/tick-record"
import { verifyClaim } from "../src/verify/pipeline"
import { boundedShell, runShell } from "../src/util/shell"
import { executeStoreMigration, planStoreMigration } from "../src/engine/store-migration"
import { LEGACY_GOALS_REL, resolveStoreRoots } from "../src/engine/store-root"
import { loadContractProvider } from "../src/contract/provider"
import { tickAdapter } from "../src/engine/harness"
import { admitStart, commitStart, type StartPorts } from "../src/engine/start"
import { startRefusal, startSuccess, type StartJsonCode } from "../src/cli/start-json"
import { goalState } from "../src/cli/goal-state"

const argv = process.argv.slice(2)
const sub = argv[0]
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name)
  return i === -1 ? undefined : argv[i + 1]
}
const root = process.cwd()
const store = new Store(root)
const USAGE = [
  "usage: cleo-goal --version",
  "       cleo-goal status --json [<slug>]   (with a slug: that goal's open-goal.status/v1 state, read-only)",
  "       cleo-goal rollup [--json]",
  "       cleo-goal install --project [--spec <npm-or-git spec>] [--json] [--dry-run]",
  "       cleo-goal export --json [--slug <slug>] [--out <file>]   (read-only bundle of every goal folder)",
  "       cleo-goal export --verify <bundle>   (exit 1 on any mismatch with the disk)",
  "       cleo-goal migrate [--confirm]   (dry run by default; copies legacy goals into the active store)",
  "       cleo-goal tick   (reads the harness Stop JSON on stdin; writes JSON on stdout)",
  "usage: ocg tick   (alias; same contract)",
  "       cleo-goal claim --summary <text> [--evidence C1=<note> ...]",
  "       cleo-goal start <slug> --session <harness session id> [--actor <cleo session id>] [--agent <name>] [--json]   (start a validated goal on this harness)",
]
const usage = (): never => {
  for (const line of USAGE) console.error(line)
  process.exit(2)
}

if (sub === "--version" || sub === "-v" || sub === "version") {
  process.stdout.write(`cleo-goal ${pkg.version}\n`)
  process.exit(0)
}

// T239: the goal/v1 contract runtime is @cleocode/core/goal when installed, else bundled.
await loadContractProvider()

if (sub === "status") {
  if (!argv.includes("--json")) usage()
  // T266: with a slug, that one goal in the stable open-goal.status/v1 schema, read-only.
  const target = argv.slice(1).find((a) => !a.startsWith("-"))
  if (target !== undefined) {
    try {
      process.stdout.write(`${JSON.stringify(goalState(store, target))}\n`)
      process.exit(0)
    } catch (error) {
      process.stdout.write(`${JSON.stringify({ ok: false, code: "E_STATUS", reason: error instanceof Error ? error.message : String(error) })}\n`)
      process.exit(1)
    }
  }
  try {
    // T171 — when the contract names a CLEO saga/epics/tasks, append the
    // read-only evidence rollup. No cleo block ⇒ no CLI spawn and the exact
    // shape callers already rely on.
    const input = statusRollupInput(store)
    const cleo = input ? await readRollup(input.targets, cleoRunner(), input.goal) : undefined
    process.stdout.write(`${JSON.stringify(goalStatus(store, Date.now(), cleo ? { cleo } : {}))}\n`)
    process.exit(0)
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ schemaVersion: 1, error: error instanceof Error ? error.message : String(error) })}\n`)
    process.exit(1)
  }
}

if (sub === "rollup") {
  // A human-readable form of the same read-only view status --json carries.
  const input = statusRollupInput(store)
  if (!input) {
    process.stdout.write("No CLEO rollup: the live goal's contract has no cleo saga/epics/tasks.\n")
    process.exit(0)
  }
  const rollup = await readRollup(input.targets, cleoRunner(), input.goal)
  process.stdout.write(argv.includes("--json") ? `${JSON.stringify(rollup)}\n` : `${cleoRollupReport(rollup)}\n`)
  process.exit(0)
}

if (sub === "export") {
  // Read-only on every goal store. JSON only on stdout; errors on stderr.
  const verify = flag("--verify")
  const slug = flag("--slug")
  const out = flag("--out")
  if (verify !== undefined) {
    if (!verify || verify.startsWith("--")) usage()
    let text: string
    try {
      text = readFileSync(verify, "utf8")
    } catch (error) {
      console.error(`ocg export --verify: cannot read ${verify}: ${error instanceof Error ? error.message : String(error)}`)
      process.exit(1)
    }
    const result = verifyBundle(root, text)
    process.stdout.write(`${JSON.stringify(result)}\n`)
    process.exit(result.ok ? 0 : 1)
  }
  if (!argv.includes("--json") || (argv.includes("--slug") && (!slug || slug.startsWith("--"))) || (argv.includes("--out") && (!out || out.startsWith("--")))) usage()
  try {
    const text = canonicalJson(exportGoals(root, slug === undefined ? {} : { slug }))
    if (out === undefined) process.stdout.write(text)
    else {
      const target = assertOutsideStores(root, out)
      writeFileSync(target, text)
      const bundle = JSON.parse(text)
      process.stdout.write(`${JSON.stringify({ ok: true, out: target, goals: bundle.goals.length, bytes: Buffer.byteLength(text) })}\n`)
    }
    process.exit(0)
  } catch (error) {
    console.error(`ocg export: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}

if (sub === "migrate") {
  // The dry run prints the plan and writes nothing; --confirm copies every
  // migratable legacy goal into the active store and keeps the legacy copy.
  try {
    const source = new Store(root, resolveStoreRoots(root, { goalsDir: LEGACY_GOALS_REL }))
    const target = resolveStoreRoots(root)
    const result = argv.includes("--confirm")
      ? executeStoreMigration(source, target, { confirm: true })
      : planStoreMigration(source, target)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    process.exit(0)
  } catch (error) {
    console.error(`ocg migrate: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}

if (sub === "install") {
  const spec = flag("--spec") ?? `${PACKAGE_NAME}@${pkg.version}`
  if (!argv.includes("--project") || spec.startsWith("--")) usage()
  const json = argv.includes("--json")
  try {
    const result = installProject(root, spec, { dryRun: argv.includes("--dry-run") })
    process.stdout.write(json ? `${JSON.stringify(result)}\n` : `${result.action}: ${result.spec} in ${result.file}\n`)
    process.exit(0)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (!(error instanceof InstallError)) console.error(`cleo-goal install: ${message}`)
    process.stdout.write(json ? `${JSON.stringify({ schemaVersion: 1, error: message })}\n` : `error: ${message}\n`)
    process.exit(1)
  }
}

// T213: start a validated goal through the runtime, on any harness that can run
// it, never by hand-writing run.json. This is the same admission the in-process
// engine uses (src/engine/start.ts): the contract, one live goal per session
// and per goal on disk and in memory, supersession, what the harness can
// provide, the workspace and the rehearsal, and then a row written before
// anything announces it. The owner surface is `cleo goal start` (cleocode),
// which is where the acting session's standing is known and a worker is
// refused; this bin records who asked and through which surface, and enforces
// nothing about it (design note O1: audited, not enforced).
if (sub === "start") {
  const slug = argv[1]
  const sessionID = flag("--session")
  // T266: --json is the machine surface `cleo goal start` reads: exactly one
  // object on stdout, a stable code on refusal, and every warning on stderr.
  const json = argv.includes("--json")
  if (!slug || slug.startsWith("-") || !sessionID || sessionID.startsWith("--")) {
    const line = "usage: cleo-goal start <slug> --session <the harness session id that will do the work> [--actor <cleo session id>] [--agent <name>] [--json]"
    console.error(line)
    if (json) process.stdout.write(`${JSON.stringify(startRefusal("E_USAGE", line).body)}\n`)
    process.exit(2)
  }
  // A refusal here is never journaled as a start: admission has journaled what
  // it refused by name, and a refused write has written nothing.
  function refuse(code: StartJsonCode, reason: string): never {
    console.error(`ocg start: ${reason}`)
    const refusal = startRefusal(code, reason)
    process.stdout.write(`${JSON.stringify(json ? refusal.body : { ok: false, slug, reason })}\n`)
    process.exit(json ? refusal.exit : 1)
  }
  const adapter = tickAdapter(process.env)
  // T213: say so when the harness is not known. The run records its harness
  // as "unknown", and nothing later could tell who made it.
  if (adapter.identity().name === "unknown")
    console.error('ocg start: warning: CLEO_HOOK_PROVIDER is not set or is not recognised, so the run will record its harness as "unknown". Set it to claude-code or codex, as `cleo goal install` does.')
  const actor = { sessionID: flag("--actor") ?? process.env.CLEO_SESSION_ID, agent: flag("--agent") ?? process.env.CLEO_AGENT_ID }
  const ports: StartPorts = { root, runs: new Map(), store, cache: new Map() }
  const started = await (async () => {
    const admitted = await admitStart(ports, { slug, sessionID, source: "command", adapter, actor })
    if (!admitted.ok) return admitted
    const committed = commitStart(ports, admitted, { sessionID, source: "command", actor })
    return committed.ok ? admitted : committed
  })().catch((error: unknown) => ({ ok: false as const, code: "E_INTERNAL" as const, reason: error instanceof Error ? error.message : String(error) }))
  if (!started.ok) refuse(started.code, started.reason)
  const harness = adapter.identity().name
  console.error(`ocg start: started ${slug} (run ${started.state.runId}) for session ${sessionID} on ${harness}`)
  process.stdout.write(`${JSON.stringify(json ? startSuccess(slug, started.state.runId, harness, started.lock) : { ok: true, slug, runId: started.state.runId, sessionID, harness, lock: started.lock })}\n`)
  process.exit(0)
}

if (sub === "claim") {
  const summary = flag("--summary") ?? ""
  if (!summary) {
    console.error("usage: ocg claim --summary <text> [--evidence C1=<note> ...]")
    process.exit(2)
  }
  const evidence: Record<string, string> = {}
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== "--evidence") continue
    const pair = argv[i + 1] ?? ""
    const eq = pair.indexOf("=")
    if (eq > 0) evidence[pair.slice(0, eq)] = pair.slice(eq + 1)
  }
  const live = store
    .slugs()
    .map((slug) => store.readRun(slug))
    .filter((state): state is NonNullable<typeof state> => Boolean(state) && !["complete", "failed", "aborted", "superseded"].includes(state!.status))
    .sort((a, b) => (b!.updatedAt ?? 0) - (a!.updatedAt ?? 0))[0]
  if (!live) {
    console.error("no live goal here; nothing to claim")
    process.exit(1)
  }
  live.claim = { at: Date.now(), turn: live.turn, summary, evidence }
  live.updatedAt = Date.now()
  store.writeRun(live)
  store.ledger(live.slug, { type: "claim", turn: live.turn, source: "ocg-claim", evidence: Object.keys(evidence).length })
  console.error(`ocg claim: recorded on ${live.slug} (turn ${live.turn})`)
  process.stdout.write(`${JSON.stringify({ ok: true, slug: live.slug, turn: live.turn, criteria: Object.keys(evidence) })}\n`)
  process.exit(0)
}

if (sub !== "tick") usage()

// Read stdin to EOF (the harness Stop JSON). Its content is mined for a
// transcript path when the harness supplies one; otherwise the tick degrades.
const readStdin = async (): Promise<string> => {
  let text = ""
  process.stdin.setEncoding("utf8")
  for await (const chunk of process.stdin) text += chunk
  return text
}
const payload = await readStdin().catch(() => "")
if (payload.trim()) console.error(`ocg tick: received ${payload.length} bytes of Stop payload`)

const result = await tick({
  root,
  store,
  fingerprint: () => fingerprint(root),
  payload,
  // T212: the dispatcher's deadline, counted from this process's start, since
  // loading this module and reading stdin ran on the dispatcher's clock too.
  deadlineAt: tickDeadlineAt(process.env),
  // T212: lets the tick tell a verification an earlier tick left dead from one still running elsewhere.
  recentEvents: (slug, n) => store.recent(slug, n),
  // T270: only the bytes appended since the run's stored cursor are parsed.
  readTranscriptFrom,
  // Host checks only: a contract that asks for the independent verifier child is
  // the adapter's mechanism, and the tick does not claim to run one.
  // T212: each check gets only the time this tick has left before the dispatcher kills it.
  verify: (state, contract, contractText, budget) => verifyClaim(contract, state, { root, contractText, shell: boundedShell(runShell, budget.remainingMs) }),
}).catch((error: unknown) => {
  // A crash is never the answer. Empty stdout means "no live goal" to the
  // dispatcher, which would silently drop the run; holding keeps the session
  // alive and the reason goes to stderr where it belongs.
  console.error(`ocg tick: failed (${error instanceof Error ? error.message : String(error)}); holding the session`)
  return { stdout: JSON.stringify({ final: false }), log: [] }
})
for (const line of result.log) console.error(line) // logs ONLY on stderr
if (result.stdout) process.stdout.write(`${result.stdout}\n`) // JSON ONLY on stdout
process.exit(0)
