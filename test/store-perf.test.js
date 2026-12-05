// Store: per-session perf ring, error list and last prompt (derived, bounded, replay-safe). Synthetic data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../src/core/store.js';

const T0 = 1_700_000_000_000;
let clock = T0;
const mk = () => createStore({ now: () => clock });
const use = (i, o = {}) => ({
  key: `omp:s1:msg:${i}`, harness: 'omp', sessionId: 's1', ts: T0 + i * 1000, type: 'usage', model: 'm', provider: 'p',
  tokens: { in: 1000, out: 100, cacheRead: 500, cacheWrite: 0 },
  durationMs: 2000, ttftMs: 500, speedBasis: 'measured', stopReason: 'stop', ...o,
});

test('usageRecords expose the perf/error fields', () => {
  clock = T0;
  const st = mk();
  st.apply([use(1, { stopReason: 'error', errorStatus: 530, errorText: 'tunnel down' })]);
  const r = st.usageRecords()[0];
  assert.equal(r.durationMs, 2000);
  assert.equal(r.ttftMs, 500);
  assert.equal(r.speedBasis, 'measured');
  assert.equal(r.stopReason, 'error');
  assert.equal(r.errorStatus, 530);
  assert.equal(r.errorText, 'tunnel down');
});

test('perfOf: ring, live tok/s window, last prompt', () => {
  clock = T0 + 5000;
  const st = mk();
  st.apply([use(1), use(2)]);
  const p = st.perfOf('s1');
  assert.equal(p.ring.length, 2);
  assert.ok(Math.abs(p.ring[0].tps - 100 / 1.5) < 1e-9);
  assert.equal(p.ring[0].basis, 'measured');
  assert.equal(p.liveTps.basis, 'measured');
  assert.deepEqual(p.lastPrompt, { tokens: 1500, model: 'm', provider: 'p', ts: T0 + 2000 });
  clock = T0 + 2000 + 60_000;
  assert.equal(st.perfOf('s1').liveTps, null, 'a reading 60 s old is no longer live');
  assert.equal(st.perfOf('nope'), null);
});

test('perfOf: ring is bounded to 24, errors to count + 5 recent', () => {
  clock = T0;
  const st = mk();
  const evs = [];
  for (let i = 1; i <= 40; i++) evs.push(use(i));
  for (let i = 41; i <= 50; i++) evs.push(use(i, { stopReason: 'error', errorStatus: 429, durationMs: undefined, ttftMs: undefined, speedBasis: undefined, tokens: { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 } }));
  st.apply(evs);
  const p = st.perfOf('s1');
  assert.equal(p.ring.length, 24);
  assert.equal(p.ring[23].ts, T0 + 40_000);
  assert.equal(p.errors.count, 10);
  assert.equal(p.errors.recent.length, 5);
  assert.equal(p.errors.recent[4].ts, T0 + 50_000);
  assert.equal(p.errors.recent[0].kind, 'rate_limit');
  assert.equal(p.lastPrompt.ts, T0 + 40_000, 'zero-token failed calls never become the last prompt');
});

test('replaying a key is a no-op; replacing it rebuilds the derived state', () => {
  clock = T0;
  const st = mk();
  const e = use(1, { stopReason: 'error', errorStatus: 503, speedBasis: undefined });
  const before = st.apply([e]);
  assert.ok(before.size >= 1);
  assert.equal(st.apply([e]).size, 0, 'identical replay reports no change');
  assert.equal(st.perfOf('s1').errors.count, 1);
  st.apply([{ ...e, stopReason: 'stop', errorStatus: undefined, speedBasis: 'measured' }]);
  const p = st.perfOf('s1');
  assert.equal(p.errors.count, 0);
  assert.equal(p.ring.length, 1);
});

test('HTML-looking errorText is clipped to a safe summary', () => {
  clock = T0;
  const st = mk();
  st.apply([use(1, { stopReason: 'error', errorStatus: 530, errorText: '<html><body>Cloudflare tunnel</body></html>' })]);
  assert.equal(st.perfOf('s1').errors.recent[0].text, 'HTML error page (status 530)');
});
