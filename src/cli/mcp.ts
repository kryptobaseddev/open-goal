// T405: `cleo-goal mcp` — a private stdio Model Context Protocol server so an agent on ANY harness
// (Kimi, Claude Code, Codex, Antigravity, OpenCode or an external driver) can call the CLEO Goal worker tools
// by name, against the project's .cleo/goals store. It exposes only the worker/read tools; owner acts
// (approve, reject, amend, pause, abort, resume, archive, launch consent) stay on the owner surfaces and the
// guarded CLEO CLI. Pure JSON-RPC over stdin/stdout, no dependencies, one line per message.
//
// T405 review: every mutating tool is bound to the harness session this process runs in (the same
// harnessSessionFromEnv + liveRun resolution as `ocg claim`/`ocg progress`, in src/cli/worker-session.ts),
// inputs are validated against the declared inputSchema, claim evidence is checked against the run's LOCKED
// contract, and initialize negotiates a protocol version the server actually supports.
import type { Store } from "../engine/store"
import { announceAfterWrite } from "../engine/store"
import { projectInventory, inventoryDigest } from "../engine/inventory"
import { account, atWork, isTerminal, modelCan, newestRun, type RunState } from "../engine/state"
import { endRest, recordClaim, recordProgress, reportBlocker, scheduleWait, type WorkerToolHost } from "../engine/worker-tools"
import { lockedContract, type ContractCache } from "../engine/locked-contract"
import { heldSteps } from "../engine/prerequisites"
import { resolveWorkerRun } from "./worker-session"

/** Protocol revisions this server implements. initialize echoes a requested revision only when it is listed here. */
export const MCP_SUPPORTED_PROTOCOL_VERSIONS = ["2024-11-05"] as const
export const MCP_PROTOCOL_VERSION = MCP_SUPPORTED_PROTOCOL_VERSIONS[0]
export const MCP_SERVER_NAME = "cleo-goal"

export type McpContext = {
  root: string
  store: Store
  version: string
  now?: () => number
  /** Environment of the harness process (defaults to process.env in the stdio entry); read for the harness session. */
  env?: Record<string, string | undefined>
  /** Test seam: the declared harness name; by default read from CLEO_HOOK_PROVIDER/ANTIGRAVITY_CONVERSATION_ID. */
  harness?: string
  /** Per-server cache of locked contracts. */
  contracts?: ContractCache
}

type Json = Record<string, unknown>
type Env = Record<string, string | undefined>

const contractsOf = (ctx: McpContext): ContractCache => (ctx.contracts ??= new Map())

