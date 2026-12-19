// waste tracker: failures/categories, retries, stuck sessions, unpriced partial sums, local-day windows, caps, dedupe.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWasteTracker } from '../src/core/waste.js';

// Local-time helper so day windows are timezone independent.
const dayAt = (dayOffset, hour = 12) => new Date(2025, 5, 15 + dayOffset, hour, 0, 0, 0).getTime();
const NOW = dayAt(0, 18);
let seq = 0;
const obs = (over = {}) => ({
  key: `w${seq++}`,
  sid: 's1',
  ts: NOW - 60_000,
  harness: 'claude',
  model: 'sonnet',
  provider: 'anthropic',
  project: 'proj',
  tokens: { in: 100, out: 20, cacheRead: 5, cacheWrite: 1 },
  apiEquivalentUsd: 1,
  billedUsd: null,
  basis: 'notional',
  ...over,
});

test('waste: empty and malformed input produce a safe all-zero/unknown snapshot', () => {
  const w = createWasteTracker({ now: () => NOW });
  for (const bad of [null, undefined, 5, 'x', {}, { ts: 'x' }, { ts: NaN }]) {
    assert.doesNotThrow(() => w.observe(bad));
  }
  const s = w.snapshot();
  assert.equal(s.generatedAt, NOW);
  const emptyWin = {
    failedCalls: 0,
    failedTokens: 0,
    failedApiUsd: null,
    failedBilledUsd: null,
    failedPartial: false,
    retryCalls: 0,
    retryTokens: 0,
    retryApiUsd: null,
    stuckCalls: 0,
    stuckTokens: 0,
    stuckApiUsd: null,
    categories: [],
  };
  for (const k of ['today', 'd7', 'd30']) assert.deepEqual(s.windows[k], emptyWin);
  assert.deepEqual(s.rows, { byHarness: [], byModel: [], byProject: [] });
  assert.deepEqual(s.stuck, { active: 0, reasons: { repeat: 0, error: 0, burn: 0 }, sessions: [] });

  // Malformed fields on a valid timestamp are tolerated: tokens become 0, nothing throws.
  assert.doesNotThrow(() => w.observe({ ts: NOW, tokens: 'bad', errorStatus: 'yes' }));
  const after = w.snapshot(NOW);
  assert.equal(after.windows.today.failedCalls, 1);
  assert.equal(after.windows.today.failedTokens, 0);
  assert.equal(after.windows.today.failedPartial, true);
});

test('waste: failures classify into categories, bills sum known values, unpriced partials flag', () => {
  const w = createWasteTracker({ now: () => NOW });
  w.observe(obs({ ts: NOW - 6000, errorStatus: 429, errorText: 'too many requests', tokens: { in: 100 }, apiEquivalentUsd: 1, billedUsd: 0.4 }));
  w.observe(obs({ ts: NOW - 5000, errorStatus: 503, errorText: '<html>down</html>', tokens: { in: 50 }, apiEquivalentUsd: null, billedUsd: null }));
  w.observe(obs({ ts: NOW - 4000, stopReason: 'error', errorStatus: 401, tokens: { in: 10 }, apiEquivalentUsd: 0, billedUsd: 0 }));
  w.observe(obs({ ts: NOW - 3000, stopReason: 'error', errorText: 'request timed out', tokens: { in: 20 }, apiEquivalentUsd: 2 }));
  w.observe(obs({ ts: NOW - 2000, stopReason: 'error', errorText: 'read ECONNRESET', tokens: { in: 30 }, apiEquivalentUsd: 3 }));
  w.observe(obs({ ts: NOW - 1000, stopReason: 'error', errorText: 'something odd', tokens: { in: 40 }, apiEquivalentUsd: 4 }));
  // non-error call with errorStatus 0 / normal stop does not count
  w.observe(obs({ ts: NOW - 900, errorStatus: 0, stopReason: 'stop', tokens: { in: 1000 }, apiEquivalentUsd: 10 }));
  const win = w.snapshot(NOW).windows.today;
  assert.equal(win.failedCalls, 6);
  assert.equal(win.failedTokens, 250);
  // priced: 1 + 0 + 2 + 3 + 4 = 10; 503 call unpriced -> partial
  assert.equal(win.failedApiUsd, 10);
  assert.equal(win.failedBilledUsd, 0.4);
  assert.equal(win.failedPartial, true);
  const cats = Object.fromEntries(win.categories.map((c) => [c.kind, c]));
  assert.deepEqual(cats.rate_limit, { kind: 'rate_limit', calls: 1, tokens: 100, apiUsd: 1 });
  assert.deepEqual(cats.server, { kind: 'server', calls: 1, tokens: 50, apiUsd: null });
  assert.deepEqual(cats.auth, { kind: 'auth', calls: 1, tokens: 10, apiUsd: 0 });
  assert.deepEqual(cats.timeout, { kind: 'timeout', calls: 1, tokens: 20, apiUsd: 2 });
  assert.deepEqual(cats.network, { kind: 'network', calls: 1, tokens: 30, apiUsd: 3 });
  assert.deepEqual(cats.other, { kind: 'other', calls: 1, tokens: 40, apiUsd: 4 });
  assert.deepEqual(
    win.categories.map((c) => c.kind),
    ['rate_limit', 'server', 'other', 'network', 'timeout', 'auth'],
    'sorted by calls desc, then tokens desc, then kind',
  );
});

