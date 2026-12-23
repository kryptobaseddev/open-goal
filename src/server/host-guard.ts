// T197 (rounds 3 and 5, HIGH): the paths only the host may write. The host
// store (run records with the pinned remote, the GitHub mirror and the proof's
// empty HOME) feeds the GitHub proof a delegated or lineage act needs, so no
// agent tool call may write it, or point a tool at it, by ANY spelling. Deny by
// default: every argument of a shell command that is not on a small read-only
// list counts as a target, and so does every redirection, every environment
// assignment's value (GIT_DIR=, GIT_WORK_TREE=, any VAR=) and the call's
// workdir. Every target is canonicalised (~, $HOME, $XDG_DATA_HOME expanded
// from the host's own environment pinned at start; resolved against the cwd;
// realpath of the target or of its nearest existing ancestor, so a symlink,
// /var vs /private/var and ".." all collapse; case-folded per path component
// where that directory ignores case). A write, move or remove whose target
// is an ANCESTOR of the store is refused too (round 8: ln -s, mv or rm of a
// parent reaches it); a cd, workdir or VAR= value only when it is in the store. A target that cannot be resolved statically
// (command substitution, another variable, a glob, eval, an inline
// interpreter write) is refused when the command's words name a guarded
// spelling.
//
// Scope (owner decision, round 9; residual E, ADR-097 O1): this guard stops
// ACCIDENTAL agent writes into the store. It is not a sandbox against a
// deliberate same-user worker: piping text into a shell (echo ... | sh),
// sh -ec, eval, xargs, env -C, an inline interpreter (node -e, python -c), a
// here-string or substitution building the path, find -delete, git clean and
// similar can still reach the store, and are accepted as that limit. The
// GitHub proof re-fetches what it proves into the mirror, but the run
// record's pinned remote and package prefix (<runId>.json) are trusted
// inputs read from the store; this guard keeps accidental writes off them.
// Also in that accepted deliberate class (round 11): a symlink created
// earlier in the same command and then written through (the guard resolves
// paths before the command runs), and cd -P .. out of a symlinked sibling
// directory. A dangling symlink is followed (round 12), so it is not.
// Also in that class (T291): a zsh or extglob alternation glob (open-(goal|x),
// @(a|b)) is refused only at the top level of a command; one nested inside a
// subshell, a quoted $( ) or a zsh -c string is not read, and main never read
// any of them. Owner rule: guard against accidents, not adversaries.
// Also in that class (T294 follow-up): a process substitution (<( ), >( ))
// inside a double-quoted $( ) or a bash -c string is not read, and main allowed
// those too. Process substitutions nested more than 16 deep, or needing more than
// 256 (directory, body) checks in one call, are refused unread.
// Required check for any HostGuard change (T308): bun scripts/guard-compare.ts (exits 1 on any lost refusal against origin/main).
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { targetPaths } from "../engine/write-guard"

export type GuardEnv = { HOME?: string; XDG_DATA_HOME?: string }

/** The real path of `p`, or of its nearest existing ancestor joined with the
 *  rest. ".." is resolved physically, as the kernel does (round 8): link/..
 *  is the parent of the link's target, not the directory holding the link. */
export function realOrParent(p: string): string {
  let at = "/"
  const parts = (isAbsolute(p) ? p : resolve(p)).split("/").filter((s) => s && s !== ".")
  let hops = 0
  while (parts.length) {
    const part = parts.shift()!
    if (part === "..") { at = dirname(at); continue }
    const next = join(at, part)
    try { at = realpathSync.native(next); continue } catch {}
    // A dangling symlink (round 12): follow its target (up to 40 hops), so a
    // write through it is judged where it lands, not where the link sits.
    let target: string | undefined
    try { if (lstatSync(next).isSymbolicLink()) target = readlinkSync(next) } catch {}
    if (target === undefined || ++hops > 40) return lexical(join(next, ...parts))
    if (isAbsolute(target)) at = "/"
    parts.unshift(...target.split("/").filter((s) => s && s !== "."))
  }
  return at
}

