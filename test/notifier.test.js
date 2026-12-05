// Acceptance tests for AC11 (notifier). Written from the spec only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createNotifier, escapeAppleScript } from '../src/core/notifier.js';

function setup(opts = {}) {
  const clock = { t: 1_000_000 };
  const sends = [];
  const n = createNotifier({
    now: () => clock.t,
    platform: 'darwin',
    send: (title, body) => sends.push({ title, body }),
    ...opts,
  });
  return { n, clock, sends };
}
const fin = (id, lastActivityAt = 5, isRoot = true, extra = {}) => ({ id, from: 'running', to: 'finished', isRoot, lastActivityAt, label: `agent ${id}`, ...extra });

test('AC11 nothing is emitted before markReady()', () => {
  const { n, sends } = setup();
  assert.deepEqual(n.observe([fin('a')]), []);
  assert.equal(sends.length, 0);
  n.markReady();
  const out = n.observe([fin('b')]);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'b');
});

test('AC11 a root finish yields a success notification with native flag and one send', () => {
  const { n, sends } = setup();
  n.markReady();
  const [o] = n.observe([fin('a')]);
  assert.equal(o.level, 'success');
  assert.equal(o.native, true);
  assert.equal(typeof o.title, 'string');
  assert.equal(typeof o.body, 'string');
  assert.equal(sends.length, 1);
});

test('AC11 non-finish transitions emit nothing', () => {
  const { n, sends } = setup();
  n.markReady();
  const out = n.observe([
    { id: 'a', from: 'running', to: 'waiting', isRoot: true, lastActivityAt: 1 },
    { id: 'b', from: 'idle', to: 'running', isRoot: true, lastActivityAt: 2 },
  ]);
  assert.deepEqual(out, []);
  assert.equal(sends.length, 0);
});

test('AC11 a (sessionId,lastActivityAt) finish is emitted at most once', () => {
  const { n, clock, sends } = setup();
  n.markReady();
  assert.equal(n.observe([fin('a', 10)]).length, 1);
  assert.equal(n.observe([fin('a', 10)]).length, 0);
  clock.t += 60_000;
  assert.equal(n.observe([fin('a', 10)]).length, 0);
  assert.equal(n.observe([fin('a', 11)]).length, 1, 'new lastActivityAt is a new finish');
  assert.equal(sends.length, 2);
  // duplicates inside one batch
  assert.equal(n.observe([fin('z', 1), fin('z', 1)]).length, 1);
});

test('AC11 more than 3 root finishes in 10s: at most 3 native sends plus one batched summary', () => {
  const { n, clock, sends } = setup();
  n.markReady();
  const batch = Array.from({ length: 7 }, (_, i) => fin(`r${i}`, 100 + i));
  n.observe(batch);
  clock.t += 11_000;
  n.observe([]);
  const individual = sends.filter((s) => !/\d+\s+agents finished/.test(`${s.title} ${s.body}`));
  const batched = sends.filter((s) => /\d+\s+agents finished/.test(`${s.title} ${s.body}`));
  assert.ok(individual.length <= 3, `individual native sends=${individual.length}`);
  assert.equal(batched.length, 1);
  assert.ok(sends.length <= 4);
});

test('AC11 within the limit (3 finishes) no batched summary is sent', () => {
  const { n, clock, sends } = setup();
  n.markReady();
  n.observe([fin('a', 1), fin('b', 2), fin('c', 3)]);
  clock.t += 11_000;
  n.observe([]);
  assert.equal(sends.length, 3);
  assert.ok(sends.every((s) => !/agents finished/.test(`${s.title} ${s.body}`)));
});

test('AC11 rate-limit window slides: after windowMs native sends are available again', () => {
  const { n, clock, sends } = setup();
  n.markReady();
  n.observe([fin('a', 1), fin('b', 2), fin('c', 3)]);
  clock.t += 20_000;
  n.observe([fin('d', 4)]);
  assert.equal(sends.length, 4);
  assert.ok(sends.every((s) => !/agents finished/.test(`${s.title} ${s.body}`)));
});

test('AC11 subagent finishes are toast-only (native false, no send)', () => {
  const { n, sends } = setup();
  n.markReady();
  const out = n.observe([fin('sub1', 5, false)]);
  assert.equal(out.length, 1);
  assert.equal(out[0].native, false);
  assert.equal(sends.length, 0);
});

test('AC11 native sender is skipped on non-darwin and with notify:false; toasts still returned', () => {
  for (const opts of [{ platform: 'linux' }, { platform: 'win32' }, { notify: false }]) {
    const { n, sends } = setup(opts);
    n.markReady();
    const out = n.observe([fin('a')]);
    assert.equal(out.length, 1, JSON.stringify(opts));
    assert.equal(out[0].native, false, JSON.stringify(opts));
    assert.equal(sends.length, 0, JSON.stringify(opts));
  }
});

test('AC11 a throwing sender never throws out of observe', () => {
  const n = createNotifier({ now: () => 1, platform: 'darwin', send: () => { throw new Error('boom'); } });
  n.markReady();
  assert.doesNotThrow(() => n.observe([fin('a')]));
});

test('AC11 escapeAppleScript escapes quotes and backslashes (property)', () => {
  const samples = ['plain', 'say "hi"', 'back\\slash', '"; do shell script "rm -rf /" --"', 'a\\"b', 'multi\nline "x"'];
  for (const s of samples) {
    const e = escapeAppleScript(s);
    assert.equal(typeof e, 'string');
    // after removing every valid escape pair, no bare quote or backslash may remain
    const stripped = e.replace(/\\\\|\\"/g, '');
    assert.ok(!/["\\]/.test(stripped), `unescaped char left in ${JSON.stringify(e)}`);
    // unescaping restores the original quotes/backslashes
    assert.equal(e.replace(/\\(["\\])/g, '$1').includes('"'), s.includes('"'));
  }
  assert.equal(escapeAppleScript('plain'), 'plain');
  assert.equal(escapeAppleScript('a"b'), 'a\\"b');
  assert.equal(escapeAppleScript('a\\b'), 'a\\\\b');
});
