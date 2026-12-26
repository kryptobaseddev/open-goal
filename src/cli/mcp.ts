// T405: `cleo-goal mcp` — a private stdio Model Context Protocol server so an agent on ANY harness
// (Kimi, Claude Code, Codex, Antigravity, OpenCode or an external driver) can call the CLEO Goal worker tools
// by name, against the project's .cleo/goals store. It exposes only the worker/read tools; owner acts
// (approve, reject, amend, pause, abort, resume, archive, launch consent) stay on the owner surfaces and the
// guarded CLEO CLI. Pure JSON-RPC over stdin/stdout, no dependencies, one line per message.
import type { Store } from "../engine/store"
import { announceAfterWrite } from "../engine/store"
import { projectInventory, inventoryDigest } from "../engine/inventory"
import { isTerminal, modelCan, newestRun, type RunState } from "../engine/state"
import { recordClaim, recordProgress, reportBlocker, scheduleWait, type WorkerToolHost } from "../engine/worker-tools"

export const MCP_PROTOCOL_VERSION = "2024-11-05"
export const MCP_SERVER_NAME = "cleo-goal"

export type McpContext = { root: string; store: Store; version: string; now?: () => number }

type Json = Record<string, unknown>

const toolHost = (ctx: McpContext): WorkerToolHost => ({
  contractOf: (state) => ctx.store.readContract(state.slug)?.contract,
  persist(state, options) {
    state.updatedAt = Date.now()
    const outcome = ctx.store.writeRun(state)
    announceAfterWrite((event) => ctx.store.ledger(state.slug, event as any), outcome.written, options?.announce as any)
    return outcome
  },
  notice: () => {},
  blockerRepeats: 3,
})

/** Clear the reported blocker (T405 keeps this server independent of the T407 helper; same journal line). */
function clearBlocker(host: WorkerToolHost, state: RunState) {
  if (!state.blocker) return "No blocker was recorded on this goal; nothing to clear."
  const key = state.blocker.key
  state.blocker = undefined
  state.turnFacts.goalCalls += 1
  host.persist(state, { announce: [{ type: "unblocked", key, turn: state.turn }] })
  return `Blocker "${key}" cleared. The goal continues toward the outcome; no unblock turns will be scheduled unless a blocker is reported again.`
}

function liveRun(ctx: McpContext, slug: unknown): RunState {
  if (typeof slug !== "string" || !slug.trim()) throw new Error("slug is required: the goal id from the contract or goal_inventory")
  const id = slug.trim()
  let run: RunState | undefined
  try { run = ctx.store.readRun(id) } catch { run = undefined }
  if (!run) throw new Error(`no live goal "${id}" here (${ctx.store.roots.goalsRel}); call goal_inventory`)
  if (isTerminal(run.status)) throw new Error(`goal "${id}" is ${run.status}; no worker action applies`)
  return run
}

function statusOf(ctx: McpContext, slug: unknown) {
  if (slug !== undefined && (typeof slug !== "string" || !slug.trim())) throw new Error("slug must be a non-empty string when given")
  const id = typeof slug === "string" ? slug.trim() : undefined
  let run: RunState | undefined
  if (id) {
    try { run = ctx.store.readRun(id) } catch { run = undefined }
    run ??= ctx.store.readRun(id, { archived: true })
    if (!run) throw new Error(`no goal "${id}" in ${ctx.store.roots.goalsRel} or its archive`)
  } else {
    const live = ctx.store.slugs().flatMap((s) => { try { const r = ctx.store.readRun(s); return r ? [r] : [] } catch { return [] } })
    run = newestRun(live)
    if (!run) throw new Error("no live goal here; pass a slug to read a finished or archived goal")
  }
  const archived = !ctx.store.slugs().includes(run.slug)
  const contract = (() => { try { return ctx.store.readContract(run.slug, { archived })?.contract } catch { return undefined } })()
  const criteria = contract
    ? [...contract.criteria, ...contract.invariants].map((c) => ({
        id: c.id, statement: c.statement, essential: c.essential, invariant: !contract.criteria.includes(c), kind: c.check.kind,
        status: run.criteria[c.id]?.status ?? "unknown", ...(run.criteria[c.id]?.by ? { by: run.criteria[c.id]!.by } : {}),
      }))
    : Object.entries(run.criteria).map(([id, s]) => ({ id, status: s.status, ...(s.by ? { by: s.by } : {}) }))
  return {
    slug: run.slug, title: run.title, status: run.status, ...(run.reason ? { reason: run.reason } : {}),
    runId: run.runId, turn: run.turn, archived, harness: run.harness ?? null,
    progress: run.progress ?? null, blocker: run.blocker ?? null, verdict: run.verdict ?? null,
    criteria, steps: contract ? contract.plan.map((s) => ({ id: s.id, title: s.title, status: run.steps[s.id] ?? "pending" })) : null,
  }
}

