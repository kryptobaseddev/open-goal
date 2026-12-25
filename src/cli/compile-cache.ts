// T385: the published bin enables Node's on-disk V8 compile cache before it loads the CLI bundle, so a spawned
// `ocg tick` reuses the compiled bundle instead of compiling ~500 KB of JavaScript on every Stop. The cache is per user
// and outside the project; every failure (no API, no home, EACCES, a read-only dir) leaves the bin running uncached.
import { realpathSync } from "node:fs"
import nodeModule from "node:module"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path"

/** The bin's cache dir: $XDG_CACHE_HOME/cleo-goal (absolute only, per the XDG spec), else ~/Library/Caches/cleo-goal on
 *  macOS or ~/.cache/cleo-goal elsewhere, else <os.tmpdir()>/cleo-goal when there is no home directory. Node adds its own
 *  per-version and per-uid subdirectory below it. */
export function compileCacheDir(env: Readonly<Record<string, string | undefined>>, platform: string = process.platform, home: () => string = homedir, tmp: () => string = tmpdir): string {
  const xdg = env.XDG_CACHE_HOME
  if (xdg && isAbsolute(xdg)) return join(xdg, "cleo-goal")
  let dir = ""
  try {
    dir = home()
  } catch {}
  if (dir) return platform === "darwin" ? join(dir, "Library", "Caches", "cleo-goal") : join(dir, ".cache", "cleo-goal")
  return join(tmp(), "cleo-goal")
}

type Enable = (directory: string) => unknown

/** dir with its deepest existing ancestor resolved through symlinks (macOS /var is /private/var), so it compares with cwd. */
function realish(dir: string): string {
  try {
    return realpathSync(dir)
  } catch {
    const parent = dirname(dir)
    return parent === dir ? dir : join(realish(parent), basename(dir))
  }
}

/** Enables the compile cache for the modules loaded after this call; true when it was asked to. Skipped silently when this
 *  Node has no module.enableCompileCache, or when the dir would land inside the working directory (a HOME set to the
 *  project): the bin never writes into the project. Node itself answers a dir it cannot create or write with a status, not
 *  an error, and honors NODE_DISABLE_COMPILE_CACHE=1. Never throws, never prints. */
export function enableBinCompileCache(env: Readonly<Record<string, string | undefined>> = process.env, enable: Enable | null | undefined = (nodeModule as { enableCompileCache?: Enable }).enableCompileCache): boolean {
  try {
    if (typeof enable !== "function") return false
    const dir = compileCacheDir(env)
    let cwd: string | undefined
    try {
      cwd = realpathSync(process.cwd())
    } catch {}
    if (cwd !== undefined) {
      const rel = relative(cwd, realish(dir))
      if (rel.split(sep)[0] !== ".." && !isAbsolute(rel)) return false
    }
    enable(dir)
    return true
  } catch {
    return false
  }
}
