# Spike T199: can the goal runtime load @cleocode/core in-process?

Date: 2026-12-21. Machine: macOS arm64, 64 GiB RAM. Core: cleocode packages/core/dist at 2026.12.13. CLI: cleo 2026.12.14.

Method: create, get and list a tasks_goal row through core's goal store (createGoal, getGoalById, listGoals) in a throwaway CLEO project. The project was created with `cleo init --here` under an isolated CLEO_HOME, so the real registry was untouched. Each runtime made 20 reads. The CLI baseline is 20 sequential calls of `cleo list --limit 1` in the same project.

Run it:

    CLEO_HOME=<tmp>/home CLEO_CORE_GOAL_STORE=<cleocode>/packages/core/dist/goal/store.js node spikes/core-inprocess/spike.mjs <tmp>/proj
    CLEO_HOME=<tmp>/home CLEO_CORE_GOAL_STORE=... bun spikes/core-inprocess/bun-custom-sqlite.mjs <tmp>/proj

## Results

| Runtime | Import (ms) | First call (ms) | Read median (ms) | Read p95 (ms) | Works |
|---|---|---|---|---|---|
| Node 24.21.0 | 487 | 149 | 0.256 | 5.6 | yes |
| Bun 1.4.2, system SQLite | 78 | n/a | n/a | n/a | **no**: "SQLite library was built with SQLITE_OMIT_LOAD_EXTENSION" when core opens DatabaseSync (store/dual-scope-db.js:1068) |
| Bun 1.4.2, Database.setCustomSQLite(brew 3.54.1) | 61 | 70 | 0.156 | 0.67 | yes |
| CLI baseline: cleo list --limit 1 | n/a | n/a | 28.4 | 300 | yes |
| CLI: cleo goal status (also spawns cleo-goal) | n/a | n/a | 953 | 1137 | yes |

Per call, in-process reads are about 110x (Node) to 180x (Bun) faster than the cheapest CLI read at the median, and about 50x to 450x faster at p95. Against today's cleo goal status path, which spawns a second bin, the gain is above 3,000x. The cost is a one-time import of 60 to 490 ms per process.

## Findings

1. **Node 24: works as is.** Core's engines field asks for node >=24.16. The runtime bin today allows >=22.14 and was not tested on 22.
2. **Bun (the OpenCode plugin host): blocked by default on macOS.** It works only with `Database.setCustomSQLite`, which is process-global. Inside OpenCode's process it would also swap the SQLite library under OpenCode's own bun:sqlite use, so it is not acceptable as a product fix. The fix belongs in CLEO core: open the tasks and goal store without extension loading (or with lazy loading only where an extension, such as vector search, is needed). With that change, Bun should work with the system SQLite. This needs a re-run after the core change.
3. **Two core copies.** Not exercised here. The rule for the ADR: the runtime must not bundle core. It resolves the host's core through a dynamic import, as a peerDependency, so that inside `cleo hook stop` the tick uses the hook's already-loaded core, and inside OpenCode the plugin loads the project's or the global CLEO install's core once. A second copy of drizzle and node:sqlite in one process would also mean two connections with separate WAL readers. That is safe for SQLite, but it doubles import cost.
4. **Fallback if 2 or 3 cannot be met:** one long-lived `cleo serve` per project (a Unix socket with LAFS envelopes). Its cost is a small multiple of the in-process figure (an IPC round trip, well under 1 ms), and it isolates the runtime from core's Node floor and SQLite build. The spike suggests a warm path already exists (the 28 ms median for cleo list against about 950 ms for cleo goal status), so the gap is in the goal path, not in CLEO in general.

## Recommendation for adr-097-a1

- Preconditions: core opens the tasks and goal DB without extension loading; a real `@cleocode/core/goal` export; the runtime depends on core as a peer through a dynamic import; Node floor 24.16 for the bin.
- Until the Bun precondition lands, the OpenCode plugin uses the `cleo serve` seam, and Node hosts (the Stop tick, the cleo-goal bin) use in-process.
