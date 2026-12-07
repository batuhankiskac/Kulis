import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLimits } from '../src/core/limits.js';
import { createRedactor } from '../src/core/redact.js';
import { createSearch } from '../src/core/search.js';

const H = 3600e3;
const D = 24 * H;
const T = Date.parse('2026-12-07T12:00:00Z');
const cfg = { providers: { claude: { usage: [{ harness: 'claude' }] } } };

test('R25-01 a reading stamped in the future (clock corrected since) does not block newer readings', () => {
  const state = { claude: { reading: { fetchedAtMs: T + 2 * D, windows: { five_hour: { pct: 90, resetsAt: T + 3 * H } }, localShare: 1, origin: 'live' } } };
  const l = createLimits({ now: () => T, config: cfg, state });
  l.markReady();
  assert.equal(l.ingestLive('claude', { windows: { five_hour: { pct: 5, resetsAt: T + 4 * H } } }, T), true);
  assert.equal(l.compute(T).providers[0].windows[0].usedPct, 5);
  // and a future-stamped candidate does not replace the corrected one
  assert.equal(l.ingestLive('claude', { windows: { five_hour: { pct: 70, resetsAt: T + 4 * H } } }, T + D), false);
  assert.equal(l.compute(T).providers[0].windows[0].usedPct, 5);
});

test('R25-02 a window at 99.96% is not rounded to full', () => {
  const l = createLimits({ now: () => T, config: cfg, state: { claude: { samples: { five_hour: [{ at: T - H, usdPerPct: 1 }], seven_day: [] } } } });
  l.markReady();
  l.ingestLive('claude', { windows: { five_hour: { pct: 99.96, resetsAt: T + 2 * H } } }, T);
  const w = l.compute(T).providers[0].windows[0];
  assert.ok(w.usedPct < 100);
  assert.notEqual(w.projection?.fullAt, T);
});

test('R25-03 hex secrets behind an underscore prefix are redacted', () => {
  const r = createRedactor({});
  const hex = '0123456789abcdef'.repeat(4);
  assert.equal(r.str(`dop_v1_${hex}`, 300), 'dop_v1_[redacted]');
  assert.equal(r.str(`tok_${hex}`, 300), 'tok_[redacted]');
});

test('R25-04 other Authorization header schemes are redacted', () => {
  const r = createRedactor({});
  assert.equal(r.str('Authorization: Token abcdef0123456789xyz'), 'Authorization: Token [redacted]');
  assert.equal(r.str('Authorization: ApiKey abc123xyz9'), 'Authorization: ApiKey [redacted]');
  assert.equal(r.str('the Token count is 5'), 'the Token count is 5');
});

test('R25-05 search snippets fit the API clip and keep the hit visible with matching ranges', () => {
  const r = createRedactor({});
  const s = createSearch({ redact: (t) => r.str(t, 400) });
  s.index({ sessionId: 'a', type: 'message', role: 'user', text: `${'y'.repeat(300)} needle ${'z'.repeat(80)}` });
  const o = r.deep(s.query('needle')).results[0];
  assert.ok(o.snippet.length <= 160);
  assert.equal(o.ranges.length, 1);
  const [a, b] = o.ranges[0];
  assert.equal(o.snippet.slice(a, b), 'needle');
});
