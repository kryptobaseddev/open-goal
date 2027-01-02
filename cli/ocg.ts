#!/usr/bin/env node
// The `cleo-goal` bin (alias `ocg`, "open cleo goal"). Published as
// dist/cli.js (built by scripts/build-cli.mjs) so it runs on plain Node.
//
//   cleo-goal --version             the package version
//   cleo-goal status --json         the live goal, schemaVersion 1 (CLEO's read contract)
//   cleo-goal status --json --summary  the live goal in a few hundred bytes: status, turn, proven/total, active step, blocker
//   cleo-goal active --session <id> --json  T355: {state, active, runId, budgetRatio, reason}; CLEO may skip the tick only on state "none"
//   cleo-goal status --json <slug>  one goal, live, finished or missing (open-goal.status/v1, read-only)
//   cleo-goal start <slug> --session <id> [--actor <id>] [--on-behalf-of <id>] [--delegation <ref>] [--source <text>] [--agent <name>] [--parent <lead session id>] [--parent-run <lead runId>] [--json]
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
//   ocg drive <slug> --run <runId> --turn <N> --terminal <term_...> --prompt-file <path>
//               T401: the detached continuation reporter the tick starts for a declared Orca driver: waits until the
//               terminal is idle, re-checks the run, types the prompt (orca terminal send) and records the outcome.
//   ocg rebind-driver <slug> [--terminal <term_...>]
//               T401: move a run's continuation driver to another Orca terminal (default ORCA_TERMINAL_HANDLE), from
//               the run's own harness session only, after its bound pane is gone.
//   ocg claim   The agent-side claim surface for a harness that has no OCG tools:
//               it records a claim on the live run through OCG's own store, so the
//               next tick can verify it. (OpenCode agents use the goal_claim tool.)
//   ocg progress  Record a progress note, next action or plan step for the next Stop.
//   ocg resume <slug>
//               lift a budget/backstop hold whose confirmed amendment raised the limit; the next Stop
//               drives it. Refuses OpenCode-driven runs, owner pauses and other stopped runs (use /goal
//               resume in the session), and refuses while a staged amendment is unresolved.
//   ocg archive <slug>
//               the owner's archive for a goal that is not running or verifying, from any harness: the
//               folder moves to goals-archive intact, with an archived ledger receipt and a registry update.
//   ocg pending --json
//               every kind:human criterion a live run still waits for, with the
//               exact question to route: one JSON line, read-only.
//   ocg approve <slug> --criterion <C-id> --run <runId> --lock <lock> --decision <id>
//   ocg reject  (the same flags)
//               settle one kind:human criterion through a CLEO decision: the
//               decision is proven through the cleo CLI (it names this criterion
//               of this run and was decided by the owner, or by a decider
//               outside the goal's lineage whose agent OCGOAL_DECIDER_AGENTS
//               accepts) before the receipt is written. With that variable
//               unset only the owner's own answer settles anything.
//
// We deliberately do NOT install our own Stop hook in any harness: CLEO's
// dispatcher owns Stop, and a second entry would tick twice.
import { rmSync, existsSync, readFileSync, realpathSync, renameSync, writeFileSync, writeSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { writeAtomic } from "../src/util/atomic"
import pkg from "../package.json"
import { InstallError, installProject, PACKAGE_NAME } from "../src/cli/install"
import { cleoRunner } from "../src/cli/cleo-runner"
import { assertOutsideStores, exportSettled, verifyBundle } from "../src/cli/export"
import { amendGoal } from "../src/cli/amend"
import { COMBINE_PLAN, combineGoals, finishMove, SPLIT_PLAN, splitGoal } from "../src/cli/move"
import { trace } from "../src/cli/trace"
import { HUMAN_DECISION_TIMEOUT_MS } from "../src/engine/human-decision"
import { finishImport, importGoal, interruptedImports, readBundle } from "../src/cli/import"
import { hintOnChange, runStoreHint, STORE_HINT_COMMAND } from "../src/cli/store-hint"
import { activeGoalForSession, readStatus, readStatusForGoal, statusRollupInput, statusSummary } from "../src/cli/status"
import { cleoReader, cleoRollupReport, readRollup } from "../src/engine/cleo-rollup"
import { TERMINAL_HANDLE, tickAdapter } from "../src/engine/harness"
import { driveReport } from "../src/engine/drive"
import { announceAfterWrite, Store } from "../src/engine/store"
import { Registry } from "../src/engine/registry"
import { account, atWork, budgetHoldRefusal, isTerminal, modelCan, newestRun, opencodeDriven, ownerCan, pausedByEngine, pauseSaid, resumeRunState, setStatus, type RunState } from "../src/engine/state"
import { holderOf } from "../src/engine/takeover"
import { lockedContract } from "../src/engine/locked-contract"
import { AmendmentStore, stagedAmendmentRefusal } from "../src/engine/amendments"
import { ownerStatePath, ownerStateReadPaths } from "../src/engine/owner-state"
import { claimHeld } from "../src/contract/step-order"
import { heldSteps } from "../src/engine/prerequisites"
import { clearBlocker, recordProgress, reportBlocker } from "../src/engine/worker-tools"
import { keepReceiptToken, receiptTokenPath, applyWait, awaitWait, cancelWaitMirror, continueAfterResume, mirrorEvent, mirrorFromEnv, noopMirror, resumeWait, reviveWaits, spawnAwait, storePorts, validateDescriptor, waitBins, waitGeneration, waitLine } from "../src/engine/goal-wait"
import { runMcpStdio } from "../src/cli/mcp"
import { callerOf, takeoverCommand } from "../src/cli/takeover"
import { harnessSessionFromEnv } from "../src/cli/worker-session"
import { end, hasEnded, passEnd, run as runCommand } from "../src/cli/ending"
import { why } from "../src/util/why"
import { runTick } from "../src/cli/tick"
// T210 (review of #164 round 2): the bin alone ties the verifier rounds it starts to its own stop signals.
import { awaitRound, roundsDir, runRound, VERDICT_WAIT_MS, verdictCommand } from "../src/verify/round"
import { endRoundsOnSignal } from "../src/verify/runner"
// T212: and before it ends, a stop signal writes the interrupted verification of the run this bin was checking.
import { interruptVerifyingTick, liveRun, TAKE_OVER, verifyingTickGone } from "../src/engine/tick"
import { killRunningShells } from "../src/util/shell"
import { executeStoreMigration, planStoreMigration } from "../src/engine/store-migration"
import { LEGACY_GOALS_REL, resolveStoreRoots } from "../src/engine/store-root"
import { loadContractProvider, parseContract, unreadNote } from "../src/contract/provider"
import { unguarded, unguardedNote } from "../src/util/git"
import { type LineageData, LineageStore, lineageKey, lineageOf, withLineage, witnessStart } from "../src/engine/lineage-store"
import { CHILDREN_USAGE, type ChildrenCode, childrenOf, clean, parseChildrenArgs } from "../src/cli/children"
import { type FoundRun, findRun, resolveParentRun, runsDrivenInLineage } from "../src/engine/parent-run"
import { AttributionStore, opencodeDataDir, writeStartRecord } from "../src/engine/attribution-store"
import { admitStart, commitStart, SLUG_SHAPE, type StartPorts } from "../src/engine/start"
import { parseAlongside, parseParentRun, parseParentSession, parseProvenance, splitValueFlags, START_VALUE_FLAGS, startRefusal, startSuccess, type StartJsonCode } from "../src/cli/start-json"
import { describeTriageTarget } from "../src/engine/kickoff-triage"
import { GoalStateError, readTier } from "../src/cli/goal-state"
import { DECISION_USAGE, decisionRefusal, decideThroughCleo, parseDecisionArgs, pendingDecisions } from "../src/cli/human-decisions"

// T460: the whole command, so that it can end by unwinding (src/cli/ending.ts). Its body is not indented.
await runCommand(async () => {
// T281: `--session=id` and the like are the same flags as `--session id`.
const argv = splitValueFlags(process.argv.slice(2))
const sub = argv[0]
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name)
  return i === -1 ? undefined : argv[i + 1]
}
// T266: under --json, `start` and `status <slug>` answer with exactly one JSON
// line, whatever happens: a refusal, a store that cannot be resolved, an
// uncaught error or a signal. Every answer goes through `answer`, which writes
// synchronously and only once, and the guards are installed before any store
// or contract work can throw.
const valueFlags = new Set(START_VALUE_FLAGS)
/** The positional arguments after the subcommand, in any order among the flags. */
const positionals = (accept: (arg: string) => boolean): string[] => {
  const out: string[] = []
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!
    if (valueFlags.has(arg)) i++
    else if (accept(arg)) out.push(arg)
  }
  return out
}
// status takes no flag but --json, so anything else is its slug (a "-bad" slug is refused as one).
// T289: and at most one: any further argument (a start flag before or after the slug) is E_STATUS, never ignored.
// T346: --summary (live goal only) prints the bounded summary instead of the full schemaVersion 1 object.
const statusArgs = sub === "status" ? argv.slice(1).filter((a) => a !== "--json" && a !== "--summary" && a !== "--full") : []
const statusSlug = statusArgs[0]
const jsonOnce = argv.includes("--json") && (sub === "start" || statusSlug !== undefined)
// T346: every stdout write is synchronous and whole, so no end below can cut it. process.stdout.write to a pipe is
// asynchronous on macOS, and process.exit right after it dropped whatever the 64 KiB pipe buffer had not taken: a 71,536-byte
// status --json arrived as exactly 65,536 bytes. A full non-blocking pipe (EAGAIN) waits for the reader; a closed one (EPIPE)
// has no one left to read.
function writeStdout(text: string): void {
  const bytes = Buffer.from(text)
  for (let at = 0; at < bytes.length; ) {
    try {
      at += writeSync(1, bytes, at)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "EPIPE") return
      if (code !== "EAGAIN") throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1)
    }
  }
}
let answered = false
function say(body: unknown): void {
  if (answered) return
  answered = true
  writeStdout(`${JSON.stringify(body)}\n`)
}
function answer(body: unknown, exit: number): never {
  say(body)
  end(exit)
}
let interrupted = false
if (jsonOnce) {
  const fail = (code: StartJsonCode, reason: string) => {
    // T289: end a running rehearsal command (and what it started) before exiting, so nothing it does lands after this answer.
    killRunningShells()
    // T460: once the command has ended, its answer and exit code stand, and it is already on its way out; process.exit() here could hang it.
    if (hasEnded()) return
    console.error(`ocg ${sub}: ${reason}`)
    const { body, exit } = startRefusal(code, reason)
    say(body)
    process.exit(exit)
  }
  process.on("uncaughtException", (error) => fail("E_INTERNAL", why(error)))
  process.on("unhandledRejection", (error) => fail("E_INTERNAL", why(error)))
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, () => {
      interrupted = true
      // Handlers run only between awaits; admission does no work after its last
      // await but the synchronous supersession and commit, so nothing is half-written.
      fail("E_INTERRUPTED", `interrupted by ${signal}; no run was started by this command`)
    })
}
// T289: the live-goal `status --json` answers its own one-line error shape when the root or store cannot be read.
const liveStatus = sub === "status" && argv.includes("--json") && statusSlug === undefined
// T289: read inside the guards, so a working directory removed before invocation still answers in JSON.
// T428: these three may name the project they act on (`--project <dir>`), as a caller in another worktree must.
const startedIn = sub === "takeover" || sub === "amend" || sub === "split" || sub === "combine" || sub === "export" || sub === "import" ? process.cwd() : ""
const root = (() => {
  try {
    const project = startedIn && argv.includes("--project") ? flag("--project") : undefined
    if (project === undefined) return process.cwd()
    process.chdir(project)
    return process.cwd()
  } catch (error) {
    const reason = `the working directory cannot be read (${why(error)}); run from an existing project directory`
    if (jsonOnce) answer(startRefusal("E_WORKSPACE", reason).body, 1)
    if (liveStatus) answer({ schemaVersion: 1, error: reason }, 1)
    if (sub === "children") answer({ ok: false, code: "E_INTERNAL", reason: clean(reason) }, 1)
    // T355: the probe never fails; a working directory it cannot read is "unknown", so CLEO runs the tick.
    if (sub === "active") answer({ state: "unknown", active: false, runId: null, budgetRatio: null, reason }, 0)
    throw error
  }
})()
const store = (() => {
  try {
    return new Store(root)
  } catch (error) {
    if (jsonOnce) answer(startRefusal("E_INTERNAL", why(error)).body, 1)
    if (liveStatus) answer({ schemaVersion: 1, error: why(error) }, 1)
    if (sub === "children") answer({ ok: false, code: "E_INTERNAL", reason: clean(why(error)) }, 1)
    // T307: the tick never reads this store; runTick holds the session and says why, as the export does.
    if (sub === "tick" || sub === "active") return undefined as never
    throw error
  }
})()
if (store && sub !== STORE_HINT_COMMAND) hintOnChange(store, process.env)
// T428: a goal whose import was stopped half way is on disk but not in its place, so no command would find it. Said by every
// command an agent runs; the hot and background paths stay as they are.
if (store && !["tick", "active", "drive", "await", "judge", "mcp", STORE_HINT_COMMAND].includes(sub ?? ""))
  for (const { message } of interruptedImports(root)) console.error(`ocg: ${message}`)
