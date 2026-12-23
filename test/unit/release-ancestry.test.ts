import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ancestryError, checkAncestry } from "../../scripts/check-release-ancestry"

// v0.12.0 was tagged and published from a branch commit while main still
// carried 0.11.0, and every goal check passed — the goal engine cannot see the
// release pipeline. This guard refuses a tag that is not on main.

const sha = (c: string) => c.repeat(40)

describe("release ancestry guard", () => {
  test("a tag that reaches main is accepted", () => {
    expect(ancestryError({ tag: "v0.12.2", mainRef: "origin/main", tagCommit: sha("a"), mainCommit: sha("a"), ancestor: true, contains: true })).toBeUndefined()
  })

  test("a branch tag is refused and names both commits", () => {
    const why = ancestryError({ tag: "v0.12.0", mainRef: "origin/main", tagCommit: sha("a"), mainCommit: sha("b"), ancestor: false, contains: false })!
    expect(why).toContain("v0.12.0 (aaaaaaa) is not an ancestor of origin/main (bbbbbbb)")
    expect(why).toContain("merge the branch first")
  })

  test("a tag on main that lacks newer main commits is refused, naming the newest", () => {
    const why = ancestryError({
      tag: "v0.14.0",
      mainRef: "origin/main",
      tagCommit: sha("a"),
      mainCommit: sha("b"),
      ancestor: true,
      contains: false,
      newestMissing: "2f24fb9 Merge pull request #114",
      missingCount: 3,
    })!
    expect(why).toContain("v0.14.0 (aaaaaaa) does not contain origin/main (bbbbbbb)")
    expect(why).toContain("lacks 3 commit(s), the newest 2f24fb9 Merge pull request #114")
  })

  test("an unresolvable tag or ref is refused before ancestry is trusted", () => {
    expect(ancestryError({ tag: "v0", mainRef: "origin/main", tagCommit: "", mainCommit: sha("b"), ancestor: true, contains: true })).toContain("does not resolve to a commit")
    expect(ancestryError({ tag: "v0", mainRef: "origin/main", tagCommit: sha("a"), mainCommit: "", ancestor: true, contains: true })).toContain("does not resolve to a commit")
  })
})

describe("checkAncestry", () => {
  test("asks git for the tag, main and the ancestry question", () => {
    const asked: string[] = []
    const ran = checkAncestry("v1.0.0", "origin/main", (args) => {
      asked.push(args.join(" "))
      if (args[0] === "rev-parse" && args[2] === "v1.0.0^{commit}") return { status: 0, stdout: sha("a"), stderr: "" }
      if (args[0] === "rev-parse" && args[2] === "origin/main^{commit}") return { status: 0, stdout: sha("b"), stderr: "" }
      if (args[0] === "merge-base") return { status: 0, stdout: "", stderr: "" }
      return { status: 1, stdout: "", stderr: "" }
    })
    expect(ran).toMatchObject({ tag: "v1.0.0", mainRef: "origin/main", tagCommit: sha("a"), mainCommit: sha("b"), ancestor: true, contains: true })
    expect(asked).toContain("merge-base --is-ancestor " + sha("a") + " " + sha("b"))
    expect(asked).toContain("merge-base --is-ancestor " + sha("b") + " " + sha("a"))
  })

  test("a missing main ref refuses", () => {
    const ran = checkAncestry("v1.0.0", "origin/main", (args) =>
      args[2] === "v1.0.0^{commit}" ? { status: 0, stdout: sha("a"), stderr: "" } : { status: 1, stdout: "", stderr: "" },
    )
    expect(ancestryError(ran)).toContain("origin/main does not resolve")
  })
})

describe("checkAncestry against a fixture repo", () => {
  const git = (dir: string, ...args: string[]) => {
    const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" })
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
    return r.stdout.trim()
  }
  const runIn = (dir: string) => (args: string[]) => {
    const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" })
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" }
  }
  const fixture = () => {
    const dir = mkdtempSync(join(tmpdir(), "release-ancestry-"))
    git(dir, "init", "-q", "-b", "main")
    for (const msg of ["release 1.0.0", "fix: null ledger line", "fix: newest"])
      git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", msg)
    return dir
  }

  test("a tag cut before merged fixes is refused, naming the newest main commit it lacks", () => {
    const dir = fixture()
    try {
      git(dir, "tag", "v1.0.0", "main~2")
      const ran = checkAncestry("v1.0.0", "main", runIn(dir))
      expect(ran).toMatchObject({ ancestor: true, contains: false, missingCount: 2 })
      expect(ran.newestMissing).toEndWith(" fix: newest")
      expect(ancestryError(ran)).toContain("the newest " + git(dir, "rev-parse", "--short", "main") + " fix: newest")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a tag at main's tip passes", () => {
    const dir = fixture()
    try {
      git(dir, "tag", "v1.0.1", "main")
      const ran = checkAncestry("v1.0.1", "main", runIn(dir))
      expect(ran).toMatchObject({ ancestor: true, contains: true })
      expect(ancestryError(ran)).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
