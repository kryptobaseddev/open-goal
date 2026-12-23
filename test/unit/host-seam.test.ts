import { describe, expect, test } from "bun:test"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GoalApp } from "../../src/server/app"
import { CAPABILITY_GROUPS, opencodeHost, type HostSurface } from "../../src/server/host"
import { OPENCODE_ADAPTER, tickAdapter } from "../../src/engine/harness"
import { listHostSessions } from "../../src/engine/authority"
import { fakeHost } from "./fake-host"

// T210 AC3: "app.ts this.ctx calls that need a capability go through the HarnessAdapter (grep-checked in a test)".
// The engine holds a host surface (src/server/host.ts) and never the plugin context: every host call it makes goes through a
// group of that surface, named for the capability it serves. These tests read the source and fail with the list of lines that
// break that, so a new `this.ctx`, a context handed to another module or a context imported as a value cannot land unnoticed.

// T214: an engine built here would witness lineage to a file under the real HOME. Never the real one from a test.
process.env.OCGOAL_LINEAGE ??= join(mkdtempSync(join(tmpdir(), "ocgoal-host-seam-")), "lineage.json")

const serverDir = join(import.meta.dir, "..", "..", "src", "server")
const read = (relative: string) => readFileSync(join(serverDir, relative), "utf8")

/** Every source file under src/server. */
function serverFiles(directory = serverDir): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return serverFiles(path)
    return /\.(?:ts|tsx|js|mjs|cjs)$/.test(entry.name) ? [path] : []
  })
}

/** `file:line: text` for each line that matches: what a failure lists. */
const listing = (file: string, text: string, matches: (line: string) => boolean) =>
  text.split("\n").flatMap((line, index) => (matches(line) ? [`${file}:${index + 1}: ${line.trim()}`] : []))

/** The code of a file, its comment lines dropped: prose may still name what the code may not do. */
const code = (text: string) =>
  text
    .split("\n")
    .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
    .join("\n")

const lineAt = (text: string, index: number) => text.slice(0, index).split("\n").length

/**
 * The statements that bring the plugin package in as a value: any import or re-export of it other than `import type`
 * (`export type`), a dynamic import, or a require. A type-only import is allowed anywhere.
 */
