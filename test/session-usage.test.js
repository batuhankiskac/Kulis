/** session-usage: record normalization, replacement, ordering, cap and copy isolation. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSessionUsage } from '../src/core/session-usage.js';

const T0 = Date.parse('2026-03-01T10:00:00Z');

test('record normalizes tokens and optional fields', () => {
  const usage = createSessionUsage();
  usage.record({
    key: 'k1',
    sid: 's1',
    ts: T0,
    model: '  m1  ',
    provider: 'p1',
    tokens: { in: 10, out: 20, cacheRead: 3, cacheWrite: 4 },
    apiEquivalentUsd: 0.5,
    billedUsd: 0,
    basis: 'api',
    durationMs: 1000,
    ttftMs: 0,
  });
  usage.record({
    key: 'k2',
    sid: 's1',
    ts: T0 + 1,
    tokens: { in: -1, out: Infinity, cacheRead: NaN, cacheWrite: '5' },
    apiEquivalentUsd: NaN,
    billedUsd: Infinity,
    model: 42,
    provider: '',
    basis: {},
    durationMs: 'fast',
    ttftMs: -Infinity,
  });
  usage.record({ key: 'k3', sid: 's1', ts: T0 + 2 });
  const rows = usage.list('s1');
  assert.deepEqual(rows[0], {
    key: 'k1',
    sid: 's1',
    ts: T0,
    model: 'm1',
    provider: 'p1',
    tokens: { in: 10, out: 20, cacheRead: 3, cacheWrite: 4 },
    apiEquivalentUsd: 0.5,
    billedUsd: 0,
    basis: 'api',
    durationMs: 1000,
    ttftMs: 0,
  });
  // Unknown prices stay null, never 0.
  assert.deepEqual(rows[1], {
    key: 'k2',
    sid: 's1',
    ts: T0 + 1,
    model: null,
    provider: null,
    tokens: { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 },
    apiEquivalentUsd: null,
    billedUsd: null,
    basis: null,
    durationMs: null,
    ttftMs: null,
  });
  assert.deepEqual(rows[2].tokens, { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(rows[2].apiEquivalentUsd, null);
});

test('invalid records are ignored without throwing', () => {
  const usage = createSessionUsage();
  assert.doesNotThrow(() => {
    usage.record(null);
    usage.record(undefined);
    usage.record([]);
    usage.record({ sid: 's1', ts: T0 });
    usage.record({ key: '', sid: 's1', ts: T0 });
    usage.record({ key: 'k', sid: '', ts: T0 });
    usage.record({ key: 'k', sid: 's1', ts: 'now' });
    usage.record({ key: 'k', sid: 's1', ts: NaN });
    usage.record({ key: 'k', sid: 's1', ts: Infinity });
  });
  assert.deepEqual(usage.list('s1'), []);
  assert.deepEqual(usage.list(''), []);
  assert.deepEqual(usage.list(null), []);
  assert.deepEqual(usage.list('unknown'), []);
});

test('list sorts by ts ascending with insertion order breaking ties', () => {
  const usage = createSessionUsage();
  usage.record({ key: 'c', sid: 's1', ts: T0 + 20 });
  usage.record({ key: 'a1', sid: 's1', ts: T0 + 10 });
  usage.record({ key: 'a2', sid: 's1', ts: T0 + 10 });
  usage.record({ key: 'b', sid: 's1', ts: T0 + 15 });
  usage.record({ key: 'other', sid: 's2', ts: T0 });
  assert.deepEqual(usage.list('s1').map((r) => r.key), ['a1', 'a2', 'b', 'c']);
  assert.deepEqual(usage.list('s2').map((r) => r.key), ['other']);
});

test('replacing a key updates it and refreshes insertion order', () => {
  const usage = createSessionUsage({ maxPerSession: 3 });
  usage.record({ key: 'k1', sid: 's1', ts: T0 + 1, model: 'old' });
  usage.record({ key: 'k2', sid: 's1', ts: T0 + 2 });
  usage.record({ key: 'k3', sid: 's1', ts: T0 + 3 });
  usage.record({ key: 'k1', sid: 's1', ts: T0 + 4, model: 'new' });
  const rows = usage.list('s1');
  assert.equal(rows.length, 3);
  assert.equal(rows.find((r) => r.key === 'k1').model, 'new');
  assert.deepEqual(rows.map((r) => r.key), ['k2', 'k3', 'k1']);
  // k2 is now the oldest inserted, so adding a fourth key drops k2.
  usage.record({ key: 'k4', sid: 's1', ts: T0 + 5 });
  assert.deepEqual(usage.list('s1').map((r) => r.key), ['k3', 'k1', 'k4']);
});

test('cap drops oldest inserted records per session only', () => {
  const usage = createSessionUsage({ maxPerSession: 2 });
  usage.record({ key: 'a', sid: 's1', ts: T0 });
  usage.record({ key: 'b', sid: 's1', ts: T0 + 1 });
  usage.record({ key: 'c', sid: 's1', ts: T0 + 2 });
  usage.record({ key: 'x', sid: 's2', ts: T0 });
  usage.record({ key: 'y', sid: 's2', ts: T0 + 1 });
  assert.deepEqual(usage.list('s1').map((r) => r.key), ['b', 'c']);
  assert.deepEqual(usage.list('s2').map((r) => r.key), ['x', 'y']);
});

test('list returns copies and does not expose internal refs', () => {
  const usage = createSessionUsage();
  usage.record({ key: 'k1', sid: 's1', ts: T0, tokens: { in: 5 }, apiEquivalentUsd: 1 });
  const rows = usage.list('s1');
  rows[0].tokens.in = 999;
  rows[0].ts = 0;
  rows.push({ key: 'fake' });
  const again = usage.list('s1');
  assert.equal(again.length, 1);
  assert.equal(again[0].tokens.in, 5);
  assert.equal(again[0].ts, T0);
  assert.equal(again[0].apiEquivalentUsd, 1);
});
