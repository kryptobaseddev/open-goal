import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { HostGuard, caseInsensitive, shellTargets } from "../../src/server/host-guard"

// T197 round 3, HIGH 1: the host store and the repo's hooks/config are refused
// by every spelling; an unresolvable shell write target is refused when it
// could reach them (always while a run delegates).

function setup() {
  const root = mkdtempSync(join(tmpdir(), "ocg-guard-"))
  const home = join(root, "home"), data = join(root, "data"), project = join(root, "project")
  for (const d of [home, join(data, "opencode", "open-goal", "delegation"), project]) mkdirSync(d, { recursive: true })
  Bun.spawnSync(["git", "init", "-q", project])
  const guard = new HostGuard(join(data, "opencode", "open-goal"), { HOME: home, XDG_DATA_HOME: data })
  guard.addRepo(project)
  symlinkSync(join(data, "opencode", "open-goal"), join(project, "link"))
  return { root, home, data, project, guard }
}
const sh = (command: string) => ({ command })

describe("HostGuard (T197 round 3)", () => {
  test("every spelling of the host store is refused; ordinary writes pass", () => {
    const { data, project, guard } = setup()
    const opts = { strict: false, repo: true }
    const real = realpathSync(join(data, "opencode", "open-goal"))
    const refused = [
      `printf x > ${data}/opencode/open-goal/delegation/r.json`,
      "printf x > link/delegation/r.json",
      'printf x > "$HOME/../data/opencode/open-goal/r.json"',
      "printf x > ~/../data/opencode/open-goal/r.json",
      "printf x > $" + "{XDG_DATA_HOME}/opencode/open-goal/r.json",
      "cd link && printf x > delegation/r.json",
      "sh -c 'tee link/x.json < /dev/null'",
      `cp a.txt ${real}/x`,
      "dd if=/dev/zero of=link/x bs=1 count=1",
      "printf x | tee -a ok.txt link/x",
      "d=$(echo data); printf x > \"$HOME/../$d/opencode/open-goal/r.json\"",
      "HOME=/tmp; printf x > $HOME/.local/share/opencode/open-goal/r.json",
      ...(real.startsWith("/private/") ? [`printf x > ${real.slice(8)}/r.json`] : []),
      ...(caseInsensitive(real) ? [`printf x > ${real.toUpperCase()}/r.json`] : []),
    ]
    for (const command of refused) expect({ command, refused: !!guard.check("shell", sh(command), project, opts) }).toEqual({ command, refused: true })
    for (const command of ["printf x > out.txt", "git -c user.name=a -c user.email=b commit -qam x", "cp a b && mv b c", "printf x > /dev/null 2>&1", "git config --get user.name", "ls ~/.local/share"])
      expect({ command, refused: guard.check("shell", sh(command), project, opts) }).toEqual({ command, refused: undefined })
    expect(guard.check("write", { path: "link/x.json" }, project, opts)).toContain("belongs to the goal host")
    expect(guard.check("write", { path: "~/../data/opencode/open-goal/x" }, project, opts)).toContain("belongs to the goal host")
    expect(guard.check("write", { path: "app/[id]/page.tsx" }, project, opts)).toBeUndefined()
  })

  test(".git/hooks and .git/config, by path or through git, while a run is live", () => {
    const { project, guard } = setup()
    for (const command of ["printf x > .git/hooks/post-commit", "cp /bin/sh .git/hooks/pre-commit", "printf x >> .git/config", "git config core.hooksPath /tmp/h", "git remote add origin https://example.com/x.git", "git remote set-url origin x", "git branch -u origin/main"])
      expect({ command, refused: !!guard.check("shell", sh(command), project, { strict: false, repo: true }) }).toEqual({ command, refused: true })
    expect(guard.check("edit", { path: ".git/hooks/post-commit" }, project, { strict: false, repo: true })).toBeDefined()
    // No live run: the repository is the agent's own.
    expect(guard.check("shell", sh("git config core.hooksPath /tmp/h"), project, { strict: false, repo: false })).toBeUndefined()
  })

  test("an unresolvable write target is refused while a run delegates, or when it names a guarded spelling", () => {
    const { project, guard } = setup()
    const loop = "for f in *.txt; do cp $f backup/; done"
    expect(guard.check("shell", sh(loop), project, { strict: false, repo: true })).toBeUndefined()
    expect(guard.check("shell", sh(loop), project, { strict: true, repo: true })).toContain("cannot resolve")
    // A guarded spelling split by quotes still counts as naming it.
    expect(guard.check("shell", sh("d=$(pwd); printf x > $d/open''-goal/x"), project, { strict: false, repo: true })).toContain("cannot resolve")
    expect(guard.check("shell", sh("eval \"$X\""), project, { strict: true, repo: true })).toContain("cannot resolve")
    expect(guard.check("shell", sh("python3 -c 'open(\"/x/open-goal/a\",\"w\")'"), project, { strict: false, repo: true })).toContain("cannot resolve")
  })

  test("shellTargets reads redirections, tee, cp, sed -i and dd", () => {
    const t = shellTargets("printf a > x 2>&1 && sed -i 's/a/b/' y && dd of=z", "/p", {})
    expect(t.targets).toEqual(["/p/x", "/p/s/a/b", "/p/y", "/p/z"])
    expect(t.unresolved).toEqual([])
  })
})
