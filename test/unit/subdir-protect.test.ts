import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { lockOf, parseContract } from "../../src/contract/parse"
import { initialRun } from "../../src/engine/state"
import { changedSince, filesBetween } from "../../src/util/git"
import { verifyClaim } from "../../src/verify/pipeline"

// T209: a goal project below the git root (packages/goal of a monorepo). git
// diff --name-only prints git-root-relative paths; protect globs are
// project-relative. A protected file changed in the package must be caught,
// and a file outside the package (even one with the same relative name at the
// git root) must never be reported as the package's change.

const TEXT = `schema: goal/v1
id: t209
title: subdir protect
intent:
  verbatim: prove protect checks work below the git root
outcome: status.txt exists
non_goals: [x]
protect: [oracle.txt]
criteria:
  - id: C1
    statement: status.txt exists
    check: {kind: file, path: status.txt}
plan:
  - {id: S1, title: Write it, proves: [C1]}
`

const outer = realpathSync(mkdtempSync(join(tmpdir(), "ocg-t209-protect-")))
const pkg = join(outer, "packages", "goal")
afterAll(() => rmSync(outer, { recursive: true, force: true }))

function git(...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], {
    cwd: outer, stdout: "pipe", stderr: "pipe",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@invalid" },
  })
  if (r.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}
const put = (rel: string, body: string) => {
  mkdirSync(dirname(join(outer, rel)), { recursive: true })
  writeFileSync(join(outer, rel), body)
}
const commit = (message: string) => {
  git("add", "-A")
  git("commit", "-q", "-m", message)
  return git("rev-parse", "HEAD")
}

git("init", "-q", "-b", "main")
for (const rel of ["oracle.txt", "other/oracle.txt", "packages/goal/oracle.txt", "packages/goal/status.txt"]) put(rel, "v1\n")
const base = commit("base")
// Only files OUTSIDE the package change, one of them named like the protected path.
put("oracle.txt", "v2\n")
put("other/oracle.txt", "v2\n")
const outside = commit("outside the package")

const contract = () => {
  const parsed = parseContract(TEXT, { slug: "t209" })
  if (!parsed.contract) throw new Error(`fixture invalid: ${JSON.stringify(parsed.issues)}`)
  return parsed.contract
}
const verify = () => {
  const c = contract()
  const st = initialRun(c, { sessionID: "ses_x", runId: "r1", lock: lockOf(TEXT), now: 1, commit: base })
  return verifyClaim(c, st, { root: pkg, contractText: TEXT, shell: async () => ({ exit: 0, stdout: "", stderr: "", ms: 1, timedOut: false }) })
}

describe("a goal project below the git root", () => {
  test("changes outside the package are not the package's changes", async () => {
    expect(changedSince(pkg, base)).toEqual([])
    expect(filesBetween(pkg, base, outside)).toEqual([])
    expect((await verify()).integrity.filter((i) => i.includes("protected paths"))).toEqual([])
  })

  test("a protected file changed in the package is caught, project-relative", async () => {
    put("packages/goal/oracle.txt", "edited in the working tree\n")
    expect(changedSince(pkg, base)).toEqual(["oracle.txt"])
    expect((await verify()).integrity.some((i) => i.startsWith("protected paths were modified: oracle.txt"))).toBe(true)
    const inside = commit("inside the package")
    expect(filesBetween(pkg, base, inside)).toEqual(["oracle.txt"])
    expect(changedSince(pkg, base)).toEqual(["oracle.txt"])
    expect((await verify()).integrity.some((i) => i.startsWith("protected paths were modified: oracle.txt"))).toBe(true)
  })
})
