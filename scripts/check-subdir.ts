// T209 — the package must build, typecheck, lint, test and pack when its
// directory is NOT the git root (as packages/goal inside the cleocode monorepo
// after a git subtree import). This copies the package's working tree into
// <tmp>/outer/packages/goal, commits it in a fresh outer repo, and runs the
// gates from that subdirectory.
//
// Usage: bun scripts/check-subdir.ts [--keep]
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

const pkg = realpathSync(join(import.meta.dir, ".."))
const keep = process.argv.includes("--keep")
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: "check-subdir",
  GIT_AUTHOR_EMAIL: "check-subdir@invalid",
  GIT_COMMITTER_NAME: "check-subdir",
  GIT_COMMITTER_EMAIL: "check-subdir@invalid",
}

// The whole unit suite, plus the one host test that needs no OpenCode (the
// OpenCode-driven host suite runs in CI's sharded host job).
const TESTS = ["test/unit", "test/host/tick-scripted-harness.test.ts"]

const FROM_OUTER = [
  "test/unit/skill-contract.test.ts",
  "test/unit/environment.test.ts",
  "test/unit/state.test.ts",
  "test/unit/owner-final.test.ts",
  "test/host/tick-scripted-harness.test.ts",
]

function run(cmd: string[], cwd: string, capture = false): string {
  console.error(`$ ${cmd.join(" ")}  (in ${cwd})`)
  const r = Bun.spawnSync(cmd, { cwd, env, stdin: "ignore", stdout: capture ? "pipe" : "inherit", stderr: "inherit" })
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")} exited ${r.exitCode}`)
  return capture ? r.stdout.toString() : ""
}

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "ocgoal-subdir-")))
const outer = join(tmp, "outer")
const sub = join(outer, "packages", "goal")
let failed = false
try {
  mkdirSync(sub, { recursive: true })
  run(["git", "init", "-q", "-b", "main"], outer)
  writeFileSync(join(outer, "README.md"), "outer monorepo\n")
  // The package's tracked and untracked-but-not-ignored files, relative to the
  // package dir (the pathspec keeps it to the package even inside a monorepo).
  const files = run(["git", "-C", pkg, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."], pkg, true)
    .split("\0")
    .filter(Boolean)
  for (const rel of files) {
    const from = join(pkg, rel), to = join(sub, rel)
    const stat = lstatSync(from, { throwIfNoEntry: false })
    if (!stat) continue // deleted in the working tree
    mkdirSync(dirname(to), { recursive: true })
    // Keep a symlink's own (relative) target, as a subtree import would.
    if (stat.isSymbolicLink()) symlinkSync(readlinkSync(from), to)
    else copyFileSync(from, to)
  }
  run(["git", "add", "-A"], outer)
  run(["git", "commit", "-q", "-m", "import packages/goal"], outer)
  const top = run(["git", "rev-parse", "--show-toplevel"], sub, true).trim()
  if (realpathSync(top) !== outer) throw new Error(`expected the git root to be ${outer}, got ${top}`)

  run(["bun", "install", "--frozen-lockfile"], sub)
  run(["bun", "run", "typecheck"], sub)
  run(["bun", "run", "lint", "--diagnostic-level=error"], sub)
  run(["bun", "test", ...TESTS, "--timeout", "120000"], sub)
  // No test may lean on the cwd either: the cwd-sensitive ones again, from the outer root.
  run(["bun", "test", ...FROM_OUTER.map((t) => `./packages/goal/${t}`), "--timeout", "120000"], outer)
  // The packed file list must not depend on where the git root is.
  const packed = (cwd: string) => {
    const [entry] = JSON.parse(run(["npm", "pack", "--dry-run", "--json", "--ignore-scripts"], cwd, true))
    return (entry.files as Array<{ path: string }>).map((f) => f.path).sort()
  }
  const standalone = packed(pkg), nested = packed(sub)
  if (JSON.stringify(standalone) !== JSON.stringify(nested)) {
    const only = (a: string[], b: string[]) => a.filter((f) => !b.includes(f))
    throw new Error(`npm pack file lists differ: only standalone [${only(standalone, nested).join(", ")}], only nested [${only(nested, standalone).join(", ")}]`)
  }
  console.error(`✓ npm pack lists the same ${nested.length} files standalone and as packages/goal`)
  console.error(`✓ package checks pass with the package at packages/goal of ${outer}`)
} catch (error) {
  failed = true
  console.error(`✗ ${error instanceof Error ? error.message : String(error)}`)
} finally {
  if (keep) console.error(`kept ${tmp}`)
  else rmSync(tmp, { recursive: true, force: true })
}
process.exitCode = failed ? 1 : 0
