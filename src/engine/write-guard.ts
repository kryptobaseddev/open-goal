// The run-state write guard's pure path readers: which goal-folder paths a tool call writes.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, normalize, relative } from "node:path"
import { NAME_KEYWORDS, shellWords } from "../server/host-guard"
import { LEGACY_GOALS_REL } from "./store-root"

export function targetPaths(tool: string, input: any, goalsRel: readonly string[], engineFiles: readonly string[] = [], archives: readonly string[] = [], projectRoot = ""): string[] {
  if (!input || typeof input !== "object") return []
  if ((tool === "edit" || tool === "write") && typeof input.path === "string") return [input.path]
  if (tool === "patch" && typeof input.patchText === "string") return [...input.patchText.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1]!.trim())
  if ((tool === "shell" || tool === "bash" || tool === "execute") && typeof input.command === "string") return shellWriteTargets(input.command, goalsRel, engineFiles, typeof input.workdir === "string" ? input.workdir : "", archives, projectRoot)
  return []
}

/**
 * A shell command is another write path into a live goal folder. Reads stay allowed: only a write-shaped use counts (redirect, tee,
 * in-place edit, mv/cp/rm, truncating fd, inline interpreter). `goalsRel` names every store covered, active and legacy. `archives`
 * (T247), among them, are guarded for writes alone: a cp out of one is a read, so only a cp into it counts.
 */
export function shellWriteTargets(input: string, goalsRel: readonly string[] = [LEGACY_GOALS_REL], engineFiles: readonly string[] = [], cwd = "", archives: readonly string[] = [], projectRoot = "", depth = 0, inherited?: ReadonlyMap<string, ShellVar>): string[] {
  const found = new Set<string>()
  // T382/T384: $(...) and backtick substitutions (shell code and unquoted heredoc bodies) run as commands with the variables
  // and cwd at that point; check each recursively (quoted heredoc bodies are literal). The same command/cwd/variables is
  // read once, so a heredoc with thousands of $(date) costs one substitution parse; a 256-level floor bounds nesting.
  const seen = new Set<string>()
  const varIds = new WeakMap<object, number>()
  let nextVarId = 0
  const scan = (text: string, atCwd: string, vars: ReadonlyMap<string, ShellVar> | undefined, level: number): void => {
    let varKey = ""
    if (vars) {
      if (vars instanceof VarEnv) varKey = String(vars.id)
      else {
        let id = varIds.get(vars)
        if (id === undefined) varIds.set(vars, (id = ++nextVarId))
        varKey = `m${id}`
      }
    }
    const key = `${atCwd}\x00${varKey}\x00${text}`
    if (seen.has(key)) return
    seen.add(key)
    // T380 round 3: a whole safe find expression (safe predicates and read-only -exec readers) is the only allowance.
    if (findAllowanceCommand(text, goalsRel, archives)) return
    // T360: comments and a note's heredoc body are text, not commands; a body fed to an interpreter or a shell is still read.
    // T376 round 5: read targets with bodies kept by main's rule only and by main || T376, and union them so the T376 rule
    // can never hide a later write main sees.
    const bodiesAreData = ac2NoteShape(text)
    const commands = bodiesAreData ? [withoutText(text, false)] : [withoutText(text, true, true), withoutText(text, true, false)]
    if (level < 256) for (const event of commandSubstitutionEvents(text, goalsRel, archives, atCwd, vars)) scan(event.content, event.cwd, event.vars, level + 1)
  for (const command of new Set(commands)) {
  // T388 review: index-only git rm --cached/--staged is not a removal of store files; blank it (same length) for pattern checks.
  const patternCommand = command.replace(/\bgit\s+rm\b[^;|&\n]*?(?:--cached|--staged)\b[^;|&\n]*/g, (m) => m.replace(/[^\n]/g, " "))
  // Engine-only files outside the project (lineage store): matched by name wherever the command puts it, write-shaped uses only; returned as real path.
  for (const file of new Set(engineFiles)) {
    const name = basename(file).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    // The name ends where the file does: a copy moved aside (goal-lineage.json.corrupt-<ts>)
    // is not the store, and may be removed.
    const writeish = [
      new RegExp(`>>?\\s*['"]?[^\\s'";|&)>]*${name}(?![\\w.-])`), // > path, >> path
      new RegExp(`\\btee\\b[^|;&]*${name}(?![\\w.-])`),
      new RegExp(`\\bsed\\b[^|;&]*-i[^|;&]*${name}(?![\\w.-])`),
      new RegExp(`\\b(?:mv|install|rm|truncate|touch|chmod|chown|ln|dd|shred|unlink)\\b[^|;&]*${name}(?![\\w.-])`), // move/remove/replace
      // copied TO: as a source it is only read, and with -t the directory comes first (the host guard parses that for real)
      new RegExp(`\\bcp\\b(?![^|;&]*\\s-t[\\s=])[^|;&]*[^\\s'"]*${name}(?![\\w.-])['"]?\\s*(?:$|[|;&)#])`),
      new RegExp(`['"][^'"]*${name}['"]\\s*,\\s*['"][wa]`), // open('<path>', 'w')
      new RegExp(`\\b(?:python3?|node|bun|deno|ruby|perl|php|tsx|ts-node|ts-node-esm)\\b[\\s\\S]*(?:\\.write\\(|open\\([^)]*['"][wa]|writeFile|appendFile|createWriteStream|unlink|remove|rename|>>?)[\\s\\S]*${name}(?![\\w.-])`),
      new RegExp(`\\b(?:python3?|node|bun|deno|ruby|perl|php|tsx|ts-node|ts-node-esm)\\b[\\s\\S]*${name}(?![\\w.-])[\\s\\S]*?(?:\\.write\\(|open\\([^)]*['"][wa]|writeFile|appendFile|createWriteStream|unlink|remove|rename)`),
    ]
    if (writeish.some((pattern) => pattern.test(patternCommand))) found.add(file)
  }
  for (const dir of new Set(goalsRel)) {
    const marker = new RegExp(`${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\/`, "g")
    for (const match of patternCommand.matchAll(marker)) {
      const rest = patternCommand.slice(match.index! + match[0].length)
      const tail = /^([^\s'";|&)>]+)/.exec(rest)?.[1]
      const relative = tail ? `${dir}/${tail}` : undefined
      if (!relative) continue
      const escaped = relative.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      const writeish = [
        new RegExp(`>>?\\s*['\"]?${escaped}`), // > path, >> path
        new RegExp(`\\btee\\b[^|;&]*${escaped}`), // tee path
        new RegExp(`\\bsed\\b[^|;&]*-i[^|;&]*${escaped}`), // sed -i path
        archives.includes(dir)
          ? new RegExp(`\\b(?:mv|install|rm|truncate|touch|chmod|chown|ln|dd)\\b[^|;&]*${escaped}|\\bcp\\b[^|;&]*\\s['"]?${escaped}['"]?\\s*(?:$|[|;&)#])`) // an archive: copied INTO only
          : new RegExp(`\\b(?:mv|cp|install|rm|truncate|touch|chmod|chown|ln|dd)\\b[^|;&]*${escaped}`), // move/remove/replace
        new RegExp(`[|>]\\s*['\"]?${escaped}`),
        new RegExp(`\\b(?:python3?|node|bun|deno|ruby|perl|php|tsx|ts-node|ts-node-esm)\\b[\s\S]*${escaped}[\s\S]*?(?:\\.write\\(|open\\([^)]*['\"][wa]|writeFile|appendFile|createWriteStream|>>?)`),
        new RegExp(`\\b(?:python3?|node|bun|deno|ruby|perl|php|tsx|ts-node|ts-node-esm)\\b[\s\S]*?(?:\\.write\\(|open\\([^)]*['\"][wa]|writeFile|appendFile|createWriteStream)[\s\S]*${escaped}`),
        // open('<path>', 'w') and friends put the write beside the path itself.
        // A bare open('<path>') is a READ; only a write call or an explicit
        // write mode counts (the sibling pattern below covers the mode).
        new RegExp(`(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|truncate)\\(\\s*['\"]${escaped}['\"]`),
        new RegExp(`['\"]${escaped}['\"]\\s*,\\s*['\"][wa]`),
        new RegExp(`\\b(?:python3?|node|bun|deno|ruby|perl|php|tsx|ts-node|ts-node-esm)\\b[\s\S]*?(?:writeFile|appendFile|createWriteStream|truncate|unlink|rename|copyFile)`),
      ].some((pattern) => pattern.test(patternCommand))
      if (writeish) found.add(relative)
    }
  }
  }
  // T380 round 3: main's decision runs through the unmodified main parser; the enhanced parse is a separate pass whose
  // findings are unioned with it, so new parsing can only add refusals (the safe-find allowance returned above).
  for (const path of resolvedWriteTargets(text, goalsRel, atCwd, archives, 0, projectRoot, vars)) found.add(path)
  for (const path of resolvedWriteTargets(text, goalsRel, atCwd, archives, 0, projectRoot, vars, true)) found.add(path)
  }
  scan(input, cwd, inherited, depth)
  return [...found]
}

/** T247: the commands whose operands are written (dd only through of=; cp, install and rsync only through the destination or -t). */
const WRITERS = /^(?:mv|cp|install|rsync|rm|rmdir|truncate|touch|chmod|chown|ln|dd|shred|unlink|tee)$/
/** T388 round 8: GNU coreutils that Homebrew may install with a leading g; the strip applies to these known names. */
const GNU_G_COREUTILS = new Set([
  "mv", "cp", "install", "rsync", "rm", "rmdir", "truncate", "touch", "chmod", "chown", "ln", "dd", "shred", "unlink", "tee",
  "find", "xargs", "sed", "mkdir", "rmdir", "mktemp", "ls", "cat", "head", "tail", "grep", "awk", "gawk", "sort", "split",
  "stat", "readlink", "realpath", "date", "printf", "echo", "env", "timeout", "stdbuf", "nice", "nohup", "base64", "shasum",
])
/** The basename of a command word with a Homebrew GNU g prefix stripped when the base is a known coreutil. */
const GNU_G_BASE = (word: string): string => {
  const base = word.split("/").pop() ?? ""
  return base.startsWith("g") && base.length > 1 && GNU_G_COREUTILS.has(base.slice(1)) ? base.slice(1) : base
}
const GNU_G_WORD = (word: string): string => {
  const slash = word.lastIndexOf("/")
  const base = word.slice(slash + 1)
  const stripped = base.startsWith("g") && base.length > 1 && GNU_G_COREUTILS.has(base.slice(1)) ? base.slice(1) : base
  return word.slice(0, slash + 1) + stripped
}
/** T363: shells whose -c string is read recursively like the outer command. */
const SHELLS = /^(?:bash|sh|zsh|dash|ksh)$/
/** T360: the commands that also reach a store through a parent of it (rm -rf .opencode, find . -delete): removes, moves, recursive modes. */
const REMOVERS = /^(?:rm|rmdir|mv|shred|unlink)$/
/** What find -exec or xargs may run on store paths and only read. */
const READERS = /^(?:cat|head|tail|less|more|stat|wc|file|grep|egrep|fgrep|rg|ls|du|realpath|readlink|basename|dirname|test|\[|echo|printf|diff|cmp|shasum|sha256sum|md5|md5sum|jq|true|false)$/
// T380: find's escaped or quoted semicolon terminator, kept as a word so the whole find expression stays one command.
const FIND_EXEC_END = "\x03"
/** T380: find's own glob matching: * and ? cross / (and match a leading dot); [..] classes work; malformed fails closed. */
const findGlobMatch = (pattern: string, text: string, icase = false): boolean => {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  let re = "^"
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!
    if (ch === "\\") { re += i + 1 < pattern.length ? esc(pattern[++i]!) : "\\\\"; continue }
    if (ch === "*") { re += ".*"; continue }
    if (ch === "?") { re += "."; continue }
    if (ch === "[") {
      let j = i + 1
      let cls = ""
      if (pattern[j] === "!" || pattern[j] === "^") { cls += "^"; j++ }
      if (pattern[j] === "]") { cls += "\\]"; j++ }
      for (; j < pattern.length && pattern[j] !== "]"; j++) {
        const c = pattern[j]!
        if (c === "\\" || c === "[") cls += `\\${c}`
        else cls += c
      }
      if (j >= pattern.length) { re += "\\["; continue }
      re += `[${cls}]`
      i = j
      continue
    }
    re += esc(ch)
  }
  try { return new RegExp(`${re}$`, icase ? "i" : "").test(text) } catch { return true }
}
/** T380: a find -exec command that only reads: a known reader with no code-loading options, or node --check alone. */
const findExecSafe = (words: string[]): boolean => {
  const cmd = (words[0] ?? "").split("/").pop() ?? ""
  if (!cmd) return false
  const rest = words.slice(1)
  if (cmd === "node") {
    if (rest[0] !== "--check") return false
    for (let i = 1; i < rest.length; i++) if (rest[i] !== "{}" && rest[i] !== "--") return false
    return true
  }
  if (!READERS.test(cmd)) return false
  // Known readers have no code-loading options; file -C writes a compiled magic file, so it is not read-only.
  if (cmd === "file" && rest.some((a) => /^-(?:[A-Za-z]*C|--compile)/.test(a))) return false
  return true
}
/** T380: a whole find expression made only of safe predicates (-type, -name, -path that never matches a store file) and
 *  read-only -exec/-execdir commands; no -delete, -ok, negation, grouping or unknown predicate. */
const findExpressionSafe = (expr: string[], nameHitsStore: (p: string, icase: boolean) => boolean, pathHitsStore: (p: string, icase: boolean) => boolean): boolean => {
  let i = 0
  while (i < expr.length) {
    const t = expr[i]!
    if (t === "-type") {
      const a = expr[i + 1]
      if (a === undefined || !/^[bcdpflsD](?:,[bcdpflsD])*$/.test(a)) return false
      i += 2
      continue
    }
    if (t === "-name" || t === "-iname" || t === "-path" || t === "-ipath" || t === "-wholename" || t === "-iwholename") {
      const p = expr[i + 1]
      if (p === undefined) return false
      const ic = t === "-iname" || t === "-ipath" || t === "-iwholename"
      if (t === "-name" || t === "-iname" ? nameHitsStore(p, ic) : pathHitsStore(p, ic)) return false
      i += 2
      continue
    }
    if (t === "-exec" || t === "-execdir") {
      const words: string[] = []
      let j = i + 1
      let ended = false
      while (j < expr.length) {
        const a = expr[j]!
        if (a === FIND_EXEC_END) { ended = true; j++; break }
        if (a === "+" && words.length > 0 && words[words.length - 1] === "{}") { ended = true; j++; break }
        words.push(a)
        j++
      }
      if (!ended || !findExecSafe(words)) return false
      i = j
      continue
    }
    return false
  }
  return true
}
/** T380: the expression's name/path/regex filters all exclude store files, with at least one filter and no negation,
 *  alternation or grouping that could let a store file through. */
const findFilterExcludesStore = (
  expr: string[],
  nameHitsStore: (p: string, icase: boolean) => boolean,
  pathHitsStore: (p: string, icase: boolean) => boolean,
  regexHitsStore: (p: string, icase: boolean) => boolean,
): boolean => {
  let i = 0
  let hasPattern = false
  while (i < expr.length) {
    const t = expr[i]!
    if (t === "!" || t === "-not" || t === "-o" || t === "-or" || t === "\x01" || t === "\x02") return false
    if (t === "-exec" || t === "-execdir" || t === "-ok" || t === "-okdir") {
      let j = i + 1
      while (j < expr.length && expr[j] !== FIND_EXEC_END && !(expr[j] === "+" && j > i + 1 && expr[j - 1] === "{}")) j++
      i = j + 1
      continue
    }
    if (t === "-name" || t === "-iname" || t === "-path" || t === "-ipath" || t === "-wholename" || t === "-iwholename") {
      const p = expr[i + 1]
      if (p === undefined) return false
      hasPattern = true
      const ic = t === "-iname" || t === "-ipath" || t === "-iwholename"
      if (t === "-name" || t === "-iname" ? nameHitsStore(p, ic) : pathHitsStore(p, ic)) return false
      i += 2
      continue
    }
    if (t === "-regex" || t === "-iregex") {
      const p = expr[i + 1]
      if (p === undefined) return false
      hasPattern = true
      if (regexHitsStore(p, t === "-iregex")) return false
      i += 2
      continue
    }
    i++
  }
  return hasPattern
}
/** One glob path part of * and ? as a pattern for a name; a class or anything unreadable matches any name (fails closed). */
const globPart = (part: string) => {
  if (/[[\]{}]/.test(part)) return /^/
  try { return new RegExp(`^${part.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`) } catch { return /^/ }
}
const PREFIX_WORDS = new Set(["sudo", "env", "command", "nohup", "exec", "time", "builtin", "nice", "stdbuf", "timeout"])
/** T363: sudo options that take a following argument (e.g. `sudo -u root rm ...`); skipped with that argument. */
const SUDO_ARG_OPTIONS = new Set(["-u", "-g", "-p", "-C", "-D", "-R", "-T", "-r", "-t", "-U", "--user", "--group", "--prompt", "--close-from", "--chdir", "--chroot", "--command-timeout", "--role", "--type", "--other-user", "--host"])
const OPERATORS = new Set([";", "&&", "||", "|", "&", "(", ")", ";;"])
const REDIRECTS = /^(?:>>|>\||>|&>|&>>|<>|>&)$/
const NAME_VALUE = /^(?:export\s+|local\s+|readonly\s+|declare\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s
/** Heredoc bodies fed straight to a shell (bash/sh/zsh <<EOF, sh -s <<EOF, cat <<EOF | sh): the body is script code. */
const shellHeredocBodies = (command: string): string[] => {
  const out: string[] = []
  const lines = command.split("\n")
  const feedsShell = (line: string): boolean => {
    let words = shellWords(line)
    // bash -c "$(cat <<EOF — the quote stays open across the heredoc; the shell word reader rejects the line, so fall back to a shell name before the heredoc.
    if (!words) return /(?:^|[|;&(]\s*)(?:[^\s]*\/)?(?:bash|sh|zsh|dash|ksh)(?=\s)/.test(line)
    if (!words.length) return false
    for (let i = 0; i < words.length; i++) {
      const w = words[i]!
      if (i === 0 || w === "|" || w === ";" || w === "&&" || w === "||" || w === "&") {
        let k = i === 0 ? 0 : i + 1
        while (k < words.length) {
          if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k]!)) { k++; continue }
          const prefix = GNU_G_BASE(words[k]!)
          if (!PREFIX_WORDS.has(prefix)) break
          // T388 round 8/9/10: wrappers with options and arguments (g-prefixed too) are skipped before the command word.
          if (prefix === "timeout") {
            k++
            while (k < words.length && words[k]!.startsWith("-")) {
              const opt = words[k++]!
              if (opt === "-s" || opt === "-k" || opt === "--signal" || opt === "--kill-after") k++
            }
            if (k < words.length) k++
            continue
          }
          if (prefix === "stdbuf") {
            k++
            while (k < words.length && words[k]!.startsWith("-")) {
              const opt = words[k++]!
              if (opt === "-i" || opt === "-o" || opt === "-e") k++
            }
            continue
          }
          if (prefix === "nice") {
            k++
            while (k < words.length && words[k]!.startsWith("-") && words[k] !== "-") {
              const opt = words[k++]!
              if (opt === "-n" || opt === "--adjustment") k++
              else if (opt === "--") break
            }
            continue
          }
          if (prefix === "env") {
            k++
            while (k < words.length) {
              if (words[k]!.startsWith("-") && words[k] !== "-") {
                const opt = words[k++]!
                if (opt === "--") break
                if (opt === "-u" || opt === "-C" || opt === "--unset" || opt === "--chdir") { k++; continue }
                if (opt === "-S" || opt === "--split-string") {
                  const str = words[k]
                  if (str === undefined) break
                  const split = shellWords(str) ?? [str]
                  words.splice(k, 1, ...split)
                  continue
                }
                if (opt.startsWith("--split-string=")) {
                  const split = shellWords(opt.slice("--split-string=".length)) ?? [opt.slice("--split-string=".length)]
                  words.splice(k, 0, ...split)
                  continue
                }
                if (opt.startsWith("-S") && opt.length > 2) {
                  const split = shellWords(opt.slice(2)) ?? [opt.slice(2)]
                  words.splice(k, 0, ...split)
                  continue
                }
                if (opt.startsWith("--chdir=") || opt.startsWith("--unset=")) continue
                continue
              }
              if (/^[^=\s]+=[\s\S]*$/.test(words[k]!)) { k++; continue }
              break
            }
            continue
          }
          k++
        }
        const base = GNU_G_BASE(words[k] ?? "")
        if (SHELLS.test(base)) return true
      }
    }
    return false
  }
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    let op = -1, quote: string | undefined
    // T388 round 8: a heredoc inside $(...) within double quotes (bash -c "$(cat <<EOF ...)") is still a heredoc.
    const subQuotes: string[] = []
    let subDepth = 0
    for (let j = 0; j < line.length; j++) {
      const c = line[j]!
      if (quote) {
        if (quote === '"' && c === "$" && line[j + 1] === "(") { subQuotes.push(quote); quote = undefined; subDepth++; j++; continue }
        if (c === quote) quote = undefined
        else if (c === "\\" && quote === '"') j++
        continue
      }
      if (c === "$" && line[j + 1] === "(") { subDepth++; j++; continue }
      if (c === ")" && subDepth > 0) {
        subDepth--
        if (subQuotes.length && subDepth === subQuotes.length - 1) quote = subQuotes.pop()
        continue
      }
      if (c === "\\") { j++; continue }
      if (c === "'" || c === '"') { quote = c; continue }
      if (line.startsWith("<<<", j)) { j += 2; continue }
      if (line.startsWith("<<", j)) { op = j; break }
    }
    if (op < 0) { i++; continue }
    let k = op + 2
    const stripTabs = line[k] === "-"
    if (stripTabs) k++
    while (k < line.length && (line[k] === " " || line[k] === "\t")) k++
    let delim = ""
    for (; k < line.length && !/[\s;&|<>()]/.test(line[k]!); k++) {
      const c = line[k]!
      if (c === "'" || c === '"') { const e = line.indexOf(c, k + 1); if (e < 0) return out; delim += line.slice(k + 1, e); k = e; continue }
      if (c === "\\") { k++; if (k < line.length) delim += line[k]!; continue }
      delim += c
    }
    if (!delim) { i++; continue }
    let end = -1
    for (let j = i + 1; j < lines.length; j++) {
      const candidate = stripTabs ? lines[j]!.replace(/^\t+/, "") : lines[j]!
      if (candidate === delim) { end = j; break }
    }
    if (end < 0) break
    if (feedsShell(line)) out.push(lines.slice(i + 1, end).join("\n"))
    i = end + 1
  }
  return out
}

/** The command without its comments and heredoc bodies (text, never run here); quotes and escapes are kept as written. With
 *  `keepRun`, a heredoc on a line that names an interpreter, a shell, eval, source or xargs, or a variable command such as
 *  `"$PY" -`, keeps its body: that body runs. T371 adds tsx/ts-node and the variable command form. */
