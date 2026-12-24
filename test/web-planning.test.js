// Limit provenance labels, planning text and the top-bar indicator thresholds (web/lib/limits.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { windowSourceText, planningRows, topIndicator, fullestWindow } from '../web/lib/limits.js';

const NOW = 1_800_000_000_000;

test('windowSourceText: live / cached / estimated with age, empty when unknown', () => {
  assert.match(windowSourceText({ source: 'live', ageMs: 120_000 }, NOW), /^Live · 2m ago$/);
  assert.match(windowSourceText({ source: 'cached', ageMs: 3 * 3600_000 }, NOW), /^Cached · 3h ago$/);
  assert.equal(windowSourceText({ source: 'estimated', ageMs: null }, NOW), 'Estimated');
  assert.equal(windowSourceText({ source: 'live' }, NOW), 'Live');
  assert.equal(windowSourceText({ source: 'bogus', ageMs: 5 }, NOW), '');
  assert.equal(windowSourceText(null, NOW), '');
  assert.equal(windowSourceText({ source: 'cached', ageMs: NaN }, NOW), 'Cached');
});

/** The plan fragments on one line, for the wording assertions. */
const planningText = (planning, now = Date.now()) => planningRows(planning, now).map((r) => r.text).join(' · ');

test('planningText: remaining, pace against the reset, budget in USD and in sessions', () => {
  const t = planningText({ remainingPct: 42, projectedFullAt: NOW + 80 * 60_000, resetsAt: NOW + 150 * 60_000, exhaustsBeforeReset: true, remainingUsd: 12.4, typicalSessions: 3 }, NOW);
  assert.match(t, /42% left/);
  assert.match(t, /Full in 1h 20m.*before the reset/);
  assert.match(t, /\$12\.40 API-equiv\./);
  assert.match(t, /about 3 typical sessions/);
  const safe = planningText({ remainingPct: 60, projectedFullAt: NOW + 5 * 3600_000, exhaustsBeforeReset: false, resetsAt: NOW + 3600_000 }, NOW);
  assert.match(safe, /after the reset/);
  assert.match(planningText({ remainingPct: 60, projectedFullAt: null, exhaustsBeforeReset: null }, NOW), /No pace yet/);
});

test('planningText: null budget fields are omitted, never rendered as $0 or 0 sessions', () => {
  const rows = planningRows({ remainingPct: 10, projectedFullAt: null, resetsAt: null, exhaustsBeforeReset: null, remainingUsd: null, typicalSessions: null }, NOW);
  assert.deepEqual(rows.map((r) => r.key), ['remaining', 'pace']);
  assert.equal(planningText(null, NOW), '');
  assert.equal(planningText(undefined, NOW), '');
  assert.doesNotMatch(planningText({ remainingPct: 5, remainingUsd: null, typicalSessions: null }, NOW), /\$|session/);
  assert.match(planningText({ remainingPct: 5, typicalSessions: 1 }, NOW), /1 typical session$/);
});

test('topIndicator: amber at 80, red at 95, from summary items, wrapped list or a limits payload', () => {
  assert.deepEqual(topIndicator([{ usedPct: 40 }, { usedPct: 79.9 }]), { pct: 79.9, level: 'ok' });
  assert.deepEqual(topIndicator([{ usedPct: 80 }]), { pct: 80, level: 'warn' });
  assert.deepEqual(topIndicator([{ usedPct: 94.9 }, { usedPct: 10 }]), { pct: 94.9, level: 'warn' });
  assert.deepEqual(topIndicator([{ usedPct: 95 }]), { pct: 95, level: 'crit' });
  assert.deepEqual(topIndicator({ limits: [{ usedPct: 97 }] }), { pct: 97, level: 'crit' });
  assert.deepEqual(topIndicator({ providers: [{ id: 'a', windows: [{ usedPct: 85 }] }, { id: 'b', windows: [{ usedPct: null }] }] }), { pct: 85, level: 'warn' });
  assert.deepEqual(topIndicator([{ usedPct: 250 }]), { pct: 100, level: 'crit' }, 'percentages are clamped');
});

test('topIndicator: nothing to show is ok and fullestWindow is null', () => {
  for (const x of [null, undefined, [], {}, [{ usedPct: null }, { usedPct: NaN }, null]]) {
    assert.equal(topIndicator(x).level, 'ok');
    assert.equal(fullestWindow(x), null);
  }
});
