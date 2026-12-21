
const t0 = performance.now();
const core = process.env.CLEO_CORE_GOAL_STORE ?? '@cleocode/core/goal/store.js';
let store;
try { store = await import(core); } catch (e) { console.log(JSON.stringify({ phase: 'import', ok: false, error: String(e).slice(0, 400) })); process.exit(0) }
const tImport = performance.now() - t0;
const cwd = process.argv[2];
const out = { runtime: typeof Bun !== 'undefined' ? 'bun ' + Bun.version : 'node ' + process.version, importMs: +tImport.toFixed(1) };
try {
  const t1 = performance.now();
  const g = await store.createGoal({ goalKind: { kind: 'fuzzy' }, intent: 'spike', turnBudget: 5, criteria: ['C1'], owner: { sessionId: 's1', agentId: 'a1' } }, cwd);
  out.firstCallMs = +(performance.now() - t1).toFixed(1);
  const lat = [];
  for (let i = 0; i < 20; i++) { const t = performance.now(); await store.getGoalById(g.id ?? g.idempotencyKey, cwd); lat.push(performance.now() - t) }
  lat.sort((a, b) => a - b);
  out.getMedianMs = +lat[10].toFixed(3); out.getP95Ms = +lat[18].toFixed(3);
  const l = await store.listGoals(cwd, { sessionId: 's1', agentId: 'a1' });
  out.listed = l.length; out.ok = true; out.goalKeys = Object.keys(g).slice(0, 12);
} catch (e) { out.ok = false; out.error = String(e?.stack ?? e).slice(0, 800) }
console.log(JSON.stringify(out));
