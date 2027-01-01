import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// T463: a goal in a checkout that others merge into is not told to undo their work.

const CLI = join(import.meta.dir, "../../dist/cli.js")
const root = mkdtempSync(join(tmpdir(), "ocg-t463-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

let made = 0
function goal() {
  const work = join(root, `p${made++}`), dir = join(work, ".cleo", "goals", "g")
  const env = { PATH: process.env.PATH ?? "", HOME: root, OCGOAL_CLEO_BIN: "/usr/bin/false", CLEO_HOOK_PROVIDER: "codex", CODEX_THREAD_ID: "s", OCGOAL_LINEAGE: join(root, "lineage.json"), OCGOAL_REGISTRY: join(root, "registry.json"), CLEO_GOAL_TICK_TIMEOUT_MS: "60000" }
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-c", "user.name=Other", "-c", "user.email=other@example.test", ...args], { cwd: work, encoding: "utf8" })
    if (r.status !== 0) throw new Error(r.stderr)
    return r.stdout.trim()
  }
  const ocg = (args: string[], input = "") => spawnSync("node", [CLI, ...args], { cwd: work, env, input, encoding: "utf8", timeout: 90_000 })
  const put = (path: string, text: string) => {
    mkdirSync(join(work, path, ".."), { recursive: true })
    writeFileSync(join(work, path), text)
  }
  mkdirSync(dir, { recursive: true })
  git("init", "-q", "-b", "main")
  put("src/a.txt", "a\n")
  put("oracle.txt", "o\n")
  put("done.txt", "d\n")
  put(".gitignore", ".cleo/\n")
  writeFileSync(join(dir, "goal.yaml"), "schema: goal/v1\nid: g\ntitle: g\nintent: {verbatim: g}\noutcome: g\nnon_goals: [z]\nprotect: [oracle.txt]\ncriteria:\n  - {id: C1, statement: s, check: {kind: file, path: done.txt}}\ninvariants:\n  - {id: I1, statement: src stays, check: {kind: diff, paths: [\"src/**\"]}}\nverification: {mode: host}\n")
  git("add", "-A")
  git("commit", "-q", "-m", "start")
  const started = ocg(["start", "g", "--session", "s", "--json"])
  if (started.status !== 0) throw new Error(started.stdout + started.stderr)
  /** The text the worker gets at the Stop after a claim; "" when the goal is complete and the session may end. */
  const claimed = () => {
    const claim = ocg(["claim", "--summary", "s", "--evidence", "C1=x"])
    if (claim.status !== 0) throw new Error(claim.stdout + claim.stderr)
    const out = ocg(["tick"], JSON.stringify({ hook_event_name: "Stop", session_id: "s", cwd: work })).stdout
    const answer = JSON.parse(out || "{}") as { decision?: string; reason?: string }
    return answer.decision === "block" ? answer.reason ?? "" : ""
  }
  const status = () => JSON.parse(ocg(["status", "g", "--json"]).stdout).status as string
  return { git, put, claimed, status }
}

test("files that others merged into the shared checkout are named with their commits and are to be left alone", () => {
  const g = goal()
  g.git("checkout", "-q", "-b", "theirs")
  for (let i = 0; i < 12; i++) g.put(`src/new${String(i).padStart(2, "0")}.txt`, "x\n")
  g.put("oracle.txt", "theirs\n")
  g.git("add", "-A")
  g.git("commit", "-q", "-m", "work of another agent")
  const sha = g.git("rev-parse", "HEAD")
  g.git("checkout", "-q", "main")
  g.git("merge", "-q", "--ff-only", "theirs")
  const text = g.claimed()
  expect(text).toContain("protected paths were modified: oracle.txt.")
  expect(text).toContain("and 2 more")
  expect(text).toContain(`${sha.slice(0, 12)} "work of another agent"`)
  expect(text).toContain("do not restore its files, revert it or reset the branch")
  expect(text).toContain("a git worktree of its own")
  expect(text).not.toContain("Restore them")
  expect(text).not.toContain("Not committed")
  expect(g.status()).toBe("running")
  expect(g.git("rev-parse", "HEAD")).toBe(sha)
}, 120_000)

test("a file with both another's commit and the worker's own edit names both", () => {
  const g = goal()
  g.put("src/a.txt", "a\ntheirs\n")
  g.git("commit", "-q", "-am", "work of another agent")
  const sha = g.git("rev-parse", "HEAD").slice(0, 12)
  g.put("src/a.txt", "a\ntheirs\nmine\n")
  const text = g.claimed()
  expect(text).toContain(`This came in through commits since the goal started (${sha} "work of another agent")`)
  expect(text).toContain("If a commit is yours, revert it with a new commit")
  expect(text).toContain("Not committed: src/a.txt. Undo only what you changed yourself")
  expect(text).toContain("src/a.txt also changed in a commit named above: take out your own lines only, and do not put the file back to what it was at the start")
}, 120_000)

test("the worker's own edit is still caught, and undoing it lets the goal complete", () => {
  const g = goal()
  g.put("src/a.txt", "mine\n")
  g.put("oracle.txt", "mine\n")
  const text = g.claimed()
  expect(text).toContain("Not committed: oracle.txt")
  expect(text).toContain("Not committed: src/a.txt")
  expect(text).toContain("Undo only what you changed yourself")
  expect(text).not.toContain("came in through commits")
  expect(g.status()).toBe("running")
  g.git("commit", "-q", "-am", "the worker commits it")
  expect(g.claimed()).toContain("the worker commits it")
  expect(g.status()).toBe("running")
  g.git("revert", "--no-edit", "HEAD")
  expect(g.claimed()).toBe("")
  expect(g.status()).toBe("complete")
}, 120_000)
