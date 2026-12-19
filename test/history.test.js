// Persistent history: the stats archive merge (richer source per local day and harness, never added),
// best-ever records, the history file (atomic, 0600, only inside ~/.config/kulis) and an app restart after
// the harness deleted its transcripts. Synthetic data and fake homes under os.tmpdir() only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createStats } from '../src/core/stats.js';
import { createHistory, historyPath } from '../src/core/history.js';
import { assertKulisWritable, kulisStateDir } from '../src/adapters/safe.js';
import { startApp } from '../src/app.js';

const NOW = Date.UTC(2025, 5, 15, 12, 0, 0);
const H = 3_600_000;
const D = 24 * H;
const mk = () => createStats({ now: () => NOW, tzOffsetMin: 0 });
let seq = 0;
const use = (st, daysAgo, o = {}) => st.addUsage({ key: `k${seq++}`, ts: NOW - daysAgo * D - H, harness: 'claude', provider: 'anthropic', model: 'm', project: 'p', tokens: { in: 100, out: 10, cacheRead: 0, cacheWrite: 0 }, apiEquivalentUsd: 1, billedUsd: 0, ...o });
const sess = (st, id, daysAgo, o = {}) => st.upsertSession({ id, harness: 'claude', parentId: null, startedAt: NOW - daysAgo * D - 2 * H, lastActivityAt: NOW - daysAgo * D - H, project: 'p', ...o });
const roundtrip = (x) => JSON.parse(JSON.stringify(x));

test('archive: reloading the export over the same live data changes nothing (no double counting)', () => {
  const a = mk();
  for (let d = 0; d < 10; d++) { use(a, d); use(a, d, { harness: 'omp', provider: 'nim' }); sess(a, `s${d}`, d); }
  const before = a.compute(NOW);
  const arch = roundtrip(a.exportArchive(NOW));
  a.loadArchive(arch);
  const after = a.compute(NOW);
  assert.deepEqual(after.windows, before.windows);
  assert.deepEqual(after.by, before.by);
  assert.deepEqual(after.counts, before.counts);
  assert.deepEqual(after.history, { firstDay: '2025-06-06', days: 10 });
});

test('archive: days the harness deleted come back from the archive; per (day, harness) the richer side wins', () => {
  const a = mk();
  for (let d = 0; d < 40; d++) { use(a, d); sess(a, `c${d}`, d); }
  for (let d = 0; d < 5; d++) use(a, d, { harness: 'omp', provider: 'nim' });
  const full = a.compute(NOW);
  const arch = roundtrip(a.exportArchive(NOW));

  // Restart: claude only has the last 3 days on disk (older transcripts deleted), omp still has everything,
  // and today claude already did MORE than what the archive saw.
  const b = mk();
  b.loadArchive(arch);
  for (let d = 0; d < 3; d++) { use(b, d); sess(b, `c${d}`, d); }
  use(b, 0); // one extra call today
  for (let d = 0; d < 5; d++) use(b, d, { harness: 'omp', provider: 'nim' });
  const r = b.compute(NOW);
  assert.equal(r.windows.d30.calls, full.windows.d30.calls + 1, 'old claude days from the archive, today from live (richer), omp never doubled');
  assert.equal(r.windows.d30.sessions, full.windows.d30.sessions);
  assert.equal(r.windows.today.calls, full.windows.today.calls + 1);
  assert.equal(r.counts.sessions, 40, 'sessions beyond the 30-day scan are kept');
  assert.equal(r.history.firstDay, '2025-05-07');
  assert.equal(r.history.days, 40);
  const omp = r.by.harness.find((x) => x.name === 'omp');
  assert.equal(omp.calls, 5);
});