const PROGRESS_USAGE = "cleo-goal progress --summary <text> [--next <text>] [--step <id> [--done]] [--session <harness session id>]"
const BLOCK_USAGE = 'cleo-goal block --key <key> --reason "<why it is blocked>" [--needs decision|credential|access|external] [--session <harness session id>]'
const UNBLOCK_USAGE = "cleo-goal unblock [--session <harness session id>]"
const USAGE = [
  "usage: cleo-goal --version",
  "       cleo-goal status --json [<slug>]   (with a slug: that goal's open-goal.status/v1 state, read-only)",
  "       cleo-goal status --json --summary   (the live goal bounded: status, turn, proven/total, active step, blocker)",
  "       cleo-goal status --json --full <slug>   (T438: everything status --json says, for that goal, whichever others are live)",
  "       cleo-goal active --session <harness session id> --json   (T355: is a live goal bound to that session; reads only run.json and that goal's goal.yaml)",
  "       cleo-goal rollup [--json]",
  "       cleo-goal install --project [--spec <npm-or-git spec>] [--json] [--dry-run]",
  "       cleo-goal export --json [--slug <slug>] [--out <file>] [--project <dir>]   (read-only bundle of every goal folder)",
  "       cleo-goal export --verify <bundle>   (exit 1 on any mismatch with the disk)",
  "       cleo-goal amend <slug> --reason <why> [--file <new goal.yaml | ->] [--decision <cleo decision id>] [--project <dir>]   (T409: change the contract of a running goal; what the owner's policy does not allow answers with the question to ask the owner)",
  "       cleo-goal split <slug> --plan <file.json | -> --reason <why> [--decision <id>]   (T430: move criteria with their proof into new goals)",
  "       cleo-goal combine <slug> <slug> … --into <new slug> --plan <file.json | -> --reason <why> [--decision <id>]   (T430: make one goal of several)",
  "       cleo-goal trace <slug>[#<criterion>] | --task <id>   (T430: where criteria came from and what they became; read-only)",
  "       cleo-goal import <bundle | -> [--damaged] | --finish <slug> [--project <dir>]   (T428: restore one goal from export --json --slug, or finish an import that was stopped; refuses when this project holds a newer revision or another run, and moves what it replaces to goals-archive/.replaced)",
  "       cleo-goal children <lead slug> [--min N]   (T398: exit 0 only when every worker goal of the lead's run is complete, at least N of them; read-only; one JSON line {ok, code?})",
  "       cleo-goal migrate [--confirm]   (dry run by default; copies legacy goals into the active store)",
  "       cleo-goal tick   (reads the harness Stop JSON on stdin; writes JSON on stdout)",
  "       cleo-goal rebind-driver <slug> [--terminal <term_...>]   (T401: from the run's own session; default ORCA_TERMINAL_HANDLE)",
  "       cleo-goal drive <slug> --run <runId> --turn <N> --terminal <term_...> --prompt-file <path>   (T401: started by the tick for an Orca continuation driver)",
  "usage: ocg tick   (alias; same contract)",
  "       cleo-goal wait <slug> --descriptor <json|@file> [--session <id>] [--no-await]   (T408: register a CLEO goal-wait v1 descriptor; starts the detached evaluator unless --no-await)",
  "       cleo-goal await <slug> --wait <waitId> --generation <N>   (T408: the detached evaluator: polls the wait, journals each check, resumes the run on a terminal outcome)",
  "       cleo-goal resume <slug> --wait <waitId> --generation <N> [--outcome <json> | --outcome-file <f>]   (T408: generation-checked resume from a terminal outcome; continues the goal once)",
  "       cleo-goal claim --summary <text> [--evidence C1=<note> ...] [--session <harness session id>]",
  `       ${PROGRESS_USAGE}`,
  "       cleo-goal mcp   (T405: stdio MCP server exposing the worker/read goal tools to any MCP-capable harness: Kimi, Claude Code, Codex, Antigravity, OpenCode; owner acts stay on owner surfaces)",
  "       cleo-goal verdict <slug>   (T462: waits, at most 100 s, for the independent verifier that judges an open claim, and says whether it is done; the next Stop takes its verdict)",
  `       ${BLOCK_USAGE}`,
  `       ${UNBLOCK_USAGE}`,
  "       cleo-goal resume <slug>   (lift a budget/backstop hold whose confirmed amendment raised the limit; the next Stop drives it; other stops and OpenCode runs use /goal resume)",
  "       cleo-goal takeover [<slug>] [--from <session>] [--harness <name>] [--session <id>] [--project <dir>]   (T428: this harness session takes a goal over from another session, in any harness, live or gone; answers with the hand-over. A holder seen in the last 30 minutes is replaced only when --from names it)",
  "       cleo-goal archive <slug> [--abort]   (T396: move a finished goal into goals-archive, history intact; --abort first aborts a stopped one; refuses a moving run, the goal's own worker and a goal with live children)",
  "       cleo-goal pending --json   (every kind:human criterion a live run still waits for, with the question to route; read-only)",
  "       cleo-goal approve <slug> --criterion <C-id> --run <runId> --lock <lock> --decision <cleo decision id>   (settle a kind:human criterion through a proven CLEO decision; reject takes the same flags)",
  "                env OCGOAL_DECIDER_AGENTS=<id,id,…> — the CLEO agent ids whose stored decisions may settle a routine human",
  "                criterion (owner configuration in this process's environment, never a contract; empty by default, so",
  "                only the owner's own answer settles anything). List only agent ids that no worker in this project runs",
  "                as: any process can set CLEO_AGENT_ID for its own cleo call. The engine's own decider records carry no",
  "                identity, and are refused as stored decisions until CLEO can attest the recorder.",
  "                The engine and the tick refuse a record under their own CLEO_AGENT_ID or CLEO_SESSION_ID (every shell they",
  "                spawned inherited it); this bin is not subject to that rule, since it runs in the caller's shell. Start the",
  "                OpenCode server and the tick without a listed CLEO_AGENT_ID: under one they refuse every record it names.",
  "                A stored decision's recorder is read as CLEO returns it (recorder: {sessionId, agentId}; an unbound recording call, with a",
  "                null session, is refused), and a record that names a successor is refused.",
  "       cleo-goal start <slug> --session <harness session id> [--actor <id>] [--on-behalf-of <id>] [--delegation <ref>] [--source <text>] [--agent <name>] [--parent <lead session id>] [--alongside <slug>]… [--json]   (start a validated goal on this harness; --alongside: beside a live goal with the same words)",
]
const usage = (): never => {
  for (const line of USAGE) console.error(line)
  end(2)
}

if (sub === "--version" || sub === "-v" || sub === "version") {
  writeStdout(`cleo-goal ${pkg.version}\n`)
  end(0)
}

// T239: the goal/v1 contract runtime is @cleocode/core/goal when installed, else bundled.
// T272 (owner decision D002): the Stop-hook tick and `status` are hot paths, so
// they keep the bundled copy and never import @cleocode/core.
// T408: wait, await and a wait's resume read no contract.
// T467: progress, claim, block and unblock are what a worker calls every turn; they read only the locked contract's steps and essential
// criteria, which the bundled copy parses as core does (contract parity), and @cleocode/core 2027.1.2 alone takes half a second to import.
const waitResume = sub === "resume" && argv.includes("--wait")
const bundledOnly = ["tick", "status", "active", "drive", "wait", "await", "mcp", "progress", "claim", "block", "unblock"]
if (!bundledOnly.includes(sub ?? "") && !waitResume)
  await loadContractProvider().catch((error: unknown) => {
    if (jsonOnce) answer(startRefusal("E_INTERNAL", why(error)).body, 1)
    throw error
  })
// T430: a split or combine that was killed after its decision is finished by the next command that may write; a reader changes nothing.
if (store && ["start", "takeover", "resume", "amend", "split", "combine", "claim", "progress", "block", "unblock", "archive", "import", "approve", "reject", "wait"].includes(sub ?? "") && !waitResume)
  try {
    const finished = finishMove(store, root)
    if (finished) console.error(`ocg: ${finished.ok ? `finished a ${finished.kind} that was stopped half way` : finished.reason}`)
  } catch (error) {
    passEnd(error)
    console.error(`ocg: a split or combine that was stopped half way could not be finished (${why(error)})`)
  }

