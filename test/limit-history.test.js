// Limit history: sample gap, window reset restart, attach clones, state round-trip and sanitisation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLimitHistory } from '../src/core/limit-history.js';

const T0 = 1_770_000_000_000;
const MIN = 60_000;

const payload = (usedPct, resetsAt = T0 + 3_600_000, extra = {}) => ({
  generatedAt: T0,
  providers: [
    { id: 'claude', label: 'Claude', windows: [{ id: 'five_hour', label: '5h', usedPct, resetsAt, estimated: false, ...extra }], plan: 'pro' },
  ],
});

test('observe samples at most once per gap, ignores out-of-order timestamps, returns changed', () => {
  const h = createLimitHistory({ maxSamples: 10, minGapMs: 5 * MIN });
  assert.equal(h.observe(payload(10), T0), true, 'first observation starts a window');
  assert.equal(h.observe(payload(12), T0 + 2 * MIN), false, 'inside gap: skipped');
  assert.equal(h.observe(payload(20), T0 + 5 * MIN), true, 'at gap boundary: appended');
  assert.equal(h.observe(payload(25), T0 + 4 * MIN), false, 'earlier than last sample: skipped');
  const state = h.exportState();
  assert.equal(state.v, 1);
  const entry = state.keys['claude|five_hour'];
  assert.equal(entry.p, 'Claude');
  assert.equal(entry.w, '5h');
  assert.deepEqual(entry.s, [[T0, 10], [T0 + 5 * MIN, 20]]);
  // identical percent still appends after the gap (flat line), but not within it
  assert.equal(h.observe(payload(20), T0 + 7 * MIN), false);
  assert.equal(h.observe(payload(20), T0 + 10 * MIN), true);
  assert.equal(h.exportState().keys['claude|five_hour'].s.length, 3);
});

test('a new resetsAt restarts the sample list; same resetsAt keeps accumulating', () => {
  const h = createLimitHistory({ maxSamples: 10, minGapMs: 5 * MIN });
  h.observe(payload(30, T0 + 1000), T0);
  h.observe(payload(40, T0 + 1000), T0 + 10 * MIN);
  const reset2 = T0 + 7_200_000;
  assert.equal(h.observe(payload(5, reset2), T0 + 20 * MIN), true);
  let entry = h.exportState().keys['claude|five_hour'];
  assert.equal(entry.r, reset2);
  assert.deepEqual(entry.s, [[T0 + 20 * MIN, 5]]);
  // null reset both sides is the same instance
  const n = createLimitHistory({ maxSamples: 10, minGapMs: 5 * MIN });
  n.observe(payload(1, null), T0);
  n.observe(payload(2, null), T0 + 10 * MIN);
  assert.equal(n.exportState().keys['claude|five_hour'].s.length, 2);
  n.observe(payload(3, reset2), T0 + 20 * MIN);
  assert.deepEqual(n.exportState().keys['claude|five_hour'].s, [[T0 + 20 * MIN, 3]]);
});

test('maxSamples drops the oldest samples and invalid payloads never throw', () => {
  const h = createLimitHistory({ maxSamples: 3, minGapMs: 0 });
  for (let n = 0; n < 5; n++) h.observe(payload(n), T0 + n * MIN);
  assert.deepEqual(h.exportState().keys['claude|five_hour'].s, [[T0 + 2 * MIN, 2], [T0 + 3 * MIN, 3], [T0 + 4 * MIN, 4]]);
  for (const bad of [null, undefined, 42, {}, { providers: 'x' }, { providers: [null, { id: '', windows: [] }, { id: 'p', windows: [null, { id: 'w', usedPct: 'x' }, { id: 'w', usedPct: -1 }, { id: 'w', usedPct: Infinity }] }] }]) {
    assert.doesNotThrow(() => h.observe(bad, T0));
    assert.equal(h.observe(bad, T0), false);
  }
  assert.doesNotThrow(() => h.observe(payload(10), Number.NaN));
});