test('archive: records keep their best-ever value even when the record holder is gone from disk', () => {
  const a = mk();
  a.upsertSession({ id: 'marathon', harness: 'claude', parentId: null, startedAt: NOW - 20 * D, lastActivityAt: NOW - 20 * D + 9 * H, project: 'p' });
  use(a, 20, { tokens: { in: 900_000, out: 1, cacheRead: 0, cacheWrite: 0 } });
  const arch = roundtrip(a.exportArchive(NOW));
  const b = mk();
  b.loadArchive(arch);
  b.upsertSession({ id: 'short', harness: 'claude', parentId: null, startedAt: NOW - H, lastActivityAt: NOW - H + 60_000, project: 'p' });
  use(b, 0);
  const r = b.compute(NOW).records;
  assert.equal(r.longestSession.id, 'marathon');
  assert.equal(r.longestSession.durationMs, 9 * H);
  assert.equal(r.biggestCall.tokens, 900_001);
  assert.equal(r.mostTokensDay.tokens, 900_001);
});

test('archive: corrupt or hostile archive input is sanitised, never thrown', () => {
  const a = mk();
  use(a, 0);
  const before = a.compute(NOW);
  for (const bad of [null, 42, { days: 'x' }, { days: { 'not-a-day': {} } }, { days: { '2025-06-14': { claude: { calls: -5, buckets: [['x'], [99, 'a', 'b', 'c', 1, 1, 1, 1, 1, 1, 1]] } } } }, { records: { longestSession: 'x' } }]) {
    assert.doesNotThrow(() => a.loadArchive(bad));
  }
  a.loadArchive({ days: { '2025-06-14': { claude: { calls: 1e400, tokens: NaN, buckets: [[3, 'a', 'b', 'c', -1, 'x', 1, 1, 1, 1, 1]] } } } });
  const r = a.compute(NOW);
  assert.ok(Number.isFinite(r.windows.d7.tokens.total));
  assert.equal(r.windows.today.calls, before.windows.today.calls);
});

