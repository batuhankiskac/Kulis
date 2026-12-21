// Bug hunt round 5 regression tests (ids from .bughunt/ledger.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createOpenRouterPrices } from '../src/core/extras.js';

test('R5-01 a price cache loaded with a future fetchedAt survives the next export/load round trip', () => {
  const prices = { 'acme/foo': { inPerM: 3, outPerM: 15 } };
  const p = createOpenRouterPrices({ fetchJson: async () => null, now: () => 1000, cached: { fetchedAt: 5000, prices } });
  const out = p.exportCache([{ model: 'acme/foo' }]);
  assert.ok(out.prices['acme/foo']);
  const p2 = createOpenRouterPrices({ fetchJson: async () => null, now: () => 1000, cached: out });
  assert.ok(p2.lookup('acme/foo', null), 'prices must not be dropped after a restart');
});

import { createClaudeAuth } from '../src/core/claude-auth.js';

const T = 1_800_000_000_000;
const kcDoc = (at, rt, exp) => ({ claudeAiOauth: { accessToken: at, refreshToken: rt, expiresAt: exp } });
const stale = kcDoc('ancient-ZZZZZZZZ', 'refresh-Z-99999999', T - 9e8);
const okRefresh = async () => ({ ok: true, status: 200, json: { access_token: 'newaccess-BBBBBBBB', refresh_token: 'refresh-B-56785678', expires_in: 3600 } });

test('R5-03a a Keychain read failure that falls back to a stale credentials file must not drop a just-rotated login', async () => {
  const kc = kcDoc('oldaccess-AAAAAAAA', 'refresh-A-12341234', T - 1000);
  let n = 0;
  const store = { read: async () => (++n === 3 ? { source: 'file', doc: stale } : { source: 'keychain', doc: kc }), write: async () => true };
  const a = createClaudeAuth({ now: () => T, store, fetchJson: okRefresh, refresh: true });
  const r = await a.getToken();
  assert.equal(r?.token, 'newaccess-BBBBBBBB');
});

test('R5-03b an unpersisted login survives one Keychain read that fell back to a stale file', async () => {
  const kc = kcDoc('oldaccess-AAAAAAAA', 'refresh-A-12341234', T - 1000);
  let blip = false;
  const posted = [];
  const store = { read: async () => (blip ? { source: 'file', doc: stale } : { source: 'keychain', doc: kc }), write: async () => false };
  const fetchJson = async (u, o) => { posted.push(o.json.refresh_token); return okRefresh(); };
  const a = createClaudeAuth({ now: () => T, store, fetchJson, refresh: true });
  assert.equal((await a.getToken())?.token, 'newaccess-BBBBBBBB');
  blip = true;
  assert.equal((await a.getToken())?.token, 'newaccess-BBBBBBBB', 'memory login kept during the blip');
  blip = false;
  assert.equal((await a.getToken())?.token, 'newaccess-BBBBBBBB');
  assert.ok(!posted.includes('refresh-Z-99999999'), 'the stale file token is never posted');
});

import { createLimits } from '../src/core/limits.js';

