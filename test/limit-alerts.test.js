// Lane L2 acceptance tests (A9): planning.createLimitAlerts. Pure; the alert sink is injected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLimitAlerts, ALERT_LEVELS } from '../src/core/planning.js';

const H = 3_600_000;
const NOW = Date.UTC(2026, 0, 20, 12, 0, 0);
const R1 = NOW + 2 * H;
const R2 = R1 + 5 * H;

const payload = (usedPct, { resetsAt = R1, estimated = false, provider = 'claude', id = 'five_hour' } = {}) => ({
  providers: [{ id: provider, windows: [{ id, label: id, usedPct, resetsAt, estimated, windowMs: 5 * H }] }],
});
function setup(state = null) {
  const calls = [];
  const a = createLimitAlerts({ alert: (key, title, body) => calls.push({ key, title, body }), now: () => NOW, state });
  return { a, calls };
}
const text = (c) => `${c.title} ${c.body}`.toLowerCase();

test('A9 levels are 80 and 95', () => {
  assert.deepEqual([...ALERT_LEVELS], [80, 95]);
});

test('A9 below 80 nothing fires; 80 and 95 fire once each per window instance', () => {
  const { a, calls } = setup();
  a.observe(payload(50));
  a.observe(payload(79));
  assert.equal(calls.length, 0);
  a.observe(payload(81));
  assert.equal(calls.length, 1);
  a.observe(payload(82));
  a.observe(payload(81));
  assert.equal(calls.length, 1, 'the 80% alert is once per instance');
  a.observe(payload(96));
  assert.equal(calls.length, 2);
  a.observe(payload(97));
  a.observe(payload(100));
  assert.equal(calls.length, 2, 'the 95% alert is once per instance');
  assert.equal(new Set(calls.map((c) => c.key)).size, 2, 'distinct dedupe keys per level');
});

test('A9 jumping straight past both levels fires at most one alert per level', () => {
  const { a, calls } = setup();
  a.observe(payload(97));
  assert.ok(calls.length >= 1 && calls.length <= 2);
  a.observe(payload(98));
  assert.ok(calls.length <= 2);
  assert.equal(new Set(calls.map((c) => c.key)).size, calls.length);
});

test('A9 a different provider or window id is a different instance', () => {
  const { a, calls } = setup();
  a.observe(payload(85));
  a.observe(payload(85, { provider: 'codex', id: 'primary' }));
  a.observe(payload(85, { id: 'seven_day' }));
  assert.equal(calls.length, 3);
});

test('A9 a new instance after a >=80 peak sends exactly one reset notice, and a quiet one sends none', () => {
  const { a, calls } = setup();
  a.observe(payload(85));
  assert.equal(calls.length, 1);
  a.observe(payload(3, { resetsAt: R2 }));
  assert.equal(calls.length, 2, 'one reset notice');
  assert.match(text(calls[1]), /reset/);
  a.observe(payload(4, { resetsAt: R2 }));
  assert.equal(calls.length, 2);

  const q = setup();
  q.a.observe(payload(40));
  q.a.observe(payload(2, { resetsAt: R2 }));
  assert.equal(q.calls.length, 0, 'previous maximum below 80: no notice');
});

test('A9 the previous instance maximum counts, not its last value', () => {
  const { a, calls } = setup();
  a.observe(payload(90));
  a.observe(payload(20));
  const n = calls.length;
  a.observe(payload(1, { resetsAt: R2 }));
  assert.equal(calls.length, n + 1);
});

test('A9 estimated windows alert only when calibrated, and the text says estimated', () => {
  const { a, calls } = setup();
  a.observe(payload(null, { estimated: true }));
  a.observe(payload(NaN, { estimated: true }));
  assert.equal(calls.length, 0, 'uncalibrated estimate: percentage unknown');
  a.observe(payload(85, { estimated: true }));
  assert.equal(calls.length, 1);
  assert.match(text(calls[0]), /estimated/);
  // an official window's text does not need to say estimated
  const o = setup();
  o.a.observe(payload(85, { estimated: false }));
  assert.equal(o.calls.length, 1);
});

test('A9 state restored from exportState does not re-fire alerts that already fired', () => {
  const { a, calls } = setup();
  a.observe(payload(97));
  const fired = calls.length;
  assert.ok(fired >= 1);
  const state = JSON.parse(JSON.stringify(a.exportState()));
  const again = setup(state);
  again.a.observe(payload(97));
  again.a.observe(payload(85));
  assert.equal(again.calls.length, 0);
  // a reset after restore still produces its notice, because the previous maximum was persisted
  again.a.observe(payload(2, { resetsAt: R2 }));
  assert.equal(again.calls.length, 1);
});

test('A9 exportState is JSON-safe and pruned to the last 50 instances', () => {
  const run = (n) => {
    const { a } = setup();
    for (let i = 0; i < n; i++) a.observe(payload(85, { resetsAt: R1 + i * 5 * H }));
    return JSON.stringify(a.exportState());
  };
  const s60 = run(60);
  const s300 = run(300);
  assert.doesNotThrow(() => JSON.parse(s60));
  assert.ok(s300.length <= s60.length * 1.1, `pruned: ${s300.length} vs ${s60.length}`);
  const s10 = run(10);
  assert.ok(s60.length > s10.length, 'below the cap everything is kept');
});

test('A9 observe never throws on junk and never calls alert for it', () => {
  const { a, calls } = setup();
  for (const bad of [null, undefined, {}, { providers: null }, { providers: [null, {}, { windows: [null, {}] }] }, 'x']) assert.doesNotThrow(() => a.observe(bad));
  assert.equal(calls.length, 0);
});

test('A9 a throwing alert sink does not break observe', () => {
  const a = createLimitAlerts({ alert: () => { throw new Error('boom'); }, now: () => NOW });
  assert.doesNotThrow(() => a.observe(payload(99)));
});

test('A9 sub-second resetsAt jitter is the same instance (no false reset, no re-fire)', () => {
  const { a, calls } = setup();
  a.observe(payload(85, { resetsAt: R1 - 600 }));
  a.observe(payload(85, { resetsAt: R1 - 400 }));
  a.observe(payload(86, { resetsAt: R1 + 100 }));
  assert.equal(calls.length, 1);
  assert.match(calls[0].title, /80%/);
});

test('A9 exportState is stable across ticks when nothing changed', () => {
  let t = NOW;
  const a = createLimitAlerts({ alert: () => null, now: () => t });
  a.observe(payload(85));
  const s1 = JSON.stringify(a.exportState());
  t += 60_000;
  a.observe(payload(85));
  assert.equal(JSON.stringify(a.exportState()), s1);
});
