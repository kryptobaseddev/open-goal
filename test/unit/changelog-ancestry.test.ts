import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { changelogSection, checkChangelogAncestry, citedPRs, ghMergeCommit } from "../../scripts/check-changelog-ancestry"

const CHANGELOG = `# Changelog

## Unreleased

- Later work (#9).

## 1.1.0 — 2026-12-23

- **A fix (T1, #1).** Text with an issue-like word#3 and a heading below.
- **Two PRs (T2, #2; T3, #1).**
- Bare #4 and nested (see (T5, #5)).

### Fixed

- Nothing cited here.

## 1.0.1 — 2026-12-10

- Only task ids (T9).

## 1.0.0 — 2026-12-01

- Old (#7).
`

const dir = mkdtempSync(join(tmpdir(), "changelog-ancestry-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const git = (args: string[]) => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" })
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" }
}
const commit = (message: string) => {
  writeFileSync(join(dir, "f"), message)
  git(["add", "f"])
  git(["commit", "-q", "-m", message])
  return git(["rev-parse", "HEAD"]).stdout.trim()
}
git(["init", "-q", "-b", "main"])
const onMain = commit("one")
git(["checkout", "-q", "-b", "side"])
const offMain = commit("two")
git(["checkout", "-q", "main"])
const tip = commit("three")
git(["tag", "v1.1.0"])

describe("changelog parsing", () => {
  test("reads only the named section, with or without a v", () => {
    expect(changelogSection(CHANGELOG, "1.1.0")).toContain("A fix")
    expect(changelogSection(CHANGELOG, "v1.1.0")).not.toContain("Old (#7)")
    expect(changelogSection(CHANGELOG, "1.1")).toBeUndefined()
  })
  test("finds each parenthesized #NNN once", () => {
    expect(citedPRs("- A (T1, #1). B (T2, #2; T3, #1).")).toEqual([1, 2])
  })
  test("finds a bare #NNN and one in nested parentheses, not a # inside a word", () => {
    expect(citedPRs("- Bare #4, nested (see (T5, #5)), word#3, entity &#38;.")).toEqual([4, 5])
    expect(citedPRs(changelogSection(CHANGELOG, "1.1.0")!)).toEqual([1, 2, 4, 5])
  })
})

describe("checkChangelogAncestry against a fixture repo", () => {
  test("passes when every cited merge commit is an ancestor of the ref", () => {
    const r = checkChangelogAncestry({ version: "1.1.0", ref: "v1.1.0", changelog: CHANGELOG, git, mergeCommitOf: () => onMain })
    expect(r).toMatchObject({ refCommit: tip, prs: [1, 2, 4, 5], errors: [] })
  })
  test("names the PR and merge commit that is not an ancestor", () => {
    const r = checkChangelogAncestry({ version: "1.1.0", ref: "v1.1.0", changelog: CHANGELOG, git, mergeCommitOf: (pr) => (pr === 2 ? offMain : onMain) })
    expect(r.errors).toEqual([`#2 merge commit ${offMain} is not an ancestor of v1.1.0 (${tip.slice(0, 7)})`])
  })
  test("defaults the ref to HEAD", () => {
    git(["checkout", "-q", "side"])
    try {
      const r = checkChangelogAncestry({ version: "1.1.0", changelog: CHANGELOG, git, mergeCommitOf: () => tip })
      expect(r.ref).toBe("HEAD")
      expect(r.errors[0]).toContain(`#1 merge commit ${tip} is not an ancestor of HEAD`)
    } finally {
      git(["checkout", "-q", "main"])
    }
  })
  test("an unmerged PR, a missing section or a bad ref is refused", () => {
    const run = (version: string, ref: string, mergeCommitOf = (_: number) => onMain as string | undefined) =>
      checkChangelogAncestry({ version, ref, changelog: CHANGELOG, git, mergeCommitOf }).errors
    expect(run("1.1.0", "v1.1.0", (pr) => (pr === 1 ? undefined : onMain))).toEqual(["#1 has no merge commit (not merged)"])
    expect(run("2.0.0", "v1.1.0")[0]).toContain('no "## 2.0.0" section')
    expect(run("1.1.0", "v9")).toEqual(["v9 does not resolve to a commit"])
  })
  test("a section that cites no PRs is refused, not passed vacuously", () => {
    const r = checkChangelogAncestry({ version: "1.0.1", ref: "v1.1.0", changelog: CHANGELOG, git, mergeCommitOf: () => onMain })
    expect(r.prs).toEqual([])
    expect(r.errors).toEqual(["section cites no PRs; cite each change's PR as (T###, #NNN)"])
  })
})

describe("ghMergeCommit", () => {
  test("asks gh for the PR's merge commit and reads an empty answer as unmerged", () => {
    const asked: string[][] = []
    const resolve = ghMergeCommit((args) => {
      asked.push(args)
      return { status: 0, stdout: args[2] === "5" ? `${onMain}\n` : "", stderr: "" }
    })
    expect(resolve(5)).toBe(onMain)
    expect(resolve(6)).toBeUndefined()
    expect(asked[0]).toEqual(["pr", "view", "5", "--json", "mergeCommit", "--jq", ".mergeCommit.oid // empty"])
  })
  test("a gh failure throws instead of passing", () => {
    expect(() => ghMergeCommit(() => ({ status: 1, stdout: "", stderr: "no auth" }))(1)).toThrow("gh pr view 1 failed: no auth")
  })
})
