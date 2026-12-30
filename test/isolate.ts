// T214 — test isolation for the goal lineage store (src/engine/lineage-store.ts).
// `ocg start` writes it, by default under the real HOME, and a test that spawns
// the bin inherits this process's environment. So every `bun test` run in this
// repository points the store at a temporary file first; a test that wants a
// file of its own names it in the environment it passes. A server never
// inherits it: test/host/harness.ts strips it, so a server proves the default
// path under its own temporary HOME.
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// T440: a test that ages a run must not depend on when the computer it runs on was started.
process.env.OCGOAL_BOOTED_AT = "0"

// Assigned whatever the shell exported (T273): a store named outside the run is never a test's.
process.env.OCGOAL_LINEAGE = join(mkdtempSync(join(tmpdir(), "ocgoal-lineage-")), "goal-lineage.json")

// T265: the goal registry (src/engine/registry.ts) too, unconditionally: a
// registry path set in the developer's shell may be the real one. Every engine
// this process builds, every bin it spawns and every host server (which
// inherits this environment) writes a temporary registry; a test that wants a
// file of its own names it (test/host/goal.helpers.ts does, per host).
process.env.OCGOAL_REGISTRY = join(mkdtempSync(join(tmpdir(), "ocgoal-registry-")), "goal-registry.json")
