// Session archive: hashed ids, compact records, caps/pruning, sanitised export/load, never throws.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSessionArchive } from '../src/core/session-archive.js';

const NOW = Date.UTC(2026, 0, 20, 12, 0, 0);
const D = 86_400_000;
const HASH = /^[a-f0-9]{12}$/;

const rec = (id, startedAt, o = {}) => ({
  id, harness: 'claude', model: 'claude-sonnet', project: 'proj', startedAt,
  lastActivityAt: startedAt + 60_000, tokens: { input: 10, out: 5, cacheRead: 2, cacheWrite: 1 },
  apiEquivalentUsd: 0.25, billedUsd: 0, basis: 'notional', ...o,
});

test('upsert dedupes by hash, never stores the raw id, and list sorts newest first with copies', () => {
  const a = createSessionArchive({ now: () => NOW });
  assert.equal(a.upsert(rec('session-secret-1', NOW - 2 * D)), true);
  assert.equal(a.upsert(rec('session-secret-1', NOW - 2 * D, { tokens: 99 })), true, 'replace by dedupe key');
  assert.equal(a.upsert(rec('session-secret-2', NOW - D)), true);
  assert.equal(a.count(), 2);
  const rows = a.list({ days: 30, at: NOW });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].ts, NOW - D);
  assert.equal(rows[1].tokens, 99);
  assert.equal(rows[1].end, NOW - 2 * D + 60_000);
  assert.equal(rows[1].harness, 'claude');
  assert.equal(rows[1].basis, 'notional');
  assert.equal(rows[1].partial, false);
  for (const r of rows) assert.match(r.h, HASH);
  const raw = JSON.stringify(a.exportState());
  assert.ok(!raw.includes('session-secret'), 'raw session id is not persisted');
  // list returns copies: mutating one does not change the archive
  rows[0].tokens = -1;
  assert.equal(a.list({ days: 30, at: NOW })[0].tokens, 18);
  // limits and days window
  assert.equal(a.list({ days: 1, at: NOW, limit: 1 }).length, 1);
  assert.equal(a.list({ days: 1, at: NOW })[0].ts, NOW - D);
  assert.equal(a.list({ days: 0, at: NOW }).length, 1, 'days clamped to 1: cutoff boundary inclusive');
  assert.equal(a.list({ days: 400, at: NOW, limit: 500 }).length, 2);
});

test('upsert sanitises fields: token shapes, api null for unpriced/none, clipping, optional model/project', () => {
  const a = createSessionArchive({ now: () => NOW });
  a.upsert(rec('s1', NOW - 1000, { tokens: 42, apiEquivalentUsd: 9, basis: 'unpriced', model: '', project: '   ', harness: 'x'.repeat(100), billedUsd: -1 }));
  a.upsert(rec('s2', NOW - 2000, { tokens: { input: 1e9, out: 'bad', cacheRead: 3 }, apiEquivalentUsd: 1.5, basis: 'none', partial: true }));
  a.upsert(rec('s3', NOW - 3000, { apiEquivalentUsd: Number.NaN, basis: 'billed', billedUsd: 2.5 }));
  a.upsert(rec('s4', NOW - 4000, { basis: 'weird', apiEquivalentUsd: 1 }));
  const rows = a.list({ days: 400, at: NOW });
  assert.equal(rows.length, 4);
  const s1 = rows[0];
  assert.equal(s1.tokens, 42);
  assert.equal(s1.api, null);
  assert.equal(s1.billed, null);
  assert.equal(s1.model, null);
  assert.equal(s1.project, null);
  assert.equal(s1.harness.length, 40);
  const s2 = rows[1];
  assert.equal(s2.tokens, 1e9 + 3);
  assert.equal(s2.api, null, 'basis none -> null api');
  assert.equal(s2.partial, true);
  const s3 = rows[2];
  assert.equal(s3.api, null, 'non-finite api -> null');
  assert.equal(s3.billed, 2.5);
  const s4 = rows[3];
  assert.equal(s4.basis, null);
  assert.equal(s4.api, 1);
});

test('invalid upsert input is rejected without throwing', () => {
  const a = createSessionArchive({ now: () => NOW });
  for (const bad of [null, undefined, 42, 'x', {}, { id: '', startedAt: NOW }, { id: '   ', startedAt: NOW }, { id: 'ok' }, { id: 'ok', startedAt: Infinity }, { id: 'ok', startedAt: '2026-01-01' }]) {
    assert.doesNotThrow(() => a.upsert(bad));
    assert.equal(a.upsert(bad), false);
  }
  assert.equal(a.count(), 0);
});

