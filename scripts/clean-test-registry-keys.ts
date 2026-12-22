// T265 — a one-off cleanup of the machine's goal registry
// (~/.local/share/opencode/goal-registry.json, or OCGOAL_REGISTRY). The
// real-model dogfood drivers (scripts/real-model-goal-dogfood.ts and
// scripts/real-model-amendment-dogfood.ts) run their QA projects in temporary
// roots, <tmpdir>/opencode/real-model-goal-* and real-model-amendment-*, on the
// owner's live OpenCode service, so that service's plugin indexed them in the
// real registry. This lists exactly those project keys (a direct child of the
// temp dir's opencode folder, under any of its spellings, with a dogfood
// prefix) and removes them only with --apply. Nothing else is touched: a
// real-model-* project outside the temp dir, or a goal slug such as
// real-model-dogfood-evidence, is kept. The registry is a derived index, so a
// removed key loses no goal data.
//
// Usage: bun scripts/clean-test-registry-keys.ts [--apply]
import { realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { Registry, type RegistryData } from "../src/engine/registry"

/** The temp dir's opencode folder under every spelling (macOS: /var/folders = /private/var/folders). */
export function dogfoodRoots(temp = tmpdir()): Set<string> {
  const roots = new Set<string>()
  let real = temp
  try {
    real = realpathSync(temp)
  } catch {
    // a temp dir that does not exist (yet) has only the spellings given
  }
  for (const dir of [temp, real]) {
    const clean = dir.replace(/\/+$/, "")
    roots.add(clean)
    if (clean.startsWith("/private/var/")) roots.add(clean.slice("/private".length))
    else if (clean.startsWith("/var/")) roots.add(`/private${clean}`)
  }
  return new Set([...roots].map((dir) => join(dir, "opencode")))
}

/** True for a registry project key that a real-model dogfood driver created. */
export function isDogfoodKey(project: string, roots = dogfoodRoots()): boolean {
  return roots.has(dirname(project)) && /^real-model-(goal|amendment)-/.test(basename(project))
}

export function dogfoodKeys(data: RegistryData, roots = dogfoodRoots()): string[] {
  return Object.keys(data.projects).filter((project) => isDogfoodKey(project, roots))
}

if (import.meta.main) {
  const apply = process.argv.includes("--apply")
  const registry = new Registry()
  const data = registry.read()
  const keys = dogfoodKeys(data)
  console.log(`${registry.path}: ${keys.length} real-model dogfood project key(s)`)
  for (const project of keys) console.log(`  ${project} (${Object.keys(data.projects[project]!.goals).join(", ")})`)
  if (!apply) {
    if (keys.length) console.log("Dry run: nothing removed. Re-run with --apply to remove these keys.")
  } else {
    for (const project of keys) for (const slug of Object.keys(registry.read().projects[project]?.goals ?? {})) registry.remove(project, slug)
    console.log(`Removed ${keys.length} key(s).`)
  }
}
