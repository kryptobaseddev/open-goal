// The run-state write guard's pure path readers: which goal-folder paths a tool call writes.
import { LEGACY_GOALS_REL } from "./store-root"

export function targetPaths(tool: string, input: any, goalsRel: readonly string[]): string[] {
  if (!input || typeof input !== "object") return []
  if ((tool === "edit" || tool === "write") && typeof input.path === "string") return [input.path]
  if (tool === "patch" && typeof input.patchText === "string") return [...input.patchText.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1]!.trim())
  if ((tool === "shell" || tool === "bash" || tool === "execute") && typeof input.command === "string") return shellWriteTargets(input.command, goalsRel)
  return []
}

/** T108/T185: a shell command or script is another reachable write path into a
 *  live goal folder. Reads must stay allowed, so only a write-shaped use of the
 *  path counts: redirection, tee, in-place edit, move/copy/remove, a truncating
 *  descriptor, or an inline interpreter that writes it. `goalsRel` names every
 *  store the guard covers — active and legacy — so one store is not writable
 *  just because the project moved. */
export function shellWriteTargets(command: string, goalsRel: readonly string[] = [LEGACY_GOALS_REL]): string[] {
  const found = new Set<string>()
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
        new RegExp(`\\b(?:mv|cp|install|rm|truncate|touch|chmod|chown|ln|dd)\\b[^|;&]*${escaped}`), // move/remove/replace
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
  return [...found]
}

export function globMatch(file: string, glob: string): boolean {
  let re = ""
  const g = glob.replace(/^\.\//, "")
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!
    if (c === "*") {
      if (g[i + 1] === "*") {
        re += g[i + 2] === "/" ? "(?:.*/)?" : ".*"
        i += g[i + 2] === "/" ? 2 : 1
      } else re += "[^/]*"
    } else if (c === "?") re += "[^/]"
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&")
  }
  return new RegExp(`^${re}$`).test(file)
}