/** The worker/read tools this server exposes. Owner acts are deliberately absent. */
export function mcpToolDefs() {
  const slug = { type: "string", description: "Goal id (contract id / slug)" }
  return [
    long("goal_status", "Read a goal's status, criteria board, plan, progress, blocker and last verdict. For the live goal of this project omit slug, or name a finished/archived goal.", { slug: { ...slug, description: "Goal id; omit for the live goal" } }, []),
    long("goal_inventory", "List goals in this project as compact rows (live first, terminal/archived counted or listed with terminal:true).", { terminal: { type: "boolean", description: "Also list terminal/archived goals" } }, []),
    long("goal_progress", "Record a progress note (and optionally complete/activate a plan step) for a live goal. The next Stop counts it once.", {
      slug, summary: { type: "string", description: "What changed (one line)" }, next: { type: "string", description: "The next concrete action" },
      step: { type: "string", description: "Plan step id, e.g. S1" }, step_done: { type: "boolean", description: "true when the step is finished" },
    }, ["slug", "summary"]),
    long("goal_claim", "Claim the goal is complete with evidence for every essential criterion, then end your turn; the host runs the checks and the verifier.", {
      slug, summary: { type: "string", description: "What was done" },
      evidence: { type: "object", additionalProperties: { type: "string" }, description: "Criterion id → what you ran or inspected and what it showed" },
    }, ["slug", "summary", "evidence"]),
    long("goal_block", "Report a blocker; the goal stays live (the host schedules unblock turns and asks the lead/peers for help). Call goal_unblock when it clears.", {
      slug, key: { type: "string", description: "Short stable key for this blocker" }, reason: { type: "string", description: "What is blocked and what is missing" },
      needs: { type: "string", enum: ["decision", "credential", "access", "external"] },
    }, ["slug", "key", "reason"]),
    long("goal_unblock", "Clear the live goal's reported blocker once it is resolved or worked around.", { slug }, ["slug"]),
    long("goal_wait", "Wait on an external process without polling: the next Stop/continuation resumes after the given seconds.", {
      slug, seconds: { type: "number", minimum: 10, maximum: 3000 }, reason: { type: "string" },
    }, ["slug", "seconds", "reason"]),
  ]
}

const long = (name: string, description: string, properties: Json, required: string[]) => ({
  name,
  description,
  inputSchema: { type: "object", properties, required, additionalProperties: false },
})

