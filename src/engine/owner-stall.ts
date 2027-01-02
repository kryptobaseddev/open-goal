// T444: whether a goal's own contract makes a stall pause the owner's. The parsed contract cannot tell an `on_stall: pause` the owner wrote
// from the default, which is pause too, so this reads what the contract says. Generated contracts write every default out (CLEO's goals
// from tasks, a combine of goals whose autonomy differs), and that full set is no rule: leads drive workers' goals without a human.
import { parse } from "yaml"

/** The written-out default autonomy block: every key with its default, and nothing else. */
const DEFAULTS: Record<string, unknown> = { questions: "defer", on_user_message: "steer", on_interrupt: "pause", on_stall: "pause" }

/** Whether an `autonomy` mapping is the owner's rule that a stall waits for the owner: `level: conservative`, or `on_stall: pause` in a block
 *  that is not simply the full set of defaults. */
export function ownerStallRule(autonomy: unknown): boolean {
  if (!autonomy || typeof autonomy !== "object" || Array.isArray(autonomy)) return false
  const a = autonomy as Record<string, unknown>
  if (a.level === "conservative") return true
  if (a.on_stall !== "pause") return false
  const keys = Object.keys(a)
  const fullDefaults = keys.length === Object.keys(DEFAULTS).length + 1
    && Object.entries(DEFAULTS).every(([key, value]) => a[key] === value)
    && Array.isArray(a.amend) && a.amend.length === 0
  return !fullDefaults
}

/** The same, read from a contract's text; false when it cannot be read. */
export function ownerStall(text: string | undefined): boolean {
  if (!text) return false
  try {
    return ownerStallRule((parse(text) as { autonomy?: unknown } | null)?.autonomy)
  } catch {
    return false
  }
}
