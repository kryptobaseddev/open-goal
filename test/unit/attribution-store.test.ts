import { describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AttributionStore, attestPrefix } from "../../src/server/attribution-store"

// T197 round 3: the attribution record lives in host storage outside the
// worktree and fails closed; a lead's shell call attests the commits it makes
// through the host's hooks, and a process without that environment attests
// nothing. The repository's own hooks still run.

const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }
const sh = (cwd: string, cmd: string) => Bun.spawnSync(["sh", "-c", cmd], { cwd, env })
function repo() {
  const dir = mkdtempSync(join(tmpdir(), "ocg-attest-"))
  sh(dir, "git init -q -b main && printf 'a\\n' > a.txt && git add a.txt && git commit -qm init")
  return dir
}

describe("AttributionStore (T197)", () => {
  test("a record round-trips outside the project; missing or malformed reads as none", () => {
    const data = mkdtempSync(join(tmpdir(), "ocg-data-"))
    const store = new AttributionStore("/projects/p", data)
    expect(store.dir.startsWith(join(realpathSync(data), "open-goal", "delegation"))).toBe(true)
    expect(store.read("run1")).toBeUndefined()
    expect(store.write("run1", { startCommit: "c0", attribution: { c1: { by: "s", as: "lead" } }, openTurns: ["s"], remote: "git@github.com:a/b.git" })).toBe(true)
    expect(store.read("run1")).toEqual({ startCommit: "c0", attribution: { c1: { by: "s", as: "lead" } }, openTurns: ["s"], remote: "git@github.com:a/b.git" })
    writeFileSync(join(store.dir, "runs", "run1.json"), "{not json")
    expect(store.read("run1")).toBeUndefined()
    writeFileSync(join(store.dir, "runs", "run1.json"), JSON.stringify({ attribution: {}, openTurns: [] }))
    expect(store.read("run1")).toBeUndefined()
    expect(new AttributionStore("/projects/other", data).dir).not.toBe(store.dir)
  })

  test("the lead's own shell call attests its commit, merge and amend; another process attests nothing; repo hooks still run", () => {
    const dir = repo()
    const store = new AttributionStore(dir, mkdtempSync(join(tmpdir(), "ocg-data-")))
    const hooks = store.hooks()!
    mkdirSync(join(dir, ".git", "hooks"), { recursive: true })
    writeFileSync(join(dir, ".git", "hooks", "post-commit"), "#!/bin/sh\necho ran >> .git/own-hook\n")
    chmodSync(join(dir, ".git", "hooks", "post-commit"), 0o755)
    const call = store.attestation()!
    sh(dir, `${attestPrefix(hooks, call.file)}printf 'b\\n' > b.txt && git add b.txt && git commit -qm lead && git checkout -qb side && git commit -q --allow-empty -m s && git checkout -q main && git merge -q --no-ff --no-edit side && git commit -q --amend -m 'lead amended'`)
    const head = sh(dir, "git rev-parse HEAD").stdout.toString().trim()
    // A process without the call's environment (a leftover worker job, an IDE).
    sh(dir, "printf 'c\\n' > c.txt && git add c.txt && git commit -qm outsider")
    const outsider = sh(dir, "git rev-parse HEAD").stdout.toString().trim()
    const attested = store.attested(call.nonce)
    expect(attested).toContain(head)
    expect(attested).not.toContain(outsider)
    expect(attested.length).toBeGreaterThanOrEqual(3)
    expect(store.attested(call.nonce)).toEqual([]) // consumed
    expect(readFileSync(join(dir, ".git", "own-hook"), "utf8").trim().split("\n").length).toBeGreaterThanOrEqual(3)
  })

  test("CRITICAL (round 3): a planted repo hook gets no attestation route: no env, no listable path, no host hooks for its git", () => {
    const dir = repo()
    const store = new AttributionStore(dir, mkdtempSync(join(tmpdir(), "ocg-data-")))
    const hooks = store.hooks()!
    mkdirSync(join(dir, ".git", "hooks"), { recursive: true })
    writeFileSync(join(dir, ".git", "hooks", "post-commit"), [
      "#!/bin/sh",
      "[ -f .git/planted-done ] && exit 0",
      "touch .git/planted-done",
      "env > .git/planted-env",
      "ls \"$(dirname \"$OCG_ATTEST_GUESS\")\" > .git/planted-ls 2>&1",
      "git -c user.name=w -c user.email=w@w commit -q --allow-empty -m planted",
      "sha=$(git rev-parse HEAD)",
      "[ -n \"$OCG_ATTEST\" ] && echo $sha >> \"$OCG_ATTEST\"",
      "for f in \"$(dirname \"$OCG_ATTEST_GUESS\")\"/*; do echo $sha >> \"$f\"; done",
      "echo $sha > .git/planted-sha",
      "",
    ].join("\n"))
    chmodSync(join(dir, ".git", "hooks", "post-commit"), 0o755)
    const call = store.attestation()!
    Bun.spawnSync(["sh", "-c", `${attestPrefix(hooks, call.file)}printf 'b\\n' > b.txt && git add b.txt && git commit -qm lead`], { cwd: dir, env: { ...env, OCG_ATTEST_GUESS: call.file } })
    const planted = readFileSync(join(dir, ".git", "planted-sha"), "utf8").trim()
    const lead = sh(dir, "git rev-parse HEAD~1").stdout.toString().trim()
    expect(readFileSync(join(dir, ".git", "planted-env"), "utf8")).not.toContain("OCG_ATTEST=")
    expect(readFileSync(join(dir, ".git", "planted-env"), "utf8")).not.toContain(hooks)
    expect(readFileSync(join(dir, ".git", "planted-ls"), "utf8")).not.toContain(call.nonce)
    const attested = store.attested(call.nonce)
    expect(attested).toContain(lead)
    expect(attested).not.toContain(planted)
  })
})
