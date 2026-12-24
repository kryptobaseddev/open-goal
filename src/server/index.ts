// OpenCode 2 server entry. A plain-object default export with type-only imports,
// so the plugin loads without @opencode/plugin installed at runtime.
import type { Plugin } from "@opencode/plugin"
import { GoalApp } from "./app"
import { OPENCODE_ADAPTER } from "../engine/harness"
import { opencodeHost } from "./host"

// Build the replacement engine fully before retiring the old one, so a failed hot-load keeps a working surface; setups per location are serialized.
// This is the one place the plugin context is received: the engine gets the host surface opencodeHost builds from it, never the context.
const instances = new Map<string, GoalApp>()
const chains = new Map<string, Promise<unknown>>()

export default {
  id: "open-goal",
  setup(ctx: Plugin.Context) {
    const key = ctx.location.directory
    const next = (chains.get(key) ?? Promise.resolve()).then(async () => {
      const previous = instances.get(key)
      const app = new GoalApp(OPENCODE_ADAPTER, opencodeHost(ctx))
      await app.start()
      instances.set(key, app)
      if (previous) await previous.stop()
      return async () => {
        await app.stop()
        if (instances.get(key) === app) instances.delete(key)
      }
    })
    chains.set(key, next.then(() => undefined, () => undefined))
    return next
  },
}
