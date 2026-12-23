import { expect, test } from "bun:test"
import { ensureSolidTransformPlugin } from "@opentui/solid/bun-plugin"
ensureSolidTransformPlugin()
const plugin = (await import("../../dist/tui.js")).default

// T318: the shipped TUI wiring, with the test controlling when each snapshot reply lands.
const sid = "ses_resync"
async function setup() {
  const events = new Map<string, any>(), dialogs: string[] = [], toasts: any[] = []
  const replies: Array<{ resolve: (value: any) => void; reject: (error: any) => void }> = []
  let notify!: (event: any) => void, footer!: any
  const location = { directory: "/qa" }
  const rpc = { snapshot: () => new Promise((resolve, reject) => replies.push({ resolve, reject })), list: async () => ({ goals: [], directory: location.directory }),
    events: { on: (name: string, cb: any) => { events.set(name, cb); return () => events.delete(name) } } }
  const stop = await plugin.setup({ client: { rpc: () => rpc }, location,
    data: { listen: (cb: any) => { notify = cb; return () => {} }, location: { default: () => location }, session: { get: () => ({ location }),
      form: { sync: async () => {}, list: () => [], reply: async () => {} } } },
    keymap: { layer: () => () => {} },
    ui: { slot: (claim: any) => { if (claim.append === "prompt.footer.status") footer = claim; return () => {} },
      router: { current: () => ({ type: "session", sessionID: sid }) },
      panel: { current: () => undefined, close: () => {} },
      dialog: { alert: async () => dialogs.push("alert"), clear: () => {} },
      toast: { show: (value: any) => toasts.push(value) } },
  } as any)
  try { footer.render({ sessionID: sid }) } catch {} // the footer's render requests the session's snapshot
  const settle = () => Bun.sleep(20)
  const event = (type: string, data: any) => events.get(type)({ data: { sessionID: sid, ...data } })
  return { stop, dialogs, toasts, replies, settle,
    reply: async (index: number, value: any) => { replies[index].resolve(value); await settle() },
    fail: async (index: number) => { replies[index].reject(new Error("unavailable")); await settle() },
    reconnect: async () => { notify({ details: { type: "server.connected" } }); await settle() },
    raise: (decisionId: string) => event("decision", { decisionId, kind: "owner-operation", choices: [{ label: "Resume", act: "resume" }] }),
    resolve: (decisionId: string) => event("decision.resolved", { decisionId }),
    summary: () => event("summary", { headline: "Goal complete", text: "done", status: "complete" }) }
}

test("a refresh sent before the reconnect does not end the resync; the reconnect's own reply does", async () => {
  const ui = await setup()
  try {
    expect(ui.replies).toHaveLength(1) // the pre-reconnect request, still in flight
    await ui.reconnect()
    expect(ui.replies).toHaveLength(2)
    await ui.reply(0, { view: null, decisions: [] }) // the older list lands first
    ui.summary(); await ui.settle()
    expect(ui.dialogs).toEqual([]) // still resyncing: the summary waits
    await ui.reply(1, { view: null, decisions: ["review"] })
    expect(ui.dialogs).toEqual([]) // the reconnect's list holds the review
    ui.resolve("review"); await ui.settle()
    expect(ui.dialogs).toEqual(["alert"])
  } finally { ui.stop() }
})

test("a summary that arrives while the snapshot is in flight is queued, and opens once the replayed list is empty", async () => {
  const ui = await setup()
  try {
    await ui.reply(0, { view: null, decisions: [] })
    await ui.reconnect()
    ui.summary(); await ui.settle()
    expect(ui.dialogs).toEqual([])
    expect(ui.toasts.some((t) => t.title === "Goal summary queued")).toBe(true)
    ui.resolve("review") // closed after the server read its list
    await ui.reply(1, { view: null, decisions: ["review"] })
    expect(ui.dialogs).toEqual(["alert"])
  } finally { ui.stop() }
})

test("a decision raised while the snapshot is in flight keeps the session held after the older list", async () => {
  const ui = await setup()
  try {
    await ui.reply(0, { view: null, decisions: [] })
    await ui.reconnect()
    ui.raise("abort")
    ui.summary(); await ui.settle()
    await ui.reply(1, { view: null, decisions: [] })
    expect(ui.dialogs).toEqual([])
    ui.resolve("abort"); await ui.settle()
    expect(ui.dialogs).toEqual(["alert"])
  } finally { ui.stop() }
})

test("a snapshot without a decisions field ends the resync; a failed one keeps the session held until the next refresh completes it", async () => {
  const ui = await setup()
  try {
    await ui.reply(0, { view: null })
    await ui.reconnect()
    ui.summary(); await ui.settle()
    await ui.reply(1, { view: null }) // an older server: no decisions field
    expect(ui.dialogs).toEqual(["alert"])
    await ui.reconnect()
    ui.summary(); await ui.settle()
    expect(ui.dialogs).toEqual(["alert"])
    await ui.fail(2) // right after a server crash, say
    expect(ui.dialogs).toEqual(["alert"]) // still resyncing: the summary stays queued
    const deadline = Date.now() + 15000
    while (ui.replies.length < 4 && Date.now() < deadline) await Bun.sleep(100) // the periodic refresh (about 4 to 8 s)
    expect(ui.replies).toHaveLength(4)
    await ui.reply(3, { view: null, decisions: ["review"] }) // a review is open: still held
    expect(ui.dialogs).toEqual(["alert"])
    ui.resolve("review"); await ui.settle()
    expect(ui.dialogs).toEqual(["alert", "alert"])
  } finally { ui.stop() }
}, 30000)