test('waste: all-unpriced failed calls stay null with failedPartial true; all-priced is false; basis unpriced forces unknown', () => {
  const u = createWasteTracker({ now: () => NOW });
  u.observe(obs({ ts: NOW - 1000, errorStatus: 500, apiEquivalentUsd: null, billedUsd: null }));
  const w1 = u.snapshot(NOW).windows.today;
  assert.equal(w1.failedCalls, 1);
  assert.equal(w1.failedTokens, 126);
  assert.equal(w1.failedApiUsd, null);
  assert.equal(w1.failedBilledUsd, null);
  assert.equal(w1.failedPartial, true);
  assert.equal(w1.categories[0].apiUsd, null);

  const p = createWasteTracker({ now: () => NOW });
  p.observe(obs({ ts: NOW - 1000, errorStatus: 500, apiEquivalentUsd: 0, billedUsd: 0 }));
  const w2 = p.snapshot(NOW).windows.today;
  assert.equal(w2.failedApiUsd, 0);
  assert.equal(w2.failedBilledUsd, 0);
  assert.equal(w2.failedPartial, false);
  assert.equal(w2.categories[0].apiUsd, 0);

  const b = createWasteTracker({ now: () => NOW });
  b.observe(obs({ ts: NOW - 1000, errorStatus: 500, basis: 'unpriced', apiEquivalentUsd: 5 }));
  assert.equal(b.snapshot(NOW).windows.today.failedApiUsd, null);
});