// T355: the cheap probe CLEO's Stop fast path runs before a tick; the same function @cleocode/goal/status exports. It never fails:
// wherever the tick would hold the session, or anything fails, it answers state "unknown" (run the tick).
if (sub === "active") {
  const session = flag("--session")
  if (!argv.includes("--json") || session === undefined) usage()
  writeStdout(`${JSON.stringify(activeGoalForSession({ sessionId: session!, root }))}\n`)
  end(0)
}

if (sub === "status") {
  if (!argv.includes("--json")) usage()
  // T266: with a slug, that one goal in the stable open-goal.status/v1 schema, read-only.
  if (statusSlug !== undefined) {
    if (argv.includes("--summary")) answer({ ok: false, code: "E_STATUS", reason: "--summary applies to the live status only (status --json --summary), not to one goal's state" }, 1)
    if (statusArgs.length > 1) answer({ ok: false, code: "E_STATUS", reason: `status takes --json and at most one slug; unexpected: ${statusArgs.slice(1).join(" ")}` }, 1)
    let state: Awaited<ReturnType<typeof readStatus>>
    try {
      // T438: --full is the complete live-goal answer, for the goal named.
      state = argv.includes("--full") ? await readStatusForGoal(root, statusSlug, { env: process.env }) : await readStatus(root, { slug: statusSlug, env: process.env })
    } catch (error) {
      passEnd(error)
      // a bad slug or a corrupt run record by its own code; anything else (I/O, the ledger) is E_INTERNAL
      answer({ ok: false, code: error instanceof GoalStateError ? error.code : "E_INTERNAL", reason: why(error) }, 1)
    }
    answer(state, 0)
  }
  try {
    // T290: the same reader CLEO imports from @cleocode/goal/status.
    writeStdout(`${JSON.stringify(argv.includes("--summary") ? statusSummary(store) : await readStatus(root, { env: process.env }))}\n`)
    end(0)
  } catch (error) {
    passEnd(error)
    writeStdout(`${JSON.stringify({ schemaVersion: 1, error: why(error) })}\n`)
    end(1)
  }
}

if (sub === "rollup") {
  // A human-readable form of the same read-only view status --json carries.
  const input = statusRollupInput(store)
  if (!input) {
    writeStdout("No CLEO rollup: the live goal's contract has no cleo saga/epics/tasks.\n")
    end(0)
  }
  const rollup = await readRollup(input.targets, cleoReader(cleoRunner()), input.goal)
  writeStdout(argv.includes("--json") ? `${JSON.stringify(rollup)}\n` : `${cleoRollupReport(rollup)}\n`)
  end(0)
}

if (sub === "export") {
  // Read-only on every goal store. JSON only on stdout; errors on stderr.
  const verify = flag("--verify")
  const slug = flag("--slug")
  const outArg = flag("--out")
  const out = outArg && !outArg.startsWith("--") ? resolve(startedIn, outArg) : outArg
  if (verify !== undefined) {
    if (!verify || verify.startsWith("--")) usage()
    let text: string
    try {
      text = readFileSync(resolve(startedIn, verify), "utf8")
    } catch (error) {
      passEnd(error)
      console.error(`ocg export --verify: cannot read ${verify}: ${why(error)}`)
      end(1)
    }
    const result = verifyBundle(root, text)
    writeStdout(`${JSON.stringify(result)}\n`)
    end(result.ok ? 0 : 1)
  }
  if (!argv.includes("--json") || (argv.includes("--slug") && (!slug || slug.startsWith("--"))) || (argv.includes("--out") && (!out || out.startsWith("--")))) usage()
  try {
    const text = exportSettled(root, slug === undefined ? {} : { slug })
    if (out === undefined) writeStdout(text)
    else {
      const target = assertOutsideStores(root, out)
      writeFileSync(target, text)
      const bundle = JSON.parse(text)
      writeStdout(`${JSON.stringify({ ok: true, out: target, goals: bundle.goals.length, bytes: Buffer.byteLength(text) })}\n`)
    }
    end(0)
  } catch (error) {
    passEnd(error)
    console.error(`ocg export: ${why(error)}`)
    end(1)
  }
}

// T428: put one goal back from its export. One JSON object on stdout.
if (sub === "import") {
  const finish = argv[1] === "--finish"
  const path = finish ? argv[2] : argv[1]
  const rest = argv.slice(finish ? 3 : 2).filter((a, i, all) => a !== "--json" && a !== "--project" && all[i - 1] !== "--project" && (finish || a !== "--damaged"))
  if (!path || (path.startsWith("-") && path !== "-") || rest.length || (finish && !SLUG_SHAPE.test(path))) usage()
  try {
    const result = finish ? finishImport(root, path!) : importGoal(root, readBundle(path === "-" ? path : resolve(startedIn, path!)), { damaged: argv.includes("--damaged") })
    if (result.ok) {
      const run = result.goals.some((goal) => goal.result !== "same") ? store.readRun(result.slug) : undefined
      if (run) witnessStart(root, run)
    } else console.error(`ocg import: ${result.reason}`)
    answer(result, result.ok ? 0 : 1)
  } catch (error) {
    passEnd(error)
    console.error(`ocg import: ${why(error)}`)
    answer({ ok: false, code: "E_INTERNAL", reason: why(error) }, 1)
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
    writeStdout(`${JSON.stringify(result, null, 2)}\n`)
    end(0)
  } catch (error) {
    passEnd(error)
    console.error(`ocg migrate: ${why(error)}`)
    end(1)
  }
}

