// Recognize only the existing, explicit command shorthand. Everything
// conversational remains the owner's text for the agent to interpret; this
// is deliberately NOT a host-side NLP-to-shell parser.
/** T350 round 2: the Stop-tick harnesses a /goal rebind third word may name. */
const STOP_HARNESSES = ["claude", "codex", "kimi", "hermes", "antigravity", "pi", "t3code", "unknown"] as const

export function directGoalCommand(text: string, slugs: readonly string[]): boolean {
  const [head = "", ...rest] = text.trim().split(/\s+/)
  const sub = head.toLowerCase()
  const arg = rest.join(" ")
  const named = (s: string) => slugs.includes(s)
  switch (sub) {
    case "new": case "write": return true
    case "status": case "help": return !arg
    case "list": return !arg || arg === "all"
    case "start": return !arg || named(rest[0] ?? "") && rest.slice(1).every((t) => ["fresh", "acknowledge-supersede"].includes(t))
    case "validate": case "pause": case "resume": case "abort": case "verify": case "archive": case "attach": case "revert":
      return !arg || rest.length === 1 && named(rest[0]!)
    case "cleo": return true
    // T173: the supported reconcile after a plugin hot-load.
    case "reload": case "reconcile": return !arg
    // T188: the store-migration surface (dry run, then a native confirmation).
    case "migrate": return !arg || arg === "confirm"
    case "amend": return !arg || arg === "confirm" || rest.length === 1 && named(rest[0]!)
    // The owner rebases the baseline to one named commit (or HEAD), goal named first from an unbound session; never an agent instruction.
    case "rebase": return rest.length <= 1 || rest.length === 2 && named(rest[0]!)
    // The owner blesses one protected path, optionally at one commit; a leading known slug may precede the path and commit.
    case "bless": return rest.length >= 1 && (rest.length <= 2 || rest.length === 3 && named(rest[0]!))
    // T345/T350: the owner moves a live run bound to a session that never stops to the session that will drive it
    // (/goal rebind <slug> <harness session id>), optionally naming a valid Stop harness (/goal rebind <slug>
    // <harness session id> <harness>). Any other third word stays the agent's text as before.
    case "rebind": return named(rest[0]!) && (rest.length === 2 || rest.length === 3 && (STOP_HARNESSES as readonly string[]).includes(rest[2]!.toLowerCase()))
    case "approve": return /^C\d+(?:\s+[a-z0-9-]+)?$/i.test(arg)
    case "reject": return /^C\d+(?:\s|$)/i.test(arg)
    default: return false
  }
}