const RUNNERS = String.raw`(?:[^\s;&|()<>'"]*/)?(?:python[\d.]*|node|bun|deno|ruby|perl|php|osascript|awk|gawk|sh|bash|zsh|dash|ksh|fish|eval|source|xargs|tsx|ts-node|ts-node-esm|jiti)`
const RUNS_BODY = new RegExp(String.raw`(?:^|[\s;&|(])${RUNNERS}(?=[\s;&|)<]|$)`)
const RUNS_VAR = /(?:^|[|;&]\s*)(?:(?:sudo|env|command|nohup|time|exec)\s+(?:-\S+\s+)*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*)?(?:"\$(?:\{?[A-Za-z_][A-Za-z0-9_]*\}?)"|'\$(?:\{?[A-Za-z_][A-Za-z0-9_]*\}?)'|\$(?:\{?[A-Za-z_][A-Za-z0-9_]*\}?))(?=\s|$)/
const mainRunsBodyLine = (line: string) => RUNS_BODY.test(line) || RUNS_VAR.test(line)
// The file a heredoc line writes its body to (`cat > fix.py <<EOF`, `tee fix.py <<EOF`), when the same command runs it later.
const MAIN_NOT_RUN = /^(?:git|gh|cp|mv|rm|chmod|chown|touch|mkdir|ln|install|open|code|vim?|nano)$/
const mainSplitSegments = (text: string): string[] => {
  const out: string[] = []
  let start = 0
  let quote: string | undefined
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (quote) {
      if (c === "\\" && quote === '"') i++
      else if (c === quote) quote = undefined
      continue
    }
    if (c === "\\") { i++; continue }
    if (c === "'" || c === '"') { quote = c; continue }
    const next = text[i + 1]
    const cut = (n: number) => { out.push(text.slice(start, i)); i += n - 1; start = i + 1 }
    if (c === "\n" || c === ";") { cut(1); continue }
    if (c === "&") {
      if (next === "&") { cut(2); continue }
      const prev = text[i - 1]
      if (prev !== ">" && prev !== "<") cut(1)
      continue
    }
    if (c === "|" && next === "|") cut(2)
  }
  out.push(text.slice(start))
  return out.map((s) => s.trim()).filter(Boolean)
}
const mainSplitPipe = (segment: string): string[] => {
  const out: string[] = []
  let start = 0
  let quote: string | undefined
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i]!
    if (quote) {
      if (c === "\\" && quote === '"') i++
      else if (c === quote) quote = undefined
      continue
    }
    if (c === "\\") { i++; continue }
    if (c === "'" || c === '"') { quote = c; continue }
    if (c === "|") {
      out.push(segment.slice(start, i))
      if (segment[i + 1] === "&") i++
      start = i + 1
    }
  }
  out.push(segment.slice(start))
  return out.map((s) => s.trim()).filter(Boolean)
}
const mainRunsLater = (line: string, rest: string) => {
  const m = /(?:>>?|\btee(?:\s+-a)?)\s*['"]?([^\s;&|<>()'"]+)/.exec(line)
  const base = m?.[1]?.split("/").pop()
  if (!base) return false
  const names = new Set([base])
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  // A later command naming a heredoc file only runs it when it is not a reader or data consumer (cat F, git add F,
  // git commit -F F, gh ... --body-file F). T371 follows pipelines (cat F | bash), copies/moves (cp F /tmp/run.sh then
  // bash /tmp/run.sh) and python3 -m on a module written as F.py.
  const mentions = (text: string, name: string) => {
    if (new RegExp(String.raw`(?:^|[\s'"/<=])${esc(name)}(?![\w.-])`).test(text)) return true
    if (name.endsWith(".py")) {
      const stem = esc(name.slice(0, -3))
      if (/\bpython[\d.]*\b/.test(text) && new RegExp(String.raw`-m\s+["']?(?:[A-Za-z0-9_]+\.)*${stem}(?![\w.-])`).test(text)) return true
    }
    return false
  }
  for (const segment of mainSplitSegments(rest)) {
    if (![...names].some((name) => mentions(segment, name))) continue
    for (const stage of mainSplitPipe(segment)) {
      const words = stage.trim().split(/\s+/).map((w) => w.replace(/^['"]|['"]$/g, "")).filter(Boolean)
      while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) words.shift()
      const head = (words[0] ?? "").split("/").pop() ?? ""
      if (head === "cp" || head === "mv" || head === "install") {
        const operands = words.slice(1).filter((w) => !w.startsWith("-"))
        const dest = operands[operands.length - 1]
        if (dest && operands.length > 1) {
          const d = dest.replace(/\/+$/, "").split("/").pop()
          if (d) names.add(d)
        }
        continue
      }
      if (!READERS.test(head) && !MAIN_NOT_RUN.test(head)) return true
    }
  }
  return false
}

/** The command without its comments and heredoc bodies (text, never run here); quotes and escapes are kept as written. With
 *  `keepRun`, a heredoc on a line that names an interpreter, a shell, eval, source or xargs, or a variable command such as
 *  `"$PY" -`, keeps its body: that body runs. T371 adds tsx/ts-node and the variable command form. T376 parses command
 *  words (env/timeout prefixes, quoted and variable-path interpreters) and only treats a later command as running a
 *  heredoc script when it actually executes it. */
const RUNNER_BASE = new RegExp(String.raw`^(?:python[\d.]*|node|bun|deno|ruby|perl|php|osascript|awk|gawk|sh|bash|zsh|dash|ksh|fish|eval|source|xargs|tsx|ts-node|ts-node-esm|jiti)$`)
const prefixArgOptions = (prefix: string): Set<string> => {
  if (prefix === "sudo") return SUDO_ARG_OPTIONS
  if (prefix === "env") return new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"])
  if (prefix === "timeout") return new Set(["-s", "--signal", "-k", "--kill-after"])
  if (prefix === "nice") return new Set(["-n", "--adjustment"])
  if (prefix === "stdbuf") return new Set(["-i", "-o", "-e"])
  if (prefix === "time") return new Set(["-f", "--format", "-o", "--output"])
  return new Set()
}
const runnableName = (word: string) => RUNNER_BASE.test(word.replace(/^['"]|['"]$/g, "").split("/").pop() ?? "")
const WRAPPERS = /^(?:npx|bunx|pnpm|yarn|npm|uv|uvx)$/
// The file a heredoc line writes its body to (`cat > fix.py <<EOF`, `tee fix.py <<EOF`), when the same command runs it later.
const T376_NOT_RUN = /^(?:git|gh|cp|mv|rm|chmod|chown|touch|mkdir|ln|install|open|code|vim?|nano|pbcopy|pbpaste|xclip|xsel|wl-copy|cd|pushd|popd)$/
const CONTENT_READERS = /^(?:cat|head|tail|less|more|grep|egrep|fgrep|rg|cut|sort|uniq|tr|base64|xxd|od|strings|nl|rev|fold|column|tac|jq)$/
type ParsedStage = { head: string; args: string[]; redirects: string[]; outputs: string[]; all: string[] }
const parseTokens = (raw: string[]): ParsedStage | undefined => {
  const tokens: string[] = []
  const redirects: string[] = []
  const outputs: string[] = []
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i]!
    if (t === "<" || /^\d?<$/.test(t)) {
      if (raw[i + 1] !== undefined) redirects.push(raw[i + 1]!)
      i++
      continue
    }
    if (/^(?:\d?(?:>>?|>\||&>|&>>|<>))$/.test(t)) {
      if (raw[i + 1] !== undefined) outputs.push(raw[i + 1]!)
      i++
      continue
    }
    if (t === "(" || t === ")" || OPERATORS.has(t)) continue
    tokens.push(t)
  }
  let i = 0
  for (;;) {
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) i++
    const p = tokens[i]
    if (!p) break
    const pBase = p.replace(/^['"]|['"]$/g, "").split("/").pop() ?? p
    if (!PREFIX_WORDS.has(pBase)) break
    i++
    const argOptions = prefixArgOptions(pBase)
    while (i < tokens.length) {
      const t = tokens[i]!
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || /^\d+(?:\.\d+)?[smhd]?$/.test(t)) { i++; continue }
      if (t.startsWith("-") && t !== "-") {
        i++
        if (!t.includes("=") && argOptions.has(t) && i < tokens.length) i++
        continue
      }
      break
    }
  }
  if (i >= tokens.length) return undefined
  return { head: tokens[i]!, args: tokens.slice(i + 1), redirects, outputs, all: tokens }
}
const parseStage = (stage: string): ParsedStage | undefined => {
  const words = shellWords(stage)
  if (!words) {
    const simple = stage.trim().split(/\s+/).map((w) => w.replace(/^['"]|['"]$/g, "")).filter(Boolean)
    return simple.length ? { head: simple[0]!, args: simple.slice(1), redirects: [], outputs: [], all: simple } : undefined
  }
  return parseTokens(words)
}
const variableDataConsumer = (args: string[]) =>
  args.some((a) => /^(?:--body-file(?:=.*)?|--message(?:=.*)?|--file(?:=.*)?|-F)$/.test(a)) ||
  new Set(["pr", "commit", "add", "push", "issue", "release", "api", "comment", "edit", "create"]).has(args[0] ?? "")
const t376RunsBodyLine = (line: string) => {
  // T376 round 2: main's broad scan stays first: a runner named anywhere on the heredoc line (after |, in a keyword,
  // wrapper, prefix or redirect) runs the body.
  if (RUNS_BODY.test(line)) return true
  const cut = line.indexOf("<<")
  const words = shellWords(cut >= 0 ? line.slice(0, cut) : line)
  if (!words) return RUNS_BODY.test(line) || RUNS_VAR.test(line)
  const stages: string[][] = []
  let cur: string[] = []
  for (const w of words) {
    if (OPERATORS.has(w)) { if (cur.length) stages.push(cur); cur = [] }
    else cur.push(w)
  }
  if (cur.length) stages.push(cur)
  for (const stage of stages) {
    const parsed = parseTokens(stage)
    if (!parsed) continue
    if (runnableName(parsed.head)) return true
    if (/[$`]/.test(parsed.head)) {
      if (variableDataConsumer(parsed.args)) continue
      return true
    }
    if (WRAPPERS.test(parsed.head.replace(/^['"]|['"]$/g, "").split("/").pop() ?? "") && parsed.args.some((a) => runnableName(a))) return true
  }
  return false
}
const t376SplitSegments = (text: string): string[] => {
  const out: string[] = []
  let start = 0
  let quote: string | undefined
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (quote) {
      if (c === "\\" && quote === '"') i++
      else if (c === quote) quote = undefined
      continue
    }
    if (c === "\\") { i++; continue }
    if (c === "'" || c === '"') { quote = c; continue }
    const next = text[i + 1]
    const cut = (n: number) => { out.push(text.slice(start, i)); i += n - 1; start = i + 1 }
    if (c === "\n" || c === ";") {
      if (c === "\n" && /[|&]$/.test(text.slice(start, i).trimEnd())) continue
      cut(1)
      continue
    }
    if (c === "&") {
      if (next === "&") { cut(2); continue }
      const prev = text[i - 1]
      if (prev !== ">" && prev !== "<") cut(1)
      continue
    }
    if (c === "|" && next === "|") cut(2)
  }
  out.push(text.slice(start))
  return out.map((s) => s.trim()).filter(Boolean)
}
const t376SplitPipe = (segment: string): string[] => {
  const out: string[] = []
  let start = 0
  let quote: string | undefined
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i]!
    if (quote) {
      if (c === "\\" && quote === '"') i++
      else if (c === quote) quote = undefined
      continue
    }
    if (c === "\\") { i++; continue }
    if (c === "'" || c === '"') { quote = c; continue }
    if (c === "|") {
      out.push(segment.slice(start, i))
      if (segment[i + 1] === "&") i++
      start = i + 1
    }
  }
  out.push(segment.slice(start))
  return out.map((s) => s.trim()).filter(Boolean)
}
const t376RunsLater = (line: string, rest: string) => {
  const m = /(?:>>?|\btee(?:\s+-a)?)\s*['"]?([^\s;&|<>()'"]+)/.exec(line)
  const base = m?.[1]?.split("/").pop()
  if (!base) return false
  const names = new Set([base])
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const baseWord = (w: string) => w.replace(/^['"]|['"]$/g, "").replace(/\/+$/, "").split("/").pop() ?? ""
  const mentions = (text: string, name: string) => {
    if (new RegExp(String.raw`(?:^|[\s'"/<=])${esc(name)}(?![\w.-])`).test(text)) return true
    if (name.endsWith(".py")) {
      const stem = esc(name.slice(0, -3))
      if (new RegExp(String.raw`(?:^|[\s;&|(])-m\s*["']?(?:[A-Za-z0-9_]+\.)*${stem}(?![\w.-])`).test(text)) return true
    }
    return false
  }
  const mentionsAny = (text: string) => [...names].some((name) => mentions(text, name))
  const isNameWord = (w: string) => names.has(baseWord(w)) || mentionsAny(w)
  const moduleMatches = (args: string[]) => {
    for (const name of names) {
      if (!name.endsWith(".py")) continue
      const stem = name.slice(0, -3)
      const ok = (mod: string) => mod.replace(/^['"]|['"]$/g, "").split(".").pop() === stem
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!
        if (a === "-m" && args[i + 1] !== undefined) { if (ok(args[i + 1]!)) return true }
        else if (a.startsWith("-m") && a.length > 2 && ok(a.slice(2))) return true
      }
    }
    return false
  }
  const addAlias = (args: string[]) => {
    const operands = args.filter((a) => !a.startsWith("-"))
    if (operands.length < 2) return
    const dest = operands[operands.length - 1]!
    const src = operands[operands.length - 2]!
    if (!(dest.endsWith("/") || baseWord(dest) === "." || baseWord(dest) === "..") && (isNameWord(src) || operands.slice(0, -1).some(isNameWord))) {
      const d = baseWord(dest)
      if (d) names.add(d)
    }
  }
  const addOutputs = (outputs: string[]) => {
    for (const dest of outputs) {
      if (dest.endsWith("/") || baseWord(dest) === "." || baseWord(dest) === "..") continue
      const d = baseWord(dest)
      if (d) names.add(d)
    }
  }
  const optionExecutes = (args: string[]): boolean => {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!
      if (/^(?:-c|-e|-p|-r|--eval|--print|--require|--import|--loader|-f|--file)$/.test(a)) {
        const value = args[i + 1]
        if (value !== undefined && mentionsAny(value)) return true
      }
      if (/^(?:--import|--require|--loader|-r|-f|--file)=/.test(a) && mentionsAny(a.slice(a.indexOf("=") + 1))) return true
    }
    return false
  }
  const VALUE_OPTIONS = new Set(["-c", "-e", "-p", "-r", "--eval", "--print", "--require", "--import", "--loader", "-W", "-X", "--env-file", "--conditions", "-o", "-O", "-m", "-f", "--file", "--config", "--input-type"])
  const shellRunner = (runner: string) => /^(?:sh|bash|zsh|dash|ksh|fish)$/.test(runner)
  const positional = (args: string[], runner: string) => {
    let stdinForced = false
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!
      if (a === "-") return { stdin: true, script: undefined as string | undefined }
      if (a.startsWith("-") && a.length > 1) {
        if (shellRunner(runner) && /^-[A-Za-z]*s[A-Za-z]*$/.test(a)) stdinForced = true
        if (VALUE_OPTIONS.has(a)) i++
        else if (/^--(?:env-file|conditions|import|loader|require)=/.test(a)) { /* value included */ }
        continue
      }
      if (stdinForced) return { stdin: true, script: undefined as string | undefined }
      return { stdin: false, script: a as string | undefined }
    }
    return { stdin: true, script: undefined as string | undefined }
  }
  for (const segment of t376SplitSegments(rest.replace(/\\\r?\n/g, " "))) {
    if (!mentionsAny(segment)) continue
    if (/<\(/.test(segment)) return true
    let pipeHasName = false
    for (const stage of t376SplitPipe(segment)) {
      const parsed = parseStage(stage)
      if (!parsed) return true
      const rawHead = parsed.head
      const head = baseWord(rawHead)
      const args = parsed.args
      const stageText = [rawHead, ...args, ...parsed.redirects, ...parsed.outputs].join(" ")
      const mentionsHere = mentionsAny(stageText)
      const inputFromName = parsed.redirects.some(mentionsAny) || pipeHasName
      const dataCommand = T376_NOT_RUN.test(head) || /[$`]/.test(rawHead) && variableDataConsumer(args)
      if (/^(?:cp|mv|install|ln)$/.test(head)) { addAlias(args); pipeHasName = false; continue }
      if (dataCommand) { pipeHasName = false; continue }
      if (head === "xargs") {
        if (inputFromName) {
          let k = 0
          while (k < args.length && args[k]!.startsWith("-")) k += /^(?:-I|-n|-L|-P|-d|-E|-s|-a)$/.test(args[k]!) ? 2 : 1
          const inner = baseWord(args[k] ?? "")
          if (inner && !READERS.test(inner) && !T376_NOT_RUN.test(inner)) return true
        }
        pipeHasName = false
        continue
      }
      if (CONTENT_READERS.test(head)) {
        if (mentionsHere && parsed.outputs.length) addOutputs(parsed.outputs)
        pipeHasName = mentionsHere || pipeHasName
        continue
      }
      if (READERS.test(head)) {
        if (mentionsHere && parsed.outputs.length) addOutputs(parsed.outputs)
        pipeHasName = mentionsHere || pipeHasName
        continue
      }
      if (isNameWord(rawHead)) return true
      let runner = head
      let scriptArgs = args
      if (WRAPPERS.test(head) && args.length) {
        let k = 0
        while (k < args.length) {
          const a = args[k]!
          if ((a === "-p" || a === "--package") && k + 1 < args.length) { k += 2; continue }
          if (a.startsWith("-")) { k++; continue }
          break
        }
        if (k < args.length) {
          runner = baseWord(args[k]!)
          scriptArgs = args.slice(k + 1)
        }
      } else if ((head === "bun" || head === "npm" || head === "pnpm" || head === "yarn") && args.length) {
        const k = args.findIndex((t) => !t.startsWith("-"))
        if (k >= 0 && (args[k] === "run" || args[k] === "run-script" || args[k] === "test")) scriptArgs = args.slice(k + 1)
        else if (k >= 0 && (args[k] === "x" || args[k] === "exec")) {
          const restArgs = args.slice(k + 1)
          const p = restArgs.findIndex((t) => !t.startsWith("-"))
          if (p >= 0) { runner = baseWord(restArgs[p]!); scriptArgs = restArgs.slice(p + 1) }
        }
      } else if (head === "deno" && (args[0] === "run" || args[0] === "test")) {
        scriptArgs = args.slice(1)
      } else if ((head === "tsx" || head === "ts-node" || head === "ts-node-esm") && args[0] === "watch") {
        scriptArgs = args.slice(1)
      }
      const variable = /[$`]/.test(rawHead) || /[$`]/.test(runner)
      if (variable && variableDataConsumer(scriptArgs)) { pipeHasName = false; continue }
      if (!variable && !runnableName(runner) && runner !== ".") {
        // Any other command in a segment naming the script stays conservative, as in main.
        return true
      }
      if (optionExecutes(scriptArgs)) return true
      if (moduleMatches(scriptArgs)) return true
      if (scriptArgs.includes("-m") && scriptArgs.some(isNameWord)) return true
      const pos = positional(scriptArgs, runner)
      if (pos.script !== undefined && isNameWord(pos.script)) return true
      if (pos.stdin && inputFromName) return true
      pipeHasName = false
    }
  }
  return false
}

// T376 round 4: main's decision is the floor and unchanged (`main || t376Extra`); the only allowance is a whole-command
// match of an exact AC2 note-data shape (one command, no extra args, chains or globs). Anything else is main || T376.
const runsBodyLine = (line: string): boolean => mainRunsBodyLine(line) || t376RunsBodyLine(line)
const runsLater = (line: string, rest: string): boolean => mainRunsLater(line, rest) || t376RunsLater(line, rest)
const ac2NoteShape = (command: string): boolean => {
  if (!command.includes("<<")) return false
  const lines = command.replace(/\r\n/g, "\n").split("\n")
  const endOf = (from: number, tag: string): number => {
    for (let i = from; i < lines.length; i++) if (lines[i]!.replace(/^\t+/, "") === tag) return i
    return -1
  }
  const first = lines[0] ?? ""
  // T376 round 5: only quoted delimiters (an unquoted body would run $(...) and backticks), and only .md/.txt note names
  // (a note named build.js would be the script run by the docs shape).
  const quoted = "<<-?(?:'([A-Za-z_][A-Za-z0-9_]*)'|\"([A-Za-z_][A-Za-z0-9_]*)\")$"
  // Direct gh stdin heredoc: exactly `"$GH" pr create --body-file - <<'EOF'`, body, `EOF`, and nothing after.
  const gh = new RegExp(`^"\\$GH" pr create --body-file - ${quoted}`).exec(first)
  if (gh) {
    const tag = gh[1] ?? gh[2]!
    const end = endOf(1, tag)
    return end >= 1 && lines.slice(end + 1).every((line) => line === "")
  }
  // Note heredoc: exactly `cat > NAME.md <<'EOF'`, body, `EOF`, then exactly one exact AC2 data use of NAME.
  const note = new RegExp(`^cat > ([A-Za-z0-9_][A-Za-z0-9_.-]*\\.(?:md|txt)) ${quoted}`).exec(first)
  if (!note) return false
  const name = note[1]!
  const tag = note[2] ?? note[3]!
  const end = endOf(1, tag)
  if (end < 1) return false
  const tail = lines.slice(end + 1)
  const later = tail.length === 1 ? tail[0]! : tail.length === 2 && tail[1] === "" ? tail[0]! : ""
  if (!later) return false
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return [
    new RegExp(`^cp ${esc} docs && node build\\.js docs$`),
    new RegExp(`^cp ${esc} \\.$`),
    new RegExp(`^mv ${esc} src/$`),
    new RegExp(`^\\(cat ${esc}\\)$`),
    new RegExp(`^cat ${esc} \\| pbcopy$`),
    new RegExp(`^"\\$GH" pr create --body-file - < ${esc}$`),
    new RegExp(`^cat ${esc} \\| "\\$GH" pr create --body-file -$`),
  ].some((re) => re.test(later))
}
function withoutText(command: string, keepRun = false, mainOnly = false): string {
  // Nothing to strip or copy when there is no comment and no heredoc.
  if (!command.includes("#") && !command.includes("<<")) return command
  let out = ""
  const heredocs: string[] = []
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!
    if (c === "\\") { out += command.slice(i, i + 2); i++; continue }
    if (c === "'") { const end = command.indexOf("'", i + 1); const to = end < 0 ? command.length : end + 1; out += command.slice(i, to); i = to - 1; continue }
    if (c === '"') { let j = i + 1; for (; j < command.length && command[j] !== '"'; j++) if (command[j] === "\\") j++; out += command.slice(i, j + 1); i = j; continue }
    // Arithmetic $(( )) and (( )): its << is a shift, never a heredoc.
    if (command.startsWith("((", i) || command.startsWith("$((", i)) {
      let depth = 0
      let j = i
      for (; j < command.length; j++) if (command[j] === "(") depth++; else if (command[j] === ")" && --depth === 0) break
      out += command.slice(i, j + 1)
      i = j
      continue
    }
    if (c === "#" && (i === 0 || /[\s;&|()]/.test(command[i - 1]!))) { const end = command.indexOf("\n", i); i = (end < 0 ? command.length : end) - 1; continue }
    if (c === "<" && command.startsWith("<<", i) && command[i + 2] !== "<" && command[i - 1] !== "<") {
      let j = i + 2
      if (command[j] === "-") j++
      while (command[j] === " " || command[j] === "\t") j++
      let k = j
      while (k < command.length && !/[\s;&|<>()]/.test(command[k]!)) { const q = command[k]; if (q === "'" || q === '"') { const end = command.indexOf(q, k + 1); k = end < 0 ? command.length : end + 1 } else k++ }
      const delimiter = command.slice(j, k).replace(/['"\\]/g, "")
      let from = command.lastIndexOf("\n", i) + 1
      // A backslash-continued line counts as one line, so a heredoc on the next line still sees python3 before it.
      while (from > 1 && command[from - 2] === "\\") from = command.lastIndexOf("\n", from - 2) + 1
      const to = command.indexOf("\n", i)
      const line = command.slice(from, to < 0 ? command.length : to)
      const rest = command.slice(to < 0 ? command.length : to)
      const bodyRuns = mainOnly ? mainRunsBodyLine(line) || mainRunsLater(line, rest) : runsBodyLine(line) || runsLater(line, rest)
      if (keepRun && bodyRuns) { out += command.slice(i, k); i = k - 1; continue }
      heredocs.push(delimiter)
      out += `<< ${delimiter} `
      i = k - 1
      continue
    }
    if (c === "\n" && heredocs.length) {
      let at = i + 1
      for (const delimiter of heredocs.splice(0)) for (;;) {
        const nl = command.indexOf("\n", at)
        const line = command.slice(at, nl < 0 ? command.length : nl)
        at = nl < 0 ? command.length : nl + 1
        if (line.replace(/^\t+/, "") === delimiter || nl < 0) break
      }
      out += "\n"
      i = at - 1
      continue
    }
    out += c
  }
  return out
}

/** T380: the store basenames and paths a find filter must exclude to prove it cannot match a store file. */
const findStoreFiles = ["goal.yaml", "run.json", "ledger.jsonl", ".owner-decisions.json", "goal-lineage.json", "demo/goal.yaml", "demo/run.json", "demo/ledger.jsonl", "old/goal.yaml"]
const findStoreMatchers = (goalsRel: readonly string[], archives: readonly string[]) => {
  const basenames = new Set<string>()
  const bases = new Set<string>()
  for (const dir of new Set([...goalsRel, ...archives])) {
    const parts = dir.split("/")
    for (let i = 1; i <= parts.length; i++) {
      basenames.add(parts[i - 1]!)
      bases.add(parts.slice(0, i).join("/"))
    }
    for (const f of findStoreFiles) {
      bases.add(`${dir}/${f}`)
      for (const seg of f.split("/")) basenames.add(seg)
    }
  }
  const paths: string[] = []
  for (const base of bases) for (const prefix of ["", "./", "../", "../project/", "/project/"]) paths.push(prefix + base)
  const nameHitsStore = (pattern: string, icase: boolean) => [...basenames].some((name) => findGlobMatch(pattern, name, icase))
  const pathHitsStore = (pattern: string, icase: boolean) => paths.some((path) => findGlobMatch(pattern, path, icase))
  const regexHitsStore = (pattern: string, icase: boolean): boolean => {
    try {
      const re = new RegExp(pattern, icase ? "i" : "")
      return paths.some((path) => re.test(path))
    } catch {
      return true
    }
  }
  return { nameHitsStore, pathHitsStore, regexHitsStore }
}
/** T380 round 3: whether the whole shell command is one safe find expression (the only allowance over main's refusal).
 *  New parsing for the allowance only; main's own decision below runs through the unmodified main parser.
 *  Known limits (documented, not fixed): NODE_OPTIONS='--require x.js' before the find and `-exec ./node --check` are not
 *  distinguished from a plain node --check. */
const findAllowanceCommand = (command: string, goalsRel: readonly string[], archives: readonly string[]): boolean => {
  if (!command.includes("find")) return false
  const { nameHitsStore, pathHitsStore } = findStoreMatchers(goalsRel, archives)
  const untrimmed = withoutText(command)
  // T380 round 4: substitutions in the command are executed by the shell; never take the allowance, let main decide.
  // #210 follow-up: backslash-newline continuations and bash 5.3 ${ cmd; } / ${| cmd; } substitutions also run code.
  if (/\\\r?\n|\$\{[ \t\r\n|]/.test(untrimmed) || /\$\(|`|<\(|>\(/.test(untrimmed)) return false
  const raw = untrimmed.trim()
  const text = raw
    .replace(/(^|\s)(?:\\;|'\\;'|"\\;"|';'|";")(?=\s|$|[;|&)<>])/gm, `$1${FIND_EXEC_END}`)
  const words = shellWords(text)
  if (!words || words[0] !== "find") return false
  if (words.some((w) => OPERATORS.has(w) || REDIRECTS.test(w) || w === "<" || w === "<<" || w === "<<<" || w === "<&")) return false
  const args = words.slice(1)
  const firstPred = args.findIndex((a) => /^[-(!\x01]/.test(a))
  const expr = firstPred < 0 ? [] : args.slice(firstPred)
  return findExpressionSafe(expr, nameHitsStore, pathHitsStore)
}
/** T382: read one backtick substitution; content and index of the closing backtick (or text.length). */
const readBacktick = (text: string, start: number): { content: string; end: number } => {
  let j = start + 1
  let content = ""
  for (; j < text.length; j++) {
    const ch = text[j]!
    if (ch === "\\" && j + 1 < text.length) { content += text.slice(j, j + 2); j++; continue }
    if (ch === "`") return { content, end: j }
    content += ch
  }
  return { content, end: text.length }
}
/** T382 round 3: skip a ${...} parameter expansion (brace depth, quotes and escapes) so a ')' inside it is not the close. */
const skipBrace = (text: string, open: number): number => {
  let depth = 0
  let single = false
  let double = false
  for (let j = open; j < text.length; j++) {
    const ch = text[j]!
    if (single) { if (ch === "'") single = false; continue }
    if (double) {
      if (ch === "\\") { j++; continue }
      if (ch === '"') double = false
      continue
    }
    if (ch === "\\") { j++; continue }
    if (ch === "'") { single = true; continue }
    if (ch === '"') { double = true; continue }
    if (ch === "{") depth++
    else if (ch === "}" && --depth === 0) return j + 1
  }
  return text.length
}
/** T382 round 3: remove a backslash-newline continuation only when its backslash is unescaped (odd trailing run). */
const removeLineContinuations = (text: string): string => {
  let out = ""
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "\\") { out += text[i]; continue }
    let j = i
    while (j < text.length && text[j] === "\\") j++
    const run = j - i
    if (run % 2 === 1 && text[j] === "\n") { out += "\\".repeat(run - 1); i = j; continue }
    if (run % 2 === 1 && text[j] === "\r" && text[j + 1] === "\n") { out += "\\".repeat(run - 1); i = j + 1; continue }
    out += "\\".repeat(run)
    i = j - 1
  }
  return out
}
/** T382: read a $(...) substitution from its opening paren, tokenizing quotes, comments, nested substitutions and case arms. */
const readCommandSub = (text: string, open: number): { content: string; end: number } => {
  let j = open + 1
  let depth = 1
  let single = false
  let double = false
  let word = ""
  const caseStates: Array<"expectIn" | "pattern" | "body"> = []
  const flush = () => {
    if (!word) return
    const w = word
    word = ""
    if (w === "case") caseStates.push("expectIn")
    else if (w === "in" && caseStates.at(-1) === "expectIn") caseStates[caseStates.length - 1] = "pattern"
    else if (w === "esac" && caseStates.length) caseStates.pop()
  }
  // T382 round 6: a heredoc body inside $(...) is data or nested code, never quote/depth syntax of the outer
  // substitution: the delimiter's apostrophes and the body's parens must not move the closing ')'. Bodies start after
  // the next newline and are consumed in the order their << words appeared.
  const pending: { delim: string; stripTabs: boolean }[] = []
  const consumeBodies = (from: number): number => {
    let at = from
    for (const h of pending.splice(0)) {
      for (;;) {
        const nl = text.indexOf("\n", at)
        const line = text.slice(at, nl < 0 ? text.length : nl)
        const compared = h.stripTabs ? line.replace(/^\t+/, "") : line
        if (compared === h.delim) { at = nl < 0 ? text.length : nl + 1; break }
        if (nl < 0) { at = text.length; break }
        at = nl + 1
      }
    }
    return at
  }
  while (j < text.length) {
    const ch = text[j]!
    if (single) { if (ch === "'") single = false; j++; continue }
    if (double) {
      if (ch === "\\") { j += 2; continue }
      if (ch === '"') { double = false; j++; continue }
      if (ch === "$" && text[j + 1] === "(") { const nested = readCommandSub(text, j + 1); j = nested.end + 1; continue }
      if (ch === "$" && text[j + 1] === "{") { j = skipBrace(text, j + 1); continue }
      if (ch === "`") { const bt = readBacktick(text, j); j = bt.end + 1; continue }
      j++
      continue
    }
    if (ch === "\\") { j += 2; continue }
    if ((ch === "$" && text.startsWith("$((", j)) || (ch === "(" && text.startsWith("((", j))) {
      let d = 0
      let k = ch === "$" ? j + 1 : j
      for (; k < text.length; k++) {
        if (text[k] === "(") d++
        else if (text[k] === ")" && --d === 0) { k++; break }
      }
      j = k
      continue
    }
    if (ch === "$" && text[j + 1] === "[") {
      const end = text.indexOf("]", j + 2)
      j = end < 0 ? text.length : end + 1
      continue
    }
    if (ch === "<" && text.startsWith("<<", j) && text[j + 2] !== "<" && text[j - 1] !== "<") {
      let k = j + 2
      let stripTabs = false
      if (text[k] === "-") { stripTabs = true; k++ }
      while (text[k] === " " || text[k] === "\t") k++
      let raw = ""
      while (k < text.length && !/[\s;&|<>()]/.test(text[k]!)) {
        const q = text[k]!
        if (q === "'" || q === '"') { const end = text.indexOf(q, k + 1); if (end < 0) { raw += text.slice(k); k = text.length; break } raw += text.slice(k, end + 1); k = end + 1 }
        else if (q === "\\" && k + 1 < text.length) { raw += text.slice(k, k + 2); k += 2 }
        else { raw += q; k++ }
      }
      const delim = raw.replace(/['"\\]/g, "")
      if (delim) pending.push({ delim, stripTabs })
      j = k
      continue
    }
    if (ch === "\n") {
      j++
      if (pending.length) j = consumeBodies(j)
      flush()
      continue
    }
    if (ch === "$" && text[j + 1] === "'") {
      flush()
      j += 2
      while (j < text.length) { if (text[j] === "\\") { j += 2; continue } if (text[j] === "'") { j++; break } j++ }
      continue
    }
    if (ch === "$" && text[j + 1] === "{") { flush(); j = skipBrace(text, j + 1); continue }
    if (ch === "'") { flush(); single = true; j++; continue }
    if (ch === '"') { flush(); double = true; j++; continue }
    if (/[\w./-]/.test(ch)) { word += ch; j++; continue }
    if (ch === "#" && (j === open + 1 || /[\s;&|()<>]/.test(text[j - 1]!))) {
      flush()
      const nl = text.indexOf("\n", j)
      j = nl < 0 ? text.length : nl
      continue
    }
    if (ch === "$" && text[j + 1] === "(") { flush(); const nested = readCommandSub(text, j + 1); j = nested.end + 1; continue }
    if (ch === "`") { flush(); const bt = readBacktick(text, j); j = bt.end + 1; continue }
    if (ch === ";" && (text[j + 1] === ";" || text[j + 1] === "&")) {
      flush()
      if (caseStates.at(-1) === "body") caseStates[caseStates.length - 1] = "pattern"
      j += text[j + 1] === ";" && text[j + 2] === "&" ? 3 : 2
      continue
    }
    if (ch === "(") {
      flush()
      if (caseStates.at(-1) === "pattern") { j++; continue }
      depth++
      j++
      continue
    }
    if (ch === ")") {
      flush()
      if (caseStates.at(-1) === "pattern") { caseStates[caseStates.length - 1] = "body"; j++; continue }
      depth--
      if (depth === 0) return { content: text.slice(open + 1, j), end: j }
      j++
      continue
    }
    flush()
    j++
  }
  return { content: text.slice(open + 1), end: text.length }
}
/** T382: command substitutions in an unquoted heredoc body (bodyText) or shell code; backslash-newline is removed first. */
const extractSubstitutions = (text: string, bodyText: boolean): string[] => {
  const out: string[] = []
  const src = removeLineContinuations(text)
  let i = 0
  let single = false
  let double = false
  while (i < src.length) {
    const c = src[i]!
    if (!bodyText) {
      if (single) { if (c === "'") single = false; i++; continue }
      if (double) {
        if (c === "\\") { i += 2; continue }
        if (c === '"') { double = false; i++; continue }
      } else {
        if (c === "\\") { i += 2; continue }
        if (c === "'") { single = true; i++; continue }
        if (c === '"') { double = true; i++; continue }
        if (c === "#" && (i === 0 || /[\s;&|()<>]/.test(src[i - 1]!))) { const nl = src.indexOf("\n", i); i = nl < 0 ? src.length : nl + 1; continue }
      }
    } else if (c === "\\") { i += 2; continue }
    if (c === "$" && src[i + 1] === "(") {
      const r = readCommandSub(src, i + 1)
      out.push(r.content)
      i = r.end + 1
      continue
    }
    if (c === "`") {
      const r = readBacktick(src, i)
      out.push(r.content)
      i = r.end + 1
      continue
    }
    i++
  }
  return out
}
type ShellVar = { value?: string; raw: string; array?: string[]; unknown?: boolean }
type SubEvent = { content: string; cwd: string; vars: ReadonlyMap<string, ShellVar> }
/** T382 round 7: persistent shell-variable snapshot (one binding node per assignment). Copying a Map per substitution
 *  made N assignments and N substitutions quadratic; a persisted node gives O(1) assignment and O(1) snapshot, and a
 *  lookup only walks the recent bindings. */
let varSeq = 0
class VarEnv implements ReadonlyMap<string, ShellVar> {
  readonly id = ++varSeq
  constructor(private readonly prev: ReadonlyMap<string, ShellVar> | undefined, private readonly bound?: readonly [string, ShellVar]) {}
  static from(inherited?: ReadonlyMap<string, ShellVar>): VarEnv {
    return inherited instanceof VarEnv ? inherited : new VarEnv(inherited)
  }
  get(name: string): ShellVar | undefined {
    for (let cur: ReadonlyMap<string, ShellVar> | undefined = this; cur !== undefined; ) {
      if (cur instanceof VarEnv) {
        if (cur.bound && cur.bound[0] === name) return cur.bound[1]
        cur = cur.prev
      } else return cur.get(name)
    }
    return undefined
  }
  has(name: string): boolean { return this.get(name) !== undefined }
  set(name: string, value: ShellVar): VarEnv { return new VarEnv(this, [name, value]) }
  get size(): number { let n = 0; const seen = new Set<string>(); for (let cur: ReadonlyMap<string, ShellVar> | undefined = this; cur !== undefined; ) { if (cur instanceof VarEnv) { if (cur.bound && !seen.has(cur.bound[0])) { seen.add(cur.bound[0]); n++ } cur = cur.prev } else { for (const [k] of cur) if (!seen.has(k)) { seen.add(k); n++ } cur = undefined } } return n }
  private materialize(): Map<string, ShellVar> {
    const out = new Map<string, ShellVar>()
    for (let cur: ReadonlyMap<string, ShellVar> | undefined = this; cur !== undefined; ) {
      if (cur instanceof VarEnv) {
        if (cur.bound && !out.has(cur.bound[0])) out.set(cur.bound[0], cur.bound[1])
        cur = cur.prev
      } else {
        for (const [k, v] of cur) if (!out.has(k)) out.set(k, v)
        cur = undefined
      }
    }
    return out
  }
  entries(): MapIterator<[string, ShellVar]> { return this.materialize().entries() }
  keys(): MapIterator<string> { return this.materialize().keys() }
  values(): MapIterator<ShellVar> { return this.materialize().values() }
  forEach(callbackfn: (value: ShellVar, key: string, map: ReadonlyMap<string, ShellVar>) => void, thisArg?: unknown): void { this.materialize().forEach((v, k) => callbackfn.call(thisArg, v, k, this)) }
  [Symbol.iterator](): MapIterator<[string, ShellVar]> { return this.entries() }
}
/** A local shellassignment layer over an inherited snapshot (no per-call copy of the inherited variables). */
class VarOverlay implements ReadonlyMap<string, ShellVar> {
  private readonly local = new Map<string, ShellVar>()
  constructor(private readonly inherited: ReadonlyMap<string, ShellVar> | undefined) {}
  get(name: string): ShellVar | undefined { return this.local.has(name) ? this.local.get(name) : this.inherited?.get(name) }
  has(name: string): boolean { return this.local.has(name) || (this.inherited?.has(name) ?? false) }
  set(name: string, value: ShellVar): this { this.local.set(name, value); return this }
  get size(): number { return this.local.size + (this.inherited ? [...this.inherited].filter(([k]) => !this.local.has(k)).length : 0) }
  private materialize(): Map<string, ShellVar> {
    const out = new Map(this.inherited ?? [])
    for (const [k, v] of this.local) out.set(k, v)
    return out
  }
  entries(): MapIterator<[string, ShellVar]> { return this.materialize().entries() }
  keys(): MapIterator<string> { return this.materialize().keys() }
  values(): MapIterator<ShellVar> { return this.materialize().values() }
  forEach(callbackfn: (value: ShellVar, key: string, map: ReadonlyMap<string, ShellVar>) => void, thisArg?: unknown): void { this.materialize().forEach((v, k) => callbackfn.call(thisArg, v, k, this)) }
  [Symbol.iterator](): MapIterator<[string, ShellVar]> { return this.entries() }
}
/** T388: static shell expansion for the guard: $V, ${V}, ${V:-default}, ${V#pat}, ${V%pat}, ${V/a/b}, ${V:i:n},
 *  $((...))-free arithmetic, array indexes ${a[i]} and simple $(echo ...) / $(printf ...) command substitutions. Returns
 *  undefined when the value is dynamic or unsupported; callers fall back to their spelling/fail-closed checks. */
const globParamSource = (pat: string): string | undefined => {
  let re = ""
  for (const ch of pat) {
    if (ch === "*") re += ".*"
    else if (ch === "?") re += "."
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  }
  try { new RegExp(re); return re } catch { return undefined }
}
const globParamRegex = (pat: string): RegExp | undefined => {
  const source = globParamSource(pat)
  if (source === undefined) return undefined
  try { return new RegExp(`^${source}$`) } catch { return undefined }
}
/** Replace the first (or every) glob-pattern match anywhere in value (bash ${V/pat/repl}, ${V//pat/repl}). */
const replaceParamPattern = (value: string, pat: string, repl: string, all: boolean): string | undefined => {
  if (!pat) return value
  const source = globParamSource(pat)
  if (source === undefined) return undefined
  if (!all) {
    for (let start = 0; start <= value.length; start++) {
      // Bash takes the longest match at the leftmost position.
      for (let end = value.length; end >= start; end--) {
        try {
          if (new RegExp(`^(?:${source})$`).test(value.slice(start, end))) return value.slice(0, start) + repl + value.slice(end)
        } catch { return undefined }
      }
    }
    return value
  }
  let out = ""
  let at = 0
  while (at <= value.length) {
    let found = false
    for (let start = at; start <= value.length && !found; start++) {
      for (let end = value.length; end >= start; end--) {
        try {
          if (new RegExp(`^(?:${source})$`).test(value.slice(start, end))) {
            out += value.slice(at, start) + repl
            at = end === start ? end + 1 : end
            found = true
            break
          }
        } catch { return undefined }
      }
    }
    if (!found) { out += value.slice(at); break }
  }
  return out
}
const staticCommandSubValue = (content: string, lookup: ReadonlyMap<string, ShellVar>, depth: number): string | undefined => {
  if (depth > 6) return undefined
  // $(cd /absolute/dir && pwd): a static absolute cd followed by pwd resolves to that directory.
  const cdPwd = /^cd\s+([\s\S]+?)\s*(?:&&|;)\s*pwd\s*$/.exec(content.trim())
  if (cdPwd) {
    let arg = cdPwd[1]!.trim()
    if ((arg.startsWith('"') && arg.endsWith('"')) || (arg.startsWith("'") && arg.endsWith("'"))) arg = arg.slice(1, -1)
    const v = expandStaticShellText(arg, lookup, depth + 1)
    if (v && v.startsWith("/")) return normalize(v).replace(/(.)\/+$/, "$1") || "/"
    return undefined
  }
  const words = shellWords(content)
  if (!words || !words.length) return undefined
  let w = words
  while (w.length && NAME_KEYWORDS.test(w[0]!)) w = w.slice(1)
  const name = (w[0] ?? "").split("/").pop()
  if (name === "echo") {
    let args = w.slice(1)
    // echo -e / echo carrying backslash escapes (ANSI-C, octal, \x) is not decoded here: unresolvable.
    if (args.some((a) => /^-[A-Za-z]*e[A-Za-z]*$/.test(a) || /\\(?:x|u|U|0?[0-7]{2,3}|c|[abefnrtv\\])/.test(a))) return undefined
    if (args[0] === "-n") args = args.slice(1)
    const vals = args.map((a) => expandStaticShellText(a, lookup, depth + 1))
    if (vals.some((v) => v === undefined)) return undefined
    return vals.join(" ")
  }
  if (name === "printf") {
    let args = w.slice(1)
    while (args.length && args[0]!.startsWith("-")) {
      if (args[0] === "-v") return undefined
      args = args.slice(1)
    }
    const fmtRaw = args.shift()
    if (fmtRaw === undefined) return undefined
    // Escapes/other conversions (%b, %c, octal/hex) are not decoded here: check the raw format too (expandStaticShellText drops backslashes).
    // T388 round 8: escapes in any operand (printf %b '\056cleo') fail closed too, never resolve to a wrong spelling.
    if (/\\(?:x|u|U|0?[0-7]{2,3}|c|[abefrtv\\])/.test(fmtRaw) || args.some((a) => /\\(?:x|u|U|0?[0-7]{2,3}|c|[abefrtv\\])/.test(a))) return undefined
    if (/%(?:[-+0 #]*\d*(?:\.\d+)?)[bc]/.test(fmtRaw)) return undefined
    const fmt = expandStaticShellText(fmtRaw, lookup, depth + 1)
    const vals = args.map((a) => expandStaticShellText(a, lookup, depth + 1))
    if (fmt === undefined || vals.some((v) => v === undefined)) return undefined
    if (/\\(?:x|u|U|0?[0-7]{2,3}|c|[abefrtv\\])/.test(fmt)) return undefined
    if (/%(?:[-+0 #]*\d*(?:\.\d+)?)[bc]/.test(fmt)) return undefined
    let out = ""
    let at = 0
    for (let i = 0; i < fmt.length; i++) {
      const c = fmt[i]!
      if (c === "%" && fmt[i + 1] === "%") { out += "%"; i++; continue }
      if (c === "%") {
        const m = /^%[-+0 #]*\d*(?:\.\d+)?([sdib])/.exec(fmt.slice(i))
        if (!m) return undefined
        let v = vals[at++] ?? ""
        if (m[1] === "i" || m[1] === "d") {
          const n = Number(v)
          if (!Number.isFinite(n)) return undefined
          v = String(Math.trunc(n))
        }
        out += v
        i += m[0].length - 1
        continue
      }
      if (c === "\\" && fmt[i + 1] === "n") { out += "\n"; i++; continue }
      out += c
    }
    return out
  }
  // T388 review: $(which rm), $(command -v rm), $(type -P rm) produce a command name.
  if (name === "which" || name === "type") {
    let args = w.slice(1)
    while (args.length && args[0]!.startsWith("-")) args = args.slice(1)
    if (args.length !== 1) return undefined
    const v = expandStaticShellText(args[0]!, lookup, depth + 1)
    return v && v.trim() ? v.trim() : undefined
  }
  if (name === "command" && w[1] === "-v" && w.length === 3) {
    const v = expandStaticShellText(w[2]!, lookup, depth + 1)
    return v && v.trim() ? v.trim() : undefined
  }
  if (name === "basename" && w.length === 2) {
    const v = expandStaticShellText(w[1]!, lookup, depth + 1)
    return v && v.trim() ? v.trim().replace(/\/+$/, "").split("/").pop() : undefined
  }
  if (name === "dirname" && w.length === 2) {
    const v = expandStaticShellText(w[1]!, lookup, depth + 1)
    // A relative dirname depends on the runtime cwd; only an absolute path is resolvable here.
    if (!v || !v.trim().startsWith("/")) return undefined
    const clean = v.trim().replace(/\/+$/, "")
    const slash = clean.lastIndexOf("/")
    return slash <= 0 ? "/" : clean.slice(0, slash)
  }
  if (name === "eval" && w.length > 1) {
    const parts = w.slice(1).map((a) => expandStaticShellText(a, lookup, depth + 1))
    if (parts.some((v) => v === undefined)) return undefined
    return staticCommandSubValue(parts.join(" "), lookup, depth + 1)
  }
  return undefined
}
const expandBraceParam = (inner: string, lookup: ReadonlyMap<string, ShellVar>, depth: number, setter?: (name: string, value: ShellVar) => void): string | undefined => {
  if (depth > 8) return undefined
  // T388 review: indirect expansion ${!name} (one or more levels) resolves the variable named by another.
  if (inner.startsWith("!") && inner.length > 1 && !inner.startsWith("!#") && !inner.startsWith("![")) {
    const rest = inner.slice(1)
    const direct = /^([A-Za-z_][A-Za-z0-9_]*|[0-9]+)$/.exec(rest)
    if (direct) {
      const ref = lookup.get(direct[1]!)
      if (ref === undefined) return undefined
      if (ref.unknown) return undefined
      const targetName = ref.value
      if (targetName === undefined) return undefined
      if (targetName === direct[1]!) return ref.value
      const target = lookup.get(targetName)
      if (target?.unknown) return undefined
      return target?.value
    }
    return undefined
  }
  if (inner.startsWith("#") && inner.length > 1) {
    const rest = inner.slice(1)
    const arrLen = /^([A-Za-z_][A-Za-z0-9_]*)\[(?:@|\*)\]$/.exec(rest)
    if (arrLen) return String(lookup.get(arrLen[1]!)?.array?.length ?? 0)
    if (/^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+)$/.test(rest)) {
      const v = lookup.get(rest)
      return String(v?.value?.length ?? 0)
    }
    return undefined
  }
  const parsed = /^([A-Za-z_][A-Za-z0-9_]*|[0-9]+)(?:\[([^\]]*)\])?/.exec(inner)
  if (!parsed) return undefined
  const name = parsed[1]!
  const idxRaw = parsed[2]
  let rest = inner.slice(parsed[0].length)
  const entry = lookup.get(name)
  let value = entry?.value
  if (idxRaw !== undefined) {
    if (idxRaw === "@" || idxRaw === "*") return entry?.array?.join(" ")
    const idxText = expandStaticShellText(idxRaw, lookup, depth + 1)
    if (idxText === undefined || !/^-?\d+$/.test(idxText.trim())) return undefined
    const idx = Number(idxText.trim())
    if (entry?.array) value = idx >= 0 ? entry.array[idx] : entry.array[entry.array.length + idx]
    else value = idx === 0 ? entry?.value : undefined
  } else if (entry?.array && value === undefined) value = entry.array[0]
  if (!rest) return value
  // T388 review: case conversion (${V,,} ${V^^} ${V,} ${V^}) and ${V@Q} / ${V@U} / ${V@L} / ${V@u}.
  if (rest === ",," || rest === "^^" || rest === "," || rest === "^") {
    if (value === undefined) return undefined
    if (rest === ",,") return value.toLowerCase()
    if (rest === "^^") return value.toUpperCase()
    if (rest === ",") return value.length ? value[0]!.toLowerCase() + value.slice(1) : value
    return value.length ? value[0]!.toUpperCase() + value.slice(1) : value
  }
  if (rest.startsWith("@")) {
    if (rest.length !== 2 || value === undefined) return undefined
    const op = rest[1]!
    if (op === "Q") return value
    if (op === "U") return value.toUpperCase()
    if (op === "L") return value.toLowerCase()
    if (op === "u") return value.length ? value[0]!.toUpperCase() + value.slice(1) : value
    return undefined
  }
  // Operators, longest first: :- := :+ :? and plain - = + ?, ## #, %% %, // /, :offset.
  const m = /^(:-|:=|:\+|:\?|-|=|\+|##|#|%%|%|\/\/|\/|:)/.exec(rest)
  if (!m) return undefined
  const op = m[1]!
  rest = rest.slice(op.length)
  if (op === ":-" || op === "-" || op === ":=" || op === "=") {
    const use = value !== undefined && (op.startsWith(":") ? value !== "" : true)
    if (use) return value
    const fallback = expandStaticShellText(rest, lookup, depth + 1)
    if (fallback !== undefined && (op === ":=" || op === "=")) setter?.(name, { value: fallback, raw: fallback })
    return fallback
  }
  if (op === ":+" || op === "+") {
    const use = value !== undefined && (op === ":+" ? value !== "" : true)
    return use ? expandStaticShellText(rest, lookup, depth + 1) : ""
  }
  if (op === ":?" || op === "?") {
    const use = value !== undefined && (op === ":?" ? value !== "" : true)
    return use ? value : ""
  }
  if (value === undefined) return undefined
  if (op === "#" || op === "##" || op === "%" || op === "%%") {
    const pat = expandStaticShellText(rest, lookup, depth + 1)
    if (pat === undefined) return undefined
    const re = globParamRegex(pat)
    if (!re) return undefined
    const pref = op === "#" || op === "##"
    const longest = op === "##" || op === "%%"
    let best = -1
    for (let n = 0; n <= value.length; n++) {
      const seg = pref ? value.slice(0, n) : value.slice(value.length - n)
      if (re.test(seg)) { if (longest ? n > best : best < 0 || n < best) best = n }
    }
    if (best < 0) return value
    return pref ? value.slice(best) : value.slice(0, value.length - best)
  }
  if (op === "/" || op === "//") {
    let split = -1
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "\\") { i++; continue }
      if (rest[i] === "/") { split = i; break }
    }
    const patRaw = split < 0 ? rest : rest.slice(0, split)
    const replRaw = split < 0 ? "" : rest.slice(split + 1)
    const pat = expandStaticShellText(patRaw, lookup, depth + 1)
    const repl = expandStaticShellText(replRaw, lookup, depth + 1)
    if (pat === undefined || repl === undefined) return undefined
    const replaced = replaceParamPattern(value, pat, repl, op === "//")
    return replaced === undefined ? undefined : replaced
  }
  if (op === ":") {
    const parts = rest.split(":")
    // T388 review: ${V::-1} has an omitted offset (0) and a negative length.
    const offRaw = parts[0] ?? ""
    const offText = offRaw.trim() === "" ? "0" : expandStaticShellText(offRaw, lookup, depth + 1)
    if (offText === undefined || !/^-?\d+$/.test(offText.trim())) return undefined
    let start = Number(offText.trim())
    if (start < 0) start = Math.max(0, value.length + start)
    if (parts.length === 1) return value.slice(start)
    const lenRaw = parts.slice(1).join(":")
    if (lenRaw.trim() === "") return value.slice(start)
    const lenText = expandStaticShellText(lenRaw, lookup, depth + 1)
    if (lenText === undefined || !/^-?\d+$/.test(lenText.trim())) return undefined
    let len = Number(lenText.trim())
    if (len < 0) len = Math.max(0, value.length - start + len)
    return value.slice(start, start + len)
  }
  return undefined
}
const expandStaticShellText = (text: string, lookup: ReadonlyMap<string, ShellVar>, depth = 0, setter?: (name: string, value: ShellVar) => void): string | undefined => {
  if (depth > 12) return undefined
  let out = ""
  let i = 0
  while (i < text.length) {
    const ch = text[i]!
    if (ch === "\\") {
      if (i + 1 < text.length) { out += text[i + 1]; i += 2 } else { out += "\\"; i++ }
      continue
    }
    if (ch === "'") {
      const end = text.indexOf("'", i + 1)
      if (end < 0) return undefined
      out += text.slice(i + 1, end)
      i = end + 1
      continue
    }
    if (ch === '"') {
      let j = i + 1
      let seg = ""
      for (; j < text.length; j++) {
        if (text[j] === "\\" && j + 1 < text.length) { seg += text.slice(j, j + 2); j++; continue }
        if (text[j] === '"') break
        seg += text[j]
      }
      if (j >= text.length) return undefined
      const inner = expandStaticShellText(seg, lookup, depth + 1, setter)
      if (inner === undefined) return undefined
      out += inner
      i = j + 1
      continue
    }
    if (ch === "`") {
      const r = readBacktick(text, i)
      if (text[r.end] !== "`") return undefined
      const val = staticCommandSubValue(r.content, lookup, depth + 1)
      if (val === undefined) return undefined
      out += val
      i = r.end + 1
      continue
    }
    if (ch === "$") {
      // $$, $?, $#, $! are always numeric; a safe digit placeholder preserves path structure.
      if (text[i + 1] === "$" || text[i + 1] === "?" || text[i + 1] === "#" || text[i + 1] === "!") { out += "0"; i += 2; continue }
      if (text[i + 1] === "(") {
        if (text[i + 2] === "(") return undefined
        const r = readCommandSub(text, i + 1)
        if (text[r.end] !== ")") return undefined
        const val = staticCommandSubValue(r.content, lookup, depth + 1)
        if (val === undefined) return undefined
        out += val
        i = r.end + 1
        continue
      }
      if (text[i + 1] === "{") {
        const end = skipBrace(text, i + 1)
        if (end > text.length || text[end - 1] !== "}") return undefined
        const val = expandBraceParam(text.slice(i + 2, end - 1), lookup, depth + 1, setter)
        if (val === undefined) return undefined
        out += val
        i = end
        continue
      }
      if (text[i + 1] === "[") return undefined
      if (text[i + 1] === "'") {
        // ANSI-C simple escapes (no nested expansion). T388 round 8: hex/octal/unicode/control escapes fail closed
        // instead of decoding to a wrong spelling (cd $'\x2ecleo' must never resolve to a safe-looking directory).
        let j = i + 2
        let val = ""
        for (; j < text.length; j++) {
          if (text[j] === "\\" && j + 1 < text.length) {
            const e = text[j + 1]!
            if (e === "x" || e === "u" || e === "U" || e === "c" || /[0-7]/.test(e)) return undefined
            val += e === "n" ? "\n" : e === "t" ? "\t" : e === "r" ? "\r" : e
            j++
            continue
          }
          if (text[j] === "'") break
          val += text[j]
        }
        if (j >= text.length) return undefined
        out += val
        i = j + 1
        continue
      }
      const m = /^(?:([A-Za-z_][A-Za-z0-9_]*)|([0-9]+))/.exec(text.slice(i + 1))
      if (!m) return undefined
      const v = lookup.get(m[1] ?? m[2]!)
      if (!v || v.value === undefined) return undefined
      out += v.value
      i += 1 + m[0].length
      continue
    }
    out += ch
    i++
  }
  return out
}
/** T388: a variable assignment value (VAR=word or VAR+=word), accepting defaults, arrays and simple command substitutions. */
const expandAssignmentValue = (name: string, rawValue: string, append: boolean, vars: ReadonlyMap<string, ShellVar>, setter: (name: string, value: ShellVar) => void): ShellVar => {
  const prev = vars.get(name)
  const expanded = expandStaticShellText(rawValue, vars, 0, setter)
  if (expanded === undefined) {
    const raw = append ? `${prev?.raw ?? ""}${rawValue}` : rawValue
    return { value: undefined, raw, ...(prev?.array ? { array: prev.array } : {}) }
  }
  return { value: append ? `${prev?.value ?? ""}${expanded}` : expanded, raw: rawValue }
}

/** T388 review: split a read/readarray input line by IFS (default whitespace, or explicit delimiter characters). */
const splitReadFieldsByIfs = (line: string, ifs: string | undefined, count: number): string[] => {
  let text = line.replace(/\r?\n$/, "")
  if (count <= 0) return []
  if (ifs === undefined || (ifs.length > 0 && /^[ \t\n]+$/.test(ifs))) {
    text = text.replace(/^[ \t]+/, "")
    const fields: string[] = []
    let pos = 0
    for (let n = 0; n < count - 1; n++) {
      while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) pos++
      const start = pos
      while (pos < text.length && text[pos] !== " " && text[pos] !== "\t") pos++
      fields.push(text.slice(start, pos))
    }
    while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) pos++
    fields.push(text.slice(pos).replace(/[ \t]+$/, ""))
    return fields
  }
  if (ifs === "") return [text]
  const delims = new Set([...ifs])
  const isWhite = (ch: string) => ch === " " || ch === "\t" || ch === "\n"
  const isDelim = (ch: string) => delims.has(ch)
  const hasWhite = [...delims].some(isWhite)
  let pos = 0
  if (hasWhite) while (pos < text.length && isDelim(text[pos]!) && isWhite(text[pos]!)) pos++
  const fields: string[] = []
  for (let n = 0; n < count; n++) {
    if (n === count - 1) {
      let rest = text.slice(pos)
      if (hasWhite) rest = rest.replace(/[ \t\n]+$/, "")
      fields.push(rest)
      break
    }
    const start = pos
    while (pos < text.length && !isDelim(text[pos]!)) pos++
    fields.push(text.slice(start, pos))
    if (pos < text.length) {
      if (isWhite(text[pos]!)) {
        while (pos < text.length && isDelim(text[pos]!) && isWhite(text[pos]!)) pos++
        if (pos < text.length && isDelim(text[pos]!)) pos++
      } else pos++
    }
  }
  return fields
}
/** T382/T384: command substitutions in shell code and in unquoted heredoc bodies, with the shell variables and cwd at
 *  that point (a static assignment before it, or a cd before it, carries into the substitution). */
const commandSubstitutionEvents = (command: string, goalsRel: readonly string[], archives: readonly string[], initialCwd: string, inherited?: ReadonlyMap<string, ShellVar>): SubEvent[] => {
  const stores = [...new Set([...goalsRel, ...archives])]
  const mayRun = command.includes("$(") || command.includes("`") || command.includes("<<") || command.includes("<(") || command.includes(">(") || (command.includes("$") && /\\\r?\n/.test(command))
  if (!mayRun && !stores.some((dir) => command.includes(dir))) return []
  const events: SubEvent[] = []
  let vars = VarEnv.from(inherited)
  const subsAliases = new Map<string, string>()
  let cwd = initialCwd
  let i = 0
  let pending: { delim: string; quoted: boolean; stripTabs: boolean; cwd: string; vars: ReadonlyMap<string, ShellVar> }[] = []
  let hereStrings: string[] = []
  let tokens: string[] = []
  let token = ""
  let tokenStarted = false
  const pushToken = () => { if (tokenStarted) { tokens.push(token); token = ""; tokenStarted = false } }
  const addSub = (content: string) => { events.push({ content, cwd, vars }) }
  // T382 round 7: ${...}, $((...)), ((...)), $[...] and array subscripts run $(...) and backticks inside them.
  const addEmbedded = (text: string) => { for (const content of extractSubstitutions(text, true)) addSub(content) }
  const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const storeIn = (text: string, _ctxCwd: string): string[] => {
    const out: string[] = []
    for (const dir of stores) {
      // Fail-closed "mentions a store path" is the store folder itself, never its parent folder (which would match
      // unrelated .cleo/skills, .cleo/audit or .opencode notes in quoted command text).
      if (new RegExp(`(?:^|[^\\w.-])${escRe(dir)}(?:[^\\w.-]|$)`).test(text)) out.push(dir)
    }
    return out
  }
  const matchedStores = (text: string, ctxCwd: string, ctxVars: ReadonlyMap<string, ShellVar>): string[] => {
    const hits = new Set(storeIn(text, ctxCwd))
    for (const [name, v] of ctxVars) {
      if (v.value && (text.includes("$" + name) || text.includes("${" + name))) for (const dir of storeIn(v.value, ctxCwd)) hits.add(dir)
    }
    return [...hits]
  }
  const forceRefuse = (text: string, ctxCwd: string = cwd, ctxVars: ReadonlyMap<string, ShellVar> = vars) => {
    for (const dir of matchedStores(text, ctxCwd, ctxVars)) events.push({ content: `rm -rf ${dir}`, cwd: ctxCwd, vars: ctxVars })
  }
  const scanQuoted = (start: number, kind: "single" | "double" | "ansi"): { end: number; ambiguous: boolean } => {
    let j = kind === "ansi" ? start + 2 : start + 1
    if (kind === "single") {
      const end = command.indexOf("'", j)
      if (end < 0) return { end: command.length, ambiguous: true }
      return { end: end + 1, ambiguous: false }
    }
    while (j < command.length) {
      const ch = command[j]!
      if (kind === "ansi") {
        if (ch === "\\") { j += 2; continue }
        if (ch === "'") return { end: j + 1, ambiguous: false }
        j++
        continue
      }
      if (ch === "\\") { j += 2; continue }
      if (ch === '"') return { end: j + 1, ambiguous: false }
      if (ch === "$" && command[j + 1] === "(" && command[j + 2] === "(") {
        let depth = 0
        let k = j + 1
        let closed = false
        for (; k < command.length; k++) {
          if (command[k] === "(") depth++
          else if (command[k] === ")" && --depth === 0) { k++; closed = true; break }
        }
        addEmbedded(command.slice(j + 3, closed ? k - 2 : k))
        j = k
        continue
      }
      if (ch === "$" && command[j + 1] === "[") {
        let depth = 0
        let k = j + 1
        let closed = false
        for (; k < command.length; k++) {
          if (command[k] === "[") depth++
          else if (command[k] === "]" && --depth === 0) { k++; closed = true; break }
        }
        addEmbedded(command.slice(j + 2, closed ? k - 1 : k))
        j = k
        continue
      }
      if (ch === "$" && command[j + 1] === "(") {
        const r = readCommandSub(command, j + 1)
        if (command[r.end] !== ")") return { end: command.length, ambiguous: true }
        addSub(r.content)
        j = r.end + 1
        continue
      }
      if (ch === "$" && command[j + 1] === "{") {
        const end = skipBrace(command, j + 1)
        if (end >= command.length && command[end - 1] !== "}") return { end: command.length, ambiguous: true }
        addEmbedded(command.slice(j + 2, command[end - 1] === "}" ? end - 1 : end))
        j = end
        continue
      }
      if (ch === "`") {
        const r = readBacktick(command, j)
        // An unclosed backtick is a shell syntax error (nothing runs); treat it literally rather than fail closed on text.
        if (command[r.end] !== "`") { j++; continue }
        addSub(r.content)
        j = r.end + 1
        continue
      }
      j++
    }
    return { end: command.length, ambiguous: true }
  }
  const setVar = (name: string, value: ShellVar) => { vars = vars.set(name, value) }
  const expandSimple = (s: string): string | undefined => expandStaticShellText(s, vars, 0, setVar)
  const assignmentAt = (a: string): { name: string; index?: string; append: boolean; rawValue: string } | undefined => {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[([^\]]*)\])?(\+?=)([\s\S]*)$/.exec(a)
    if (!m) return undefined
    return { name: m[1]!, ...(m[2] !== undefined ? { index: m[2] } : {}), append: m[3]!.startsWith("+"), rawValue: m[4]! }
  }
  const applyAssignment = (a: string, base: ReadonlyMap<string, ShellVar> = vars, write = setVar) => {
    const p = assignmentAt(a)
    if (!p) return
    if (p.index === undefined && !p.append) {
      write(p.name, { value: expandStaticShellText(p.rawValue, base, 0), raw: p.rawValue })
      return
    }
    const prev = base.get(p.name)
    if (p.index !== undefined) {
      const arr = prev?.array ? [...prev.array] : []
      const idxRaw = expandStaticShellText(p.index, base, 0) ?? p.index
      const idx = Number(idxRaw)
      const val = expandStaticShellText(p.rawValue, base, 0) ?? p.rawValue
      if (Number.isInteger(idx) && idx >= 0) {
        arr[idx] = val
        write(p.name, { value: arr.find((x) => x !== undefined) ?? val, raw: p.rawValue, array: arr })
      }
      return
    }
    const expanded = expandStaticShellText(p.rawValue, base, 0)
    write(p.name, { value: prev?.value !== undefined && expanded !== undefined ? prev.value + expanded : undefined, raw: (prev?.raw ?? "") + p.rawValue, ...(prev?.array ? { array: prev.array } : {}) })
  }
  const staticPrintf = (args: string[]): string | undefined => {
    if (!args.length) return undefined
    // T388 round 8: escapes in any operand fail closed, as in printf -v X '%b' '\056cleo'.
    if (/\\(?:x|u|U|0?[0-7]{2,3}|c|[abefrtv\\])/.test(args.join(" "))) return undefined
    const fmt = expandSimple(args[0]!)
    if (fmt === undefined) return undefined
    const vals = args.slice(1).map((a) => expandSimple(a))
    if (vals.some((v) => v === undefined)) return undefined
    let out = ""
    let at = 0
    for (let k = 0; k < fmt.length; k++) {
      const c = fmt[k]!
      if (c === "%" && fmt[k + 1] === "%") { out += "%"; k++; continue }
      if (c === "%") {
        const m = /^%[-+0 #]*\d*(?:\.\d+)?([sdib])/.exec(fmt.slice(k))
        if (!m) return undefined
        let v = vals[at++] ?? ""
        if (m[1] === "i" || m[1] === "d") {
          const n = Number(v)
          if (!Number.isFinite(n)) return undefined
          v = String(Math.trunc(n))
        }
        out += v
        k += m[0].length - 1
        continue
      }
      if (c === "\\" && fmt[k + 1] === "n") { out += "\n"; k++; continue }
      out += c
    }
    return out
  }
  const finalizeCommand = () => {
    pushToken()
    let t = tokens
    tokens = []
    const cmdHereStrings = hereStrings
    hereStrings = []
    // T388 review: expand aliases in this shell scope (an alias body like `cd .opencode` moves the cwd for later substitutions).
    for (let pass = 0; pass < 8; pass++) {
      let i = 0
      while (i < t.length && NAME_KEYWORDS.test(t[i]!)) i++
      while (i < t.length && (NAME_VALUE.test(t[i]!) || /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(t[i]!))) i++
      while (i < t.length && PREFIX_WORDS.has(t[i]!)) {
        const prefix = t[i++]!
        if (prefix === "sudo") {
          while (i < t.length && t[i]!.startsWith("-")) { const opt = t[i++]!; if (opt === "--") break; if (SUDO_ARG_OPTIONS.has(opt) && i < t.length) i++ }
        } else {
          while (i < t.length && (t[i]!.startsWith("-") || NAME_VALUE.test(t[i]!))) i++
        }
      }
      const name = (t[i] ?? "").split("/").pop() ?? ""
      if (!subsAliases.has(name)) break
      const body = shellWords(subsAliases.get(name)!) ?? [subsAliases.get(name)!]
      t = [...t.slice(0, i), ...body, ...t.slice(i + 1)]
    }
    while (t.length && NAME_KEYWORDS.test(t[0]!)) t = t.slice(1)
    if (t[0] === "alias") {
      for (const a of t.slice(1)) {
        const eq = a.indexOf("=")
        if (eq > 0) subsAliases.set(a.slice(0, eq), a.slice(eq + 1))
      }
      return
    }
    if (t[0] === "for") {
      const name = t[1]
      const inAt = t.indexOf("in", 2)
      if (name && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        let values: string[]
        if (inAt >= 0) values = t.slice(inAt + 1).filter((v) => !OPERATORS.has(v))
        else values = Array.from({ length: 9 }, (_, k) => vars.get(String(k + 1))?.value).filter((v): v is string => v !== undefined)
        let chosen: string | undefined
        let chosenValue: string | undefined
        let chosenStore = false
        let unseen = false
        for (const v of values) {
          const ex = expandSimple(v)
          const raw = ex ?? v
          const storeText = stores.some((d) => raw.includes(d)) || /(?:^|[^\w.-])(?:\.opencode|\.cleo)(?:\/|$)/.test(raw)
          if (ex === undefined) unseen = true
          if (chosen === undefined || storeText) { chosen = raw; chosenValue = ex; chosenStore = storeText }
        }
        if (chosen !== undefined) {
          if (unseen) vars = vars.set(name, { value: undefined, raw: chosen, unknown: true })
          else if (chosenStore) vars = vars.set(name, { value: chosenValue, raw: chosen })
          else vars = vars.set(name, { value: undefined, raw: chosen })
        }
      }
      return
    }
    const assignments: string[] = []
    const takeAssignments = () => {
      while (t.length && (NAME_VALUE.test(t[0]!) || /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(t[0]!) || /^[A-Za-z_][A-Za-z0-9_]*\[[^\]]*\]=/.test(t[0]!))) assignments.push(t.shift()!)
    }
    takeAssignments()
    if (/^(?:export|local|readonly|declare|typeset)$/.test(t[0] ?? "")) {
      t.shift()
      while (t.length && /^[-+]/.test(t[0]!) && t[0] !== "--") t.shift()
      if (t[0] === "--") t.shift()
      takeAssignments()
    }
    const prefixAssignments = [...assignments]
    if (!t.length) {
      for (const a of prefixAssignments) applyAssignment(a)
      return
    }
    // Strip command prefixes (builtin/command/env/exec/...): builtin cd and command cd are cd.
    while (t.length && PREFIX_WORDS.has(t[0]!)) {
      const prefix = t.shift()!
      if (prefix === "sudo") {
        while (t.length && t[0]!.startsWith("-")) {
          const opt = t.shift()!
          if (opt === "--") break
          if (SUDO_ARG_OPTIONS.has(opt) && t.length) t.shift()
        }
        while (t.length && NAME_VALUE.test(t[0]!)) t.shift()
      } else if (prefix === "env") {
        let envAgain = true
        while (envAgain && t.length) {
          envAgain = false
          while (t.length && t[0]!.startsWith("-") && t[0] !== "-") {
            const opt = t.shift()!
            if (opt === "--") break
            if (opt === "--split-string" || opt === "--split-string=" || opt.startsWith("--split-string=")) {
              const str = opt.includes("=") ? opt.slice("--split-string=".length) : t.shift()
              if (str !== undefined) {
                const split = shellWords(str)
                if (split) { t.unshift(...split); envAgain = true }
                else forceRefuse(str)
              }
              continue
            }
            if (opt === "-C" || opt === "-u" || opt === "--chdir" || opt === "--unset") { if (t.length) t.shift(); continue }
            if (opt.startsWith("--")) continue
            for (let c = 1; c < opt.length; c++) {
              const ch = opt[c]!
              if (ch === "i" || ch === "0" || ch === "v") continue
              if (ch === "u" || ch === "C") { if (!opt.slice(c + 1) && t.length) t.shift(); break }
              if (ch === "S") {
                const str = opt.slice(c + 1) || t.shift()
                if (str !== undefined) {
                  const split = shellWords(str)
                  if (split) { t.unshift(...split); envAgain = true }
                  else forceRefuse(str)
                }
                break
              }
              break
            }
          }
          while (t.length && (NAME_VALUE.test(t[0]!) || /^[^=\s]+=[\s\S]*$/.test(t[0]!))) {
            const a = t.shift()!
            prefixAssignments.push(a)
            applyAssignment(a)
          }
          if (envAgain) continue
        }
      } else {
        while (t.length && (t[0]!.startsWith("-") || NAME_VALUE.test(t[0]!))) t.shift()
      }
    }
    // Prefix assignments before a command are in its environment (including a heredoc it reads).
    if (prefixAssignments.length && pending.length) {
      for (const h of pending) {
        let hv = VarEnv.from(h.vars)
        for (const a of prefixAssignments) applyAssignment(a, hv, (name, v) => { hv = hv.set(name, v) })
        h.vars = hv
      }
    }
    const cmd = (t[0] ?? "").split("/").pop() ?? ""
    const args = t.slice(1)
    if (cmd === "cd" || cmd === "pushd") {
      const arg = args.find((a) => a === "-" || !a.startsWith("-"))
      if (arg === "-") return
      const rawDir = arg ?? "~"
      const expanded = expandSimple(rawDir)
      const value = expanded === "~" || expanded === undefined ? (rawDir === "~" || arg === undefined ? vars.get("HOME")?.value : expanded) : expanded
      const dirUnknownVar = [...rawDir.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*|[0-9]+)\}?/g)].some((m) => vars.get(m[1]!)?.unknown)
      if (value && value !== "~") cwd = value.startsWith("/") ? normalize(value) : normalize(cwd ? join(cwd, value) : value)
      else if (rawDir && (dirUnknownVar || (/^[$`]/.test(rawDir) && (/\$\(|`|\$'/.test(rawDir) || /\\(?:x|u|U|0?[0-7]{2,3}|c)/.test(rawDir) || /\b(?:echo|printf)\b[^)]*(?:-[A-Za-z]*e|%[bc])/.test(rawDir)))))
        cwd = "\x00unknown"
      return
    }
    if (cmd === "set") {
      const at = args.indexOf("--")
      if (at >= 0) {
        const vals = args.slice(at + 1)
        for (let k = 0; k < vals.length; k++) { const value = expandSimple(vals[k]!); vars = vars.set(String(k + 1), value === undefined ? { value: undefined, raw: vals[k]!, unknown: true } : { value, raw: vals[k]! }) }
      }
      return
    }
    if (cmd === "shift") {
      // T388 round 8: model shift and shift N so positional parameters move as the shell moves them.
      const n = args[0] === undefined ? 1 : /^[0-9]+$/.test(args[0]!) ? Number(args[0]) : -1
      let maxK = 0
      for (const key of vars.keys()) if (/^[1-9][0-9]*$/.test(key)) maxK = Math.max(maxK, Number(key))
      if (n < 0) { for (let k = 1; k <= Math.max(9, maxK); k++) vars = vars.set(String(k), { value: undefined, raw: "", unknown: true }) }
      else {
        for (let k = 1; k <= Math.max(9, maxK); k++) {
          const src = vars.get(String(k + n))
          vars = vars.set(String(k), src ?? { value: "", raw: "" })
        }
      }
      return
    }
    if (cmd === "readarray" || cmd === "mapfile") {
      let k = 0
      while (k < args.length && args[k]!.startsWith("-") && args[k] !== "-") {
        const opt = args[k]!
        if (opt === "--") { k++; break }
        if (/^-[dOnsucC]$/.test(opt)) { k += 2; continue }
        k++
      }
      const arrName = args.slice(k).find((a) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(a)) ?? "MAPFILE"
      const input = cmdHereStrings[cmdHereStrings.length - 1]
      const text = input !== undefined ? expandSimple(input) : undefined
      if (text !== undefined) {
        const elems = text.split(/\r?\n/)
        if (elems.length && elems[elems.length - 1] === "") elems.pop()
        vars = vars.set(arrName, { value: elems[0] ?? "", raw: input ?? "", array: elems })
      } else vars = vars.set(arrName, { value: undefined, raw: "", unknown: true })
      return
    }
    if (cmd === "read") {
      let k = 0
      let arrayName: string | undefined
      while (k < args.length && args[k]!.startsWith("-") && args[k] !== "-") {
        const opt = args[k]!
        if (opt === "--") { k++; break }
        if (opt === "-a" && args[k + 1] !== undefined) { arrayName = args[k + 1]; k += 2; continue }
        if (opt.startsWith("-a") && opt.length > 2) { arrayName = opt.slice(2); k++; continue }
        if (/^-[dnNptui]$/.test(opt)) { k += 2; continue }
        k++
      }
      let names = args.slice(k).filter((a) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(a))
      if (arrayName) names = [arrayName]
      else if (!names.length) names = ["REPLY"]
      const input = cmdHereStrings[cmdHereStrings.length - 1]
      const text = input !== undefined ? expandSimple(input) : undefined
      let ifs: string | undefined = vars.get("IFS")?.value
      for (const a of prefixAssignments) {
        const m = /^IFS=([\s\S]*)$/.exec(a)
        if (m) ifs = expandSimple(m[1]!)
      }
      if (arrayName) {
        const vals = text !== undefined ? splitReadFieldsByIfs(text, ifs, Number.MAX_SAFE_INTEGER) : undefined
        vars = vars.set(arrayName, vals !== undefined ? { value: vals[0] ?? "", raw: input ?? "", array: vals } : { value: undefined, raw: "", unknown: true })
        return
      }
      const fields = text !== undefined ? splitReadFieldsByIfs(text, ifs, names.length) : []
      for (let n = 0; n < names.length; n++) {
        const name = names[n]!
        const value = text === undefined ? undefined : n === names.length - 1 ? fields[n] ?? text : fields[n] ?? ""
        vars = vars.set(name, value === undefined ? { value: undefined, raw: "", unknown: true } : { value, raw: input ?? "" })
      }
      return
    }
    if (cmd === "printf" && args[0] === "-v" && args[1] && /^[A-Za-z_][A-Za-z0-9_]*$/.test(args[1])) {
      const value = staticPrintf(args.slice(2))
      vars = vars.set(args[1], value === undefined ? { value: undefined, raw: args.slice(2).join(" "), unknown: true } : { value, raw: args.slice(2).join(" ") })
      return
    }
    if (cmd === "unset") {
      for (const a of args.filter((x) => !x.startsWith("-"))) vars = vars.set(a, { value: undefined, raw: "" })
    }
  }
  const eventsFromBody = (body: string, ctx: { cwd: string; vars: ReadonlyMap<string, ShellVar> }) => {
    for (const content of extractSubstitutions(body, true)) events.push({ content, cwd: ctx.cwd, vars: ctx.vars })
  }
  const readHeredoc = (at: number) => {
    let j = at + 2
    let stripTabs = false
    if (command[j] === "-") { stripTabs = true; j++ }
    while (command[j] === " " || command[j] === "\t") j++
    let k = j
    let raw = ""
    while (k < command.length && !/[\s;&|<>()]/.test(command[k]!)) {
      const ch = command[k]!
      if (ch === "'" || ch === '"') {
        const end = command.indexOf(ch, k + 1)
        if (end < 0) { k = command.length; break }
        raw += command.slice(k, end + 1)
        k = end + 1
      } else if (ch === "\\" && k + 1 < command.length) { raw += command.slice(k, k + 2); k += 2 }
      else { raw += ch; k++ }
    }
    const delim = raw.replace(/['"\\]/g, "")
    if (delim) pending.push({ delim, quoted: /['"\\]/.test(raw), stripTabs, cwd, vars })
    i = k
  }
  while (i < command.length) {
    const c = command[i]!
    if (c === "\\") {
      if (command[i + 1] === "\n") { i += 2; continue }
      if (command[i + 1] === "\r" && command[i + 2] === "\n") { i += 3; continue }
      token += command[i + 1] ?? ""
      tokenStarted = true
      i += 2
      continue
    }
    if (c === "$" && command[i + 1] === "'") {
      const q = scanQuoted(i, "ansi")
      if (q.ambiguous) forceRefuse(command.slice(i))
      token += command.slice(i + 2, q.end - 1)
      tokenStarted = true
      i = q.end
      continue
    }
    if (c === "'") {
      const q = scanQuoted(i, "single")
      if (q.ambiguous) forceRefuse(command.slice(i))
      token += command.slice(i + 1, q.end - 1)
      tokenStarted = true
      i = q.end
      continue
    }
    if (c === '"') {
      const q = scanQuoted(i, "double")
      if (q.ambiguous) forceRefuse(command.slice(i))
      token += command.slice(i + 1, q.end - 1)
      tokenStarted = true
      i = q.end
      continue
    }
    if (c === "$" && command[i + 1] === "{") {
      const end = skipBrace(command, i + 1)
      if (end >= command.length && command[end - 1] !== "}") forceRefuse(command.slice(i))
      addEmbedded(command.slice(i + 2, command[end - 1] === "}" ? end - 1 : end))
      token += command.slice(i, end)
      tokenStarted = true
      i = end
      continue
    }
    if (c === "#" && !tokenStarted && (i === 0 || /[\s;&|()<>]/.test(command[i - 1]!))) { const end = command.indexOf("\n", i); i = end < 0 ? command.length : end; continue }
    if ((c === "$" && command.startsWith("$((", i)) || (c === "(" && command.startsWith("((", i))) {
      let depth = 0
      let j = c === "$" ? i + 1 : i
      let closed = false
      for (; j < command.length; j++) {
        if (command[j] === "(") depth++
        else if (command[j] === ")" && --depth === 0) { j++; closed = true; break }
      }
      const start = c === "$" ? i + 3 : i + 2
      addEmbedded(command.slice(start, closed ? j - 2 : j))
      i = j
      continue
    }
    if (c === "$" && command[i + 1] === "[") {
      let depth = 0
      let j = i + 1
      for (; j < command.length; j++) {
        if (command[j] === "[") depth++
        else if (command[j] === "]" && --depth === 0) { j++; break }
      }
      const closed = j <= command.length && command[j - 1] === "]"
      addEmbedded(command.slice(i + 2, closed ? j - 1 : j))
      i = j
      continue
    }
    if (c === "$" && command[i + 1] === "(") {
      const r = readCommandSub(command, i + 1)
      if (command[r.end] !== ")") forceRefuse(command.slice(i))
      else addSub(r.content)
      token += command.slice(i, r.end + 1)
      tokenStarted = true
      i = r.end + 1
      continue
    }
    if (c === "`") {
      const r = readBacktick(command, i)
      if (command[r.end] !== "`") { i++; continue }
      addSub(r.content)
      token += command.slice(i, r.end + 1)
      tokenStarted = true
      i = r.end + 1
      continue
    }
    if ((c === "<" || c === ">") && command[i + 1] === "(") {
      const r = readCommandSub(command, i + 1)
      if (command[r.end] !== ")") forceRefuse(command.slice(i))
      else addSub(r.content)
      token += "\x05"
      tokenStarted = true
      i = r.end + 1
      continue
    }
    if (c === "<" && command.startsWith("<<<", i)) {
      let j = i + 3
      while (command[j] === " " || command[j] === "\t") j++
      const start = j
      let quote: string | undefined
      let depth = 0
      for (; j < command.length; j++) {
        const ch = command[j]!
        if (quote) {
          if (ch === "\\" && quote !== "'" && j + 1 < command.length) { j++; continue }
          if (ch === quote) quote = undefined
          continue
        }
        if (ch === "\\" && j + 1 < command.length) { j++; continue }
        if (ch === "'" || ch === '"') { quote = ch; continue }
        if (ch === "(") depth++
        else if (ch === ")" && depth > 0) depth--
        if (depth === 0 && /[\s;&|<>]/.test(ch)) break
      }
      const raw = command.slice(start, j)
      for (const content of extractSubstitutions(raw, false)) addSub(content)
      hereStrings.push(raw)
      i = j
      continue
    }
    if (c === "<" && command.startsWith("<<", i) && command[i + 2] !== "<" && command[i - 1] !== "<") {
      readHeredoc(i)
      continue
    }
    if (c === "\n") {
      i++
      finalizeCommand()
      for (const h of pending) {
        const body: string[] = []
        while (i <= command.length) {
          const nl = command.indexOf("\n", i)
          const line = command.slice(i, nl < 0 ? command.length : nl)
          const compared = h.stripTabs ? line.replace(/^\t+/, "") : line
          if (compared === h.delim) { i = nl < 0 ? command.length : nl + 1; break }
          if (nl < 0) { body.push(line); i = command.length; break }
          body.push(line)
          i = nl + 1
        }
        if (!h.quoted) {
          const bodyText = body.join("\n")
          // T382 round 6: a linear nested-heredoc check (the old /[\s\S]*<</ regex backtracked on a 3,000-line body).
          let subAt = -1
          for (let k = 0; k < bodyText.length; k++) {
            if (bodyText[k] === "`" || (bodyText[k] === "$" && bodyText[k + 1] === "(" && bodyText[k + 2] !== "(")) { subAt = k; break }
          }
          const complex = /\$'|\$\{/.test(bodyText) || (subAt >= 0 && bodyText.indexOf("<<", subAt) >= 0)
          // T382 round 6: parse the body's substitutions in every case; failing closed on a mentioned store only adds
          // refusals, it never skips the parsed substitutions (rm -rf . / .open* / find . -delete beside ${V}).
          eventsFromBody(bodyText, h)
          if (complex) forceRefuse(bodyText, h.cwd, h.vars)
        }
      }
      pending = []
      continue
    }
    if (c === ";" || c === "&" || c === "|" || c === "(" || c === ")") {
      if (c === "&" && (command[i + 1] === ">" || command[i - 1] === ">" || command[i - 1] === "<")) { i++; continue }
      if (c === "|" && command[i + 1] === "|") i += 2
      else if (c === "&" && command[i + 1] === "&") i += 2
      else if (c === ";" && command[i + 1] === ";") i += 2
      else i++
      finalizeCommand()
      continue
    }
    if (c === " " || c === "\t" || c === "\r" || c === "<" || c === ">") { pushToken(); i++; continue }
    token += c
    tokenStarted = true
    i++
  }
  finalizeCommand()
  return events
}

/**
 * T247: the write targets of a command read as the shell runs it: comments and heredoc bodies dropped, quotes spliced (shellWords,
 * the host guard's reader), leading keywords and braces skipped (NAME_KEYWORDS), each cd, pushd and popd followed (cd - and popd
 * return to the remembered directory) and every relative target resolved against the shell's cwd (`cwd`, project-relative or
 * absolute), a VAR= set earlier in the command substituted, and the result normalised lexically. Writes are redirections, tee,
 * sed -i, dd of=, -t of cp, mv and install, and the operands of the file commands in WRITERS. A target that cannot be resolved is
 * judged by its whole spelling (with the cwd's when relative) and answered with the store when that names it; only a temporary
 * directory prefix (a variable set from mktemp here, or TMPDIR, TMP, TEMP, TEMPDIR) is outside. A cd the guard cannot resolve
 * leaves the known cwd: relative writes from there are judged by their spelling and the cd's, and pass from a temporary directory. A line the reader cannot split is refused only when it names a store; the rest are still read.
 * Limits (an accident guard, not a sandbox): symlinks are not followed, inline interpreters and eval are left to the pattern pass
 * above, and an unresolvable target that never spells the store (a variable from the environment) passes.
 */
function resolvedWriteTargets(command: string, goalsRel: readonly string[], cwd: string, archives: readonly string[] = [], depth = 0, projectRoot = "", inherited?: ReadonlyMap<string, { value?: string; raw: string }>, t380Mode = false): string[] {
  const found = new Set<string>()
  // T388 round 8: script files written by a heredoc in THIS command (`cat > $D/chk2.sh <<'E'`): a later xargs shell
  // running that exact declared script is checked through the normal script recursion, not the blanket transform rule.
  const heredocScriptTargets: string[] = []
  for (const m of command.matchAll(/\b(?:cat|tee)\b[^\n;|&]*?(?:>>?|\btee\b)\s*(['"]?)([^\s'";|&<>()]+)\1[^\n;|&]*?<</g)) heredocScriptTargets.push(m[2]!)
  const tidy = (p: string) => normalize(p).replace(/(.)\/+$/, "$1") || "."
  // A real absolute path: canonicalise the existing prefix so /var/... and /private/var/... (or /tmp and /private/tmp) compare equal.
  const canonicalAbs = (p: string): string => {
    const clean = tidy(p)
    if (!clean.startsWith("/")) return clean
    if (clean === "/") return "/"
    const parts = clean.split("/").filter(Boolean)
    for (let i = parts.length; i > 0; i--) {
      try {
        const real = realpathSync(`/${parts.slice(0, i).join("/")}`)
        const rest = parts.slice(i)
        return rest.length ? tidy(join(real, ...rest)) : tidy(real)
      } catch {}
    }
    return clean
  }
  // T363 round 2: the project root (absolute) anchors absolute paths, cwd and git -C; without one, an absolute cwd is the
  // project root for older callers. A path outside it never reaches a store, and a relative path is resolved against it.
  const rootAbs = projectRoot.startsWith("/") ? canonicalAbs(projectRoot) : cwd.startsWith("/") ? canonicalAbs(cwd) : undefined
  const initialBase = cwd ? (cwd.startsWith("/") ? canonicalAbs(cwd) : rootAbs ? tidy(join(rootAbs, cwd)) : tidy(cwd)) : (rootAbs ?? "")
  const homeRaw = process.env.HOME || homedir()
  let homeAbs: string | undefined
  let homeResolved = false
  const getHomeAbs = (): string | undefined => {
    if (!homeResolved) {
      homeResolved = true
      homeAbs = homeRaw && homeRaw.startsWith("/") ? canonicalAbs(homeRaw) : undefined
    }
    return homeAbs
  }
  // T363 round 3: the nearest enclosing git repository root (a .git dir or worktree file), for git operations outside the
  // project root that still span the project (project in a repo subfolder, or another path of the same repo).
  const repoRootOf = (dir: string): string | undefined => {
    let cur = canonicalAbs(dir)
    if (!cur.startsWith("/")) return undefined
    for (;;) {
      if (existsSync(join(cur, ".git"))) return cur
      const parent = dirname(cur)
      if (parent === cur) return undefined
      cur = parent
    }
  }
  const projectRepo = rootAbs ? repoRootOf(rootAbs) : undefined
  const storeRel = goalsRel.map((dir) => tidy(dir))
  const parentOf = (dir: string) => (dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "")
  const endsWithPath = (text: string, suffix: string) => {
    const clean = text.replace(/\/+$/, "")
    const s = suffix.replace(/^\.\//, "")
    return clean === suffix || clean.endsWith(`/${s}`) || (s.includes("/") && clean.endsWith(s))
  }
  // A spelling the reader cannot resolve: a store it names, or for a live store its parent (rm -rf "$PWD/.opencode"). An
  // absolute spelling outside the project root names nothing here (T363 round 2: /tmp/x/.opencode is not this project).
  const named = (text: string) =>
    goalsRel.filter((dir, i) => {
      const d = storeRel[i]!
      let hay = text
      if (text.startsWith("/")) {
        if (!rootAbs) return false
        if (text === rootAbs) return !archives.includes(dir)
        if (text.startsWith(`${rootAbs}/`)) hay = text.slice(rootAbs.length + 1)
        else return false
      }
      const esc = d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      if (new RegExp(`(?:^|[^\\w.-])${esc}(?![\\w.-])`).test(hay)) return true
      if (archives.includes(dir)) return false
      const parent = parentOf(d)
      return Boolean(parent && endsWithPath(hay, parent))
    })
  const refuse = (text: string) => { for (const dir of named(text)) found.add(dir) }
  // T388 review: shell function definitions and aliases. Collect them, inline calls at their execution point (so `cd` in a
  // function/alias carries to later commands, and `f arg` passes positional parameters), and scan defined bodies for writes.
  const preprocessShellDefs = (input: string): { text: string; bodies: string[] } => {
    const defs = new Map<string, string>()
    const aliases = new Map<string, string>()
    const bodies: string[] = []
    const KEEP_START = new Set(["if", "then", "else", "elif", "do", "while", "until", "fi", "done", "!", "time", "builtin", "command", "exec", "env", "sudo", "nohup", "nice", "stdbuf", "timeout"])
    const skipAtom = (s: string, i: number): number => {
      const c = s[i]!
      if (c === "\\") return Math.min(s.length, i + 2)
      if (c === "'") { const end = s.indexOf("'", i + 1); return end < 0 ? s.length : end + 1 }
      if (c === '"') {
        let j = i + 1
        while (j < s.length) {
          if (s[j] === "\\") j += 2
          else if (s[j] === '"') return j + 1
          else j++
        }
        return s.length
      }
      if (c === "`") { const r = readBacktick(s, i); return Math.min(s.length, r.end + 1) }
      if (c === "$" && s[i + 1] === "(") { const r = readCommandSub(s, i + 1); return Math.min(s.length, r.end + 1) }
      if (c === "$" && s[i + 1] === "{") return Math.min(s.length, skipBrace(s, i + 1))
      return i + 1
    }
    const commandEnd = (s: string, from: number): number => {
      let i = from
      while (i < s.length) {
        const c = s[i]!
        if (c === "'" || c === '"' || c === "`" || c === "\\" || (c === "$" && (s[i + 1] === "(" || s[i + 1] === "{"))) { i = skipAtom(s, i); continue }
        if (c === ";" || c === "\n" || c === "|" || c === "&" || c === ")" || c === "}") return i
        i++
      }
      return i
    }
    const braceEnd = (s: string, open: number): number => {
      let depth = 0
      let i = open
      while (i < s.length) {
        const c = s[i]!
        if (c === "'" || c === '"' || c === "`" || c === "\\" || (c === "$" && (s[i + 1] === "(" || s[i + 1] === "{")) || c === "`") { i = skipAtom(s, i); continue }
        if (c === "{") depth++
        else if (c === "}" && --depth === 0) return i
        i++
      }
      return -1
    }
    // Pass 1: remove definitions and collect functions/aliases.
    let stripped = ""
    let atStart = true
    let i = 0
    while (i < input.length) {
      const c = input[i]!
      if (c === " " || c === "\t" || c === "\r") { stripped += c; i++; continue }
      if (c === "\n" || c === ";" || c === "|" || c === "&" || c === "(" || c === "{") { stripped += c; i++; atStart = true; continue }
      if (c === ")" || c === "}") { stripped += c; i++; atStart = false; continue }
      if (c === "'" || c === '"' || c === "`" || c === "\\" || (c === "$" && (input[i + 1] === "(" || input[i + 1] === "{"))) {
        const j = skipAtom(input, i); stripped += input.slice(i, j); i = j; atStart = false; continue
      }
      if (!atStart) { stripped += c; i++; continue }
      const rest = input.slice(i)
      const fm = /^function\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(\s*\))?\s*\{/.exec(rest) ?? /^([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*\)\s*\{/.exec(rest)
      if (fm) {
        const name = fm[1] ?? fm[2]!
        const open = i + fm[0].length - 1
        const close = braceEnd(input, open)
        if (close >= 0) {
          const body = input.slice(open + 1, close)
          defs.set(name, body)
          bodies.push(body)
          i = close + 1
          atStart = false
          continue
        }
      }
      const am = /^alias(?=\s)/.exec(rest)
      if (am) {
        const end = commandEnd(input, i)
        const words = shellWords(input.slice(i, end)) ?? []
        for (const w of words.slice(1)) {
          const eq = w.indexOf("=")
          if (eq > 0) aliases.set(w.slice(0, eq), w.slice(eq + 1))
        }
        i = end
        atStart = false
        continue
      }
      const wm = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest)
      if (wm) {
        const word = wm[0]
        const j = i + word.length
        if (input[j] === "=") {
          let k = j + 1
          while (k < input.length && !/[\s;&|()<>]/.test(input[k]!)) k = skipAtom(input, k)
          stripped += input.slice(i, k)
          i = k
          continue
        }
        if (KEEP_START.has(word)) { stripped += word; i = j; continue }
        stripped += word
        i = j
        atStart = false
        continue
      }
      stripped += c; i++; atStart = false
    }
    // Pass 2: inline function calls and aliases at command position (bounded passes for nested calls).
    let text = stripped
    for (let pass = 0; pass < 8; pass++) {
      let out = ""
      let at = true
      let changed = false
      let j = 0
      while (j < text.length) {
        const c = text[j]!
        if (c === " " || c === "\t" || c === "\r") { out += c; j++; continue }
        if (c === "\n" || c === ";" || c === "|" || c === "&" || c === "(" || c === "{") { out += c; j++; at = true; continue }
        if (c === ")" || c === "}") { out += c; j++; at = false; continue }
        if (c === "'" || c === '"' || c === "`" || c === "\\" || (c === "$" && (text[j + 1] === "(" || text[j + 1] === "{"))) {
          const k = skipAtom(text, j); out += text.slice(j, k); j = k; at = false; continue
        }
        if (!at) { out += c; j++; continue }
        const rest = text.slice(j)
        const wm = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest)
        if (wm) {
          const word = wm[0]
          const k = j + word.length
          if (text[k] === "=") {
            let e = k + 1
            while (e < text.length && !/[\s;&|()<>]/.test(text[e]!)) e = skipAtom(text, e)
            out += text.slice(j, e); j = e; continue
          }
          if (KEEP_START.has(word)) { out += word; j = k; continue }
          if (defs.has(word)) {
            const end = commandEnd(text, k)
            const argsText = text.slice(k, end).trim()
            out += `set -- ${argsText}; ${defs.get(word)}`
            j = end
            at = false
            changed = true
            continue
          }
          if (aliases.has(word)) {
            out += aliases.get(word)!
            j = k
            at = false
            changed = true
            continue
          }
          out += word; j = k; at = false; continue
        }
        out += c; j++; at = false
      }
      text = out
      if (!changed) break
      if (text.length > 256 * 1024) break
    }
    return { text, bodies }
  }
  // T388 re-review (b): backtick substitutions are argument lists too; normalize them to $(...) outside single quotes.
  const convertBackticks = (text: string): string => {
    let out = ""
    let i = 0
    let single = false
    let double = false
    while (i < text.length) {
      const c = text[i]!
      if (single) {
        out += c
        if (c === "'") single = false
        i++
        continue
      }
      if (c === "\\") {
        out += text.slice(i, i + 2)
        i += 2
        continue
      }
      if (c === "'" && !double) { single = true; out += c; i++; continue }
      if (c === '"') { double = !double; out += c; i++; continue }
      if (c === "`") {
        const r = readBacktick(text, i)
        if (text[r.end] === "`") {
          out += `$(${r.content})`
          i = r.end + 1
          continue
        }
      }
      out += c
      i++
    }
    return out
  }
  const shellPre = preprocessShellDefs(convertBackticks(withoutText(command)))
  // find's grouping parentheses, escaped or quoted and standing as whole words, become words of their own (\x01 and \x02), never a subshell.
  // T371: the closing paren may touch a following separator (\)|xargs rm, \); , \)&).
  const baseText = shellPre.text
    .replace(/(^|\s)(?:\\\(|'\('|"\(")(?=\s|$|[;|&)<>])/gm, "$1\x01")
    .replace(/(^|\s)(?:\\\)|'\)'|"\)")(?=\s|$|[;|&)<>])/gm, "$1\x02")
  // T380 round 3: main's parser is untouched; only the enhanced pass keeps esc and quoted semicolons as find words.
  const text = t380Mode ? baseText.replace(/(^|\s)(?:\\;|'\\;'|"\\;"|';'|";")(?=\s|$|[;|&)<>])/gm, `$1${FIND_EXEC_END}`) : baseText
  let read = shellWords(text)
  if (!read) {
    // Never off for the whole command: read line by line, and refuse only a line that cannot be read and names a store.
    read = []
    for (const line of text.split("\n")) {
      const w = shellWords(line)
      if (w) read.push(...w, ";")
      else { refuse(line); read.push(";") }
    }
  }
  // An unquoted $( ) is read as one word (its text kept for the store's spelling).
  const rawWords: string[] = []
  for (let i = 0; i < read.length; i++) {
    if (!read[i]!.endsWith("$") || read[i + 1] !== "(") { rawWords.push(read[i]!); continue }
    let depth = 0
    let j = i + 1
    for (; j < read.length; j++) if (read[j] === "(") depth++; else if (read[j] === ")" && --depth === 0) break
    rawWords.push(`${read[i]}(${read.slice(i + 2, j).join(" ")})`)
    i = j
  }
  // T388: array literal assignment `a=(one two)` becomes one marker token carrying its elements.
  const words: string[] = []
  for (let i = 0; i < rawWords.length; i++) {
    const w = rawWords[i]!
    const m = /^([A-Za-z_][A-Za-z0-9_]*)(\+?=)$/.exec(w)
    if (m && rawWords[i + 1] === "(") {
      let depth = 0
      let j = i + 1
      const elems: string[] = []
      for (; j < rawWords.length; j++) {
        const x = rawWords[j]!
        if (x === "(") { depth++; if (depth > 1) elems.push(x) }
        else if (x === ")") { depth--; if (depth === 0) break; elems.push(x) }
        else if (depth >= 1) elems.push(x)
      }
      if (depth === 0) { words.push(`\x06A\x06${m[1]}${m[2] === "+=" ? "+" : ""}\x06${elems.join("\x06")}`); i = j; continue }
    }
    words.push(w)
  }
  const vars = new VarOverlay(inherited)
  // The shell's cwd: base when known; else `spell`, the spelling it was reached by, or `outside` for a temporary directory.
  type Dir = { base: string | undefined; spell: string; outside?: boolean }
  let here: Dir = initialBase === "" ? { base: "", spell: "" } : { base: initialBase, spell: initialBase }
  let previous: Dir = { base: undefined, spell: "cd -" }
  const stack: Dir[] = []
  // A word with the variables set so far substituted: value is undefined when anything dynamic is left; raw keeps its spelling,
  // where a dynamic variable's own spelling counts only as the word's lead (notes-$n.txt is a file name, whatever $n reads).
  // Known static substitutions before variable expansion: ~ and $HOME (T363 round 3), $PWD/$(pwd), $(git rev-parse
  // --show-toplevel) and $(dirname <static path>). Unresolvable spellings stay dynamic and are judged by their whole text.
  const homeForTilde = (): string | undefined => {
    const assigned = vars.get("HOME")
    if (!assigned) return getHomeAbs()
    if (assigned.value === undefined) return undefined
    if (assigned.value.startsWith("/")) return canonicalAbs(assigned.value)
    if (here.base?.startsWith("/")) return canonicalAbs(join(here.base, assigned.value))
    return undefined
  }
  const substituteKnown = (word: string): string => {
    let pre = word
    const home = word.includes("~") || word.includes("$HOME") || word.includes("${HOME}") ? homeForTilde() : undefined
    if (home) {
      pre = pre.replace(/^~(?=\/|$)/, home)
      pre = pre.replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, (m) => (vars.has("HOME") ? m : home))
    }
    if (previous.base?.startsWith("/")) {
      pre = pre.replace(/^~-(?=\/|$)/, previous.base)
      pre = pre.replace(/\$\{OLDPWD\}|\$OLDPWD(?![A-Za-z0-9_])/g, (m) => (vars.has("OLDPWD") ? m : previous.base!))
    }
    if (here.base !== undefined && here.base.startsWith("/")) {
      pre = pre.replace(/^~\+(?=\/|$)/, here.base)
      pre = pre.replace(/\$\{PWD\}|\$PWD(?![A-Za-z0-9_])/g, (m) => (vars.has("PWD") ? m : here.base!))
      pre = pre.replace(/\$\(\s*pwd\s*\)|`\s*pwd\s*`/g, here.base)
    }
    if (rootAbs) pre = pre.replace(/\$\(\s*git\s+rev-parse\s+--show-toplevel\s*\)/g, rootAbs)
    pre = pre.replace(/\$\(\s*dirname\s+([^()]+?)\s*\)/g, (match, rawArg: string) => {
      let arg = rawArg.trim()
      if ((arg.startsWith("'") && arg.endsWith("'")) || (arg.startsWith('"') && arg.endsWith('"'))) arg = arg.slice(1, -1)
      const home = homeForTilde()
      if (home) arg = arg.replace(/^~(?=\/|$)/, home)
      arg = arg.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*|[0-9]+)\}|\$([A-Za-z_][A-Za-z0-9_]*|[0-9]+)/g, (m, a, b) => {
        const name = a ?? b
        if (name === "PWD" && !vars.has("PWD") && here.base?.startsWith("/")) return here.base
        if (name === "HOME" && !vars.has("HOME")) {
          const home = homeForTilde()
          if (home) return home
        }
        const v = vars.get(name)
        return v?.value ?? v?.raw ?? m
      })
      if (arg.startsWith("/")) return dirname(tidy(arg))
      if (arg === "." || arg === "") return "."
      if (arg.startsWith("~") || arg.startsWith("$")) return match
      if (here.base?.startsWith("/")) return dirname(tidy(join(here.base, arg)))
      return match
    })
    return pre
  }
  const expand = (word: string) => {
    const pre = substituteKnown(word)
    const staticValue = expandStaticShellText(pre, vars, 0, (name, value) => { vars.set(name, value) })
    if (staticValue !== undefined && !/`|\$\(/.test(staticValue)) return { value: staticValue.includes("$") ? undefined : staticValue, raw: staticValue }
    let dynamic = /`|\$\(/.test(pre)
    const sub = (pick: (v: { value?: string; raw: string }, at: number) => string | undefined) =>
      pre.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*|[0-9]+)\}|\$([A-Za-z_][A-Za-z0-9_]*|[0-9]+)/g, (m, a, b, at: number) => {
        const v = vars.get(a ?? b)
        const out = v ? pick(v, at) : undefined
        if (out === undefined) dynamic = true
        return out ?? m
      })
    const value = sub((v) => v.value)
    const raw = sub((v, at) => (v.value !== undefined || at === 0 ? v.raw : undefined))
    return { value: dynamic || value.includes("$") ? undefined : value, raw }
  }
  // A word led by a temporary directory: a variable set in this command from mktemp (or from TMPDIR and kin), or TMPDIR, TMP,
  // TEMP or TEMPDIR from the environment. Only such a prefix is outside; any other variable is judged by the whole spelling.
  const temporary = (word: string) => {
    const m = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)/.exec(word)
    if (!m) return false
    const v = vars.get(m[1]!)
    const family = /^\$\{?(?:TMPDIR|TMP|TEMP|TEMPDIR)\b/
    if (!v) return family.test(word)
    return v.value === undefined && (/\bmktemp\b/.test(v.raw) || family.test(v.raw))
  }
  const partMatches = (pat: string, seg: string, dot = false) => (/[*?[]/.test(pat) ? (dot || pat.startsWith(".") || !seg.startsWith(".")) && globPart(pat).test(seg) : pat === seg)
  // Where a project-relative path stands to a store: "in" it (the store itself, inside it, or a glob that can match it), "above"
  // it (a parent, the project root included, or a glob that can match one), or undefined. Absolute and escaping paths are
  // resolved against the root before reaching here.
  const relation = (path: string, dir: string): "in" | "above" | undefined => {
    if (path === ".") return "above"
    if (path.startsWith("/") || path === ".." || path.startsWith("../")) return undefined
    const p = path.split("/")
    const d = dir.split("/")
    for (let i = 0; i < Math.min(p.length, d.length); i++) if (!partMatches(p[i]!, d[i]!)) return undefined
    return p.length >= d.length ? "in" : "above"
  }
  // Where a resolved target stands: an absolute path at/under the root is its relative spelling; a strict ancestor of the
  // root (the folder containing the project, the repo root above a project subfolder) reaches the project for removers;
  // anything else is outside.
  const mapAbs = (abs: string): { path?: string; outside?: boolean; ancestor?: boolean } => {
    if (!rootAbs) return { outside: true }
    if (abs === rootAbs) return { path: "." }
    if (abs.startsWith(`${rootAbs}/`)) return { path: abs.slice(rootAbs.length + 1) }
    if (abs === "/" || rootAbs.startsWith(`${abs}/`)) return { ancestor: true }
    return { outside: true }
  }
  const mapTarget = (rawValue: string, baseDir: Dir): { path?: string; outside?: boolean; ancestor?: boolean } => {
    if (!rawValue || rawValue.startsWith("~")) return { outside: true }
    if (rawValue.startsWith("/")) return mapAbs(canonicalAbs(rawValue))
    if (baseDir.base === undefined) return { outside: true }
    const base = baseDir.base
    if (base.startsWith("/")) return mapAbs(canonicalAbs(join(base, rawValue)))
    return { path: tidy(join(base === "" ? "." : base, rawValue)) }
  }
  // T388 re-review narrowing: a write path whose known leading directory is already outside the project root (a temp/log
  // path, another worktree, a home archive) cannot reach this project's goal stores by accident. Dynamic tails are judged
  // only when the static prefix stays inside the project; unknown roots still fail closed.
  const dirOutsideProject = (baseDir: Dir): boolean => {
    if (!rootAbs) return false
    if (baseDir.outside) return true
    const base = baseDir.base
    if (!base || !base.startsWith("/")) return false
    const abs = canonicalAbs(base)
    if (abs === rootAbs || abs.startsWith(`${rootAbs}/`)) return false
    if (abs === "/" || rootAbs.startsWith(`${abs}/`)) return false
    return true
  }
  const wordOutsideProject = (word: string, baseDir: Dir = here): boolean => {
    if (!rootAbs) return false
    const expanded = expand(word).raw
    // An unknown whole variable has an empty raw spelling; keep the word so its dynamic lead is seen.
    let raw = expanded && expanded.trim() ? expanded : word
    if (raw.startsWith("~+") && here.base?.startsWith("/")) raw = here.base + raw.slice(2)
    else if (raw.startsWith("~-") && previous.base?.startsWith("/")) raw = previous.base + raw.slice(2)
    else if (raw.startsWith("~")) {
      const home = homeForTilde()
      if (home) raw = home + raw.slice(1)
    }
    const dyn = raw.search(/[$`*?[{\x01\x02\x05\x06]/)
    if (dyn === 0) return dirOutsideProject(baseDir)
    const prefix = dyn > 0 ? raw.slice(0, dyn) : raw
    if (!prefix) return false
    const slash = prefix.lastIndexOf("/")
    const dirPart = slash < 0 ? "." : prefix.slice(0, slash) || "/"
    let abs: string | undefined
    if (dirPart.startsWith("/")) abs = canonicalAbs(dirPart)
    else if (baseDir.outside) return true
    else if (baseDir.base?.startsWith("/")) abs = canonicalAbs(join(baseDir.base, dirPart))
    else return false
    if (!abs) return false
    if (abs === rootAbs || abs.startsWith(`${rootAbs}/`)) return false
    if (abs === "/" || rootAbs.startsWith(`${abs}/`)) return false
    return true
  }
  // A dynamic file name under a known project subdirectory that is not a goal-store ancestor (e.g. `.capture/log-$id.log`)
  // cannot land in `.opencode/goals` or `.cleo/goals` by accident; only paths at the root or under a store stay fail-closed.
  const wordInNonStoreSubdir = (word: string, baseDir: Dir = here): boolean => {
    if (!rootAbs) return false
    const expanded = expand(word).raw
    const raw = expanded && expanded.trim() ? expanded : word
    const dyn = raw.search(/[$`*?[{\x01\x02\x05\x06]/)
    if (dyn <= 0) return false
    const prefix = raw.slice(0, dyn)
    if (!prefix || prefix.endsWith("/") || /(?:^|\/)\.\.(?:\/|$)/.test(prefix)) return false
    const slash = prefix.lastIndexOf("/")
    const dirPart = slash < 0 ? "." : prefix.slice(0, slash) || "/"
    if (dirPart === "." || dirPart === "") return false
    let abs: string | undefined
    if (dirPart.startsWith("/")) abs = canonicalAbs(dirPart)
    else if (baseDir.base?.startsWith("/")) abs = canonicalAbs(join(baseDir.base, dirPart))
    if (!abs) return false
    const rel = abs === rootAbs ? "" : abs.startsWith(`${rootAbs}/`) ? abs.slice(rootAbs.length + 1) : undefined
    if (!rel) return false
    const first = rel.split("/")[0]!
    return first !== ".opencode" && first !== ".cleo"
  }
  // `reach`: 0 the path alone; 1 a parent of a live store too (find, xargs, git, chmod -R); 2 the project root as well (rm, mv).
  // A parent answers a live store only: an archive is guarded for writes into it, not for a parent's removal.
  // `baseDir` resolves relative operands (git -C moves git's cwd); `skipArchives` keeps archives out of git clean and stash.
  // T375 round 2: shell brace expansion for any comma group ({.opencode,dist}, ${PWD}/{...}), skipping ${VAR}.
  const braceExpand = (word: string, depth = 0): string[] => {
    if (depth > 8) return [word]
    for (let open = 0; open < word.length; open++) {
      if (word[open] !== "{" || (open > 0 && word[open - 1] === "$")) continue
      let nest = 0
      let close = -1
      for (let i = open; i < word.length; i++) {
        if (word[i] === "{") nest++
        else if (word[i] === "}" && --nest === 0) { close = i; break }
      }
      if (close < 0) continue
      const body = word.slice(open + 1, close)
      const parts: string[] = []
      let inner = 0
      let start = 0
      let comma = false
      for (let i = 0; i < body.length; i++) {
        const c = body[i]!
        if (c === "{") inner++
        else if (c === "}") inner--
        else if (c === "," && inner === 0) { parts.push(body.slice(start, i)); start = i + 1; comma = true }
      }
      parts.push(body.slice(start))
      if (!comma) continue
      const pre = word.slice(0, open)
      const post = word.slice(close + 1)
      return parts.flatMap((part) => braceExpand(pre + part + post, depth + 1))
    }
    return [word]
  }
  // Shell options that make a wildcard match dotfiles (shopt -s dotglob, set -o dotglob/setopt globdots, GLOBIGNORE) or zsh glob qualifiers *(D)/^.git(D).
  let dotGlob = /(?:^|\s)\S*\([^)]*\bD\b[^)]*\)/.test(command)
  // Conditional/bare cd, CDPATH and env -C/--chdir leave the cwd unknown; any write is then unbounded. Tracked from the
  // parsed shell words so prose strings containing "if" or "||" are not mistaken for a conditional cd.
  let cwdUnknown = false
  let controlDepth = 0
  let lastFlushedWasCd = false
  // Symlinks created earlier in this same command make writes through their link path unbounded when the link target can
  // reach the project (inside the root or an ancestor of it); an unresolved target fails closed.
  const createdLinks = new Map<string, string>()
  const wordAbsPath = (raw: string, baseDir: Dir): string | undefined => {
    const ex = expand(raw)
    const v = ex.value ?? raw
    if (!v || /[*?[\]]/.test(v)) return undefined
    if (v.startsWith("/")) return canonicalAbs(v)
    if (baseDir.base?.startsWith("/")) return canonicalAbs(join(baseDir.base === "" ? "." : baseDir.base, v))
    return undefined
  }
  const wordGlobAbs = (raw: string, baseDir: Dir, linkSelfSafe: boolean): { abs?: string; glob: boolean } => {
    const exact = wordAbsPath(raw, baseDir)
    if (exact) return { abs: exact, glob: false }
    const glob = /[*?[\]]/.test(raw)
    if (!glob) return { glob: false }
    const at = raw.search(/[*?[\]]/)
    const prefix = raw.slice(0, at)
    const ex = expand(prefix)
    const v = ex.value ?? prefix
    let abs: string | undefined
    if (v.startsWith("/")) abs = canonicalAbs(v)
    else if (baseDir.base?.startsWith("/")) abs = canonicalAbs(join(baseDir.base === "" ? "." : baseDir.base, v))
    return { abs, glob: true }
  }
  const linkPathMatches = (abs: string, link: string, glob: boolean): boolean => {
    if (!glob) return abs === link || abs.startsWith(`${link}/`)
    return abs === link || abs.startsWith(`${link}/`) || link.startsWith(`${abs}/`) || (abs === "/" && link.startsWith("/"))
  }
  const wordWalksCreatedLink = (raw: string, baseDir: Dir = here, linkSelfSafe = false): boolean => {
    if (!createdLinks.size) return false
    const { abs, glob } = wordGlobAbs(raw, baseDir, linkSelfSafe)
    if (!abs) return false
    for (const [link, target] of createdLinks) {
      if (!linkPathMatches(abs, link, glob)) continue
      // Removing or moving the symlink itself never writes its target; a child path or a following write still does.
      if (!glob && abs === link && linkSelfSafe && !raw.endsWith("/")) continue
      if (!target || !rootAbs) return true
      if (target === rootAbs || target === "/" || rootAbs.startsWith(`${target}/`)) return true
      for (const dir of [...goalsRel, ...archives]) {
        const storeAbs = canonicalAbs(join(rootAbs, dir))
        if (target === storeAbs || target.startsWith(`${storeAbs}/`) || storeAbs.startsWith(`${target}/`)) return true
      }
      // A link into a non-store project subdirectory is bounded unless its write can traverse or target an unseen path.
      if (target.startsWith(`${rootAbs}/`) && (/(?:^|\/)\.\.(?:\/|$)/.test(raw) || /[$`*?[{\x01\x02\x05\x06]/.test(raw))) return true
    }
    return false
  }
  const wordWalksCreatedArchive = (raw: string, baseDir: Dir = here, linkSelfSafe = false): boolean => {
    if (!createdLinks.size || !archives.length) return false
    const { abs, glob } = wordGlobAbs(raw, baseDir, linkSelfSafe)
    if (!abs) return false
    for (const [link, target] of createdLinks) {
      if (!linkPathMatches(abs, link, glob)) continue
      if (!glob && abs === link && linkSelfSafe && !raw.endsWith("/")) continue
      if (!target || !rootAbs) continue
      // Follow this link for the write path itself (not every path below an ancestor target): a link to .cleo
      // writing goals stays a live-store write, while a write that lands in goals-archive is an archive write.
      const suffix = abs === link ? "" : abs.slice(link.length)
      const resolved = canonicalAbs(join(target, suffix))
      for (const dir of archives) {
        const archiveAbs = canonicalAbs(join(rootAbs, dir))
        if (resolved === archiveAbs || resolved === "/" || resolved.startsWith(`${archiveAbs}/`) || archiveAbs.startsWith(`${resolved}/`)) return true
      }
    }
    return false
  }
  // Unresolved parameter expansions outside command substitutions are unbounded when they lead the path or sit in a directory component.
  const unprotectedParamExpansion = (word: string): boolean => {
    let outside = ""
    for (let i = 0; i < word.length; ) {
      if (word[i] === "\\") { outside += word.slice(i, i + 2); i += 2; continue }
      if (word[i] === "$" && word[i + 1] === "(") { const r = readCommandSub(word, i + 1); i = r.end + 1; continue }
      if (word[i] === "`") { const r = readBacktick(word, i); i = r.end + 1; continue }
      outside += word[i++]
    }
    // ANSI-C ($'...\x2e') tokens arrive as `$\...` after shellWords; escapes are unresolvable.
    if (/\$(?:\\|')/.test(outside)) return true
    // Indirect expansion left unresolved and positional $@/$* lists fail closed.
    if (/\$\{!/.test(outside)) return true
    if (/\$(?:[@*]|\{[@*]\})/.test(outside)) return true
    const re = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*|[0-9]+)[^}]*\}|([A-Za-z_][A-Za-z0-9_]*|[0-9]+))/g
    let m: RegExpExecArray | null
    while ((m = re.exec(outside))) {
      const name = m[1] ?? m[2]!
      const token = m[0]
      const simpleNamed = /^\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)$/.test(token)
      // Exact $PWD/$HOME/$OLDPWD are resolved by substituteKnown when possible; modified ${PWD:-x} is not simple and stays unbounded.
      if (simpleNamed && (name === "PWD" || name === "OLDPWD" || name === "HOME")) continue
      const v = vars.get(name)
      let unresolved = !v
      if (v && v.value === undefined) {
        if (!v.raw) unresolved = true
        else if (/[$`]/.test(v.raw)) {
          const subs = substitutionContentsOfWord(v.raw)
          unresolved = !(subs.length > 0 && subs.every((s) => !substitutionContentCouldNameStore(s)))
        } else unresolved = false
      }
      if (unresolved) return true
    }
    return false
  }
  // Substitute only variables whose values are already known, leaving unresolved expansions as written. This lets a target
  // with a known safe absolute prefix outside the project stay bounded even when a suffix is unresolved (e.g. $SP/smoke-$sha.log).
  const resolveKnownVars = (word: string): string => {
    let pre = substituteKnown(word)
    for (let pass = 0; pass < 4; pass++) {
      const next = pre.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*|[0-9]+)\}|\$([A-Za-z_][A-Za-z0-9_]*|[0-9]+)/g, (m, a, b) => {
        const v = vars.get(a ?? b)
        if (!v) return m
        if (v.value !== undefined) return v.value
        return v.raw && v.raw !== m ? v.raw : m
      })
      if (next === pre) break
      pre = next
    }
    return pre
  }
  // A mutating find whose filter or -exec word holds an unresolved expansion selects unseen paths (fail closed).
  const findExprUnresolved = (expr: readonly string[]): boolean =>
    expr.some((a) => unprotectedParamExpansion(a) || (/\$\(|`/.test(a) && substitutionContentsOfWord(a).some(substitutionContentCouldNameStore)))
  const write = (word: string, reach: 0 | 1 | 2 = 0, baseDir: Dir = here, skipArchives = false, ancestorRemoval = false, linkSelfSafe = false) => {
    if (!word || word === "-" || /^&?[0-9]+$/.test(word) || /^\/dev\//.test(word)) return
    // T388 round 8: an unresolved ~- (OLDPWD unknown) can be anywhere, the project included; judge it fail-closed.
    if (/^~-(?:\/|$)/.test(word) && !previous.base?.startsWith("/")) { refuse(word); return }
    // Unknown cwd (conditional/bare cd, CDPATH, env -C) makes any write reach a live store; a symlink created earlier in this
    // command makes a write through its link name unbounded.
    if (cwdUnknown) {
      // A known absolute target (or a dynamic target under a literal absolute prefix outside the project) does not
      // depend on the unknown cwd; only relative/unresolved targets are unbounded.
      const ex = expand(word)
      const absoluteKnown = ex.value !== undefined && ex.value.startsWith("/")
      const dynamicOutside = /[$`*?[{\x01\x02\x05\x06]/.test(word) && !/(?:^|[^\w.-])\.(?:opencode|cleo)(?:\/|$)/.test(word) &&
        (wordOutsideProject(word, baseDir) || wordOutsideProject(resolveKnownVars(word), baseDir))
      // Inside a conditional branch that explicitly cd'd to a known directory outside the project, a static relative
      // path without `..` stays outside the project as well.
      const hereBase = baseDir.base && baseDir.base.startsWith("/") ? canonicalAbs(baseDir.base) : undefined
      const hereOutsideSafe = Boolean(hereBase && rootAbs && hereBase !== rootAbs && !hereBase.startsWith(`${rootAbs}/`) && !rootAbs.startsWith(`${hereBase}/`) &&
        !(ex.value !== undefined && ex.value.startsWith("/")) && !/(?:^|\/)\.\.(?:\/|$)/.test(word) && !/[$`*?[{\x01\x02\x05\x06]/.test(word))
      if (!absoluteKnown && !dynamicOutside && !hereOutsideSafe) {
        for (const dir of liveGoalDirs()) found.add(dir)
        return
      }
    }
    if (wordWalksCreatedLink(word, baseDir, linkSelfSafe)) {
      for (const dir of liveGoalDirs()) found.add(dir)
      if (wordWalksCreatedArchive(word, baseDir, linkSelfSafe)) for (const dir of archives) found.add(dir)
      return
    }
    if (temporary(word)) return
    // Outside-project targets are safe, but keep literal store-named paths (.opencode/.cleo) fail-closed rather than letting an outside cwd hide a store-looking write.
    if (/[$`*?[{\x01\x02\x05\x06]/.test(word) && !/(?:^|[^\w.-])\.(?:opencode|cleo)(?:\/|$)/.test(word) &&
      (wordOutsideProject(word, baseDir) || wordOutsideProject(resolveKnownVars(word), baseDir))) return
    // L1: any mutating write whose target word holds an unresolved expansion is unbounded at any depth (unless the spelling itself names a store, handled below).
    if (unprotectedParamExpansion(word)) {
      // T388 round 9: a store spelling hidden behind an unresolved escape prefix ($'\c.cleo') still names the store.
      const hiddenStores = goalsRel.filter((d) => word.includes(d))
      if (hiddenStores.length) { for (const d of hiddenStores) found.add(d); return }
      if (!/(?:^|[^\w.-])\.(?:opencode|cleo)(?:\/|$)/.test(word)) { addLiveFailClosed(); return }
    }
    // T388 re-review (b): an argument list produced by an unbounded command substitution/backtick feeding a write is unseen.
    if (/\$\(|`/.test(word)) {
      const subs = substitutionContentsOfWord(word)
      if (subs.some(substitutionContentCouldNameStore)) { addLiveFailClosed(); return }
    }
    const braces = braceExpand(word)
    if (braces.length > 1) { for (const alt of braces) write(alt, reach, baseDir, skipArchives, ancestorRemoval); return }
    // T360: a whole operand that is a variable this command never set may name anything below the cwd, the cwd itself included.
    // T363: $PWD is the cwd itself, so a removal of it at the project root reaches the live stores too; a copy INTO the root
    // (reach 0: cp file "$PWD/") only writes the directory, not the store.
    // T375: $HOME resolves like ~ through substituteKnown below, not as an unset whole variable.
    const whole = /^\$\{?([A-Za-z_][A-Za-z0-9_]*|[0-9]+)\}?$/.exec(word)
    if (whole && vars.get(whole[1]!)?.unknown) {
      for (const dir of existingLiveStores()) found.add(dir)
      return
    }
    const knownHome = whole?.[1] === "HOME" && !vars.has("HOME") && Boolean(getHomeAbs())
    if (whole && !knownHome && vars.get(whole[1]!)?.value === undefined) {
      if (baseDir.base === undefined) { if (!baseDir.outside) refuse(baseDir.spell); return }
      const mapped = mapTarget(baseDir.base, { base: "", spell: "" })
      if (mapped.ancestor) {
        if (whole[1] === "PWD" && reach > 0) for (const dir of existingLiveStores()) found.add(dir)
        return
      }
      // mapTarget treats a relative base as relative input; re-read it directly for a relative model.
      const relBase = baseDir.base.startsWith("/") ? mapped.path : tidy(baseDir.base === "" ? "." : baseDir.base)
      if (relBase === undefined) return
      for (const dir of goalsRel) {
        if (archives.includes(dir)) continue
        const at = relation(relBase, dir)
        if (at === "in") found.add(relBase === "." ? dir : relBase)
        else if (at === "above" && whole[1] === "PWD" && reach > 0) found.add(dir)
      }
      return
    }
    const { value, raw } = expand(word)
    if (value === undefined || (baseDir.base === undefined && !value.startsWith("/"))) {
      const unknownVar = [...word.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*|[0-9]+)/g)].some((m) => vars.get(m[1]!)?.unknown) ||
        [...word.matchAll(/\$\{!([A-Za-z_][A-Za-z0-9_]*)\}/g)].some((m) => {
          const ref = vars.get(m[1]!)
          if (ref?.unknown) return true
          return Boolean(ref?.value && vars.get(ref.value)?.unknown)
        })
      // T388 review: a write target built from an unseen read/set/readarray/array value (even with a suffix like $a[0] or $D/x) fails closed.
      if (value === undefined && unknownVar) {
        if (!wordInNonStoreSubdir(word, baseDir)) addLiveFailClosed()
        return
      }
      const spelling = value ?? raw
      const led = /^[$`/~]/.test(spelling)
      if (!led && baseDir.base === undefined && baseDir.outside) return
      if (!led && baseDir.base !== undefined) {
        const mapped = mapTarget(spelling, baseDir)
        if (mapped.ancestor) {
          if (reach === 2 || ancestorRemoval) for (const dir of existingLiveStores()) found.add(dir)
          return
        }
        if (mapped.outside || mapped.path === undefined) return
        refuse(mapped.path)
      } else {
        const judge = led ? spelling : baseDir.base !== undefined ? join(baseDir.base, spelling) : `${baseDir.spell}/${spelling}`
        refuse(judge)
      }
      return
    }
    // T363 round 4: a shell glob remover target matched against the root, its ancestors and the stores.
    const zshExcludeGlob = dotGlob && value!.startsWith("^")
    if (reach > 0 && (/[*?[]/.test(value!) || zshExcludeGlob)) {
      const patternAbs = value!.startsWith("/")
        ? canonicalAbs(value!)
        : baseDir.base?.startsWith("/")
          ? canonicalAbs(join(baseDir.base === "" ? "." : baseDir.base, value!))
          : undefined
      if (zshExcludeGlob || (patternAbs && shellGlobHitsProject(patternAbs, dotGlob))) {
        for (const dir of existingLiveStores()) found.add(dir)
      }
    }
    const mapped = mapTarget(value!, baseDir)
    if (mapped.ancestor) {
      if (reach === 2 || ancestorRemoval) for (const dir of existingLiveStores()) found.add(dir)
      return
    }
    if (mapped.outside || mapped.path === undefined) return
    const p = mapped.path
    for (let i = 0; i < goalsRel.length; i++) {
      const dir = goalsRel[i]!
      if (skipArchives && archives.includes(dir)) continue
      const d = storeRel[i]!
      const at = relation(p, dir)
      if (at === "in") found.add(p === d || p.startsWith(`${d}/`) ? p : dir)
      else if (at === "above" && reach && !archives.includes(dir) && (reach === 2 || p !== "." || ancestorRemoval)) found.add(dir)
    }
  }
  // A cd (or git -C) from `from`: an absolute or relative directory, following the same variables and substitutions.
  const enterFrom = (from: Dir, dir: string | undefined): Dir => {
    if (dir === undefined) return { base: undefined, spell: "~" }
    if (temporary(dir) || /\$\(\s*mktemp\b|`\s*mktemp\b/.test(dir)) return { base: undefined, spell: dir, outside: true }
    const { value, raw } = expand(dir)
    const text = value ?? raw
    if (value?.startsWith("/")) return { base: canonicalAbs(value), spell: value }
    if (value === undefined || value.startsWith("~") || from.base === undefined) {
      if (/^[$`/~]/.test(text)) return { base: undefined, spell: text }
      if (from.outside) return { base: undefined, spell: text, outside: true }
      return { base: undefined, spell: from.base !== undefined ? join(from.base, text) : `${from.spell}/${text}` }
    }
    const joined = tidy(join(from.base === "" ? "." : from.base, value))
    return { base: joined, spell: joined }
  }
  const enter = (dir: string | undefined): Dir => enterFrom(here, dir)
  // The paths the last command of a pipe works on, fed to an xargs after it.
  let piped: string[] = []
  let pipedNarrowed = false
  const findStarts = (args: string[]) => { const starts: string[] = []; for (const a of args) { if (/^[-(!\x01]/.test(a)) break; starts.push(a) } return starts.length ? starts : ["."] }
  // T388 lead ruling: an xargs stdin source counts only when its text says the store, or it is find/ls over . or a store parent,
  // or git ls-files without a pathspec outside the store, or an unseen direct stdin file. A pipeline of plain text filters does not.
  const hasUnresolvedParamRef = (raw: string): boolean => {
    if (/\$(?:\\|')/.test(raw)) return true
    const re = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*|[0-9]+)[^}]*\}|([A-Za-z_][A-Za-z0-9_]*|[0-9]+))/g
    let m: RegExpExecArray | null
    while ((m = re.exec(raw))) {
      const v = vars.get(m[1] ?? m[2]!)
      if (!v || v.value === undefined) return true
    }
    return false
  }
  const pathIsUnbounded = (raw: string): boolean => {
    const ex = expand(raw)
    const v = (ex.value ?? raw).replace(/^\.\//, "")
    // Any parameter expansion we could not resolve is unbounded (it can name the project root or a parent).
    if (hasUnresolvedParamRef(raw)) return true
    if (wordWalksCreatedLink(raw, here)) return true
    if (v.startsWith("/") || v === "~+" || v === "~-" || v.startsWith("~+/") || v.startsWith("~-/") || v.split("/").includes("..")) return true
    if (v && v !== "." && here.base?.startsWith("/") && rootAbs) {
      const abs = canonicalAbs(join(here.base, v))
      if (abs === rootAbs || rootAbs.startsWith(`${abs}/`)) return true
    }
    return false
  }
  const pathCanNameStore = (raw: string): boolean => {
    const ex = expand(raw)
    const v = (ex.value ?? raw).replace(/^\.\//, "")
    if (hasUnresolvedParamRef(raw)) return true
    if (wordWalksCreatedLink(raw, here)) return true
    // Absolute producers and any .. path can print paths outside a scoped subtree (including the store root); treat as unbounded.
    if (v.startsWith("/") || v === "~+" || v === "~-" || v.startsWith("~+/") || v.startsWith("~-/") || v.split("/").includes("..")) return true
    if (!v || v === "." || v === ".." || v.startsWith("../") || v === "/") return true
    if (v === ".opencode" || v === ".cleo" || v.startsWith(".opencode/") || v.startsWith(".cleo/")) return true
    if (rootAbs && /[*?[]/.test(v)) {
      const patAbs = v.startsWith("/") ? canonicalAbs(v) : here.base?.startsWith("/") ? canonicalAbs(join(here.base, v)) : canonicalAbs(join(rootAbs, v))
      if (shellGlobHitsProject(patAbs, dotGlob)) return true
    }
    if (rootAbs && here.base?.startsWith("/") && !v.startsWith("/")) {
      const abs = canonicalAbs(join(here.base, v))
      if (abs === rootAbs) return true
      if (abs.startsWith(`${rootAbs}/`)) {
        const rel = abs.slice(rootAbs.length + 1)
        return rel === ".opencode" || rel === ".cleo" || rel.startsWith(".opencode/") || rel.startsWith(".cleo/")
      }
      if (rootAbs.startsWith(`${abs}/`)) return true
      return false
    }
    if (rootAbs && (v === rootAbs || v.startsWith(`${rootAbs}/`))) {
      const rel = v === rootAbs ? "." : v.slice(rootAbs.length + 1)
      return rel === "." || rel === ".opencode" || rel === ".cleo" || rel.startsWith(".opencode/") || rel.startsWith(".cleo/")
    }
    return false
  }
  const gitPathspecWildRegex = (pattern: string): RegExp | undefined => {
    let re = "^"
    for (let i = 0; i < pattern.length; i++) {
      const ch = pattern[i]!
      if (ch === "*") {
        while (pattern[i + 1] === "*") i++
        re += ".*"
      } else if (ch === "?") re += "."
      else if (ch === "[") {
        const end = pattern.indexOf("]", i + 1)
        if (end > i) {
          re += `[${pattern.slice(i + 1, end).replace(/^!/, "^")}]`
          i = end
        } else re += "\\["
      } else re += ch.replace(/[.+^${}()|\\]/g, "\\$&")
    }
    try { return new RegExp(`${re}$`) } catch { return undefined }
  }
  // A git pathspec is outside the stores only when plain path components start outside them, or a wildcard pattern
  // cannot match any known store path/file shape (e.g. `*.tmp`; `*` and `*.json` still reach the store).
  const gitPathspecOutsideStore = (ps: string): boolean => {
    const p = ps.replace(/^\.\//, "")
    if (!p || p === "." || p === ".." || p.startsWith("../") || p.split("/").includes("..") || p.startsWith("/") || p.startsWith("~") || p.startsWith(":") || p.startsWith("^") || p.startsWith("!")) return false
    const first = p.split("/")[0]!
    if (first === ".opencode" || first === ".cleo") return false
    if (/[*?\[]/.test(p)) {
      const re = gitPathspecWildRegex(p)
      if (!re) return false
      const dirs = [...new Set(goalsRel.map((d) => tidy(d)))]
      if (!dirs.length) return false
      for (const dir of dirs) {
        const candidates = [dir, `${dir}/x`, ...findStoreFiles.map((f) => `${dir}/${f}`), `./${dir}`, `./${dir}/x`]
        if (candidates.some((cand) => re.test(cand))) return false
      }
      return true
    }
    return true
  }
  const gitLsFilesCouldNameStore = (args: string[]): boolean => {
    const at = args.indexOf("ls-files")
    if (at < 0) return false
    const rest = args.slice(at + 1)
    const pathspecs: string[] = []
    let afterDash = false
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!
      if (!afterDash && a === "--") { afterDash = true; continue }
      if (!afterDash && a.startsWith("-")) {
        if (["-x", "-X", "--exclude", "--exclude-from", "--format", "--abbrev"].includes(a)) i++
        continue
      }
      pathspecs.push(a)
    }
    if (!pathspecs.length) return true
    return !pathspecs.every(gitPathspecOutsideStore)
  }
  const outsideStorePath = (ps: string): boolean => gitPathspecOutsideStore(ps)
  const grepBRE = (p: string): string => p.replace(/\\([()|+?])/g, "$1")
  const grepAnchoredNonStore = (p: string): boolean => {
    if (!p.startsWith("^")) return false
    let re: RegExp
    try { re = new RegExp(grepBRE(p)) } catch { return false }
    // An anchored pattern that matches no spelling of a store path (relative or absolute) can only emit non-store paths.
    const dirs = [...new Set(goalsRel.map((d) => tidy(d)))]
    if (!dirs.length) return false
    for (const dir of dirs) {
      const candidates = [dir, `${dir}/x`, `${dir}/demo/run.json`, `./${dir}`, `./${dir}/x`]
      if (rootAbs) candidates.push(`${rootAbs}/${dir}`, `${rootAbs}/${dir}/demo/run.json`)
      for (const cand of candidates) if (re.test(cand)) return false
    }
    return true
  }
  const storeGrepCandidates = (): string[] => {
    const dirs = [...new Set(goalsRel.map((d) => tidy(d)))]
    const roots = [...new Set(dirs.flatMap((d) => d.split("/").slice(0, -1)))].filter(Boolean)
    return [
      ...dirs.flatMap((dir) => [dir, `${dir}/x`, `${dir}/demo/run.json`, `./${dir}`, `./${dir}/x`, `./${dir}/demo/run.json`, `${dir}/demo/goal.yaml`, `${dir}/goal.yaml`, `${dir}/ledger.jsonl`]),
      ...roots.flatMap((r) => [r, `${r}/`, `./${r}`, `./${r}/`]),
      ...findStoreFiles.flatMap((f) => [f, `./${f}`]),
    ]
  }
  // A non-inverted grep pattern safe for filtering when it can match no store path spelling (e.g. \.ts$).
  const grepPatternExcludesStores = (p: string, icase: boolean, extended: boolean, fixed: boolean): boolean => {
    let src: string
    if (fixed) src = p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    else src = extended ? p : grepBRE(p)
    let re: RegExp
    try { re = new RegExp(src, icase ? "i" : "") } catch { return false }
    return storeGrepCandidates().every((cand) => !re.test(cand))
  }
  const grepExcludesStores = (patterns: readonly string[], icase: boolean, extended: boolean, fixed = false): boolean => {
    if (!patterns.length || !extended || fixed) return false
    let res: RegExp[]
    try { res = patterns.map((p) => new RegExp(p, icase ? "i" : "")) } catch { return false }
    const dirs = [...new Set(goalsRel.map((d) => tidy(d)))]
    if (!dirs.length) return false
    const roots = [...new Set(dirs.flatMap((d) => d.split("/").slice(0, -1)))].filter(Boolean)
    for (const dir of dirs) {
      // Both plain and ./-prefixed spellings must be excluded, including the bare store root (.opencode/.cleo) that
      // find . -maxdepth 1 / ls -A can emit: grep -r . emits ./.opencode/..., git status does not.
      const candidates = [
        dir, `${dir}/x`, `${dir}/demo/run.json`, `./${dir}`, `./${dir}/x`, `./${dir}/demo/run.json`,
        ...roots.flatMap((r) => [r, `./${r}`]),
      ]
      if (!candidates.every((cand) => res.some((re) => re.test(cand)))) return false
    }
    return true
  }
  const grepStageInfo = (args: string[], impliedExtended = false, impliedFixed = false): { patterns: string[]; patternUnknown: boolean; invert: boolean; listOnly: boolean; files: string[]; recursiveNoPaths: boolean; extended: boolean; fixed: boolean; nonFilter: boolean } => {
    const patterns: string[] = []
    let patternUnknown = false
    let patternSpecified = false
    let invert = false
    let listOnly = false
    let extended = impliedExtended
    let fixed = impliedFixed
    let nonFilter = false
    const files: string[] = []
    let afterDash = false
    let i = 0
    const takeValueOpts = new Set(["-A", "-B", "-C", "-m", "-d", "-D", "-f", "--file", "--regexp", "-e", "--include", "--exclude", "--exclude-dir", "--color", "--colour"])
    while (i < args.length) {
      const a = args[i]!
      if (!afterDash && a === "--") { afterDash = true; i++; continue }
      if (!afterDash && a.startsWith("-") && a !== "-") {
        if (a === "-e" || a === "--regexp") { patterns.push(args[i + 1] ?? ""); patternSpecified = true; i += 2; continue }
        if (a.startsWith("--regexp=")) { patterns.push(a.slice("--regexp=".length)); patternSpecified = true; i++; continue }
        if (a === "-f" || a === "--file" || a.startsWith("--file=")) { patternUnknown = true; patternSpecified = true; i += a === "-f" || a === "--file" ? 2 : 1; continue }
        if (a.startsWith("-") && !a.startsWith("--") && a.length > 2 && /e/.test(a.slice(1))) {
          const at = a.indexOf("e")
          if (at > 1) {
            const attached = a.slice(at + 1)
            if (attached) { patterns.push(attached); patternSpecified = true; i++; continue }
            patterns.push(args[i + 1] ?? ""); patternSpecified = true; i += 2; continue
          }
        }
        if (a.startsWith("--") && a.includes("=")) { i++; continue }
        if (takeValueOpts.has(a)) { i += 2; continue }
        if (!a.startsWith("--") && a.length > 1) {
          const flags = a.slice(1)
          if (/v/.test(flags)) invert = true
          if (/[lL]/.test(flags)) listOnly = true
          if (/[EP]/.test(flags)) extended = true
          if (/F/.test(flags)) fixed = true
          if (/[xwG]/.test(flags)) nonFilter = true
        }
        if (a === "--invert-match") invert = true
        if (a === "--files-with-matches" || a === "--files-without-match") listOnly = true
        if (a === "--extended-regexp" || a === "--perl-regexp") extended = true
        if (a === "--fixed-strings") fixed = true
        if (a === "--line-regexp" || a === "--word-regexp" || a === "--basic-regexp") nonFilter = true
        i++
        continue
      }
      if (!patternSpecified && !patternUnknown && patterns.length === 0) { patterns.push(a); patternSpecified = true; i++; continue }
      files.push(a)
      i++
    }
    return { patterns, patternUnknown, invert, listOnly, files, recursiveNoPaths: files.length === 0, extended, fixed, nonFilter }
  }
  const rgStageInfo = (args: string[]): { patterns: string[]; patternUnknown: boolean; invert: boolean; listOnly: boolean; files: string[]; filesOnly: boolean; fixed: boolean; nonFilter: boolean } => {
    const patterns: string[] = []
    let patternUnknown = false
    let patternSpecified = false
    let invert = false
    let listOnly = false
    let filesOnly = false
    let fixed = false
    let nonFilter = false
    const files: string[] = []
    const valueOpts = new Set(["-e", "-f", "-g", "-t", "-T", "-m", "-A", "-B", "-C", "-M", "-d", "-D", "-E", "-j", "--regexp", "--file", "--glob", "--iglob", "--type", "--type-not", "--max-count", "--context", "--max-columns", "--max-depth", "--threads", "--encoding"])
    let i = 0
    let afterDash = false
    while (i < args.length) {
      const a = args[i]!
      if (!afterDash && a === "--") { afterDash = true; i++; continue }
      if (!afterDash && a.startsWith("-") && a !== "-") {
        if (a === "--files") { filesOnly = true; i++; continue }
        if (a === "-e" || a === "--regexp") { patterns.push(args[i + 1] ?? ""); patternSpecified = true; i += 2; continue }
        if (a.startsWith("--regexp=")) { patterns.push(a.slice("--regexp=".length)); patternSpecified = true; i++; continue }
        if (a === "-f" || a === "--file" || a.startsWith("--file=")) { patternUnknown = true; patternSpecified = true; i += a === "-f" || a === "--file" ? 2 : 1; continue }
        if (a === "-e" && i + 1 < args.length) { patterns.push(args[i + 1]!); patternSpecified = true; i += 2; continue }
        if (valueOpts.has(a)) { if (a === "-f") patternUnknown = true; i += 2; continue }
        if (a.startsWith("--") && a.includes("=")) { i++; continue }
        if (!a.startsWith("--") && /[lL]/.test(a.slice(1))) listOnly = true
        if (!a.startsWith("--") && /v/.test(a.slice(1))) invert = true
        if (!a.startsWith("--") && /F/.test(a.slice(1))) fixed = true
        if (!a.startsWith("--") && /[wx]/.test(a.slice(1))) nonFilter = true
        if (a === "--files-with-matches" || a === "--files-without-match") listOnly = true
        if (a === "--invert-match") invert = true
        if (a === "--fixed-strings") fixed = true
        if (a === "--word-regexp" || a === "--line-regexp") nonFilter = true
        i++
        continue
      }
      if (!filesOnly && !patternSpecified && !patternUnknown && patterns.length === 0) { patterns.push(a); patternSpecified = true; i++; continue }
      files.push(a)
      i++
    }
    return { patterns, patternUnknown, invert, listOnly: listOnly || filesOnly, files, filesOnly, fixed, nonFilter }
  }
  const gitStageCouldNameStore = (args: string[]): boolean => {
    if (gitLsFilesCouldNameStore(args)) return true
    let i = 0
    while (i < args.length) {
      const a = args[i]!
      if (a === "--") { i++; break }
      if (["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(a)) { i += 2; continue }
      if (a.startsWith("-")) { i++; continue }
      break
    }
    const sub = args[i]
    if (!sub) return false
    // merge-base prints only commit object names, never file paths.
    if (sub === "merge-base") return false
    const rest = args.slice(i + 1)
    // Unscoped git grep lists tracked files like git ls-files (goal folders can be tracked); only explicit non-store pathspecs bound it.
    if (sub === "grep") {
      const pathArgs: string[] = []
      let afterDash = false
      let patternSeen = false
      let patternSpecified = false
      for (let k = 0; k < rest.length; k++) {
        const a = rest[k]!
        if (!afterDash && a === "--") { afterDash = true; continue }
        if (!afterDash && a.startsWith("-") && a !== "-") {
          if (a === "-e" || a === "--regexp" || a === "-f" || a === "--file") {
            patternSpecified = true
            k++
            continue
          }
          if (a === "-m" || a === "--max-count") { k++; continue }
          if (a.startsWith("--max-count=")) continue
          if (!a.startsWith("--") && a.length > 1) {
            const flags = a.slice(1)
            const mi = flags.indexOf("m")
            if (mi >= 0) {
              // -m / -lm take the next arg as the count; -m1 / -lm1 carry it attached.
              if (mi === flags.length - 1) k++
              continue
            }
            if (/[ef]/.test(flags)) {
              patternSpecified = true
              const ei = flags.search(/[ef]/)
              if (!flags.slice(ei + 1)) k++
              continue
            }
          }
          if (["-A", "-B", "-C", "--max-depth", "--threads", "-O", "--open-files-in-pager", "--color"].includes(a)) { k++; continue }
          continue
        }
        if (!afterDash && !patternSeen && !patternSpecified) { patternSeen = true; continue }
        pathArgs.push(a)
      }
      const paths = pathArgs.filter((a) => !/^(?:HEAD|@|[0-9a-f]{7,40}|refs\/.*|origin\/.*)$/.test(a))
      if (!paths.length) return true
      return !paths.every(outsideStorePath)
    }
    const dash = rest.indexOf("--")
    const after = dash >= 0 ? rest.slice(dash + 1) : []
    const pathProducers = new Set(["ls-files", "status", "diff", "show", "log", "diff-tree", "whatchanged", "stash", "grep", "ls-tree"])
    if (pathProducers.has(sub)) {
      if (dash >= 0) {
        if (!after.length) return true
        return !after.every(outsideStorePath)
      }
      // `git ls-files src` / `git grep x src` without --: treat a trailing non-option path conservatively unless sub is ls-files.
      if (sub === "ls-files") return gitLsFilesCouldNameStore(args)
      // `git status --short dist`: git status's only positional arguments are pathspecs; a non-store pathspec cannot emit store paths.
      if (sub === "status") {
        const positionals: string[] = []
        for (let k = 0; k < rest.length; k++) {
          const a = rest[k]!
          if (a === "--") break
          if (a.startsWith("-")) {
            if (["-u", "--untracked-files", "--ignored", "--column"].includes(a)) {
              const next = rest[k + 1]
              if (next !== undefined && /^(?:no|normal|all|traditional|dirty|untracked|matching|always|never|auto)$/.test(next)) k++
            }
            continue
          }
          positionals.push(a)
        }
        if (positionals.length && positionals.every(outsideStorePath)) return false
      }
      return true
    }
    // Other git commands may print a path (rev-parse --show-toplevel, diff --no-index, etc.).
    return true
  }
  const filterStage = (name: string): boolean => /^(?:tr|cut|sort|uniq|head|tail|nl|rev|fold|column|tac|base64|xxd|od|strings|awk|gawk|sed|perl|jq|paste|comm|join|wc|cat)$/.test(name)
  // Transforms can turn even bounded text into arbitrary paths; any transform upstream of xargs is untrusted (review).
  const transformStage = (name: string): boolean => /^(?:tr|base64|rev|printf)$/.test(name)
  const stageCouldNameStore = (stages: readonly PipeStage[], directStdin?: string): boolean => {
    if (directStdin !== undefined) {
      if (directStdin === "/dev/null") return false
      if (safeProducedFiles.has(directStdin)) return false
      // An unknown file fed straight to xargs is unseen; only a safely produced list is allowed here.
      return true
    }
    if (!stages.length) return true
    let possible = false
    let started = false
    let unboundedProducer = false
    for (const s of stages) {
      if (s.stdin !== undefined) {
        // Only /dev/null and a safely produced list are proven inputs; any other redirect/file can contain arbitrary paths.
        if (s.stdin === "/dev/null" || safeProducedFiles.has(s.stdin)) possible = false
        else possible = true
        started = true
      }
      const n = s.name
      const args = s.args
      if (n === "echo" || n === "printf") {
        const vals = args.filter((a) => !a.startsWith("-"))
        if (n === "printf") {
          // Render the static format/operands to catch store names split across them. Escapes, %b, other conversions,
          // dynamic operands or unbounded operand paths fail closed; static non-store output (e.g. src/a.ts) stays bounded.
          const fmt = vals[0] ?? ""
          const operands = vals.slice(1)
          let possiblePrintf = args.some((a) => a === "-v" || (a.startsWith("-v") && a.length > 2 && /^-[A-Za-z]*v/.test(a)))
          if (possiblePrintf) { /* printf -v is unresolvable */ }
          else if (/\\(?:x|u|U|0?[0-7]{2,3}|c)/.test(fmt) || /%b/.test(fmt) || /[$`]/.test(fmt)) possiblePrintf = true
          else {
            const specs = fmt.match(/%./g) ?? []
            const boundedVar = (a: string): boolean => {
              const m = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(a)
              if (!m) return false
              const v = vars.get(m[1]!)
              if (!v || v.value !== undefined) return false
              const subs = substitutionContentsOfWord(v.raw)
              if (!subs.length) return false
              return subs.every((sub) => {
                const st = stagesOfSubstitution(sub)
                if (!st || !st.length) return !substitutionContentCouldNameStore(sub)
                // Inside the project, a bounded-outside producer cannot name the store whatever stageCouldNameStore's
                // absolute-producer conservatism says; everything else still uses the normal check.
                if (feedBoundedOutsideStore(st)) return true
                return (substitutionOutputNoSlash(st) || substitutionOutputSafePath(st)) && !stageCouldNameStore(st)
              })
            }
            if (specs.some((sp) => sp !== "%s" && sp !== "%%")) possiblePrintf = true
            else if (operands.some((a) => !boundedVar(a) && (/[$`]/.test(a) || pathIsUnbounded(a) || pathCanNameStore(a)))) possiblePrintf = true
            else {
              let out = ""
              let argi = 0
              for (let pass = 0; pass < Math.max(1, operands.length); pass++) {
                let used = false
                let piece = ""
                for (let i = 0; i < fmt.length; i++) {
                  const c = fmt[i]!
                  if (c === "%" && fmt[i + 1] === "%") { piece += "%"; i++; continue }
                  if (c === "%" && fmt[i + 1] === "s") {
                    const operand = operands[argi] ?? ""
                    piece += boundedVar(operand) ? "src/bounded-outside-placeholder" : operand
                    if (argi < operands.length) { argi++; used = true }
                    i++
                    continue
                  }
                  if (c === "\\") {
                    const nxt = fmt[i + 1]
                    if (nxt === "n") piece += "\n"
                    else if (nxt === "t") piece += "\t"
                    else if (nxt === "\\") piece += "\\"
                    else piece += fmt.slice(i, i + 2)
                    i++
                    continue
                  }
                  piece += c
                }
                out += piece
                if (!used || argi >= operands.length) break
              }
              possiblePrintf = out.split(/\s+/).filter(Boolean).some((t) => pathCanNameStore(t) || pathIsUnbounded(t))
            }
          }
          possible = possiblePrintf
        } else {
          const flags = args.filter((a) => /^-[A-Za-z]+$/.test(a))
          const hasLowerE = flags.some((f) => f.slice(1).includes("e"))
          const hasUpperE = flags.some((f) => f.slice(1).includes("E"))
          const esc = vals.some((a) => /\\(?:x|u|U|0?[0-7]{2,3}|c|[abfnrtv\\])/.test(a) || /\$(?:\\|')/.test(a))
          const envEcho = args.some((a) => /^-[A-Za-z]*e[A-Za-z]*$/.test(a))
          possible = hasLowerE || envEcho || (esc && !hasUpperE) || vals.some((a) => pathCanNameStore(a) || /[$`]/.test(a))
        }
        if (vals.some(pathIsUnbounded)) unboundedProducer = true
        started = true
        continue
      }
      if (n === "find") {
        const starts = findStarts(args)
        if (starts.some(pathIsUnbounded)) unboundedProducer = true
        const firstPred = args.findIndex((a) => /^[-(!\x01]/.test(a))
        const expr = firstPred < 0 ? [] : args.slice(firstPred)
        let filterSafe = false
        try {
          const m = findMatchersFor()
          filterSafe = findFilterExcludesStore(expr, m.nameHitsStore, m.pathHitsStore, m.regexHitsStore)
        } catch {}
        possible = starts.some(pathCanNameStore) && !filterSafe
        started = true
        continue
      }
      if (n === "ls") {
        const operands = args.filter((a) => !a.startsWith("-"))
        if (operands.some(pathIsUnbounded)) unboundedProducer = true
        possible = (operands.length ? operands : ["."]).some(pathCanNameStore)
        started = true
        continue
      }
      if (n === "git") {
        possible = gitStageCouldNameStore(args)
        if (args.some(pathIsUnbounded)) unboundedProducer = true
        started = true
        continue
      }
      if (n === "grep" || n === "egrep" || n === "fgrep") {
        const info = grepStageInfo(args, n === "egrep", n === "fgrep")
        if (info.files.some(pathIsUnbounded)) unboundedProducer = true
        const recursiveGrep = args.some((a) => a === "--recursive" || a === "--dereference-recursive" || (!a.startsWith("--") && a.startsWith("-") && /[rR]/.test(a.slice(1))))
        const patternsSafe = !info.nonFilter && !info.invert && info.patterns.length > 0 && !info.patternUnknown && info.patterns.every((p) => grepPatternExcludesStores(p, false, info.extended, info.fixed))
        if (recursiveGrep) {
          // Recursive grep matches file CONTENTS and prints paths under its search roots; the pattern does not filter paths.
          possible = (info.files.length ? info.files : ["."]).some(pathCanNameStore)
        } else if (info.listOnly) {
          if (!unboundedProducer) possible = info.files.length > 0 ? info.files.some(pathCanNameStore) : !started
        } else if (!unboundedProducer && patternsSafe) possible = false
        else if (!unboundedProducer && info.invert && !info.nonFilter && !info.patternUnknown && grepExcludesStores(info.patterns, false, info.extended, info.fixed)) possible = false
        else if (info.files.length > 0) possible = true
        else if (!started) possible = true
        // A producer that can emit absolute or ../ paths stays unbounded whatever filter follows it.
        if (unboundedProducer) possible = true
      } else if (n === "rg") {
        const info = rgStageInfo(args)
        // ripgrep matches file CONTENTS; its pattern does not filter the paths it prints. Only the search roots bound them.
        const paths = info.files.length ? info.files : ["."]
        if (paths.some(pathIsUnbounded)) unboundedProducer = true
        if (info.files.length > 0) possible = paths.some(pathCanNameStore)
        else if (!started || paths.some(pathCanNameStore)) possible = true
        if (unboundedProducer) possible = true
      } else if (n === "fd" || n === "fdfind") {
        const pos = args.filter((a) => !a.startsWith("-"))
        const paths = pos.length > 1 ? pos.slice(1) : ["."]
        if (paths.some(pathIsUnbounded)) unboundedProducer = true
        if (pos.length > 0 || !started) possible = paths.some(pathCanNameStore)
        if (unboundedProducer) possible = true
        if (!started) started = true
      } else if (transformStage(n)) {
        possible = true
      } else if (n === "tee") {
        // tee copies its stdin to stdout and files; it does not create new paths for xargs. (Its destinations are writes.)
      } else if (filterStage(n)) {
        if (s.stdin === undefined && !started) possible = true
        // A filter fed by a safe upstream stays safe; a file operand on sed/awk/perl reads content, so remain conservative.
        // The script argument itself is not an input file: awk/sed/perl scripts are followed by optional file operands.
        if (s.stdin === undefined && /^(?:sed|awk|gawk|perl)$/.test(n)) {
          let ai = 0
          let scriptSeen = false
          let fileInput = false
          let awkBraces = 0
          while (ai < args.length) {
            const a = args[ai]!
            if (awkBraces > 0) {
              awkBraces += (a.match(/\{/g)?.length ?? 0) - (a.match(/\}/g)?.length ?? 0)
              ai++
              continue
            }
            if (a === "--") {
              if (scriptSeen && ai + 1 < args.length) fileInput = true
              break
            }
            if (a === "-v" || a === "--assign" || a === "-e" || a === "-E" || a === "-f" || a === "--expression" || a === "--file") {
              if (a === "-e" || a === "-E" || a === "-f" || a === "--expression" || a === "--file") scriptSeen = true
              ai += 2
              continue
            }
            if (a === "") { ai++; continue }
            if (a.startsWith("-") && a !== "-") {
              if (a.startsWith("--expression=") || a.startsWith("--file=")) scriptSeen = true
              else if (!a.startsWith("--") && /[eEf]/.test(a.slice(1))) {
                const at = a.slice(1).search(/[eEf]/)
                scriptSeen = true
                if (!a.slice(1).slice(at + 1)) ai++
              }
              ai++
              continue
            }
            if (!scriptSeen) {
              scriptSeen = true
              // Outer word tokenisation may lose the single quotes around an awk program; track its braces as script text.
              if ((n === "awk" || n === "gawk") && a.includes("{")) awkBraces = (a.match(/\{/g)?.length ?? 0) - (a.match(/\}/g)?.length ?? 0)
              ai++
              continue
            }
            fileInput = true
            break
          }
          if (fileInput) possible = true
        }
      } else if (n === "gh" || n === "node" || n === "bun" || n === "python3" || n === "python" || n === "npm" || n === "pnpm" || n === "yarn") {
        possible = true
      } else {
        possible = true
      }
      if (s.text.includes(".opencode") || s.text.includes(".cleo")) {
        const filterSafeHere =
          (n === "grep" || n === "egrep" || n === "fgrep") && (() => {
            const info = grepStageInfo(args, n === "egrep", n === "fgrep")
            if (info.nonFilter || info.patternUnknown || info.patterns.length === 0) return false
            return (!info.invert && info.patterns.every((p) => grepPatternExcludesStores(p, false, info.extended, info.fixed))) ||
              (info.invert && grepExcludesStores(info.patterns, false, info.extended, info.fixed))
          })()
        if (!filterSafeHere) possible = true
      }
      started = true
    }
    return possible
  }
  // T388 re-review (b): analyze a command substitution's output as a pipeline (last command, pipes, redirects).
  const stagesOfSubstitution = (content: string): PipeStage[] | undefined => {
    const words = shellWords(content)
    if (!words) return undefined
    const commands: string[][] = [[]]
    for (const w of words) {
      if (w === ";" || w === "&&" || w === "||" || w === "&") { commands.push([]); continue }
      commands[commands.length - 1]!.push(w)
    }
    const last = [...commands].reverse().find((c) => c.length > 0)
    if (!last) return []
    const chunks: string[][] = [[]]
    for (const w of last) {
      if (w === "|") { chunks.push([]); continue }
      chunks[chunks.length - 1]!.push(w)
    }
    const stages: PipeStage[] = []
    for (const chunk of chunks) {
      let stdin: string | undefined
      const clean: string[] = []
      for (let i = 0; i < chunk.length; i++) {
        const t = chunk[i]!
        if (t === "<") { if (chunk[i + 1] !== undefined) { stdin = chunk[i + 1]; i++ } continue }
        if (/^\d?(?:>>?|>\||&>|&>>|<>|>&|<&)$/.test(t)) { if (chunk[i + 1] !== undefined) i++; continue }
        if (t === "<<" || t === "<<<") continue
        clean.push(t)
      }
      if (!clean.length) {
        stages.push({ name: "", args: [], text: chunk.join(" "), ...(stdin !== undefined ? { stdin } : {}) })
        continue
      }
      let idx = 0
      while (idx < clean.length && (NAME_VALUE.test(clean[idx]!) || /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/.test(clean[idx]!))) idx++
      while (idx < clean.length && PREFIX_WORDS.has(clean[idx]!)) {
        const prefix = clean[idx++]!
        const argOpts = prefixArgOptions(prefix)
        while (idx < clean.length) {
          const t = clean[idx]!
          if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || /^\d+(?:\.\d+)?[smhd]?$/.test(t)) { idx++; continue }
          if (t.startsWith("-") && t !== "-") { idx++; if (!t.includes("=") && argOpts.has(t) && idx < clean.length) idx++; continue }
          break
        }
      }
      const head = clean[idx] ?? ""
      stages.push({ name: head.split("/").pop() ?? "", args: clean.slice(idx + 1), text: chunk.join(" "), ...(stdin !== undefined ? { stdin } : {}) })
    }
    return stages
  }
  // A command substitution whose output can never contain a slash cannot name a store path; its only possible store-shaped
  // output is the bare top-level store directory name, which is not a write into the goal folder (and T400 covers abuse).
  const substitutionOutputNoSlash = (stages: readonly PipeStage[]): boolean => {
    if (stages.length !== 1) return false
    const s = stages[0]!
    if (s.stdin !== undefined) return false
    const args = s.args.filter((a) => !a.startsWith("-"))
    if (s.name === "basename" || s.name === "seq") return true
    if (s.name === "date") return args.every((a) => !a.startsWith("+") || (!a.includes("/") && !/%[DxXc]/.test(a)))
    return false
  }
  const substitutionOutputSafePath = (stages: readonly PipeStage[]): boolean => {
    if (stages.length !== 1) return false
    const s = stages[0]!
    if (s.stdin !== undefined) return false
    if (s.name !== "dirname") return false
    const operands = s.args.filter((a) => !a.startsWith("-") && a !== "--")
    return operands.length > 0 && operands.every((a) => !pathCanNameStore(a) && !/[$`]/.test(a))
  }
  const substitutionContentCouldNameStore = (content: string): boolean => {
    const trimmed = content.trim()
    if (!trimmed) return false
    // $(< file): direct file read into the substitution's output.
    if (trimmed.startsWith("<")) {
      const rest = trimmed.slice(1).trim()
      const path = (shellWords(rest) ?? [rest])[0] ?? ""
      if (!path) return true
      if (path === "/dev/null" || safeProducedFiles.has(path)) return false
      const ex = expand(path).value ?? path
      if (ex === "/dev/null" || safeProducedFiles.has(ex)) return false
      return true
    }
    const stages = stagesOfSubstitution(content)
    if (!stages || !stages.length) return true
    if (substitutionOutputNoSlash(stages) || substitutionOutputSafePath(stages)) return false
    return stageCouldNameStore(stages)
  }
  const substitutionContentsOfWord = (word: string): string[] => {
    const out: string[] = []
    let i = 0
    while (i < word.length) {
      const ch = word[i]!
      if (ch === "\\") { i += 2; continue }
      if (ch === "$" && word[i + 1] === "(") {
        if (word[i + 2] === "(") {
          const r = readCommandSub(word, i + 1)
          i = r.end + 1
          continue
        }
        const r = readCommandSub(word, i + 1)
        if (word[r.end] === ")") { out.push(r.content); i = r.end + 1; continue }
        out.push(word.slice(i + 2))
        break
      }
      if (ch === "`") {
        const r = readBacktick(word, i)
        if (word[r.end] === "`") { out.push(r.content); i = r.end + 1; continue }
      }
      i++
    }
    return out
  }
  const substitutionArgumentUnsafe = (words: readonly string[]): boolean => words.some((w) => {
    if (!/\$\(|`/.test(w)) return false
    return substitutionContentsOfWord(w).some(substitutionContentCouldNameStore)
  })
  const commandMutates = (inner: string, rest: readonly string[]): boolean => Boolean(inner) && !(
    (inner === "bun" || inner === "npx") && (rest[0] === "x" || rest[0] === "exec") && rest[1] === "biome" && rest[2] === "format"
  ) && (
    WRITERS.test(inner) ||
    ((inner === "sed" || inner === "gsed" || inner === "perl") && rest.some((a) => /^-[A-Za-z]*i/.test(a) || a.startsWith("--in-place"))) ||
    SHELLS.test(inner) ||
    /^(?:python[\d.]*|node|bun|deno|ruby|perl|php|osascript|awk|gawk|tsx|ts-node|ts-node-esm|jiti)$/.test(inner) ||
    (inner === "git" && rest.some((a) => /^(?:rm|mv|checkout|restore|clean|stash|update-index)$/.test(a)))
  )
  let findMatchers: ReturnType<typeof findStoreMatchers> | undefined
  const findMatchersFor = () => (findMatchers ??= findStoreMatchers(goalsRel, archives))
  const liveStores = () => goalsRel.filter((dir) => !archives.includes(dir)).map((dir) => tidy(dir))
  // A store that does not exist under a real project root cannot be reached (a deleted historical root has none).
  const existingLiveStores = () => liveStores().filter((dir) => !rootAbs || existsSync(join(rootAbs, dir)))
  // Whether a directory (after git -C) is inside this project, so whole-repository git operations reach its stores.
  const insideProject = (dir: Dir) => {
    if (dir.outside) return false
    if (dir.base === undefined) return true
    if (dir.base.startsWith("/")) {
      if (!rootAbs) return false
      const base = canonicalAbs(dir.base)
      return base === rootAbs || base.startsWith(`${rootAbs}/`)
    }
    return !dir.base.startsWith("..")
  }
  // A git directory in the same repository as the project (even outside the project subtree, or the repo root above a
  // project subfolder): stash spans that repository. A different repo or a non-repo ancestor does not.
  const sameProjectRepo = (dir: Dir) => {
    if (!projectRepo || dir.outside || !dir.base || !dir.base.startsWith("/")) return false
    return repoRootOf(dir.base) === projectRepo
  }
  const stashCoversProject = (dir: Dir) => insideProject(dir) || sameProjectRepo(dir)
  // T363 round 3: git clean -e/--exclude that matches the store directory (or its parent folder, e.g. .opencode) spares it.
  const sparedByExcludes = (dir: string, excludes: readonly string[]) => {
    if (!excludes.length) return false
    const candidate = dir.split("/").filter(Boolean)
    for (const raw of excludes) {
      if (!raw || raw.startsWith("!")) continue
      const pat = raw.trim().replace(/^\/+|\/+$/g, "")
      if (!pat) continue
      const parts = pat.split("/").filter(Boolean)
      if (!pat.includes("/")) {
        if (candidate.some((seg) => partMatches(pat, seg))) return true
      } else if (parts.length <= candidate.length && parts.every((p, i) => partMatches(p, candidate[i]!))) return true
    }
    return false
  }
  // T363 round 4: git pathspecs (magic, glob or exclude-only) matched against the store, its ancestors, the root and
  // its ancestors. In git pathspecs * crosses /, unlike shell globs; `:/` and :(...top) anchor at the repo top.
  // T375 round 2: parse the magic flags (icase, literal, exclude, top, glob, attr); a lone `:` and `::` are the whole
  // tree, `:/!` and `:/^` are top plus exclude. A pathspec matches from its base (cwd unless top), so a no-slash name
  // only matches at that base, not a component deeper in the path. `glob` magic stops `*` at `/`.
  type GitPathspec = { raw: string; pattern: string; exclude: boolean; top: boolean; magic: boolean; icase: boolean; literal: boolean; glob: boolean; attr: boolean }
  const parseGitPathspec = (raw: string): GitPathspec => {
    const plain = { icase: false, literal: false, glob: false, attr: false }
    if (raw === ":" || raw === "::") return { raw, pattern: "", exclude: false, top: true, magic: true, ...plain }
    if (raw.startsWith(":(")) {
      const close = raw.indexOf(")")
      if (close > 0) {
        const magics = raw.slice(2, close).split(",")
        return {
          raw,
          pattern: raw.slice(close + 1),
          exclude: magics.includes("exclude"),
          top: magics.includes("top"),
          magic: true,
          icase: magics.includes("icase"),
          literal: magics.includes("literal"),
          glob: magics.includes("glob"),
          attr: magics.some((m) => m === "attr" || m.startsWith("attr:")),
        }
      }
    }
    if (raw.startsWith(":/!") || raw.startsWith(":/^")) return { raw, pattern: raw.slice(3), exclude: true, top: true, magic: true, ...plain }
    if (raw.startsWith(":!/") || raw.startsWith(":^/")) return { raw, pattern: raw.slice(3), exclude: true, top: true, magic: true, ...plain }
    if (raw.startsWith(":/")) return { raw, pattern: raw.slice(2), exclude: false, top: true, magic: true, ...plain }
    if (raw.startsWith(":!") || raw.startsWith(":^")) return { raw, pattern: raw.slice(2), exclude: true, top: false, magic: true, ...plain }
    return { raw, pattern: raw, exclude: false, top: false, magic: false, ...plain }
  }
  const gitGlobRegex = (pattern: string, icase = false, glob = false, zeroDirStarStar = false): RegExp | undefined => {
    let re = "^"
    for (let i = 0; i < pattern.length; i++) {
      const ch = pattern[i]!
      if (ch === "*") {
        const start = i
        while (pattern[i + 1] === "*") i++
        // T380 round 3: zero-directory **/ only for positive (glob) pathspecs; exclusions and plain pathspecs keep main's reading.
        if (zeroDirStarStar && i - start >= 1 && pattern[i + 1] === "/") { re += "(?:.*/)?"; i++ }
        else re += glob && i === start ? "[^/]*" : ".*"
      } else if (ch === "?") re += glob ? "[^/]" : "."
      else if (ch === "[") {
        const end = pattern.indexOf("]", i + 1)
        if (end > i) {
          const cls = pattern.slice(i + 1, end).replace(/^!/, "^")
          re += `[${cls}]`
          i = end
        } else re += "\\["
      } else re += ch.replace(/[.+^${}()|\\]/g, "\\$&")
    }
    try {
      return new RegExp(`${re}$`, icase ? "i" : "")
    } catch {
      return undefined // an unreadable class fails closed
    }
  }
  const gitPatternMatches = (ps: GitPathspec, candidate: string): boolean => {
    const p = ps.pattern.trim().replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "")
    const c = candidate.replace(/^\.\//, "").replace(/\/+$/, "")
    if (p === "") return true
    if (p === ".") return c === "." || c === ""
    if (!ps.literal && /[*?[]/.test(p)) {
      const re = gitGlobRegex(p, ps.icase, ps.glob, t380Mode && ps.glob && !ps.exclude)
      return re ? re.test(c) : true
    }
    const left = ps.icase ? p.toLowerCase() : p
    const right = ps.icase ? c.toLowerCase() : c
    return right === left || right.startsWith(`${left}/`)
  }
  const dirAbsOf = (dir: Dir): string | undefined => {
    if (dir.outside || dir.base === undefined) return undefined
    if (dir.base.startsWith("/")) return canonicalAbs(dir.base)
    if (!rootAbs) return undefined
    return canonicalAbs(join(rootAbs, dir.base === "" ? "." : dir.base))
  }
  const pathspecBase = (ps: GitPathspec, gitHere: Dir): string | undefined => {
    const hereAbs = dirAbsOf(gitHere)
    if (!hereAbs) return undefined
    if (!ps.top) return hereAbs
    const repo = repoRootOf(hereAbs)
    if (repo) return repo
    return rootAbs && (hereAbs === rootAbs || hereAbs.startsWith(`${rootAbs}/`)) ? rootAbs : undefined
  }
  // T375: positive pathspecs can reach the store folder, an ancestor folder, or any file inside it (goal.yaml, run.json,
  // ledger.jsonl and a nested demo file are the shapes a glob can name).
  const storeFileShapes = ["x", "x.json", "x.jsonl", "x.yaml", "goal.yaml", "demo", "demo/x", "demo/run.json", "demo/ledger.jsonl", "demo/goal.yaml"]
  const pathspecCandidates = (base: string, storeAbs: string): string[] => {
    const out: string[] = []
    const rel = relative(base, storeAbs).split("\\").join("/")
    if (rel === "" || rel === ".") {
      out.push(".", ...storeFileShapes)
    } else if (!rel.startsWith("..") && !isAbsolute(rel)) {
      out.push(".")
      const parts = rel.split("/")
      for (let i = 1; i <= parts.length; i++) out.push(parts.slice(0, i).join("/"))
      for (const inside of storeFileShapes) out.push(`${rel}/${inside}`)
    } else if (base.startsWith(`${storeAbs}/`)) {
      out.push(".", ...storeFileShapes)
    }
    return out
  }
  const pathspecMatchesStore = (ps: GitPathspec, gitHere: Dir, dir: string): boolean => {
    if (!rootAbs) return false
    const base = pathspecBase(ps, gitHere)
    if (!base) return false
    const storeAbs = join(rootAbs, dir)
    // T380: a positive pathspec starting at ".." resolves against the base (e.g. :(glob).. and :(literal)../.opencode from a subfolder).
    if (t380Mode) {
      const rawPat = ps.pattern.trim().replace(/^['"]|['"]$/g, "")
      if (rawPat === ".." || rawPat.startsWith("../")) {
        const target = canonicalAbs(normalize(join(base, rawPat)))
        const store = canonicalAbs(storeAbs)
        const left = ps.icase ? target.toLowerCase() : target
        const right = ps.icase ? store.toLowerCase() : store
        if (right === left || right.startsWith(`${left}/`) || left.startsWith(`${right}/`)) return true
      }
    }
    const candidates = pathspecCandidates(base, storeAbs)
    return candidates.some((candidate) => gitPatternMatches(ps, candidate))
  }
  // T375 round 2: an exclusion spares the store only when it covers the whole store folder from its base: the store
  // directory itself or an ancestor directory (literal matches extend to files below). A wildcard match on a folder
  // name does not exclude the files below it in git, so a wildcard exclusion must also match every file shape below
  // the store; a pattern matching only some files (or an attr magic without a path) does not spare the store.
  const pathspecSparesStore = (ps: GitPathspec, gitHere: Dir, dir: string): boolean => {
    if (!rootAbs || ps.attr) return false
    // T375 round 3: with top magic, "." and "./..." exclude nothing in git (they do not cover the store).
    const trimmed = ps.pattern.trim()
    if (ps.top && (trimmed === "." || trimmed.startsWith("./"))) return false
    const base = pathspecBase(ps, gitHere)
    if (!base) return false
    const storeAbs = join(rootAbs, dir)
    const rel = relative(base, storeAbs).split("\\").join("/")
    const folderCandidates: string[] = []
    const belowCandidates: string[] = []
    if (rel === "" || rel === ".") {
      folderCandidates.push(".")
      belowCandidates.push("x", "x.json", "x.jsonl", "goal.yaml", "demo/goal.yaml", "demo/run.json", "demo/ledger.jsonl")
    } else if (!rel.startsWith("..") && !isAbsolute(rel)) {
      const parts = rel.split("/")
      for (let i = 1; i <= parts.length; i++) folderCandidates.push(parts.slice(0, i).join("/"))
      folderCandidates.push(".")
      belowCandidates.push(...["x", "x.json", "x.jsonl", "goal.yaml", "demo/goal.yaml", "demo/run.json", "demo/ledger.jsonl"].map((f) => `${rel}/${f}`))
    } else if (base.startsWith(`${storeAbs}/`)) {
      folderCandidates.push(".")
      belowCandidates.push("x", "x.json", "x.jsonl", "goal.yaml", "demo/goal.yaml", "demo/run.json", "demo/ledger.jsonl")
    } else return false
    if (!folderCandidates.some((candidate) => gitPatternMatches(ps, candidate))) return false
    if (!ps.literal && /[*?[]/.test(ps.pattern)) return belowCandidates.every((candidate) => gitPatternMatches(ps, candidate))
    return true
  }
  const isPlainPathspec = (ps: GitPathspec) => !ps.magic && ps.pattern !== "." && !/[*?[]/.test(ps.pattern)
  // A shell remover glob (* does not cross /, and does not match a leading dot) tested against the project root, its
  // ancestors and each live store with its ancestors: rm -rf <root>* / <parent>/* / cd .. && rm -rf * all reach it.
  const shellGlobMatchesAbs = (pattern: string, candidate: string, dot = false): boolean => {
    const p = tidy(pattern).split("/").filter(Boolean)
    const c = tidy(candidate).split("/").filter(Boolean)
    if (p.length !== c.length) return false
    return p.every((seg, i) => partMatches(seg, c[i]!, dot))
  }
  const shellGlobHitsProject = (patternAbs: string, dot = false): boolean => {
    if (!rootAbs) return false
    const targets: string[] = []
    let cur = rootAbs
    for (;;) {
      targets.push(cur)
      if (cur === "/") break
      const parent = dirname(cur)
      if (parent === cur) break
      cur = parent
    }
    for (const dir of existingLiveStores()) {
      const storeAbs = join(rootAbs, dir)
      targets.push(storeAbs)
      const parts = dir.split("/").filter(Boolean)
      for (let i = 1; i < parts.length; i++) targets.push(join(rootAbs, ...parts.slice(0, i)))
    }
    return targets.some((target) => shellGlobMatchesAbs(patternAbs, target, dot))
  }
  // T388 round 8: a pipeline whose only path source enumerates explicit directories/files outside the project root
  // (find/ls/grep/rg/fd with every start outside, never a relative or store-naming root) can only feed xargs paths
  // outside the store, so its transform/xargs fail-closed rule is not needed. A plain list file redirected to a
  // transform stays untrusted (it can hold any path).
  const feedBoundedOutsideStore = (stages: readonly PipeStage[], directStdin?: string): boolean => {
    if (directStdin !== undefined) return directStdin === "/dev/null" || safeProducedFiles.has(directStdin)
    if (!stages.length) return false
    let bounded = false
    // T388 round 9: a symlinked /tmp path is not bounded (N.0), and grep/rg must print PATHS (-l/-L), not content.
    const outside = (raw: string) => {
      if (hasUnresolvedParamRef(raw) || /[$`]/.test(raw)) return false
      if (!wordOutsideProject(raw, here)) return false
      if (wordWalksCreatedLink(raw, here)) return false
      const v = (expand(raw).value ?? raw).trim()
      const abs = v.startsWith("/") ? canonicalAbs(v) : ""
      // T388 round 10: every temp root is unbounded (symlinks and temp scratch trees can point at the store), not only /tmp.
      const TEMP_ROOTS = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders", "/var/tmp", "/private/var/tmp", "/dev/shm", "/run/shm", "/run/user", "/private/run/user", "/var/run/user", "/private/var/run/user"]
      for (const t of TEMP_ROOTS) if (abs === t || abs.startsWith(`${t}/`)) return false
      return true
    }
    for (const s of stages) {
      if (s.text.includes(".opencode") || s.text.includes(".cleo")) return false
      const n = s.name
      const args = s.args
      if (n === "ls") {
        const operands = args.filter((a) => !a.startsWith("-"))
        if (!operands.length || !operands.every(outside)) return false
        bounded = true
        continue
      }
      if (n === "find") {
        const starts = findStarts(args)
        if (!starts.every(outside)) return false
        bounded = true
        continue
      }
      if (n === "grep" || n === "egrep" || n === "fgrep") {
        const info = grepStageInfo(args, n === "egrep", n === "fgrep")
        if (!info.listOnly || !info.files.length || !info.files.every(outside)) return false
        bounded = true
        continue
      }
      if (n === "rg") {
        const info = rgStageInfo(args)
        if (!info.listOnly || !info.files.length || !info.files.every(outside)) return false
        bounded = true
        continue
      }
      if (n === "fd" || n === "fdfind") {
        const pos = args.filter((a) => !a.startsWith("-"))
        const paths = pos.length > 1 ? pos.slice(1) : ["."]
        if (pos.length <= 1 || !paths.every(outside)) return false
        bounded = true
        continue
      }
      if (transformStage(n) || filterStage(n)) {
        if (s.stdin !== undefined && !(s.stdin === "/dev/null" || safeProducedFiles.has(s.stdin))) return false
        if (!bounded) return false
        continue
      }
      return false
    }
    return bounded
  }
  // A single xargs feed word that is provably outside the project: a whole variable holding an outside-bounded
  // substitution (grep -rl ~/.codex) or a literal/expanded absolute outside path; a non-path token is not "unsafe".
  const wordBoundedOutside = (raw: string): boolean => {
    if (wordWalksCreatedLink(raw, here)) return false
    const m = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(raw)
    if (m) {
      const v = vars.get(m[1]!)
      if (v && v.value === undefined) {
        const subs = substitutionContentsOfWord(v.raw)
        if (subs.length && subs.every((sub) => { const st = stagesOfSubstitution(sub); return Boolean(st && st.length && feedBoundedOutsideStore(st)) })) return true
      }
    }
    const ex = expand(raw)
    const v = (ex.value ?? raw).trim()
    if (!v) return true
    if (v.startsWith("/") && rootAbs) {
      const abs = canonicalAbs(v)
      return abs !== rootAbs && !abs.startsWith(`${rootAbs}/`) && !rootAbs.startsWith(`${abs}/`)
    }
    return !/[$`*?[{\x01\x02\x05\x06]/.test(v) && !v.includes("/") && !v.includes("\\")
  }
  let cmd: string[] = []
  let hereStrings: string[] = []
  let stdinFile: string | undefined
  type PipeStage = { name: string; args: string[]; text: string; stdin?: string }
  let pipeStages: PipeStage[] = []
  let prevOp = ""
  let cmdOutputs: string[] = []
  const safeProducedFiles = new Set<string>()
  const feedCouldNameStore = (stages: readonly PipeStage[], directStdin?: string): boolean => stageCouldNameStore(stages, directStdin)
  const aliases = new Map<string, string>()
  const liveGoalDirs = () => goalsRel.filter((dir) => !archives.includes(dir))
  // T388 review: an absolute cwd outside the project cannot reach its stores; fail closed only where writes can land in the project.
  const cwdReachesProject = (): boolean => {
    if (here.outside) return false
    if (here.base === undefined || !here.base.startsWith("/")) return true
    if (!rootAbs) return true
    const base = canonicalAbs(here.base)
    return base === rootAbs || base.startsWith(`${rootAbs}/`)
  }
  const addLiveFailClosed = () => {
    if (!cwdReachesProject()) return
    for (const dir of liveGoalDirs()) found.add(dir)
  }
  // A script operand is path-like (a slash, a shell extension, or a leading variable/home). Bare words after a broken quote in prose are not scripts.
  const plausibleScriptArg = (s: string) => /[\\/]/.test(s) || /\.(?:sh|bash|zsh|ksh|dash)$/i.test(s) || /^[$~]/.test(s)
  const shellQuoteWord = (s: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`)
  const currentCwdText = () => (here.base !== undefined ? here.base : here.outside ? here.spell : cwd)
  const recurseText = (text: string, childVars: ReadonlyMap<string, ShellVar> = vars, extra = 1) => {
    if (depth + extra > 8) return
    for (const p of resolvedWriteTargets(text, goalsRel, currentCwdText(), archives, depth + extra, rootAbs ?? projectRoot, childVars, t380Mode)) found.add(p)
  }
  // T388 review: shell -c scripts, sourced files, eval bodies and function bodies are shell code too; their own command
  // substitutions (hidden from the outer scan by quotes) are checked with the variables and cwd at that point.
  const recurseWithSubs = (text: string, childVars: ReadonlyMap<string, ShellVar> = vars, extra = 1) => {
    recurseText(text, childVars, extra)
    if (depth + extra > 8) return
    for (const ev of commandSubstitutionEvents(text, goalsRel, archives, currentCwdText(), childVars)) recurseText(ev.content, ev.vars, extra)
  }
  // A defined shell function that names a store is checked even if it is never called; bodies that only operate on
  // arguments or variables are checked when called (inlined above) with the call's cwd and variables.
  for (const body of shellPre.bodies) if (/\.(?:opencode|cleo)(?:\/|$)/.test(body) || goalsRel.some((d) => body.includes(d))) recurseWithSubs(body, vars, 2)
  const assignmentParts = (a: string): { name: string; index?: string; append: boolean; rawValue: string } | undefined => {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[([^\]]*)\])?(\+?=)([\s\S]*)$/.exec(a)
    if (!m) return undefined
    return { name: m[1]!, ...(m[2] !== undefined ? { index: m[2] } : {}), append: m[3]!.startsWith("+"), rawValue: m[4]! }
  }
  const applyAssignmentToken = (token: string, target: { set(name: string, v: ShellVar): unknown } = vars, lookup: ReadonlyMap<string, ShellVar> = vars) => {
    if (token.startsWith("\x06A\x06")) {
      const parts = token.split("\x06")
      const rawName = parts[2] ?? ""
      const append = rawName.endsWith("+")
      const name = append ? rawName.slice(0, -1) : rawName
      if (!name) return
      const elems = parts.slice(3).map((e) => { const v = expandStaticShellText(e, lookup, 0); return v === undefined ? e : v })
      const prev = lookup.get(name)
      const merged = append && prev?.array ? [...prev.array, ...elems] : elems
      target.set(name, { value: merged[0] ?? "", raw: token, array: merged })
      return
    }
    const p = assignmentParts(token)
    if (!p) return
    const valueFrom = (raw: string) => expand(raw).value
    if (p.index === undefined && !p.append) {
      target.set(p.name, { value: valueFrom(p.rawValue), raw: p.rawValue })
      return
    }
    const prev = lookup.get(p.name)
    if (p.index !== undefined) {
      const arr = prev?.array ? [...prev.array] : []
      const idxRaw = valueFrom(p.index) ?? p.index
      const idx = Number(idxRaw)
      if (Number.isInteger(idx) && idx >= 0) {
        arr[idx] = valueFrom(p.rawValue) ?? p.rawValue
        target.set(p.name, { value: arr.find((x) => x !== undefined) ?? arr[idx], raw: p.rawValue, array: arr })
      }
      return
    }
    const val = valueFrom(p.rawValue)
    target.set(p.name, { value: prev?.value !== undefined && val !== undefined ? prev.value + val : undefined, raw: (prev?.raw ?? "") + p.rawValue, ...(prev?.array ? { array: prev.array } : {}) })
  }
  const envWithPrefixes = (assignments: string[]): VarOverlay => {
    const env = new VarOverlay(vars)
    for (const a of assignments) applyAssignmentToken(a, env, env)
    return env
  }
  // T388 review: positional parameters set by `set --` (including "$@" forwarding, and passed to functions).
  const positionalTokens = (lookup: ReadonlyMap<string, ShellVar> = vars): string[] => {
    const keys = [...lookup.keys()].filter((k) => /^[1-9][0-9]*$/.test(k)).sort((a, b) => Number(a) - Number(b))
    const out: string[] = []
    for (const k of keys) {
      const v = lookup.get(k)
      if (!v) continue
      if (v.unknown || v.value === undefined) { out.push(`$${k}`); continue }
      for (const part of v.value.split(/\s+/).filter(Boolean)) out.push(part)
    }
    return out
  }
  // T388 review: POSIX read field splitting with IFS (default whitespace or explicit delimiter characters).
  const splitReadFields = (line: string, ifs: string | undefined, count: number): string[] => {
    let text = line.replace(/\r?\n$/, "")
    if (count <= 0) return []
    if (ifs === undefined || (ifs.length > 0 && /^[ \t\n]+$/.test(ifs))) {
      text = text.replace(/^[ \t]+/, "")
      const fields: string[] = []
      let pos = 0
      for (let n = 0; n < count - 1; n++) {
        while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) pos++
        const start = pos
        while (pos < text.length && text[pos] !== " " && text[pos] !== "\t") pos++
        fields.push(text.slice(start, pos))
      }
      while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) pos++
      fields.push(text.slice(pos).replace(/[ \t]+$/, ""))
      return fields
    }
    if (ifs === "") return [text]
    const delims = new Set([...ifs])
    const isWhite = (ch: string) => ch === " " || ch === "\t" || ch === "\n"
    const isDelim = (ch: string) => delims.has(ch)
    const hasWhite = [...delims].some(isWhite)
    let pos = 0
    if (hasWhite) while (pos < text.length && isDelim(text[pos]!) && isWhite(text[pos]!)) pos++
    const fields: string[] = []
    for (let n = 0; n < count; n++) {
      if (n === count - 1) {
        let rest = text.slice(pos)
        if (hasWhite) rest = rest.replace(/[ \t\n]+$/, "")
        fields.push(rest)
        break
      }
      const start = pos
      while (pos < text.length && !isDelim(text[pos]!)) pos++
      fields.push(text.slice(start, pos))
      if (pos < text.length) {
        if (isWhite(text[pos]!)) {
          while (pos < text.length && isDelim(text[pos]!) && isWhite(text[pos]!)) pos++
          if (pos < text.length && isDelim(text[pos]!)) pos++
        } else pos++
      }
    }
    return fields
  }
  const assignmentTokenPattern = /^(?:[A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\+?=/
  // T388 review: statically expand variable / command-substitution words (command words, options and operands) before interpreting them.
  const expandStaticTokenList = (tokens: readonly string[], lookup: ReadonlyMap<string, ShellVar> = vars, setter: (name: string, value: ShellVar) => void = (name, value) => { vars.set(name, value) }): string[] => {
    const out: string[] = []
    for (const tok of tokens) {
      if (!tok || tok.startsWith("\x06A\x06") || tok.startsWith("\x05")) { out.push(tok); continue }
      if (assignmentTokenPattern.test(tok)) { out.push(tok); continue }
      const arrayAt = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\[(?:@|\*)\]\}$/.exec(tok)
      if (arrayAt) {
        const entry = lookup.get(arrayAt[1]!)
        if (entry?.array) { out.push(...entry.array); continue }
        if (entry?.unknown) { out.push(`$${arrayAt[1]}`); continue }
        continue
      }
      if (/^\$(?:@|\*|\{[@*]\})$/.test(tok)) { out.push(...positionalTokens(lookup)); continue }
      const embeddedPos = /^(.*?)(\$(?:@|\*|\{[@*]\}))(.*)$/.exec(tok)
      if (embeddedPos && !/[\s'"]/.test(tok)) {
        const pre = embeddedPos[1]!, suffix = embeddedPos[3]!
        const vals = positionalTokens(lookup)
        if (vals.length) for (const v of vals) out.push(`${pre}${v}${suffix}`)
        else if (pre + suffix) out.push(`${pre}${suffix}`)
        continue
      }
      if (!/[$`]/.test(tok)) { out.push(tok); continue }
      // Do not let default/substitution expansion silently truncate an unresolved shell parameter into a safe-looking value.
      if (unprotectedParamExpansion(tok)) { out.push(tok); continue }
      const value = expandStaticShellText(substituteKnown(tok), lookup, 0, setter)
      if (value === undefined) { out.push(tok); continue }
      if (value === "") continue
      // Field splitting applies to an unquoted expansion standing as a word; a token that already held whitespace came from quotes.
      if (/\s/.test(value) && !/\s/.test(tok)) out.push(...value.split(/\s+/).filter(Boolean))
      else out.push(value)
    }
    return out
  }
  const rootExists = rootAbs !== undefined && existsSync(rootAbs)
  const readUnseenScript = (rawPath: string): { content?: string; unseen: boolean; failClosed: boolean } => {
    const ex = expand(rawPath)
    const value = ex.value ?? rawPath
    const plain = /^(?:\.\/)?[^/\\]+$/.test(rawPath.trim())
    if (!value || value.startsWith("~") || /[*?[\]{}]/.test(value) || value.startsWith("$")) return { unseen: true, failClosed: rootAbs === undefined ? plain : false }
    // A relative script under an unknown cwd cannot be resolved; do not assume the project root.
    const baseAbs = here.base !== undefined ? (here.base.startsWith("/") ? here.base : rootAbs ? tidy(join(rootAbs, here.base === "" ? "." : here.base)) : undefined) : undefined
    const absolute = value.startsWith("/") ? canonicalAbs(value) : baseAbs ? tidy(join(baseAbs, value)) : undefined
    if (absolute) {
      try {
        if (statSync(absolute).isFile()) {
          const size = statSync(absolute).size
          if (size <= 512 * 1024) return { content: readFileSync(absolute, "utf8"), unseen: false, failClosed: false }
        }
      } catch {}
      const insideRoot = rootExists && rootAbs !== undefined && (absolute === rootAbs || absolute.startsWith(`${rootAbs}/`))
      return { unseen: true, failClosed: rootAbs === undefined ? plain : insideRoot }
    }
    // Unknown cwd: fail closed only when the script body itself is seen and reaches the store (handled by recursion).
    if (here.base === undefined && rootAbs !== undefined) return { unseen: true, failClosed: false }
    // No project root/model: a bare script name in the cwd is treated as able to reach a live store.
    return { unseen: true, failClosed: rootAbs === undefined ? plain : false }
  }
  const flush = () => {
    let w = cmd
    cmd = []
    lastFlushedWasCd = false
    const cmdHereStrings = hereStrings
    hereStrings = []
    const cmdStdin = stdinFile
    stdinFile = undefined
    const outputs = cmdOutputs
    cmdOutputs = []
    const flushText = [...w, ...(cmdStdin !== undefined ? ["<", cmdStdin] : []), ...cmdHereStrings, ...outputs.flatMap((o) => [">", o])].join(" ")
    const incomingFeed = prevOp === "|" ? pipeStages : []
    // `case WORD in PATTERN) ... ;; esac`: the header and pattern words are shell syntax, not a command; the body commands
    // arrive as their own segments after `)`.
    if (w[0] === "case" || (NAME_KEYWORDS.test(w[0] ?? "") && w[1] === "case")) {
      pipeStages = [...incomingFeed, { name: "", args: [], text: flushText, ...(cmdStdin !== undefined ? { stdin: cmdStdin } : {}) }]
      return
    }
    const assignments: string[] = []
    let aliasDepth = 0
    let name = ""
    let args: string[] = []
    for (;;) {
      while (w.length && NAME_KEYWORDS.test(w[0]!)) w = w.slice(1)
      // T388 review: expand array expansions, positional "$@", variables and static command substitutions standing as words.
      w = expandStaticTokenList(w)
      while (w.length && NAME_KEYWORDS.test(w[0]!)) w = w.slice(1)
      const takeAssignments = () => {
        while (w.length && (w[0]!.startsWith("\x06A\x06") || NAME_VALUE.test(w[0]!) || /^[A-Za-z_][A-Za-z0-9_]*\[[^\]]*\]=/.test(w[0]!) || /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(w[0]!))) {
          const tok = w.shift()!
          if (/^(?:export\s+|local\s+|readonly\s+|declare\s+)?GLOBIGNORE=/.test(tok)) dotGlob = true
          if (/^(?:export\s+|local\s+|readonly\s+|declare\s+)?CDPATH=/.test(tok)) cwdUnknown = true
          assignments.push(tok)
        }
      }
      takeAssignments()
      if (/^(?:export|local|readonly|declare|typeset)$/.test(w[0] ?? "")) {
        const decl = w.shift()!
        // T388 review: declare -r D=..., declare -x D=... (flags before the assignments).
        while (w.length && /^[-+]/.test(w[0]!) && w[0] !== "--") w.shift()
        if (w[0] === "--") w.shift()
        // A declaration may list bare names before assignments (`local sha project="x"`).
        while (w.length && /^[A-Za-z_][A-Za-z0-9_]*$/.test(w[0]!)) {
          const bare = w.shift()!
          if (decl === "local" || !vars.has(bare)) vars.set(bare, { value: "", raw: "" })
        }
        takeAssignments()
      }
      // Only an assignment standing alone sets a shell variable; one before a command is that command's environment.
      if (!w.length) {
        for (const a of assignments) applyAssignmentToken(a)
        pipeStages = [...incomingFeed, { name: "", args: [], text: flushText, ...(cmdStdin !== undefined ? { stdin: cmdStdin } : {}) }]
        return
      }
      // Prefixes and keywords in any order (time { …; }, sudo if …); T363 skips sudo's options and their arguments.
      for (let again = true; again; ) {
        again = false
        while (w.length && PREFIX_WORDS.has(GNU_G_BASE(w[0]!))) {
          again = true
          const prefix = GNU_G_BASE(w.shift()!)
          if (prefix === "env") {
            // env options: -i/-0/-u NAME/-C DIR/-S STRING/--split-string=; a split string replaces the command words.
            // T388 review: clustered -iS splits the next (or attached) string, and NAME=VALUE assignments reach the child.
            let envMore = true
            while (envMore && w.length) {
              envMore = false
              while (w.length && w[0]!.startsWith("-") && w[0] !== "-") {
                const opt = w.shift()!
                if (opt === "--") { envMore = false; break }
                if (opt === "--split-string" || opt === "--split-string=") {
                  const str = opt.includes("=") ? opt.slice("--split-string=".length) : w.shift()
                  if (str !== undefined) {
                    const split = shellWords(str)
                    if (split) { w = [...split, ...w]; envMore = true }
                    else addLiveFailClosed()
                  }
                  continue
                }
                if (opt.startsWith("--split-string=")) {
                  const split = shellWords(opt.slice("--split-string=".length))
                  if (split) { w = [...split, ...w]; envMore = true }
                  else addLiveFailClosed()
                  continue
                }
                if (opt === "-C" || opt === "-u" || opt === "--chdir" || opt === "--unset") { if (opt === "-C" || opt === "--chdir") cwdUnknown = true; if (w.length) w.shift(); continue }
                if (opt.startsWith("--chdir=") || opt.startsWith("--unset=") || opt === "--ignore-environment" || opt === "--null" || opt === "--") { if (opt.startsWith("--chdir=")) cwdUnknown = true; continue }
                if (opt.startsWith("--")) continue
                // short option cluster: -i, -0, -v, -u NAME, -C DIR, -S STRING / -iS ...
                for (let c = 1; c < opt.length; c++) {
                  const ch = opt[c]!
                  if (ch === "i" || ch === "0" || ch === "v") continue
                  if (ch === "u" || ch === "C") {
                    if (ch === "C") cwdUnknown = true
                    const attached = opt.slice(c + 1)
                    if (!attached && w.length) w.shift()
                    break
                  }
                  if (ch === "S") {
                    const attached = opt.slice(c + 1)
                    const str = attached || w.shift()
                    if (str !== undefined) {
                      const split = shellWords(str)
                      if (split) { w = [...split, ...w]; envMore = true }
                      else addLiveFailClosed()
                    }
                    break
                  }
                  break
                }
              }
              while (w.length && (NAME_VALUE.test(w[0]!) || /^[^=\s]+=[\s\S]*$/.test(w[0]!))) {
                const assign = w.shift()!
                if (/^CDPATH=/.test(assign)) cwdUnknown = true
                assignments.push(assign)
              }
              if (envMore) continue
            }
            continue
          }
          if (prefix === "sudo") {
            while (w.length && w[0]!.startsWith("-") && w[0] !== "-") {
              const opt = w.shift()!
              if (opt === "--") break
              if (opt.startsWith("--")) {
                const eq = opt.indexOf("=")
                const long = eq >= 0 ? opt.slice(0, eq) : opt
                if (eq < 0 && SUDO_ARG_OPTIONS.has(long) && w.length) w.shift()
                continue
              }
              // Combined short options and attached values: -u root, -uroot, -nu root.
              let takesNext = false
              for (let c = 1; c < opt.length; c++) {
                if ("ugpCDRTrtU".includes(opt[c]!)) {
                  if (c === opt.length - 1) takesNext = true
                  break
                }
              }
              if (takesNext && w.length) w.shift()
            }
            while (w.length && NAME_VALUE.test(w[0]!)) w.shift()
            continue
          }
          if (prefix === "timeout") {
            while (w.length && w[0]!.startsWith("-")) {
              const opt = w.shift()!
              if (opt === "-s" || opt === "-k" || opt === "--signal" || opt === "--kill-after") w.shift()
            }
            if (w.length) w.shift()
            continue
          }
          if (prefix === "stdbuf") {
            while (w.length && w[0]!.startsWith("-")) {
              const opt = w.shift()!
              if (opt === "-i" || opt === "-o" || opt === "-e") w.shift()
            }
            continue
          }
          if (prefix === "nice") {
            while (w.length && w[0]!.startsWith("-") && w[0] !== "-") {
              const opt = w.shift()!
              if (opt === "-n" || opt === "--adjustment") w.shift()
              else if (opt === "--") break
            }
            continue
          }
          while (w.length && (w[0]!.startsWith("-") || NAME_VALUE.test(w[0]!) || /^[0-9]+[smhd]?$/.test(w[0]!))) w = w.slice(1)
        }
        while (w.length && NAME_KEYWORDS.test(w[0]!)) { again = true; w = w.slice(1) }
      }
      if (!w.length) {
        for (const a of assignments) applyAssignmentToken(a)
        pipeStages = [...incomingFeed, { name: "", args: [], text: flushText, ...(cmdStdin !== undefined ? { stdin: cmdStdin } : {}) }]
        return
      }
      const candidate = (w[0] ?? "").split("/").pop() ?? ""
      if (aliases.has(candidate) && aliasDepth < 8) {
        // T388 review: inline an alias in this shell scope so `cd` inside it carries to later commands.
        const bodyWords = shellWords(aliases.get(candidate)!) ?? [aliases.get(candidate)!]
        const rest = w.slice(1)
        w = [...assignments, ...bodyWords, ...rest]
        assignments.length = 0
        aliasDepth++
        continue
      }
      name = GNU_G_BASE(w[0] ?? "")
      args = w.slice(1)
      break
    }
    lastFlushedWasCd = name === "cd" || name === "pushd"
    pipeStages = [...incomingFeed, { name, args, text: flushText, ...(cmdStdin !== undefined ? { stdin: cmdStdin } : {}) }]
    if (outputs.length) {
      const safe = !stageCouldNameStore(pipeStages)
      for (const o of outputs) {
        if (safe) safeProducedFiles.add(o)
        else safeProducedFiles.delete(o)
      }
    }
    const env = assignments.length ? envWithPrefixes(assignments) : vars
    // T388 review: an unresolved dynamic command word ($CMD / $(cat f) that could not be expanded) with a store-naming
    // or unseen argument can be any writer; fail closed.
    if (/[$`]/.test(w[0] ?? "")) {
      const wordsAfter = w.slice(1)
      const risky = wordsAfter.some((a) => {
        const ex = expand(a)
        const s = ex.value ?? a
        if (/(?:^|[^\w.-])(?:\.opencode|\.cleo)(?:\/|$)/.test(s)) return true
        if (goalsRel.some((d) => s.includes(d))) return true
        return [...a.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*|[0-9]+)/g)].some((m) => vars.get(m[1]!)?.unknown)
      })
      if (risky) addLiveFailClosed()
    }
    if (name === "shopt") {
      if (args.some((a) => /^-[a-z]*s/.test(a) || a === "-s") && args.includes("dotglob")) dotGlob = true
      else if (args.some((a) => /^-[a-z]*u/.test(a) || a === "-u") && args.includes("dotglob")) dotGlob = false
      return
    }
    if (name === "setopt") {
      if (args.some((a) => /^(?:-o)?glob_?dots$/i.test(a))) dotGlob = true
      return
    }
    if (name === "unsetopt") {
      if (args.some((a) => /^(?:-o)?glob_?dots$/i.test(a))) dotGlob = false
      return
    }
    if (name === "for") {
      const varName = args[0]
      const inAt = args.indexOf("in")
      const values = inAt >= 0 ? args.slice(inAt + 1).filter((v) => !OPERATORS.has(v)) : Array.from({ length: 9 }, (_, k) => vars.get(String(k + 1))?.value).filter((v): v is string => v !== undefined)
      if (varName && /^[A-Za-z_][A-Za-z0-9_]*$/.test(varName)) {
        let chosen: string | undefined
        let chosenValue: string | undefined
        let chosenStore = false
        let unseen = false
        for (const v of values) {
          const ex = expand(v)
          const raw = ex.value ?? v
          const subs = /\$\(|`/.test(v) ? substitutionContentsOfWord(v) : []
          const subSafe = subs.length > 0 && !subs.some(substitutionContentCouldNameStore)
          const globValue = /[*?[]/.test(raw)
          const globAbs = globValue && raw.startsWith("/") ? raw : globValue && here.base?.startsWith("/") ? join(here.base, raw) : undefined
          const storeGlob = globAbs !== undefined && shellGlobHitsProject(globAbs, dotGlob)
          const storeText = storeGlob || goalsRel.some((d) => raw.includes(d)) || /(?:^|[^\w.-])(?:\.opencode|\.cleo)(?:\/|$)/.test(raw)
          if (ex.value === undefined && !subSafe) unseen = true
          if (chosen === undefined || storeText) { chosen = raw; chosenValue = ex.value ?? raw; chosenStore = storeText }
        }
        const absOutside = (v: string) => {
          if (!v.startsWith("/") || !rootAbs) return false
          const abs = canonicalAbs(v)
          return abs !== rootAbs && !abs.startsWith(`${rootAbs}/`) && !rootAbs.startsWith(`${abs}/`)
        }
        const allAbsOutside = values.length > 0 && !unseen && values.every((v) => {
          const ex = expand(v)
          return ex.value !== undefined && absOutside(ex.value)
        })
        if (chosen !== undefined) {
          if (unseen) vars.set(varName, { value: undefined, raw: chosen, unknown: true })
          else if (chosenStore || /[*?[]/.test(chosen) || allAbsOutside) vars.set(varName, { value: chosenValue ?? chosen, raw: chosen })
          else vars.set(varName, { value: undefined, raw: chosen })
        }
      }
      return
    }
    if (name === "alias") {
      for (const a of args) {
        const eq = a.indexOf("=")
        if (eq > 0) aliases.set(a.slice(0, eq), a.slice(eq + 1))
      }
      return
    }
    if (aliases.has(name)) {
      const bodyWords = shellWords(aliases.get(name)!) ?? [aliases.get(name)!]
      recurseText([...bodyWords, ...args].map(shellQuoteWord).join(" "), env)
      return
    }
    if (name === "eval") {
      const pieces: string[] = []
      let dynamicEval = false
      for (const a of args) {
        const e = expand(a)
        if (e.value !== undefined) { pieces.push(e.value); continue }
        if (!/[$`]/.test(a)) { pieces.push(e.raw); continue }
        // T388 re-review narrowing: a static loop/assigned variable has a known spelling (value left undefined only because
        // a loop may iterate); substitute its raw spelling. Command substitutions, unset and unknown variables stay unseen.
        if (/`|\$\(/.test(a)) { dynamicEval = true; break }
        let ok = true
        const expanded = a.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*|\d+)\}|\$([A-Za-z_][A-Za-z0-9_]*|\d+)/g, (m, x, y) => {
          const v = vars.get(x ?? y)
          if (!v || v.unknown) { ok = false; return m }
          if (v.value !== undefined) return v.value
          if (/`|\$\(/.test(v.raw)) { ok = false; return m }
          return v.raw
        })
        if (!ok || /\$|`/.test(expanded)) { dynamicEval = true; break }
        pieces.push(expanded)
      }
      // T388 review: eval "$(cat f)" / eval "$UNSEEN" can run any command; fail closed on unresolved eval text.
      if (dynamicEval) addLiveFailClosed()
      else {
        const text = pieces.join(" ")
        if (text.trim()) recurseWithSubs(text, env)
      }
      return
    }
    if (name === "source" || name === ".") {
      // T388 review: source of a process substitution or stdin has unseen script text; fail closed (or read a known here-string).
      if (args.some((a) => a.includes("\x05"))) { addLiveFailClosed(); return }
      const p = args.find((a) => a === "-" || a === "--" || !a.startsWith("-"))
      if (p === "/dev/stdin" || p === "/dev/fd/0" || p === "/proc/self/fd/0" || p === "-") {
        if (cmdHereStrings.length) {
          for (const h of cmdHereStrings) {
            const ex = expand(h)
            recurseWithSubs(ex.value ?? h, env)
          }
        } else if (cmdStdin !== undefined && cmdStdin !== "/dev/null") {
          const r = readUnseenScript(cmdStdin)
          if (r.content !== undefined && depth < 6) recurseWithSubs(r.content, env)
          else addLiveFailClosed()
        } else addLiveFailClosed()
        return
      }
      if (p && plausibleScriptArg(p)) {
        const r = readUnseenScript(p)
        if (r.content !== undefined && depth < 6) recurseWithSubs(r.content, env)
        else if (r.failClosed && liveGoalDirs().length) addLiveFailClosed()
      }
      return
    }
    if (name === "set") {
      for (let i = 0; i + 1 < args.length; i++) {
        if ((args[i] === "-o" || args[i] === "+o") && /^(?:glob_?dots|dotglob)$/i.test(args[i + 1]!)) dotGlob = args[i] === "-o"
      }
      const at = args.indexOf("--")
      if (at >= 0) {
        const vals = args.slice(at + 1)
        for (let k = 0; k < vals.length; k++) {
          const ex = expand(vals[k]!)
          vars.set(String(k + 1), ex.value === undefined ? { value: undefined, raw: ex.raw, unknown: true } : { value: ex.value, raw: ex.raw })
        }
        for (let k = vals.length + 1; k <= Math.max(9, vals.length + 1); k++) vars.set(String(k), { value: "", raw: "" })
      }
      return
    }
    if (name === "shift") {
      // T388 round 8: model shift and shift N over positional parameters; a bad count fails closed.
      const n = args[0] === undefined ? 1 : /^[0-9]+$/.test(args[0]!) ? Number(args[0]) : -1
      let maxK = 0
      for (const key of vars.keys()) if (/^[1-9][0-9]*$/.test(key)) maxK = Math.max(maxK, Number(key))
      if (n < 0) { for (let k = 1; k <= Math.max(9, maxK); k++) vars.set(String(k), { value: undefined, raw: "", unknown: true }) }
      else {
        for (let k = 1; k <= Math.max(9, maxK); k++) {
          const src = vars.get(String(k + n))
          vars.set(String(k), src ?? { value: "", raw: "" })
        }
      }
      return
    }
    if (name === "readarray" || name === "mapfile") {
      // T388 review: readarray/mapfile fills an array from lines; unknown input leaves the array unknown and fails closed on use.
      let k = 0
      while (k < args.length && args[k]!.startsWith("-") && args[k] !== "-") {
        const opt = args[k]!
        if (opt === "--") { k++; break }
        if (/^-[dOnsucC]$/.test(opt) || opt === "-u" || opt === "-d" || opt === "-n" || opt === "-O" || opt === "-s" || opt === "-c" || opt === "-C") { k += 2; continue }
        if (/^-[a-z]/.test(opt) && opt.length > 2) { k++; continue }
        k++
      }
      const arrName = args.slice(k).find((a) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(a)) ?? "MAPFILE"
      const input = cmdHereStrings[cmdHereStrings.length - 1]
      let elems: string[] | undefined
      if (input !== undefined) {
        const ex = expand(input)
        if (ex.value !== undefined) {
          elems = ex.value.split(/\r?\n/)
          if (elems.length && elems[elems.length - 1] === "") elems.pop()
        }
      } else if (cmdStdin === "/dev/null") elems = []
      if (elems !== undefined) vars.set(arrName, { value: elems[0] ?? "", raw: input ?? "", array: elems })
      else vars.set(arrName, { value: undefined, raw: "", unknown: true })
      return
    }
    if (name === "read") {
      let k = 0
      let arrayName: string | undefined
      while (k < args.length && args[k]!.startsWith("-") && args[k] !== "-") {
        const opt = args[k]!
        if (opt === "--") { k++; break }
        if (opt === "-a" && args[k + 1] !== undefined) { arrayName = args[k + 1]; k += 2; continue }
        if (opt.startsWith("-a") && opt.length > 2) { arrayName = opt.slice(2); k++; continue }
        if (/^-[dnNptui]$/.test(opt)) { k += 2; continue }
        k++
      }
      let names = args.slice(k).filter((a) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(a))
      if (arrayName) names = [arrayName]
      else if (!names.length) names = ["REPLY"]
      const input = cmdHereStrings[cmdHereStrings.length - 1]
      const ex = input !== undefined ? expand(input) : undefined
      const ifsVar = env.get("IFS")
      const ifs = ifsVar ? ifsVar.value : undefined
      if (input !== undefined && ex?.value === undefined) {
        for (const nm of names) vars.set(nm, { value: undefined, raw: "", unknown: true })
        return
      }
      if (input === undefined && cmdStdin !== undefined && cmdStdin !== "/dev/null") {
        // A file read: its contents are unknown unless it is a safely produced list; fail closed.
        for (const nm of names) vars.set(nm, { value: undefined, raw: "", unknown: true })
        return
      }
      if (input === undefined && cmdStdin === undefined) {
        for (const nm of names) vars.set(nm, { value: undefined, raw: "", unknown: true })
        return
      }
      const text = input !== undefined ? ex!.value! : ""
      const fields = splitReadFields(text, ifs, arrayName ? Number.MAX_SAFE_INTEGER : names.length)
      if (arrayName) {
        const vals = splitReadFields(text, ifs, Number.MAX_SAFE_INTEGER)
        vars.set(arrayName, { value: vals[0] ?? "", raw: input ?? "", array: vals })
        return
      }
      for (let n = 0; n < names.length; n++) {
        const nm = names[n]!
        const value = n === names.length - 1 ? fields[n] ?? text : fields[n] ?? ""
        vars.set(nm, { value, raw: input ?? "" })
      }
      return
    }
    if (name === "printf" && args[0] === "-v" && args[1]) {
      // printf -v (including %b/escape forms) is unresolvable for the guard.
      vars.set(args[1], { value: undefined, raw: args.slice(2).join(" "), unknown: true })
      return
    }
    // xargs only reads a previous command's output when that command is actually piped into it.
    const fed = prevOp === "|" ? piped : []
    const fedNarrowed = prevOp === "|" ? pipedNarrowed : false
    // Path producers for xargs: find, ls, and echo/printf's static arguments (printf -v writes a variable, not stdout).
    piped = name === "find" ? findStarts(args) : name === "ls" ? (args.filter((a) => !a.startsWith("-")).length ? args.filter((a) => !a.startsWith("-")) : ["."]) : name === "echo" ? args.filter((a) => !a.startsWith("-")) : name === "printf" ? args.filter((a) => !a.startsWith("-")) : []
    piped = piped.map((p) => { if (hasUnresolvedParamRef(p)) return p; const ex = expand(p); return ex.value ?? p })
    pipedNarrowed = false
    if (name === "cd" || name === "pushd") {
      const dir = args.find((a) => a === "-" || !a.startsWith("-"))
      let next: Dir
      if (dir === "-") next = previous
      else if (dir === undefined) {
        // Bare cd / cd -- (HOME) and option-only cd leave the cwd unknown; writes afterwards are unbounded.
        cwdUnknown = true
        next = { base: undefined, spell: "", outside: false }
      } else {
        if (controlDepth > 0) cwdUnknown = true
        next = enter(dir)
        // T388 round 8/9: a cd whose target carries an ANSI-C/escape/%b/%c spelling, a tainted variable (printf -v),
        // or an unreadable substitution leaves the cwd unknown; an ordinary unresolved dynamic cd keeps its
        // spelling-based judgment so existing safe cd substitutions stay allowed.
        const dirUnknownVar = [...dir.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*|[0-9]+)\}?/g)].some((m) => vars.get(m[1]!)?.unknown)
        if (next.base === undefined && !next.outside && (dirUnknownVar || (/[$`]/.test(next.spell) &&
          (/\$\(|`|\$'/.test(dir) || /\\(?:x|u|U|0?[0-7]{2,3}|c)/.test(dir) || /\b(?:echo|printf)\b[^)]*(?:-[A-Za-z]*e|%[bc])/.test(dir))))) cwdUnknown = true
      }
      if (name === "pushd") stack.push(here)
      previous = here
      here = next
      return
    }
    if (name === "popd") { previous = here; here = stack.pop() ?? { base: undefined, spell: "popd" }; return }
    // T360/T380 round 2: find -delete, or -exec of anything but a reader, removes what it finds: each start path, and a
    // parent of a store. Main's decision is the floor; the only allowance is a whole find expression of safe predicates
    // and read-only -exec calls. Store-matching or negated filters, maxdepth/mmin/newermt and unsafe execs fall through to main.
    if (name === "find") {
      const firstPred = args.findIndex((a) => /^[-(!\x01]/.test(a))
      const starts = findStarts(args)
      const expr = firstPred < 0 ? [] : args.slice(firstPred)
      if (!t380Mode) {
        // Main's find decision, unchanged (T380 extras live only in the enhanced pass).
        const runs = args.some((a, i) => a === "-delete" || (/^-(?:exec|execdir|ok|okdir)$/.test(a) && !READERS.test((args[i + 1] ?? "").split("/").pop()!)))
        const filtered = args.some((a) => /^-(?:name|iname|path|ipath|regex|iregex|empty|newer|mtime|size|user|group|perm)$/.test(a))
        if (runs && findExprUnresolved(expr)) { addLiveFailClosed(); return }
        if (runs) for (const start of findStarts(args)) write(start, 1, here, false, !filtered)
        return
      }
      const { nameHitsStore: findNameHitsStore, pathHitsStore: findPathHitsStore, regexHitsStore: findRegexHitsStore } = findMatchersFor()
      const safeAllowance = findExpressionSafe(expr, findNameHitsStore, findPathHitsStore)
      const filterSafety = findFilterExcludesStore(expr, findNameHitsStore, findPathHitsStore, findRegexHitsStore)
      piped = starts
      pipedNarrowed = filterSafety
      if (safeAllowance) return
      // Main's parser split the find at the escaped semicolon; use that prefix for main's floor, then inspect the whole
      // expression for T380's extra refusals (second -exec, trailing -delete, store-matching filters).
      const endAt = args.indexOf(FIND_EXEC_END)
      const mainArgs = endAt >= 0 ? args.slice(0, endAt) : args
      const mainRuns = mainArgs.some((a, i) => a === "-delete" || (/^-(?:exec|execdir|ok|okdir)$/.test(a) && !READERS.test((mainArgs[i + 1] ?? "").split("/").pop()!)))
      const mainFiltered = mainArgs.some((a) => /^-(?:name|iname|path|ipath|regex|iregex|empty|newer|mtime|size|user|group|perm)$/.test(a))
      const execSafeAt = (at: number): boolean => {
        const words: string[] = []
        let j = at + 1
        while (j < expr.length) {
          const a = expr[j]!
          if (a === FIND_EXEC_END) return findExecSafe(words)
          if (a === "+" && words.length > 0 && words[words.length - 1] === "{}") return findExecSafe(words)
          words.push(a)
          j++
        }
        return findExecSafe(words)
      }
      const destructive = expr.some((a, i) => a === "-delete" || (/^-(?:exec|execdir|ok|okdir)$/.test(a) && !execSafeAt(i)))
      if (destructive && findExprUnresolved(expr)) { addLiveFailClosed(); return }
      const extraRefuses = destructive && !filterSafety
      if (mainRuns || extraRefuses) for (const start of starts) write(start, 1, here, false, extraRefuses || (mainRuns && !mainFiltered))
      return
    }
    // xargs runs its command on what the pipe feeds it: find's start paths or ls's directories (other producers: a limit).
    // T380 round 2: a find whose pattern filter excludes store files narrows the feed; an unfiltered find reaches a parent store.
    if (name === "xargs") {
      let k = 0
      let replace: string | undefined
      while (k < args.length && args[k]!.startsWith("-")) {
        const opt = args[k]!
        if (opt === "-I" || opt === "-J") { replace = args[k + 1]; k += 2; continue }
        if (opt === "--replace" || opt === "-i") { replace = "{}"; k++; continue }
        if (opt.startsWith("-I") && opt.length > 2) { replace = opt.slice(2); k++; continue }
        if (opt.startsWith("-J") && opt.length > 2) { replace = opt.slice(2); k++; continue }
        if (opt.startsWith("--replace=")) { replace = opt.slice("--replace=".length); k++; continue }
        if (opt.startsWith("-i") && opt.length > 2) { replace = opt.slice(2); k++; continue }
        if (/^-[nLPdEsa]$/.test(opt)) { k += 2; continue }
        k++
      }
      const innerRaw = args[k] ?? ""
      const inner = innerRaw.split("/").pop() ?? ""
      const rest = args.slice(k + 1)
      const haveInput = fed.length > 0 || cmdHereStrings.length > 0
      const feed = fed.length ? fed : cmdHereStrings.map((h) => expand(h).value ?? h)
      // T388 round 8: `xargs ... bash /outside/script.sh` (a script FILE outside the project, not -c) is analyzed by the
      // ordinary script recursion (readUnseenScript), like a direct `bash /outside/script.sh`; it is not a blanket mutator.
      const safeScriptRunner =
        SHELLS.test(inner) &&
        !rest.some((a) => a === "-c" || /^-[A-Za-z]*c[A-Za-z]*$/.test(a)) &&
        rest.some((a) => {
          if (a.startsWith("-")) return false
          const v = (expand(a).value ?? "").trim()
          if (!(v.startsWith("/") && Boolean(rootAbs) && v !== rootAbs && !v.startsWith(`${rootAbs}/`))) return false
          // Only a script path written through a variable in this command's heredoc ($D/chk2.sh); a literal outside
          // script keeps the conservative fail-closed transform rule.
          return heredocScriptTargets.some((raw) => {
            if (!/[$`]/.test(raw)) return false
            const ex = expand(raw)
            return ((ex.value ?? ex.raw) ?? "").trim() === v
          })
        })
      const xargsMutates = commandMutates(inner, rest) && !safeScriptRunner
      const outsideBounded = feedBoundedOutsideStore(incomingFeed, cmdStdin)
      // T388 round 9: an outside-bounded feed never exempts an xargs command that itself names the store
      // (e.g. `... | xargs perl -e 'unlink ".cleo/goals/..."'`).
      const xargsTouchesStore = ((): boolean => {
        const text = [inner, ...rest].join(" ")
        if (/(?:^|[^\w.-])(?:\.opencode|\.cleo)(?:\/|$)/.test(text)) return true
        return goalsRel.some((d) => text.includes(d))
      })()
      const safeOutside = outsideBounded && !xargsTouchesStore
      const incomingFind = [...incomingFeed].reverse().find((s) => s.name === "find")
      let findFeedFiltered = false
      if (incomingFind) {
        const fa = incomingFind.args
        const fp = fa.findIndex((x) => /^[-(!\x01]/.test(x))
        const fexpr = fp < 0 ? [] : fa.slice(fp)
        try {
          const fm = findMatchersFor()
          findFeedFiltered = findFilterExcludesStore(fexpr, fm.nameHitsStore, fm.pathHitsStore, fm.regexHitsStore)
        } catch {}
      }
      // H1: a find/ls from a parent cwd that names the project folder resolves back into the project (even though cwd is outside).
      const producerStartsInProject = (): boolean => {
        if (!rootAbs || !here.base?.startsWith("/")) return false
        for (const s of incomingFeed) {
          if (s.name === "git") {
            const ci = s.args.indexOf("-C")
            const dir = ci >= 0 ? s.args[ci + 1] : undefined
            if (dir) {
              const abs = wordAbsPath(dir, here)
              if (abs && (abs === rootAbs || abs.startsWith(`${rootAbs}/`) || rootAbs.startsWith(`${abs}/`))) return true
            }
            continue
          }
          if (s.name !== "find" && s.name !== "ls") continue
          const starts = s.name === "find" ? findStarts(s.args) : (s.args.filter((a) => !a.startsWith("-")).length ? s.args.filter((a) => !a.startsWith("-")) : ["."])
          for (const raw of starts) {
            const ex = expand(raw)
            if (ex.value === undefined && /[$`]/.test(raw)) return true
            const v = ex.value ?? raw
            if (v.startsWith("/")) continue
            const abs = canonicalAbs(join(here.base, v))
            if (abs === rootAbs || abs.startsWith(`${rootAbs}/`)) return true
          }
        }
        return false
      }
      if (inner && !READERS.test(inner)) {
        // Any '..' or store name in the -I/--replace template is unbounded, even when the replacement value itself is safe.
        if (xargsMutates && replace && rest.some((a) => a.includes(replace!) && (/(?:^|\/)\.\.(?:\/|$)/.test(a) || /(?:^|[^\w.-])\.(?:opencode|cleo)(?:\/|$)/.test(a)))) {
          addLiveFailClosed()
          return
        }
        // T388 re-review (d): a transform (tr/base64/rev/printf) feeding a mutating xargs is untrusted unless the
        // upstream analysis proved a bounded non-store source (e.g. printf '%s\n' src/file).
        if (xargsMutates && incomingFeed.some((s) => transformStage(s.name)) && feedCouldNameStore(incomingFeed, cmdStdin) && !safeOutside) {
          addLiveFailClosed()
          return
        }
        if (!haveInput && xargsMutates && feedCouldNameStore(incomingFeed, cmdStdin) && !safeOutside) {
          // With -I, substitute a store path for the placeholder: allow when it only feeds reads or a destination outside the root.
          let safeDestination = false
          if (replace && rest.some((a) => a.includes(replace))) {
            const sentinel = liveGoalDirs()[0] ?? ".opencode/goals"
            const trialCommand = [innerRaw, ...rest.map((a) => a.split(replace).join(sentinel))].map(shellQuoteWord).join(" ")
            const trial = resolvedWriteTargets(trialCommand, goalsRel, currentCwdText(), archives, depth + 1, rootAbs ?? projectRoot, env, t380Mode)
            if (!trial.length) safeDestination = true
          }
          if (!safeDestination) {
            if (producerStartsInProject()) for (const dir of liveGoalDirs()) found.add(dir)
            else addLiveFailClosed()
            return
          }
        }
        if (haveInput) {
          // A read-only find (-maxdepth/-name/-newermt, no -delete/-exec/-fprint) does not write the paths xargs feeds it.
          const findSafe = inner === "find" && !rest.some((a) => /^-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)\b/.test(a))
          const feedUnsafe = feed.some((p) => !wordBoundedOutside(p) && (pathCanNameStore(p) || pathIsUnbounded(p)))
          if (!findSafe && xargsMutates && !fedNarrowed && !findFeedFiltered && !safeOutside && (feedUnsafe || feedCouldNameStore(incomingFeed, cmdStdin))) {
            // A producer resolving into the project from a parent cwd must still be refused even though cwdReachesProject is false.
            const feedInProject = feed.some((p) => {
              const v = expand(p).value ?? p
              return Boolean(rootAbs && v.startsWith("/") && (v === rootAbs || v.startsWith(`${rootAbs}/`) || rootAbs.startsWith(`${v}/`)))
            })
            if (cwdReachesProject() || producerStartsInProject() || feedInProject) for (const dir of liveGoalDirs()) found.add(dir)
          }
          if (!findSafe) for (const p of feed) {
            if (t380Mode && fedNarrowed && REMOVERS.test(inner)) continue
            // T388 round 8: a feed word proven outside the project (whole var from an outside-bounded producer) is not unbounded.
            if (wordBoundedOutside(p)) continue
            write(p, 1, here, false, t380Mode ? !fedNarrowed : false)
          }
        }
        const sample = REMOVERS.test(inner) ? "" : (feed[0] ?? "")
        const replaced = rest.map((a) => (replace ? a.split(replace).join(sample) : a))
        const cmdWords = [innerRaw, ...replaced]
        if (!replace && sample) cmdWords.push(sample)
        recurseText(cmdWords.map(shellQuoteWord).join(" "), env)
      }
      return
    }
    // T388 re-review (c): GNU parallel (and its sem alias) runs its command over pipeline/stdin input, ::: inline args or :::: / -a input files like xargs.
    if (name === "parallel" || name === "sem") {
      let i = 0
      let replace: string | undefined
      const inputFiles: string[] = []
      const valueOpts = new Set(["-j", "--jobs", "-n", "--max-args", "-L", "--max-lines", "--colsep", "-C", "--sshlogin", "-S", "--sshloginfile", "--delay", "--joblog", "--results", "--tagstring", "-P", "--max-procs", "--timeout", "--retries", "--load", "--id", "--joblog", "--results"])
      while (i < args.length) {
        const a = args[i]!
        if (a === ":::" || a === "::::") break
        if (a === "--") { i++; break }
        if (a === "-I" || a === "--replace") { replace = args[i + 1]; i += 2; continue }
        if (a.startsWith("-I") && a.length > 2) { replace = a.slice(2); i++; continue }
        if (a.startsWith("--replace=")) { replace = a.slice("--replace=".length); i++; continue }
        if (a === "-a" || a === "--arg-file") { if (args[i + 1] !== undefined) inputFiles.push(args[i + 1]!); i += 2; continue }
        if (a.startsWith("--arg-file=")) { inputFiles.push(a.slice("--arg-file=".length)); i++; continue }
        if (a.startsWith("-") && a !== "-") {
          if (!a.includes("=") && valueOpts.has(a)) { i += 2; continue }
          i++
          continue
        }
        break
      }
      const cmdWords: string[] = []
      const inlineArgs: string[] = []
      for (; i < args.length; i++) {
        const a = args[i]!
        if (a === ":::") { inlineArgs.push(...args.slice(i + 1)); break }
        if (a === "::::") { inputFiles.push(...args.slice(i + 1)); break }
        if (a === "-a" || a === "--arg-file") { if (args[i + 1] !== undefined) inputFiles.push(args[i + 1]!); i++; continue }
        if (a.startsWith("--arg-file=")) { inputFiles.push(a.slice("--arg-file=".length)); continue }
        if (a === "-I" || a === "--replace") { replace = args[i + 1]; i++; continue }
        if (a.startsWith("-I") && a.length > 2) { replace = a.slice(2); continue }
        if (a.startsWith("--replace=")) { replace = a.slice("--replace=".length); continue }
        cmdWords.push(a)
      }
      const innerRaw = cmdWords[0] ?? ""
      const inner = innerRaw.split("/").pop() ?? ""
      const rest = cmdWords.slice(1)
      const mutates = commandMutates(inner, rest)
      const hasStdinFeed = cmdStdin !== undefined || incomingFeed.length > 0
      if (!inner) {
        if (hasStdinFeed && feedCouldNameStore(incomingFeed, cmdStdin)) addLiveFailClosed()
        return
      }
      if (inner && !READERS.test(inner)) {
        if (hasStdinFeed && mutates && feedCouldNameStore(incomingFeed, cmdStdin)) {
          let safeDestination = false
          if (replace && rest.some((a) => a.includes(replace))) {
            const sentinel = liveGoalDirs()[0] ?? ".opencode/goals"
            const trialCommand = [innerRaw, ...rest.map((a) => a.split(replace).join(sentinel))].map(shellQuoteWord).join(" ")
            const trial = resolvedWriteTargets(trialCommand, goalsRel, currentCwdText(), archives, depth + 1, rootAbs ?? projectRoot, env, t380Mode)
            if (!trial.length) safeDestination = true
          }
          if (!safeDestination) { addLiveFailClosed(); return }
        }
        if (inputFiles.length && mutates) {
          for (const f of inputFiles) {
            const ex = expand(f).value ?? f
            if (f === "/dev/null" || safeProducedFiles.has(f) || safeProducedFiles.has(ex)) continue
            addLiveFailClosed()
            return
          }
        }
        if (inlineArgs.length) {
          for (const arg of inlineArgs) {
            if (substitutionContentsOfWord(arg).some(substitutionContentCouldNameStore)) { addLiveFailClosed(); return }
            if (mutates) {
              const words = replace && rest.some((a) => a.includes(replace))
                ? [innerRaw, ...rest.map((a) => (a.includes(replace) ? a.split(replace).join(arg) : a))]
                : [...cmdWords, arg]
              recurseText(words.map(shellQuoteWord).join(" "), env)
            }
          }
        } else if (rest.length || mutates) {
          recurseText(cmdWords.map(shellQuoteWord).join(" "), env)
        }
      }
      return
    }
    // T388 re-review (c): fd -x / -X runs its command over found paths (default search path is .).
    if (name === "fd" || name === "fdfind") {
      let i = 0
      let innerWords: string[] | undefined
      const positionals: string[] = []
      const valueOpts = new Set(["-t", "--type", "-e", "--extension", "-E", "--exclude", "-d", "--max-depth", "--min-depth", "--exact-depth", "-S", "--size", "--changed-within", "--changed-before", "-o", "--owner", "--mode", "-c", "--color", "-j", "--threads", "--max-results", "--max-buffer-time", "--max-buffer-size", "-K", "--batch-size"])
      while (i < args.length) {
        const a = args[i]!
        if (a === "--") { positionals.push(...args.slice(i + 1)); break }
        if (a === "-x" || a === "--exec" || a === "-X" || a === "--exec-batch") { innerWords = args.slice(i + 1); break }
        if (a.startsWith("-") && !a.startsWith("--") && a.length > 2 && /[xX]/.test(a.slice(1))) {
          const at = a.slice(1).search(/[xX]/)
          const attached = a.slice(at + 2)
          innerWords = [...(attached ? [attached] : []), ...args.slice(i + 1)]
          break
        }
        if (a.startsWith("-") && a !== "-") {
          if (valueOpts.has(a)) { i += 2; continue }
          i++
          continue
        }
        positionals.push(a)
        i++
      }
      if (innerWords && innerWords.length) {
        const innerRaw = innerWords[0]!
        const inner = innerRaw.split("/").pop() ?? ""
        const rest = innerWords.slice(1)
        if (inner && !READERS.test(inner)) {
          const paths = positionals.length > 1 ? positionals.slice(1) : ["."]
          if (commandMutates(inner, rest) && paths.some(pathCanNameStore)) { addLiveFailClosed(); return }
          recurseText(innerWords.map(shellQuoteWord).join(" "), env)
        }
      }
      return
    }
    // T363: bash -c / sh -c strings are checked like the outer command; T388 shells run here-strings and script files too.
    if (SHELLS.test(name)) {
      let hasC = false
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!
        if (/^-[A-Za-z]*c[A-Za-z]*$/.test(a) && args[i + 1] !== undefined && depth < 4) {
          hasC = true
          // T388 review: sh -c '...' _ path passes $0 = _ and $1, $2 ... = path...
          const child = new VarOverlay(env)
          const positional = args.slice(i + 2)
          for (let p = 0; p < positional.length; p++) {
            const raw = positional[p]!
            const ex = expand(raw)
            child.set(String(p), ex.value === undefined ? { value: undefined, raw: ex.raw, unknown: true } : { value: ex.value, raw: ex.raw })
          }
          recurseWithSubs(args[i + 1]!, child)
        }
      }
      if (!hasC) {
        let scriptArg: string | undefined
        let scriptAt = -1
        let syntaxOnly = false
        for (let i = 0; i < args.length; i++) {
          const a = args[i]!
          if (a === "--") { scriptArg = args[i + 1]; scriptAt = i + 1; break }
          if (a.startsWith("-")) {
            if (/^-[A-Za-z]*n[A-Za-z]*$/.test(a)) syntaxOnly = true
            if (/^-(?:o|O|\+O)$/.test(a)) { i++; continue }
            continue
          }
          scriptArg = a
          scriptAt = i
          break
        }
        const scriptVars = (): VarOverlay => {
          const child = new VarOverlay(env)
          if (scriptArg !== undefined) {
            const ex = expand(scriptArg)
            child.set("0", ex.value === undefined ? { value: undefined, raw: ex.raw, unknown: true } : { value: ex.value, raw: scriptArg })
          }
          if (scriptAt >= 0) {
            const extra = args.slice(scriptAt + 1)
            for (let p = 0; p < extra.length; p++) {
              const raw = extra[p]!
              const ex = expand(raw)
              child.set(String(p + 1), ex.value === undefined ? { value: undefined, raw: ex.raw, unknown: true } : { value: ex.value, raw: ex.raw })
            }
            // Positional parameters past the supplied arguments are unset (empty) in the child shell.
            for (let p = extra.length + 1; p <= Math.max(9, extra.length + 1); p++) child.set(String(p), { value: "", raw: "" })
          }
          return child
        }
        if (args.some((a) => a.includes("\x05"))) { addLiveFailClosed(); return }
        if (scriptArg && !syntaxOnly && plausibleScriptArg(scriptArg)) {
          const r = readUnseenScript(scriptArg)
          if (r.content !== undefined && depth < 6) recurseWithSubs(r.content, scriptVars())
          else if (r.failClosed && liveGoalDirs().length) addLiveFailClosed()
        } else if (cmdHereStrings.length) {
          for (const h of cmdHereStrings) {
            const ex = expand(h)
            recurseWithSubs(ex.value ?? h, env)
          }
        } else if (incomingFeed.length) {
          // T388 re-review (d): a shell reading a pipeline is executing unseen script text; fail closed.
          addLiveFailClosed()
        } else if (cmdStdin !== undefined && cmdStdin !== "/dev/null") {
          // bash < file / cat file | bash: read a static script file when known, otherwise fail closed.
          if (/^(?:-$|\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)$/.test(cmdStdin)) addLiveFailClosed()
          else {
            // A heredoc just written to this file in the same command is read by the heredoc handling already.
            const escaped = cmdStdin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
            const heredocFed = new RegExp(`(?:>>?|\\btee\\s+(?:-a\\s+)?)\\s*['"]?${escaped}['"]?(?![\\w.-])[^\\n]*<<`).test(command)
            const r = readUnseenScript(cmdStdin)
            if (r.content !== undefined && depth < 6) recurseWithSubs(r.content, env)
            else if ((r.failClosed || liveGoalDirs().length) && !heredocFed) addLiveFailClosed()
          }
        }
      }
      return
    }
    // git checkout, restore, rm and mv of a store path (or a parent) rewrite or remove it; T363: clean and stash -u reach an
    // untracked goal store under the working tree, resolved against git's own cwd after -C.
    if (name === "git") {
      let i = 0
      let gitHere: Dir = here
      while (i < args.length) {
        const a = args[i]!
        if (a === "--") { i++; break }
        if (a === "-C" && args[i + 1] !== undefined) { gitHere = enterFrom(gitHere, args[i + 1]); i += 2; continue }
        if (a.startsWith("-C") && a.length > 2) { gitHere = enterFrom(gitHere, a.slice(2)); i++; continue }
        if (["-c", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(a)) { i += 2; continue }
        if (a.startsWith("--git-dir=") || a.startsWith("--work-tree=") || a.startsWith("--namespace=") || a.startsWith("--config-env=")) { i++; continue }
        if (a.startsWith("-")) { i++; continue }
        break
      }
      const sub = args[i]
      const rest = args.slice(i + 1)
      if (sub === "clean") {
        let force = false
        let dry = false
        let afterDash = false
        const paths: string[] = []
        const excludes: string[] = []
        for (let j = 0; j < rest.length; j++) {
          const a = rest[j]!
          if (afterDash) { paths.push(a); continue }
          if (a === "--") { afterDash = true; continue }
          if (a.startsWith("--")) {
            const eq = a.indexOf("=")
            const long = eq >= 0 ? a.slice(0, eq) : a
            if (long === "--exclude") {
              const val = eq >= 0 ? a.slice(eq + 1) : (rest[++j] ?? "")
              if (val) excludes.push(val)
              continue
            }
            if (long === "--force") force = true
            else if (long === "--dry-run") dry = true
            continue
          }
          if (a.startsWith("-") && a.length > 1) {
            for (let c = 1; c < a.length; c++) {
              const ch = a[c]!
              if (ch === "e") {
                const val = c === a.length - 1 ? (rest[++j] ?? "") : a.slice(c + 1)
                if (val) excludes.push(val)
                break
              }
              if (ch === "f") force = true
              else if (ch === "n") dry = true
            }
            continue
          }
          paths.push(a)
        }
        if (force && !dry && !gitHere.outside) {
          const specs = paths.map(parseGitPathspec)
          const positives = specs.filter((ps) => !ps.exclude)
          const negatives = specs.filter((ps) => ps.exclude)
          const excludedStore = (dir: string) => sparedByExcludes(dir, excludes) || negatives.some((ps) => pathspecSparesStore(ps, gitHere, dir))
          // A store spared by -e or an excluding pathspec (or absent under a real root) is not a target.
          const cleanStores = () => {
            for (const dir of existingLiveStores()) if (!excludedStore(dir)) found.add(dir)
          }
          // From one directory below: the stores that directory reaches (the store itself/inside, or a parent of one).
          const cleanFrom = (rel: string) => {
            if (rel === "." || rel === "") { cleanStores(); return }
            for (const dir of existingLiveStores()) {
              if (excludedStore(dir)) continue
              const at = relation(rel, dir)
              if (at === "in") found.add(rel === dir || rel.startsWith(`${dir}/`) ? rel : dir)
              else if (at === "above") found.add(dir)
            }
          }
          const filterExcluded = (before: Set<string>) => {
            for (const path of [...found]) {
              if (before.has(path)) continue
              if (existingLiveStores().some((dir) => excludedStore(dir) && (path === dir || path.startsWith(`${dir}/`)))) found.delete(path)
            }
          }
          if (specs.length && positives.length === 0) {
            // Exclude-only pathspecs mean the whole tree minus the exclusions; it reaches the stores unless an
            // exclusion covers them.
            if (stashCoversProject(gitHere)) cleanStores()
            return
          }
          if (positives.length) {
            for (const ps of positives) {
              if (isPlainPathspec(ps)) {
                const before = new Set(found)
                write(ps.pattern, 2, gitHere, true)
                filterExcluded(before)
              } else {
                for (const dir of existingLiveStores()) {
                  if (!excludedStore(dir) && pathspecMatchesStore(ps, gitHere, dir)) found.add(dir)
                }
              }
            }
            return
          }
          const base = gitHere.base
          if (base === undefined) { cleanStores(); return }
          if (!base.startsWith("/")) { cleanFrom(base === "" ? "." : tidy(base)); return }
          const absBase = canonicalAbs(base)
          if (!rootAbs) return
          if (absBase === rootAbs) { cleanStores(); return }
          if (absBase.startsWith(`${rootAbs}/`)) { cleanFrom(absBase.slice(rootAbs.length + 1)); return }
          // git clean from a folder containing the project (an ancestor): only a git repository covering the project
          // cleans it; a non-repo ancestor such as /tmp is not this project's repository.
          const ancestor = absBase === "/" || rootAbs.startsWith(`${absBase}/`)
          if (ancestor && projectRepo && repoRootOf(absBase) === projectRepo) cleanStores()
        }
        return
      }
      if (sub === "stash") {
        const actions = new Set(["push", "save", "list", "show", "drop", "pop", "apply", "branch", "clear", "create", "store", "export", "import"])
        let action: string | undefined
        let untracked = false
        let afterDash = false
        const positionals: string[] = []
        for (let j = 0; j < rest.length; j++) {
          const a = rest[j]!
          if (afterDash) { positionals.push(a); continue }
          if (a === "--") { afterDash = true; continue }
          if (a.startsWith("--")) {
            const eq = a.indexOf("=")
            const long = eq >= 0 ? a.slice(0, eq) : a
            if (long === "--message" || long === "--pathspec-from-file") { if (eq < 0) j++; continue }
            if (long === "--include-untracked" || long === "--all") untracked = true
            continue
          }
          if (a.startsWith("-") && a.length > 1) {
            for (let c = 1; c < a.length; c++) {
              const ch = a[c]!
              if (ch === "m") { if (c === a.length - 1) j++; break }
              if (ch === "u" || ch === "a") untracked = true
            }
            continue
          }
          if (action === undefined && actions.has(a)) { action = a; continue }
          positionals.push(a)
        }
        action ??= "push"
        if ((action === "push" || action === "save") && untracked && !gitHere.outside) {
          const specs = action === "push" ? positionals.map(parseGitPathspec) : []
          const positives = specs.filter((ps) => !ps.exclude)
          const negatives = specs.filter((ps) => ps.exclude)
          const excludedStore = (dir: string) => negatives.some((ps) => pathspecSparesStore(ps, gitHere, dir))
          const addStores = () => {
            for (const dir of existingLiveStores()) if (!excludedStore(dir)) found.add(dir)
          }
          if (action === "push" && specs.length) {
            if (!positives.length) {
              // Exclude-only pathspecs: the whole tree minus the exclusions.
              if (stashCoversProject(gitHere)) addStores()
            } else {
              for (const ps of positives) {
                if (isPlainPathspec(ps)) {
                  const before = new Set(found)
                  write(ps.pattern, 2, gitHere, true)
                  for (const path of [...found]) {
                    if (before.has(path)) continue
                    if (existingLiveStores().some((dir) => excludedStore(dir) && (path === dir || path.startsWith(`${dir}/`)))) found.delete(path)
                  }
                } else {
                  for (const dir of existingLiveStores()) {
                    if (!excludedStore(dir) && pathspecMatchesStore(ps, gitHere, dir)) found.add(dir)
                  }
                }
              }
            }
          } else if (stashCoversProject(gitHere)) addStores()
        }
        return
      }
      if (/^(?:checkout|restore|rm|mv)$/.test(sub ?? "")) {
        // T388 review: index-only git rm/restore (--cached/--staged without --worktree) does not touch the store files.
        const cached = rest.some((a) => a === "--cached" || a === "--staged")
        const worktree = rest.some((a) => a === "--worktree" || a === "-W")
        const indexOnly = (sub === "rm" && cached) || (sub === "restore" && cached && !worktree)
        const detach = sub === "checkout" && rest.some((a) => a === "--detach" || a === "-d")
        let pathsOnly = false
        if (!indexOnly) for (let j = 0; j < rest.length; j++) {
          const a = rest[j]!
          if (a === "--") { pathsOnly = true; continue }
          if (a.startsWith("-")) {
            if ((a === "-b" || a === "-B" || a === "--orphan" || a === "--conflict" || a === "--pathspec-from-file") && rest[j + 1] !== undefined) j++
            continue
          }
          // git checkout --detach <commit> names a commit, not a worktree path to rewrite.
          if (detach && !pathsOnly) continue
          write(a, 1, gitHere)
        }
      }
      return
    }
    const operands = args.filter((a) => !a.startsWith("-"))
    const reach = REMOVERS.test(name) ? 2 : /^(?:chmod|chown)$/.test(name) && args.some((a) => /^-[A-Za-z]*R/.test(a)) ? 1 : 0
    if (name === "sed" || name === "gsed" || name === "perl") {
      // Resolve the script arguments (-e/-f, or the first positional operand for sed) before treating the rest as files.
      let inPlace = false
      let explicitScript = false
      let positionalSeen = false
      const files: string[] = []
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!
        if (a === "--") { files.push(...args.slice(i + 1).filter((p) => p !== "")); break }
        if (a === "") continue
        if (a.startsWith("--")) {
          if (a.startsWith("--in-place")) inPlace = true
          if (a === "--expression" || a === "--file") { explicitScript = true; i++ }
          else if (a.startsWith("--expression=") || a.startsWith("--file=")) explicitScript = true
          continue
        }
        if (a.startsWith("-") && a !== "-") {
          // After perl's -e/-E/-f script, remaining dash words are the script's @ARGV (e.g. -localPlaceFile), not perl options.
          if (name === "perl" && explicitScript) { positionalSeen = true; files.push(a); continue }
          const flags = a.slice(1)
          if (flags.includes("i")) inPlace = true
          const ef = flags.search(/[ef]/)
          if (ef >= 0) {
            explicitScript = true
            if (!flags.slice(ef + 1)) i++
          }
          continue
        }
        if (name !== "perl" && !explicitScript && !positionalSeen) { positionalSeen = true; continue }
        positionalSeen = true
        files.push(a)
      }
      if (inPlace) for (const p of files) write(p)
      return
    }
    if (!WRITERS.test(name)) return
    if (name === "dd") { for (const a of args) if (a.startsWith("of=")) write(a.slice(3)); return }
    // -t DIR (also -tDIR, -vt DIR, --target-directory=DIR) names the destination of cp, mv, install and ln (rsync's -t keeps times).
    let target = false
    const destinations: string[] = []
    if (/^(?:cp|mv|install|ln)$/.test(name)) for (let i = 0; i < args.length; i++) {
      const a = args[i]!
      if (/^-[A-Za-z]*t$/.test(a) && args[i + 1] !== undefined) { destinations.push(args[i + 1]!); write(args[i + 1]!); target = true }
      else if (/^-t./.test(a)) { destinations.push(a.slice(2)); write(a.slice(2)); target = true }
      else if (a.startsWith("--target-directory=")) { const dest = a.slice("--target-directory=".length); destinations.push(dest); write(dest); target = true }
    }
    if (name === "mv") {
      // T363 round 4: a move removes its sources but only writes into its destination directory; `mv file ..` and
      // `mv dist ../` move into the parent and do not touch the store.
      if (target) {
        for (const p of operands) if (!destinations.includes(p)) write(p, 2, here, false, false, true)
      } else {
        for (const p of operands.slice(0, -1)) write(p, 2, here, false, false, true)
        if (operands.length) write(operands[operands.length - 1]!, 0)
      }
      return
    }
    // cp/install/rsync read their sources and write only the destination; ln creates the destination link and only reads its source.
    if (name === "cp" || name === "install" || name === "rsync" || name === "ln") {
      if (!target && operands.length > 1) write(operands[operands.length - 1]!)
      // A symlink created in this command makes later writes through its link name unbounded when its target can reach the
      // project; an unresolved target stays in the map with "" and fails closed.
      if (name === "ln" && args.some((a) => a === "--symbolic" || a.startsWith("--symbolic=") || /^-[A-Za-z]*s/.test(a))) {
        let destWord: string | undefined
        let srcWord: string | undefined
        if (target && destinations.length) {
          const destDir = destinations[destinations.length - 1]!
          const srcOperands = operands.filter((p) => !destinations.includes(p))
          const src = srcOperands[srcOperands.length - 1]
          if (src) {
            srcWord = src
            destWord = `${destDir.replace(/\/+$/, "")}/${src.split("/").pop()}`
          }
        } else if (!target && operands.length > 1) {
          srcWord = operands[operands.length - 2]
          destWord = operands[operands.length - 1]
        }
        if (destWord) {
          const abs = wordAbsPath(destWord, here)
          if (abs) {
            let targetAbs = ""
            if (srcWord) {
              let v = expand(srcWord).value
              if (v === undefined) {
                const rk = resolveKnownVars(srcWord)
                if (!/[$`]/.test(rk)) v = rk
              }
              // T388 round 10: resolve a relative target against the link's directory; a target resolving outside the
              // project (or any unresolved/../outside relative target) stays "" and fails closed when a later write
              // walks this link, including after a cd with a relative link name.
              if (v !== undefined && !/[$`]/.test(v)) {
                const resolved = v.startsWith("/") ? canonicalAbs(v) : canonicalAbs(join(dirname(abs), v))
                if (v.startsWith("/")) targetAbs = resolved
                else if (rootAbs && (resolved === rootAbs || resolved.startsWith(`${rootAbs}/`))) targetAbs = resolved
                else targetAbs = ""
              }
            }
            createdLinks.set(abs, targetAbs)
          }
        }
      }
      return
    }
    const linkSelfSafe = name === "rm" || name === "rmdir" || name === "unlink"
    for (const p of operands) write(p, reach, here, false, false, linkSelfSafe)
  }
  // A ( ) subshell's cd ends with it.
  const saved: Dir[][] = []
  let atCommandStart = true
  const nextCommandWord = (from: number): string | undefined => {
    for (let j = from; j < words.length; j++) {
      const t = words[j]!
      if (t === "(" || t === ")") return t
      if (OPERATORS.has(t) || REDIRECTS.test(t) || t === "<" || t === "<<<" || t === "<<" || t === "<&") continue
      if (NAME_KEYWORDS.test(t) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) continue
      return t
    }
    return undefined
  }
  // Whether the command after || is (or is a block that contains, as a command) exit/return: then continuing implies cd succeeded.
  const rhsExits = (from: number): boolean => {
    let depth = 0
    let atStart = true
    for (let j = from; j < words.length; j++) {
      const t = words[j]!
      if (t === "(" || t === "{") { depth++; atStart = true; continue }
      if (t === ")" || t === "}") { if (depth === 0) return false; depth--; if (depth === 0) return false; atStart = false; continue }
      if (OPERATORS.has(t)) {
        if (depth === 0) return false
        atStart = true
        continue
      }
      if (t === "<" || t === ">" || t === ">>" || t === "<<<" || t === "<<" || REDIRECTS.test(t)) continue
      if (atStart && (t === "exit" || t === "return")) return true
      if (NAME_KEYWORDS.test(t)) continue
      atStart = false
    }
    return false
  }
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!
    if (OPERATORS.has(w)) {
      // T371: keep the producer's paths across a following xargs even when the separator touches the previous word
      // (`find ... \)|xargs rm`, `\);&xargs rm`); another command's flush clears them when it is not find or ls.
      flush()
      prevOp = w
      if (w === "(") saved.push([here, previous, ...stack])
      else if (w === ")" && saved.length) { const [h, p, ...s] = saved.pop()!; here = h!; previous = p!; stack.splice(0, stack.length, ...s) }
      // A cd on either side of || is conditional unless the right side exits (cd X || exit 1 keeps X on continuation).
      if (w === "||") {
        const next = nextCommandWord(i + 1)
        const guardedExit = next === "exit" || next === "return" || (lastFlushedWasCd && rhsExits(i + 1))
        if (lastFlushedWasCd && !guardedExit) cwdUnknown = true
        if (!lastFlushedWasCd && (next === "cd" || next === "pushd")) cwdUnknown = true
      }
      atCommandStart = true
      continue
    }
    if ((w === "<" || w === ">") && words[i + 1] === "(") {
      let d = 0
      let j = i + 1
      for (; j < words.length; j++) {
        if (words[j] === "(") d++
        else if (words[j] === ")" && --d === 0) break
      }
      // A process substitution is an operand for the command (source <(...), bash <(...)); mark it as unseen.
      if (w === "<") cmd.push("\x05")
      i = j
      continue
    }
    if (REDIRECTS.test(w)) {
      const t = words[i + 1]
      if (t !== undefined && !OPERATORS.has(t)) {
        write(t)
        if (w === ">" || w === ">>" || w === ">|" || w === "&>" || w === "&>>") cmdOutputs.push(t)
        i++
      }
      continue
    }
    if (w === "<<<") { const t = words[i + 1]; if (t !== undefined) { hereStrings.push(t); i++ }; continue }
    if (w === "<") { const t = words[i + 1]; if (t !== undefined) { stdinFile = t; i++ }; continue }
    if (w === "<<" || w === "<&") { i++; continue }
    if (atCommandStart) {
      if (w === "for" || w === "select" || NAME_KEYWORDS.test(w)) {
        if (w === "if" || w === "while" || w === "until" || w === "case" || w === "for" || w === "select") controlDepth++
        else if (w === "fi" || w === "done" || w === "esac") controlDepth = Math.max(0, controlDepth - 1)
        // Closing headers and loop headers are followed by syntax words, not a command keyword to count.
        if (w === "fi" || w === "done" || w === "esac" || w === "for" || w === "select" || w === "case") atCommandStart = false
      } else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || /^(?:export|local|readonly|declare|typeset)$/.test(w)) {
        // Assignments and declaration keywords keep the command-start position for the following word.
      } else {
        atCommandStart = false
      }
    }
    cmd.push(w)
  }
  flush()
  // Re-check defined function bodies with variables assigned during this command (call-site variables inlined earlier).
  for (const body of shellPre.bodies) if (/\$\{?[A-Za-z_]/.test(body)) recurseWithSubs(body, vars, 2)
  // A heredoc fed straight to a shell is script text; parse its body (not heredocs written to files or notes).
  for (const body of shellHeredocBodies(command)) if (depth < 6) recurseWithSubs(body, vars)
  return [...found]
}