test('attach clones payload, attaches matching samples, omits stale resets, never mutates input', () => {
  const h = createLimitHistory({ maxSamples: 10, minGapMs: 5 * MIN });
  const reset = T0 + 3_600_000;
  const p = payload(10, reset);
  const out = h.attach(p);
  assert.notEqual(out, p, 'attach returns a shallow clone');
  assert.equal(out.providers[0].windows[0].samples, undefined, 'nothing stored yet: no samples attached');
  h.observe(payload(10, reset), T0);
  h.observe(payload(40, reset), T0 + 10 * MIN);
  const input = payload(50, reset);
  input.providers[0].windows.push({ id: 'seven_day', label: '7d', usedPct: 1, resetsAt: reset });
  const attached = h.attach(input);
  assert.notEqual(attached, input);
  assert.notEqual(attached.providers, input.providers);
  assert.notEqual(attached.providers[0], input.providers[0]);
  assert.notEqual(attached.providers[0].windows[0], input.providers[0].windows[0]);
  assert.deepEqual(attached.providers[0].windows[0].samples, [[T0, 10], [T0 + 10 * MIN, 40]]);
  assert.equal(attached.providers[0].windows[1].samples, undefined, 'unseen window gets no samples');
  assert.equal(input.providers[0].windows[0].samples, undefined, 'input not mutated');
  assert.equal(attached.providers[0].plan, 'pro', 'other fields preserved');
  // mutating returned samples does not leak into store
  attached.providers[0].windows[0].samples.push([T0 + 99, 1]);
  assert.equal(h.exportState().keys['claude|five_hour'].s.length, 2);
  // differing resetsAt: stale samples not attached
  const stale = h.attach(payload(5, reset + 60_000));
  assert.equal(stale.providers[0].windows[0].samples, undefined);
  // invalid payload returned as-is
  assert.equal(h.attach(null), null);
  assert.equal(h.attach({ providers: 'x' }).providers, 'x');
});

test('exportState/loadState round-trip, sanitises hostile state, caps keys at 64', () => {
  const h = createLimitHistory({ maxSamples: 4, minGapMs: 0 });
  h.observe(payload(10), T0);
  h.observe(payload(20), T0 + MIN);
  const exported = h.exportState();
  const fresh = JSON.parse(JSON.stringify(exported));
  const b = createLimitHistory({ maxSamples: 4, minGapMs: 0, state: fresh });
  assert.deepEqual(b.exportState(), exported);
  assert.equal(b.observe(payload(30), T0 + 2 * MIN), true, 'loaded window continues accumulating');
  assert.equal(b.exportState().keys['claude|five_hour'].s.length, 3);
  // hostile state ignored safely
  const bad = createLimitHistory({ maxSamples: 2, state: { v: 1, keys: { 'a|b': { p: 3, w: 'x', r: 'nope', s: [['x', 1], [1, -1], [100, 5], [200, 6], [300, 7]] }, '': { s: [[1, 1]] }, 'c|d': { s: [] } } } });
  const st = bad.exportState();
  assert.deepEqual(Object.keys(st.keys), ['a|b']);
  assert.deepEqual(st.keys['a|b'], { p: null, w: 'x', r: null, s: [[200, 6], [300, 7]] });
  assert.doesNotThrow(() => createLimitHistory({ state: null }));
  assert.equal(createLimitHistory({ state: 'garbage' }).exportState(), null);
  // key cap 64
  const many = createLimitHistory({ minGapMs: 0 });
  for (let n = 0; n < 70; n++) {
    many.observe({ providers: [{ id: `p${n}`, label: 'P', windows: [{ id: 'w', label: 'W', usedPct: n, resetsAt: T0 + 1000 }] }] }, T0 + n * MIN);
  }
  const keys = Object.keys(many.exportState().keys);
  assert.equal(keys.length, 64);
  assert.ok(keys.includes('p69|w'), 'most recently observed keys kept');
  assert.ok(!keys.includes('p0|w'), 'least recently observed evicted');
  assert.ok(keys.includes('p6|w'), 'last 64 keys kept');
  assert.equal(createLimitHistory().exportState(), null, 'empty state is null');
});
