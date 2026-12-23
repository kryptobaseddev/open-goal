import type { Plugin } from "@opencode/plugin"
import { GoalApp } from "../../../src/server/app"
import { opencodeHost } from "../../../src/server/host"
import { OPENCODE_ADAPTER } from "../../../src/engine/harness"

// TEST ONLY: model a freshly loaded plugin that did not observe the turn's
// original execution.started event. All other real host events remain intact.
export default {
  id: "opencode-goal-missed-start",
  async setup(ctx: Plugin.Context) {
    const app = new GoalApp(OPENCODE_ADAPTER, opencodeHost({ ...ctx, event: {
      async *subscribe(options: any) {
        for await (const event of ctx.event.subscribe(options)) {
          if (event.type !== "session.execution.started") yield event
        }
      },
    } } as Plugin.Context))
    await app.start()
    return () => app.stop()
  },
}
