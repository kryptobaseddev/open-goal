import { describe, expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { dogfoodKeys, dogfoodRoots, isDogfoodKey } from "../../scripts/clean-test-registry-keys"
import type { RegistryData } from "../../src/engine/registry"

// T265: the one-off cleanup lists only the real-model dogfood drivers' temp
// roots, never a real project or goal that happens to share the prefix.
describe("clean-test-registry-keys matcher (T265)", () => {
  const temp = join(realpathSync(tmpdir()), "opencode")
  const entry = { title: "t", status: "complete", updatedAt: 1 }
  const project = (...slugs: string[]) => ({ goals: Object.fromEntries(slugs.map((s) => [s, entry])), updatedAt: 1 })

  test("lists temp dogfood roots and keeps everything else", () => {
    const data: RegistryData = {
      version: 1,
      projects: {
        [join(temp, "real-model-goal-yhp4rE")]: project("qa-interview"),
        [join(temp, "real-model-amendment-1CYXVj")]: project("qa-chat-amend"),
        "/Users/someone/projects/real-model-research": project("research"),
        "/Users/someone/projects/opencode-goal": project("real-model-dogfood-evidence"),
        [join(temp, "real-model-research")]: project("other"),
        [join(temp, "nested", "real-model-goal-x")]: project("qa"),
      },
    }
    expect(dogfoodKeys(data).sort()).toEqual([join(temp, "real-model-amendment-1CYXVj"), join(temp, "real-model-goal-yhp4rE")])
  })

  test("accepts the macOS /var and /private/var spellings of the same temp dir", () => {
    const roots = dogfoodRoots("/var/folders/ab/xyz/T/")
    for (const spelling of ["/var/folders/ab/xyz/T", "/private/var/folders/ab/xyz/T"])
      expect(isDogfoodKey(join(spelling, "opencode", "real-model-goal-abc"), roots)).toBe(true)
    expect(isDogfoodKey("/var/folders/ab/xyz/real-model-goal-abc", roots)).toBe(false)
  })
})