test('history file: atomic 0600 write inside ~/.config/kulis, unchanged content is not rewritten, load validates', { skip: process.platform === 'win32' && 'POSIX modes' }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-hist-'));
  try {
    const h = createHistory({ home, now: () => NOW });
    assert.deepEqual(h.load(), { stats: null, limits: null, net: null, alerts: null, budget: null, prices: null, limitSamples: null, sessions: null, savedAt: null });
    assert.equal(h.save({ stats: { days: {} }, limits: { claude: {} } }), true);
    assert.equal(h.path, path.join(home, '.config', 'kulis', 'history.json'));
    assert.equal(fs.statSync(h.path).mode & 0o777, 0o600);
    assert.equal(fs.statSync(kulisStateDir(home)).mode & 0o777, 0o700);
    assert.deepEqual(fs.readdirSync(kulisStateDir(home)), ['history.json'], 'no temp file left behind');
    assert.equal(h.save({ stats: { days: {} }, limits: { claude: {} } }), false, 'unchanged: skipped');
    const back = createHistory({ home }).load();
    assert.deepEqual(back, { stats: { days: {} }, limits: { claude: {} }, net: null, alerts: null, budget: null, prices: null, limitSamples: null, sessions: null, savedAt: NOW });
    fs.writeFileSync(h.path, '{"v":2}');
    assert.equal(createHistory({ home }).load().stats, null, 'unknown version ignored');
    fs.writeFileSync(h.path, 'garbage');
    assert.equal(createHistory({ home }).load().stats, null);
    // a looser mode is tightened on the next write
    fs.chmodSync(h.path, 0o644);
    assert.equal(createHistory({ home }).save({ stats: { days: { x: 1 } }, limits: null }), true);
    assert.equal(fs.statSync(h.path).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('history file: a symlinked state dir or target is refused; writes outside ~/.config/kulis are denied', { skip: process.platform === 'win32' && 'symlinks' }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-hist-'));
  try {
    for (const p of [path.join(home, '.claude', 'x.json'), path.join(home, '.config', 'kulis', 'sub', 'x.json'), path.join(home, '.config', 'x.json'), path.join(home, '.omp', 'agent', 'h.json'), '', null]) {
      assert.throws(() => assertKulisWritable(p, home), (e) => e.code === 'KULIS_DENIED', String(p));
    }
    assert.doesNotThrow(() => assertKulisWritable(historyPath(home), home));
    // ~/.config/kulis -> ~/.claude : refused, and nothing is written into the agent dir
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(home, '.config'), { recursive: true });
    fs.symlinkSync(path.join(home, '.claude'), kulisStateDir(home));
    assert.equal(createHistory({ home }).save({ stats: {}, limits: {} }), false);
    assert.deepEqual(fs.readdirSync(path.join(home, '.claude')), []);
    fs.rmSync(kulisStateDir(home));
    // a symlinked target file is refused too
    fs.mkdirSync(kulisStateDir(home));
    fs.writeFileSync(path.join(home, 'victim.json'), 'keep');
    fs.symlinkSync(path.join(home, 'victim.json'), historyPath(home));
    assert.equal(createHistory({ home }).save({ stats: {}, limits: {} }), false);
    assert.equal(fs.readFileSync(path.join(home, 'victim.json'), 'utf8'), 'keep');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- app level

const getJson = (port, p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: p, headers: { Host: `127.0.0.1:${port}` }, setHost: false }, (res) => {
    let b = '';
    res.on('data', (d) => (b += d));
    res.on('end', () => resolve({ status: res.statusCode, body: b }));
  }).on('error', reject);
});

const claudeLine = (id, ts, o = {}) => JSON.stringify({
  type: 'assistant', sessionId: 'hist-sess', cwd: '/work/hist-proj', timestamp: new Date(ts).toISOString(), requestId: `req-${id}`,
  message: { id: `msg-${id}`, role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
  ...o,
}) + '\n';

test('app: stats survive the harness deleting its transcripts; the only file written is the history', { timeout: 60_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-hist-app-'));
  try {
    const proj = path.join(home, '.claude', 'projects', '-work-hist-proj');
    fs.mkdirSync(proj, { recursive: true });
    const file = path.join(proj, 'hist-sess.jsonl');
    const t = Date.now() - 2 * D;
    fs.writeFileSync(file, claudeLine('a', t) + claudeLine('b', t + 60_000));
    const before = fs.readFileSync(file);
    const app1 = await startApp({ home, port: 0, notify: false });
    const s1 = JSON.parse((await getJson(app1.port, '/api/stats')).body);
    await app1.close();
    assert.equal(s1.windows.d7.calls, 2);
    assert.deepEqual(fs.readFileSync(file), before, 'transcript untouched');
    assert.ok(fs.existsSync(historyPath(home)));
    assert.ok(!fs.readFileSync(historyPath(home), 'utf8').includes(home), 'no absolute paths persisted');

    fs.rmSync(file); // the harness pruned it
    const app2 = await startApp({ home, port: 0, notify: false });
    const s2 = JSON.parse((await getJson(app2.port, '/api/stats')).body);
    await app2.close();
    assert.equal(s2.windows.d7.calls, 2, 'served from the archive');
    assert.equal(s2.windows.d7.tokens.in, 2000);
    assert.equal(s2.history.days, 1);
    // Kulis wrote nothing but ~/.config/kulis/history.json in this home.
    const written = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else written.push(path.relative(home, p)); } };
    walk(home);
    assert.deepEqual(written, [path.join('.config', 'kulis', 'history.json')]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('app: --demo never reads or writes history', { timeout: 30_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-hist-demo-'));
  try {
    fs.mkdirSync(kulisStateDir(home), { recursive: true });
    fs.writeFileSync(historyPath(home), JSON.stringify({ v: 1, stats: { days: { '2001-01-01': { claude: { calls: 999, tokens: 1, roots: 1, agents: 1, buckets: [] } } } }, limits: null }));
    const before = fs.readFileSync(historyPath(home), 'utf8');
    const app = await startApp({ home, port: 0, demo: true, notify: false });
    const s = JSON.parse((await getJson(app.port, '/api/stats')).body);
    await app.close();
    assert.notEqual(s.history.firstDay, '2001-01-01');
    assert.equal(fs.readFileSync(historyPath(home), 'utf8'), before);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