function runtimeImports(text: string): string[] {
  const found: string[] = []
  for (const match of text.matchAll(/^[ \t]*(?:import|export)\s+([^"'`]*?)\s*from\s*["']@opencode\/plugin[^"']*["']/gm))
    if (!/^type\b/.test(match[1]!)) found.push(`${lineAt(text, match.index)}: ${match[0].trim()}`)
  for (const match of text.matchAll(/^[ \t]*import\s*["']@opencode\/plugin[^"']*["']|(?:import|require)\s*\(\s*["']@opencode\/plugin[^"']*["']/gm))
    found.push(`${lineAt(text, match.index)}: ${match[0].trim()}`)
  return found
}

/** A constructor parameter, or a class field, through which a module could be handed the plugin context: one named `ctx`, or typed as the context. */
function contextReceivers(text: string): string[] {
  const source = code(text)
  const found: string[] = []
  for (const match of source.matchAll(/\bconstructor\s*\(([^)]*)\)/g)) {
    const parameters = match[1]!
    if (/\bctx\b/.test(parameters) || /:\s*(?:Plugin\.)?Context\b/.test(parameters)) found.push(`constructor(${parameters.trim()})`)
  }
  const field = /(?:^|[{;\n])[ \t]*((?:(?:private|readonly|public|protected|static)\s+)+ctx[ \t]*[:=])/g
  return found.concat([...source.matchAll(field)].map((match) => match[1]!))
}

/** A value typed as the plugin context: how a file could be handed one. */
const contextTyped = (line: string) => /:\s*(?:Plugin\.)?Context\b/.test(line)

describe("the engine holds a host surface, never the plugin context (T210 AC3)", () => {
  const app = read("app.ts")

  test("(a) src/server/app.ts has no `this.ctx`, no `ctx` constructor parameter or field, and no import of the plugin context at all", () => {
    const offenders = [
      ...listing("app.ts", app, (line) => /this\.ctx\b/.test(line)),
      ...listing("app.ts", app, (line) => /@opencode\/plugin/.test(line)),
      ...contextReceivers(app).map((receiver) => `app.ts: ${receiver}`),
      ...runtimeImports(app).map((line) => `app.ts:${line}`),
    ]
    expect(offenders, "every line of app.ts that reaches the plugin context").toEqual([])
    // What replaced them: every host call goes through a group of the host surface the engine was handed.
    expect(app).toContain('import { requireCapabilityGroups, type HostSurface } from "./host"')
    expect(app).toContain("constructor(readonly adapter: HarnessAdapter, private host: HostSurface)")
    expect(app.split("this.host.").length - 1).toBeGreaterThan(60)
  })

  test("(a) the detectors see what they exist for, and ignore comments (they are not vacuous)", () => {
    const before = [
      "constructor(private ctx: Context, readonly adapter: HarnessAdapter = OPENCODE_ADAPTER) {",
      "    this.root = ctx.location.directory",
      "    await this.ctx.session.get({ sessionID } as any)",
      "",
    ].join("\n")
    expect(listing("app.ts", before, (line) => /this\.ctx\b/.test(line))).toEqual(["app.ts:3: await this.ctx.session.get({ sessionID } as any)"])
    expect(listing("app.ts", "// this.ctx.session.get({ sessionID })", (line) => /this\.ctx\b/.test(line))).toEqual(["app.ts:1: // this.ctx.session.get({ sessionID })"])
    expect(contextReceivers(before)).toEqual(["constructor(private ctx: Context, readonly adapter: HarnessAdapter = OPENCODE_ADAPTER)"])
    expect(contextReceivers("constructor(readonly adapter: HarnessAdapter, private host: HostSurface) {}")).toEqual([])
    expect(contextReceivers("constructor(private surface: Plugin.Context) {}")).toEqual(["constructor(private surface: Plugin.Context)"])
    expect(contextReceivers("constructor(surface: Context) {}")).toEqual(["constructor(surface: Context)"])
    expect(contextReceivers("class A { private ctx = {} }")).toEqual(["private ctx ="])
    expect(contextReceivers("class A {\n  private ctx: Context\n  private host = {}\n}")).toEqual(["private ctx:"])
    expect(contextReceivers("class A { private host = {} }")).toEqual([])
    // A comment may still name the context; code may not.
    expect(contextReceivers("// constructor(private ctx: Context) {}\n// private ctx = {}")).toEqual([])
    expect(contextReceivers("const ctx = 1")).toEqual([])
    expect(contextTyped("setup(ctx: Plugin.Context) {")).toBe(true)
    expect(contextTyped("export function opencodeHost(ctx: Plugin.Context): HostSurface {")).toBe(true)
    expect(contextTyped("readonly options: Readonly<Record<string, any>>")).toBe(false)
  })

  test("(a) a runtime import of the plugin package is told from a type-only one", () => {
    const runtime = [
      'import { Plugin } from "@opencode/plugin"',
      'import Plugin from "@opencode/plugin"',
      'import "@opencode/plugin"',
      'import { type Plugin } from "@opencode/plugin"',
      'import {\n  Plugin,\n} from "@opencode/plugin/tui"',
      'export * from "@opencode/plugin"',
      'export { Plugin } from "@opencode/plugin"',
      'const plugin = await import("@opencode/plugin")',
      'const plugin = require("@opencode/plugin")',
    ]
    for (const source of runtime) expect(runtimeImports(source), source).toHaveLength(1)
    const typeOnly = [
      'import type { Plugin } from "@opencode/plugin"',
      'import type { Plugin } from "@opencode/plugin/tui"',
      'export type { Plugin } from "@opencode/plugin"',
      'import type { Something } from "./elsewhere"\nimport type { Plugin } from "@opencode/plugin"',
      'import { x } from "./y"\nimport type { Plugin } from "@opencode/plugin"',
    ]
    for (const source of typeOnly) expect(runtimeImports(source), source).toEqual([])
    expect(runtimeImports('import { x } from "./y"\nconst y = 1')).toEqual([])
    expect(runtimeImports('import type { Plugin } from "@opencode/plugin"\nimport { Plugin } from "@opencode/plugin"')).toEqual(['2: import { Plugin } from "@opencode/plugin"'])
  })

  test("(b) under src/server the plugin context is received in the entry and handed to one factory: nowhere else is it imported as a value or typed as a received value", () => {
    const files = serverFiles()
    expect(files.map((path) => path.slice(serverDir.length + 1))).toEqual(expect.arrayContaining(["index.ts", "host.ts", "app.ts"]))
    const offenders = files.flatMap((path) => {
      const file = path.slice(serverDir.length + 1)
      const text = readFileSync(path, "utf8")
      if (file === "index.ts" || file === "host.ts") return runtimeImports(text).map((line) => `${file}:${line}`)
      return [...runtimeImports(text).map((line) => `${file}:${line}`), ...listing(file, text, contextTyped)]
    })
    expect(offenders, "every other place under src/server that could hold the plugin context").toEqual([])
    // The entry OpenCode calls receives the context; the factory is the one other receiver, and the entry is its only caller.
    expect(code(read("index.ts")).split("\n").filter(contextTyped)).toEqual(["  setup(ctx: Plugin.Context) {"])
    expect(code(read("host.ts")).split("\n").filter(contextTyped)).toEqual(["export function opencodeHost(ctx: Plugin.Context): HostSurface {"])
    const callers = files.filter((path) => /(^|[^.\w])opencodeHost\s*\(/.test(code(readFileSync(path, "utf8")).replace("export function opencodeHost(", "")))
    expect(callers.map((path) => path.slice(serverDir.length + 1))).toEqual(["index.ts"])
    expect(read("index.ts")).toContain("new GoalApp(OPENCODE_ADAPTER, opencodeHost(ctx))")
  })
})

/** A plugin context whose every member records the call it got, on which object, and settles with its own name. */
function recordingContext(extra: Record<string, unknown> = {}) {
  const calls: Array<{ name: string; self: unknown; args: unknown[] }> = []
  const member = (name: string) =>
    function (this: unknown, ...args: unknown[]) {
      calls.push({ name, self: this, args })
      return Promise.resolve(`${name} settled`)
    }
  const session = {
    get: member("session.get"),
    context: member("session.context"),
    create: member("session.create"),
    prompt: member("session.prompt"),
    synthetic: member("session.synthetic"),
    interrupt: member("session.interrupt"),
    remove: member("session.remove"),
    wait: member("session.wait"),
    hook: member("session.hook"),
    form: { create: member("form.create"), get: member("form.get"), cancel: member("form.cancel") },
  }
  const ctx = {
    location: { directory: "/project" },
    options: { cooldownMs: 1 },
    session,
    event: { subscribe: member("event.subscribe") },
    tool: { transform: member("tool.transform"), hook: member("tool.hook"), reload: member("tool.reload") },
    agent: { transform: member("agent.transform"), reload: member("agent.reload") },
    skill: { transform: member("skill.transform"), reload: member("skill.reload") },
    command: { transform: member("command.transform"), reload: member("command.reload") },
    plugin: { list: member("plugin.list") },
    app: { version: "2.6.6-test" },
    model: { default: member("model.default") },
    rpc: { register: member("rpc.register") },
    ...extra,
  }
  return { ctx, calls }
}

describe("the engine refuses an adapter and a host surface that disagree (T210 AC3)", () => {
  /** A fake host located in a fresh project root, removed afterwards. */
  function withRoot(run: (locate: (overrides: Partial<HostSurface>) => HostSurface) => void): void {
    const root = mkdtempSync(join(tmpdir(), "ocgoal-host-seam-"))
    try {
      run((overrides) => fakeHost({ location: { directory: root }, ...overrides }))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  test("a declared capability with no group behind it is refused by the capability's name; with a full host the engine constructs", () => {
    withRoot((locate) => {
      expect(() => new GoalApp(OPENCODE_ADAPTER, locate({ verifier: null }))).toThrow('The opencode harness declares the capability "verifier", but the host surface it was handed has no "verifier" group to serve it.')
      expect(() => new GoalApp(OPENCODE_ADAPTER, locate({ forms: null }))).toThrow('capability "forms"')
      for (const [group, capability] of CAPABILITY_GROUPS)
        expect(() => new GoalApp(OPENCODE_ADAPTER, locate({ [group]: null })), `${group} serves ${capability}`).toThrow(`capability "${capability}"`)
      const app = new GoalApp(OPENCODE_ADAPTER, locate({}))
      expect(app.adapter).toBe(OPENCODE_ADAPTER)
    })
  })

  test("only a declared capability is refused: a harness that declares none of them is handed a surface with those groups null", () => {
    withRoot((locate) => {
      const absent = { events: null, start: null, forms: null, verifier: null, tools: null, tui: null }
      const bare = tickAdapter({ CLEO_HOOK_PROVIDER: "unknown" }) // declares continuation and transcript, nothing else
      expect(new GoalApp(bare, locate(absent)).adapter).toBe(bare)
      expect(() => new GoalApp(bare, locate({ ...absent, continuation: null }))).toThrow('capability "continuation"')
      // Claude Code's tick declares the verifier (detached, read-only), so it is refused a surface with no verifier group all the same.
      const claude = tickAdapter({ CLEO_HOOK_PROVIDER: "claude-code" })
      expect(() => new GoalApp(claude, locate({ ...absent, verifier: null }))).toThrow('capability "verifier"')
      expect(new GoalApp(claude, locate({ ...absent, verifier: fakeHost().verifier })).adapter).toBe(claude)
    })
  })

  test("the table names every nullable group of a host surface, and the fake host has them all (the loop above is not vacuous)", () => {
    expect(Object.entries(fakeHost()).filter(([, value]) => value === null).map(([group]) => group)).toEqual([])
    const groups = CAPABILITY_GROUPS.map(([group]) => group).sort()
    expect(new Set(groups).size).toBe(groups.length)
    expect(groups).toEqual(["continuation", "events", "forms", "prompts", "start", "tools", "tui", "verifier"])
  })
})

describe("opencodeHost builds the surface from the plugin context without changing a call", () => {
  test("every group a capability backs is present, and each member forwards to the same host call, on the host's own object, with the same arguments", async () => {
    const { ctx, calls } = recordingContext()
    const host = opencodeHost(ctx as any)
    for (const [group] of CAPABILITY_GROUPS) expect(host[group], group).not.toBeNull()
    const input = { sessionID: "ses_a" }
    const callback = () => {}
    const forwards: Array<[() => unknown, string, unknown, unknown[]]> = [
      [() => host.events!.subscribe({ signal: input }), "event.subscribe", ctx.event, [{ signal: input }]],
      [() => host.continuation!.synthetic(input), "session.synthetic", ctx.session, [input]],
      [() => host.continuation!.prompt(input), "session.prompt", ctx.session, [input]],
      [() => host.prompts!.prompt(input), "session.prompt", ctx.session, [input]],
      [() => host.start!.create(input), "session.create", ctx.session, [input]],
      [() => host.notices.synthetic(input), "session.synthetic", ctx.session, [input]],
      [() => host.session.get(input), "session.get", ctx.session, [input]],
      [() => host.session.context(input), "session.context", ctx.session, [input]],
      [() => host.interrupt.interrupt(input), "session.interrupt", ctx.session, [input]],
      [() => host.model.default(), "model.default", ctx.model, []],
      [() => host.provenance.plugin.list(input), "plugin.list", ctx.plugin, [input]],
      [() => host.reload.tool.reload!(), "tool.reload", ctx.tool, []],
      [() => host.reload.command.reload!(), "command.reload", ctx.command, []],
      [() => host.reload.skill.reload!(), "skill.reload", ctx.skill, []],
      [() => host.reload.agent.reload!(), "agent.reload", ctx.agent, []],
      [() => host.skills.transform(callback), "skill.transform", ctx.skill, [callback]],
      [() => host.commands.transform(callback), "command.transform", ctx.command, [callback]],
      [() => host.hooks.session.hook("prompt", callback), "session.hook", ctx.session, ["prompt", callback]],
      [() => host.hooks.tool.hook("execute.before", callback), "tool.hook", ctx.tool, ["execute.before", callback]],
      [() => host.tools!.tool.transform(callback), "tool.transform", ctx.tool, [callback]],
      [() => host.tools!.agent.transform(callback), "agent.transform", ctx.agent, [callback]],
      [() => host.tui!.rpc.register(input, callback), "rpc.register", ctx.rpc, [input, callback]],
      [() => host.verifier!.create(input), "session.create", ctx.session, [input]],
      [() => host.verifier!.prompt(input), "session.prompt", ctx.session, [input]],
      [() => host.verifier!.wait(input), "session.wait", ctx.session, [input]],
      [() => host.verifier!.context(input), "session.context", ctx.session, [input]],
      [() => host.verifier!.interrupt(input), "session.interrupt", ctx.session, [input]],
      [() => host.verifier!.remove(input), "session.remove", ctx.session, [input]],
      [() => host.forms!.create!(input), "form.create", (ctx.session as any).form, [input]],
      [() => host.forms!.get!(input), "form.get", (ctx.session as any).form, [input]],
      [() => host.forms!.cancel!(input), "form.cancel", (ctx.session as any).form, [input]],
    ]
    expect(calls).toEqual([])
    for (const [call, name, self, args] of forwards) {
      expect(await call(), name).toBe(`${name} settled`)
      expect(calls.at(-1), name).toEqual({ name, self, args })
    }
    expect(calls).toHaveLength(forwards.length)
    // The values the engine reads without a call.
    expect(host.location.directory).toBe("/project")
    expect(host.options).toBe(ctx.options)
    expect(host.provenance.app.version).toBe("2.6.6-test")
    // The forms group is the host's own form API, so its optional members stay exactly as optional as the host made them.
    expect(host.forms).toBe((ctx.session as any).form)
  })

  test("a member the engine calls through `?.` or a typeof check is present only where the host has it, so that check stays honest", async () => {
    const { ctx } = recordingContext()
    // No session list (the 2.0.22 typed API has none): the host's session list reads as incomplete for the same reason it did.
    const surface = opencodeHost(ctx as any)
    expect("list" in surface.session).toBe(false)
    const incomplete = { sessions: [], complete: false, why: "the host's session surface has no list" }
    expect(await listHostSessions(surface.session, "/project", "ses_a", 100)).toEqual(incomplete)
    expect(await listHostSessions(ctx.session, "/project", "ses_a", 100)).toEqual(incomplete)
    // With one, it is forwarded like any other call.
    const listed = recordingContext()
    Object.assign(listed.ctx.session, {
      list: function (this: unknown, query: unknown) {
        return Promise.resolve([{ id: "ses_a" }, query, this])
      },
    })
    const host = opencodeHost(listed.ctx as any)
    expect(typeof host.session.list === "function").toBe(true)
    const page: any = await host.session.list!({ limit: 100 })
    expect(page.slice(1)).toEqual([{ limit: 100 }, listed.ctx.session])
    // No reload on a domain: the engine's `reload?.()` skips it, as it skipped a host without one.
    const noReload = recordingContext({ tool: { transform() {}, hook() {} } })
    const noReloadHost = opencodeHost(noReload.ctx as any)
    expect("reload" in noReloadHost.reload.tool).toBe(false)
    expect("reload" in noReloadHost.reload.command).toBe(true)
    expect(noReloadHost.reload.tool.reload?.()).toBeUndefined()
    // No form API: the group is there (OpenCode declares forms) with no member to call, so every `?.` yields undefined.
    const noForm = recordingContext()
    delete (noForm.ctx.session as any).form
    const forms = opencodeHost(noForm.ctx as any).forms
    expect(forms).not.toBeNull()
    expect(typeof forms?.create === "function").toBe(false)
    expect(forms?.cancel?.({})).toBeUndefined()
    // No RPC: the call throws the TypeError the engine's registerRpc always caught.
    const noRpc = recordingContext()
    delete (noRpc.ctx as any).rpc
    expect(() => opencodeHost(noRpc.ctx as any).tui!.rpc.register({}, {})).toThrow(TypeError)
  })

  test("a context handed in pieces (the test fixtures' `{ ...ctx, event }` and `{ ...ctx, options }`) is honoured when the call is made", async () => {
    const { ctx } = recordingContext()
    const host = opencodeHost({ ...ctx, options: { launchApprovalMs: 5000 }, event: { subscribe: async function* () { yield { type: "session.execution.succeeded" } } } } as any)
    expect(host.options).toEqual({ launchApprovalMs: 5000 })
    const seen: unknown[] = []
    for await (const event of host.events!.subscribe({}) as AsyncIterable<any>) seen.push(event)
    expect(seen).toEqual([{ type: "session.execution.succeeded" }])
  })
})