const toolHost = (ctx: McpContext): WorkerToolHost => ({
  contractOf: (state) => lockedContract(ctx.store, contractsOf(ctx), state),
  held: (state, contract) => heldSteps(ctx.store, contract, state),
  persist(state, options) {
    account(atWork(state))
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
  endRest(state)
  state.blocker = undefined
  state.turnFacts.goalCalls += 1
  host.persist(state, { announce: [{ type: "unblocked", key, turn: state.turn }] })
  return `Blocker "${key}" cleared. The goal continues toward the outcome; no unblock turns will be scheduled unless a blocker is reported again.`
}

/** T405 review HIGH: resolve the calling harness session's own live goal; never write another session's goal by slug. */
function boundRun(ctx: McpContext, slug: string): RunState {
  const resolved = resolveWorkerRun(ctx.store, (ctx.env ?? process.env) as Env, { harness: ctx.harness, slug: slug.trim() })
  if (!resolved.ok) throw new Error(resolved.reason)
  return resolved.run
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
  const contract = archived
    ? (() => { try { return ctx.store.readContract(run.slug, { archived: true })?.contract } catch { return undefined } })()
    : (() => { try { return lockedContract(ctx.store, contractsOf(ctx), run) ?? ctx.store.readContract(run.slug)?.contract } catch { return undefined } })()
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

type PropertySchema = { type?: string; description?: string; enum?: string[]; minimum?: number; maximum?: number; additionalProperties?: PropertySchema }
type ToolDef = { name: string; description: string; inputSchema: { type: "object"; properties: Record<string, PropertySchema>; required: string[]; additionalProperties: false } }

/** The worker/read tools this server exposes. Owner acts are deliberately absent. */
export function mcpToolDefs(): ToolDef[] {
  const slug: PropertySchema = { type: "string", description: "Goal id (contract id / slug)" }
  const long = (name: string, description: string, properties: Record<string, PropertySchema>, required: string[]): ToolDef => ({
    name,
    description,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
  })
  return [
    long("goal_status", "Read a goal's status, criteria board, plan, progress, blocker and last verdict. For the live goal of this project omit slug, or name a finished/archived goal.", { slug: { ...slug, description: "Goal id; omit for the live goal" } }, []),
    long("goal_inventory", "List goals in this project as compact rows (live first, terminal/archived counted or listed with terminal:true).", { terminal: { type: "boolean", description: "Also list terminal/archived goals" } }, []),
    long("goal_progress", "Record a progress note (and optionally complete/activate a plan step) for the calling harness session's live goal. The next Stop counts it once; refused while verifying.", {
      slug, summary: { type: "string", description: "What changed (one line)" }, next: { type: "string", description: "The next concrete action" },
      step: { type: "string", description: "Plan step id, e.g. S1" }, step_done: { type: "boolean", description: "true when the step is finished" },
    }, ["slug", "summary"]),
    long("goal_claim", "Claim the calling harness session's live goal is complete with evidence for every essential criterion of its locked contract, then end your turn; the host runs the checks and the verifier.", {
      slug, summary: { type: "string", description: "What was done" },
      evidence: { type: "object", additionalProperties: { type: "string" }, description: "Criterion id → what you ran or inspected and what it showed" },
    }, ["slug", "summary", "evidence"]),
    long("goal_block", "Report a blocker on the calling harness session's live goal with a short stable key, what is missing and optional needs; call goal_unblock when it clears.", {
      slug, key: { type: "string", description: "Short stable key for this blocker" }, reason: { type: "string", description: "What is blocked and what is missing" },
      needs: { type: "string", enum: ["decision", "credential", "access", "external"] },
    }, ["slug", "key", "reason"]),
    long("goal_unblock", "Clear the calling harness session's live goal's reported blocker once it is resolved or worked around.", { slug }, ["slug"]),
    long("goal_wait", "Wait on an external process without polling: the next Stop/continuation resumes after the given seconds (10-3000).", {
      slug, seconds: { type: "number", minimum: 10, maximum: 3000 }, reason: { type: "string" },
    }, ["slug", "seconds", "reason"]),
  ]
}

const defOf = (name: string) => mcpToolDefs().find((t) => t.name === name)

/** T405 review MEDIUM: validate arguments against the tool's declared inputSchema before any write. */
export function validateMcpArgs(tool: ToolDef, args: Json): void {
  const props = tool.inputSchema.properties
  for (const key of Object.keys(args)) {
    if (!(key in props)) throw new Error(`unexpected argument "${key}" for ${tool.name}; allowed: ${Object.keys(props).join(", ") || "(none)"}`)
  }
  for (const key of tool.inputSchema.required) {
    if (!(key in args) || args[key] === undefined || args[key] === null) throw new Error(`missing required argument "${key}" for ${tool.name}`)
  }
  for (const [key, schema] of Object.entries(props)) {
    if (!(key in args) || args[key] === undefined) continue
    const value = args[key]
    if (schema.type === "string") {
      if (typeof value !== "string") throw new Error(`"${key}" must be a string`)
      if (!value.trim()) throw new Error(`"${key}" must be a non-empty string`)
      if (schema.enum && !schema.enum.includes(value)) throw new Error(`"${key}" must be one of: ${schema.enum.join(", ")}`)
    } else if (schema.type === "number") {
      if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`"${key}" must be a number`)
      if (schema.minimum !== undefined && value < schema.minimum) throw new Error(`"${key}" must be >= ${schema.minimum}`)
      if (schema.maximum !== undefined && value > schema.maximum) throw new Error(`"${key}" must be <= ${schema.maximum}`)
    } else if (schema.type === "boolean") {
      if (typeof value !== "boolean") throw new Error(`"${key}" must be a boolean`)
    } else if (schema.type === "object") {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`"${key}" must be an object`)
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (typeof v !== "string") throw new Error(`"${key}.${k}" must be a string`)
        if (!v.trim()) throw new Error(`"${key}.${k}" must be a non-empty string`)
      }
    }
  }
}