test('waste: retry window is per session, inclusive, and only after a failed previous usage', () => {
  const w = createWasteTracker({ now: () => NOW, retryWindowMs: 60_000 });
  const t0 = NOW - 600_000;
  // s1: r1 failed -> r2 at +60s is a retry (inclusive), then success state resets retry tracking.
  w.observe(obs({ key: 'r1', sid: 's1', ts: t0, errorStatus: 500, tokens: { in: 10 }, apiEquivalentUsd: 1 }));
  w.observe(obs({ key: 'r2', sid: 's1', ts: t0 + 60_000, tokens: { in: 20 }, apiEquivalentUsd: null }));
  // r3 is 10s after success r2: previous not failed -> not a retry.
  w.observe(obs({ key: 'r3', sid: 's1', ts: t0 + 70_000, errorStatus: 500, tokens: { in: 30 }, apiEquivalentUsd: 2 }));
  // r4 is 60s+1ms after failed r3: outside window -> not a retry.
  w.observe(obs({ key: 'r4', sid: 's1', ts: t0 + 130_001, tokens: { in: 40 }, apiEquivalentUsd: 3 }));
  // r5 failed 50s later; previous (r4) not failed -> not a retry.
  w.observe(obs({ key: 'r5', sid: 's1', ts: t0 + 180_001, errorStatus: 500, tokens: { in: 50 }, apiEquivalentUsd: 2 }));
  // r6 is 30s after failed r5 -> retry.
  w.observe(obs({ key: 'r6', sid: 's1', ts: t0 + 210_001, tokens: { in: 6 }, apiEquivalentUsd: 0.5 }));

  // s2 separate session: failed then retry 1s later.
  w.observe(obs({ key: 'r7', sid: 's2', ts: t0, errorStatus: 500, tokens: { in: 5 }, apiEquivalentUsd: 1 }));
  w.observe(obs({ key: 'r8', sid: 's2', ts: t0 + 1000, tokens: { in: 7 }, apiEquivalentUsd: 1 }));
  // s3 single success -> never a retry.
  w.observe(obs({ key: 'r9', sid: 's3', ts: t0, tokens: { in: 9 }, apiEquivalentUsd: 1 }));

  const win = w.snapshot(NOW).windows.d7;
  assert.equal(win.retryCalls, 3, 'r2, r6, r8');
  assert.equal(win.retryTokens, 20 + 6 + 7);
  assert.equal(win.retryApiUsd, 1.5, 'r2 unpriced; r6 0.5 + r8 1');
  assert.equal(win.failedCalls, 4, 'r1, r3, r5, r7');
});

test('waste: stuck flags track active sessions, reasons, since, clear, and explicit cost', () => {
  const w = createWasteTracker({ now: () => NOW });
  const a = NOW - 5000;
  const b = NOW - 4000;
  const c = NOW - 3000;
  const d = NOW - 2000;
  const e = NOW - 1000;
  w.observe(obs({ key: 'k1', sid: 's1', ts: a, stuck: 'repeat', tokens: { in: 10 }, apiEquivalentUsd: 1 }));
  let s = w.snapshot(NOW);
  assert.equal(s.stuck.active, 1);
  assert.deepEqual(s.stuck.reasons, { repeat: 1, error: 0, burn: 0 });
  assert.deepEqual(s.stuck.sessions, [{ id: 's1', reason: 'repeat', since: a, cost: null }]);
  assert.equal(s.windows.today.stuckCalls, 1);

  // same session/reason keeps the original since
  w.observe(obs({ key: 'k2', sid: 's1', ts: b, stuck: 'repeat', tokens: { in: 20 }, apiEquivalentUsd: null }));
  s = w.snapshot(NOW);
  assert.equal(s.stuck.active, 1);
  assert.equal(s.stuck.sessions[0].since, a);
  assert.equal(s.windows.today.stuckCalls, 2);
  assert.equal(s.windows.today.stuckTokens, 30);
  assert.equal(s.windows.today.stuckApiUsd, 1);

  // second session burn; active list newest since first
  w.observe(obs({ key: 'k3', sid: 's2', ts: c, stuck: 'burn', tokens: { in: 5 }, apiEquivalentUsd: 2 }));
  s = w.snapshot(NOW);
  assert.equal(s.stuck.active, 2);
  assert.deepEqual(s.stuck.reasons, { repeat: 1, error: 0, burn: 1 });
  assert.deepEqual(s.stuck.sessions.map((x) => x.id), ['s2', 's1']);

  // reason change resets since
  w.observe(obs({ key: 'k4', sid: 's1', ts: d, stuck: 'error', tokens: { in: 1 }, apiEquivalentUsd: 3 }));
  s = w.snapshot(NOW);
  assert.deepEqual(s.stuck.reasons, { repeat: 0, error: 1, burn: 1 });
  const s1 = s.stuck.sessions.find((x) => x.id === 's1');
  assert.equal(s1.reason, 'error');
  assert.equal(s1.since, d);

  // explicit cost is kept for active stuck sessions
  w.observe(obs({ key: 'k5', sid: 's2', ts: e, stuck: 'burn', cost: 7.5, tokens: { in: 0 }, apiEquivalentUsd: null }));
  s = w.snapshot(NOW);
  assert.equal(s.stuck.sessions.find((x) => x.id === 's2').cost, 7.5);
  assert.equal(s.windows.today.stuckCalls, 5);
  assert.equal(s.windows.today.stuckApiUsd, 6);

  // a later observation without stuck clears the session; the cleared call itself is not stuck
  w.observe(obs({ key: 'k6', sid: 's1', ts: e + 100, stuck: null, tokens: { in: 1 }, apiEquivalentUsd: 1 }));
  s = w.snapshot(NOW);
  assert.equal(s.stuck.active, 1);
  assert.deepEqual(s.stuck.reasons, { repeat: 0, error: 0, burn: 1 });
  assert.deepEqual(s.stuck.sessions.map((x) => x.id), ['s2']);
  assert.equal(s.windows.today.stuckCalls, 5);

  // invalid stuck reason is ignored, never active and not counted
  w.observe(obs({ key: 'k7', sid: 's9', ts: e + 200, stuck: 'weird', tokens: { in: 100 }, apiEquivalentUsd: 1 }));
  s = w.snapshot(NOW);
  assert.equal(s.stuck.active, 1);
  assert.equal(s.windows.today.stuckCalls, 5);
  assert.equal(s.windows.today.stuckTokens, 36);

  // all-unpriced stuck usage keeps stuckApiUsd null
  const u = createWasteTracker({ now: () => NOW });
  u.observe(obs({ ts: NOW - 1000, stuck: 'repeat', apiEquivalentUsd: null, billedUsd: null }));
  const us = u.snapshot(NOW);
  assert.equal(us.windows.today.stuckCalls, 1);
  assert.equal(us.windows.today.stuckApiUsd, null);
  assert.equal(us.stuck.active, 1);
});