test('pruning drops records older than keepDays, caps per local day and caps total sessions', () => {
  const a = createSessionArchive({ now: () => NOW, keepDays: 10, maxPerDay: 2, maxSessions: 3 });
  a.upsert(rec('old', NOW - 11 * D));
  assert.equal(a.count(), 0, 'older than keepDays pruned');
  // Three records on the same local day: the two newest survive.
  const base = new Date(NOW);
  const dayStart = new Date(base.getFullYear(), base.getMonth(), base.getDate(), 1, 0, 0).getTime();
  a.upsert(rec('d1', dayStart + 1000));
  a.upsert(rec('d2', dayStart + 2000));
  a.upsert(rec('d3', dayStart + 3000));
  assert.equal(a.count(), 2);
  const sameDay = a.list({ days: 400, at: NOW }).map((r) => r.ts).sort((x, y) => y - x);
  assert.deepEqual(sameDay, [dayStart + 3000, dayStart + 2000]);
  // maxSessions keeps the newest across days.
  const b = createSessionArchive({ now: () => NOW, keepDays: 400, maxPerDay: 80, maxSessions: 3 });
  for (let n = 0; n < 6; n++) b.upsert(rec(`s${n}`, NOW - (6 - n) * D));
  assert.equal(b.count(), 3);
  const kept = b.list({ days: 400, at: NOW }).map((r) => r.ts);
  assert.deepEqual(kept, [NOW - D, NOW - 2 * D, NOW - 3 * D]);
});

test('exportState/loadState round-trip and sanitise malformed state with caps', () => {
  const a = createSessionArchive({ now: () => NOW, maxSessions: 5, maxPerDay: 3, keepDays: 400 });
  for (let n = 0; n < 4; n++) a.upsert(rec(`id-${n}`, NOW - n * D, { model: `m${n}` }));
  const state = JSON.parse(JSON.stringify(a.exportState()));
  assert.equal(state.length, 4);
  const b = createSessionArchive({ now: () => NOW, maxSessions: 5, maxPerDay: 3, keepDays: 400 });
  b.loadState(state);
  assert.equal(b.count(), 4);
  assert.deepEqual(b.list({ days: 400, at: NOW }), a.list({ days: 400, at: NOW }));

  const hostile = createSessionArchive({ now: () => NOW, maxSessions: 2, maxPerDay: 10 });
  assert.doesNotThrow(() => hostile.loadState(null));
  assert.equal(hostile.count(), 0);
  assert.doesNotThrow(() => hostile.loadState([null, 5, 'x', { h: 'ZZZZZZZZZZZZ', ts: NOW }, { h: 'abcdef012345', ts: NaN }]));
  assert.equal(hostile.count(), 0, 'malformed entries ignored');
  hostile.loadState([
    { h: 'abcdef012345', ts: NOW, end: 'bad', harness: 7, model: 'm'.repeat(300), project: 3, tokens: -1, api: -2, billed: 'x', basis: 'billed', partial: 'yes' },
    { h: 'abcdef012346', ts: NOW - 10, end: NOW - 5, harness: 'omp', model: 'm', project: 'p', tokens: 5, api: 1, billed: 0, basis: 'billed', partial: true },
    { h: 'abcdef012347', ts: NOW - 20, harness: 'omp', model: 'm', project: 'p', tokens: 5, api: 1, billed: 0, basis: 'billed', partial: false },
    { h: 'abcdef012345', ts: NOW - 30, harness: 'x', model: 'm', project: 'p', tokens: 5, api: 1, billed: 0, basis: 'billed', partial: false },
  ]);
  assert.equal(hostile.count(), 2, 'maxSessions cap applied');
  const rows = hostile.list({ days: 400, at: NOW });
  assert.equal(rows[0].h, 'abcdef012345');
  assert.equal(rows[0].end, NOW, 'invalid end falls back to ts');
  assert.equal(rows[0].model.length, 120);
  assert.equal(rows[0].harness, null);
  assert.equal(rows[0].project, null);
  assert.equal(rows[0].tokens, 0);
  assert.equal(rows[0].api, null);
  assert.equal(rows[0].billed, null);
  assert.equal(rows[0].partial, false);
  assert.equal(rows[0].basis, 'billed');
  // per-day cap on load
  const day = createSessionArchive({ now: () => NOW, maxSessions: 10, maxPerDay: 1 });
  day.loadState([
    { h: '111111111111', ts: NOW - 1000, tokens: 1 },
    { h: '222222222222', ts: NOW - 500, tokens: 1 },
  ]);
  assert.equal(day.count(), 1);
  assert.equal(day.list({ days: 400, at: NOW })[0].h, '222222222222');
});
