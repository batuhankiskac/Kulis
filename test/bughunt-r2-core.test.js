import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createStore } from '../src/core/store.js';
import { createSearch } from '../src/core/search.js';
import { createLimits } from '../src/core/limits.js';
import { createNotifier } from '../src/core/notifier.js';

const KULIS = fileURLToPath(new URL('../bin/kulis.js', import.meta.url));

test('C1: a non-string tool.name does not abort the batch', () => {
  for (const name of [5, { a: 1 }, ['x']]) {
    const st = createStore({ now: () => 1e12 });
    const e = (id, ts, k, extra) => ({ harness: 'claude', sessionId: id, ts, key: k, ...extra });
    st.apply([
      e('s1', 1e12, 'k0', { type: 'message', role: 'user', text: 'hi' }),
      e('s1', 1e12 + 1, 'k1', { type: 'tool', tool: { name } }),
      e('s2', 1e12 + 2, 'k2', { type: 'message', role: 'user', text: 'later' }),
    ]);
    assert.ok(st.get('s2'), `later event kept for ${JSON.stringify(name)}`);
  }
});

test('C2: search highlight ranges survive characters whose lower case is longer (Turkish)', () => {
  const s = createSearch();
  s.index({ sessionId: 'a', type: 'message', role: 'user', text: 'İİİİ merhaba dünya', key: '1', ts: 1 });
  const r = s.query('merhaba').results[0];
  assert.deepEqual(r.ranges, [[5, 12]]);
  assert.equal(r.snippet.slice(...r.ranges[0]), 'merhaba');
  const r2 = s.query('İİ').results[0];
  assert.deepEqual(r2.ranges, [[0, 4]]);
});

test('C3: empty or blank numeric flags are rejected', () => {
  for (const args of [['serve', '--port='], ['serve', '--port', ''], ['serve', '--idle-ms='], ['serve', '--finish-ms', '  ']]) {
    const r = spawnSync(process.execPath, [KULIS, ...args], { encoding: 'utf8', timeout: 5000 });
    assert.equal(r.status, 2, `${args.join(' ')} -> ${r.status} ${r.stderr}`);
    assert.match(r.stderr, /needs a non-negative number/);
  }
});

test('C4: codex pace projection is dropped when the newest reading is stale', () => {
  const T = 1.8e12, H = 3600e3, M = 60e3;
  const mk = (ts, p) => ({ ts, limits: { provider: 'codex', planType: 'plus', primary: { usedPct: p, windowMinutes: 300, resetsAt: T + 3 * H }, secondary: null } });
  const L = createLimits({ now: () => T, config: { providers: { codex: {} }, rates: [] } });
  L.observe(mk(T - 110 * M, 10));
  L.observe(mk(T - 100 * M, 40));
  L.markReady();
  assert.equal(L.compute(T).providers[0].windows[0].projection, null, 'newest reading is 100 min old');
  const L2 = createLimits({ now: () => T, config: { providers: { codex: {} }, rates: [] } });
  L2.observe(mk(T - 10 * M, 10));
  L2.observe(mk(T - 5 * M, 20));
  L2.markReady();
  const w = L2.compute(T).providers[0].windows[0];
  assert.ok(w.projection && w.projection.fullAt > T, JSON.stringify(w.projection));
});

test('C5: notifier clip never leaves a lone surrogate', () => {
  const sent = [];
  const n = createNotifier({ platform: 'darwin', send: (t, b) => sent.push(b) });
  n.markReady();
  const label = 'x'.repeat(78) + '\u{1F600}tail';
  const out = n.observe([{ id: 'a', to: 'finished', from: 'working', isRoot: true, lastActivityAt: 1, label }]);
  assert.ok(out[0].body.isWellFormed(), JSON.stringify(out[0].body));
  assert.ok(out[0].body.length <= 80);
});