test('waste: windows are local-day based (today, 7d, 30d), future excluded; rows cover 30d', () => {
  const w = createWasteTracker({ now: () => NOW });
  const offsets = [0, -1, -6, -7, -29, -30, 1];
  for (const off of offsets) {
    w.observe(obs({ ts: dayAt(off), errorStatus: 500, tokens: { in: 10 }, harness: 'omp', model: 'm', project: 'p' }));
  }
  const s = w.snapshot(NOW);
  assert.equal(s.windows.today.failedCalls, 1);
  assert.equal(s.windows.d7.failedCalls, 3, '0, -1, -6');
  assert.equal(s.windows.d30.failedCalls, 5, '0, -1, -6, -7, -29');
  assert.equal(s.windows.d30.failedTokens, 50);
  assert.equal(s.rows.byHarness.length, 1);
  assert.equal(s.rows.byHarness[0].name, 'omp');
  assert.equal(s.rows.byHarness[0].totalCalls, 5);

  // snapshot at a much later day drops observations older than the 30d window (the +1 future record is then old)
  const later = dayAt(31);
  const s2 = w.snapshot(later);
  assert.equal(s2.windows.today.failedCalls, 0);
  assert.equal(s2.windows.d7.failedCalls, 0);
  assert.equal(s2.windows.d30.failedCalls, 0);
  assert.deepEqual(s2.rows, { byHarness: [], byModel: [], byProject: [] });
});

