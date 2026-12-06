// Lane L2 acceptance tests (A8): planning.planWindow and planning.medianSessionUsd. Pure functions, spec only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planWindow, medianSessionUsd } from '../src/core/planning.js';

const MIN = 60_000;
const H = 3_600_000;
const NOW = Date.UTC(2026, 0, 20, 12, 0, 0);
const KEYS = ['exhaustsBeforeReset', 'projectedFullAt', 'remainingPct', 'remainingUsd', 'resetsAt', 'typicalSessions'];

/** A window as limits.compute() emits it. */
const W = (usedPct, resetsAt = NOW + 2 * H, extra = {}) => ({ id: 'five_hour', usedPct, resetsAt, windowMs: 5 * H, estimated: false, ...extra });
/** A sample carrying every plausible field name, so the shape of the engine's own sample record is not assumed. */
const S = (t, pct, resetsAt = NOW + 2 * H) => ({ at: t, ts: t, t, usedPct: pct, pct, resetsAt });

test('A8 planWindow returns exactly the documented keys', () => {
  const r = planWindow(W(30), { samples: [], usdPerPct: null, medianSessionUsd: null, now: NOW });
  assert.deepEqual(Object.keys(r).sort(), KEYS);
  assert.equal(r.remainingPct, 70);
  assert.equal(r.resetsAt, NOW + 2 * H);
  assert.equal(r.projectedFullAt, null);
  assert.equal(r.remainingUsd, null);
  assert.equal(r.typicalSessions, null);
});

test('A8 projectedFullAt needs two samples in the current window instance and a positive pace', () => {
  const t0 = NOW - H;
  // 10%/h from 20% -> 30%, 70% left -> 7 h
  const ok = planWindow(W(30), { samples: [S(t0, 20), S(NOW, 30)], now: NOW });
  assert.ok(Number.isFinite(ok.projectedFullAt));
  assert.ok(Math.abs(ok.projectedFullAt - (NOW + 7 * H)) <= 2 * MIN, `projectedFullAt=${ok.projectedFullAt - NOW}`);
  assert.equal(ok.exhaustsBeforeReset, false, 'full in 7h, resets in 2h');
  // 30%/h from 20% -> 50%, 50% left -> ~1.67 h, before the 2 h reset
  const hot = planWindow(W(50), { samples: [S(t0, 20), S(NOW, 50)], now: NOW });
  assert.ok(hot.projectedFullAt < NOW + 2 * H);
  assert.equal(hot.exhaustsBeforeReset, true);
  // fewer than 2 samples
  assert.equal(planWindow(W(30), { samples: [S(NOW, 30)], now: NOW }).projectedFullAt, null);
  assert.equal(planWindow(W(30), { samples: [], now: NOW }).projectedFullAt, null);
  assert.equal(planWindow(W(30), { now: NOW }).projectedFullAt, null);
  // samples of an earlier window instance (different resetsAt) do not count
  const old = S(t0, 20, NOW - 3 * H);
  assert.equal(planWindow(W(30), { samples: [old, S(NOW, 30)], now: NOW }).projectedFullAt, null);
  assert.ok(Number.isFinite(planWindow(W(30), { samples: [old, S(t0, 20), S(NOW, 30)], now: NOW }).projectedFullAt));
  // flat or falling pace
  assert.equal(planWindow(W(30), { samples: [S(t0, 30), S(NOW, 30)], now: NOW }).projectedFullAt, null);
  assert.equal(planWindow(W(30), { samples: [S(t0, 40), S(NOW, 30)], now: NOW }).projectedFullAt, null);
});

test('A8 exhaustsBeforeReset is null when it cannot be known', () => {
  const noPace = planWindow(W(30), { samples: [], now: NOW });
  assert.equal(noPace.exhaustsBeforeReset === null || noPace.exhaustsBeforeReset === false, true);
  const noReset = planWindow(W(30, null), { samples: [S(NOW - H, 20, null), S(NOW, 30, null)], now: NOW });
  assert.equal(noReset.resetsAt, null);
  assert.equal(noReset.exhaustsBeforeReset, null);
});

test('A8 remainingUsd is null without usdPerPct; typicalSessions = floor(remainingUsd / median)', () => {
  const none = planWindow(W(40), { usdPerPct: null, medianSessionUsd: 5, now: NOW });
  assert.equal(none.remainingUsd, null);
  assert.equal(none.typicalSessions, null);
  const r = planWindow(W(40), { usdPerPct: 0.5, medianSessionUsd: 4, now: NOW });
  assert.equal(r.remainingPct, 60);
  assert.equal(r.remainingUsd, 30);
  assert.equal(r.typicalSessions, 7, 'floor(30 / 4)');
  assert.equal(planWindow(W(40), { usdPerPct: 0.5, medianSessionUsd: null, now: NOW }).typicalSessions, null);
  assert.equal(planWindow(W(40), { usdPerPct: 0.5, medianSessionUsd: 0, now: NOW }).typicalSessions, null);
  assert.equal(planWindow(W(40), { usdPerPct: 0.5, medianSessionUsd: -3, now: NOW }).typicalSessions, null);
  assert.equal(planWindow(W(40), { usdPerPct: 0.5, now: NOW }).typicalSessions, null);
});

test('A8 planWindow never throws and clamps: unknown percentage, junk input', () => {
  const unk = planWindow(W(null), { usdPerPct: 1, medianSessionUsd: 2, now: NOW });
  assert.deepEqual(Object.keys(unk).sort(), KEYS);
  assert.equal(unk.remainingPct, null);
  assert.equal(unk.remainingUsd, null);
  assert.equal(unk.typicalSessions, null);
  assert.equal(planWindow(W(100), { usdPerPct: 1, now: NOW }).remainingPct, 0);
  for (const bad of [null, undefined, {}, 5, 'x']) assert.doesNotThrow(() => planWindow(bad, { now: NOW }), String(bad));
  assert.doesNotThrow(() => planWindow(W(10), { samples: [null, 5, {}, { usedPct: NaN }], now: NOW }));
});

test('A8 medianSessionUsd ignores null and non-finite values and returns null for empty input', () => {
  assert.equal(medianSessionUsd([]), null);
  assert.equal(medianSessionUsd(null), null);
  assert.equal(medianSessionUsd(undefined), null);
  assert.equal(medianSessionUsd([null, NaN, Infinity, undefined]), null);
  assert.equal(medianSessionUsd([null, NaN, 5, Infinity]), 5);
  assert.equal(medianSessionUsd([3, 1, 2]), 2);
  assert.equal(medianSessionUsd([1, null, 3, 2, NaN]), 2);
  assert.equal(medianSessionUsd([4, 1, 3, 2]), 2.5);
  assert.equal(medianSessionUsd([0, 0, 10]), 0);
});

test('A8 planWindow does not mutate its inputs', () => {
  const w = W(30);
  const samples = [S(NOW - H, 20), S(NOW, 30)];
  const wc = JSON.stringify(w);
  const sc = JSON.stringify(samples);
  planWindow(w, { samples, usdPerPct: 1, medianSessionUsd: 2, now: NOW });
  assert.equal(JSON.stringify(w), wc);
  assert.equal(JSON.stringify(samples), sc);
});