if (sub === "install") {
  const spec = flag("--spec") ?? `${PACKAGE_NAME}@${pkg.version}`
  if (!argv.includes("--project") || spec.startsWith("--")) usage()
  const json = argv.includes("--json")
  try {
    const result = installProject(root, spec, { dryRun: argv.includes("--dry-run") })
    writeStdout(json ? `${JSON.stringify(result)}\n` : `${result.action}: ${result.spec} in ${result.file}\n`)
    end(0)
  } catch (error) {
    passEnd(error)
    const message = why(error)
    if (!(error instanceof InstallError)) console.error(`cleo-goal install: ${message}`)
    writeStdout(json ? `${JSON.stringify({ schemaVersion: 1, error: message })}\n` : `error: ${message}\n`)
    end(1)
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
  const slug = positionals((a) => !a.startsWith("-"))[0]
  const sessionID = flag("--session")
  // T266: --json is the machine surface `cleo goal start` reads: exactly one
  // object on stdout, a stable code on refusal, and every warning on stderr.
  const json = argv.includes("--json")
  // T277 (CLEO D001): who started it, for whom, under which delegation, from where.
  const parsed = parseProvenance(argv.slice(1), process.env)
  // T263: the launching lead's session (CLEO_SESSION_ID or --parent) keeps parent standing on the started run; a CLEO
  // session id resolves to the shell's host session id when known, and a fallback naming the started session itself is ignored.
  const parentParsed = parseParentSession(argv.slice(1), process.env, sessionID)
  // T398: the lead run, named outright; otherwise admission resolves the parent session's running goal.
  const parentRunParsed = parseParentRun(argv.slice(1))
  const beside = parseAlongside(argv.slice(1))
  if (!slug || slug.startsWith("-") || !sessionID || sessionID.startsWith("--") || !parsed.ok || !parentParsed.ok || !parentRunParsed.ok || !beside.ok) {
    const why = !parsed.ok ? parsed.reason : !parentParsed.ok ? parentParsed.reason : !parentRunParsed.ok ? parentRunParsed.reason : !beside.ok ? beside.reason : ""
    const line = `${why ? `ocg start: ${why}\n` : ""}usage: cleo-goal start <slug> --session <the harness session id that will do the work> [--actor <id>] [--on-behalf-of <id>] [--delegation <ref>] [--source <text>] [--agent <name>] [--parent <lead session id>] [--parent-run <lead runId>] [--alongside <slug>]… [--json]`
    console.error(line)
    if (json) answer(startRefusal("E_USAGE", line).body, 2)
    end(2)
  }
  const provenance = parsed.provenance
  // A refusal here is never journaled as a start: admission has journaled what
  // it refused by name, and a refused write has written nothing.
  function refuse(code: StartJsonCode, reason: string): never {
    console.error(`ocg start: ${reason}`)
    const refusal = startRefusal(code, reason)
    answer(json ? refusal.body : { ok: false, slug, reason }, json ? refusal.exit : 1)
  }
  // T275: a run.json that is there but is not a readable run is refused, never
  // started over (admission reads it as no run). A bad slug is admission's E_SLUG.
  if (SLUG_SHAPE.test(slug)) {
    try {
      readTier(store, slug, false)
    } catch (error) {
      passEnd(error)
      if (error instanceof GoalStateError) refuse("E_STATE_CORRUPT", `${error.message}; nothing was started. Inspect or move it, then start again. The engine may repair run.json on its next load; moving the file aside prevents that.`)
      throw error
    }
  }
  const adapter = tickAdapter(process.env)
  // T213: say so when the harness is not known. The run records its harness
  // as "unknown", and nothing later could tell who made it.
  if (adapter.identity().name === "unknown")
    console.error('ocg start: warning: CLEO_HOOK_PROVIDER is not set or is not recognised, so the run will record its harness as "unknown". Set it to claude-code or codex, as `cleo goal install` does.')
  // T281: the provenance's actor and agent, env fallbacks included, are the start line's actorSessionID and agent.
  const actor = { sessionID: provenance?.actor, agent: provenance?.agent }
  const parentSessionID = parentParsed.parentSessionID
  const ports: StartPorts = {
    root,
    runs: new Map(),
    store,
    cache: new Map(),
    witness: (state) => void witnessStart(root, state),
    hostRecord: (state, exec) => void writeStartRecord(new AttributionStore(root, opencodeDataDir(process.env)), state, exec),
    parentRuns: (parent) => {
      const lineage = new LineageStore().inspect()
      return lineage.ok ? runsDrivenInLineage(parent, lineage.data, (project, child, runId) => runAt(project, child, runId)?.run) : []
    },
  }
  // T398: --parent-run names the lead run outright; it needs --parent, and must be a running goal that parent drives,
  // here or on the machine (E_USAGE here; admission checks it again after its rehearsal, E_PARENT_RUN). Without it,
  // admission inherits a continued run's lead run or resolves the parent session's running goal (or records none).
  const named = parentRunParsed.parentRunId
  if (named !== undefined) {
    if (!argv.slice(1).includes("--parent")) refuse("E_USAGE", "--parent-run needs --parent <lead session id>")
    if (!parentSessionID || parentSessionID === sessionID) refuse("E_USAGE", "--parent-run needs a parent session other than the session starting the goal")
    const checked = resolveParentRun(parentSessionID!, store.slugs().flatMap((other) => store.readRun(other) ?? []), () => ports.parentRuns!(parentSessionID!), slug, named)
    if (!checked.ok) refuse("E_USAGE", checked.reason)
  }
  const started = await (async () => {
    const admitted = await admitStart(ports, { slug, sessionID, parentSessionID, ...(named !== undefined ? { parentRunId: named } : {}), ...(beside.alongside.length ? { alongside: beside.alongside } : {}), bin: true, source: "command", adapter, actor, interrupted: () => interrupted })
    if (!admitted.ok) return admitted
    const committed = commitStart(ports, admitted, { sessionID, source: "command", actor, provenance })
    return committed.ok ? admitted : committed
  })().catch((error: unknown) => ({ ok: false as const, code: "E_INTERNAL" as const, reason: why(error) }))
  if (!started.ok) refuse(started.code, started.reason)
  const harness = adapter.identity().name
  console.error(`ocg start: started ${slug} (run ${started.state.runId}) for session ${sessionID} on ${harness}`)
  // T398: the lead run recorded, and how it was found, so a launcher can check it (absent without a parent session).
  const recorded = started.state.parentRun
  const { unread } = parseContract(started.text, { slug })
  if (unread) console.error(`ocg start: warning: ${unreadNote(unread)}`)
  const idle = unguarded(started.exec, started.contract.protect)
  if (idle.length) console.error(`ocg start: warning: ${unguardedNote(idle)}`)
  if (started.similar.length) console.error(`ocg start: note: goals that are alike and also open: ${started.similar.map(describeTriageTarget).join("; ")}`)
  answer(json ? startSuccess(slug, started.state.runId, harness, started.lock, provenance, recorded, unread, idle, started.similar) : { ok: true, slug, runId: started.state.runId, sessionID, harness, lock: started.lock, ...(provenance ? { provenance } : {}), ...(recorded ? { parentRun: recorded } : {}), ...(unread ? { unread } : {}), ...(idle.length ? { unguarded: idle } : {}), ...(started.similar.length ? { similar: started.similar } : {}) }, 0)
}

// T405: stdio MCP server for any MCP-capable harness. Worker/read tools only; nothing printed but JSON-RPC.
if (sub === "mcp") {
  if (argv.length > 1) usage()
  await runMcpStdio({ root, store, version: pkg.version })
  end(0)
}

if (sub === "claim" || sub === "progress" || sub === "block" || sub === "unblock") {
  const summary = flag("--summary") ?? ""
  const needsValue = flag("--needs")
  if (sub === "progress") {
    // A missing or repeated session must not silently select a run from the environment.
    const invalid = () => {
      console.error(`usage: ${PROGRESS_USAGE}`)
      end(2)
    }
    if (!summary || (argv.includes("--done") && !flag("--step"))) invalid()
    for (let i = 1; i < argv.length; i++) {
      const name = argv[i]!
      if (argv.indexOf(name) !== i) invalid()
      if (name === "--done") continue
      const value = argv[++i]
      if (!["--summary", "--next", "--session", "--step"].includes(name) || !value?.trim() || value.startsWith("--")) invalid()
    }
  } else if (sub === "block") {
    const invalid = () => {
      console.error(`usage: ${BLOCK_USAGE}`)
      end(2)
    }
    if (!flag("--key")?.trim() || !flag("--reason")?.trim()) invalid()
    if (needsValue !== undefined && !["decision", "credential", "access", "external"].includes(needsValue)) invalid()
    for (let i = 1; i < argv.length; i += 2) {
      const name = argv[i]!
      const value = argv[i + 1]
      if (!["--key", "--reason", "--needs", "--session"].includes(name) || argv.indexOf(name) !== i || !value?.trim() || value.startsWith("--")) invalid()
    }
  } else if (sub === "unblock") {
    for (let i = 1; i < argv.length; i += 2) {
      const name = argv[i]!
      const value = argv[i + 1]
      if (name !== "--session" || argv.indexOf(name) !== i || !value?.trim() || value.startsWith("--")) {
        console.error(`usage: ${UNBLOCK_USAGE}`)
        end(2)
      }
    }
  } else if (!summary) {
    console.error("usage: ocg claim --summary <text> [--evidence C1=<note> ...] [--session <harness session id>]")
    end(2)
  }
  const request = sub === "claim" ? "claim" : sub === "block" ? "blocker report" : sub === "unblock" ? "unblock report" : "progress report"
  const action = sub === "claim" ? "claim" : sub === "block" ? "report a blocker on" : sub === "unblock" ? "clear the blocker on" : "record progress on"
  // T212/T366: both worker commands use the Stop tick's binding. An explicit --session wins over the environment.
  // T345: the environment is read for the harness actually running (CLEO_HOOK_PROVIDER), not by blind precedence — a
  // Codex launched from a Claude Code shell inherits CLAUDE_CODE_SESSION_ID and also exports CODEX_THREAD_ID, and its
  // claim must resolve its Codex session (or refuse as ambiguous), never another run's session. Without a declared
  // harness, distinct session variables at once are refused with the fix (--session or CLEO_HOOK_PROVIDER); without any
  // session, a single live run may be claimed only when it records no session (T458), and several are refused rather than guessed.
  const explicit = flag("--session")?.trim() || undefined
  const declaredHarness = tickAdapter(process.env).identity().name
  const envPick = harnessSessionFromEnv(declaredHarness)
  if (!explicit && envPick.ambiguous) {
    console.error(`ocg ${sub}: ambiguous harness session: ${envPick.ambiguous} are all set and CLEO_HOOK_PROVIDER names no harness; pass --session <harness session id> or set CLEO_HOOK_PROVIDER to the harness running this ${request}`)
    end(1)
  }
  const envSession = explicit ? undefined : envPick.session
  let live: RunState | undefined
  const log: string[] = []
  if (explicit ?? envSession) {
    const picked = liveRun(store, log, explicit ?? envSession)
    if (picked.live) live = picked.live
    else if (picked.unreadable) {
      console.error(`ocg ${sub}: ${log.join("; ") || "could not read the run store"}; cannot tell which goal this ${request} is for`)
      end(1)
    } else if (picked.elsewhere?.length) {
      console.error(`ocg ${sub}: no live goal in this session; live goal(s) bound to another session: ${picked.elsewhere.join(", ")}; pass --session <harness session id> to choose. ${TAKE_OVER}`)
      end(1)
    }
  }
  if (!live && !explicit) {
    const states = store
      .slugs()
      .flatMap((slug) => {
        try {
          const state = store.readRun(slug)
          return state && !isTerminal(state.status) ? [state] : []
        } catch {
          return []
        }
      })
    if (states.length > 1) {
      console.error(`ocg ${sub}: several live goals here (${states.map((state) => state.slug).sort().join(", ")}); pass --session <harness session id> to choose`)
      end(1)
    }
    // T345/T348 review: a declared harness whose own session variable is unset (Kimi always; Codex with only an inherited
    // CLAUDE_CODE_SESSION_ID; Claude Code with only CODEX_THREAD_ID; or any other declared harness with a foreign session
    // variable in the environment) must never fall back to the only live run when that run is bound to another session;
    // refuse it and name the fix. With no session variable set at all the single run is taken only when it records no session (T458, below).
    const foreignSessionEnv = ["CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "CODEX_THREAD_ID", "PI_SESSION_ID", "T3CODE_THREAD_ID"].some((key) => (process.env[key] ?? "").trim())
    if (states.length === 1 && states[0]!.bound && (declaredHarness === "kimi" || (declaredHarness !== "unknown" && foreignSessionEnv))) {
      const bound = states[0]!
      const fix =
        declaredHarness === "codex"
          ? "set CODEX_THREAD_ID to this run's session or pass --session <harness session id>"
          : declaredHarness === "claude"
            ? "set CLAUDE_CODE_SESSION_ID to this run's session or pass --session <harness session id>"
            : "pass --session <harness session id>"
      console.error(`ocg ${sub}: CLEO_HOOK_PROVIDER=${declaredHarness} names no harness session for this ${request} and the only live goal ${bound.slug} is bound to another session (${bound.bound!.sessionID}); ${fix} to ${action} your run`)
      end(1)
    }
    live = newestRun(states)
    // T458: a shell that names no session at all never writes a run that records a session, as the MCP server refuses it
    // (resolveWorkerRun, T405): the only live goal is then another agent's, not this shell's.
    const owner = live && !envSession ? (live.bound?.sessionID ?? live.sessionID) : undefined
    if (owner) {
      console.error(`ocg ${sub}: no harness session names this ${request}, and the only live goal ${live!.slug} belongs to session ${owner}; pass --session <harness session id> or run it in that goal's session. ${TAKE_OVER}`)
      end(1)
    }
  }
  const tickSurface = sub === "progress" || sub === "block" || sub === "unblock"
  if (!live || (tickSurface && live.harness?.name === "opencode")) {
    console.error(sub === "claim" ? "no live goal here; nothing to claim" : `ocg ${sub}: no live Stop goal here; nothing recorded`)
    end(1)
  }
  // T373 round 3: a separate CLI write during verification would invalidate a live verifying tick's revision, so claim
  // refuses while verifying unless the verifier is provably gone: only a tick marker whose pid/deadline is gone (the
  // T249/T212 recovery case). An engine verifier, or an unproven verifying run, has no gone tick marker and is refused.
  if (sub === "claim" && live.status === "verifying") {
    const marker = live.verifyTick
    const lastVerifyStart = store.recent(live.slug, 500).findLast((e) => e.type === "verify-start")
    let tickStart: Record<string, unknown> | undefined
    if (marker) {
      const line = lastVerifyStart?.by === "tick" && typeof lastVerifyStart.token === "string" && lastVerifyStart.token === marker.token ? lastVerifyStart : undefined
      tickStart = { ...(marker.pid !== undefined ? { pid: marker.pid } : {}), ...(marker.deadlineAt !== undefined ? { deadlineAt: marker.deadlineAt } : {}), ...(line ?? {}) }
    } else if (lastVerifyStart?.by === "tick" && typeof lastVerifyStart.revision === "number" && lastVerifyStart.revision === live.revision) {
      tickStart = lastVerifyStart as Record<string, unknown>
    }
    const verifierGone = tickStart !== undefined && verifyingTickGone(tickStart, Date.now(), live.updatedAt ?? 0, process.pid)
    if (!verifierGone) {
      console.error("ocg claim: the goal is verifying; wait for its verdict")
      end(1)
    }
  }
  if (sub === "progress") {
    // A separate CLI write during verification would invalidate the verifying tick's revision.
    const refusal = modelCan(live, "progress") ?? (live.status === "verifying" ? "the goal is verifying; wait for its verdict" : undefined)
    if (refusal) {
      console.error(`ocg progress: ${refusal}`)
      end(1)
    }
    try {
      const result = recordProgress({
        contractOf: (state) => lockedContract(store, new Map(), state),
        held: (state, contract) => heldSteps(store, contract, state),
        persist(state, options) {
          account(atWork(state))
          const outcome = store.writeRun(state)
          announceAfterWrite((event) => store.ledger(state.slug, event), outcome.written, options?.announce)
          return outcome
        },
      }, live, { note: summary, next: flag("--next"), step: flag("--step"), step_done: argv.includes("--done") })
      console.error(`ocg progress: ${result.message}`)
      answer({ ...result, turn: live.turn }, result.ok ? 0 : 1)
    } catch (error) {
      passEnd(error)
      console.error(`ocg progress: ${why(error)}`)
      end(1)
    }
  }
  if (sub === "block" || sub === "unblock") {
    // T407: a tick harness records its blocker on the run through OCG's store; the next Stop keeps the goal live and
    // schedules an unblock turn. A separate CLI write during verification is refused, as progress is.
    const refusal = modelCan(live, sub === "block" ? "block" : "unblock") ?? (live.status === "verifying" ? "the goal is verifying; wait for its verdict" : undefined)
    if (refusal) {
      console.error(`ocg ${sub}: ${refusal}`)
      end(1)
    }
    const persist = (state: RunState, options?: { announce?: Array<Record<string, unknown> & { type: string }> }) => {
      account(atWork(state))
      const outcome = store.writeRun(state)
      announceAfterWrite((event) => store.ledger(state.slug, event as any), outcome.written, options?.announce as any)
      return outcome
    }
    const host = { contractOf: () => undefined, persist, notice: () => {}, blockerRepeats: 3 }
    // T447: a refused run write answers ok: false with its reason, never a recorded blocker that is not on disk.
    let message: string
    try {
      message = sub === "block" ? reportBlocker(host, live, { key: flag("--key"), reason: flag("--reason"), ...(needsValue ? { needs: needsValue } : {}) }) : clearBlocker(host, live)
    } catch (error) {
      passEnd(error)
      console.error(`ocg ${sub}: ${why(error)}`)
      answer({ ok: false, slug: live.slug, turn: live.turn, reason: why(error) }, 1)
    }
    console.error(`ocg ${sub}: ${message!}`)
    answer({ ok: true, slug: live.slug, turn: live.turn, blocker: sub === "block" ? live.blocker ?? null : null, message: message! }, 0)
  }
  const evidence: Record<string, string> = {}
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== "--evidence") continue
    const pair = argv[i + 1] ?? ""
    const eq = pair.indexOf("=")
    if (eq > 0) evidence[pair.slice(0, eq)] = pair.slice(eq + 1)
  }
  // T452: a step that must wait for another goal is not done, whatever its check says.
  const contract = lockedContract(store, new Map(), live)
  const waits = contract && claimHeld(contract, live, heldSteps(store, contract, live))
  if (waits) {
    console.error(`ocg claim: ${waits}`)
    end(1)
  }
  live.claim = { at: Date.now(), turn: live.turn, summary, evidence }
  account(atWork(live))
  const claimed = store.writeRun(live)
  // T447: a refused write is no claim: say so, and write no claim line.
  if (!claimed.written) {
    const reason = `the claim was not recorded: the run write was refused (${(claimed as { reason?: string }).reason ?? "unknown reason"} run). Read the goal's status and claim again.`
    console.error(`ocg claim: ${reason}`)
    answer({ ok: false, slug: live.slug, turn: live.turn, reason }, 1)
  }
  store.ledger(live.slug, { type: "claim", turn: live.turn, source: "ocg-claim", evidence: Object.keys(evidence).length })
  console.error(`ocg claim: recorded on ${live.slug} (turn ${live.turn})`)
  writeStdout(`${JSON.stringify({ ok: true, slug: live.slug, turn: live.turn, criteria: Object.keys(evidence) })}\n`)
  end(0)
}

