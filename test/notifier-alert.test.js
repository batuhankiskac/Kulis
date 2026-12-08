// Lane L2 acceptance tests (A10): notifier.alert(key,title,body). Existing observe behaviour is covered by notifier.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNotifier } from '../src/core/notifier.js';

function setup(opts = {}) {
  const clock = { t: 1_000_000 };
  const sends = [];
  const n = createNotifier({ now: () => clock.t, platform: 'darwin', send: (title, body) => sends.push({ title, body }), ...opts });
  return { n, clock, sends };
}
const fin = (id, lastActivityAt = 5) => ({ id, from: 'running', to: 'finished', isRoot: true, lastActivityAt, label: `agent ${id}` });

test('A10 alert returns null before markReady and sends nothing', () => {
  const { n, sends } = setup();
  assert.equal(n.alert('k1', 'Limit', 'body'), null);
  assert.equal(sends.length, 0);
  n.markReady();
  assert.deepEqual(n.alert('k1', 'Limit', 'body'), { key: 'k1', title: 'Limit', body: 'body', kind: 'alert' });
});

test('A10 a key already seen returns null; the first call sends natively exactly once', () => {
  const { n, sends } = setup();
  n.markReady();
  assert.ok(n.alert('k', 't', 'b'));
  assert.equal(sends.length, 1);
  assert.equal(n.alert('k', 't2', 'b2'), null);
  assert.equal(sends.length, 1);
  assert.ok(n.alert('k2', 't', 'b'));
  assert.equal(sends.length, 2);
});

test('A10 the seen set is a bounded LRU: many keys keep working and recent keys stay deduped', () => {
  const { n } = setup();
  n.markReady();
  for (let i = 0; i < 5000; i++) assert.ok(n.alert(`k${i}`, 't', 'b'), `k${i}`);
  assert.equal(n.alert('k4999', 't', 'b'), null, 'a recent key is still remembered');
});

test('A10 with native notification off the note is still returned and osascript is skipped', () => {
  for (const opts of [{ notify: false }, { platform: 'linux' }, { platform: 'win32' }]) {
    const { n, sends } = setup(opts);
    n.markReady();
    assert.deepEqual(n.alert('k', 'T', 'B'), { key: 'k', title: 'T', body: 'B', kind: 'alert' }, JSON.stringify(opts));
    assert.equal(sends.length, 0, JSON.stringify(opts));
  }
});

test('A10 alerts share the native rate cap with finish notifications', () => {
  const { n, clock, sends } = setup();
  n.markReady();
  for (let i = 0; i < 6; i++) assert.ok(n.alert(`k${i}`, `ALERT${i}`, 'b'), `k${i} still returns its note`);
  const individual = sends.filter((s) => /^ALERT/.test(s.title));
  assert.ok(individual.length <= 3, `individual native alert sends=${individual.length}`);
  // the cap is consumed: a finish right after is not sent individually either
  // (the one documented batched summary per window, "N agents finished", is allowed beyond the cap and is not individual)
  const individualZ = () => sends.filter((s) => /agent z/.test(`${s.title} ${s.body}`) && !/agents? finished$/.test(s.title)).length;
  const before = individualZ();
  n.observe([fin('z', 1)]);
  assert.equal(individualZ(), before, 'cap shared');
  // the window slides: sending is possible again
  clock.t += 60_000;
  const count = sends.length;
  n.alert('later', 'ALERT-LATER', 'b');
  assert.equal(sends.length, count + 1);
});

test('A10 a throwing sender never throws out of alert', () => {
  const n = createNotifier({ now: () => 1, platform: 'darwin', send: () => { throw new Error('boom'); } });
  n.markReady();
  assert.doesNotThrow(() => n.alert('k', 't', 'b'));
});

test('A10 existing observe behaviour is unchanged by alert', () => {
  const { n, sends } = setup();
  n.markReady();
  n.alert('k', 't', 'b');
  const out = n.observe([fin('a', 7)]);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'a');
  assert.equal(out[0].level, 'success');
  assert.equal(n.observe([fin('a', 7)]).length, 0);
  assert.ok(sends.length >= 1);
});

test('R53-01: osascript is spawned with a timeout so a hung child is killed', async () => {
  const { osascriptSend, OSASCRIPT_TIMEOUT_MS } = await import('../src/core/notifier.js');
  const calls = [];
  osascriptSend('t', 'b', (...a) => { calls.push(a); return { on() {} }; });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'osascript');
  assert.ok(calls[0][2] && calls[0][2].timeout === OSASCRIPT_TIMEOUT_MS && OSASCRIPT_TIMEOUT_MS > 0, 'options carry a timeout');
  assert.equal(typeof calls[0][3], 'function');
});
