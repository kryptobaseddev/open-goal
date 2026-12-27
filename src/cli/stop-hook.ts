// T421: whether CLEO's Stop dispatcher is in the config a tick harness reads. Without it no turn end reaches the goal, which
// used to look like a goal in its first turn. Read-only. The files are the ones `cleo goal install --harness <h>` writes,
// plus the harness's own user or project file.
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { HarnessName } from "../engine/harness"
import { why } from "../util/why"

/** T421: the Stop dispatcher as the config files read say; `missing` means no turn end can reach the goal. */
export type StopHookStatus = {
  state: "installed" | "missing" | "unknown"
  /** Codex only: `recorded` when Codex holds a trust record for the entry (whether it still matches is not checked), else `awaiting`. */
  trust?: "recorded" | "awaiting"
  /** The config file that decided the state; null when this harness has none that is known. */
  file: string | null
  note: string
  /** The command that installs the dispatcher; only when it is missing. */
  fix?: string
}

type Env = Readonly<Record<string, string | undefined>>
const DISPATCHER = /\bcleo hook stop\b/

function filesOf(harness: HarnessName, root: string, env: Env): string[] {
  const home = env.HOME || homedir()
  switch (harness) {
    case "claude": return [join(root, ".claude", "settings.local.json"), join(root, ".claude", "settings.json"), join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "settings.json")]
    case "codex": return [join(env.CODEX_HOME || join(home, ".codex"), "hooks.json"), join(root, ".codex", "hooks.json")]
    case "kimi": return [join(root, ".cleo-kimi", "config.toml"), join(env.KIMI_CODE_HOME || join(home, ".kimi-code"), "config.toml")]
    case "antigravity": return [join(root, ".agents", "hooks.json")]
    default: return []
  }
}

/** Where the dispatcher sits among a JSON config's Stop hooks ([group, handler]; Antigravity's array is flat), or undefined. */
function findStop(text: string): [number, number] | undefined {
  const config = JSON.parse(text)
  if (config === null || typeof config !== "object" || Array.isArray(config)) throw new Error("not a JSON object")
  const groups: unknown = config.hooks?.Stop
  if (!Array.isArray(groups)) return undefined
  for (const [g, group] of groups.entries()) {
    const handlers: unknown[] = Array.isArray(group?.hooks) ? group.hooks : [group]
    const h = handlers.findIndex((hook) => DISPATCHER.test(String((hook as { command?: unknown } | null)?.command ?? "")))
    if (h !== -1) return [g, h]
  }
  return undefined
}

/** Codex skips a hook until a person trusts it, and records that in config.toml under the hook's file and position. */
function codexTrust(file: string, [group, handler]: [number, number], env: Env): "recorded" | "awaiting" | undefined {
  let text: string
  try {
    text = readFileSync(join(env.CODEX_HOME || join(env.HOME || homedir(), ".codex"), "config.toml"), "utf8")
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "awaiting" : undefined
  }
  const lines = text.split("\n").map((line) => line.trim())
  const at = lines.indexOf(`[hooks.state.${JSON.stringify(`${file}:stop:${group}:${handler}`)}]`)
  if (at === -1) return "awaiting"
  const end = lines.findIndex((line, i) => i > at && line.startsWith("["))
  const body = lines.slice(at + 1, end === -1 ? undefined : end)
  return body.some((line) => /^trusted_hash\s*=/.test(line)) && !body.some((line) => /^enabled\s*=\s*false/.test(line)) ? "recorded" : "awaiting"
}

/** T421: the Stop dispatcher of the harness a run was started for, never of the process asking; undefined for OpenCode, which needs none. */
export function stopHookOf(harness: HarnessName | undefined, root: string, env: Env = process.env): StopHookStatus | undefined {
  if (harness === undefined || harness === "opencode") return undefined
  const files = filesOf(harness, root, env)
  if (!files.length) return { state: "unknown", file: null, note: `no Stop hook config is known for ${harness === "unknown" ? "an unnamed harness" : harness}, so whether its turn ends reach the goal cannot be read` }
  let unreadable: { file: string; reason: string } | undefined
  for (const file of files) {
    try {
      const text = readFileSync(file, "utf8")
      const at = harness === "kimi" ? (/^\s*command\s*=.*\bcleo hook stop\b/m.test(text) ? ([0, 0] as [number, number]) : undefined) : findStop(text)
      if (!at) continue
      const trust = harness === "codex" ? codexTrust(file, at, env) : undefined
      const note = `the Stop dispatcher is installed in ${file}${harness === "kimi" ? "; only a Kimi session launched from that home reads it" : ""}`
      if (trust === "awaiting") return { state: "installed", trust, file, note: `${note}, but Codex has no trust record for it and skips it until a person trusts it: open /hooks in Codex` }
      return { state: "installed", ...(trust ? { trust } : {}), file, note }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") unreadable ??= { file, reason: why(error) }
    }
  }
  if (unreadable) return { state: "unknown", file: unreadable.file, note: `${unreadable.file} could not be read (${unreadable.reason}), so whether the Stop dispatcher is installed is unknown` }
  // Antigravity's working setup is a hand-written wrapper no name gives away, and released CLEO cannot install its hook.
  if (harness === "antigravity") return { state: "unknown", file: files[0]!, note: `no "cleo hook stop" in ${files[0]}, but Antigravity can also reach the goal through a wrapper script, so whether its turn ends do is unknown` }
  const fix = `cleo goal install --harness ${harness}`
  return { state: "missing", file: files[0]!, fix, note: `the Stop dispatcher is missing (no "cleo hook stop" in ${files.join(" or ")}): no turn end reaches this goal, so it neither continues nor enforces its budget. Reinstall it: ${fix}` }
}

/** T421: a bound run with no Stop yet never reads as an ordinary first turn while the dispatcher is missing. */
export function withStopHook<B extends { note: string; seen: boolean }>(bound: B, hook: StopHookStatus | undefined): B {
  return hook?.state === "missing" && !bound.seen ? { ...bound, note: `${bound.note}; ${hook.note}` } : bound
}
