import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { HostGuard, shellTargets } from "../../src/server/host-guard"

// T197 round 3, HIGH 1: the host store (records with the pinned remote, and
// the GitHub mirror) is refused by every spelling; an unresolvable shell write
// target is refused when its words name a guarded spelling.

function setup() {
  const root = mkdtempSync(join(tmpdir(), "ocg-guard-"))
  const home = join(root, "home"), data = join(root, "data"), project = join(root, "project")
  for (const d of [home, join(data, "opencode", "open-goal", "delegation"), project]) mkdirSync(d, { recursive: true })
  const guard = new HostGuard(join(data, "opencode", "open-goal"), { HOME: home, XDG_DATA_HOME: data })
  symlinkSync(join(data, "opencode", "open-goal"), join(project, "link"))
  return { root, home, data, project, guard }
}
const sh = (command: string) => ({ command })

describe("HostGuard (T197 round 3)", () => {
  test("HIGH 1 (round 8): every redirection form is a write target", () => {
    const { data, project, guard } = setup()
    const store = `${data}/opencode/open-goal/delegation`
    for (const op of [">&", "&>", "&>>", "2>", "2>>", "1<>", "<>", ">|", "2>|", ">", ">>"])
      for (const command of [`printf x ${op} ${store}/r.json`, `printf x ${op}${store}/r.json`])
        expect({ command, refused: !!guard.check("shell", sh(command), project) }).toEqual({ command, refused: true })
    for (const command of ["printf x 2>&1", "printf x >&2", "printf x 2>&-", "cat < in.txt", `cat < ${store}/r.json`])
      expect({ command, refused: guard.check("shell", sh(command), project) }).toEqual({ command, refused: undefined })
  })

  test("HIGH 2 (round 8): a write, move or remove of an ancestor of the store is refused; pointing at one is not", () => {
    const { root, data, project, guard } = setup()
    for (const command of [`ln -s ${data}/opencode p && printf x > p/open-goal/x`, `ln -s ${data} p`, `mv ${data}/opencode /tmp/x`, `rm -rf ${data}`, `rm -rf ${root}`, "rm -rf link/..", `cp -r /tmp/opencode ${data}`, `cp -r /tmp/opencode ${data}/`])
      expect({ command, refused: !!guard.check("shell", sh(command), project) }).toEqual({ command, refused: true })
    expect(guard.check("write", { path: `${data}/opencode` }, project)).toContain("belongs to the goal host")
    for (const command of [`cd ${data} && ls`, `ls ${data}`, "rm -rf node_modules", `mv a.txt ${root}/b.txt`])
      expect({ command, refused: guard.check("shell", sh(command), project) }).toEqual({ command, refused: undefined })
  })

  test("round 10: the copy family fails closed into a parent of the store, except a plain file copy", () => {
    const { root, data, project } = setup()
    // HOME is an ancestor of the store here.
    const guard = new HostGuard(join(data, "opencode", "open-goal"), { HOME: root, XDG_DATA_HOME: data })
    mkdirSync(join(root, "projects", "proj"), { recursive: true })
    for (const f of ["x", "a", "b"]) writeFileSync(join(project, f), f)
    symlinkSync(join(project, "x"), join(project, "xl"))
    mkdirSync(join(project, "src"))
    mkdirSync(join(project, "evil", "data"), { recursive: true })
    mkdirSync(join(project, "locked"), { mode: 0o000 })
    const plain = ["cp x ~/", "cp x ~", "cp a b ~/", "cp -fp x ~/", "mv x ~/", "cp xl ~/", "printf x > ~/notes.txt", "ln -s ~/projects/proj p", "ln -sf x ~/", "cp -r src ~/projects/", "rsync -a src ~/projects/"]
    for (const command of plain) expect({ command, refused: guard.check("shell", sh(command), project) }).toEqual({ command, refused: undefined })
    const refused = [
      "cp -R src ~/", "cp -r evil/data ~/", "rsync -a src/ ~/", "rsync -a evil/ ~/", "rsync x ~/",
      "rsync -a --delete src/ ~/", "rsync -aR src ~/", "cp --parents x ~/", "cp -t ~ x", "cp -t~ x", "cp --target-directory=~ x",
      "rsync -b --backup-dir=~/data src /tmp/out", "rsync -b --backup-dir ~/data src /tmp/out", "ln -sfh /tmp/evil ~/data", "ln -sfn /tmp/evil ~/data",
      "cp -R locked/ ~/", "cp missing ~/", "install -m 644 x ~/", "mv ~/data /tmp/x", "ln -s ~ p", "cp -r /tmp/opencode ~/data",
    ]
    for (const command of refused) expect({ command, refused: guard.check("shell", sh(command), project) ?? "" }).toEqual({ command, refused: expect.stringContaining("belongs to the goal host") })
    expect(guard.check("shell", sh("cp -R src ~/"), project)).toContain("copy into a parent of the goal store: use a plain file copy or a path outside it")
    for (const command of ["rm -rf ~", "rm -rf ~/data", "chmod -R 777 ~", "chown -R x ~/data"])
      expect({ command, refused: !!guard.check("shell", sh(command), project) }).toEqual({ command, refused: true })
  })

  test("round 11: a move's or hard link's source in the store is refused", () => {
    const { data, project, guard } = setup()
    const store = join(data, "opencode", "open-goal")
    writeFileSync(join(store, "r1.json"), "{}")
    writeFileSync(join(project, "x"), "x")
    for (const command of [`mv ${store}/r1.json /tmp/x`, `gmv ${store}/r1.json /tmp/x`, `mv -f ${store}/r1.json /tmp/x`, `ln ${store}/r1.json /tmp/hard`, `ln -f ${store}/r1.json /tmp/hard`, `mv -- ${store}/r1.json /tmp/x`])
      expect({ command, refused: !!guard.check("shell", sh(command), project) }).toEqual({ command, refused: true })
    for (const command of ["mv x /tmp/y", `ln -s ${store}/r1.json /tmp/look`])
      expect({ command, refused: guard.check("shell", sh(command), project) }).toEqual({ command, refused: undefined })
  })

  test("round 11: everything after -- is an operand, dash-named or not", () => {
    const { data, project, guard } = setup()
    writeFileSync(join(project, "x"), "x")
    symlinkSync(data, join(project, "-d"))
    for (const command of ["cp -R x -- -d", "rsync -a x -- -d", "cp -R -- -d /tmp/out"])
      expect({ command, refused: !!guard.check("shell", sh(command), project) }).toEqual({ command, refused: true })
    for (const command of ["mv -- x /tmp/y", "cp -- x /tmp/y"])
      expect({ command, refused: guard.check("shell", sh(command), project) }).toEqual({ command, refused: undefined })
  })

  test("round 12: a dangling symlink into the store is followed (shell redirect, cp, write tool)", () => {
    const { data, project, guard } = setup()
    const store = join(data, "opencode", "open-goal")
    symlinkSync(join(store, "gone.json"), join(project, "dangling"))
    symlinkSync("dangling", join(project, "hop"))
    symlinkSync(join(store, "missing-dir", "deeper"), join(project, "ddir"))
    writeFileSync(join(project, "x"), "x")
    for (const command of ["printf x > dangling", "printf x > hop", "cp x dangling", "printf x > ddir/f", "cp x ddir/"])
      expect({ command, refused: !!guard.check("shell", sh(command), project) }).toEqual({ command, refused: true })
    expect(guard.check("write", { path: "dangling" }, project)).toContain("belongs to the goal host")
    expect(guard.check("edit", { path: join(project, "hop") }, project)).toContain("belongs to the goal host")
    // A dangling link elsewhere, and a loop, stay ordinary.
    symlinkSync("/tmp/ocg-nowhere-x/y", join(project, "elsewhere"))
    symlinkSync("loop2", join(project, "loop1"))
    symlinkSync("loop1", join(project, "loop2"))
    for (const command of ["printf x > elsewhere", "printf x > loop1"])
      expect({ command, refused: guard.check("shell", sh(command), project) }).toEqual({ command, refused: undefined })
  })

  test("round 12: cd takes the word after -- as its directory", () => {
    const { data, project, guard } = setup()
    symlinkSync(join(data, "opencode", "open-goal"), join(project, "-s"))
    expect(guard.check("shell", sh("cd -- -s && printf x > r1.json"), project)).toContain("belongs to the goal host")
    expect(guard.check("shell", sh("cd -- . && printf x > r1.json"), project)).toBeUndefined()
  })

  test("T260: a trailing -- after the cd directory does not unset it", () => {
    const { data, project, guard } = setup()
    symlinkSync(join(data, "opencode", "open-goal"), join(project, "slink"))
    symlinkSync(join(data, "opencode", "open-goal"), join(project, "-s"))
    expect(shellTargets("cd slink -- && printf x > r1.json", project, {}).targets).toEqual([join(project, "slink", "r1.json")])
    expect(guard.check("shell", sh("cd slink -- && printf x > r1.json"), project)).toContain("belongs to the goal host")
    expect(guard.check("shell", sh("cd -L slink -- && printf x > r1.json"), project)).toContain("belongs to the goal host")
    expect(guard.check("shell", sh("cd -- -s && printf x > r1.json"), project)).toContain("belongs to the goal host")
    expect(guard.check("shell", sh("cd . -- && printf x > r1.json"), project)).toBeUndefined()
  })

  test("T262: cd - and cd -- - go to OLDPWD, an unknown directory, never <cwd>/- or HOME", () => {
    const { home, project, guard } = setup()
    for (const cd of ["cd -", "cd -- -", "cd -L -"]) {
      const found = shellTargets(`${cd} && printf x > r1.json`, project, { HOME: home })
      expect({ cd, targets: found.targets, unresolved: found.unresolved }).toEqual({ cd, targets: [], unresolved: [`cd -`, "r1.json"] })
      // Unknown, so a write that names the store is refused; a plain one is not.
      expect(guard.check("shell", sh(`${cd} && printf x > open-goal/r1.json`), project)).toContain("cannot resolve")
      expect(guard.check("shell", sh(`${cd} && printf x > r1.json`), project)).toBeUndefined()
    }
    // "cd -- -s" is still the directory -s, not OLDPWD.
    expect(shellTargets("cd -- -s && printf x > r1.json", project, {}).targets).toEqual([join(project, "-s", "r1.json")])
  })

  test("LOW 6 (round 8): case folds per path component, from the components whose directory ignores case", () => {
    // /Top ignores case; its sub-mount /Top/Data does not.
    const exists = (p: string) => ["/tOP", "/Top", "/Top/Data", "/Top/Data/store"].includes(p)
    const guard = new HostGuard("/Top/Data/store", {}, exists)
    expect(!!guard.check("shell", sh("printf x > /TOP/Data/store/r.json"), "/")).toBe(true)
    expect(guard.check("shell", sh("printf x > /Top/DATA/store/r.json"), "/")).toBeUndefined()
    expect(!!guard.check("shell", sh("printf x > /Top/Data/store/r.json"), "/")).toBe(true)
  })

  test("T273: a part that is not there yet folds as the directory above it does", () => {
    // /Top ignores case, /Top/Data does not; neither holds the guarded file yet.
    const exists = (p: string) => ["/tOP", "/Top", "/Top/Data"].includes(p)
    const guard = new HostGuard("/Top/Data/store", {}, exists, ["/Top/lineage.json", "/Top/Data/lineage.json"])
    expect(guard.check("shell", sh("printf x > /Top/LINEAGE.JSON"), "/")).toContain("the goal lineage store")
    expect(guard.check("shell", sh("printf x > /Top/lineage.json"), "/")).toContain("the goal lineage store")
    expect(guard.check("shell", sh("printf x > /Top/Data/LINEAGE.JSON"), "/")).toBeUndefined()
    expect(guard.check("shell", sh("printf x > /Top/Data/lineage.json"), "/")).toContain("the goal lineage store")
  })

  test("every spelling of the host store is refused; ordinary writes pass", () => {
    const { data, project, guard } = setup()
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
      'git -C "$HOME/../data/opencode/open-goal/delegation/p/mirror.git" update-ref refs/heads/main HEAD',
      ...(real.startsWith("/private/") ? [`printf x > ${real.slice(8)}/r.json`] : []),
      ...(real.toUpperCase() !== real && existsSync(real.toUpperCase()) ? [`printf x > ${real.toUpperCase()}/r.json`] : []),
    ]
    for (const command of refused) expect({ command, refused: !!guard.check("shell", sh(command), project) }).toEqual({ command, refused: true })
    for (const command of ["printf x > out.txt", "git -c user.name=a -c user.email=b commit -qam x", "cp a b && mv b c", "printf x > /dev/null 2>&1", "git config core.hooksPath .githooks", "printf x > .git/hooks/post-commit", "ls ~/.local/share"])
      expect({ command, refused: guard.check("shell", sh(command), project) }).toEqual({ command, refused: undefined })
    expect(guard.check("write", { path: "link/x.json" }, project)).toContain("belongs to the goal host")
    expect(guard.check("write", { path: "~/../data/opencode/open-goal/x" }, project)).toContain("belongs to the goal host")
    expect(guard.check("write", { path: "app/[id]/page.tsx" }, project)).toBeUndefined()
  })

  test("MEDIUM 4 (round 6): a glob or bracket is a target only when its literal directory can reach the store", () => {
    const { data, project, guard } = setup()
    for (const command of ["bun test *delegation*", 'git commit -m "open-goal [T197]"', "bun test test/unit/*delegation*.test.ts", "rm -f tmp/open-goal-*.log"])
      expect({ command, refused: guard.check("shell", sh(command), project) }).toEqual({ command, refused: undefined })
    for (const command of [`rm -rf ${data}/opencode/open-goal/delegation/*`, "rm -rf link/*", `rm -rf ${data}/opencode/*`, "cp x link/[a-z]*"])
      expect({ command, refused: !!guard.check("shell", sh(command), project) }).toEqual({ command, refused: true })
  })

  test("an unresolvable write target is refused only when it names a guarded spelling", () => {
    const { project, guard } = setup()
    expect(guard.check("shell", sh("for f in *.txt; do cp $f backup/; done"), project)).toBeUndefined()
    expect(guard.check("shell", sh('eval "$X"'), project)).toBeUndefined()
    // A guarded spelling split by quotes still counts as naming it.
    expect(guard.check("shell", sh("d=$(pwd); printf x > $d/open''-goal/x"), project)).toContain("cannot resolve")
    expect(guard.check("shell", sh("python3 -c 'open(\"/x/open-goal/a\",\"w\")'"), project)).toContain("cannot resolve")
  })

  test("shellTargets: redirections, every argument of a command that is not read-only, assignment values", () => {
    const t = shellTargets("printf a > x 2>&1 && cat r && dd of=z && GIT_DIR=/m git log", "/p", {})
    expect(t.targets).toEqual(["/p/x", "/p/of=z", "/p/z", "/p/log"])
    expect(t.points).toEqual(["/p/GIT_DIR=/m", "/m"])
    expect(t.unresolved).toEqual([])
  })

  test("HIGH C (round 5): deny by default: any command, env assignment or workdir aimed at the store is refused", () => {
    const { data, project, guard } = setup()
    const store = join(data, "opencode", "open-goal")
    const mirror = join(store, "delegation", "p", "mirror.git")
    for (const command of [
      `curl -o ${store}/delegation/p/runs/r.json https://example.com/x`,
      `curl --output=${store}/x https://example.com/x`,
      `wget -O ${store}/x https://example.com/x`,
      `wget -O${store}/x https://example.com/x`,
      `git clone https://example.com/x.git ${mirror}`,
      `git init --separate-git-dir ${mirror} /tmp/w`,
      `sqlite3 ${store}/x.db 'select 1'`,
      `hdiutil attach -mountpoint ${store}/m x.dmg`,
      `GIT_DIR=${mirror} git update-ref refs/heads/main HEAD`,
      `GIT_WORK_TREE=${store} git checkout .`,
      `env GIT_DIR=${mirror} git fetch x`,
      `export GIT_DIR=${mirror}; git fetch x`,
      `M=${store}/x some-tool`,
      "cd link && ls",
    ]) expect({ command, refused: !!guard.check("shell", sh(command), project) }).toEqual({ command, refused: true })
    expect(guard.check("shell", { command: "git update-ref refs/heads/main HEAD", workdir: mirror }, project)).toContain("run inside it")
    expect(guard.check("shell", { command: "ls", workdir: "link/delegation" }, project)).toContain("belongs to the goal host")
    // Reading it stays allowed, and so does ordinary work.
    for (const command of [`ls ${store}`, `cat ${store}/x`, `grep -r x ${store}`, "curl -o out.html https://example.com", "git clone https://example.com/x.git vendor/x"])
      expect({ command, refused: guard.check("shell", sh(command), project) }).toEqual({ command, refused: undefined })
  })
})

