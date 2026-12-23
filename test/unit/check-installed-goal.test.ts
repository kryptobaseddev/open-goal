import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { captureArtifactHashes } from "../../src/verify/artifact"

// T300 - a proof names its release with --ref. The package version the check
// then expects is the named tag's, not the project's package.json, so proving
// release N still passes after N+1 is tagged and the project has moved on.
// Without --ref nothing changes: the project's own version is the release.
// Each case builds a small repository with two tagged releases, a bare origin
// holding both tags, an installed package byte-equal to one of them, and the
// host-recorded provenance receipt the real check reads.

const script = resolve(import.meta.dir, "../../scripts/check-installed-goal.ts")
const sessionID = "ses_t300"
const runId = "r300"
const lock = "a".repeat(64)

const tree = (version: string, marker: string): Record<string, string> => ({
  "package.json": JSON.stringify({ name: "@cleocode/goal", version }),
  "server.ts": `// server ${marker}\n`,
  "tui.tsx": `// tui ${marker}\n`,
  "rpc.ts": `// rpc ${marker}\n`,
  "dist/tui.js": `// dist tui ${marker}\n`,
  "src/server/app.ts": `// app ${marker}\n`,
  "src/tui/index.tsx": `// index ${marker}\n`,
  "src/tui/dashboard.ts": `// dashboard ${marker}\n`,
  "skills/write-goal/SKILL.md": `# skill ${marker}\n`,
})

function sh(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(args, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t300", GIT_AUTHOR_EMAIL: "t300@example.invalid", GIT_COMMITTER_NAME: "t300", GIT_COMMITTER_EMAIL: "t300@example.invalid" } })
  if (r.exitCode !== 0) throw new Error(`${args.join(" ")} failed: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

function write(root: string, files: Record<string, string>) {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), body)
  }
}

/** A project at 0.13.3 with v0.13.2 and v0.13.3 tagged and published, serving `installed`. */
function fixture(installed: "0.13.2" | "0.13.3") {
  const dir = mkdtempSync(join(tmpdir(), "og-t300-"))
  const repo = join(dir, "repo")
  const origin = join(dir, "origin.git")
  const installedRoot = join(dir, "installed")
  mkdirSync(repo)
  sh(repo, "git", "init", "-q", "-b", "main")
  sh(dir, "git", "init", "-q", "--bare", origin)
  sh(repo, "git", "remote", "add", "origin", origin)
  write(repo, tree("0.13.2", "older"))
  sh(repo, "git", "add", "-A")
  sh(repo, "git", "commit", "-q", "-m", "release 0.13.2")
  sh(repo, "git", "tag", "v0.13.2")
  write(repo, tree("0.13.3", "newer"))
  sh(repo, "git", "add", "-A")
  sh(repo, "git", "commit", "-q", "-m", "release 0.13.3")
  sh(repo, "git", "tag", "v0.13.3")
  sh(repo, "git", "push", "-q", "origin", "--tags")
  write(installedRoot, tree(installed, installed === "0.13.2" ? "older" : "newer"))
  // the receipt the host records for the run, about the engine serving it
  mkdirSync(join(repo, ".opencode", "goals", "demo", "evidence", runId), { recursive: true })
  writeFileSync(join(repo, ".opencode", "goals", "demo", "run.json"), JSON.stringify({ sessionID, slug: "demo", runId, lock, status: "needs_review" }))
  writeFileSync(
    join(repo, ".opencode", "goals", "demo", "evidence", runId, "engine-provenance.json"),
    JSON.stringify({
      schema: "opencode-goal/provenance/v1",
      serverPID: process.pid, // the test process: an ancestor of the check it spawns
      openCodeVersion: "2.6.6",
      location: realpathSync(repo),
      packageRoot: realpathSync(installedRoot),
      packageVersion: installed,
      capturedAt: 1,
      observedAt: 2,
      source: { type: "package", target: "@cleocode/goal@latest", version: installed },
      status: "active",
      features: { server: true, tui: true, rpc: true },
      artifacts: captureArtifactHashes(installedRoot),
      sessionID,
      runId,
      lock,
    }),
  )
  return dir
}

function check(dir: string, ...args: string[]) {
  const r = Bun.spawnSync(["bun", script, ...args], {
    cwd: join(dir, "repo"),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, OCGOAL_CHECK_CONTEXT: JSON.stringify({ sessionID, slug: "demo", runId, serverPID: process.pid }) },
  })
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
}

const dirs: string[] = []
const serve = (installed: "0.13.2" | "0.13.3") => {
  const dir = fixture(installed)
  dirs.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

describe("check-installed-goal with an explicit --ref (T300)", () => {
  test("--ref names the release: a proof of 0.13.2 passes after 0.13.3 is tagged and package.json has moved on", () => {
    const result = check(serve("0.13.2"), "--ref", "v0.13.2", "--min-version", "0.13.2", "--assert-release", "--accept-package-at-tag")
    expect(result.err).toBe("")
    expect(result.code).toBe(0)
    expect(JSON.parse(result.out)).toMatchObject({ ok: true, ref: "v0.13.2", version: "0.13.2", sessionID, runId })
  })

  test("without --ref the release is still the project's version: the same installed 0.13.2 is refused as differing from release 0.13.3", () => {
    const result = check(serve("0.13.2"), "--min-version", "0.13.2", "--assert-release", "--accept-package-at-tag")
    expect(result.code).toBe(1)
    expect(result.err).toContain("running package 0.13.2 differs from release 0.13.3")
  })

  test("without --ref the project's own release passes unchanged", () => {
    const result = check(serve("0.13.3"), "--min-version", "0.13.2", "--assert-release", "--accept-package-at-tag")
    expect(result.err).toBe("")
    expect(result.code).toBe(0)
    expect(JSON.parse(result.out)).toMatchObject({ ref: "v0.13.3", version: "0.13.3" })
  })

  test("--ref does not loosen the floor or the bytes: a named release below --min-version is refused, and so is one whose bytes differ", () => {
    const below = check(serve("0.13.2"), "--ref", "v0.13.2", "--min-version", "0.13.3", "--assert-release", "--accept-package-at-tag")
    expect(below.code).toBe(1)
    expect(below.err).toContain("package 0.13.2 is below 0.13.3")
    const otherBytes = check(serve("0.13.2"), "--ref", "v0.13.3", "--min-version", "0.13.2", "--assert-release", "--accept-package-at-tag")
    expect(otherBytes.code).toBe(1)
    expect(otherBytes.err).toContain("running package 0.13.2 differs from release 0.13.3")
    expect(otherBytes.err).toContain("artifact mismatch: package.json")
  })
})
