// The host surface of the in-process engine: every call src/server/app.ts makes on the harness it runs in, in groups named for the
// capability each one serves (docs/research/multi-harness-surface.md, section 4). The engine holds this surface and never the
// plugin context: src/server/index.ts alone receives that context and hands it to opencodeHost() below.
//
// A group that serves a declared capability (a key of HarnessCapabilities in src/engine/harness.ts) is null when the surface was
// built for a harness that declares none of it, so a harness without forms has no form to call. GoalApp's constructor refuses an
// adapter that declares a capability whose group is null (requireCapabilityGroups). A group no capability names is always there.
// Every member forwards to the host call the engine made before, when the engine makes it, with the arguments it passed.

import type { Plugin } from "@opencode/plugin" // a type only: the plugin loads with no dependency installed
import { OPENCODE_CAPABILITIES, type HarnessAdapter, type HarnessCapabilities } from "../engine/harness"

/** What the host hands back for something the engine registered; dispose() retires it. */
export type HostRegistration = { dispose: () => Promise<void> | void }

/** The engine edits the host's own editor in place; its shape is the host's, as before. */
type EditorCallback = (editor: any) => void

// ───────────────────────────── no capability is declared for these

/** Transcript rows the engine writes for the owner (`synthetic` with `resume: false`). The design's table calls this `notices`. */
export type NoticesHost = { synthetic(input: any): Promise<any> }

/**
 * Session info: where a session is, who spawned it, its model and whether it is live, and the owner's chat as the host holds it.
 * The design's table calls it `session info`. `transcript` is a harness transcript a Stop payload names, which OpenCode does not
 * read, so `context` here is not that capability.
 */
export type SessionHost = {
  get(input: any): Promise<any>
  context(input: any): Promise<any>
  /** The host's session list. The 2.0.22 typed API has none, so the member is present only where the host has it. */
  list?(input: any): Promise<any>
}

/** Ending a turn the host resumes at once. The design's table calls it `interrupt`: OpenCode uses it to let an owner's admitted chat through a held form. */
export type InterruptHost = { interrupt(input: any): Promise<any> }

/** The location's default model. */
export type ModelHost = { default(): Promise<any> }

/** A hot reload of a registered surface; a member is absent where the host has no reload for it. */
export type ReloadHost = {
  tool: { reload?(): Promise<void> }
  command: { reload?(): Promise<void> }
  skill: { reload?(): Promise<void> }
  agent: { reload?(): Promise<void> }
}

/** What this server is, for the run's provenance record. */
export type ProvenanceHost = {
  plugin: { list(input: any): Promise<any> }
  app: { readonly version: string }
}

/** The write-goal skill. */
export type SkillsHost = { transform(callback: EditorCallback): Promise<HostRegistration> }

/** The typed `/goal` command. */
export type CommandsHost = { transform(callback: EditorCallback): Promise<HostRegistration> }

/** The hooks the engine registers: the write guard, the contract injection and the chat intent (the design's table). */
export type HooksHost = {
  session: { hook(name: string, callback: (event: any) => any): Promise<HostRegistration> }
  tool: { hook(name: string, callback: (event: any) => any): Promise<HostRegistration> }
}

// ───────────────────────────── a declared capability backs each of these

/** events: the live stream of host events. */
export type EventsHost = { subscribe(input: any): AsyncIterable<any> }

/** continuation: how the host keeps the agent working once a turn has ended. */
export type ContinuationHost = { synthetic(input: any): Promise<any>; prompt(input: any): Promise<any> }

/** A model turn the engine starts in a session: a decision ask through the question tool, a draft revision, decompose, start-next, `/goal new`, the owner's intent. It serves `continuation`, the host's session prompt, and carries the `forms` question-tool path where no native form is offered. */
export type PromptHost = { prompt(input: any): Promise<any> }

/** start: a session the host opens for a goal. */
export type StartHost = { create(input: any): Promise<any> }

/** forms: the host's native owner form. No server build is promised every member, so each is optional. */
export type FormHost = {
  create?(input: any): Promise<any>
  get?(input: any): Promise<any>
  cancel?(input: any): Promise<any>
}

/** verifier: the independent verifier as a child session. */
export type VerifierHost = {
  create(input: any): Promise<any>
  prompt(input: any): Promise<any>
  wait(input: any): Promise<any>
  context(input: any): Promise<any>
  interrupt(input: any): Promise<any>
  remove(input: any): Promise<any>
}

/** tools: the agent-callable goal tools and the verifier agent. */
export type ToolsHost = {
  tool: { transform(callback: EditorCallback): Promise<HostRegistration> }
  agent: { transform(callback: EditorCallback): Promise<HostRegistration> }
}

/** tui: the in-process UI surface. Without its RPC the server still runs goals and the TUI shows nothing. */
export type TuiHost = { rpc: { register(definition: any, handlers: any): Promise<any> } }

