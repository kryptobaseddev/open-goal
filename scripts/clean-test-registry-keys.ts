// T265 — a one-off cleanup of the machine's goal registry
// (~/.local/share/opencode/goal-registry.json, or OCGOAL_REGISTRY). The
// real-model dogfood drivers (scripts/real-model-*-dogfood.ts) run their QA
// projects in temporary roots named real-model-goal-* and
// real-model-amendment-* on the owner's live OpenCode service, so that
// service's plugin indexed them in the real registry. This lists every project
// key whose directory name starts with real-model- and removes those keys only
// with --apply. Nothing else in the registry is touched; the registry is a
// derived index, so a removed key loses no goal data.
//
// Usage: bun scripts/clean-test-registry-keys.ts [--apply]
import { basename } from "node:path"
import { Registry } from "../src/engine/registry"

const apply = process.argv.includes("--apply")
const registry = new Registry()
const keys = Object.keys(registry.read().projects).filter((project) => basename(project).startsWith("real-model-"))

console.log(`${registry.path}: ${keys.length} real-model-* project key(s)`)
for (const project of keys) console.log(`  ${project} (${Object.keys(registry.read().projects[project]!.goals).join(", ")})`)

if (!apply) {
  if (keys.length) console.log("Dry run: nothing removed. Re-run with --apply to remove these keys.")
} else {
  for (const project of keys) for (const slug of Object.keys(registry.read().projects[project]?.goals ?? {})) registry.remove(project, slug)
  console.log(`Removed ${keys.length} key(s).`)
}