// T408: durable external waits (src/engine/goal-wait.ts). Each answers one JSON line: {ok: true, ...} or {ok: false, code, reason}.
const WAIT_VALUE_FLAGS = new Set(["--descriptor", "--wait", "--generation", "--outcome", "--outcome-file", "--session"])
function waitSlug(): string | undefined {
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!
    if (WAIT_VALUE_FLAGS.has(arg)) i++
    else if (!arg.startsWith("-")) return arg
  }
  return undefined
}
function waitFail(code: string, reason: string, extra: Record<string, unknown> = {}, exit = 1): never {
  console.error(`ocg ${sub}: ${reason}`)
  return answer({ ok: false, code, reason, ...extra }, exit)
}
/** The fenced resume of (waitId, generation), then the one continuation (the drive reporter, or OpenCode's engine). */
async function resumeAndContinue(slug: string, waitId: string, generation: number, outcome?: unknown) {
  const result = await resumeWait(storePorts(store, slug), { waitId, generation, mirror: mirrorFromEnv(process.env), ...(outcome !== undefined ? { outcome } : {}) })
  if (!result.ok) return result
  const continuation = continueAfterResume({ store, root, run: result.run, wait: result.wait, outcome: result.outcome, env: process.env })
  return { ok: true as const, slug, runId: result.run.runId, waitId, generation, status: result.run.status, outcome: result.outcome, continuation }
}
const waitTarget = () => {
  const slug = waitSlug()
  const waitId = flag("--wait")
  const generation = Number(flag("--generation"))
  if (!slug || !SLUG_SHAPE.test(slug) || !waitId || waitId.startsWith("-") || !Number.isInteger(generation) || generation < 1)
    waitFail("E_USAGE", `usage: cleo-goal ${sub} <slug> --wait <waitId> --generation <N>${sub === "resume" ? " [--outcome <json> | --outcome-file <f>]" : ""}`, {}, 2)
  return { slug: slug!, waitId: waitId!, generation }
}

if (sub === "wait") {
  const slug = waitSlug()
  const raw = flag("--descriptor")
  if (!slug || !SLUG_SHAPE.test(slug) || !raw) waitFail("E_USAGE", "usage: cleo-goal wait <slug> --descriptor <json|@file> [--session <id>] [--no-await]", {}, 2)
  let descriptor: unknown
  try {
    descriptor = JSON.parse(raw!.startsWith("@") ? readFileSync(raw!.slice(1), "utf8") : raw!)
  } catch (error) {
    passEnd(error)
    waitFail("E_WAIT_INVALID", `the descriptor is not readable JSON (${why(error)})`)
  }
  const run = store.readRun(slug!)
  if (!run) waitFail("E_WAIT_NO_RUN", `no readable run for "${slug}" here`)
  const runId = run!.runId
  const refusal = modelCan(run, "wait") ?? (run!.status === "verifying" ? "the goal is verifying; wait for its verdict" : undefined)
  if (refusal) waitFail("E_WAIT_STATE", refusal, { runId })
  // OpenCode's engine holds its run in memory, so a write from here would be refused at its next persist: it registers the
  // same descriptor in-process through goal_wait.
  if (opencodeDriven(run!, run!.harness ? [] : store.recent(slug!, 500)))
    waitFail("E_WAIT_OPENCODE", `goal "${slug}" is driven by OpenCode, whose engine holds the run; register the wait in its session with goal_wait {descriptor}`, { runId })
  // Session-bound like claim and progress: an explicit --session wins; otherwise the declared harness's own session variable.
  const explicit = flag("--session")?.trim() || undefined
  const picked = harnessSessionFromEnv(tickAdapter(process.env).identity().name)
  if (!explicit && picked.ambiguous) waitFail("E_WAIT_SESSION", `ambiguous harness session: ${picked.ambiguous} are all set and CLEO_HOOK_PROVIDER names no harness; pass --session <harness session id>`, { runId })
  const caller = explicit ?? picked.session
  const own = run!.bound?.sessionID ?? run!.sessionID
  if (caller && caller !== own) waitFail("E_WAIT_SESSION", `goal "${slug}" belongs to harness session ${own}; this shell names ${caller}`, { runId })
  const checked = validateDescriptor(descriptor, run!)
  if (!checked.ok) waitFail(checked.code, checked.reason, { runId, currentGeneration: waitGeneration(run!) })
  // T455: an mbx wait's receipt token goes into a file of the goal's own before anything records the wait.
  const wait = keepReceiptToken(store.locate(slug!), (checked as Extract<typeof checked, { ok: true }>).wait)
  applyWait(run!, wait)
  const detached = !argv.includes("--no-await")
  const mirror = mirrorFromEnv(process.env)
  if (!storePorts(store, slug!).write(run!, [waitLine(wait, { source: "ocg-wait", evaluator: detached ? "detached" : "none", mirror: mirror !== noopMirror, ...(caller ? { sessionID: caller } : {}) })])) {
    // T455: a wait that was not registered keeps no token.
    rmSync(receiptTokenPath(store.locate(slug!), wait.waitId), { force: true })
    waitFail("E_WAIT_STALE", "run.json changed underneath this wait; nothing was registered, read status and try again", { runId })
  }
  await mirrorEvent(storePorts(store, slug!), mirror, wait, (m) => m.record(wait))
  const evaluator = detached ? spawnAwait(root, slug!, wait, process.env) : null
  if (evaluator && !evaluator.ok) store.ledger(slug!, { type: "wait-evaluator-failed", waitId: wait.waitId, generation: wait.generation, error: evaluator.error, source: "ocg-wait" })
  answer({ ok: true, slug, runId, waitId: wait.waitId, generation: wait.generation, kind: wait.kind, evaluator: evaluator ? (evaluator.ok ? { pid: evaluator.pid } : { error: evaluator.error }) : null }, 0)
}

if (sub === "await") {
  if (argv.includes("--revive")) {
    const revived = reviveWaits(store, process.env)
    const failed = revived.some((result) => result.result === "failed")
    answer({ ok: !failed, revived }, failed ? 1 : 0)
  }
  const { slug, waitId, generation } = waitTarget()
  const result = await awaitWait({ ports: storePorts(store, slug), waitId, generation, bins: waitBins(process.env), mirror: mirrorFromEnv(process.env), resume: (outcome) => resumeAndContinue(slug, outcome.waitId, outcome.generation, outcome) })
  if (result.result === "stopped") waitFail("E_WAIT_STALE_GENERATION", result.reason, { slug, waitId: result.waitId, generation: result.generation })
  answer({ ok: true, slug, ...result }, 0)
}