// T214: the goal lineage store is one file only the host may write. It is
// guarded as the store is, except that only the file itself is "inside" it:
// the copy family is parsed for real, so a restore into its directory under
// its name is caught, with -t too; a move or removal of its directory is
// refused; and a corrupt copy moved beside it can still be removed.
describe("HostGuard with one file guarded (T214)", () => {
  function withLineage() {
    const { root, home, data, project } = setup()
    const file = join(home, ".local", "share", "opencode", "goal-lineage.json")
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, "{}\n")
    // a backup left by the owner: the plausible restore accident
    mkdirSync(join(home, "backup"), { recursive: true })
    writeFileSync(join(project, "notes.txt"), "notes\n") // an ordinary file, for an ordinary copy
    writeFileSync(join(home, "backup", "goal-lineage.json"), "{}\n")
    const guard = new HostGuard(join(data, "opencode", "open-goal"), { HOME: home, XDG_DATA_HOME: data }, undefined, [file])
    // A destination that is neither under the store nor above it. Not a system
    // temp directory: on some machines that is the ancestor of both trees, and
    // a copy into an ancestor of the store is the store's own refusal.
    const elsewhere = join(root, "elsewhere")
    mkdirSync(elsewhere, { recursive: true })
    return { root, home, data, project, file, guard, elsewhere }
  }

  test("every write to the file is refused by its real path, a copy into its directory under its name included, with or without a trailing comment", () => {
    const { project, file, guard } = withLineage()
    const refused = (command: string) => guard.check("shell", sh(command), project)
    for (const command of [
      `echo '{}' > ${file}`,
      `echo '{}' >>~/.local/share/opencode/goal-lineage.json`,
      `tee -a ~/.local/share/opencode/goal-lineage.json`,
      `rm -f ${file}`,
      `mv tmp.json ${file}`,
      `cp /tmp/x ${file}`,
      `cp /tmp/x ${file} # restore`,
      `cp ~/backup/goal-lineage.json ~/.local/share/opencode/`,
      `cp ~/backup/goal-lineage.json ${dirname(file)}/`,
      `cp -t ~/.local/share/opencode ~/backup/goal-lineage.json`,
      `cp notes.txt ${file}`,
      `cd ~/.local/share/opencode && echo '{}' > goal-lineage.json`,
      // a restore from a backup that is not there any more still names the directory
      `cp ~/gone/goal-lineage.json ~/.local/share/opencode/`,
      // the directory itself: moved or removed, the file goes with it
      `mv ~/.local/share/opencode /tmp/x`,
      `rm -rf ~/.local/share/opencode`,
    ]) expect({ command, refused: !!refused(command) }, command).toEqual({ command, refused: true })
    expect(refused(`cp /tmp/x ${file} # restore`)).toContain("the goal lineage store, which is written only by the engine")
    expect(refused(`cp ~/backup/goal-lineage.json ~/.local/share/opencode/`)).toContain("the copy would replace it")
    expect(refused(`cp -t ~/.local/share/opencode ~/backup/goal-lineage.json`)).toContain("a copy into its directory")
  })

  test("reading it, copying from it, an ordinary file beside it, and removing a copy moved aside are not writes to it", () => {
    const { project, file, guard, elsewhere } = withLineage()
    const refused = (command: string) => guard.check("shell", sh(command), project)
    for (const command of [
      `cat ${file}`,
      `grep -c x ${file}`,
      `cp ${file} ${elsewhere}/lineage-copy.json`,
      `cp ${file} ${elsewhere}/a && cp ${elsewhere}/b ${elsewhere}/c`,
      // a copy moved aside, or a backup, is not the file: it can be removed, or moved away
      `rm -f ${file}.corrupt-1712345678901`,
      `mv ${file}.corrupt-1712345678901 ${elsewhere}/`,
      `ls ~/.local/share/opencode`,
      `cd ~/.local/share/opencode && ls`,
      `cp notes.txt ~/.local/share/opencode/`,
      `sed -i '' x goal-lineage.json`,
    ]) expect({ command, refused: refused(command) }, command).toEqual({ command, refused: undefined })
  })

  test("the edit and write tools are refused the file, by path or through a leading ~; a copy moved aside is not the file", () => {
    const { project, file, guard } = withLineage()
    expect(guard.check("write", { path: file }, project)).toContain("the goal lineage store, which is written only by the engine")
    expect(guard.check("edit", { path: "~/.local/share/opencode/goal-lineage.json" }, project)).toContain("written only by the engine")
    expect(guard.check("write", { path: `${file}.corrupt-1` }, project)).toBeUndefined()
    expect(guard.check("write", { path: "src/app.ts" }, project)).toBeUndefined()
    expect(guard.covers(file, project)).toBe(true)
    expect(guard.covers(join(dirname(file), "other.json"), project)).toBe(false) // only the file itself is inside it
    expect(guard.covers(dirname(file), project, true)).toBe(true) // its directory reaches it, as a parent reaches the store
    expect(guard.covers(dirname(file), project)).toBe(false) // …and is not refused for a cd or a read
  })

  test("T273: a glob in the file's directory reaches it when it can name it, so a copy moved aside stays removable, in the default and the XDG_DATA_HOME layouts", () => {
    const { root, home, data, project, file, guard } = withLineage()
    // the XDG_DATA_HOME layout: the file beside the goal host's own store, both under data/opencode
    const xdgFile = join(data, "opencode", "goal-lineage.json")
    writeFileSync(xdgFile, "{}\n")
    const xdg = new HostGuard(join(data, "opencode", "open-goal"), { HOME: home, XDG_DATA_HOME: data }, undefined, [xdgFile])
    for (const [layout, g, dir] of [["default", guard, "~/.local/share/opencode"], ["default", guard, dirname(file)], ["xdg", xdg, join(data, "opencode")]] as const) {
      expect(g.check("shell", sh(`rm -f ${dir}/goal-*`), project)).toContain("the goal lineage store")
      for (const command of [`rm -f ${dir}/goal-*`, `rm -f ${dir}/*.json`, `rm -f ${dir}/goal-lineage.jso?`, `rm -f ${dir}/[g]oal-lineage.json`, `mv ${dir}/* /tmp/x`, `rm -rf ${dir}/../*`])
        expect({ layout, command, refused: g.check("shell", sh(command), project) ?? "" }).toEqual({ layout, command, refused: expect.stringMatching(/the goal lineage store|the goal host/) })
      for (const command of [`rm -f ${dir}/goal-lineage.json.corrupt-*`, `rm -f ${dir}/*.corrupt-*`, `rm -f ${dir}/goal-registry.*`, `rm -f ${dir}/goal-lineage.json/*`])
        expect({ layout, command, refused: g.check("shell", sh(command), project) }).toEqual({ layout, command, refused: undefined })
    }
    // the host's own directory keeps its rule: a glob that can name it reaches it
    expect(xdg.check("shell", sh(`rm -rf ${data}/opencode/open-*`), project)).toContain("belongs to the goal host")
    expect(xdg.check("shell", sh(`rm -rf ${root}/*/opencode`), project)).toContain("belongs to the goal host")
  })

  test("T273 (review round 2): a pattern the name match cannot read for sure, or that can match a symlink, fails closed", () => {
    const { root, data, project } = withLineage()
    const xdgFile = join(data, "opencode", "goal-lineage.json")
    writeFileSync(xdgFile, "{}\n")
    writeFileSync(`${xdgFile}.corrupt-1`, "{ not json")
    const guard = new HostGuard(join(data, "opencode", "open-goal"), { HOME: join(root, "home"), XDG_DATA_HOME: data }, undefined, [xdgFile])
    symlinkSync(join(data, "opencode"), join(root, "lnk-x"))
    symlinkSync(xdgFile, join(data, "opencode", "lnk-l"))
    for (const command of [
      `rm -f ${data}/opencode/[[:alpha:]]oal-lineage.json`,
      `rm -rf ${data}/opencode/[[:alpha:]]pen-goal`,
      `rm -rf ${data}/{foo/bar,opencode/open-goal}`,
      `rm -rf ${data}/openc*/../opencode/open-goal`,
      `rm -rf ${data}/openc*/./open-goal`,
      `rm -rf ${root}/lnk-*/open-goal`,
      `printf x > ${data}/opencode/lnk-*`,
    ]) expect({ command, refused: !!guard.check("shell", sh(command), project) }).toEqual({ command, refused: true })
    // a copy moved aside is still not the file, with the links beside it
    for (const command of [`rm -f ${data}/opencode/goal-lineage.json.corrupt-*`, `rm -f ${data}/opencode/*.corrupt-*`])
      expect({ command, refused: guard.check("shell", sh(command), project) }).toEqual({ command, refused: undefined })
  })

  test("T291: a zsh or extglob alternation near a guarded path fails closed; subshells are still read as subshells; a copy moved aside stays removable", () => {
    const { home, data, project, guard: homeGuard } = withLineage()
    const xdgFile = join(data, "opencode", "goal-lineage.json")
    writeFileSync(xdgFile, "{}\n")
    writeFileSync(`${xdgFile}.corrupt-1`, "{ not json")
    const guard = new HostGuard(join(data, "opencode", "open-goal"), { HOME: home, XDG_DATA_HOME: data }, undefined, [xdgFile])
    const dir = join(data, "opencode")
    const STORE = join(dir, "open-goal")
    const refused = (g: HostGuard, command: string) => ({ command, refused: !!g.check("shell", sh(command), project) })
    // the subshell forms main refuses stay refused
    for (const command of [
      `time (rm -rf ${STORE})`,
      `time -p (rm -rf ${STORE})`,
      `!(rm -rf ${STORE})`,
      `if true;then(rm -rf ${STORE});fi`,
      `if(rm -rf ${STORE});then :;fi`,
      `while(rm -rf ${STORE});do :;done`,
      `until(rm -rf ${STORE});do :;done`,
      `for x in 1;do(rm -rf ${STORE});done`,
      `if false;then :;else(rm -rf ${STORE});fi`,
      `ls ( ) { rm -rf ${STORE}; }; ls`,
      `coproc (rm -rf ${STORE})`,
      `repeat 2 (rm -rf ${STORE})`,
      `ls @(\\(|a) ; rm -rf ${STORE}; echo \\)`,
    ]) expect(refused(guard, command)).toEqual({ command, refused: true })
    // the alternation forms
    for (const command of [
      `rm -rf ${dir}/open-(goal|x)`,
      `rm -rf ${dir}/@(open-goal|x)`,
      `rm -rf ${dir}/+(open-goal)`,
      `rm -rf ${dir}/!(x)`,
      `rm -rf ${dir}/*(open-goal)`,
      `rm -rf ${dir}/?(o)pen-goal`,
      `rm -f ${dir}/goal-lineage.(json|x)`,
      `rm -f ${dir}/@(goal-lineage.json|x)`,
      `rm -rf ${data}/open(code|x)/open-goal`,
      `cd ${dir} && rm -f (goal-lineage.json|x)`,
      `printf x > ${dir}/goal-lineage.(json)`,
    ]) expect(refused(guard, command)).toEqual({ command, refused: true })
    for (const command of ["rm -rf $HOME/.local/share/opencode/open-(goal|x)", 'rm -rf "$HOME/.local/share/opencode"/(goal-lineage.json|x)', "rm -f ~/.local/share/opencode/@(goal-lineage.json|x)"])
      expect(refused(homeGuard, command)).toEqual({ command, refused: true })
    // round 3: a write's redirection target counts whatever the command; a delete under HOME is refused
    for (const command of ["rm -rf ~/@(a|b)", "cd ~ && rm -rf @(a|b)"]) expect(refused(homeGuard, command)).toEqual({ command, refused: true })
    for (const command of [`echo x > ${dir}/(goal-lineage.json|x)`, `cat <<EOF > ${dir}/@(goal-lineage.json|x)\nbody\nEOF`, `cat <<'EOF'\nprint(1)\nEOF\nrm -rf ${dir}/@(open-goal|x)`])
      expect(refused(guard, command)).toEqual({ command, refused: true })
    // round 3: no false refusal of a heredoc body or a read-only command that main allows
    for (const command of ["cd ~ && python3 - <<'EOF'\nprint(1)\nEOF", "cd ~ && cat <<-EOF\n\tsee open-(goal|x) and f(1)\n\tEOF", "ls ~/*(/)", "cat ~/.local/share/opencode/@(goal-lineage.json|x)"])
      expect({ command, refused: homeGuard.check("shell", sh(command), project) }).toEqual({ command, refused: undefined })
    // round 4: an input redirection reads its target; sudo and env options are skipped; a quoted
    // heredoc delimiter with a space is read whole
    for (const command of [`cat < ${dir}/@(goal-lineage.json|x)`, `wc -l < ${dir}/open-(goal|x)`, `head -1 < ${dir}/@(open-goal|x)`, `sudo -n cat ${dir}/@(goal-lineage.json|x)`, `env -i cat ${dir}/@(goal-lineage.json|x)`, `sudo -u root head ${dir}/@(goal-lineage.json|x)`])
      expect({ command, refused: guard.check("shell", sh(command), project) }).toEqual({ command, refused: undefined })
    for (const command of ["cat < ~/@(a|b)", 'cd ~ && cat <<"END X"\nprint(1) open-(goal|x)\nEND X'])
      expect({ command, refused: homeGuard.check("shell", sh(command), project) }).toEqual({ command, refused: undefined })
    for (const command of [`cat <> ${dir}/@(goal-lineage.json|x)`, `sudo -n rm -f ${dir}/@(goal-lineage.json|x)`, `env -i rm -rf ${dir}/@(open-goal|x)`, `for f in ${dir}/@(open-goal|x); do rm -rf "$f"; done`, `cat <<"END X"\nbody\nEND X\nrm -rf ${dir}/@(open-goal|x)`])
      expect(refused(guard, command)).toEqual({ command, refused: true })
    for (const command of [`cat ${dir}/open-(goal|x)/f`, `ls ${dir}/@(open-goal|x)`, `head -n 3 ${dir}/@(goal-lineage.json|x)`, `grep -r x ${dir}/open-(goal|x) 2>&1 | wc -l`])
      expect({ command, refused: guard.check("shell", sh(command), project) }).toEqual({ command, refused: undefined })
    // harmless: a copy moved aside, project-local globs and groups, functions, subshells, prose
    for (const command of [
      `rm -f ${dir}/goal-lineage.json.corrupt-*`,
      `rm -f ${dir}/*.corrupt-*`,
      "rm -f tmp/@(a|b).log",
      "rm -f tmp/open-(goal|x).log",
      "f() { ls; }",
      "(cd tmp && ls)",
      "(ls | grep x)",
      "time (ls)",
      "if true;then(echo hi);fi",
      "echo $(pwd) && diff <(ls|sort) notes.txt",
      "cat <<EOF\nopen-goal (the plugin\nEOF",
      'git commit -m "open-goal (the plugin)"',
      "ls # open-goal (the plugin",
    ]) expect({ command, refused: guard.check("shell", sh(command), project) }).toEqual({ command, refused: undefined })
  })

  test("T294: a process substitution's command is read as a subshell; harmless ones stay allowed", () => {
    const { data, project, file, guard } = withLineage()
    const STORE = join(data, "opencode", "open-goal")
    for (const command of [
      `cat <(rm -rf ${STORE})`,
      `cat >(rm -rf ${STORE})`,
      `cat < <(rm -rf ${STORE})`,
      `echo x > >(rm -rf ${STORE})`,
      `diff <(ls) <(printf x > ${STORE}/runs/r.json)`,
      `cat <(cat <(rm -f ${file}))`,
      `tee >(gzip > ${STORE}/o.gz) < notes.txt`,
      `cp <(echo x) ${file}`,
      `cat <(rm -rf ${STORE}`,
      // round 2: forms main refuses stay refused (the flat parse is main's)
      `rm -rf ${STORE} # <(`,
      `rm -rf ${STORE} "<("`,
      `rm -rf ${STORE} <(ls | grep '(')`,
      `cd ${join(data, "opencode")} && cat <(cd /tmp) && rm -rf open-goal`,
      `cat <(case x in x) rm -rf ${STORE};; esac)`,
      `cd ${join(data, "opencode")} && cat <(rm -rf open-goal)`,
    ]) expect({ command, refused: !!guard.check("shell", sh(command), project) }).toEqual({ command, refused: true })
    for (const command of ["diff <(ls a) <(ls b)", "cat <(sort f)", `diff <(ls ${STORE}) <(cat ${file})`, "tee >(wc -l) < notes.txt", "sort <(ls) > out.txt"])
      expect({ command, refused: guard.check("shell", sh(command), project) }).toEqual({ command, refused: undefined })
  })

  test("T294 follow-up: 12 nested process substitutions, each with a cd, are judged fast and the same; past the cap the guard refuses", () => {
    const { data, project, guard } = withLineage()
    const STORE = join(data, "opencode", "open-goal")
    const nest = (levels: number, body: string) => {
      let command = body
      for (let i = levels; i >= 1; i--) command = `cd ${project}/d${i} && cat <(${command})`
      return command
    }
    const started = performance.now()
    expect(guard.check("shell", sh(nest(12, "ls")), project)).toBeUndefined()
    expect(guard.check("shell", sh(nest(12, `rm -rf ${STORE}`)), project)).toBeString()
    expect(performance.now() - started).toBeLessThan(500)
    // Deeper than the cap is not read: it fails closed, harmless or not.
    expect(guard.check("shell", sh(nest(40, "ls")), project)).toContain("nested too deeply")
  })

  test("T306: a distinct relative cd at each of 16 nested process substitutions is bounded by the check budget", () => {
    const { data, project, guard } = withLineage()
    const STORE = join(data, "opencode", "open-goal")
    const nest = (levels: number, body: string) => {
      let command = body
      for (let i = levels; i >= 1; i--) command = `cd d${i}; cat <(${command})`
      return command
    }
    const started = performance.now()
    // Each level doubles the directories to read from, so 16 levels pass the budget and fail closed.
    expect(guard.check("shell", sh(nest(16, "ls")), project)).toContain("too many to read")
    expect(guard.check("shell", sh(nest(16, `rm -rf ${STORE}`)), project)).toBeString()
    expect(performance.now() - started).toBeLessThan(500)
    // Within the budget the same shape is still judged.
    expect(guard.check("shell", sh(nest(4, "ls")), project)).toBeUndefined()
    expect(guard.check("shell", sh(nest(4, `rm -rf ${STORE}`)), project)).toBeString()
  })

  test("the store keeps its rule, the file keeps its own, and neither borrows the other's", () => {
    const { data, project, file, guard } = withLineage()
    const store = join(data, "opencode", "open-goal")
    expect(guard.check("write", { path: `${store}/runs/x.json` }, project)).toContain("belongs to the goal host")
    expect(guard.check("shell", sh(`mv ${data}/opencode /tmp/x`), project)).toContain("belongs to the goal host")
    expect(guard.check("shell", sh(`mv ${dirname(file)} /tmp/x`), project)).toContain("the goal lineage store")
    expect(guard.check("shell", sh(`rm -rf ${data}`), project)).toContain("belongs to the goal host")
    expect(guard.check("write", { path: join(store, "..", "sibling") }, project)).toBeUndefined()
    expect(guard.check("write", { path: join(dirname(file), "other.json") }, project)).toBeUndefined()
  })
})
