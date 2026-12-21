// T197 (round 3, HIGH 1 and CRITICAL): the paths only the host may write.
// The delegation store (attribution records, hooks, mirror, attestations) and
// the repository's hooks and config decide what a delegated act may accept,
// so no agent tool call may write them by ANY spelling: every write target is
// canonicalised (~, $HOME, $XDG_DATA_HOME expanded from the host's own
// environment pinned at start; resolved against the cwd; realpath of the
// target or of its nearest existing ancestor, so a symlink, /var vs
// /private/var and ".." all collapse; case-folded on a case-insensitive
// volume). A shell write target that cannot be resolved statically (command
// substitution, another variable, a glob, a cd, eval, an inline interpreter
// write) is refused when it could reach a guarded path.
import { spawnSync } from "node:child_process"
import { existsSync, realpathSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { targetPaths } from "../engine/write-guard"

export type GuardEnv = { HOME?: string; XDG_DATA_HOME?: string }

/** The real path of `p`, or of its nearest existing ancestor joined with the rest. */
export function realOrParent(p: string): string {
  const rest: string[] = []
  let cur = resolve(p)
  for (;;) {
    try { return join(realpathSync.native(cur), ...rest.reverse()) } catch {}
    const up = dirname(cur)
    if (up === cur) return join(cur, ...rest.reverse())
    rest.push(cur.slice(up.length).replace(/^\//, ""))
    cur = up
  }
}

const swapCase = (s: string) => s.replace(/[a-z]/gi, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()))
/** Whether the volume holding `dir` (which exists) ignores letter case. */
export function caseInsensitive(dir: string): boolean {
  const swapped = swapCase(dir)
  return swapped !== dir && existsSync(swapped)
}

/** Expand ~, $HOME, $XDG_DATA_HOME (and ${...}) from the pinned env; undefined
 *  when anything else dynamic is left (another variable, a substitution, a glob). */
export function expandStatic(word: string, env: GuardEnv, trustEnv = true): string | undefined {
  let w = word
  const vars: Record<string, string | undefined> = { HOME: env.HOME, XDG_DATA_HOME: env.XDG_DATA_HOME }
  if (/^~(?=\/|$)/.test(w)) { if (!trustEnv || !env.HOME) return undefined; w = env.HOME + w.slice(1) }
  w = w.replace(/\$\{(HOME|XDG_DATA_HOME)\}|\$(HOME|XDG_DATA_HOME)\b/g, (_m, a, b) => (trustEnv ? vars[a ?? b] : undefined) ?? "\u0000")
  if (w.includes("\u0000") || /[$`*?[\]{}]|^~/.test(w)) return undefined
  return w
}

// ── a small shell reader: enough to find write targets, never to run anything

/** Split into words, honouring quotes; operators become their own tokens. */
export function shellWords(command: string): string[] | undefined {
  const out: string[] = []
  let cur = ""
  let quoted = false
  let i = 0
  const push = () => { if (cur || quoted) out.push(cur); cur = ""; quoted = false }
  while (i < command.length) {
    const c = command[i]!
    if (c === "'") { const end = command.indexOf("'", i + 1); if (end < 0) return undefined; cur += command.slice(i + 1, end); quoted = true; i = end + 1; continue }
    if (c === '"') {
      let j = i + 1
      let s = ""
      for (; j < command.length && command[j] !== '"'; j++) { if (command[j] === "\\" && j + 1 < command.length) { s += command[j + 1]; j++ } else s += command[j] }
      if (j >= command.length) return undefined
      cur += s; quoted = true; i = j + 1; continue
    }
    if (c === "\\") { cur += command[i + 1] ?? ""; i += 2; continue }
    if (/\s/.test(c)) { if (c === "\n") { push(); out.push(";") } else push(); i++; continue }
    const op = /^(?:&&|\|\||;;|[0-9]*>>|[0-9]*>\||&>>|&>|[0-9]*>&?|<<<|<<|<|\||;|&|\(|\))/.exec(command.slice(i))
    if (op && (op[0].length > 1 || !/[0-9]/.test(c) || !cur)) {
      if (/^[0-9]+$/.test(cur) && /^>/.test(op[0])) cur = ""
      push(); out.push(op[0].replace(/^[0-9]+/, "")); i += op[0].length; continue
    }
    cur += c; i++
  }
  push()
  return out
}

const SEPARATORS = new Set([";", "&&", "||", "|", "&", "(", ")", ";;"])
const WRITE_COMMANDS = new Set(["tee", "mv", "cp", "install", "rm", "truncate", "touch", "chmod", "chown", "chgrp", "ln", "mkdir", "rmdir", "rsync", "unlink", "shred", "sed", "perl", "patch", "tar", "unzip", "ditto", "dd"])
const INTERPRETERS = /^(?:python3?|node|bun|deno|ruby|perl|php|osascript|awk|gawk)$/
const OPAQUE = new Set(["eval", "source", ".", "xargs", "find", "exec", "parallel", "watch", "script", "expect"])
const SHELLS = /^(?:sh|bash|zsh|dash|ksh|fish)$/
const KEYWORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "{", "}"])
const PREFIXES = new Set(["sudo", "env", "command", "nohup", "exec", "time", "builtin", "nice", "stdbuf", "timeout"])
const GIT_CONFIG_READS = new Set(["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list", "-l", "--show-origin", "--show-scope", "--name-only", "get", "list"])

export type ShellTargets = { targets: string[]; unresolved: string[]; gitConfig: boolean }

/** The paths a shell command may write, resolved against `cwd`, plus the
 *  targets it writes that cannot be resolved statically, and whether it
 *  writes the repository config through git itself. */
export function shellTargets(command: string, cwd: string, env: GuardEnv, depth = 0): ShellTargets {
  const result: ShellTargets = { targets: [], unresolved: [], gitConfig: false }
  const words = shellWords(command)
  if (!words) return { ...result, unresolved: [command] }
  // An assignment to HOME or XDG_DATA_HOME makes their later expansion untrusted.
  const trustEnv = !/(?:^|[\s;&|(])(?:export\s+)?(?:HOME|XDG_DATA_HOME)=/.test(command)
  let base: string | undefined = cwd
  const add = (word: string) => {
    if (word === "/dev/null" || word === "-" || /^\/dev\/(?:std(?:out|err)|fd\/[0-9]+|tty)$/.test(word)) return
    if (/^&?[0-9]+$/.test(word)) return
    const expanded = expandStatic(word, env, trustEnv)
    if (expanded === undefined || (!isAbsolute(expanded) && !base)) { result.unresolved.push(word); return }
    result.targets.push(resolve(base ?? "/", expanded))
  }
  let cmd: string[] = []
  const flush = () => {
    let w = cmd
    while (w.length && (KEYWORDS.has(w[0]!) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]!))) w = w.slice(1)
    while (w.length && PREFIXES.has(w[0]!)) { w = w.slice(1); while (w.length && (w[0]!.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]!) || /^[0-9]+[smhd]?$/.test(w[0]!))) w = w.slice(1) }
    cmd = []
    const name = (w[0] ?? "").split("/").pop() ?? ""
    const args = w.slice(1)
    if (!name) return
    if (name === "cd" || name === "pushd" || name === "popd") {
      const dir = args.find((a) => !a.startsWith("-"))
      const expanded = dir === undefined ? env.HOME : expandStatic(dir, env, trustEnv)
      base = expanded !== undefined && base ? resolve(base, expanded) : expanded !== undefined && isAbsolute(expanded) ? expanded : undefined
      if (name === "popd") base = undefined
      return
    }
    if (SHELLS.test(name)) {
      const i = args.indexOf("-c")
      if (i >= 0 && args[i + 1] !== undefined && depth < 3) {
        const inner = shellTargets(args[i + 1]!, base ?? cwd, env, depth + 1)
        if (!base) result.unresolved.push(...inner.targets)
        else result.targets.push(...inner.targets)
        result.unresolved.push(...inner.unresolved)
        result.gitConfig ||= inner.gitConfig
      } else if (args.some((a) => !a.startsWith("-"))) result.unresolved.push(`${name} ${args.join(" ")}`)
      return
    }
    if (OPAQUE.has(name)) { result.unresolved.push(`${name} ${args.join(" ")}`); return }
    if (INTERPRETERS.test(name) && /write|open\(|>|unlink|rename|copy|rm|mkdir|chmod|symlink|system|exec|spawn/i.test(args.join(" "))) { result.unresolved.push(`${name} …`); return }
    if (name === "git") {
      const sub = args.findIndex((a, k) => !a.startsWith("-") && !(k > 0 && ["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(args[k - 1]!)))
      const verb = args[sub]
      const rest = args.slice(sub + 1)
      if (args.some((a, k) => a === "-C" || a === "--git-dir" || a === "--work-tree" || (a === "-c" && /^core\.hookspath=/i.test(args[k + 1] ?? "")))) {
        if (verb === "config" || verb === "remote") result.unresolved.push(`git ${args.join(" ")}`)
      }
      if (verb === "config" && !rest.some((a) => GIT_CONFIG_READS.has(a)) && rest.filter((a) => !a.startsWith("-")).length >= 2) {
        const file = rest.indexOf("--file") >= 0 ? rest[rest.indexOf("--file") + 1] : rest.indexOf("-f") >= 0 ? rest[rest.indexOf("-f") + 1] : undefined
        if (file) add(file)
        else if (!rest.includes("--global") && !rest.includes("--system")) result.gitConfig = true
      }
      if (verb === "remote" && ["add", "set-url", "rename", "remove", "rm", "set-head", "set-branches", "prune"].includes(rest[0] ?? "")) result.gitConfig = true
      if ((verb === "branch" && rest.some((a) => /^(?:-u|--set-upstream-to|--track|-t|--unset-upstream|--edit-description)/.test(a))) || ((verb === "checkout" || verb === "switch") && rest.some((a) => /^(?:-t|--track)/.test(a))) || (verb === "push" && rest.some((a) => /^(?:-u|--set-upstream)$/.test(a))) || ((verb === "submodule" || verb === "worktree" || verb === "maintenance" || verb === "lfs") && rest.length > 0) || verb === "init")
        result.gitConfig = true
      return
    }
    if (name === "dd") { for (const a of args) if (a.startsWith("of=")) add(a.slice(3)); return }
    if (WRITE_COMMANDS.has(name)) {
      if ((name === "sed" || name === "perl") && !args.some((a) => /^-[a-zA-Z]*i/.test(a))) return
      for (const a of args) if (!a.startsWith("-")) add(a)
    }
  }
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!
    if (SEPARATORS.has(w)) { flush(); continue }
    if (/^(?:>>|>\||>|&>|&>>)$/.test(w)) { const t = words[i + 1]; if (t !== undefined && !SEPARATORS.has(t)) { add(t); i++ }; continue }
    if (w === ">&") { i++; continue }
    if (w.includes("$(") || w.includes("`")) {
      // A substitution can run anything; recurse on what can be read of it.
      const inner = /\$\((.*)\)/.exec(w)?.[1] ?? w.replace(/`/g, "")
      const nested = shellTargets(inner, base ?? cwd, env, depth + 1)
      result.targets.push(...nested.targets); result.unresolved.push(...nested.unresolved); result.gitConfig ||= nested.gitConfig
    }
    cmd.push(w)
  }
  flush()
  return result
}

/** The host's own paths, pinned at start; `check` refuses any tool write into them. */
export class HostGuard {
  /** [0] is the host store; the rest are repositories' hooks dirs. */
  private dirs: string[] = []
  private files: string[] = []
  private fold: boolean
  private sensitive: RegExp
  constructor(readonly hostHome: string, readonly env: GuardEnv) {
    this.dirs.push(realOrParent(hostHome))
    this.fold = caseInsensitive(this.dirs[0]!)
    this.sensitive = /open-?goal|\.git\b|hooks|xdg|\.local\/share|delegation/i
  }

  /** Guard a repository's hooks and config (its common dir, and the worktree's own config). */
  addRepo(root: string) {
    const r = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir", "--git-dir"], { cwd: root, encoding: "utf8" })
    if (r.status !== 0) return
    const [common, own] = r.stdout.trim().split("\n")
    if (!common) return
    const hooks = realOrParent(join(common, "hooks"))
    if (!this.dirs.includes(hooks)) this.dirs.push(hooks)
    for (const f of [join(common, "config"), ...(own ? [join(own, "config.worktree"), join(own, "config")] : [])]) {
      const real = realOrParent(f)
      if (!this.files.includes(real)) this.files.push(real)
    }
  }

  private norm(p: string) { return this.fold ? p.toLowerCase() : p }
  /** Whether a path, as written relative to `cwd`, lands in a guarded place. */
  covers(p: string, cwd: string, repo = true): boolean {
    const real = this.norm(realOrParent(resolve(cwd, p)))
    const dirs = repo ? this.dirs : this.dirs.slice(0, 1)
    return dirs.some((d) => { const n = this.norm(d); return real === n || real.startsWith(`${n}/`) }) || (repo && this.files.some((f) => this.norm(f) === real))
  }

  /** The refusal for one tool call, or undefined. `strict`: refuse any
   *  unresolvable shell write target, not only one that names a guarded
   *  spelling. `repo`: guard the repositories' hooks and config too (while a
   *  run is live); the host store is always guarded. */
  check(tool: string, input: any, cwd: string, opts: { strict: boolean; repo: boolean }): string | undefined {
    const { strict, repo } = opts
    const refuse = "That path belongs to the goal host (its delegation record, hooks and mirror, or this repository's .git/hooks and .git/config). No agent may write it, by any spelling."
    if (tool === "shell" || tool === "bash" || tool === "execute") {
      const command = typeof input?.command === "string" ? input.command : ""
      if (!command) return undefined
      const found = shellTargets(command, typeof input?.workdir === "string" ? resolve(cwd, input.workdir) : cwd, this.env)
      if (repo && found.gitConfig) return `${refuse} (git would write the repository config)`
      if (found.targets.some((t) => this.covers(t, cwd, repo))) return refuse
      // Read the words as the shell will (quotes and escapes gone), so a split
      // spelling like open''-goal still counts.
      if (found.unresolved.length && (strict || this.sensitive.test((shellWords(command) ?? [command]).join(" "))))
        return `${refuse} This command writes a target the host cannot resolve before it runs (${found.unresolved.slice(0, 2).join(", ").slice(0, 120)}); write it with a plain path.`
      return undefined
    }
    // A tool path is literal (no shell expansion); a leading ~ is read as home too.
    for (const p of targetPaths(tool, input, [])) {
      if (this.covers(p, cwd, repo)) return refuse
      if (/^~(?=\/|$)/.test(p) && this.env.HOME && this.covers(this.env.HOME + p.slice(1), cwd, repo)) return refuse
    }
    return undefined
  }
}