// T462: the process of one verifier round, started by the tick and left behind by it.
if (sub === "judge") {
  const slug = positionals((a) => !a.startsWith("-"))[0] ?? "", runId = flag("--run") ?? "", id = flag("--round") ?? ""
  const surface = tickAdapter(process.env).verification
  if (!SLUG_SHAPE.test(slug) || !/^[0-9a-f]{16}$/.test(id) || surface.kind !== "detached-read-only") end(2)
  const stop = endRoundsOnSignal()
  try {
    await runRound({ root, dir: roundsDir(process.env), id, goal: () => { const run = store.readRun(slug, { fresh: true }); return run?.runId === runId ? run : undefined }, run: surface.run, env: process.env })
  } finally {
    stop()
  }
  end(0)
}

if (sub === "verdict") {
  const slug = positionals((a) => !a.startsWith("-"))[0] ?? ""
  const run = SLUG_SHAPE.test(slug) ? store.readRun(slug, { fresh: true }) : undefined
  if (!run) {
    console.error(slug ? `ocg verdict: no run for "${slug}" here` : "usage: cleo-goal verdict <slug>")
    end(slug ? 1 : 2)
  }
  const round = run.round
  if (!round || run.claim?.at !== round.claimAt) answer({ ok: true, slug, judging: false, next: "No verifier is judging a claim of this goal." }, 0)
  const done = await awaitRound(roundsDir(process.env), round, VERDICT_WAIT_MS)
  answer({ ok: true, slug, judging: !done, next: done ? "The verifier is done. End your turn now; the goal takes its verdict when you stop." : `The verifier is still judging, until ${new Date(round.until).toISOString()} at most. Run ${verdictCommand(slug)} again.` }, 0)
}

if (waitResume) {
  const { slug, waitId, generation } = waitTarget()
  let outcome: unknown
  try {
    const text = flag("--outcome") ?? (flag("--outcome-file") ? readFileSync(flag("--outcome-file")!, "utf8") : undefined)
    outcome = text === undefined ? undefined : JSON.parse(text)
  } catch (error) {
    passEnd(error)
    waitFail("E_WAIT_NOT_TERMINAL", `the outcome is not readable JSON (${why(error)})`)
  }
  const result = await resumeAndContinue(slug, waitId, generation, outcome)
  if (!result.ok) waitFail(result.code, result.reason, { slug, waitId, generation, currentGeneration: result.currentGeneration })
  answer(result, 0)
}

// T367: the owner's CLI resume for a held tick-harness run. It lifts ONLY a budget_limited/backstop_limited hold
// whose locked contract (a confirmed amendment) already raised the limit; OpenCode-driven runs, owner pauses and every
// other stopped run are refused naming /goal resume, and a staged amendment blocks it exactly as /goal resume does.
if (sub === "resume") {
  const slug = positionals((a) => !a.startsWith("-"))[0]
  if (!slug) {
    console.error("usage: ocg resume <slug>")
    end(2)
  }
  const refuseResume = (reason: string, runId?: string): never => {
    console.error(`ocg resume: ${reason}`)
    writeStdout(`${JSON.stringify({ ok: false, slug, ...(runId ? { runId } : {}), reason })}\n`)
    end(1)
  }
  if (!SLUG_SHAPE.test(slug)) refuseResume(`"${slug}" is not a goal id`)
  const found = store.readRun(slug)
  if (!found) refuseResume(`no run for "${slug}" here`)
  const state = found!
  if (opencodeDriven(state, state.harness ? [] : store.recent(slug, 500)))
    refuseResume(`goal "${slug}" is driven by OpenCode; use /goal resume ${slug} in its session`, state.runId)
  let reviews: ReturnType<AmendmentStore["all"]> = []
  try {
    const amendments = new AmendmentStore(ownerStatePath(root, store.roots, ".owner-amendments.json"), ownerStateReadPaths(root, store.roots, ".owner-amendments.json").slice(1))
    reviews = amendments.all()
  } catch (error) {
    passEnd(error)
    refuseResume(`cannot read staged amendments (${why(error)}); nothing was changed`, state.runId)
  }
  const staged = stagedAmendmentRefusal(reviews, slug)
  if (staged) refuseResume(staged, state.runId)
  // T433: a pause the engine made (a stall, a provider or host fault) is nobody's decision, so it is lifted here too.
  const lifted = pausedByEngine(state) ? pauseSaid(state) : undefined
  if (!lifted && state.status !== "budget_limited" && state.status !== "backstop_limited") {
    const why = ownerCan(state, "resume")
    if (why) refuseResume(`${why}; use /goal resume ${slug} in its session`, state.runId)
    refuseResume(`ocg resume lifts only a pause the engine made, and a budget_limited or backstop_limited hold after a confirmed amendment; goal "${slug}" is ${state.status === "paused" ? pauseSaid(state) : state.status} — use /goal resume ${slug} in its session`, state.runId)
  }
  const contract = lockedContract(store, new Map(), state)
  if (lifted && !contract) refuseResume(`the contract goal "${slug}" was locked with cannot be read here; restore the goal from its export first`, state.runId)
  const refusal = lifted ? undefined : budgetHoldRefusal(state, contract)
  if (refusal) refuseResume(refusal, state.runId)
  resumeRunState(state)
  const written = store.writeRun(state)
  if (!written.written) refuseResume(`the run record changed while resuming (${written.reason}); nothing was changed; read status and try again`, state.runId)
  store.ledger(slug, { type: "resumed", by: lifted ? "agent" : "owner", source: "ocg-resume", lock: state.lock, turn: state.turn, ...(lifted ? { lifted } : {}) })
  const holder = holderOf(state)
  console.error(`ocg resume: resumed ${slug} (run ${state.runId})${lifted ? `; it was ${lifted}. ${holder.harness} session ${holder.sessionID} goes on with it at its next Stop; from another session: cleo-goal takeover ${slug}` : ""}`)
  writeStdout(`${JSON.stringify({ ok: true, slug, runId: state.runId, status: state.status, ...(lifted ? { lifted, holder } : {}) })}\n`)
  end(0)
}

// T429: started in the background after a change (src/cli/store-hint.ts); it answers nothing.
if (sub === STORE_HINT_COMMAND) {
  if (argv[1] && SLUG_SHAPE.test(argv[1])) await runStoreHint(store, argv[1], process.env).catch(() => {})
  end(0)
}

// T428: this harness session takes a goal over from the session that held it, whichever harness that was and whether or
// not it still exists. One JSON object on stdout: the hand-over, or a refusal with its code.
if (sub === "takeover") {
  const usageLine = "usage: cleo-goal takeover [<slug>] [--from <the session it replaces>] [--harness <name>] [--session <this harness session's id>] [--project <dir>]"
  const slug = argv[1] !== undefined && !argv[1].startsWith("-") ? argv[1] : undefined
  const refuseTakeover = (code: string, reason: string, exit: number, more: object = {}): never => {
    console.error(`ocg takeover: ${reason}`)
    return answer({ ok: false, code, reason, ...more }, exit)
  }
  const named: Record<string, string> = {}
  for (let i = slug === undefined ? 1 : 2; i < argv.length; i++) {
    const name = argv[i]!
    if (name === "--json") continue
    const value = argv[++i]?.trim()
    if (!["--from", "--harness", "--session", "--project"].includes(name) || !value || value.startsWith("--")) refuseTakeover("E_USAGE", `${name} is not understood here; ${usageLine}`, 2)
    named[name.slice(2)] = value!
  }
  if (slug !== undefined && !SLUG_SHAPE.test(slug)) refuseTakeover("E_USAGE", `"${slug}" is not a goal id; ${usageLine}`, 2)
  try {
    if (slug !== undefined) readTier(store, slug, false)
    const amendments = new AmendmentStore(ownerStatePath(root, store.roots, ".owner-amendments.json"), ownerStateReadPaths(root, store.roots, ".owner-amendments.json").slice(1))
    const result = takeoverCommand({ store, env: process.env, slug, from: named.from, harness: named.harness, session: named.session, startedIn, review: (goal) => stagedAmendmentRefusal(amendments.all().filter((p) => p.status !== "executing"), goal), amending: (goal) => amendments.all().some((p) => p.slug === goal && p.status === "executing") })
    if (!result.ok) {
      const { code, reason, ok: _ok, ...more } = result
      refuseTakeover(code, reason, 1, more)
    } else {
      const run = store.readRun(result.slug)
      // T461: also on a repeat, for a take-over that was killed before this; it writes only what the store lacks.
      if (run) witnessStart(root, run)
      console.error(`ocg takeover: ${result.changed ? `this ${result.to.harness} session now holds` : "this session already holds"} ${result.slug} (run ${result.runId})`)
      answer(result, 0)
    }
  } catch (error) {
    passEnd(error)
    refuseTakeover(error instanceof GoalStateError ? error.code : "E_INTERNAL", why(error), 1)
  }
}

// T409: change the contract of a running goal from any harness (src/cli/amend.ts).
if (sub === "amend") {
  const usageLine = 'usage: cleo-goal amend <slug> --reason "<why>" [--file <new goal.yaml | ->] [--decision <cleo decision id>] [--project <dir>]'
  const slug = argv[1]
  const named: Record<string, string> = {}
  const refuseAmend = (code: string, reason: string, exit: number, more: object = {}): never => {
    console.error(`ocg amend: ${reason}`)
    return answer({ ok: false, code, reason, ...more }, exit)
  }
  for (let i = 2; i < argv.length; i++) {
    const name = argv[i]!
    if (name === "--json") continue
    const value = argv[++i]
    if (!["--reason", "--file", "--decision", "--project"].includes(name) || named[name.slice(2)] !== undefined || !value?.trim() || value.startsWith("--")) refuseAmend("E_USAGE", `${name} is not understood here; ${usageLine}`, 2)
    named[name.slice(2)] = value!
  }
  if (!slug || !SLUG_SHAPE.test(slug) || !named.reason) refuseAmend("E_USAGE", usageLine, 2)
  try {
    const amendments = new AmendmentStore(ownerStatePath(root, store.roots, ".owner-amendments.json"), ownerStateReadPaths(root, store.roots, ".owner-amendments.json").slice(1))
    const text = named.file === undefined ? undefined : readFileSync(named.file === "-" ? 0 : resolve(startedIn, named.file), "utf8")
    const caller = callerOf(process.env, {})
    const result = await amendGoal({ store, slug: slug!, rationale: named.reason!, ...(caller.ok ? { session: caller.sessionID } : {}), ...(text !== undefined ? { text } : {}), ...(named.decision ? { decision: named.decision.trim() } : {}), cleo: cleoRunner(process.env.OCGOAL_CLEO_BIN ?? "cleo", HUMAN_DECISION_TIMEOUT_MS, root), reviews: () => amendments.all() })
    if (!result.ok) {
      const { code, reason, ok: _ok, ...more } = result
      refuseAmend(code, reason, 1, more)
    } else {
      console.error(`ocg amend: ${result.slug} (run ${result.runId}) goes on with the new contract${result.resumed ? " and runs again" : result.status === "running" ? "" : `; it is still ${result.status}`}. Read it again before you continue.`)
      answer(result, 0)
    }
  } catch (error) {
    passEnd(error)
    refuseAmend(error instanceof GoalStateError ? error.code : "E_INTERNAL", why(error), 1)
  }
}