test('waste: caps rows, sessions and entity tables; labels are clipped', () => {
  const w = createWasteTracker({ now: () => NOW, maxRows: 3 });
  for (let i = 0; i < 5; i++) w.observe(obs({ key: `cap${i}`, ts: NOW - 5000 + i, errorStatus: 500, tokens: { in: 10 } }));
  const s = w.snapshot(NOW);
  assert.equal(s.windows.today.failedCalls, 3, 'only the newest maxRows observations are kept');
  assert.equal(s.windows.today.failedTokens, 30);

  const ss = createWasteTracker({ now: () => NOW, maxSessions: 2 });
  for (const sid of ['s1', 's2', 's3']) ss.observe(obs({ key: `sess-${sid}`, sid, ts: NOW - 1000, stuck: 'repeat' }));
  const snap = ss.snapshot(NOW);
  assert.equal(snap.stuck.active, 2);
  assert.deepEqual(snap.stuck.sessions.map((x) => x.id).sort(), ['s2', 's3']);

  const many = createWasteTracker({ now: () => NOW });
  for (let i = 0; i < 60; i++) {
    many.observe(obs({ key: `m${i}`, ts: NOW - 1000, model: `model-${i}`, errorStatus: 500, tokens: { in: i + 1 } }));
  }
  const ms = many.snapshot(NOW);
  assert.equal(ms.rows.byModel.length, 50);
  assert.equal(ms.rows.byModel[0].name, 'model-59');
  assert.equal(ms.rows.byModel[0].failedCalls, 1);

  const clipped = createWasteTracker({ now: () => NOW });
  clipped.observe(obs({ key: 'clip', ts: NOW - 1000, harness: 'h'.repeat(200), model: 'm'.repeat(200), project: 'p'.repeat(200), errorStatus: 500 }));
  const cs = clipped.snapshot(NOW);
  assert.equal(cs.rows.byHarness[0].name.length, 120);
  assert.equal(cs.rows.byModel[0].name.length, 120);
  assert.equal(cs.rows.byProject[0].name.length, 120);
});

test('waste: key dedupe ignores repeats; observations without keys count; entity rows aggregate totals', () => {
  const w = createWasteTracker({ now: () => NOW });
  w.observe(obs({ key: 'dup', sid: 's-dup', ts: NOW - 3000, errorStatus: 500, model: 'a', tokens: { in: 10 }, apiEquivalentUsd: 2 }));
  w.observe(obs({ key: 'dup', sid: 's-dup', ts: NOW - 2000, errorStatus: 429, model: 'a', tokens: { in: 999 }, apiEquivalentUsd: 100 }));
  w.observe(obs({ key: undefined, sid: 's-u1', ts: NOW - 1000, errorStatus: 500, model: 'a', tokens: { in: 5 }, apiEquivalentUsd: null }));
  w.observe(obs({ key: undefined, sid: 's-u2', ts: NOW - 900, model: 'a', tokens: { in: 7 }, apiEquivalentUsd: 1 }));
  w.observe(obs({ key: 'b', sid: 's-b', ts: NOW - 800, errorStatus: 500, model: 'b', tokens: { in: 20 }, apiEquivalentUsd: null }));
  const s = w.snapshot(NOW);
  assert.equal(s.windows.today.failedCalls, 3, 'dup once, unkeyed failed, model b failed; success not');
  assert.equal(s.windows.today.failedTokens, 35);
  assert.equal(s.windows.today.failedApiUsd, 2);
  assert.equal(s.windows.today.failedPartial, true);
  assert.equal(s.rows.byModel.length, 2);
  const a = s.rows.byModel.find((m) => m.name === 'a');
  const b = s.rows.byModel.find((m) => m.name === 'b');
  assert.deepEqual(a, {
    name: 'a',
    failedCalls: 2,
    failedTokens: 15,
    failedApiUsd: 2,
    failedPartial: true,
    retryCalls: 0,
    retryApiUsd: null,
    stuckCalls: 0,
    stuckApiUsd: null,
    totalCalls: 3,
  });
  assert.deepEqual(b, {
    name: 'b',
    failedCalls: 1,
    failedTokens: 20,
    failedApiUsd: null,
    failedPartial: true,
    retryCalls: 0,
    retryApiUsd: null,
    stuckCalls: 0,
    stuckApiUsd: null,
    totalCalls: 1,
  });
  assert.deepEqual(s.rows.byModel.map((m) => m.name), ['a', 'b']);
});
