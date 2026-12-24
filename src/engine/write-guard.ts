// The run-state write guard's pure path readers: which goal-folder paths a tool call writes.
import { basename, join, normalize } from "node:path"
import { NAME_KEYWORDS, shellWords } from "../server/host-guard"
import { LEGACY_GOALS_REL } from "./store-root"

export function targetPaths(tool: string, input: any, goalsRel: readonly string[], engineFiles: readonly string[] = [], archives: readonly string[] = []): string[] {
  if (!input || typeof input !== "object") return []
  if ((tool === "edit" || tool === "write") && typeof input.path === "string") return [input.path]
  if (tool === "patch" && typeof input.patchText === "string") return [...input.patchText.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1]!.trim())
  if ((tool === "shell" || tool === "bash" || tool === "execute") && typeof input.command === "string") return shellWriteTargets(input.command, goalsRel, engineFiles, typeof input.workdir === "string" ? input.workdir : "", archives)
  return []
}

/**
 * A shell command is another write path into a live goal folder. Reads stay allowed: only a write-shaped use counts (redirect, tee,
 * in-place edit, mv/cp/rm, truncating fd, inline interpreter). `goalsRel` names every store covered, active and legacy. `archives`
 * (T247), among them, are guarded for writes alone: a cp out of one is a read, so only a cp into it counts.
 */
export function shellWriteTargets(input: string, goalsRel: readonly string[] = [LEGACY_GOALS_REL], engineFiles: readonly string[] = [], cwd = "", archives: readonly string[] = []): string[] {
  // T360: comments and a note's heredoc body are text, not commands; a body fed to an interpreter or a shell is still read.
  const command = withoutText(input, true)
  const found = new Set<string>()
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
      new RegExp(`\\b(?:python3?|node|bun|deno|ruby|perl|php)\\b[\\s\\S]*(?:\\.write\\(|open\\([^)]*['"][wa]|writeFile|appendFile|createWriteStream|unlink|remove|rename|>>?)[\\s\\S]*${name}(?![\\w.-])`),
      new RegExp(`\\b(?:python3?|node|bun|deno|ruby|perl|php)\\b[\\s\\S]*${name}(?![\\w.-])[\\s\\S]*?(?:\\.write\\(|open\\([^)]*['"][wa]|writeFile|appendFile|createWriteStream|unlink|remove|rename)`),
    ]
    if (writeish.some((pattern) => pattern.test(command))) found.add(file)
  }
  for (const dir of new Set(goalsRel)) {
    const marker = new RegExp(`${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\/`, "g")
    for (const match of command.matchAll(marker)) {
      const rest = command.slice(match.index! + match[0].length)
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
        new RegExp(`\\b(?:python3?|node|bun|deno|ruby|perl|php)\\b[\s\S]*${escaped}[\s\S]*?(?:\\.write\\(|open\\([^)]*['\"][wa]|writeFile|appendFile|createWriteStream|>>?)`),
        new RegExp(`\\b(?:python3?|node|bun|deno|ruby|perl|php)\\b[\s\S]*?(?:\\.write\\(|open\\([^)]*['\"][wa]|writeFile|appendFile|createWriteStream)[\s\S]*${escaped}`),
        // open('<path>', 'w') and friends put the write beside the path itself.
        // A bare open('<path>') is a READ; only a write call or an explicit
        // write mode counts (the sibling pattern below covers the mode).
        new RegExp(`(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|truncate)\\(\\s*['\"]${escaped}['\"]`),
        new RegExp(`['\"]${escaped}['\"]\\s*,\\s*['\"][wa]`),
        new RegExp(`\\b(?:python3?|node|bun|deno|ruby|perl|php)\\b[\s\S]*?(?:writeFile|appendFile|createWriteStream|truncate|unlink|rename|copyFile)`),
      ].some((pattern) => pattern.test(command))
      if (writeish) found.add(relative)
    }
  }
  for (const path of resolvedWriteTargets(input, goalsRel, cwd, archives)) found.add(path)
  return [...found]
}

