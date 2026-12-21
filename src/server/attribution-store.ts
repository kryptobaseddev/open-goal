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
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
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
    // Pinned once, canonical: the write guard compares real paths against it.
    const home = join(dataDir, "open-goal")
    try { mkdirSync(home, { recursive: true }) } catch {}
    let real = home
    try { real = realpathSync.native(home) } catch {}
    this.home = real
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

  /** A fresh attestation file for one shell call. The directory is
   *  write+search only (0300): a file is reachable only by its random name,
   *  which only the call's own wrapper hook holds; nothing can list it. */
  attestation(): { nonce: string; file: string } | undefined {
    try {
      mkdirSync(join(this.dir, "attest"), { recursive: true })
      chmodSync(join(this.dir, "attest"), 0o300)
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

// Records, for the calling lead shell only, the ref updates its own git
// processes commit (reference-transaction "committed", read before any other
// hook can move a ref), then runs the repository's own hook of the same name.
// The attestation path leaves the environment before anything else runs: the
// chained hook, and every git it starts, get neither OCG_ATTEST nor the host
// hooksPath, and the path is held only in an unexported shell variable.
const HOOK_SCRIPT = `#!/bin/sh
attest=$OCG_ATTEST
unset OCG_ATTEST
name=$(basename "$0")
own=$(env -u GIT_CONFIG_COUNT -u GIT_CONFIG_KEY_0 -u GIT_CONFIG_VALUE_0 git rev-parse --path-format=absolute --git-path "hooks/$name" 2>/dev/null)
[ "$own" = "$0" ] && own=
chain() {
  if [ -n "$own" ] && [ -x "$own" ]; then env -u GIT_CONFIG_COUNT -u GIT_CONFIG_KEY_0 -u GIT_CONFIG_VALUE_0 -u OCG_ATTEST "$own" "$@"; else return 0; fi
}
if [ "$name" = reference-transaction ]; then
  input=$(cat)
  if [ "$1" = committed ] && [ -n "$attest" ]; then printf '%s\\n' "$input" | awk '$2 !~ /^0+$/ {print $2}' >> "$attest" 2>/dev/null; fi
  attest=
  printf '%s\\n' "$input" | chain "$@"
  exit $?
fi
attest=
chain "$@"
`

/** The shell prefix that gives one lead call its hooks and attestation file. */
export function attestPrefix(hooks: string, attestFile: string): string {
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`
  return `export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=${q(hooks)} OCG_ATTEST=${q(attestFile)}; `
}
