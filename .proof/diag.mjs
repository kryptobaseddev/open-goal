import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path'; import { tmpdir } from 'node:os';
const [cli, label, mode, runs] = process.argv.slice(2);
const dir = mkdtempSync(join(tmpdir(), 'diag-')), p = join(dir, 'p');
mkdirSync(join(p, '.cleo/goals/g'), { recursive: true }); execFileSync('git', ['init', '-q', p]);
writeFileSync(join(p, '.cleo/goals/g/goal.yaml'), 'schema: goal/v1\nid: g\ntitle: g\nintent: {verbatim: g}\noutcome: g\nnon_goals: [z]\ncriteria:\n  - {id: C1, statement: s, check: {kind: file, path: f}}\n');
const press = readFileSync(new URL('press.mjs', import.meta.url), 'utf8') + `
import { appendFileSync } from "node:fs"
const t0 = performance.now(), note = (s) => appendFileSync(process.env.DIAG_LOG, s + "@" + Math.round(performance.now() - t0) + " ")
const exit = process.exit
process.exit = (c) => { note("process.exit"); if (process.env.DIAG_MODE !== "noop") exit.call(process, c) }
process.on("exit", () => note("exit-event"))
`;
writeFileSync(join(dir, 'press.mjs'), press);
const tally = {}; let stacks = 0;
for (let i = 0; i < Number(runs); i++) {
  const log = join(dir, 'log' + i);
  const c = spawn(process.execPath, ['--stress-concurrent-allocation', '--max-old-space-size=100', '--import', join(dir, 'press.mjs'), cli, 'export', '--json'], { cwd: p, env: { PATH: process.env.PATH, HOME: dir, OCGOAL_CLEO_BIN: '/usr/bin/false', DIAG_LOG: log, DIAG_MODE: mode }, stdio: ['ignore', 'pipe', 'ignore'] });
  let out = ''; c.stdout.on('data', (d) => (out += d));
  let timer; const done = new Promise((r) => c.on('close', (code) => r('exit ' + code)));
  let r = await Promise.race([done, new Promise((r) => (timer = setTimeout(() => r('HUNG'), 8000)))]); clearTimeout(timer);
  const seen = existsSync(log) ? readFileSync(log, 'utf8').replace(/@\d+/g, '').trim() : '-';
  if (r === 'HUNG') {
    if (stacks++ < 1) { console.log('times: ' + (existsSync(log) ? readFileSync(log, 'utf8') : '-'));
      const g = spawnSync('sudo', ['gdb', '-p', String(c.pid), '-batch', '-ex', 'thread apply all bt 22'], { encoding: 'utf8', maxBuffer: 1e8 });
      console.log(g.stdout.split('\n').filter((l) => /^(#|Thread)/.test(l)).map((l) => l.slice(0, 170)).join('\n')); }
    c.kill('SIGKILL'); await done;
  }
  const k = r + ' [' + seen + ']'; tally[k] = (tally[k] ?? 0) + 1;
}
console.log('RESULT ' + process.version + ' ' + label + '/' + mode + ' ' + JSON.stringify(tally));
