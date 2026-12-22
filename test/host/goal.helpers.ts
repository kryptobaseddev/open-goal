import { join } from "node:path"
import { readFileSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { startHost, until, type ChatRequest, type Reply, type Script } from "./harness"
import { GoalRpc } from "../../src/rpc"

export const PLUGIN = join(import.meta.dir, "..", "..")

export const DEMO_GOAL = `schema: goal/v1
id: demo
title: Demo file says ok
intent:
  verbatim: "make done.txt say ok"
outcome: done.txt exists and states that the status is ok
non_goals:
  - Touching any file other than done.txt
criteria:
  - id: C1
    statement: done.txt SHALL exist
    check: {kind: file, path: done.txt}
  - id: C2
    statement: 'done.txt SHALL contain the line "status: ok"' 
    check: {kind: command, run: "grep -q 'status: ok' done.txt"}
  - id: C3
    statement: done.txt states the status in a full line
    check: {kind: verifier, ask: "Does done.txt state that the status is ok in a full line?"}
protect: ["oracle.txt"]
plan:
  - {id: S1, title: Write done.txt, proves: [C1, C2, C3]}
`

export const text = (m: ChatRequest["messages"][number] | undefined) =>
  !m ? "" : typeof m.content === "string" ? m.content : Array.isArray(m.content) ? (m.content as any[]).map((p) => p?.text ?? "").join("") : JSON.stringify(m.content ?? "")

/** A second goal in the same project with its OWN intent and outcome. T167
 *  refuses near-identical work, so a fixture that reuses DEMO_GOAL must name
 *  distinct work or it is (correctly) triaged as a duplicate. */
export const distinctDemoGoal = (id: string, title: string) => DEMO_GOAL
  .replace("id: demo", `id: ${id}`)
  .replace("title: Demo file says ok", `title: ${title}`)
  .replace('verbatim: "make done.txt say ok"', `verbatim: "keep ${id} on its own separate work"`)
  .replace("outcome: done.txt exists and states that the status is ok", `outcome: ${id} reports its own separate completion`)

/** The last user message (the turn's trigger) and how many tool results follow it. */
export function turnOf(req: ChatRequest) {
  let lastUser = -1
  for (let i = req.messages.length - 1; i >= 0; i--)
    if (req.messages[i]!.role === "user") {
      lastUser = i
      break
    }
  const trigger = text(req.messages[lastUser])
  const results = req.messages.slice(lastUser + 1).filter((m) => m.role === "tool").length
  return { trigger, results, all: JSON.stringify(req.messages) }
}

export const isVerifier = (req: ChatRequest) => JSON.stringify(req.messages).includes("independent completion verifier")

/** Wraps a worker script: answers title requests and the verifier. */
export function script(worker: (req: ChatRequest, turn: ReturnType<typeof turnOf>) => Reply, verifier?: (req: ChatRequest) => Reply): Script {
  return (req) => {
    if (!req.tools?.length) return { text: "Goal session" }
    if (isVerifier(req)) {
      if (req.messages.at(-1)?.role === "tool") return { text: "Verdict recorded." }
      return verifier ? verifier(req) : { toolCalls: [{ name: "goal_verdict", args: { verdicts: [{ id: "C3", verdict: "not_proven", reason: "no verifier script" }] } }] }
    }
    return worker(req, turnOf(req))
  }
}

export async function goalHost(worker: Script, files: Record<string, string> = {}, options: { plugin?: string; extraPlugins?: Array<string | Record<string, unknown>>; env?: Record<string, string>; executable?: string[]; seedLegacy?: boolean } = {}) {
  // T026: never let host tests write the machine's real goal registry
  process.env.OCGOAL_REGISTRY = join(await mkdtemp(join(tmpdir(), "ocgoal-registry-")), "registry.json")
  // Test isolation: a CLEO session id in the spawned server's environment
  // makes the generated .opencode/plugins/cleo-heavy-command.js poison plugin
  // loading ("Command not found: goal") — scrub the CLEO context so hosts
  // load plugins exactly as they would outside an agent session.
  delete process.env.CLEO_SESSION_ID
  delete process.env.CLEO_AGENT_ID
  process.env.CLEO_HEAVY_COMMAND_HOOK = "off"
  const host = await startHost({
    plugins: [options.plugin ?? PLUGIN, ...(options.extraPlugins ?? [])] as any,
    git: true,
    files: { "README.md": "# demo\n", "oracle.txt": "do not edit\n", ...(options.seedLegacy === false ? {} : { ".opencode/goals/demo/goal.yaml": DEMO_GOAL }), ...files },
    script: worker,
    ...(options.env ? { env: options.env } : {}),
    ...(options.executable ? { executable: options.executable } : {}),
  })
  // T198: `serve` answers before the location's plugins finish setup, and the
  // plugin registers its RPC LAST (after tools, the command and the event
  // hooks). Until then an rpc call is "RPC is unavailable" and a form or
  // command can reach a host with no goal hook yet. A slower CI runner widened
  // that window into failures, so every host waits for the surface first. The
  // probe is the read-only list. A plugin that never registers RPC just
  // proceeds after the bound and the test fails on its own assertions.
  await goalSurfaceReady(host)
  return host
}

/** T198: wait (bounded, never throwing) until the goal plugin's RPC answers,
 *  the last thing its setup registers. */
export async function goalSurfaceReady(host: { client: unknown }, timeoutMs = 15000) {
  await until(async () => { await (host.client as any).rpc(GoalRpc).list({}); return true }, timeoutMs).catch(() => {})
}

/** T198: subscribe to the goal plugin's notices and return only once the
 *  subscription is live. `events.on` connects asynchronously, so a notice
 *  emitted right after it (a fast /goal command on a slow runner) could be
 *  missed. /goal help is read-only; it is re-sent until one notice arrives,
 *  and the warm-up notices are dropped before the caller's command. */
export async function liveNotices(host: Awaited<ReturnType<typeof goalHost>>, sessionID: string) {
  const notices: string[] = []
  let warmup: string | undefined
  const off = (host.client as any).rpc(GoalRpc).events.on("notice", (e: any) => {
    const text = String(e?.data?.text ?? e?.text ?? "")
    if (warmup === undefined) warmup = text
    else if (text !== warmup) notices.push(text) // a late duplicate help is dropped too
  })
  await until(async () => {
    if (warmup !== undefined) return true
    await host.client.session.command({ sessionID, name: "goal", text: "help" } as any)
    await Bun.sleep(1000)
    return warmup !== undefined
  }, 30000, 0)
  return { notices, off: () => off?.() }
}

/** T234: the engine instance serving the goal RPC and whether its deferred
 *  startup recovery (launch, amendment and decision reviews, and the clean
 *  restart's resumes) has settled. T236: throws when the snapshot names no
 *  engine id, so a waiter can never compare against `undefined`. */
export async function goalEngine(host: { client: unknown }): Promise<{ id: string; recovered: boolean }> {
  const engine = ((await (host.client as any).rpc(GoalRpc).snapshot({ sessionID: "engine-probe" })) as any)?.engine
  if (typeof engine?.id !== "string" || !engine.id) throw new Error(`the goal snapshot names no engine id: ${JSON.stringify(engine)}`)
  return engine
}

/** T234: wait until an engine other than `before` serves the RPC and has
 *  finished its startup recovery: the deterministic end of a reload's
 *  recovery, rather than a fixed bound on whatever it writes. The bound here
 *  is only a failure ceiling. T236: `before` is required, so the old engine
 *  (still serving until the reload reaches the plugin) never matches. */
export async function goalRecovered(host: { client: unknown }, before: string, timeoutMs = 60000) {
  if (!before) throw new Error("goalRecovered needs the pre-reload engine id")
  return until(async () => {
    const engine = await goalEngine(host)
    return engine.id !== before && engine.recovered ? engine : undefined
  }, timeoutMs)
}

/** T234: reload the location and return once the new engine finished its
 *  startup recovery (see goalRecovered). T236: the pre-reload engine id must
 *  be readable (a silent `undefined` would let the old engine match), and
 *  `ready` (what the test needs from the new engine, e.g. a re-presented
 *  form) is awaited under the same ceiling instead of a bound of its own. */
export async function reloadRecovered(host: Awaited<ReturnType<typeof goalHost>>, timeoutMs?: number): Promise<{ id: string; recovered: boolean }>
export async function reloadRecovered<T>(host: Awaited<ReturnType<typeof goalHost>>, ready: () => Promise<T | undefined | false> | T | undefined | false, timeoutMs?: number): Promise<T>
export async function reloadRecovered(host: Awaited<ReturnType<typeof goalHost>>, readyOrTimeout?: number | (() => unknown), timeoutMs = 60000) {
  const ready = typeof readyOrTimeout === "function" ? readyOrTimeout : undefined
  const ceiling = typeof readyOrTimeout === "number" ? readyOrTimeout : timeoutMs
  const deadline = Date.now() + ceiling
  const before = await goalEngine(host).catch((error) => {
    throw new Error(`reloadRecovered: the pre-reload engine id cannot be read (${error}); without it the old engine could match`)
  })
  await host.client.location.reload()
  const engine = await goalRecovered(host, before.id, ceiling)
  return ready ? until(ready as () => Promise<unknown>, Math.max(1, deadline - Date.now())) : engine
}

/** T231: send `/goal <text>` and return the first notice matching `match`.
 *  Subscribing and sending at once loses a fast answer (validation replies in
 *  the same tick): `events.on` was still connecting, the notice is never
 *  redelivered, and the wait ran out. The "socket connection was closed"
 *  ECONNRESET in those logs was host.stop() killing the stream that the
 *  timed-out test never released, not a server restart. So the subscription is
 *  proven live first (liveNotices) and always released here. */
export async function commandNotice(host: Awaited<ReturnType<typeof goalHost>>, sessionID: string, text: string, match: RegExp, timeoutMs = 60000): Promise<string> {
  const live = await liveNotices(host, sessionID)
  try {
    await host.client.session.command({ sessionID, name: "goal", text } as any)
    return await until(async () => live.notices.find((n) => match.test(n)), timeoutMs).catch((error) => {
      throw new Error(`${error}; notices seen: ${JSON.stringify(live.notices)}`)
    })
  } finally {
    live.off()
  }
}

/** A location reload re-runs plugin setup; `reload()` resolves before the
 *  new surface exists, so callers wait for it before the next rpc call.
 *  T254: the old engine's surface answers too, so wait for the new engine's
 *  finished startup recovery (reloadRecovered), not only for an answer. */
export async function reloadHost(host: Awaited<ReturnType<typeof goalHost>>) {
  await reloadRecovered(host)
}

export async function newSession(host: Awaited<ReturnType<typeof goalHost>>) {
  const session: any = await host.client.session.create({ location: host.location, agent: "build", model: { providerID: "fixture", id: "test" } } as any)
  return session.id as string
}

/** T150: a run lives in the resolved store (honouring `.cleo/goal-store.json`)
 *  or, for a pre-flip goal, the legacy one. Tests read whichever holds the
 *  bytes instead of assuming a layout. */
function goalBases(host: Awaited<ReturnType<typeof goalHost>>, slug: string): string[] {
  const bases: string[] = []
  try {
    const config = JSON.parse(readFileSync(join(host.project, ".cleo", "goal-store.json"), "utf8")) as { goalsDir?: unknown }
    if (typeof config?.goalsDir === "string") bases.push(`${config.goalsDir.replace(/\/+$/, "")}/${slug}`)
  } catch {
    // no override file: the defaults below cover it
  }
  bases.push(`.cleo/goals/${slug}`, `.opencode/goals/${slug}`)
  return bases
}

export async function run(host: Awaited<ReturnType<typeof goalHost>>, slug = "demo") {
  for (const base of goalBases(host, slug)) {
    try {
      return JSON.parse(await host.readProject(`${base}/run.json`))
    } catch {
      // try the other store
    }
  }
  throw new Error(`no run.json for ${slug} in .cleo/goals or .opencode/goals`)
}

export async function ledger(host: Awaited<ReturnType<typeof goalHost>>, slug = "demo") {
  for (const base of goalBases(host, slug)) {
    let text: string
    try {
      text = await host.readProject(`${base}/ledger.jsonl`)
    } catch {
      continue // no ledger here: try the other store
    }
    // T254: the store appends whole lines, but a read can land mid-append
    // (seen in the 30x loop as a parse failure reported as "no ledger").
    // Complete lines parse strictly; an unterminated tail counts when it is
    // whole JSON, and only a torn tail's SyntaxError is ignored. T259: a
    // complete line that does not parse is a parse error naming the line,
    // never "no ledger.jsonl".
    const lines = text.split("\n")
    const tail = lines.pop() ?? ""
    const events: any[] = []
    lines.forEach((l, i) => {
      if (!l) return
      try {
        events.push(JSON.parse(l))
      } catch (error) {
        throw new Error(`${base}/ledger.jsonl line ${i + 1} does not parse: ${(error as Error).message}`)
      }
    })
    if (tail.trim()) {
      try {
        events.push(JSON.parse(tail))
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
      }
    }
    return events
  }
  throw new Error(`no ledger.jsonl for ${slug} in .cleo/goals or .opencode/goals`)
}

/** T240/T241: wait until the ledger holds the events `ready` looks for.
 *  T233 persists run.json BEFORE the ledger events that announce it, so a run
 *  state seen on disk (waitStatus, a new lock) can precede its events; a test
 *  that asserts on the ledger waits for the announce itself. Returns the
 *  ledger as read when `ready` held. */
export async function waitLedger(host: Awaited<ReturnType<typeof goalHost>>, slug: string, ready: (events: Awaited<ReturnType<typeof ledger>>) => boolean, timeoutMs = 30000) {
  return until(async () => {
    const events = await ledger(host, slug).catch(() => undefined)
    return events && ready(events) ? events : undefined
  }, timeoutMs, 100)
}

export async function waitStatus(host: Awaited<ReturnType<typeof goalHost>>, statuses: string[], timeoutMs = 60000, slug = "demo") {
  return until(async () => {
    const r = await run(host, slug).catch(() => undefined)
    return r && statuses.includes(r.status) ? r : undefined
  }, timeoutMs, 200)
}
