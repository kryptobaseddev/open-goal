import type { EventsHost, HostSurface } from "../../src/server/host"

// T210 AC3: a host surface for unit tests that construct GoalApp directly. Every member is a spy that records its calls and
// settles undefined, so nothing a test does can reach a real host; every group a capability backs is present, so the engine's
// construction check passes for any adapter. A test hands `fakeHost({ verifier: null })` to prove the check refuses the pairing.
// A test that builds an engine also keeps the lineage file off the real HOME (see test/unit/harness-adapter.test.ts).

/** A spy: each call is recorded, and it settles undefined. */
export type Spy = ((...args: any[]) => Promise<any>) & { readonly calls: any[][] }

export function fakeSpy(): Spy {
  const calls: any[][] = []
  const spy: Spy = Object.assign((...args: any[]) => {
    calls.push(args)
    return Promise.resolve(undefined)
  }, { calls })
  return spy
}

/** The event stream: it records the subscription it is given and ends at once. */
function fakeSubscribe(): EventsHost["subscribe"] & { readonly calls: any[][] } {
  const spy: EventsHost["subscribe"] & { readonly calls: any[][] } = Object.assign(
    (input: any) => {
      spy.calls.push([input])
      return (async function* () {})()
    },
    { calls: [] as any[][] },
  )
  return spy
}

/** A group of spies, one per named member. */
const group = <M extends string>(...members: M[]) => Object.fromEntries(members.map((member) => [member, fakeSpy()])) as { [K in M]: Spy }

/** A host surface of no-op spies with every group present, with `overrides` applied on top. */
export function fakeHost(overrides: Partial<HostSurface> = {}): HostSurface {
  return {
    location: { directory: "" },
    options: {},
    notices: group("synthetic"),
    session: group("get", "context", "list"),
    interrupt: group("interrupt"),
    model: group("default"),
    reload: { tool: group("reload"), command: group("reload"), skill: group("reload"), agent: group("reload") },
    provenance: { plugin: group("list"), app: { version: "0.0.0-fake" } },
    skills: group("transform"),
    commands: group("transform"),
    hooks: { session: group("hook"), tool: group("hook") },
    events: { subscribe: fakeSubscribe() },
    continuation: group("synthetic", "prompt"),
    prompts: group("prompt"),
    start: group("create"),
    forms: group("create", "get", "cancel"),
    verifier: group("create", "prompt", "wait", "context", "interrupt", "remove"),
    tools: { tool: group("transform"), agent: group("transform") },
    tui: { rpc: group("register") },
    ...overrides,
  }
}
