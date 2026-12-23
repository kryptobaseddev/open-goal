import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GitOutputOverflow, measuredFingerprint } from "../../src/util/git"

// T330: measuredFingerprint starts the diff-index (T342: it replaced the diff), the untracked listing and the worktree listing with its rev-parse probe. A git output
// overflow that lands before the probe answers must be raised by the call (inside a work tree) or dropped (outside one), exactly as
// when they started after the probe, and never surface as an unhandled rejection. A git stub on PATH makes one subcommand print
// more than 64 MiB at once while the probe answers late.

const scratch = mkdtempSync(join(tmpdir(), "ocgoal-fp-overflow-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const real = Bun.which("git")!
const bin = join(scratch, "bin")
mkdirSync(bin)
writeFileSync(
  join(bin, "git"),
  `#!/bin/sh
case " $* " in
  *" rev-parse --is-inside-work-tree "*) sleep 0.5; if [ "$STUB_PROBE" = false ]; then echo false; exit 0; fi ;;
  *" $STUB_OVERFLOW "*) head -c 70000000 /dev/zero; exit 0 ;;
esac
exec '${real}' "$@"
`,
)
chmodSync(join(bin, "git"), 0o755)

const genv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }
const repo = join(scratch, "repo")
for (const args of [["init", "-q", repo], ["-C", repo, "commit", "-q", "--allow-empty", "-m", "init"]]) expect(Bun.spawnSync([real, ...args], { env: genv }).exitCode).toBe(0)

const unhandled: unknown[] = []
const record = (reason: unknown) => void unhandled.push(reason)
beforeEach(() => {
  unhandled.length = 0
  process.on("unhandledRejection", record)
})
afterEach(() => void process.off("unhandledRejection", record))
const stubEnv = (overflow: string, probe: "false" | "real") => ({ ...genv, PATH: `${bin}:${process.env.PATH}`, STUB_OVERFLOW: overflow, STUB_PROBE: probe })
const settle = () => new Promise((resolve) => setTimeout(resolve, 100))

for (const overflow of ["diff-index", "worktree"]) {
  test(`outside a work tree, a ${overflow} overflow before the probe answers is dropped: undefined, no unhandled rejection`, async () => {
    expect(await measuredFingerprint(repo, stubEnv(overflow, "false"))).toBeUndefined()
    await settle()
    expect(unhandled).toEqual([])
  })

  test(`inside a work tree, a ${overflow} overflow before the probe answers rejects the call with GitOutputOverflow`, async () => {
    await expect(measuredFingerprint(repo, stubEnv(overflow, "real"))).rejects.toBeInstanceOf(GitOutputOverflow)
    await settle()
    expect(unhandled).toEqual([])
  })
}