// T430: move criteria between goals (src/cli/move.ts), and read where they went (src/cli/trace.ts).
if (sub === "split" || sub === "combine") {
  const usageLine = sub === "split"
    ? `usage: cleo-goal split <slug> --plan <file.json | -> --reason "<why>" [--decision <cleo decision id>] [--project <dir>]\nplan: ${SPLIT_PLAN}`
    : `usage: cleo-goal combine <slug> <slug> … --into <new slug> --plan <file.json | -> --reason "<why>" [--decision <cleo decision id>] [--project <dir>]\nplan: ${COMBINE_PLAN}`
  const refuseMove = (code: string, reason: string, exit: number, more: object = {}): never => {
    console.error(`ocg ${sub}: ${reason}`)
    return answer({ ok: false, code, reason, ...more }, exit)
  }
  const named: Record<string, string> = {}
  const slugs: string[] = []
  for (let i = 1; i < argv.length; i++) {
    const name = argv[i]!
    if (name === "--json") continue
    if (!name.startsWith("-")) {
      slugs.push(name)
      continue
    }
    const value = argv[++i]
    if (!["--plan", "--reason", "--decision", "--project", ...(sub === "combine" ? ["--into"] : [])].includes(name) || named[name.slice(2)] !== undefined || !value?.trim() || value.startsWith("--")) refuseMove("E_USAGE", `${name} is not understood here; ${usageLine}`, 2)
    named[name.slice(2)] = value!
  }
  if (!named.plan || !named.reason || (sub === "split" ? slugs.length !== 1 : !named.into)) refuseMove("E_USAGE", usageLine, 2)
  try {
    const amendments = new AmendmentStore(ownerStatePath(root, store.roots, ".owner-amendments.json"), ownerStateReadPaths(root, store.roots, ".owner-amendments.json").slice(1))
    const caller = callerOf(process.env, {})
    const input = { store, root, rationale: named.reason!, ...(named.decision ? { decision: named.decision.trim() } : {}), ...(caller.ok ? { session: caller.sessionID } : {}), cleo: cleoRunner(process.env.OCGOAL_CLEO_BIN ?? "cleo", HUMAN_DECISION_TIMEOUT_MS, root), reviews: () => amendments.all() }
    const plan = readFileSync(named.plan === "-" ? 0 : resolve(startedIn, named.plan!), "utf8")
    const result = sub === "split" ? await splitGoal(input, slugs[0]!, plan) : await combineGoals(input, slugs, named.into!, plan)
    if (!result.ok) {
      const { code, reason, ok: _ok, ...more } = result
      refuseMove(code, reason, 1, more)
    } else {
      console.error(`ocg ${sub}: ${result.goals.map((g) => `${g.slug} has ${g.criteria.join(", ")}`).join("; ")}${result.already ? " (done before)" : ""}. Each new goal waits for its first session: ${result.next.join(" ; ")}${result.notes.length ? `\nNote: ${result.notes.join("\nNote: ")}` : ""}`)
      answer(result, 0)
    }
  } catch (error) {
    passEnd(error)
    refuseMove(error instanceof GoalStateError ? error.code : "E_INTERNAL", why(error), 1)
  }
}

if (sub === "trace") {
  const task = flag("--task")
  const [goal, criterion] = (positionals((a) => !a.startsWith("-") && a !== task)[0] ?? "").split("#")
  if (!task === !goal || argv.includes("--task") !== (task !== undefined)) {
    console.error("usage: cleo-goal trace <slug>[#<criterion>] | --task <CLEO task id>")
    answer({ ok: false, code: "E_USAGE", reason: "name one goal, one of its criteria (slug#C2) or one CLEO task" }, 2)
  }
  const result = trace(store, task ? { task } : { goal: goal!, ...(criterion ? { criterion } : {}) })
  if (!result.ok) console.error(`ocg trace: ${result.reason}`)
  answer(result, result.ok ? 0 : 1)
}

