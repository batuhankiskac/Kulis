// Stats model cells: compare(), providerHealth(), key replacement, archive instead of live. Synthetic data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStats } from '../src/core/stats.js';

const NOW = Date.UTC(2025, 5, 15, 12, 0, 0);
const H = 3_600_000;
const D = 24 * H;
const mk = () => createStats({ now: () => NOW, tzOffsetMin: 0 });
const rt = (x) => JSON.parse(JSON.stringify(x));
let seq = 0;
const use = (st, daysAgo, o = {}) => st.addUsage({
  key: `k${seq++}`, ts: NOW - daysAgo * D - H, harness: 'omp', provider: 'nim', model: 'big', project: 'p',
  tokens: { in: 1000, out: 100, cacheRead: 1000, cacheWrite: 0 }, apiEquivalentUsd: 1, billedUsd: 0,
  durationMs: 2000, ttftMs: 500, speedBasis: 'measured', cacheSavedUsd: 0.5, ...o,
});

test('compare: rows per provider+model, harnesses merged, windows', () => {
  const st = mk();
  use(st, 0);
  use(st, 0, { harness: 'claude', speedBasis: 'estimated', ttftMs: undefined, durationMs: 4000 });
  use(st, 3);
  use(st, 20, { model: 'old' });
  const today = st.compare('today', NOW);
  assert.equal(today.length, 1);
  const r = today[0];
  assert.equal(r.calls, 2);
  assert.deepEqual(r.harnesses, ['claude', 'omp']);
  assert.equal(r.speedBasis, 'mixed');
  assert.ok(r.tpsP50 > 0 && r.tpsP90 >= r.tpsP50);
  assert.ok(r.ttftP50 > 300 && r.ttftP50 < 800);
  assert.equal(r.cacheSavedUsd, 1);
  assert.equal(r.cacheRatio, 1000 * 2 / (2000 * 2 + 0 + 0 + 0) );
  assert.equal(r.tokens.total, 2 * 2100);
  assert.equal(st.compare('d7', NOW)[0].calls, 3);
  assert.equal(st.compare('d30', NOW).length, 2);
  assert.equal(st.compare('bogus', NOW)[0].calls, 3, 'invalid window falls back to d7');
});

test('compare: unpriced cache savings are null, not 0; basis labels', () => {
  const st = mk();
  use(st, 0, { cacheSavedUsd: null });
  use(st, 0, { model: 'est', speedBasis: 'estimated', ttftMs: undefined });
  use(st, 0, { model: 'none', durationMs: undefined, speedBasis: undefined });
  const by = Object.fromEntries(st.compare('today', NOW).map((r) => [r.model, r]));
  assert.equal(by.big.cacheSavedUsd, null);
  assert.equal(by.big.speedBasis, 'measured');
  assert.equal(by.est.speedBasis, 'estimated');
  assert.equal(by.none.speedBasis, null);
  assert.equal(by.none.tpsP50, null);
});

test('errors: providerHealth, error rate, last error, error calls are not speed samples', () => {
  const st = mk();
  use(st, 0);
  use(st, 0, { stopReason: 'error', errorStatus: 530, errorText: 'HTML error page (status 530)', speedBasis: undefined, durationMs: undefined, ttftMs: undefined, tokens: { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 }, ts: NOW - 5000, cacheSavedUsd: null });
  use(st, 0, { stopReason: 'error', errorStatus: 429, errorText: 'rate limited', ts: NOW - 1000, tokens: { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 }, cacheSavedUsd: null });
  use(st, 0, { stopReason: 'aborted' });
  const [h] = st.providerHealth('today', NOW);
  assert.equal(h.provider, 'nim');
  assert.equal(h.calls, 4);
  assert.equal(h.errors, 2);
  assert.equal(h.errorRate, 0.5);
  assert.deepEqual(h.byStatus, { 429: 1, 530: 1 });
  assert.deepEqual(h.byKind, { rate_limit: 1, tunnel: 1 });
  assert.equal(h.lastErrorAt, NOW - 1000);
  assert.equal(h.lastErrorText, 'rate limited');
  assert.equal(st.compare('today', NOW)[0].errors, 2);
});

