import { expect, test } from "bun:test"
import { deriveChangeSet } from "../../src/engine/cleo-bridge"

// git show --name-only -z and git status --porcelain=v1 -z print git-root-relative
// paths; cleo-sync runs bun test and records files: from the package dir. With
// the package at packages/goal of a monorepo, the change-set must be
// package-relative, or bun test resolves packages/goal/packages/goal/...
const gitOf = (map: Record<string, string>) => async (args: string[]) => map[args.join(" ")] ?? ""

test("deriveChangeSet returns package-relative paths when the package sits below the git root", async () => {
  const git = gitOf({
    "log --all --no-merges -i --grep T209 --format=%H%x00%s%x00%b%x01": "deadbeef\0fix(T209): x\x01",
    "rev-parse --show-prefix": "packages/goal/\n",
    "ls-files -z --full-name": "packages/goal/src/a.ts\0packages/goal/test/unit/a.test.ts\0packages/other/b.test.ts\0README.md\0",
    "show --name-only -z --format= deadbeef": "packages/goal/src/a.ts\0packages/goal/test/unit/a.test.ts\0packages/other/b.test.ts\0README.md\0",
    "status --porcelain=v1 -z --untracked-files=all": " M packages/goal/test/unit/w.test.ts\0?? packages/other/x.test.ts\0 M packages/goal/src/a.ts\0",
  })
  expect(await deriveChangeSet("T209", git)).toEqual({
    commit: "deadbeef",
    files: ["src/a.ts", "test/unit/a.test.ts"],
    testFiles: ["test/unit/a.test.ts", "test/unit/w.test.ts"],
  })
})

test("deriveChangeSet keeps paths unchanged at the git root", async () => {
  const git = gitOf({
    "ls-files -z --full-name": "src/a.ts\0test/unit/a.test.ts\0",
    "show --name-only -z --format= facefeed": "src/a.ts\0test/unit/a.test.ts\0",
    "status --porcelain=v1 -z --untracked-files=all": "?? test/unit/w.test.ts\0",
  })
  expect(await deriveChangeSet("T1", git, "facefeed")).toEqual({
    commit: "facefeed",
    files: ["src/a.ts", "test/unit/a.test.ts"],
    testFiles: ["test/unit/a.test.ts", "test/unit/w.test.ts"],
  })
})