// T396: the owner's archive from any harness, through the same state machine as OpenCode's /goal archive: a terminal
// run archives; a stopped one (paused, needs_review, blocked, held) archives only with --abort, which aborts it first as
// one audited transition. A moving run (running, waiting, verifying) is refused. Demote, never delete: the folder moves
// into goals-archive with its ledger and evidence, and the registry still answers yes. A goal's own worker session cannot
// archive it, nor can a goal with live child goals be archived. writeRun refuses to write an archived run back.
if (sub === "archive") {
  const slug = positionals((a) => !a.startsWith("-"))[0]
  const abort = argv.includes("--abort")
  if (!slug) {
    console.error("usage: cleo-goal archive <slug> [--abort]")
    end(2)
  }
  const refuseArchive = (reason: string): never => {
    console.error(`ocg archive: ${reason}`)
    writeStdout(`${JSON.stringify({ ok: false, slug, reason })}\n`)
    end(1)
  }
  if (!SLUG_SHAPE.test(slug)) refuseArchive(`"${slug}" is not a goal id`)
  // Who is asking: the calling shell's harness session (resolved as claim resolves it), or OpenCode's. An ambiguous
  // environment is refused as claim refuses it; a caller no variable names is recorded as unknown, never as the owner.
  const picked = harnessSessionFromEnv(tickAdapter(process.env).identity().name)
  if (picked.ambiguous) refuseArchive(`ambiguous harness session: ${picked.ambiguous} are all set and CLEO_HOOK_PROVIDER names no harness; set CLEO_HOOK_PROVIDER to the harness running this archive`)
  const callers = [picked.session, process.env.OPENCODE_SESSION_ID?.trim()].filter((s): s is string => Boolean(s))
  // The own-session guard reads every session variable a harness may export, not only the declared harness's.
  const anySession = ["OPENCODE_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "CODEX_THREAD_ID", "KIMI_CODE_SESSION_ID", "ANTIGRAVITY_CONVERSATION_ID", "PI_SESSION_ID", "T3CODE_THREAD_ID"]
    .map((key) => process.env[key]?.trim())
    .filter((s): s is string => Boolean(s))
  const actor = { by: callers.length ? "owner-cli" : "unknown", ...(callers.length ? { actorSessionID: callers[0] } : {}), source: "ocg-archive" }
  const archivedRun = store.readRun(slug, { archived: true })
  const registryUpdate = (run: RunState) => {
    try {
      new Registry().update(realpathSync(root), slug, { title: run.title, status: run.status, runId: run.runId, ...(run.lock ? { lock: run.lock } : {}), archived: true, updatedAt: Date.now() })
    } catch (error) {
      passEnd(error)
      console.error(`ocg archive: the machine-level registry was not updated (${why(error)}); it is a derived index and rebuilds`)
    }
  }
  const archivedLedgerHas = (type: string, runId: string): boolean => {
    try {
      return readFileSync(join(store.archivedPath(slug), "ledger.jsonl"), "utf8")
        .split("\n")
        .some((line) => {
          try {
            const event = JSON.parse(line) as { type?: string; runId?: string }
            return event.type === type && (event.runId === undefined || event.runId === runId)
          } catch {
            return false
          }
        })
    } catch {
      return false
    }
  }
  const state = store.readRun(slug)
  if (!state) {
    if (archivedRun) {
      // A repeat completes what a crash may have left out: the receipts and the registry entry. An archived run left
      // non-terminal (archived by an earlier version without an abort) is aborted in place with --abort.
      if (!isTerminal(archivedRun.status)) {
        if (!abort) refuseArchive(`goal "${slug}" is archived but still ${archivedRun.status}; finish it with: cleo-goal archive ${slug} --abort`)
        const from = archivedRun.status
        setStatus(archivedRun, "aborted", "aborted by the owner after archiving")
        writeAtomic(join(store.archivedPath(slug), "run.json"), `${JSON.stringify(archivedRun, null, 2)}\n`)
        store.ledger(slug, { type: "aborted", reason: "owner", runId: archivedRun.runId, from, ...actor }, { archived: true })
      }
      if (archivedRun.status === "aborted" && !archivedLedgerHas("aborted", archivedRun.runId)) store.ledger(slug, { type: "aborted", reason: archivedRun.reason ?? "owner", runId: archivedRun.runId, recovered: true, by: "unknown", source: "ocg-archive" }, { archived: true })
      if (!archivedLedgerHas("archived", archivedRun.runId)) store.ledger(slug, { type: "archived", from: archivedRun.status, runId: archivedRun.runId, recovered: true, ...actor }, { archived: true })
      registryUpdate(archivedRun)
      writeStdout(`${JSON.stringify({ ok: true, slug, already: true, from: archivedRun.status, runId: archivedRun.runId })}\n`)
      end(0)
    }
    refuseArchive(`no goal run "${slug}" here`)
  }
  const run = state!
  if (["running", "waiting", "verifying"].includes(run.status))
    refuseArchive(`goal "${slug}" is ${run.status}; pause it first (/goal pause in its session, or let the run stop) so nothing is writing it`)
  const own = [run.sessionID, run.bound?.sessionID].filter(Boolean)
  if (anySession.some((caller) => own.includes(caller))) refuseArchive(`this shell is goal "${slug}"'s own session; a goal's worker cannot archive its goal, its owner or lead does`)
  const children = store.slugs().flatMap((other) => {
    if (other === slug) return []
    try {
      const raw = store.readRunRaw(other)
      if (raw && !store.readRun(other)) return [`${other} (unreadable run record)`]
      const child = store.readRun(other)
      return child && !isTerminal(child.status) && child.parentSessionID && own.includes(child.parentSessionID) ? [other] : []
    } catch {
      return [`${other} (unreadable run record)`]
    }
  })
  if (children.length) refuseArchive(`goal "${slug}" may have live child goals (${children.join(", ")}); finish or archive them first`)
  // A live copy of a run already archived (an engine that still held it wrote it back): the copy moves into the archive
  // beside the run, with a receipt, so nothing is lost and the live store is clear.
  if (archivedRun?.runId === run.runId) {
    const from = store.locate(slug)
    const into = join(store.archivedPath(slug), `resurrected-${Date.now()}`)
    renameSync(from, into)
    store.ledger(slug, { type: "resurrected-copy-archived", runId: run.runId, status: run.status, path: basename(into), ...actor }, { archived: true })
    registryUpdate(archivedRun)
    console.error(`ocg archive: ${slug} was already archived; a live copy written back by an engine that still held it (status ${run.status}) moved into the archive beside it`)
    writeStdout(`${JSON.stringify({ ok: true, slug, recovered: true, from: run.status, runId: run.runId })}\n`)
    end(0)
  }
  if (!isTerminal(run.status) && !abort) refuseArchive(`goal "${slug}" is ${run.status}; abort it before archiving: cleo-goal archive ${slug} --abort`)
  if (archivedRun || existsSync(store.archivedPath(slug))) refuseArchive(`an archived goal "${slug}" (another run) already exists in goals-archive; nothing was changed`)
  const from = run.status
  // T408: a wait held for a CLEO task is cancelled in CLEO's record (only when the mirror is enabled; never blocks).
  await cancelWaitMirror({ ledger: (event) => store.ledger(slug, event) }, mirrorFromEnv(process.env), run, `goal ${slug} archived with cleo-goal archive`)
  if (!isTerminal(run.status)) {
    setStatus(run, "aborted", `aborted by the owner before archiving (was ${from})`)
    const written = store.writeRun(run)
    if (!written.written) refuseArchive(`the run record changed while aborting (${written.reason}); nothing was archived; read status and try again`)
    store.ledger(slug, { type: "aborted", reason: "owner", runId: run.runId, ...actor, from, turn: run.turn })
  }
  store.archive(slug)
  // A kill between an earlier call's abort write and its receipt left this run aborted with no receipt: complete it
  // (the pre-abort status is in the run's reason).
  if (run.status === "aborted" && !archivedLedgerHas("aborted", run.runId)) store.ledger(slug, { type: "aborted", reason: run.reason ?? "owner", runId: run.runId, recovered: true, by: "unknown", source: "ocg-archive" }, { archived: true })
  store.ledger(slug, { type: "archived", from: run.status, runId: run.runId, ...actor }, { archived: true })
  registryUpdate(run)
  console.error(`ocg archive: archived ${slug} (${from === run.status ? `was ${from}` : `was ${from}, aborted`}); history is intact in the archive`)
  writeStdout(`${JSON.stringify({ ok: true, slug, from, status: run.status, runId: run.runId })}\n`)
  end(0)
}

// T398: the recursive goal check: are all of a lead run's worker goals complete? Read-only (the lineage store is never
// moved aside or written). One JSON line {ok, code?, ...} for every outcome: ok exits 0, a usage error 2, anything else 1.
if (sub === "children") {
  const refuseChildren = (code: ChildrenCode, reason: string, extra: Record<string, unknown> = {}): never => {
    console.error(`ocg children: ${reason}`)
    answer({ ok: false, code, reason, ...extra }, code === "E_USAGE" ? 2 : 1)
  }
  try {
    const parsed = parseChildrenArgs(process.argv.slice(3))
    if (!parsed.ok) refuseChildren("E_USAGE", `${parsed.reason}; ${CHILDREN_USAGE}`)
    const { slug, min } = parsed as { slug: string; min: number }
    let found: RunState | undefined
    try {
      found = store.readRun(slug) ?? store.readRun(slug, { archived: true })
    } catch {
      found = undefined
    }
    if (!found) refuseChildren("E_LEAD_NOT_FOUND", `no readable goal run "${slug}" in this project`, { lead: slug, min })
    const lead = found!
    const lineage = new LineageStore().inspect()
    if (!lineage.ok) refuseChildren("E_LINEAGE_UNREADABLE", `${lineage.reason}; the worker goals cannot be listed`, { lead: slug, runId: lead.runId, min })
    const { data, torn } = lineage as { data: LineageData; torn: number }
    const project = lineageKey(root)
    // The lead's sessions as the engine witnessed them, when it did; else as its record says.
    const witnessed = data.projects[project]?.runs[slug]?.[lead.runId]
    const report = childrenOf({ ...(witnessed ? withLineage(lead, lineageOf(witnessed)) : lead), project }, data, runAt, min, torn)
    for (const line of report.missing) console.error(`ocg children: ${line}`)
    answer(report, report.ok ? 0 : 1)
  } catch (error) {
    passEnd(error)
    refuseChildren("E_INTERNAL", clean(why(error)))
  }
}

/** T398: a run of a goal where it lives, in this project or another (named by its lineage key), with its ledger. */
function runAt(project: string, slug: string, runId: string): FoundRun | undefined {
  try {
    return findRun(project === lineageKey(root) ? store : new Store(project), slug, runId)
  } catch {
    return undefined
  }
}

// T401: rebind a run's continuation driver to another Orca terminal (the bound pane died, a new pane resumes the session).
// Only the run's own harness session may do it, read from the environment as claim reads it; one JSON line on stdout.
if (sub === "rebind-driver") {
  const slug = positionals((a) => !a.startsWith("-"))[0]
  const fail = (reason: string, exit = 1): never => {
    console.error(`ocg rebind-driver: ${reason}`)
    writeStdout(`${JSON.stringify({ ok: false, slug: slug ?? null, reason })}\n`)
    end(exit)
  }
  if (!slug || !SLUG_SHAPE.test(slug)) fail("usage: cleo-goal rebind-driver <slug> [--terminal <term_...>]", 2)
  const terminal = (flag("--terminal") ?? process.env.ORCA_TERMINAL_HANDLE ?? "").trim()
  if (!TERMINAL_HANDLE.test(terminal)) fail(terminal ? `${JSON.stringify(terminal)} is not an Orca terminal handle (term_...)` : "name the terminal with --terminal <term_...>, or run this in the Orca terminal (ORCA_TERMINAL_HANDLE is unset)")
  const picked = harnessSessionFromEnv(tickAdapter(process.env).identity().name)
  if (picked.ambiguous) fail(`ambiguous harness session: ${picked.ambiguous} are all set and CLEO_HOOK_PROVIDER names no harness; set CLEO_HOOK_PROVIDER to the harness running this rebind`)
  const run = store.readRun(slug!)
  if (!run || isTerminal(run.status)) fail(`no live goal run "${slug}" here`)
  const own = run!.bound?.sessionID ?? run!.sessionID
  if (!picked.session || picked.session !== own) fail(`only the run's own harness session (${own}) may rebind its driver; this shell names ${picked.session ?? "no harness session"}`)
  const from = run!.driver?.terminal ?? null
  if (from === terminal) answer({ ok: true, slug, runId: run!.runId, terminal, already: true }, 0)
  run!.driver = { kind: "orca", terminal, at: Date.now() }
  const written = store.writeRun(run!)
  if (!written.written) fail(`run.json changed underneath this rebind (${written.reason ?? "stale"}); nothing was rebound, try again`)
  store.ledger(slug!, { type: "driver-rebound", runId: run!.runId, from, to: terminal, sessionID: picked.session, source: "ocg-rebind-driver" })
  answer({ ok: true, slug, runId: run!.runId, from, to: terminal }, 0)
}

// T278: a kind:human criterion decided through CLEO (src/cli/human-decisions.ts).
// `pending` reads; `approve|reject` prove the decision through the cleo CLI
// and write the receipt only when it is proven. One JSON line on stdout for
// every answer: `{ok:true, …}`, or `{ok:false, code, reason}` with exit 1.
if (sub === "pending") {
  if (!argv.includes("--json")) usage()
  try {
    answer({ ok: true, pending: pendingDecisions(store) }, 0)
  } catch (error) {
    passEnd(error)
    const refusal = decisionRefusal(error)
    console.error(`ocg pending: ${refusal.reason}`)
    answer(refusal, 1)
  }
}

if (sub === "approve" || sub === "reject") {
  const parsed = parseDecisionArgs(argv.slice(1))
  if (!parsed.ok) {
    console.error(`ocg ${sub}: ${parsed.reason}\n${DECISION_USAGE}`)
    end(2)
  }
  try {
    const receipt = await decideThroughCleo({ root, slug: parsed.slug, act: sub, flags: parsed.flags, store, env: process.env })
    console.error(`ocg ${sub}: ${receipt.criterion} ${receipt.act === "approve" ? "approved" : "rejected"} on ${parsed.slug} (run ${parsed.flags.run.trim()}) through CLEO decision ${receipt.decision} by ${receipt.decider}. A running engine takes the receipt at the goal's next verify or resume (/goal reload mirrors it first).`)
    answer(receipt, 0)
  } catch (error) {
    passEnd(error)
    const refusal = decisionRefusal(error)
    console.error(`ocg ${sub}: ${refusal.reason}`)
    answer(refusal, 1)
  }
}

// T401: the continuation reporter. It answers nothing on stdout: every outcome is a ledger line (drive-result, drive-skipped).
if (sub === "drive") {
  const slug = positionals((a) => !a.startsWith("-"))[0]
  const runId = flag("--run")
  const turn = Number(flag("--turn"))
  const terminal = flag("--terminal")
  const promptFile = flag("--prompt-file")
  if (!slug || !SLUG_SHAPE.test(slug) || !runId || !Number.isInteger(turn) || turn < 0 || !terminal || !TERMINAL_HANDLE.test(terminal) || !promptFile) usage()
  let prompt: string
  try {
    const parsed = JSON.parse(readFileSync(promptFile!, "utf8")) as { prompt?: unknown }
    if (typeof parsed?.prompt !== "string" || !parsed.prompt) throw new Error("it holds no prompt")
    prompt = parsed.prompt
  } catch (error) {
    passEnd(error)
    store.ledger(slug!, { type: "drive-result", ok: false, stage: "error", step: "prompt", exit: null, stderrTail: `the prompt file could not be read (${why(error)})`.slice(-500), turn, terminal, source: "drive" })
    end(1)
  }
  const line = await driveReport({ store, slug: slug!, runId: runId!, turn, terminal: terminal!, prompt: prompt!, env: process.env })
  console.error(`ocg drive: ${JSON.stringify(line)}`)
  end(line.type === "drive-result" && line.ok !== true ? 1 : 0)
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
// T210 (review of #164 round 2): this bin, not the shared library, installs the stop-signal handler. On SIGTERM, SIGINT or
// SIGHUP it kills every verifier round this process started first and then ends this process as the signal asked (within
// CLEO's cleanup grace before its SIGKILL). runTick installs nothing, so a host calling it in-process keeps its own signal
// listeners and lives on; a round whose parent is SIGKILLed is ended by its watchdog.
// T212: first writes the interrupted verification of the run the bin was checking (never left `verifying`), then ends rounds.
const endRounds = endRoundsOnSignal(() => {
  if (interruptVerifyingTick()) console.error("ocg tick: stopped while verifying; the run is returned to running so it can be claimed again")
})
let out: Awaited<ReturnType<typeof runTick>>
try {
  // T307: the same function the in-process export runs (src/cli/tick.ts); the deadline counts from this process's start.
  out = await runTick(payload, { projectRoot: root, env: process.env, log: (line) => console.error(line) }, performance.timeOrigin) // logs ONLY on stderr
} finally {
  endRounds()
}
if (out.stdout) writeStdout(out.stdout) // JSON ONLY on stdout
end(out.exit)
})