/** Run one worker tool call by name. Returns the text/object the agent reads; throws on a refused call. */
export async function callMcpTool(name: string, args: Json, ctx: McpContext): Promise<unknown> {
  const tool = defOf(name)
  if (!tool) throw new Error(`unknown tool "${name}"; this server exposes only: ${mcpToolDefs().map((t) => t.name).join(", ")} (owner acts stay on the owner surfaces)`)
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("arguments must be an object")
  validateMcpArgs(tool, args)
  const host = toolHost(ctx)
  switch (name) {
    case "goal_status":
      return statusOf(ctx, args.slug)
    case "goal_inventory": {
      const digest = inventoryDigest(projectInventory(ctx.store), { includeTerminal: args.terminal === true })
      return digest
    }
    case "goal_progress": {
      const run = boundRun(ctx, args.slug as string)
      const refusal = modelCan(run, "progress") ?? (run.status === "verifying" ? "the goal is verifying; wait for its verdict" : undefined)
      if (refusal) throw new Error(refusal)
      return recordProgress(host, run, {
        note: String(args.summary ?? ""), ...(args.next ? { next: String(args.next) } : {}),
        ...(args.step ? { step: String(args.step), ...(args.step_done !== undefined ? { step_done: Boolean(args.step_done) } : {}) } : {}),
      })
    }
    case "goal_claim": {
      const run = boundRun(ctx, args.slug as string)
      const refusal = modelCan(run, "claim") ?? (run.status === "verifying" ? "the goal is verifying; wait for its verdict" : undefined)
      if (refusal) throw new Error(refusal)
      // T405 review LOW: evidence is checked against the run's LOCKED contract, not whatever goal.yaml says now.
      if (!lockedContract(ctx.store, contractsOf(ctx), run)) throw new Error(`the locked contract for goal "${run.slug}" cannot be read; nothing was claimed`)
      return recordClaim(host, run, { summary: String(args.summary ?? ""), evidence: args.evidence ?? {} })
    }
    case "goal_block": {
      const run = boundRun(ctx, args.slug as string)
      const refusal = modelCan(run, "block")
      if (refusal) throw new Error(refusal)
      return reportBlocker(host, run, { key: String(args.key ?? ""), reason: String(args.reason ?? ""), ...(args.needs ? { needs: String(args.needs) } : {}) })
    }
    case "goal_unblock": {
      const run = boundRun(ctx, args.slug as string)
      const refusal = modelCan(run, "block")
      if (refusal) throw new Error(refusal)
      return clearBlocker(host, run)
    }
    case "goal_wait": {
      const run = boundRun(ctx, args.slug as string)
      const refusal = modelCan(run, "wait")
      if (refusal) throw new Error(refusal)
      return scheduleWait(host, run, { seconds: args.seconds, reason: String(args.reason ?? "") })
    }
    default:
      throw new Error(`unknown tool "${name}"`)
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
    case "initialize": {
      // T405 review LOW: agree on a revision this server supports; never echo one it does not implement.
      const requested = message.params?.protocolVersion
      const protocolVersion = typeof requested === "string" && (MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested) ? requested : MCP_PROTOCOL_VERSION
      return reply({
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: MCP_SERVER_NAME, version: ctx.version },
      })
    }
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