test('same key: re-adding does not double count; replacing reverses histogram, errors and lastError exactly', () => {
  const st = mk();
  const a = { key: 'x', ts: NOW - H, harness: 'omp', provider: 'p', model: 'm', tokens: { in: 10, out: 100, cacheRead: 0, cacheWrite: 0 }, durationMs: 2000, ttftMs: 1000, speedBasis: 'measured' };
  st.addUsage(a);
  st.addUsage(a);
  const once = rt(st.compare('today', NOW));
  assert.equal(once[0].calls, 1);
  st.addUsage({ ...a, durationMs: 11000 });
  assert.notEqual(st.compare('today', NOW)[0].tpsP50, once[0].tpsP50);
  st.addUsage(a);
  assert.deepEqual(rt(st.compare('today', NOW)), once, 'back to the original record = original numbers');
  const err = { ...a, key: 'e', stopReason: 'error', errorStatus: 503, errorText: 'down', ts: NOW - 100 };
  st.addUsage(err);
  assert.equal(st.providerHealth('today', NOW)[0].lastErrorAt, NOW - 100);
  st.addUsage({ ...err, stopReason: 'stop', errorStatus: undefined });
  const h = st.providerHealth('today', NOW)[0];
  assert.equal(h.errors, 0);
  assert.equal(h.lastErrorAt, null);
  assert.deepEqual(h.byStatus, {});
});

test('archive: models round-trip, are capped, text re-sanitised, and replace (never add to) live cells', () => {
  const a = mk();
  for (let d = 0; d < 3; d++) use(a, d);
  use(a, 0, { stopReason: 'error', errorStatus: 530, errorText: 'x', speedBasis: undefined });
  const arch = rt(a.exportArchive(NOW));
  assert.ok(arch.models && Object.keys(arch.models).length === 3);
  const before = rt(a.compare('d30', NOW));
  a.loadArchive(arch);
  assert.deepEqual(rt(a.compare('d30', NOW)), before, 'reloading over the same live data changes nothing');

  // a fresh process whose harness deleted everything: rows come from the archive
  const b = mk();
  b.loadArchive(arch);
  const rows = b.compare('d30', NOW);
  assert.equal(rows[0].calls, before[0].calls);
  assert.equal(rows[0].errors, 1);
  assert.equal(rows[0].tpsP50, before[0].tpsP50);

  // poorer live data (1 call) vs richer archive: archive cell used instead, live not added
  const c = mk();
  c.loadArchive(arch);
  use(c, 0);
  assert.equal(c.compare('today', NOW)[0].calls, 2, 'archive today has 2 calls (richer than 1 live call)');

  // tamper: huge / hostile text is clipped and tags stripped on export
  const t = rt(arch);
  const day = Object.keys(t.models)[0];
  const key = Object.keys(t.models[day])[0];
  t.models[day][key].e = 1;
  t.models[day][key].le = '<html>' + 'x'.repeat(500);
  const d = mk();
  d.loadArchive(t);
  const out = rt(d.exportArchive(NOW));
  assert.ok(!JSON.stringify(out.models).includes('<'));
});

test('archive: missing or corrupt models degrade to no model rows; cell cap of 64 per day', () => {
  const a = mk();
  use(a, 0);
  const arch = rt(a.exportArchive(NOW));
  for (const bad of [undefined, null, 5, 'x', [], { '2025-06-15': 7 }, { '2025-06-15': { 'omp|nim|big': { n: 'x', hm: { a: 'b' } } } }]) {
    const b = mk();
    b.loadArchive({ ...arch, models: bad });
    assert.doesNotThrow(() => b.compare('d30', NOW));
    assert.doesNotThrow(() => b.exportArchive(NOW));
  }
  const c = mk();
  const { models: _m, ...old } = arch;
  c.loadArchive(old);
  assert.equal(c.compare('d30', NOW).length, 0);

  const many = mk();
  for (let i = 0; i < 100; i++) use(many, 0, { model: `m${i}` });
  const ex = rt(many.exportArchive(NOW));
  assert.equal(Object.keys(Object.values(ex.models)[0]).length, 64);
});

test('compare: apiEquivalentUsd is null for unpriced models, a number when priced, and survives archive round trip', () => {
  const st = mk();
  use(st, 0, { model: 'selfhost', apiEquivalentUsd: null, cacheSavedUsd: null });
  use(st, 0, { model: 'priced' });
  use(st, 0, { model: 'mixed', apiEquivalentUsd: null, cacheSavedUsd: null });
  use(st, 0, { model: 'mixed', apiEquivalentUsd: 2 });
  const by = (s) => Object.fromEntries(s.compare('today', NOW).map((r) => [r.model, r]));
  const a = by(st);
  assert.equal(a.selfhost.apiEquivalentUsd, null);
  assert.equal(a.priced.apiEquivalentUsd, 1);
  assert.equal(a.mixed.apiEquivalentUsd, 2, 'mix: the priced part is summed');
  const st2 = mk();
  st2.loadArchive(rt(st.exportArchive(NOW)));
  const b = by(st2);
  assert.equal(b.selfhost.apiEquivalentUsd, null);
  assert.equal(b.priced.apiEquivalentUsd, 1);
  assert.equal(b.mixed.apiEquivalentUsd, 2);
});
