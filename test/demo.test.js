// Acceptance tests for AC14 (demo). Written from the spec only.
// Event field names are probed tolerantly because NormalizedEvent is defined by the core lane.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { createDemo } from '../src/demo.js';

const NOW = Date.UTC(2025, 5, 15, 12, 0, 0);
const D = 24 * 3600_000;
const mk = (o = {}) => createDemo({ seed: 42, now: () => NOW, emit: () => {}, ...o });

function* walk(v, parent = null, key = '') {
  yield [key, v, parent];
  if (v && typeof v === 'object') for (const [k, c] of Object.entries(v)) yield* walk(c, v, k);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('AC14 same seed is deterministic; different seeds differ', () => {
  const a = mk().history();
  const b = mk().history();
  assert.ok(Array.isArray(a) && a.length > 0);
  assert.deepEqual(a, b);
  const c = mk({ seed: 7 }).history();
  assert.notDeepEqual(a, c);
  assert.deepEqual(mk({ seed: 7 }).history(), c);
});

test('AC14 history() is stable across repeated calls and JSON-serialisable', () => {
  const d = mk();
  assert.deepEqual(d.history(), d.history());
  assert.doesNotThrow(() => JSON.stringify(d.history()));
});

test('AC14 covers claude, omp, nvidia-nim, codex and vibe with fictional projects', () => {
  const s = JSON.stringify(mk().history());
  for (const h of ['claude', 'omp', 'nvidia-nim', 'codex', 'vibe']) assert.ok(s.includes(h), `missing ${h}`);
  assert.ok(!s.includes('/Use' + 'rs/'), 'no real-looking home paths');
  assert.ok(!s.includes(os.userInfo().username) || os.userInfo().username.length < 4);
});

test('AC14 a Claude orchestrator has 3-6 sidechains', () => {
  const events = mk().history();
  const kids = new Map(); // parent -> set(child ids)
  for (const e of events) {
    if (!e || typeof e !== 'object') continue;
    const pk = Object.keys(e).find((k) => /^parent/i.test(k) && e[k]);
    const ik = ['sessionId', 'id'].find((k) => typeof e[k] === 'string');
    if (!pk || !ik) continue;
    if (!kids.has(e[pk])) kids.set(e[pk], new Set());
    kids.get(e[pk]).add(e[ik]);
  }
  assert.ok(kids.size >= 1, 'expected at least one orchestrator with children');
  const biggest = Math.max(...[...kids.values()].map((x) => x.size));
  assert.ok(biggest >= 3 && biggest <= 6, `children=${biggest}`);
});

test('AC14 spans roughly 30 days of history ending near now', () => {
  const times = [];
  for (const [k, v] of walk(mk().history())) {
    if (typeof v === 'number' && v > 1e12 && /(ts|time|at|ms)$/i.test(k)) times.push(v);
  }
  assert.ok(times.length > 0, 'events carry epoch-ms timestamps');
  const span = Math.max(...times) - Math.min(...times);
  assert.ok(span >= 25 * D, `span days=${span / D}`);
  assert.ok(Math.min(...times) >= NOW - 40 * D);
  assert.ok(Math.max(...times) <= NOW + 3600_000);
});

test('AC14 never reads the home directory (env pointed at a nonexistent dir)', async () => {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  const calls = [];
  const orig = os.homedir;
  process.env.HOME = '/nonexistent-kulis-home-xyz';
  process.env.USERPROFILE = '/nonexistent-kulis-home-xyz';
  os.homedir = () => { calls.push('homedir'); return '/nonexistent-kulis-home-xyz'; };
  try {
    const batches = [];
    const d = createDemo({ seed: 1, now: () => NOW, emit: (e) => batches.push(e), intervalMs: 10 });
    assert.ok(d.history().length > 0);
    d.start();
    await sleep(80);
    d.stop();
  } finally {
    os.homedir = orig;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
  assert.deepEqual(calls, []);
});

test('AC14 start() emits event batches periodically and stop() halts them', async () => {
  const batches = [];
  const d = createDemo({ seed: 3, now: () => Date.now(), emit: (e) => batches.push(e), intervalMs: 10 });
  d.start();
  await sleep(120);
  d.stop();
  const n = batches.length;
  assert.ok(n >= 2, `emitted ${n}`);
  assert.ok(batches.every(Array.isArray));
  assert.ok(batches.some((b) => b.length > 0));
  await sleep(60);
  assert.equal(batches.length, n, 'no emits after stop');
  assert.doesNotThrow(() => d.stop());
});

test('AC14 live emissions are deterministic for a seed under a fixed clock', async () => {
  const run = async () => {
    const out = [];
    const d = createDemo({ seed: 5, now: () => NOW, emit: (e) => out.push(e), intervalMs: 5 });
    d.start();
    await sleep(60);
    d.stop();
    return out;
  };
  const a = await run();
  const b = await run();
  const m = Math.min(a.length, b.length, 3);
  assert.ok(m >= 1);
  assert.deepEqual(a.slice(0, m), b.slice(0, m));
});

test('A24 existing demo history keeps working with the added tool fields (still serialisable, still 3-6 sidechains, no real paths)', () => {
  const h = mk().history();
  assert.doesNotThrow(() => JSON.stringify(h));
  for (const [k, v] of walk(h)) if (k === 'files' && Array.isArray(v)) for (const f of v) assert.ok(typeof f === 'string' && f.startsWith('/') && !f.includes('/Use' + 'rs/'));
  assert.equal(typeof mk().limits, 'function');
  assert.equal(typeof mk().providerStatus, 'function');
  assert.equal(typeof mk().openrouterPrices, 'function');
  assert.equal(typeof mk().projectOf, 'function');
});