export type HostSurface = {
  /** Where this engine serves. No capability is declared for it. */
  readonly location: { readonly directory: string }
  /** The plugin's configured options, merged over the engine's defaults. No capability is declared for them. */
  readonly options: Readonly<Record<string, any>>
  /** No capability is declared for it. */
  readonly notices: NoticesHost
  /** No capability is declared for it. */
  readonly session: SessionHost
  /** No capability is declared for it. */
  readonly interrupt: InterruptHost
  /** No capability is declared for it. */
  readonly model: ModelHost
  /** No capability is declared for it. */
  readonly reload: ReloadHost
  /** No capability is declared for it. */
  readonly provenance: ProvenanceHost
  /** No capability is declared for it. */
  readonly skills: SkillsHost
  /** No capability is declared for it. */
  readonly commands: CommandsHost
  /** No capability is declared for it. */
  readonly hooks: HooksHost
  /** Serves `events`. */
  readonly events: EventsHost | null
  /** Serves `continuation`. */
  readonly continuation: ContinuationHost | null
  /** Serves `continuation` (and the question-tool path of `forms`). */
  readonly prompts: PromptHost | null
  /** Serves `start`. */
  readonly start: StartHost | null
  /** Serves `forms`. */
  readonly forms: FormHost | null
  /** Serves `verifier`. */
  readonly verifier: VerifierHost | null
  /** Serves `tools`. */
  readonly tools: ToolsHost | null
  /** Serves `tui`. */
  readonly tui: TuiHost | null
}

/** The groups a declared capability backs: the nullable ones. */
export type CapabilityGroup = { [K in keyof HostSurface]: null extends HostSurface[K] ? K : never }[keyof HostSurface]

/**
 * Which group serves which declared capability. `transcript`, `version` and `humanApproval` have no group of their own: the
 * in-process engine reads no harness transcript (`session.context` is session info), the provenance record reads the server
 * directly, and the owner's approval reaches the engine through the forms, the typed commands and the RPC, not a host call.
 */
export const CAPABILITY_GROUPS: ReadonlyArray<readonly [group: CapabilityGroup, capability: keyof HarnessCapabilities]> = [
  ["events", "events"],
  ["continuation", "continuation"],
  ["prompts", "continuation"],
  ["start", "start"],
  ["forms", "forms"],
  ["verifier", "verifier"],
  ["tools", "tools"],
  ["tui", "tui"],
]

/** Refuse, naming the capability, an adapter that declares a capability the host surface it is handed has no group for. */
export function requireCapabilityGroups(adapter: HarnessAdapter, host: HostSurface): void {
  for (const [group, capability] of CAPABILITY_GROUPS)
    if (adapter.capabilities[capability] && host[group] === null)
      throw new Error(`The ${adapter.name} harness declares the capability "${capability}", but the host surface it was handed has no "${group}" group to serve it.`)
}

/** The host surface of the OpenCode plugin context, for the adapter that declares OPENCODE_CAPABILITIES. */
export function opencodeHost(ctx: Plugin.Context): HostSurface {
  const declared = OPENCODE_CAPABILITIES
  // The form API and the session list are not in the context's 2.0.22 types; each is read as the engine reads it.
  const session = () => ctx.session as any
  // A member the engine calls through `?.` or a typeof check is present only where the host has it, so that check stays honest.
  const reload = (domain: "tool" | "command" | "skill" | "agent") => {
    const host = ctx[domain] as any
    return typeof host?.reload === "function" ? { reload: () => host.reload() } : {}
  }
  const list = session().list
  return {
    location: ctx.location,
    options: ctx.options,
    notices: { synthetic: (input) => ctx.session.synthetic(input) },
    session: {
      get: (input) => ctx.session.get(input),
      context: (input) => ctx.session.context(input),
      ...(typeof list === "function" ? { list: (input: any) => list.call(ctx.session, input) } : {}),
    },
    interrupt: { interrupt: (input) => ctx.session.interrupt(input) },
    model: { default: () => ctx.model.default() },
    reload: { tool: reload("tool"), command: reload("command"), skill: reload("skill"), agent: reload("agent") },
    provenance: {
      plugin: { list: (input) => ctx.plugin.list(input) },
      get app() { return { version: ctx.app.version } },
    },
    skills: { transform: (callback) => ctx.skill.transform(callback) },
    commands: { transform: (callback) => ctx.command.transform(callback) },
    hooks: {
      session: { hook: (name, callback) => ctx.session.hook(name as any, callback as any) },
      tool: { hook: (name, callback) => ctx.tool.hook(name as any, callback as any) },
    },
    events: declared.events ? { subscribe: (input) => ctx.event.subscribe(input) } : null,
    continuation: declared.continuation ? { synthetic: (input) => ctx.session.synthetic(input), prompt: (input) => ctx.session.prompt(input) } : null,
    prompts: declared.continuation ? { prompt: (input) => ctx.session.prompt(input) } : null,
    start: declared.start ? { create: (input) => ctx.session.create(input) } : null,
    get forms(): FormHost | null {
      // The form API is the host's own object, read when the engine uses it; no server build is promised every member.
      return declared.forms ? (session().form ?? {}) : null
    },
    verifier: declared.verifier
      ? {
          create: (input) => ctx.session.create(input),
          prompt: (input) => ctx.session.prompt(input),
          wait: (input) => ctx.session.wait(input),
          context: (input) => ctx.session.context(input),
          interrupt: (input) => ctx.session.interrupt(input),
          remove: (input) => ctx.session.remove(input),
        }
      : null,
    tools: declared.tools
      ? {
          tool: { transform: (callback) => ctx.tool.transform(callback) },
          agent: { transform: (callback) => ctx.agent.transform(callback) },
        }
      : null,
    tui: declared.tui ? { rpc: { register: (definition, handlers) => (ctx.rpc as any).register(definition, handlers) } } : null,
  }
}