/** T247: the commands whose operands are written (dd only through of=; cp, install and rsync only through the destination or -t). */
const WRITERS = /^(?:mv|cp|install|rsync|rm|rmdir|truncate|touch|chmod|chown|ln|dd|shred|unlink|tee)$/
/** T363: shells whose -c string is read recursively like the outer command. */
const SHELLS = /^(?:bash|sh|zsh|dash|ksh)$/
/** T360: the commands that also reach a store through a parent of it (rm -rf .opencode, find . -delete): removes, moves, recursive modes. */
const REMOVERS = /^(?:rm|rmdir|mv|shred|unlink)$/
/** What find -exec or xargs may run on store paths and only read. */
const READERS = /^(?:cat|head|tail|less|more|stat|wc|file|grep|egrep|fgrep|rg|ls|du|realpath|readlink|basename|dirname|test|\[|echo|printf|diff|cmp|shasum|sha256sum|md5|md5sum|jq|true|false)$/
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

/** The command without its comments and heredoc bodies (text, never run here); quotes and escapes are kept as written. With
 *  `keepRun`, a heredoc on a line that names an interpreter, a shell, eval, source or xargs keeps its body: that body runs. */
const RUNNERS = String.raw`(?:[^\s;&|()<>'"]*/)?(?:python[\d.]*|node|bun|deno|ruby|perl|php|osascript|awk|gawk|sh|bash|zsh|dash|ksh|fish|eval|source|xargs)`
const RUNS_BODY = new RegExp(String.raw`(?:^|[\s;&|(])${RUNNERS}(?=[\s;&|)<]|$)`)
// The file a heredoc line writes its body to (`cat > fix.py <<EOF`, `tee fix.py <<EOF`), when the same command runs it later.
const NOT_RUN = /^(?:git|cp|mv|rm|chmod|chown|touch|mkdir|ln|install|open|code|vim?|nano)$/
const runsLater = (line: string, rest: string) => {
  const m = /(?:>>?|\btee(?:\s+-a)?)\s*['"]?([^\s;&|<>()'"]+)/.exec(line)
  const name = m?.[1]?.split("/").pop()
  if (!name) return false
  const at = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  // Run unless every later command naming the file only reads, stages, copies or moves it (cat F, git add F).
  for (const hit of rest.matchAll(new RegExp(String.raw`(?:^|[\s'"/<=])${at}(?![\w.-])`, "g"))) {
    const start = Math.max(...[";", "&", "|", "\n", "("].map((s) => rest.lastIndexOf(s, hit.index))) + 1
    const words = rest.slice(start, hit.index + hit[0].length).trim().split(/\s+/).filter((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w))
    const head = (words[0] ?? "").replace(/^['"]|['"]$/g, "").split("/").pop() ?? ""
    if (!READERS.test(head) && !NOT_RUN.test(head)) return true
  }
  return false
}
function withoutText(command: string, keepRun = false): string {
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
    if (c === "<" && command.startsWith("<<", i) && command[i + 2] !== "<") {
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
      if (keepRun && (RUNS_BODY.test(line) || runsLater(line, command.slice(to < 0 ? command.length : to)))) { out += command.slice(i, k); i = k - 1; continue }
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
function resolvedWriteTargets(command: string, goalsRel: readonly string[], cwd: string, archives: readonly string[] = [], depth = 0): string[] {
  const found = new Set<string>()
  const rootAbs = cwd.startsWith("/") ? normalize(cwd) : undefined
  const storeRel = goalsRel.map((dir) => normalize(dir))
  const storeAbs = goalsRel.map((dir) => (rootAbs ? normalize(join(rootAbs, dir)) : undefined))
  const parentOf = (dir: string) => (dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "")
  const endsWithPath = (text: string, suffix: string) => {
    const clean = text.replace(/\/+$/, "")
    const s = suffix.replace(/^\.\//, "")
    return clean === suffix || clean.endsWith(`/${s}`) || (s.includes("/") && clean.endsWith(s))
  }
  // The stores a spelling names, each as a whole path part (.opencode/goals is not .opencode/goals-archive), or a
  // parent of a live store written as an absolute or $PWD/$(pwd) path (T363: rm -rf "$PWD/.opencode"). An archive is
  // answered only when its own spelling is there, as T247 requires. An unresolved target is answered with the store root alone.
  const named = (text: string) =>
    goalsRel.filter((dir, i) => {
      const d = storeRel[i]!
      const esc = d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      if (new RegExp(`(?:^|[^\\w.-])${esc}(?![\\w.-])`).test(text)) return true
      if (archives.includes(dir)) return false
      const parent = parentOf(d)
      if (parent && endsWithPath(text, parent)) return true
      if (/^(?:\$\{?PWD\}?|\$\(pwd\)|`pwd`|\.)\/?$/.test(text.trim())) return true
      return false
    })
  const refuse = (text: string) => { for (const dir of named(text)) found.add(dir) }
  // A path read without its trailing slash (.opencode/ is .opencode).
  const tidy = (p: string) => normalize(p).replace(/(.)\/+$/, "$1")
  // find's grouping parentheses, escaped or quoted and standing as whole words, become words of their own (\x01 and \x02), never a subshell.
  const text = withoutText(command).replace(/(^|\s)(?:\\\(|'\('|"\(")(?=\s|$)/gm, "$1\x01").replace(/(^|\s)(?:\\\)|'\)'|"\)")(?=\s|$)/gm, "$1\x02")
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
  const words: string[] = []
  for (let i = 0; i < read.length; i++) {
    if (!read[i]!.endsWith("$") || read[i + 1] !== "(") { words.push(read[i]!); continue }
    let depth = 0
    let j = i + 1
    for (; j < read.length; j++) if (read[j] === "(") depth++; else if (read[j] === ")" && --depth === 0) break
    words.push(`${read[i]}(${read.slice(i + 2, j).join(" ")})`)
    i = j
  }
  const vars = new Map<string, { value?: string; raw: string }>()
  // The shell's cwd: base when known; else `spell`, the spelling it was reached by, or `outside` for a temporary directory.
  type Dir = { base: string | undefined; spell: string; outside?: boolean }
  let here: Dir = { base: cwd, spell: cwd }
  let previous: Dir = { base: undefined, spell: "cd -" }
  const stack: Dir[] = []
  // A word with the variables set so far substituted: value is undefined when anything dynamic is left; raw keeps its spelling,
  // where a dynamic variable's own spelling counts only as the word's lead (notes-$n.txt is a file name, whatever $n reads).
  const expand = (word: string) => {
    let dynamic = /`|\$\(/.test(word)
    const sub = (pick: (v: { value?: string; raw: string }, at: number) => string | undefined) =>
      word.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, a, b, at: number) => {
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
  const absolute = (p: string) => p.startsWith("/") || p.startsWith("~")
  // Where a resolved path stands to a store: "in" it (the store itself, inside it, or a glob that can match it), "above" it (a
  // parent, the project root included, or a glob that can match one), or undefined. Absolute paths and ../ count only as "in".
  const relation = (path: string, dir: string): "in" | "above" | undefined => {
    if (path === dir || path.startsWith(`${dir}/`) || path.includes(`/${dir}/`) || path.endsWith(`/${dir}`)) return "in"
    if (path.startsWith("/") || path.startsWith("~") || path === ".." || path.startsWith("../")) return undefined
    if (path === ".") return "above"
    const p = path.split("/")
    const d = dir.split("/")
    // A glob part matches a dot name only when it starts with a dot, as the shell's default.
    for (let i = 0; i < Math.min(p.length, d.length); i++) if (!(/[*?[]/.test(p[i]!) ? globPart(p[i]!).test(d[i]!) && (p[i]!.startsWith(".") || !d[i]!.startsWith(".")) : p[i] === d[i])) return undefined
    return p.length >= d.length ? "in" : "above"
  }
  // `reach`: 0 the path alone; 1 a parent of a live store too (find, xargs, git, chmod -R); 2 the project root as well (rm, mv).
  // A parent answers a live store only: an archive is guarded for writes into it, not for a parent's removal.
  const write = (word: string, reach: 0 | 1 | 2 = 0) => {
    if (!word || word === "-" || /^&?[0-9]+$/.test(word) || /^\/dev\//.test(word)) return
    if (temporary(word)) return
    // T360: a whole operand that is a variable this command never set may name anything below the cwd, the cwd itself included.
    // T363: $PWD is the cwd itself, so removing it at the project root reaches the live stores too.
    const whole = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(word)
    if (whole && vars.get(whole[1]!)?.value === undefined) {
      if (here.base === undefined) { if (!here.outside) refuse(here.spell); return }
      const base = tidy(here.base)
      for (const dir of goalsRel) {
        if (archives.includes(dir)) continue
        if (!absolute(base)) {
          const at = relation(base, dir)
          if (at === "in" || (whole[1] === "PWD" && at === "above")) found.add(whole[1] === "PWD" ? dir : base)
        } else if (whole[1] === "PWD" && rootAbs && (base === rootAbs || rootAbs.startsWith(`${base}/`))) found.add(dir)
      }
      return
    }
    const { value, raw } = expand(word)
    if (value === undefined || (here.base === undefined && !absolute(value))) {
      const text = value ?? raw
      const led = /^[$`/~]/.test(text)
      // Relative to a temporary directory: outside. Otherwise the whole spelling is judged, with the cwd's when relative.
      if (!led && here.base === undefined && here.outside) return
      refuse(led ? text : here.base !== undefined ? join(here.base, text) : `${here.spell}/${text}`)
      return
    }
    const path = absolute(value) ? tidy(value) : tidy(join(here.base!, value))
    for (let i = 0; i < goalsRel.length; i++) {
      const dir = goalsRel[i]!
      const d = storeRel[i]!
      const parent = parentOf(d)
      const at = relation(path, dir)
      if (at === "in") found.add(absolute(path) ? dir : /[*?[]/.test(path) && !path.startsWith(`${dir}/`) ? dir : path)
      else if (at === "above" && reach && !archives.includes(dir) && (reach === 2 || tidy(path) !== ".")) found.add(dir)
      else if (absolute(path) && reach && !archives.includes(dir)) {
        // T363: absolute store paths and their parents (rm -rf /tmp/project/.opencode, "absolute parent" host case).
        const absStore = storeAbs[i]
        if ((absStore && absStore.startsWith(`${path}/`)) || (parent && endsWithPath(path, parent)) || endsWithPath(path, d)) {
          if (reach === 2 || path !== rootAbs) found.add(dir)
        }
      }
    }
  }
  // A cd the guard cannot resolve leaves the known cwd: from there a relative write is judged by its spelling and the cd's.
  const enter = (dir: string | undefined): Dir => {
    if (dir === undefined) return { base: undefined, spell: "~" }
    if (temporary(dir)) return { base: undefined, spell: dir, outside: true }
    const { value, raw } = expand(dir)
    const text = value ?? raw
    if (value?.startsWith("/")) return { base: tidy(value), spell: value }
    if (value === undefined || value.startsWith("~") || here.base === undefined) {
      if (/^[$`/~]/.test(text)) return { base: undefined, spell: text }
      if (here.outside) return { base: undefined, spell: text, outside: true }
      return { base: undefined, spell: here.base !== undefined ? join(here.base, text) : `${here.spell}/${text}` }
    }
    return { base: tidy(join(here.base, value)), spell: tidy(join(here.base, value)) }
  }
  // The paths the last command of a pipe works on, fed to an xargs after it.
  let piped: string[] = []
  const findStarts = (args: string[]) => { const starts: string[] = []; for (const a of args) { if (/^[-(!\x01]/.test(a)) break; starts.push(a) } return starts.length ? starts : ["."] }
  let cmd: string[] = []
  const flush = () => {
    let w = cmd
    cmd = []
    while (w.length && NAME_KEYWORDS.test(w[0]!)) w = w.slice(1)
    const assignments: string[] = []
    while (w.length && NAME_VALUE.test(w[0]!)) assignments.push(w.shift()!)
    if (/^(?:export|local|readonly|declare)$/.test(w[0] ?? "")) { w.shift(); while (w.length && NAME_VALUE.test(w[0]!)) assignments.push(w.shift()!) }
    // Only an assignment standing alone sets a shell variable; one before a command is that command's environment.
    if (!w.length) for (const a of assignments) { const [, name, text] = NAME_VALUE.exec(a)!; const { value, raw } = expand(text!); vars.set(name!, { value, raw }) }
    // Prefixes and keywords in any order (time { …; }, sudo if …); T363 skips sudo's options and their arguments.
    for (let again = true; again; ) {
      again = false
      while (w.length && PREFIX_WORDS.has(w[0]!)) {
        again = true
        const prefix = w.shift()!
        if (prefix === "sudo") {
          while (w.length && w[0]!.startsWith("-")) {
            const opt = w.shift()!
            if (opt === "--") break
            const takesArg = SUDO_ARG_OPTIONS.has(opt) || (/^-[A-Za-z]{2,}$/.test(opt) && "ugpCDRTrtU".includes(opt[opt.length - 1]!))
            if (takesArg && w.length) w.shift()
          }
          while (w.length && NAME_VALUE.test(w[0]!)) w.shift()
          continue
        }
        while (w.length && (w[0]!.startsWith("-") || NAME_VALUE.test(w[0]!) || /^[0-9]+[smhd]?$/.test(w[0]!))) w = w.slice(1)
      }
      while (w.length && NAME_KEYWORDS.test(w[0]!)) { again = true; w = w.slice(1) }
    }
    const name = (w[0] ?? "").split("/").pop() ?? ""
    const args = w.slice(1)
    const fed = piped
    // Only find and ls are read as path producers; another command's words are not paths.
    piped = name === "find" ? findStarts(args) : name === "ls" ? (args.filter((a) => !a.startsWith("-")).length ? args.filter((a) => !a.startsWith("-")) : ["."]) : []
    if (name === "cd" || name === "pushd") {
      const dir = args.find((a) => a === "-" || !a.startsWith("-"))
      const next = dir === "-" ? previous : enter(dir)
      if (name === "pushd") stack.push(here)
      previous = here
      here = next
      return
    }
    if (name === "popd") { previous = here; here = stack.pop() ?? { base: undefined, spell: "popd" }; return }
    // T360: find -delete, or -exec of anything but a reader, removes what it finds: each start path, and a parent of a store.
    if (name === "find") {
      const runs = args.some((a, i) => a === "-delete" || (/^-(?:exec|execdir|ok|okdir)$/.test(a) && !READERS.test((args[i + 1] ?? "").split("/").pop()!)))
      if (runs) for (const start of findStarts(args)) write(start, 1)
      return
    }
    // xargs runs its command on what the pipe feeds it: find's start paths or ls's directories (other producers: a limit).
    if (name === "xargs") {
      let k = 0
      while (k < args.length && args[k]!.startsWith("-")) k += /^-[nIPdLsEa]$/.test(args[k]!) ? 2 : 1
      const inner = (args[k] ?? "").split("/").pop() ?? ""
      if (inner && !READERS.test(inner)) for (const p of fed) write(p, 1)
      return
    }
    // T363: bash -c / sh -c strings are checked like the outer command.
    if (SHELLS.test(name)) {
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!
        if (/^-[A-Za-z]*c[A-Za-z]*$/.test(a) && args[i + 1] !== undefined && depth < 4) {
          for (const p of resolvedWriteTargets(args[i + 1]!, goalsRel, here.base ?? here.spell ?? cwd, archives, depth + 1)) found.add(p)
        }
      }
      return
    }
    // git checkout, restore, rm and mv of a store path (or a parent) rewrite or remove it; T363: clean and stash -u reach an
    // untracked goal store under the working tree.
    if (name === "git") {
      let i = 0
      while (i < args.length) {
        const a = args[i]!
        if (["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(a)) { i += 2; continue }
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
        for (let j = 0; j < rest.length; j++) {
          const a = rest[j]!
          if (afterDash) { paths.push(a); continue }
          if (a === "--") { afterDash = true; continue }
          if (a === "-e" || a === "--exclude") { j++; continue }
          if (a.startsWith("--exclude=")) continue
          if (a.startsWith("--")) {
            if (a === "--force") force = true
            else if (a === "--dry-run") dry = true
            continue
          }
          if (a.startsWith("-")) {
            if (a.includes("f")) force = true
            if (a.includes("n")) dry = true
            if (a.endsWith("e")) j++
            continue
          }
          paths.push(a)
        }
        if (force && !dry) {
          if (paths.length) for (const op of paths) write(op, 2)
          else write(".", 2)
        }
        return
      }
      if (sub === "stash") {
        const action = rest.find((a) => !a.startsWith("-"))
        const push = !action || action === "push" || action === "save"
        const includesUntracked = rest.some((a) => a === "--include-untracked" || a === "--all" || a === "-u" || a === "-a" || (/^-[^-]/.test(a) && /[ua]/.test(a)))
        if (push && includesUntracked) {
          // A stash spans the whole repository wherever cwd sits inside it.
          const inside = !here.outside && (here.base === undefined || (!absolute(here.base) ? !here.base.startsWith("..") : rootAbs !== undefined && (here.base === rootAbs || here.base.startsWith(`${rootAbs}/`))))
          if (inside) for (const dir of goalsRel) found.add(normalize(dir))
        }
        return
      }
      if (/^(?:checkout|restore|rm|mv)$/.test(sub ?? "")) for (const p of rest) if (!p.startsWith("-")) write(p, 1)
      return
    }
    const operands = args.filter((a) => !a.startsWith("-"))
    const reach = REMOVERS.test(name) ? 2 : /^(?:chmod|chown)$/.test(name) && args.some((a) => /^-[A-Za-z]*R/.test(a)) ? 1 : 0
    if (name === "sed" || name === "gsed" || name === "perl") { if (args.some((a) => /^-[A-Za-z]*i/.test(a) || a.startsWith("--in-place"))) for (const p of operands) write(p); return }
    if (!WRITERS.test(name)) return
    if (name === "dd") { for (const a of args) if (a.startsWith("of=")) write(a.slice(3)); return }
    // -t DIR (also -tDIR, -vt DIR, --target-directory=DIR) names the destination of cp, mv, install and ln (rsync's -t keeps times).
    let target = false
    if (/^(?:cp|mv|install|ln)$/.test(name)) for (let i = 0; i < args.length; i++) {
      const a = args[i]!
      if (/^-[A-Za-z]*t$/.test(a) && args[i + 1] !== undefined) { write(args[i + 1]!); target = true }
      else if (/^-t./.test(a)) { write(a.slice(2)); target = true }
      else if (a.startsWith("--target-directory=")) { write(a.slice("--target-directory=".length)); target = true }
    }
    if (name === "cp" || name === "install" || name === "rsync") { if (!target && operands.length > 1) write(operands[operands.length - 1]!); return }
    for (const p of operands) write(p, reach)
  }
  // A ( ) subshell's cd ends with it.
  const saved: Dir[][] = []
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!
    if (OPERATORS.has(w)) {
      flush()
      if (w !== "|") piped = []
      if (w === "(") saved.push([here, previous, ...stack])
      else if (w === ")" && saved.length) { const [h, p, ...s] = saved.pop()!; here = h!; previous = p!; stack.splice(0, stack.length, ...s) }
      continue
    }
    if (REDIRECTS.test(w)) { const t = words[i + 1]; if (t !== undefined && !OPERATORS.has(t)) { write(t); i++ }; continue }
    if (w === "<" || w === "<<" || w === "<<<" || w === "<&") { i++; continue }
    cmd.push(w)
  }
  flush()
  return [...found]
}
