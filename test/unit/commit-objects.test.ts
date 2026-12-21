import { describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { commitObjects, rangeCommits } from "../../src/util/git"

// T197 round 3, MEDIUM: the commit-object snapshot is streamed, async, and
// fails closed (undefined: nothing is credited) past its cap or on a git
// error; paths come back unquoted, so a non-ASCII protected path matches.

const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }
function repo() {
  const dir = mkdtempSync(join(tmpdir(), "ocg-objects-"))
  Bun.spawnSync(["sh", "-c", "git init -q -b main && git commit -q --allow-empty -m a && printf x > 'orácle-ü.txt' && git add -A && git commit -qm b && git commit-tree HEAD^{tree} -m loose > loose"], { cwd: dir, env })
  return dir
}

describe("commitObjects (T197)", () => {
  test("lists every commit object, unreachable ones included; fails closed at the cap or outside a repo", async () => {
    const dir = repo()
    const all = await commitObjects(dir)
    expect(all?.size).toBe(3)
    expect(all?.has(await Bun.file(join(dir, "loose")).text().then((s) => s.trim()))).toBe(true)
    expect(await commitObjects(dir, 2)).toBeUndefined()
    expect(await commitObjects(mkdtempSync(join(tmpdir(), "ocg-norepo-")))).toBeUndefined()
  })
  test("a non-ASCII path comes back as written", () => {
    const dir = repo()
    const commits = rangeCommits(dir, "HEAD~1", "HEAD")
    expect(commits?.[0]?.paths).toEqual(["orácle-ü.txt"])
  })
})