/** Run one worker tool call by name. Returns the text/object the agent reads; throws on a refused call. */
export async function callMcpTool(name: string, args: Json, ctx: McpContext): Promise<unknown> {
  const host = toolHost(ctx)
  switch (name) {
    case "goal_status":
      return statusOf(ctx, args.slug)
    case "goal_inventory": {
      const digest = inventoryDigest(projectInventory(ctx.store), { includeTerminal: args.terminal === true })
      return digest
    }
    case "goal_progress": {
      const run = liveRun(ctx, args.slug)
      const refusal = modelCan(run, "progress") ?? (run.status === "verifying" ? "the goal is verifying; wait for its verdict" : undefined)
      if (refusal) throw new Error(refusal)
      return recordProgress(host, run, {
        note: String(args.summary ?? ""), ...(args.next ? { next: String(args.next) } : {}),
        ...(args.step ? { step: String(args.step), ...(args.step_done !== undefined ? { step_done: Boolean(args.step_done) } : {}) } : {}),
      })
    }
    case "goal_claim": {
      const run = liveRun(ctx, args.slug)
      const refusal = modelCan(run, "claim") ?? (run.status === "verifying" ? "the goal is verifying; wait for its verdict" : undefined)
      if (refusal) throw new Error(refusal)
      return recordClaim(host, run, { summary: String(args.summary ?? ""), evidence: args.evidence ?? {} })
    }
    case "goal_block": {
      const run = liveRun(ctx, args.slug)
      const refusal = modelCan(run, "block")
      if (refusal) throw new Error(refusal)
      return reportBlocker(host, run, { key: String(args.key ?? ""), reason: String(args.reason ?? ""), ...(args.needs ? { needs: String(args.needs) } : {}) })
    }
    case "goal_unblock": {
      const run = liveRun(ctx, args.slug)
      const refusal = modelCan(run, "block")
      if (refusal) throw new Error(refusal)
      return clearBlocker(host, run)
    }
    case "goal_wait": {
      const run = liveRun(ctx, args.slug)
      const refusal = modelCan(run, "wait")
      if (refusal) throw new Error(refusal)
      return scheduleWait(host, run, { seconds: args.seconds, reason: String(args.reason ?? "") })
    }
    default:
      throw new Error(`unknown tool "${name}"; this server exposes only: ${mcpToolDefs().map((t) => t.name).join(", ")} (owner acts stay on the owner surfaces)`)
  }
}

/** Handle one JSON-RPC message; undefined for notifications. Exported for tests. */
export async function handleMcpMessage(message: any, ctx: McpContext): Promise<Json | undefined> {
  if (!message || typeof message !== "object" || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    if (message && typeof message === "object" && "id" in message) return { jsonrpc: "2.0", id: message.id ?? null, error: { code: -32600, message: "Invalid Request" } }
    return undefined
  }
  const id = message.id
  const reply = (result: unknown) => (id === undefined ? undefined : { jsonrpc: "2.0", id, result })
  const fail = (code: number, text: string) => (id === undefined ? undefined : { jsonrpc: "2.0", id, error: { code, message: text } })
  switch (message.method) {
    case "initialize":
      return reply({
        protocolVersion: typeof message.params?.protocolVersion === "string" ? message.params.protocolVersion : MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: MCP_SERVER_NAME, version: ctx.version },
      })
    case "notifications/initialized":
    case "notifications/cancelled":
      return undefined
    case "ping":
      return reply({})
    case "tools/list":
      return reply({ tools: mcpToolDefs() })
    case "tools/call": {
      const name = message.params?.name
      if (typeof name !== "string") return fail(-32602, "tools/call needs params.name")
      const args = message.params?.arguments && typeof message.params.arguments === "object" && !Array.isArray(message.params.arguments) ? message.params.arguments : {}
      try {
        const out = await callMcpTool(name, args, ctx)
        return reply({ content: [{ type: "text", text: typeof out === "string" ? out : JSON.stringify(out) }] })
      } catch (error) {
        return reply({ content: [{ type: "text", text: String((error as Error)?.message ?? error) }], isError: true })
      }
    }
    default:
      return fail(-32601, `Method not found: ${message.method}`)
  }
}

/** Serve MCP over a line-delimited stdio stream until input closes. Nothing but JSON-RPC lines goes to stdout. */
export async function runMcpStdio(ctx: McpContext, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<void> {
  const write = (msg: Json) => { output.write(`${JSON.stringify(msg)}\n`) }
  let buffer = ""
  const handle = async (line: string) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let message: any
    try { message = JSON.parse(trimmed) } catch { write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); return }
    const response = await handleMcpMessage(message, ctx)
    if (response) write(response)
  }
  for await (const chunk of input) {
    buffer += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8")
    let at: number
    while ((at = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, at)
      buffer = buffer.slice(at + 1)
      await handle(line)
    }
  }
  if (buffer.trim()) await handle(buffer)
}
