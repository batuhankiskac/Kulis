#!/usr/bin/env node
// setup/smoke.mjs - release smoke test with agent data: builds a synthetic home (test/fixtures/make.js: Claude Code and
// Codex sessions, all invented), starts a packaged Kulis server against it and checks that both adapters found their
// sessions and that the project name came out of the session cwd. Used by the release workflow on each OS.
// Usage: node setup/smoke.mjs <server binary> [port]
import { spawn } from 'node:child_process';
import { makeFakeHome } from '../test/fixtures/make.js';

const [server, portArg = '4399'] = process.argv.slice(2);
if (!server) { console.error('usage: node setup/smoke.mjs <server> [port]'); process.exit(2); }
const port = Number(portArg);
const fake = await makeFakeHome({ claude: true, codex: true });
// os.homedir() reads USERPROFILE on Windows and HOME elsewhere: set both.
const env = { ...process.env, HOME: fake.home, USERPROFILE: fake.home, KULIS_NET: '0' };
const child = spawn(server, ['serve', '--port', String(port), '--no-notify'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
child.stdout.on('data', (d) => { log += d; });
child.stderr.on('data', (d) => { log += d; });

const get = async (p) => (await fetch(`http://127.0.0.1:${port}${p}`)).json();
let failed = null;
try {
  // The server answers before its first scan is done, so wait for the sessions and not only for an answer.
  const need = [['claude', 1], ['codex', 1]];
  const found = (h, id, min) => h.adapters.some((a) => a.id === id && a.state === 'ok' && a.sessions >= min);
  let health = null;
  for (const end = Date.now() + 40_000; Date.now() < end;) {
    try { health = await get('/api/health'); } catch { /* not listening yet */ }
    if (health && need.every(([id, min]) => found(health, id, min))) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!health) throw new Error('server did not answer');
  for (const [id, min] of need) {
    const a = health.adapters.find((x) => x.id === id);
    console.log(`${id}: state=${a?.state} sessions=${a?.sessions} (${a?.reason})`);
    if (!found(health, id, min)) throw new Error(`${id} did not find its sessions`);
  }
  const snap = JSON.stringify(await get('/api/snapshot'));
  if (!snap.includes('acme-api')) throw new Error('project name acme-api not in the snapshot');
  console.log('snapshot has the acme-api project');
} catch (e) {
  failed = e;
} finally {
  // Wait for the exit: the server saves its history on the way out, which would race the removal of its home.
  const gone = child.exitCode !== null || child.signalCode !== null ? null : new Promise((r) => child.once('exit', r));
  child.kill();
  await gone;
  await fake.cleanup();
}
if (failed) { console.error(log); console.error(`smoke failed: ${failed.message}`); process.exit(1); }
console.log('smoke ok');