/** The nearest existing ancestor's real path joined with the rest (lexical ".."). */
function lexical(p: string): string {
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

/** One glob path part of only * and ? as a pattern for a name, or undefined when it holds anything
 *  else a shell may expand (a class or a brace): it then matches anything. */
function globPart(part: string, fold: boolean): RegExp | undefined {
  if (/[[\]{}]/.test(part)) return undefined
  const out = part.replace(/[.+^$()|\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")
  try { return new RegExp(`^${out}$`, fold ? "i" : "") } catch { return undefined }
}

/** Whether a glob below `dir` can match a symlink at any of its levels, as the shell would expand
 *  it now (names compared ignoring case, so it errs toward a match). Too many entries to look at
 *  counts as a match. */
function globLinks(dir: string, parts: string[]): boolean {
  let dirs = [dir]
  let seen = 0
  for (const part of parts) {
    const name = globPart(part, true)
    const next: string[] = []
    for (const d of dirs) {
      let names: string[] = []
      try { names = readdirSync(d) } catch { continue }
      for (const entry of names) {
        if (++seen > 10000) return true
        if (name && !name.test(entry)) continue
        const at = join(d, entry)
        try {
          if (lstatSync(at).isSymbolicLink()) return true
          if (statSync(at).isDirectory()) next.push(at)
        } catch {}
      }
    }
    if (!next.length) return false
    dirs = next
  }
  return false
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
    // Every redirection form (round 8): &>>, &>, N>>, N>|, N<>, N>&, N<&, N>, <<<, <<, <.
    const op = /^(?:&&|\|\||;;|&>>|&>|[0-9]*>>|[0-9]*>\||[0-9]*<>|[0-9]*>&|[0-9]*<&|[0-9]*>|<<<|<<|<|\||;|&|\(|\))/.exec(command.slice(i))
    if (op && (op[0].length > 1 || !/[0-9]/.test(c) || !cur)) {
      if (/^[0-9]+$/.test(cur) && /^[<>]/.test(op[0])) cur = ""
      push(); out.push(op[0].replace(/^[0-9]+/, "")); i += op[0].length; continue
    }
    cur += c; i++
  }
  push()
  return out
}

/** The end of a parenthesised group opened at `open` (an index of "("), quotes and escapes skipped, or undefined. */
function groupEnd(command: string, open: number): number | undefined {
  let depth = 0
  for (let i = open; i < command.length; i++) {
    const c = command[i]!
    if (c === "\\") { i++; continue }
    if (c === "'") { const end = command.indexOf("'", i + 1); if (end < 0) return undefined; i = end; continue }
    if (c === '"') { let j = i + 1; for (; j < command.length && command[j] !== '"'; j++) if (command[j] === "\\") j++; if (j >= command.length) return undefined; i = j; continue }
    if (c === "(") depth++
    else if (c === ")" && --depth === 0) return i
  }
  return undefined
}
/** Whether text holds a "|" outside quotes and escapes. */
const hasBar = (text: string) => /\|/.test(text.replace(/\\.|'[^']*'|"(?:\\.|[^"\\])*"/g, ""))
const GROUP_KEYWORDS = /^(?:if|then|else|elif|fi|do|done|while|until|for|in|case|esac|function|time|coproc|repeat|select|exec|nohup|command|builtin|sudo|env|-p|[0-9]+|!|\{|\})$/

/** Keywords before a command's name. "for" and "select" are not among them: their word list is judged as a write (round 4). */
const NAME_KEYWORDS = /^(?:if|then|else|elif|fi|do|done|while|until|case|esac|function|coproc|repeat|[0-9]+|!|\{|\})$/
/** The options of a prefix command that take the next word as their value. */
const PREFIX_VALUES: Record<string, RegExp> = { sudo: /^-[ugCDhprTU]$/, env: /^-[uCS]$/, nice: /^-n$/, timeout: /^-[sk]$/, stdbuf: /^-[ioe]$/ }

/** The name of the command a simple command's words run (keywords, assignments and prefixes such as
 *  sudo or env skipped with their options), or "" when none is left; "for" or "select" for a loop's word list. */
function commandName(words: string[]): string {
  let w = words.map((x) => (shellWords(x) ?? [x]).join(""))
  while (w.length && (NAME_KEYWORDS.test(w[0]!) || ASSIGNMENT.test(w[0]!))) w = w.slice(1)
  while (w.length && PREFIXES.has(w[0]!)) {
    const values = PREFIX_VALUES[w[0]!]
    w = w.slice(1)
    while (w.length && (w[0]!.startsWith("-") || ASSIGNMENT.test(w[0]!) || /^[0-9]+[smhd]?$/.test(w[0]!))) w = w.slice(values?.test(w[0]!) ? 2 : 1)
  }
  return (w[0] ?? "").split("/").pop() ?? ""
}

/** T291: the static text before each zsh or extglob glob group in a command (open-(goal|x), @(a|b),
 *  +(…), !(…), *(…), ?(…), zsh's (a|b) as an argument), read from the raw command with quotes and
 *  escapes skipped when matching its parentheses. A group glued to a word counts; one standing
 *  alone counts when it holds a "|" and follows an argument, never a keyword. $( and =( are not
 *  groups, nor is an empty (). Only a word that may be written counts (round 3): an output
 *  redirection's target (round 4: an input one is read), or a word of a command that is not read-only (cat, ls, head and the like may read the
 *  store); a heredoc's body is text, never read. This only feeds a refusal: the command is still
 *  parsed as before. */
export function globGroups(command: string): string[] {
  const out: string[] = []
  let start = 0
  let words: string[] = [] // the words read so far of the current simple command
  let redirected: "in" | "out" | false = false // the word being read is a redirection's target: read (<) or written (>, >>, >|, &>, <>)
  const heredocs: string[] = []
  const word = (i: number) => {
    const w = command.slice(start, i)
    if (w) { if (redirected) redirected = false; else words.push(w) }
    start = i + 1
  }
  const separate = (i: number) => { word(i); words = []; redirected = false }
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!
    if (c === "\\") { i++; continue }
    if (c === "'") { const end = command.indexOf("'", i + 1); if (end < 0) break; i = end; continue }
    if (c === '"') { let j = i + 1; for (; j < command.length && command[j] !== '"'; j++) if (command[j] === "\\") j++; i = j; continue }
    if (c === "(") {
      const end = groupEnd(command, i)
      const prev = command[i - 1]
      if (end !== undefined && end > i + 1 && prev !== "$" && prev !== "=") {
        const at = i > start && /[@+!*?]/.test(prev ?? "") ? i - 1 : i
        const prefix = command.slice(start, at)
        const before = command.slice(0, start).trimEnd()
        const last = before.split(/\s+/).pop() ?? ""
        const glued = prefix !== "" && !GROUP_KEYWORDS.test(prefix)
        const alone = prefix === "" && before !== "" && !/[;&|(){}<>]$/.test(before) && !GROUP_KEYWORDS.test(last) && hasBar(command.slice(i + 1, end))
        const written = redirected === "out" || (!redirected && !READ_ONLY.has(commandName(words)))
        if ((glued || alone || (at < i && hasBar(command.slice(i + 1, end)))) && written) out.push(prefix)
        i = end
        continue
      }
      separate(i)
      continue
    }
    if (c === "<" && command.startsWith("<<", i) && command[i + 2] !== "<") {
      // A heredoc: its body, from the next line to the delimiter, is skipped there.
      word(i)
      let j = i + 2
      if (command[j] === "-") j++
      while (command[j] === " " || command[j] === "\t") j++
      let k = j
      // a quoted delimiter is read whole, spaces and all ("END X")
      while (k < command.length && !/[\s;&|<>()]/.test(command[k]!)) {
        const q = command[k]
        if (q === "'" || q === '"') { const end = command.indexOf(q, k + 1); k = end < 0 ? command.length : end + 1 } else k++
      }
      heredocs.push(command.slice(j, k).replace(/['"\\]/g, ""))
      i = k - 1
      start = k
      continue
    }
    if (c === "\n" && heredocs.length) {
      separate(i)
      let at = i + 1
      for (const delimiter of heredocs.splice(0)) {
        for (;;) {
          const nl = command.indexOf("\n", at)
          const line = command.slice(at, nl < 0 ? command.length : nl)
          at = nl < 0 ? command.length : nl + 1
          if (line.replace(/^\t+/, "") === delimiter || nl < 0) break
        }
      }
      i = at - 1
      start = at
      continue
    }
    if (c === ">" || c === "<") {
      word(i)
      // an input redirection (<, <&) reads its target; <> opens it for writing too
      const out = c === ">" || command[i + 1] === ">"
      if (command[i + 1] === "&" || command[i + 1] === ">" || command[i + 1] === "|") { i++; start = i + 1 }
      redirected = out ? "out" : "in"
      continue
    }
    if (c === "&" && command[i + 1] === ">") { word(i); continue }
    if (/[;&|\n)]/.test(c)) { separate(i); continue }
    if (/\s/.test(c)) word(i)
  }
  return out
}

/** T294: each <( … ) and >( … ) process substitution of a command (outermost only: a body may hold
 *  more), and the command with each replaced by the /dev/fd path the shell passes; undefined when it
 *  has none. Quotes, escapes and comments are skipped when matching parentheses; an unclosed one runs
 *  to the end. This only feeds a refusal: the command is still parsed as before. */
export function processSubstitutions(command: string): { inner: string[]; outer: string } | undefined {
  const n = command.length
  // The end of the quote, escape or comment at i, or undefined when there is none.
  const skip = (i: number): number | undefined => {
    const c = command[i]
    if (c === "\\") return i + 2
    if (c === "'") { const end = command.indexOf("'", i + 1); return end < 0 ? n : end + 1 }
    if (c === '"') { let j = i + 1; for (; j < n && command[j] !== '"'; j++) if (command[j] === "\\") j++; return j + 1 }
    if (c === "#" && (i === 0 || /[\s;&|()<>]/.test(command[i - 1]!))) { const end = command.indexOf("\n", i); return end < 0 ? n : end }
    return undefined
  }
  const inner: string[] = []
  let outer = ""
  let from = 0
  for (let i = 0; i < n; ) {
    const s = skip(i)
    if (s !== undefined) { i = s; continue }
    if ((command[i] === "<" || command[i] === ">") && command[i + 1] === "(") {
      let depth = 0
      let j = i + 1
      while (j < n) {
        const t = skip(j)
        if (t !== undefined) { j = t; continue }
        if (command[j] === "(") depth++
        else if (command[j] === ")" && --depth === 0) break
        j++
      }
      inner.push(command.slice(i + 2, j))
      outer += `${command.slice(from, i)}/dev/fd/63`
      from = i = Math.min(j + 1, n)
      continue
    }
    i++
  }
  return inner.length ? { inner, outer: outer + command.slice(from) } : undefined
}

/** How deeply process substitutions may nest before the guard refuses instead of reading them. */
const MAX_SUBSTITUTION_DEPTH = 16
/** How many (directory, body) checks the process-substitution pass may make in one top-level call
 *  before it refuses instead: a relative cd at each level can double the directories per level. */
const MAX_SUBSTITUTION_CHECKS = 256

const SEPARATORS = new Set([";", "&&", "||", "|", "&", "(", ")", ";;"])
/** Commands that never write: their path arguments may name the host store (to read it). Everything else is deny by default. */
const READ_ONLY = new Set(["ls", "cat", "head", "tail", "less", "more", "stat", "wc", "file", "grep", "egrep", "fgrep", "rg", "du", "df", "realpath", "readlink", "basename", "dirname", "test", "[", "echo", "printf", "diff", "cmp", "shasum", "sha256sum", "md5", "md5sum", "jq", "true", "false", "pwd", "which", "type"])
const INTERPRETERS = /^(?:python3?|node|bun|deno|ruby|perl|php|osascript|awk|gawk)$/
const OPAQUE = new Set(["eval", "source", ".", "xargs", "exec", "parallel", "watch", "script", "expect"])
const SHELLS = /^(?:sh|bash|zsh|dash|ksh|fish)$/
const KEYWORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "{", "}"])
const PREFIXES = new Set(["sudo", "env", "command", "nohup", "exec", "time", "builtin", "nice", "stdbuf", "timeout"])
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
const COPIES = /^(?:cp|install|rsync|mv|ln|gcp|gmv)$/

/** `targets`: paths a command writes, moves or removes (refused when the
 *  store is in them, they are in it, or they are it); `points`: paths it
 *  only points at (cd, workdir, VAR= values), refused when in the store. */
export type ShellTargets = { targets: string[]; unresolved: string[]; points?: string[]; copies?: string[] }

/** The paths a shell command may write or point a tool at, resolved against
 *  `cwd`: every redirection target, every environment assignment's value,
 *  and every argument of a command that is not read-only (including the value
 *  of `--opt=value`, `of=value` and `-oVALUE`). `unresolved` holds the ones
 *  that cannot be resolved statically. */
export function shellTargets(command: string, cwd: string, env: GuardEnv, depth = 0, reaches?: (dir: string, pattern: string) => string | undefined): ShellTargets {
  const result: ShellTargets = { targets: [], unresolved: [], points: [], copies: [] }
  const words = shellWords(command)
  if (!words) return { ...result, unresolved: [command] }
  // An assignment to HOME or XDG_DATA_HOME makes their later expansion untrusted.
  const trustEnv = !/(?:^|[\s;&|(])(?:export\s+)?(?:HOME|XDG_DATA_HOME)=/.test(command)
  let base: string | undefined = cwd
  const one = (word: string): string | undefined | null => {
    if (word === "/dev/null" || word === "-" || /^\/dev\/(?:std(?:out|err)|fd\/[0-9]+|tty)$/.test(word) || /^&?[0-9]+$/.test(word) || word === "") return null
    const glob = reaches && !/[$`]/.test(word) ? /[*?[\]{}]/.exec(word) : null
    if (!glob) {
      const expanded = expandStatic(word, env, trustEnv)
      if (expanded === undefined || (!isAbsolute(expanded) && !base)) return undefined
      return isAbsolute(expanded) ? expanded : `${base}/${expanded}`
    }
    // A glob or bracket (round 6): its literal directory and the pattern below
    // it decide. It is a target only when that directory can reach a guarded
    // path (it is in the store, or the pattern can name the way down to it,
    // T273); otherwise it is ordinary text, not a target.
    const lit = word.slice(0, glob.index)
    const cut = lit.includes("/") ? lit.lastIndexOf("/") + 1 : 0
    const dir = cut ? lit.slice(0, cut) : "."
    const expanded = expandStatic(dir, env, trustEnv)
    if (expanded === undefined || (!isAbsolute(expanded) && !base)) return undefined
    return reaches!(resolve(base ?? "/", expanded), word.slice(cut)) ?? null
  }
  const add = (word: string, write = true) => {
    const candidates = [word]
    const eq = word.indexOf("=")
    if (eq > 0) candidates.push(word.slice(eq + 1))
    if (/^-[A-Za-z]./.test(word)) candidates.push(word.slice(2))
    for (const c of candidates) {
      const r = one(c)
      if (r === undefined) { result.unresolved.push(word); return }
      if (r) (write ? result.targets : result.points!).push(r)
    }
  }
  let cmd: string[] = []
  const flush = () => {
    let w = cmd
    cmd = []
    const assign = () => { while (w.length && (KEYWORDS.has(w[0]!) || ASSIGNMENT.test(w[0]!))) { if (ASSIGNMENT.test(w[0]!)) add(w[0]!, false); w = w.slice(1) } }
    assign()
    while (w.length && PREFIXES.has(w[0]!)) {
      w = w.slice(1)
      while (w.length && (w[0]!.startsWith("-") || ASSIGNMENT.test(w[0]!) || /^[0-9]+[smhd]?$/.test(w[0]!))) { if (ASSIGNMENT.test(w[0]!)) add(w[0]!, false); w = w.slice(1) }
    }
    const name = (w[0] ?? "").split("/").pop() ?? ""
    const args = w.slice(1)
    if (!name) return
    if (name === "cd" || name === "pushd" || name === "popd") {
      // After "--" the next word is the directory, dash or not (round 12); a "--"
      // after the directory (cd slink --) does not unset it (T260).
      const end = args.indexOf("--")
      const first = args.findIndex((a) => a === "-" || !a.startsWith("-"))
      const dir = end >= 0 && (first < 0 || end < first) ? args[end + 1] : first >= 0 ? args[first] : undefined
      // T262: "cd -" and "cd -- -" go to OLDPWD, which the guard cannot know:
      // the directory is unknown (as for cd $VAR), never <cwd>/- or HOME.
      if (dir === "-") {
        result.unresolved.push(`${name} -`)
        base = undefined
        return
      }
      if (dir !== undefined) add(dir, false)
      const expanded = dir === undefined ? env.HOME : expandStatic(dir, env, trustEnv)
      base = expanded !== undefined && base ? resolve(base, expanded) : expanded !== undefined && isAbsolute(expanded) ? expanded : undefined
      if (name === "popd") base = undefined
      return
    }
    if (SHELLS.test(name)) {
      const i = args.indexOf("-c")
      if (i >= 0 && args[i + 1] !== undefined && depth < 3) {
        const inner = shellTargets(args[i + 1]!, base ?? cwd, env, depth + 1, reaches)
        if (!base) result.unresolved.push(...inner.targets, ...inner.points!, ...inner.copies!)
        else { result.targets.push(...inner.targets); result.points!.push(...inner.points!); result.copies!.push(...inner.copies!) }
        result.unresolved.push(...inner.unresolved)
      } else if (args.some((a) => !a.startsWith("-"))) result.unresolved.push(`${name} ${args.join(" ")}`)
      return
    }
    if (OPAQUE.has(name)) { result.unresolved.push(`${name} ${args.join(" ")}`); return }
    if (INTERPRETERS.test(name) && /write|open\(|>|unlink|rename|copy|rm|mkdir|chmod|symlink|system|exec|spawn/i.test(args.join(" "))) result.unresolved.push(`${name} …`)
    if (READ_ONLY.has(name)) return
    if (COPIES.test(name)) return copy(name, args)
    for (const a of args) add(a)
  }
  /** cp, mv, install, ln, rsync (round 10: fail closed, no option grammar).
   *  The plain form (only -f -i -n -p -v, and -s for ln; every source an
   *  existing regular file or a symlink to one) is judged by what it creates:
   *  dest/<basename> for a directory destination, else the destination.
   *  Any other form is judged by EVERY operand and option value, so a copy
   *  that only names a parent of the store (cp -R x ~/, rsync, --parents,
   *  -t, --backup-dir, ln -h) is refused. */
  const copy = (name: string, args: string[]) => {
    const flags = name === "ln" ? /^-[finpvs]+$/ : /^-[finpv]+$/
    // Everything after "--" is an operand, dash or not (round 11).
    const end = args.indexOf("--")
    const head = end < 0 ? args : args.slice(0, end)
    const operands = [...head.filter((a) => !a.startsWith("-") || a === "-"), ...(end < 0 ? [] : args.slice(end + 1))]
    const options = head.filter((a) => a.startsWith("-") && a !== "-")
    const fileOf = (word: string) => { const at = one(word); if (!at) return false; try { return statSync(at).isFile() } catch { return false } }
    const dest = operands.length > 1 ? operands[operands.length - 1]! : name === "ln" ? "." : undefined
    const sources = operands.length > 1 ? operands.slice(0, -1) : operands
    // rsync has no plain form: any rsync naming a parent of the store is refused.
    const plain = name !== "rsync" && dest !== undefined && sources.length > 0 && options.every((o) => flags.test(o)) && sources.every(fileOf)
    const push = (word: string) => { const r = one(word); if (r === undefined) result.unresolved.push(word); else if (r) result.copies!.push(r) }
    // A move, or a hard link, takes its SOURCE out of (or into) the store too:
    // every source is checked whatever the form (round 11).
    if (name === "mv" || name === "gmv" || (name === "ln" && !options.some((o) => /^-[A-Za-z]*s/.test(o) || o === "--symbolic"))) for (const s of sources) push(s)
    if (!plain) {
      for (const o of operands) push(o)
      for (const o of options) { const eq = o.indexOf("="); if (eq > 0) push(o.slice(eq + 1)); else if (/^-[A-Za-z]./.test(o)) push(o.slice(2)) }
      return
    }
    const at = one(dest!)
    if (at === undefined) { result.unresolved.push(dest!); return }
    if (at === null) return
    let dir = /\/$/.test(dest!)
    if (!dir) try { dir = statSync(at).isDirectory() } catch {}
    for (const s of sources) push(dir ? `${dest!.replace(/\/+$/, "")}/${s.split("/").pop()}` : dest!)
  }
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!
    if (SEPARATORS.has(w)) { flush(); continue }
    // A writing redirection's target (a duplicated fd number or "-" is not a path).
    if (/^(?:>>|>\||>|&>|&>>|<>|>&|<&)$/.test(w)) { const t = words[i + 1]; if (t !== undefined && !SEPARATORS.has(t)) { add(t, true); i++ }; continue }
    if (w === "<" || w === "<<" || w === "<<<") { i++; continue }
    if (w.includes("$(") || w.includes("`")) {
      // A substitution can run anything; recurse on what can be read of it.
      const inner = /\$\((.*)\)/.exec(w)?.[1] ?? w.replace(/`/g, "")
      const nested = shellTargets(inner, base ?? cwd, env, depth + 1, reaches)
      result.targets.push(...nested.targets); result.points!.push(...nested.points!); result.copies!.push(...nested.copies!); result.unresolved.push(...nested.unresolved)
    }
    cmd.push(w)
  }
  flush()
  return result
}

/** One path only the host may write. Its ancestors are guarded with it, for
 *  a write, move or removal of a parent reaches it, and so is any copy form
 *  that only names a parent. The store is a directory: everything inside it
 *  is guarded. A file is guarded itself alone, so a copy of it left beside it
 *  (a corrupt file moved aside) can still be removed. */
type Root = { dir: string; parts: string[]; folds: boolean[]; file: boolean; what: string }

/** The host's own paths, pinned at start; `check` refuses any tool write into them. */
export class HostGuard {
  private roots: Root[]
  private readonly exists: (p: string) => boolean
  private sensitive = /open-?goal|xdg|\.local\/share|delegation/i
  constructor(
    readonly hostHome: string,
    readonly env: GuardEnv,
    exists: (p: string) => boolean = existsSync,
    /** T214: single files only the host may write, each guarded exactly; the first is always the store. */
    files: readonly string[] = [],
  ) {
    this.exists = exists
    this.roots = [this.root(hostHome, false, "the goal host (its delegation record and GitHub mirror)"), ...files.map((file) => this.root(file, true, "the goal lineage store, which is written only by the engine"))]
  }

  private root(path: string, file: boolean, what: string): Root {
    const dir = realOrParent(path)
    const parts = dir.split("/").filter(Boolean)
    // A part that is not there (the lineage file before its first write) folds
    // as the nearest existing directory above it does, T273.
    let missing: boolean | undefined
    const folds = parts.map((name, i) => {
      if (missing !== undefined) return missing
      const swapped = swapCase(name)
      if (swapped !== name && this.exists(`/${[...parts.slice(0, i), swapped].join("/")}`)) return true
      if (this.exists(`/${parts.slice(0, i + 1).join("/")}`)) return false
      const parent = `/${parts.slice(0, i).join("/")}`
      const upper = swapCase(parent)
      missing = upper !== parent && this.exists(upper)
      return missing
    })
    return { dir, parts, folds, file, what }
  }

  /** Where a canonical path stands to a guarded path: "in" (it or inside it), "above" (an ancestor of it), or undefined. */
  private relation(real: string, root: Root): "in" | "above" | undefined {
    const p = real.split("/").filter(Boolean)
    const n = Math.min(p.length, root.parts.length)
    for (let i = 0; i < n; i++) {
      const a = p[i]!, b = root.parts[i]!
      if (root.folds[i]! ? a.toLowerCase() !== b.toLowerCase() : a !== b) return undefined
    }
    return p.length >= root.parts.length ? "in" : "above"
  }
  /** The guarded path a glob reaches: `real` is its literal directory and
   *  `pattern` the rest. A directory inside the store reaches it. A directory
   *  above a guarded path reaches it when each part of the pattern can name
   *  the next part on the way down to it, matched by name (T273), so
   *  goal-lineage.json.corrupt-* beside the lineage file is not the file, and
   *  a pattern deeper than a file names nothing in it. What the match cannot
   *  read for sure fails closed. */
  private reach(real: string, pattern = ""): string | undefined {
    const depth = real.split("/").filter(Boolean).length
    const parts = pattern.split("/").filter(Boolean)
    // Fail closed, as before T273 (round 2 review): a pattern the name match cannot read for sure
    // (a character class, a brace, which may hold a slash, a "." or ".." part, "**"), or one that
    // can match a symlink, reaches every guarded path its directory is above.
    let opaque: boolean | undefined
    const unsure = () => (opaque ??= /[[\]{}]/.test(pattern) || parts.some((p) => p === "." || p === ".." || p === "**") || globLinks(real, parts))
    for (const root of this.roots) {
      const r = this.relation(real, root)
      if (!r || (r === "in" && root.file)) continue
      if (r === "in" || unsure()) return root.dir
      const below = root.parts.slice(depth)
      if (root.file && parts.length > below.length) continue
      if (parts.every((part, i) => i >= below.length || (globPart(part, root.folds[depth + i]!)?.test(below[i]!) ?? true))) return root.dir
    }
    return undefined
  }
  /** The guarded path a path as written relative to `cwd` lands in. With
   *  `above`, an ancestor counts too (writing, moving or removing a parent
   *  reaches it). A file is landed in only by itself. Resolved by realpath, a
   *  missing tail through its nearest existing parent. */
  private guarded(p: string, cwd: string, above: boolean): Root | undefined {
    const real = realOrParent(isAbsolute(p) ? p : `${cwd}/${p}`)
    for (const root of this.roots) {
      const r = this.relation(real, root)
      if (r === "in" || (above && r === "above")) return root
    }
    return undefined
  }
  /** Whether a path, as written relative to `cwd`, lands in a guarded path;
   *  with `above`, also whether it is an ancestor of the store. */
  covers(p: string, cwd: string, above = false): boolean {
    return this.guarded(p, cwd, above) !== undefined
  }

  /** The refusal for one tool call, or undefined. `nest` is internal: the process-substitution
   *  depth reached, the (directory, command) pairs already judged harmless in this call, and the
   *  count of (directory, body) checks made in this call (shared across every level). */
  check(tool: string, input: any, cwd: string, nest: { depth: number; seen: Set<string>; checks: { n: number } } = { depth: 0, seen: new Set(), checks: { n: 0 } }): string | undefined {
    const refuse = (root: Root) => `That path belongs to ${root.what}. No agent may write it, by any spelling.`
    if (tool === "shell" || tool === "bash" || tool === "execute") {
      const command = typeof input?.command === "string" ? input.command : ""
      if (!command) return undefined
      const workdir = typeof input?.workdir === "string" ? resolve(cwd, input.workdir) : cwd
      const inside = this.guarded(workdir, cwd, false)
      if (inside) return `${refuse(inside)} (the command would run inside it)`
      const found = shellTargets(command, workdir, this.env, 0, (dir, pattern) => this.reach(realOrParent(dir), pattern))
      const hit = found.targets.map((t) => this.guarded(t, cwd, true)).find(Boolean) ?? found.points!.map((t) => this.guarded(t, cwd, false)).find(Boolean)
      if (hit) return refuse(hit)
      // What a copy creates, or the parent a copy form only names.
      const copied = found.copies!.find((t) => this.guarded(t, cwd, true))
      const copy = copied === undefined ? undefined : this.guarded(copied, cwd, true)!
      if (copy) return copy.file ? (this.guarded(copied!, cwd, false) ? `${refuse(copy)} (the copy would replace it)` : `${refuse(copy)} (a copy into its directory: use a plain file copy)`) : `${refuse(copy)} (copy into a parent of the goal store: use a plain file copy or a path outside it)`
      // Read the words as the shell will (quotes and escapes gone), so a split
      // spelling like open''-goal still counts.
      if (found.unresolved.length && this.sensitive.test((shellWords(command) ?? [command]).join(" ")))
        return `${refuse(this.roots[0]!)} This command writes a target the host cannot resolve before it runs (${found.unresolved.slice(0, 2).join(", ").slice(0, 120)}); write it with a plain path.`
      // T291: a separate pass that only refuses. A zsh or extglob group (open-(goal|x), @(a|b))
      // is read above as a subshell, so its word is judged here: its static directory, resolved
      // against the workdir and every directory the command points at, may not be in or above a
      // guarded path. A directory that cannot be read statically fails closed on a guarded spelling.
      const trustEnv = !/(?:^|[\s;&|(])(?:export\s+)?(?:HOME|XDG_DATA_HOME)=/.test(command)
      for (const prefix of globGroups(command)) {
        const words = shellWords(prefix)
        const lit = words?.join("")
        const dir = lit === undefined ? undefined : lit.includes("/") ? lit.slice(0, lit.lastIndexOf("/") + 1) : "."
        const expanded = dir === undefined || /[()]/.test(dir) ? undefined : expandStatic(dir, this.env, trustEnv)
        const bases = expanded === undefined ? [] : isAbsolute(expanded) ? [expanded] : [workdir, ...found.points!].map((b) => resolve(b, expanded))
        const root = bases.map((b) => { const real = realOrParent(b); return this.roots.find((r) => { const at = this.relation(real, r); return at === "above" || (at === "in" && !r.file) }) }).find(Boolean)
        const glob = "a zsh or extglob alternation glob near it; name the path plainly"
        if (root) return `${refuse(root)} (${glob})`
        if (expanded === undefined && this.sensitive.test((shellWords(command) ?? [command]).join(" "))) return `${refuse(this.roots[0]!)} (${glob})`
      }
      // T294: a separate pass that only refuses. Each process substitution's command is checked on
      // its own, from the workdir and every directory the command points at, and so is the command
      // around it with the /dev/fd path in its place. Neither changes the outer parse or its cwd.
      // Each (directory, body) pair is judged once per call. Nesting deeper than
      // MAX_SUBSTITUTION_DEPTH, or more than MAX_SUBSTITUTION_CHECKS checks in one call, is refused
      // unread (fail closed). Distinct directories (a relative cd at each level) can still double the
      // pairs per level, so the check budget, not the de-duplication, is what bounds the work.
      const subs = processSubstitutions(command)
      if (subs) {
        if (nest.depth >= MAX_SUBSTITUTION_DEPTH) return `${refuse(this.roots[0]!)} (process substitutions nested too deeply to read, over ${MAX_SUBSTITUTION_DEPTH} levels; unnest them)`
        const deeper = { depth: nest.depth + 1, seen: nest.seen, checks: nest.checks }
        for (const inner of subs.inner) for (const dir of new Set([workdir, ...found.points!.map((p) => resolve(workdir, p))])) {
          const key = `${dir}\0${inner}`
          if (nest.seen.has(key)) continue
          if (++nest.checks.n > MAX_SUBSTITUTION_CHECKS) return `${refuse(this.roots[0]!)} (process substitutions too many to read, over ${MAX_SUBSTITUTION_CHECKS} checks; simplify them)`
          const r = this.check(tool, { command: inner, workdir: dir }, cwd, deeper)
          if (r) return r
          nest.seen.add(key)
        }
        return this.check(tool, { command: subs.outer, workdir }, cwd, nest)
      }
      return undefined
    }
    // A tool path is literal (no shell expansion); a leading ~ is read as home too.
    for (const p of targetPaths(tool, input, [])) {
      const root = this.guarded(p, cwd, true) ?? (/^~(?=\/|$)/.test(p) && this.env.HOME ? this.guarded(this.env.HOME + p.slice(1), cwd, true) : undefined)
      if (root) return refuse(root)
    }
    return undefined
  }
}
