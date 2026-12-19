// Pure tests for the session comparison model: display strings only, tolerant of missing fields.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareModel } from '../web/lib/compare.js';

const NOW = 1_800_000_000_000;
const rowMap = (m) => Object.fromEntries(m.rows.map((r) => [r.label, r]));

test('compare: null when either session is missing', () => {
  assert.equal(compareModel(null, {}, NOW), null);
  assert.equal(compareModel({}, null, NOW), null);
  assert.equal(compareModel(undefined, undefined, NOW), null);
});

test('compare: covers the core rows with display strings', () => {
  const a = {
    id: 'a', status: 'finished', startedAt: NOW - 200_000, lastActivityAt: NOW - 110_000,
    harness: 'claude', model: 'claude-sonnet-4-5-20250929', project: 'alpha',
    tokens: { in: 1000, out: 500, cacheRead: 2000, cacheWrite: 500 },
    cost: { basis: 'notional', apiEquivalentUsd: 1.25, partial: true },
    speed: { tps: 84.4, basis: 'measured' }, cache: { ratio: 0.625 },
    ctx: { tokens: 80_000, pct: 40, window: 200_000 }, children: ['c1', 'c2'],
  };
  const b = {
    id: 'b', status: 'running', startedAt: NOW - 60_000, harness: 'my-harness',
    model: '', project: '', tokens: null, cost: { basis: 'unpriced' }, children: null,
  };
  const m = compareModel(a, b, NOW);
  assert.ok(m && Array.isArray(m.rows));
  const rows = rowMap(m);
  assert.equal(rows.Harness.a, 'Claude Code');
  assert.equal(rows.Harness.b, 'my-harness');
  assert.equal(rows.Model.a, 'sonnet-4-5');
  assert.equal(rows.Model.b, '—');
  assert.equal(rows.Project.a, 'alpha');
  assert.equal(rows.Project.b, '—');
  assert.equal(rows.Status.a, 'finished');
  assert.equal(rows.Status.b, 'running');
  assert.equal(rows['Run time'].a, '1m 30s');
  assert.equal(rows['Run time'].b, '1m');
  assert.equal(rows['Tokens total'].a, '4k');
  assert.equal(rows['Tokens total'].b, '0');
  assert.equal(rows.Cost.a, '$1.25+');
  assert.equal(rows.Cost.b, 'unpriced');
  assert.equal(rows.Speed.a, '84.4 tok/s');
  assert.equal(rows.Speed.b, '—');
  assert.equal(rows.Cache.a, '63%');
  assert.equal(rows.Cache.b, '—');
  assert.equal(rows.Context.a, '40%');
  assert.equal(rows.Context.b, '—');
  assert.equal(rows.Subagents.a, '2');
  assert.equal(rows.Subagents.b, '0');
  for (const r of m.rows) {
    for (const v of [r.a, r.b]) {
      assert.equal(typeof v, 'string');
      assert.doesNotMatch(v, /NaN|undefined|null/);
    }
  }
});

test('compare: cost basis handling, context fallback, speed and duration edge cases', () => {
  const base = { id: 'x', status: 'running', startedAt: NOW };
  const billed = compareModel(
    { ...base, cost: { basis: 'billed', apiEquivalentUsd: 2 } },
    { ...base, cost: { basis: 'unknown-basis', apiEquivalentUsd: 2 } },
    NOW,
  );
  let rows = rowMap(billed);
  assert.equal(rows.Cost.a, '$2.00');
  assert.equal(rows.Cost.b, 'unpriced');

  const ctx = compareModel(
    { ...base, ctx: { tokens: 84_000 } },
    { ...base, ctx: {} },
    NOW,
  );
  rows = rowMap(ctx);
  assert.equal(rows.Context.a, '84k');
  assert.equal(rows.Context.b, '—');

  const edge = compareModel(
    { ...base, startedAt: null, speed: { tps: 0 }, cache: { ratio: NaN }, tokens: { in: 'bad', out: null } },
    { id: 'y', status: 'finished', cost: null, speed: null, cache: null, ctx: null, tokens: undefined },
    NOW,
  );
  rows = rowMap(edge);
  assert.equal(rows['Run time'].a, '—');
  assert.equal(rows['Run time'].b, '—');
  assert.equal(rows['Tokens total'].a, '0');
  assert.equal(rows['Tokens total'].b, '0');
  assert.equal(rows.Speed.a, '—');
  assert.equal(rows.Cost.b, 'unpriced');
  assert.equal(rows.Context.b, '—');
  assert.doesNotThrow(() => compareModel({}, {}, NOW));
});

test('compare: stuck and conflict badges appear only when present', () => {
  const a = {
    id: 'a', status: 'running', startedAt: NOW - 10_000, lastActivityAt: NOW,
    stuck: { reason: 'repeat', since: NOW - 60_000 },
    conflicts: [{ peer: 'b', path: 'proj/src/store.js', lastTs: NOW }],
  };
  const b = { id: 'b', status: 'finished', startedAt: NOW - 10_000, lastActivityAt: NOW };
  const m = compareModel(a, b, NOW);
  const rows = rowMap(m);
  assert.match(rows.Stuck.a, /stuck/i);
  assert.equal(rows.Stuck.b, '—');
  assert.match(rows.Conflicts.a, /Conflict.*store\.js/);
  assert.equal(rows.Conflicts.b, '—');
  const plain = rowMap(compareModel(b, b, NOW));
  assert.equal(plain.Stuck, undefined);
  assert.equal(plain.Conflicts, undefined);
});
