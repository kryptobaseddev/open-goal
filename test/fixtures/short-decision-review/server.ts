import type { Plugin } from "@opencode/plugin"
import { GoalApp } from "../../../src/server/app"
import { opencodeHost } from "../../../src/server/host"
import { OPENCODE_ADAPTER } from "../../../src/engine/harness"

export default {
  id: "opencode-goal-short-review",
  async setup(ctx: Plugin.Context) {
    const app = new GoalApp(OPENCODE_ADAPTER, opencodeHost({ ...ctx, options: { ...ctx.options, launchApprovalMs: 5000 } } as Plugin.Context))
    await app.start()
    return () => app.stop()
  },
}
