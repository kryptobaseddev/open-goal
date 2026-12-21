// T197 (round 3, HIGH 2): the host's commit-attribution record for delegated
// acts lives OUTSIDE the worktree, in host-owned storage under the OpenCode
// data directory, one file per project and run. The worker can read and write
// the worktree (run.json included), so nothing there may prove a commit is a
// lead's. A missing or unreadable record is treated as no record: every
// delegated rebase that would need it is refused.
//
// Also here: the git hooks the lead's own shell calls run with. A lead shell
// call gets a per-call nonce and core.hooksPath pointing at these wrappers
// (through GIT_CONFIG_* in its environment); the wrappers append each commit
// they create to that call's attestation file, then chain to the repository's
// own hook. A process without that environment (a worker's background job, an
// IDE, another tool) attests nothing.
import { createHash, randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Attribution } from "../engine/delegation"

export type AttributionRecord = {
  /** The commit the run launched from; only its ancestors predate the run. */
  startCommit: string
  /** Commits the host saw created during a turn, and whose. Pruned by ancestry, never by count. */
  attribution: Record<string, Attribution>
  /** Sessions with a turn in flight when last written; a turn overlapping any of them credits nothing. */
  openTurns: string[]
  /** The origin URL when the run started; the GitHub proof reads only this repository. */
  remote?: string
}

/** The OpenCode data directory (XDG_DATA_HOME/opencode, as OpenCode resolves it). */
export const opencodeDataDir = (env: Record<string, string | undefined> = process.env) => join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode")

export class AttributionStore {
  readonly dir: string
  /** Every project's records, hooks and mirrors: the write guard covers it all. */
  readonly home: string
  constructor(projectRoot: string, dataDir = opencodeDataDir()) {
    this.home = join(dataDir, "open-goal")
    this.dir = join(this.home, "delegation", createHash("sha256").update(projectRoot).digest("hex").slice(0, 16))
  }
  private runFile(runId: string) { return join(this.dir, "runs", `${runId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`) }

  /** The run's record; undefined when missing, unreadable or malformed (fail closed). */
  read(runId: string): AttributionRecord | undefined {
    try {
      const raw = JSON.parse(readFileSync(this.runFile(runId), "utf8"))
      if (typeof raw?.startCommit !== "string" || !raw.startCommit || typeof raw.attribution !== "object" || !Array.isArray(raw.openTurns)) return undefined
      return { startCommit: raw.startCommit, attribution: raw.attribution, openTurns: raw.openTurns.filter((s: unknown) => typeof s === "string"), ...(typeof raw.remote === "string" && raw.remote ? { remote: raw.remote } : {}) }
    } catch {
      return undefined
    }
  }

  /** Atomic write; false when the store cannot be written. */
  write(runId: string, record: AttributionRecord): boolean {
    try {
      mkdirSync(join(this.dir, "runs"), { recursive: true })
      const file = this.runFile(runId)
      writeFileSync(`${file}.tmp`, JSON.stringify(record))
      renameSync(`${file}.tmp`, file)
      return true
    } catch {
      return false
    }
  }

  /** The host-owned bare mirror the default branch is fetched into. */
  get mirror() { return join(this.dir, "mirror.git") }

  /** The wrapper hooks directory, created once. undefined when it cannot be written. */
  hooks(): string | undefined {
    const dir = join(this.dir, "hooks")
    try {
      mkdirSync(dir, { recursive: true })
      for (const name of HOOK_NAMES) {
        const file = join(dir, name)
        if (existsSync(file) && readFileSync(file, "utf8") === HOOK_SCRIPT) continue
        writeFileSync(file, HOOK_SCRIPT)
        chmodSync(file, 0o755)
      }
      return dir
    } catch {
      return undefined
    }
  }

  /** A fresh attestation file for one shell call. */
  attestation(): { nonce: string; file: string } | undefined {
    try {
      mkdirSync(join(this.dir, "attest"), { recursive: true })
      const nonce = randomBytes(16).toString("hex")
      return { nonce, file: join(this.dir, "attest", nonce) }
    } catch {
      return undefined
    }
  }

  /** The commits one shell call attested, consumed. */
  attested(nonce: string): string[] {
    const file = join(this.dir, "attest", nonce)
    try {
      const shas = readFileSync(file, "utf8").split(/\s+/).filter((s) => /^[0-9a-f]{40,64}$/.test(s))
      rmSync(file, { force: true })
      return shas
    } catch {
      return []
    }
  }
}

const HOOK_NAMES = ["applypatch-msg", "pre-applypatch", "post-applypatch", "pre-commit", "pre-merge-commit", "prepare-commit-msg", "commit-msg", "post-commit", "pre-rebase", "post-checkout", "post-merge", "pre-push", "post-rewrite", "reference-transaction", "pre-auto-gc", "push-to-checkout", "sendemail-validate", "post-index-change"]

// Records the commit each post-commit/post-merge/post-rewrite creates for the
// calling lead shell, then runs the repository's own hook of the same name
// (its hooks directory read with this override removed).
const HOOK_SCRIPT = `#!/bin/sh
name=$(basename "$0")
own=$(env -u GIT_CONFIG_COUNT -u GIT_CONFIG_KEY_0 -u GIT_CONFIG_VALUE_0 git rev-parse --path-format=absolute --git-path "hooks/$name" 2>/dev/null)
[ "$own" = "$0" ] && own=
case "$name" in
  post-commit|post-merge)
    [ -n "$OCG_ATTEST" ] && git rev-parse HEAD >> "$OCG_ATTEST" 2>/dev/null ;;
  post-rewrite)
    input=$(cat)
    [ -n "$OCG_ATTEST" ] && printf '%s\\n' "$input" | awk '{print $2}' >> "$OCG_ATTEST" 2>/dev/null
    if [ -n "$own" ] && [ -x "$own" ]; then printf '%s\\n' "$input" | env -u GIT_CONFIG_COUNT -u GIT_CONFIG_KEY_0 -u GIT_CONFIG_VALUE_0 "$own" "$@"; exit $?; fi
    exit 0 ;;
esac
if [ -n "$own" ] && [ -x "$own" ]; then exec env -u GIT_CONFIG_COUNT -u GIT_CONFIG_KEY_0 -u GIT_CONFIG_VALUE_0 "$own" "$@"; fi
exit 0
`

/** The shell prefix that gives one lead call its hooks and attestation file. */
export function attestPrefix(hooks: string, attestFile: string): string {
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`
  return `export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=${q(hooks)} OCG_ATTEST=${q(attestFile)}; `
}
