// Recognize only the existing, explicit command shorthand. Everything
// conversational remains the owner's text for the agent to interpret; this
// is deliberately NOT a host-side NLP-to-shell parser.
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
    // T183: the owner rebases the run's baseline to one named commit (or HEAD).
    // It is never a conversational instruction for the agent to interpret.
    // T194: from a session with no bound run the goal is named first.
    case "rebase": return rest.length <= 1 || rest.length === 2 && named(rest[0]!)
    // T193: the owner blesses one protected path, optionally at one commit.
    // A leading slug (it names a known goal) may precede the path and commit.
    case "bless": return rest.length >= 1 && (rest.length <= 2 || rest.length === 3 && named(rest[0]!))
    case "approve": return /^C\d+(?:\s+[a-z0-9-]+)?$/i.test(arg)
    case "reject": return /^C\d+(?:\s|$)/i.test(arg)
    default: return false
  }
}