test('R5-04 live polling keeps one calibration sample per window instance, so older windows are not evicted', () => {
  const H = 3600e3;
  const T0 = Date.UTC(2026, 0, 7, 12, 0, 0);
  let t = T0 - 20 * H;
  const L = createLimits({ now: () => t, config: { providers: { claude: { usage: [{ harness: 'claude' }] } } }, dataSince: T0 - 30 * 86400e3 });
  for (let i = 0; i < 180; i++) L.addUsage({ key: 'k' + i, ts: T0 - 30 * H + i * 600e3, harness: 'claude', provider: 'anthropic', apiEquivalentUsd: 1 });
  L.markReady();
  // an earlier window instance, read once
  L.ingestLive('claude', { windows: { five_hour: { pct: 40, resetsAt: T0 - 18 * H } } }, t);
  L.compute(t);
  // the current instance, polled every 5 minutes for 2 hours
  for (let i = 0; i < 24; i++) {
    t = T0 + i * 300e3;
    L.ingestLive('claude', { windows: { five_hour: { pct: 20 + i, resetsAt: T0 + 2 * H } } }, t);
    L.compute(t);
  }
  const xs = L.exportState().claude.samples.five_hour;
  assert.ok(xs.length <= 2, `expected one sample per instance, got ${xs.length}`);
  assert.ok(xs.some((x) => x.at < T0), 'the earlier window instance keeps its sample');
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTailer } from '../src/core/tailer.js';

test('R6-02 tailer: a file rewritten in place that regrew past the old offset is re-read from the start', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r6-'));
  try {
    const p = path.join(dir, 'x.jsonl');
    fs.writeFileSync(p, '{"a":1}\n{"a":2}\n');
    const t = createTailer();
    assert.equal((await t.read(p)).records.length, 2);
    fs.truncateSync(p, 0);
    fs.writeFileSync(p, '{"b":1}\n{"b":2}\n{"b":3}\n{"b":4}\n');
    const r = await t.read(p);
    assert.equal(r.reset, true);
    assert.deepEqual(r.records.map((x) => x.obj.b), [1, 2, 3, 4]);
    // a plain append after that is still incremental
    fs.appendFileSync(p, '{"b":5}\n');
    const r2 = await t.read(p);
    assert.equal(r2.reset, false);
    assert.deepEqual(r2.records.map((x) => x.obj.b), [5]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

import { createInsights } from '../src/core/insights.js';

test('R6-03 conflict alerts: a conflict that straddles a 10-minute clock boundary alerts once, and again only after a window', () => {
  const MIN = 60000;
  const base = Date.parse('2026-03-01T10:00:00Z');
  const alerts = [];
  const ins = createInsights({ now: () => base + 22 * MIN, alert: (k) => alerts.push(k) });
  const ed = (sid, ts) => ins.observe({ key: `${sid}:${ts}`, harness: 'claude', sessionId: sid, ts, type: 'tool', tool: { name: 'Edit', summary: '', sig: `e${ts}`, files: ['/x/f.js'] } });
  ed('A', base + 9 * MIN); ed('B', base + 9.5 * MIN); ed('A', base + 10.5 * MIN); ed('B', base + 11 * MIN);
  assert.equal(new Set(alerts).size, 1);
  ed('A', base + 21 * MIN); ed('B', base + 21.5 * MIN);
  assert.equal(new Set(alerts).size, 2, 'a conflict still going on a window later alerts again');
});

test('R6-04 an unpersisted Keychain login is kept, and the stale file token never posted, when the Keychain stays locked over an hour', async () => {
  const kc = kcDoc('oldaccess-AAAAAAAA', 'refresh-A-12341234', T - 1000);
  let t = T;
  let locked = false;
  const posted = [];
  const store = {
    read: async () => (locked ? { source: 'file', doc: stale } : { source: 'keychain', doc: kc }),
    write: async (src) => src === 'file' || !locked,
  };
  const fetchJson = async (u, o) => { posted.push(o.json.refresh_token); return { ok: true, status: 200, json: { access_token: `acc-${posted.length}-BBBBBBBB`, refresh_token: `refresh-${posted.length}-B5678567`, expires_in: 3 * 3600 } }; };
  const a = createClaudeAuth({ now: () => t, store, fetchJson, refresh: true });
  // the refresh succeeds, then the Keychain locks before the compare-and-swap read
  let n = 0;
  const read0 = store.read;
  store.read = async () => (++n === 3 ? (locked = true, read0()) : read0());
  assert.equal((await a.getToken())?.token, 'acc-1-BBBBBBBB');
  store.read = read0;
  t = T + 61 * 60e3;
  assert.equal((await a.getToken())?.token, 'acc-1-BBBBBBBB', 'memory login still served');
  assert.ok(!posted.includes('refresh-Z-99999999'));
  assert.ok(a.status().warning, 'the write-back warning stays visible');
});

import { createSearch } from '../src/core/search.js';

test('R6-08 search: the stored snippet never ends in half a surrogate pair', () => {
  const s = createSearch();
  s.index({ key: 'k', harness: 'claude', sessionId: 'a', ts: 1, type: 'message', role: 'user', text: 'x'.repeat(399) + '😀tail' }, { harness: 'claude', project: 'p' });
  const r = s.query('xxx');
  assert.equal(r.results.length, 1);
  assert.ok(r.results[0].snippet.isWellFormed(), 'snippet is well-formed UTF-16');
});

import { createHistory, historyPath } from '../src/core/history.js';

function badHistoryHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r7-'));
  const f = historyPath(home);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, '{bad');
  return { home, f, bads: () => fs.readdirSync(path.dirname(f)).filter((n) => n.includes('.bad-')) };
}

test('R7-01 history: a corrupt file that vanished before the first save does not make later saves move good files aside', () => {
  const { home, f, bads } = badHistoryHome();
  try {
    const h = createHistory({ home });
    h.load();
    fs.rmSync(f);
    assert.equal(h.save({ stats: { x: 1 }, limits: {} }), true);
    assert.equal(h.save({ stats: { x: 2 }, limits: {} }), true);
    assert.deepEqual(bads(), []);
    assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).stats.x, 2);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('R7-02 history: a second instance does not move aside the good file the first one already wrote', () => {
  const { home, bads } = badHistoryHome();
  try {
    const a = createHistory({ home });
    const b = createHistory({ home });
    a.load(); b.load();
    a.save({ stats: { a: 1 }, limits: {} });
    b.save({ stats: { b: 1 }, limits: {} });
    assert.equal(bads().length, 1, 'only the originally corrupt file is kept aside');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

import { loadPricing, matchModel } from '../src/core/pricing.js';

test('R7-03 pricing: a date suffix is not read as a model version (claude-fable-5-2026... is Fable 5, not 5.2)', () => {
  const table = loadPricing({ bundledPath: fileURLToPath(new URL('../pricing/pricing.json', import.meta.url)) });
  assert.equal(matchModel(table, 'claude-fable-5-20261101', 'anthropic')?.inputPerM, 10);
  assert.equal(matchModel(table, 'claude-mythos-5-20261201', 'anthropic')?.inputPerM, 10);
  assert.equal(matchModel(table, 'claude-fable-5-2', 'anthropic')?.inputPerM, 8);
  assert.equal(matchModel(table, 'claude-fable-5-2-20261201', 'anthropic')?.inputPerM, 8);
  assert.equal(matchModel(table, 'claude-sonnet-5-5', 'anthropic')?.inputPerM, 2);
});

import { createStats } from '../src/core/stats.js';

test('R7-04 stats: windows and breakdown rows with only unpriced calls report null, never $0; archives keep the count', () => {
  const NOW = Date.UTC(2026, 5, 10, 12);
  const s = createStats({ now: () => NOW, tzOffsetMin: 0 });
  const u = (key, model, api) => ({ key, ts: NOW - 3600e3, harness: 'claude', provider: 'x', model, project: 'p', sessionId: 's', tokens: { in: 100, out: 10, cacheRead: 0, cacheWrite: 0 }, apiEquivalentUsd: api, billedUsd: api === null ? null : 0 });
  s.addUsage(u('a', 'zzz', null));
  let c = s.compute(NOW);
  assert.equal(c.windows.today.apiEquivalentUsd, null);
  assert.equal(c.byWindow.today.model.find((r) => r.name === 'zzz').apiEquivalentUsd, null);
  s.addUsage(u('b', 'known', 2));
  c = s.compute(NOW);
  assert.equal(c.windows.today.apiEquivalentUsd, 2);
  assert.equal(c.windows.today.partial, true);
  assert.equal(c.byWindow.today.model.find((r) => r.name === 'zzz').apiEquivalentUsd, null);
  const arch = JSON.parse(JSON.stringify(s.exportArchive()));
  // R8-03: rows stay 11 fields so an older release still reads them; the priced count travels in bp
  for (const hs of Object.values(arch.days)) for (const c of Object.values(hs)) for (const row of c.buckets) assert.equal(row.length, 11);
  const s2 = createStats({ now: () => NOW, tzOffsetMin: 0 });
  s2.loadArchive(arch);
  assert.equal(s2.compute(NOW).byWindow.today.model.find((r) => r.name === 'zzz').apiEquivalentUsd, null);
});

test('R7-05 an expired unpersisted Keychain login does not block a fresh file login once the user logs in again', async () => {
  const kc = kcDoc('oldaccess-AAAAAAAA', 'refresh-A-12341234', T - 1000);
  let t = T, locked = false, n = 0;
  let fileDoc = kcDoc('ancient-ZZZZZZZZ', 'refresh-Z-99999999', T - 9e8);
  const store = {
    read: async () => { if (++n === 3) locked = true; return locked ? { source: 'file', doc: fileDoc } : { source: 'keychain', doc: kc }; },
    write: async (src) => src === 'file' || !locked,
  };
  const fetchJson = async () => ({ ok: true, status: 200, json: { access_token: 'acc-1-BBBBBBBB', refresh_token: 'refresh-1-B5678567', expires_in: 3 * 3600 } });
  const a = createClaudeAuth({ now: () => t, store, fetchJson, refresh: true });
  assert.equal((await a.getToken())?.token, 'acc-1-BBBBBBBB');
  // Keychain stays locked (e.g. SSH session); the user logs in again and the CLI writes the file.
  t = T + 4 * 3600e3;
  fileDoc = kcDoc('fresh-CCCCCCCCCCCC', 'refresh-C-11112222', t + 8 * 3600e3);
  const r = await a.getToken();
  assert.equal(r?.token, 'fresh-CCCCCCCCCCCC', `got ${JSON.stringify(r)} status ${JSON.stringify(a.status())}`);
});

import { createVault } from '../src/core/vault.js';

test('R7-09 vault: a heading title ending in # without a space keeps it ("# C#"); a closing run is still stripped', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r7v-'));
  try {
    const root = path.join(base, 'v');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'c.md'), '# C#\nbody');
    fs.writeFileSync(path.join(root, 'd.md'), '# Closed heading ##\nbody');
    const idx = await createVault({ root: fs.realpathSync(root) }).index();
    const t = Object.fromEntries(idx.nodes.map((n) => [n.id, n.t]));
    assert.equal(t['c.md'], 'C#');
    assert.equal(t['d.md'], 'Closed heading');
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

import { createStore } from '../src/core/store.js';

test('R8-02 store: a replayed older end_turn does not bring back "your turn" after the user already replied', () => {
  const T = 1e12;
  const st = createStore({ now: () => T + 1000 });
  const ev = (o) => ({ harness: 'claude', sessionId: 'S', ...o });
  st.apply([ev({ type: 'message', ts: T, text: 'a', stopReason: 'end_turn', key: 'k1' }), ev({ type: 'message', ts: T + 100, role: 'user', text: 'go', key: 'k2' })]);
  st.tick(T + 200);
  st.apply([ev({ type: 'message', ts: T, text: 'a', stopReason: 'end_turn', key: 'k1' })]);
  st.tick(T + 300);
  const s = st.get('S');
  assert.notEqual(s.attention?.kind, 'input');
  assert.notEqual(s.status, 'waiting');
});

test('R8-04 pricing: dotted 5.x ids get the same rate as dashed ones', () => {
  const table = loadPricing({ bundledPath: fileURLToPath(new URL('../pricing/pricing.json', import.meta.url)) });
  for (const [dotted, dashed] of [['claude-haiku-5.5', 'claude-haiku-5-5'], ['claude-opus-5.5', 'claude-opus-5-5'], ['claude-sonnet-5.5', 'claude-sonnet-5-5'], ['claude-fable-5.2', 'claude-fable-5-2']]) {
    assert.deepEqual(matchModel(table, dotted, 'anthropic'), matchModel(table, dashed, 'anthropic'), dotted);
  }
});

import { parseFrontmatter } from '../src/core/vault.js';
import { spawnedHarnesses } from '../src/adapters/safe.js';
import { parse as parseMd } from '../web/lib/md.js';

const timed = (fn) => { const t0 = performance.now(); fn(); return performance.now() - t0; };

test('R8-05 PERF: long whitespace runs in frontmatter, headings, list blank lines and shell wrappers stay linear', async () => {
  const N = 100_000;
  assert.ok(timed(() => parseFrontmatter('---\ntitle: x' + ' '.repeat(N) + 'y\n---\nbody')) < 500, 'frontmatter scalar');
  assert.deepEqual(parseFrontmatter('---\na: b # note\nc: "d # e"\nd: C#\n---\n'), { a: 'b', c: 'd # e', d: 'C#' });
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r8p-'));
  try {
    const root = path.join(base, 'v');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'h.md'), '# a' + ' '.repeat(N) + 'x\n');
    let idx;
    const t0 = performance.now();
    idx = await createVault({ root: fs.realpathSync(root) }).index();
    assert.ok(performance.now() - t0 < 1500, 'heading title');
    assert.ok(idx.nodes[0].t.startsWith('a'));
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
  assert.ok(timed(() => parseMd('- a\n' + '\n'.repeat(40_000) + '  b\n')) < 1000, 'md list blank run');
  assert.ok(timed(() => spawnedHarnesses('; x=y'.repeat(4000))) < 100, 'spawn wrapper regex');
});

test('R9-05 vault frontmatter: a value starting with # still drops a trailing comment', async () => {
  const { parseFrontmatter } = await import('../src/core/vault.js');
  const r = parseFrontmatter('---\ncolor: #ff0000 # brand red\ntitle: Foo # note\n---\nbody');
  const fm = r.fm ?? r.data ?? r;
  assert.equal(fm.title, 'Foo');
  assert.equal(fm.color, '#ff0000');
});

test('R9-06 spawn detection: an env assignment whose $(...) value holds a pipe still finds the agent', async () => {
  const { spawnedHarnesses } = await import('../src/adapters/safe.js');
  assert.deepEqual(spawnedHarnesses('REV=$(git log|head) claude -p "fix it"'), ['claude']);
  assert.deepEqual(spawnedHarnesses('N=$(nproc;echo) codex exec "x"'), ['codex']);
  assert.deepEqual(spawnedHarnesses('REV=abc claude -p "fix it"'), ['claude']);
  const t0 = performance.now();
  spawnedHarnesses('A=' + '$('.repeat(5000) + ' claude');
  spawnedHarnesses('A=$(' + 'x'.repeat(20000));
  assert.ok(performance.now() - t0 < 500);
});

test('R9-07 limits: in-order usage extends the cached series (no full rebuild per event) and stays equal to a fresh build', () => {
  const T = Date.UTC(2026, 5, 1, 12);
  const cfg = { providers: { claude: { usage: [{ harness: 'claude' }] }, codex: { usage: [{ harness: 'codex' }] } } };
  const mk = () => createLimits({ now: () => T, config: cfg, dataSince: T - 40 * 86400e3 });
  const evs = [];
  for (let i = 0; i < 60000; i++) evs.push({ key: 'k' + i, ts: T - 30 * 86400e3 + i * 40e3, harness: i % 3 ? 'claude' : 'codex', provider: 'x', apiEquivalentUsd: (i % 7) / 10 });
  const A = mk();
  for (const e of evs.slice(0, 59000)) A.addUsage(e);
  A.markReady(); A.compute(T);
  const t0 = performance.now();
  for (const e of evs.slice(59000)) { A.addUsage(e); A.compute(T); }
  const per = (performance.now() - t0) / 1000;
  // out of order and a replaced key still give the right totals
  A.addUsage({ key: 'old', ts: T - 5 * 86400e3, harness: 'claude', provider: 'x', apiEquivalentUsd: 3 });
  A.addUsage({ key: 'k59999', ts: evs[59999].ts, harness: 'claude', provider: 'x', apiEquivalentUsd: 9 });
  const B = mk();
  for (const e of evs) B.addUsage(e.key === 'k59999' ? { ...e, harness: 'claude', apiEquivalentUsd: 9 } : e);
  B.addUsage({ key: 'old', ts: T - 5 * 86400e3, harness: 'claude', provider: 'x', apiEquivalentUsd: 3 });
  B.markReady();
  assert.deepEqual(A.compute(T), B.compute(T));
  assert.ok(per < 5, `compute after one in-order event took ${per.toFixed(1)} ms`);
});

test('R10-02 vault: a burst of watch events does not run an O(paths x notes) invalidation', async () => {
  const { createVault } = await import('../src/core/vault.js');
  const { createVaultWatcher } = await import('../src/core/vault-watch.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r10-'));
  try {
    for (let d = 0; d < 20; d++) { fs.mkdirSync(path.join(root, 'n' + d)); for (let i = 0; i < 150; i++) fs.writeFileSync(path.join(root, 'n' + d, `x${i}.md`), '# t\n'); }
    const vault = createVault({ root });
    await vault.index();
    const t0 = performance.now();
    vault.invalidate(new Set(Array.from({ length: 20000 }, (_, i) => path.join(root, 'node_modules', 'f' + i))));
    assert.ok(performance.now() - t0 < 300, `invalidate took ${Math.round(performance.now() - t0)} ms`);
    // a changed folder still drops the notes under it
    let cb;
    const revs = [];
    const w = createVaultWatcher({ root, vault, debounceMs: 5, watch: (_r, _o, f) => { cb = f; return { on() {}, close() {} }; }, onRev: (r) => revs.push(r) });
    for (let i = 0; i < 5000; i++) cb('rename', `node_modules/p/f${i}.js`);
    cb('change', 'n3/x1.md');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(revs.length, 1);
    w.close();
    fs.writeFileSync(path.join(root, 'n3', 'x1.md'), '# changed title\n');
    vault.invalidate(new Set([path.join(root, 'n3')]));
    const idx = await vault.index();
    assert.ok(JSON.stringify(idx).includes('changed title'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('R10-03 vault walk: node_modules and unrelated trees do not make the walk unbounded', async () => {
  const { createVault } = await import('../src/core/vault.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r10w-'));
  try {
    fs.writeFileSync(path.join(root, 'a.md'), '# a\n');
    for (let d = 0; d < 50; d++) { const dir = path.join(root, 'node_modules', 'p' + d); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'README.md'), '# pkg\n'); }
    for (let d = 0; d < 30; d++) { const dir = path.join(root, 'build', 'd' + d); fs.mkdirSync(dir, { recursive: true }); for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(dir, `f${i}.js`), ''); }
    let reads = 0;
    const real = await import('node:fs/promises');
    const counting = new Proxy(real, { get: (t, k) => (k === 'readdir' ? (...a) => { reads++; return t.readdir(...a); } : t[k]) });
    const vault = createVault({ root, maxFiles: 100, fs: counting });
    const idx = await vault.index();
    const s = JSON.stringify(idx);
    assert.ok(!s.includes('node_modules'), 'node_modules notes are not listed');
    assert.ok(reads < 32, `listed ${reads} directories despite the 1000-entry budget`);
    assert.equal(idx.truncated, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('R10-04 vault search: a clipped query never ends in half a surrogate pair', async () => {
  const { clipUnits, MAX_QUERY } = await import('../src/core/vault-search.js');
  const q = 'a'.repeat(MAX_QUERY - 1) + '😀';
  const c = clipUnits(q, MAX_QUERY);
  assert.equal(c.length, MAX_QUERY - 1);
  assert.equal(clipUnits('ab😀', 10), 'ab😀');
});

test('R10-05 spawn detection: arithmetic expansion in an env value still finds the agent', async () => {
  const { spawnedHarnesses } = await import('../src/adapters/safe.js');
  assert.deepEqual(spawnedHarnesses('X=$((1+2)) claude -p "x"'), ['claude']);
  assert.deepEqual(spawnedHarnesses('J=$((J+1)) codex exec "x"'), ['codex']);
  const t0 = performance.now();
  spawnedHarnesses('A=' + '$(('.repeat(5000) + ' claude');
  spawnedHarnesses(('B=$((' + 'x'.repeat(190) + ';').repeat(500));
  assert.ok(performance.now() - t0 < 500);
});

test('R10-06 limits: usage older than the keep window is not appended to a cached series', () => {
  const T = Date.UTC(2026, 5, 1, 12);
  const cfg = { providers: { claude: { usage: [{ harness: 'claude' }] } } };
  const mk = () => createLimits({ now: () => T, config: cfg, dataSince: T - 60 * 86400e3 });
  const A = mk(); A.markReady(); A.compute(T);
  const old = { key: 'o', ts: T - 36 * 86400e3, harness: 'claude', provider: 'anthropic', apiEquivalentUsd: 1 };
  A.addUsage(old);
  const B = mk(); B.addUsage(old); B.markReady();
  assert.deepEqual(A.compute(T), B.compute(T));
});

test('R11-01 vault links: a pathed link over many same-basename notes resolves through an index (no O(links x notes) scan)', async () => {
  const { resolveLink, buildCatalog } = await import('../src/core/vault.js');
  const paths = []; for (let i = 0; i < 20000; i++) paths.push(`d${i}/index.md`);
  paths.push('a/B/Index.md');
  const cat = buildCatalog(paths);
  const t0 = performance.now();
  for (let i = 0; i < 2000; i++) assert.equal(resolveLink('zz/index', 'x.md', cat), null);
  assert.ok(performance.now() - t0 < 1000, `${Math.round(performance.now() - t0)} ms`);
  assert.equal(resolveLink('b/index', 'x.md', cat), 'a/B/Index.md');
  assert.equal(resolveLink('d7/index', 'x.md', cat), 'd7/index.md');
  assert.equal(resolveLink('d7/index.md', 'x.md', cat), 'd7/index.md');
});

test('R11-02 vault links: unterminated [x](< runs are linear', async () => {
  const { extractLinks } = await import('../src/core/vault.js');
  const t0 = performance.now();
  extractLinks('[a](<'.repeat(200000));
  extractLinks('![](<'.repeat(200000));
  assert.ok(performance.now() - t0 < 400, `${Math.round(performance.now() - t0)} ms`);
  assert.deepEqual(extractLinks('see [n](<my note.md>) and [m](other.md)').map((l) => l.target), ['my note.md', 'other.md']);
});

test('R11-03 limit alerts: an out-of-range resetsAt still alerts (levels not marked fired without one)', async () => {
  const { createLimitAlerts } = await import('../src/core/planning.js');
  const got = [];
  const a = createLimitAlerts({ alert: (k, t) => got.push(t), now: () => 1e12 });
  const pay = { providers: [{ id: 'claude', label: 'Claude', windows: [{ id: '5h', label: '5h', usedPct: 96, resetsAt: 1.7e12 + 1e22 }] }] };
  a.observe(pay);
  assert.equal(got.length, 1);
});

test('R11-04 pricing: dated o3 ids are priced like o3; distilled R1 is not priced as full R1', () => {
  const table = loadPricing({ bundledPath: fileURLToPath(new URL('../pricing/pricing.json', import.meta.url)) });
  assert.equal(matchModel(table, 'o3-2025-04-16', 'openai')?.inputPerM, 2);
  assert.equal(matchModel(table, 'openai/o3-2025-04-16')?.inputPerM, 2);
  assert.notEqual(matchModel(table, 'o3-mini', 'openai')?.inputPerM, 2);
  assert.equal(matchModel(table, 'o3-pro-2025-06-10', 'openai')?.inputPerM, 20);
  assert.notEqual(matchModel(table, 'deepseek-r1-distill-llama-70b')?.inputPerM, 0.5);
  assert.equal(matchModel(table, 'deepseek/deepseek-r1-0528')?.inputPerM, 0.5);
});

test('R11-05 project: a worktree named with + or @ (kept by git) still resolves its branch', async () => {
  const { createProjectResolver } = await import('../src/core/project.js');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r11wt-'));
  try {
    const gd = path.join(base, 'repo', '.git');
    fs.mkdirSync(path.join(gd, 'worktrees', 'wt+x@1'), { recursive: true });
    fs.writeFileSync(path.join(gd, 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(gd, 'worktrees', 'wt+x@1', 'HEAD'), 'ref: refs/heads/f3\n');
    fs.mkdirSync(path.join(base, 'wt+x@1'));
    fs.writeFileSync(path.join(base, 'wt+x@1', '.git'), `gitdir: ${path.join(gd, 'worktrees', 'wt+x@1')}\n`);
    const r = createProjectResolver({ env: { home: os.homedir() } });
    const p = r.resolveProject(path.join(base, 'wt+x@1'));
    assert.equal(r.resolveBranch(p.root), 'f3');
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('R11-07 vault walk: reaching the note cap exactly with only empty folders left is not truncated', async () => {
  const { createVault } = await import('../src/core/vault.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r11t-'));
  try {
    fs.writeFileSync(path.join(root, 'a.md'), '# a\n'); fs.writeFileSync(path.join(root, 'b.md'), '# b\n'); fs.mkdirSync(path.join(root, 'empty'));
    assert.equal((await createVault({ root, maxFiles: 2 }).index()).truncated, false);
    fs.writeFileSync(path.join(root, 'empty', 'c.md'), '# c\n');
    assert.equal((await createVault({ root, maxFiles: 2 }).index()).truncated, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('R12-07 network polls: a clock stepped back weeks does not freeze live limits, prices or status', async () => {
  const { createLiveLimits } = await import('../src/core/live-limits.js');
  const { createProviderStatus, createOpenRouterPrices } = await import('../src/core/extras.js');
  const H = 3600e3, D = 24 * H;
  let t = Date.UTC(2026, 11, 7, 12) + 30 * D;
  const now = () => t;
  const calls = { live: 0, status: 0, or: 0 };
  const fj = async (url) => {
    if (url.includes('oauth/usage')) { calls.live++; return { ok: true, status: 200, json: { five_hour: { utilization: 10, resets_at: new Date(t + H).toISOString() } } }; }
    if (url.includes('status')) { calls.status++; return { ok: true, status: 200, json: { status: { indicator: 'major', description: 'x' }, incidents: [{ name: 'old' }] } }; }
    calls.or++; return { ok: true, status: 200, json: { data: [{ id: 'x/y', pricing: { prompt: '0.000001', completion: '0.000002' } }] } };
  };
  const ll = createLiveLimits({ now, fetchJson: fj, readClaudeToken: () => ({ token: 'tok' }), readCodexToken: () => null, enabled: { claude: true }, onReading: () => {} });
  const ps = createProviderStatus({ fetchJson: fj, now });
  const or = createOpenRouterPrices({ fetchJson: fj, now });
  await ll.poll('claude'); await ps.maybeFetch('anthropic', 5); await or.refresh();
  t -= 30 * D;
  assert.equal(ps.get().anthropic, undefined, 'a status fetched "in the future" is not shown');
  for (let i = 0; i < 10; i++) { t += 60e3; await ll.poll('claude'); await ps.maybeFetch('anthropic', 5); await or.refresh(); }
  assert.ok(calls.live >= 2 && calls.status >= 2 && calls.or >= 2, JSON.stringify(calls));
});

test('R12-08 vault links: a link farm of many depths does not scan the vault once per depth', async () => {
  const { resolveLink, buildCatalog } = await import('../src/core/vault.js');
  const paths = []; for (let i = 0; i < 20000; i++) paths.push(`n${i % 50}/note${i}.md`);
  paths.push('index.md');
  const cat = buildCatalog(paths);
  const t0 = performance.now();
  for (let k = 1; k < 700; k++) resolveLink('x/'.repeat(k) + 'index', 'a.md', cat);
  assert.ok(performance.now() - t0 < 500, `${Math.round(performance.now() - t0)} ms`);
});

test('R12-09 vault links: an angle target containing < and a space is still a link (as the renderer shows it)', async () => {
  const { extractLinks } = await import('../src/core/vault.js');
  assert.deepEqual(extractLinks('[spec](<my notes/a<b.md>)').map((l) => l.target), ['my notes/a<b.md']);
  assert.deepEqual(extractLinks('[t](<a b.md> "title") [u](c.md "x")').map((l) => l.target), ['a b.md', 'c.md']);
});

test('R12-10 pricing: R1 distills are not priced as full R1', () => {
  const table = loadPricing({ bundledPath: fileURLToPath(new URL('../pricing/pricing.json', import.meta.url)) });
  for (const id of ['deepseek-r1-0528-qwen3-8b', 'deepseek-r1:8b', 'deepseek-r1:70b']) assert.notEqual(matchModel(table, id)?.inputPerM, 0.5, id);
  for (const id of ['deepseek-r1', 'deepseek-r1:671b', 'deepseek/deepseek-r1-0528']) assert.equal(matchModel(table, id)?.inputPerM, 0.5, id);
});

test('R13-03 claude auth: a refresh backoff set before a clock step back does not block refreshes for the size of the step', async () => {
  const kc = kcDoc('oldaccess-AAAAAAAA', 'refresh-A-12341234', T - 1000);
  let t = T + 30 * 86400e3; // clock ahead
  let fail = true;
  let calls = 0;
  const store = { read: async () => ({ source: 'keychain', doc: kc }), write: async () => true };
  const fetchJson = async () => { calls++; return fail ? { ok: false, status: 503, kind: 'http' } : okRefresh(); };
  const a = createClaudeAuth({ now: () => t, store, fetchJson, refresh: true });
  await a.getToken();
  assert.equal(calls, 1);
  fail = false;
  t = T + 60e3; // NTP steps back 30 days
  const r = await a.getToken();
  assert.equal(calls, 2, 'refresh retried');
  assert.equal(r?.token, 'newaccess-BBBBBBBB');
});

test('R13-07 vault links: many [](< starts before one > followed by a long whitespace run stay linear', async () => {
  const { extractLinks } = await import('../src/core/vault.js');
  const t0 = performance.now();
  extractLinks('[](<'.repeat(500) + '>' + ' '.repeat(1e6) + 'x');
  extractLinks('[](<'.repeat(500) + '>' + '\n'.repeat(1e6) + 'x');
  assert.ok(performance.now() - t0 < 300, `${Math.round(performance.now() - t0)} ms`);
  assert.deepEqual(extractLinks('[a](<x y.md>) [b](<x y.md> "t")').map((l) => l.target), ['x y.md', 'x y.md']);
});

test('R13-08 insights: a loop already running when found still alerts on live events; an old replayed episode does not', async () => {
  const { createInsights } = await import('../src/core/insights.js');
  const NOW = 1_800_000_000_000;
  let t = NOW;
  const alerts = [];
  const ins = createInsights({ now: () => t, alert: (k) => alerts.push(k) });
  const sig = 'Bash:npm test';
  for (let m = 40; m >= 0; m -= 2) ins.observe({ sessionId: 's1', harness: 'claude', ts: NOW - m * 60000, type: 'tool', tool: { name: 'Bash', sig } });
  for (let k = 1; k <= 5; k++) { t = NOW + k * 60000; ins.observe({ sessionId: 's1', harness: 'claude', ts: t, type: 'tool', tool: { name: 'Bash', sig } }); }
  assert.ok(alerts.some((k) => k.startsWith('stuck:s1:')), JSON.stringify(alerts));
  alerts.length = 0; t = NOW;
  ins.observe({ sessionId: 's2', harness: 'claude', ts: NOW, type: 'message', role: 'assistant' });
  for (let m = 0; m < 6; m++) ins.observe({ sessionId: 's2', harness: 'claude', ts: NOW - 5 * 3600e3 + m * 1000, type: 'tool', tool: { name: 'Bash', sig: 'Bash:ls' } });
  assert.deepEqual(alerts, []);
});

test('R13-09 insights: one far-future event does not shorten the 24 h replay ring', async () => {
  const { createInsights } = await import('../src/core/insights.js');
  const NOW = 1_800_000_000_000;
  const ins = createInsights({ now: () => NOW });
  for (let h = 23; h >= 0; h--) ins.observe({ sessionId: 's' + h, harness: 'claude', ts: NOW - h * 3600e3, type: 'message', role: 'user' });
  const before = JSON.stringify(ins.replay(NOW - 24 * 3600e3, NOW, 3600e3));
  ins.observe({ sessionId: 'bad', harness: 'x', ts: NOW + 20 * 86400e3, type: 'message', role: 'user' });
  assert.ok(JSON.stringify(ins.replay(NOW - 24 * 3600e3, NOW, 3600e3)).includes('"s23"'));
  assert.ok(before.includes('"s23"'));
});

test('R13-10 live limits: a clock stepped back by less than a day does not freeze polling', async () => {
  const { createLiveLimits } = await import('../src/core/live-limits.js');
  let t = 1_800_000_000_000;
  let calls = 0;
  const ll = createLiveLimits({ now: () => t, enabled: { claude: true }, readClaudeToken: async () => ({ token: 'x' }),
    fetchJson: async () => { calls++; return { ok: true, json: { five_hour: { utilization: 10, resets_at: new Date(t + 3600e3).toISOString() } } }; } });
  await ll.poll('claude');
  t -= 20 * 3600e3;
  for (let m = 0; m < 10; m++) { t += 60000; await ll.poll('claude'); }
  assert.ok(calls >= 2, `calls ${calls}`);
});

test('R14-01 stats: a richer archive day without project/model cells keeps the live ones', async () => {
  const { createStats } = await import('../src/core/stats.js');
  const D = 86400000;
  const t0 = Date.UTC(2026, 5, 10, 12, 0, 0);
  const s = createStats({ now: () => t0 + D, tzOffsetMin: 0 });
  s.addUsage({ key: 'x', ts: t0, harness: 'claude', provider: 'p', model: 'm', projectKey: 'P', projectName: 'P', sessionId: 'a', tokens: { in: 5 }, apiEquivalentUsd: 1 });
  s.loadArchive({ days: { '2026-06-10': { claude: { calls: 3, tokens: 100, roots: 1, agents: 1, buckets: [[12, 'p', 'm', 'P', 100, 0, 0, 0, 3, 0, 3]] } } } });
  assert.equal(s.projects('all', t0 + D).length, 1);
  assert.ok(s.compare('d30', t0 + D).length >= 1);
});

test('R14-02 stats archive: a real project named other on branch other is folded into the overflow, not lost', async () => {
  const { createStats } = await import('../src/core/stats.js');
  const D = 86400000;
  const t0 = Date.UTC(2026, 5, 10, 12, 0, 0);
  const s = createStats({ now: () => t0 + D, tzOffsetMin: 0 });
  let total = 0;
  for (let i = 0; i < 70; i++) { total += 1000 - i; s.addUsage({ key: 'k' + i, ts: t0, harness: 'claude', provider: 'p', model: 'm', projectKey: i === 0 ? 'other' : 'p' + i, projectName: 'x', branch: i === 0 ? 'other' : 'b', sessionId: 's' + i, tokens: { in: 1000 - i }, apiEquivalentUsd: 1 }); }
  const cells = s.exportArchive(t0 + D).projects['2026-06-10'];
  const sum = Object.values(cells).reduce((a, c) => a + c.t, 0);
  assert.equal(sum, total);
});

test('R14-03 store: mutually referencing parents do not pin both sessions at running', async () => {
  const { createStore } = await import('../src/core/store.js');
  const T0 = 1_800_000_000_000;
  let t = T0;
  const st = createStore({ now: () => t });
  const ev = (id, p) => ({ type: 'message', sessionId: id, harness: 'claude', ts: T0, text: 'x', parentSessionId: p });
  st.apply([ev('A', 'B'), ev('B', 'A')]);
  for (let i = 0; i < 6 * 720; i++) { t += 5000; st.tick(t); }
  assert.notEqual(st.get('A').status, 'running');
  assert.notEqual(st.get('B').status, 'running');
});

test('R14-08 every percent display goes through roundPct (no real value shown as 0% or 100%)', async () => {
  const fs = await import('node:fs');
  const src = (p) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8');
  for (const p of ['web/app.js', 'web/views/sessions.js']) assert.doesNotMatch(src(p), /\$\{Math\.round\([\w.]*pct\)\}%/i, p);
  assert.doesNotMatch(src('native/KulisWindow.swift').replace(/func pctText.*/, ''), /Int\([\w$]+\.rounded\(\)\)\)%/, 'menu bar');
});

test('R20-01 spawn adoption does not depend on the order child sessions are read in', async () => {
  const { createStore } = await import('../src/core/store.js');
  const T0 = 1_700_000_000_000;
  const sp = (ts, k) => ({ type: 'spawn', sessionId: 'P', harness: 'claude', ts, key: k, spawn: { harness: 'omp' }, cwd: '/w' });
  const ses = (id, ts) => ({ type: 'message', sessionId: id, harness: 'omp', ts, text: 'go', key: id + ts, cwd: '/w' });
  for (const order of [['Y', 'X'], ['X', 'Y']]) {
    const st = createStore({ now: () => T0 + 60000 });
    st.apply([sp(T0, 's1'), sp(T0 + 4000, 's2')]);
    for (const id of order) st.apply([id === 'X' ? ses('X', T0 + 5000) : ses('Y', T0 + 1000)]);
    assert.equal(st.get('X').parentId, 'P', order.join());
    assert.equal(st.get('Y').parentId, 'P', order.join());
    assert.deepEqual([...st.get('P').children].sort(), ['X', 'Y']);
  }
  for (const order of [['Y', 'X'], ['X', 'Y']]) {
    const st = createStore({ now: () => T0 + 60000 });
    st.apply([sp(T0, 's1')]);
    for (const id of order) st.apply([id === 'X' ? ses('X', T0 + 5000) : ses('Y', T0 + 1000)]);
    assert.equal(st.get('Y').parentId, 'P', 'earliest-started candidate wins: ' + order.join());
    assert.equal(st.get('X').parentId, null, order.join());
    assert.deepEqual(st.get('P').children, ['Y']);
  }
});

test('R20-02 results for calls never seen pending do not grow the resolved-call set without bound', async () => {
  const { createStore } = await import('../src/core/store.js');
  const src = (await import('node:fs')).readFileSync(new URL('../src/core/store.js', import.meta.url), 'utf8');
  const max = Number(/const DONE_CALLS_MAX = ([\d_]+)/.exec(src)[1].replace(/_/g, ''));
  const st = createStore({ now: () => 1_700_000_100_000 });
  const evs = [];
  for (let i = 0; i < max + 50; i++) evs.push({ type: 'tool', sessionId: 'A', harness: 'claude', ts: 1_700_000_000_000 + i, key: 'A:r' + i, callId: 'c' + i, toolResult: true, tool: { name: 'bash', result: true } });
  st.apply(evs);
  assert.ok(st.get('A'));
  assert.match(src, /m\.doneCalls\.add\(callKey\);[^\n]*\n\s*if \(m\.doneCalls\.size > DONE_CALLS_MAX\)/);
});

test('R21-01 a call re-keyed under another session or an older time leaves project sessions and last active consistent', async () => {
  const { createStats } = await import('../src/core/stats.js');
  const NOW = Date.UTC(2025, 5, 15, 12);
  const u = (o) => ({ key: 'k', ts: NOW - 3600000, harness: 'h', provider: 'p', model: 'm', tokens: { input: 10, output: 0 }, apiEquivalentUsd: 1, projectKey: 'a#1', branch: 'main', sessionId: 's1', ...o });
  const s = createStats({ now: () => NOW, tzOffsetMin: 0 });
  s.addUsage(u({}));
  s.addUsage(u({ sessionId: 's2', ts: NOW - 7200000 }));
  const p = s.projects('all', NOW)[0];
  assert.equal(p.sessions, 1);
  assert.equal(p.lastTs, NOW - 7200000);
  const fresh = createStats({ now: () => NOW, tzOffsetMin: 0 });
  fresh.addUsage(u({ sessionId: 's2', ts: NOW - 7200000 }));
  assert.deepEqual(s.exportArchive(NOW).projects, fresh.exportArchive(NOW).projects, 'same archive as ingesting only the final record');
});

const T0R21 = 1_700_000_000_000;
test('R21-02 a spawn-adopted child whose start moves earlier is re-matched (same parent in any order)', async () => {
  const { createStore } = await import('../src/core/store.js');
  const mk = (order) => {
    const st = createStore({ now: () => T0R21 + 600000 });
    st.apply([{ type: 'message', sessionId: 'P', harness: 'claude', ts: T0R21 - 5000, text: 'hi', key: 'Pm', cwd: '/w' },
              { type: 'spawn', sessionId: 'P', harness: 'claude', ts: T0R21 + 15000, key: 'h', spawn: { harness: 'omp' } }]);
    const ev = { a: { type: 'message', sessionId: 'C', harness: 'omp', ts: T0R21 + 8000, text: 'a', key: 'Ca', cwd: '/w' },
                 b: { type: 'message', sessionId: 'C', harness: 'omp', ts: T0R21 + 107000, text: 'b', key: 'Cb', cwd: '/w' } };
    for (const k of order) st.apply([ev[k]]);
    return st.get('C').parentId;
  };
  assert.equal(mk(['b', 'a']), mk(['a', 'b']));
});
test('R21-03 adoption never plans a cycle for a claimed child, and moved children are re-sent', async () => {
  const { createStore } = await import('../src/core/store.js');
  const st = createStore({ now: () => T0R21 + 60000 });
  st.apply([{ type: 'message', sessionId: 'P1', harness: 'claude', ts: T0R21 - 5000, text: 'hi', key: 'P1m', cwd: '/w' }]);
  st.apply([{ type: 'spawn', sessionId: 'P1', harness: 'claude', ts: T0R21 + 2000, key: 'h1', spawn: { harness: 'omp' } }]);
  st.apply([{ type: 'message', sessionId: 'X', harness: 'omp', ts: T0R21 + 1500, text: 'x', key: 'Xm', cwd: '/w' }]);
  st.apply([{ type: 'message', sessionId: 'Y', harness: 'claude', ts: T0R21 + 1550, text: 'y', key: 'Ym', cwd: '/w', parentSessionId: 'X' }]);
  const c = st.apply([{ type: 'spawn', sessionId: 'Y', harness: 'claude', ts: T0R21 + 1600, key: 'h2', spawn: { harness: 'omp' } }]);
  assert.equal(st.get('X').parentId, 'P1');
  assert.ok(st.get('X').parentId === 'P1' || c.has('X'), 'X detached but not re-sent');
});

test('R22-01 insights: a stuck alert withheld during the initial scan (notifier not ready) still alerts once ready', async () => {
  const { createInsights } = await import('../src/core/insights.js');
  const NOW = 1_800_000_000_000;
  let t = NOW;
  let ready = false;
  const sent = [];
  const ins = createInsights({ now: () => t, alert: (k) => { if (!ready) return null; sent.push(k); return { key: k }; } });
  const sig = 'Bash:npm test';
  for (let m = 8; m >= 1; m--) ins.observe({ sessionId: 's1', harness: 'claude', ts: NOW - m * 60000, type: 'tool', tool: { name: 'Bash', sig } });
  assert.deepEqual(sent, []);
  ready = true;
  t = NOW + 60000;
  ins.observe({ sessionId: 's1', harness: 'claude', ts: t, type: 'tool', tool: { name: 'Bash', sig } });
  assert.equal(sent.filter((k) => k.startsWith('stuck:s1:')).length, 1, JSON.stringify(sent));
  t += 60000;
  ins.observe({ sessionId: 's1', harness: 'claude', ts: t, type: 'tool', tool: { name: 'Bash', sig } });
  assert.equal(sent.filter((k) => k.startsWith('stuck:s1:')).length, 1, 'once only');
});

test('R22-02 adoption never plans a mutual cycle within one pass; result is the same batched or one by one', async () => {
  const { createStore } = await import('../src/core/store.js');
  const T = 1_700_000_000_000;
  const evs = [
    { type: 'message', sessionId: 'A', harness: 'omp', ts: T + 1000, text: 'a', key: 'Am', cwd: '/w' },
    { type: 'spawn', sessionId: 'A', harness: 'omp', ts: T + 1400, key: 'h1', spawn: { harness: 'omp' } },
    { type: 'message', sessionId: 'B', harness: 'omp', ts: T + 1500, text: 'b', key: 'Bm', cwd: '/w' },
    { type: 'spawn', sessionId: 'B', harness: 'omp', ts: T + 1600, key: 'h2', spawn: { harness: 'omp' } },
    { type: 'message', sessionId: 'C', harness: 'omp', ts: T + 1700, text: 'c', key: 'Cm', cwd: '/w' },
  ];
  const res = (st) => ['A', 'B', 'C'].map((i) => i + ':' + st.get(i).parentId).join(' ');
  const a = createStore({ now: () => T + 60000 }); a.apply(evs);
  const b = createStore({ now: () => T + 60000 }); for (const e of evs) b.apply([e]);
  assert.equal(res(a), 'A:null B:A C:B');
  assert.equal(res(b), res(a));
  a.apply([{ type: 'message', sessionId: 'Z', harness: 'omp', ts: T + 9e6, text: 'z', key: 'Zm' }]);
  assert.equal(res(a), 'A:null B:A C:B', 'stable after an unrelated pass');
});

test('R22-03 the cwd tie-break uses each session start cwd, not the last event read', async () => {
  const { createStore } = await import('../src/core/store.js');
  const T = 1_700_000_000_000;
  const base = [{ type: 'message', sessionId: 'P', harness: 'claude', ts: T - 5000, text: 'p', key: 'Pm', cwd: '/w' },
    { type: 'spawn', sessionId: 'P', harness: 'claude', ts: T, key: 'h', spawn: { harness: 'omp' } },
    { type: 'message', sessionId: 'D', harness: 'omp', ts: T + 3000, text: 'd', key: 'Dm', cwd: '/w' }];
  const c1 = { type: 'message', sessionId: 'C', harness: 'omp', ts: T + 1000, text: 'c', key: 'C1', cwd: '/w' };
  const c2 = { type: 'message', sessionId: 'C', harness: 'omp', ts: T + 50000, text: 'c', key: 'C2', cwd: '/elsewhere' };
  for (const ord of [[c1, c2], [c2, c1]]) {
    const st = createStore({ now: () => T + 600000 });
    st.apply(base);
    for (const e of ord) st.apply([e]);
    assert.equal(st.get('C').cwd, '/elsewhere', 'shown cwd is the newest event');
    assert.equal(st.get('C').parentId, 'P');
    assert.equal(st.get('D').parentId, null);
  }
});

test('R23-01 an adoption plan is applied as a whole (no planned link refused by a claim the same pass moves)', async () => {
  const { createStore } = await import('../src/core/store.js');
  const T = 1_700_000_000_000;
  const pre = [
    { type: 'message', sessionId: 'D', harness: 'claude', ts: T, text: 'd', key: 'Dm', cwd: '/w' },
    { type: 'message', sessionId: 'A', harness: 'omp', ts: T + 1000, text: 'a', key: 'Am', cwd: '/w' },
    { type: 'message', sessionId: 'C', harness: 'omp', ts: T + 1150, text: 'c', key: 'Cm', cwd: '/w' },
    { type: 'spawn', sessionId: 'C', harness: 'omp', ts: T + 1200, key: 'k2', spawn: { harness: 'omp' } },
  ];
  const late = [
    { type: 'spawn', sessionId: 'A', harness: 'omp', ts: T + 1000, key: 'k1', spawn: { harness: 'omp' } },
    { type: 'spawn', sessionId: 'D', harness: 'claude', ts: T + 1100, key: 'k3', spawn: { harness: 'omp' } },
  ];
  const res = (st) => ['A', 'C', 'D'].map((i) => i + ':' + st.get(i).parentId).join(' ');
  const a = createStore({ now: () => T + 60000 }); a.apply([...pre, ...late]);
  const b = createStore({ now: () => T + 60000 }); b.apply(pre); b.apply(late);
  assert.equal(res(b), res(a));
});

test('R23-02 a hint whose child gets another definite parent is freed and adopts the next fitting session', async () => {
  const { createStore } = await import('../src/core/store.js');
  const T = 1_700_000_000_000;
  const base = [
    { type: 'message', sessionId: 'P1', harness: 'claude', ts: T - 5000, text: 'p', key: 'P1m', cwd: '/w' },
    { type: 'message', sessionId: 'P2', harness: 'claude', ts: T - 5000, text: 'p', key: 'P2m', cwd: '/w' },
    { type: 'spawn', sessionId: 'P1', harness: 'claude', ts: T, key: 'h', spawn: { harness: 'omp' } },
    { type: 'message', sessionId: 'C', harness: 'omp', ts: T + 1000, text: 'c', key: 'Cm', cwd: '/w' },
    { type: 'message', sessionId: 'D', harness: 'omp', ts: T + 3000, text: 'd', key: 'Dm', cwd: '/w' },
  ];
  const def = { type: 'message', sessionId: 'C', harness: 'omp', ts: T + 2000, text: 'c', key: 'Cdef', parentSessionId: 'P2' };
  const st = createStore({ now: () => T + 600000 });
  st.apply(base);
  assert.equal(st.get('C').parentId, 'P1');
  st.apply([def]);
  assert.equal(st.get('C').parentId, 'P2');
  assert.equal(st.get('D').parentId, 'P1');
});

test('R24-01 cross-harness spawns (claude runs omp, omp runs claude) give one tree in any read order', async () => {
  const { createStore } = await import('../src/core/store.js');
  const T = 1_700_000_000_000;
  const A = [{ type: 'message', sessionId: 'A', harness: 'claude', ts: T + 1200, text: 'x', key: 'a0', cwd: '/p' },
    { type: 'spawn', sessionId: 'A', harness: 'claude', ts: T + 1500, key: 'ah', spawn: { harness: 'omp' }, cwd: '/p' }];
  const B = [{ type: 'message', sessionId: 'B', harness: 'omp', ts: T + 1300, text: 'x', key: 'b0', cwd: '/p' },
    { type: 'spawn', sessionId: 'B', harness: 'omp', ts: T + 1600, key: 'bh', spawn: { harness: 'claude' }, cwd: '/p' }];
  const show = (st) => ['A', 'B'].map((i) => i + ':' + st.get(i).parentId).join(' ');
  const out = new Set();
  for (const evs of [[...A, ...B], [...B, ...A]]) {
    const st = createStore({ now: () => T + 600000 });
    st.apply(evs);
    out.add(show(st));
    const one = createStore({ now: () => T + 600000 });
    for (const e of evs) one.apply([e]);
    out.add(show(one));
  }
  assert.equal(out.size, 1, [...out].join(' | '));
});
