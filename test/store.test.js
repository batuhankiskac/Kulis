// Tests for src/core/store.js (AC6, AC7 tick grace). Synthetic events only.
// NOTE: the NormalizedEvent shape is not fixed by the lane interface; the builders below
// are the single place to adapt: session / activity / usage events, each carrying both
// `type` and `kind` discriminators.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../src/core/store.js';

const T0 = 1_700_000_000_000;
const sessionEv = (id, o = {}) => ({
  type: 'session', kind: 'session', sessionId: id, harness: 'claude',
  parentSessionId: null, inferredParent: false, project: 'proj', cwd: '/fake/proj',
  model: 'm1', provider: 'anthropic', title: 't', ts: T0, ...o,
});
const actEv = (id, ts, text = 'hi', o = {}) => ({
  type: 'message', kind: 'message', sessionId: id, harness: 'claude', ts, text, ...o,
});
const useEv = (id, key, tokens, o = {}) => ({
  type: 'usage', kind: 'usage', key, sessionId: id, harness: 'claude', model: 'm1',
  provider: 'anthropic', project: 'proj', ts: T0 + 1000,
  tokens: { in: 0, out: 0, cacheRead: 0, cacheWrite: 0, ...tokens }, reportedCost: 0, ...o,
});
const mk = (now = T0) => createStore({ now: () => now, cfg: { idleMs: 90_000, finishMs: 300_000, graceMs: 20_000 } });

test('AC6 applying the same batch twice yields identical totals and session state', () => {
  const s = mk();
  const batch = [
    sessionEv('a'), actEv('a', T0 + 10),
    useEv('a', 'k1', { in: 10, out: 5 }, { reportedCost: 0.5 }),
    useEv('a', 'k2', { in: 1, out: 2, cacheRead: 3, cacheWrite: 4 }),
  ];
  s.apply(batch);
  const snap1 = JSON.parse(JSON.stringify(s.snapshot()));
  const sess1 = JSON.parse(JSON.stringify(s.get('a')));
  s.apply(batch);
  assert.deepEqual(JSON.parse(JSON.stringify(s.snapshot())), snap1);
  assert.deepEqual(JSON.parse(JSON.stringify(s.get('a'))), sess1);
  assert.deepEqual(s.get('a').tokens, { in: 11, out: 7, cacheRead: 3, cacheWrite: 4 });
  assert.equal(s.get('a').reportedCost, 0.5);
  assert.equal(s.usageRecords().length, 2);
});

test('AC6 a replaced usage key changes totals by new minus old', () => {
  const s = mk();
  s.apply([sessionEv('a'), useEv('a', 'k', { in: 10, out: 4 }, { reportedCost: 1 })]);
  s.apply([useEv('a', 'other', { in: 100 })]);
  const before = s.get('a').tokens.in;
  s.apply([useEv('a', 'k', { in: 25, out: 4 }, { reportedCost: 3 })]);
  assert.equal(s.get('a').tokens.in, before + (25 - 10));
  assert.equal(s.get('a').tokens.out, 4);
  assert.equal(s.get('a').reportedCost, 3);
  assert.equal(s.usageRecords().filter((r) => r.key === 'k').length, 1);
});

test('AC6 streaming duplicates sharing a key: last wins, not sum', () => {
  const s = mk();
  s.apply([sessionEv('a')]);
  s.apply([useEv('a', 'msg_1', { in: 5, out: 1 })]);
  s.apply([useEv('a', 'msg_1', { in: 5, out: 40 })]);
  assert.deepEqual(s.get('a').tokens, { in: 5, out: 40, cacheRead: 0, cacheWrite: 0 });
});

test('AC6 apply returns the set of changed session ids', () => {
  const s = mk();
  const ch = s.apply([sessionEv('a'), sessionEv('b'), useEv('a', 'k', { in: 1 })]);
  assert.ok(ch instanceof Set);
  assert.deepEqual([...ch].sort(), ['a', 'b']);
  const ch2 = s.apply([useEv('b', 'k2', { in: 2 })]);
  assert.deepEqual([...ch2], ['b']);
  assert.equal(s.apply([]).size, 0);
});

test('AC6 re-applying an identical batch reports no changed sessions', () => {
  const s = mk();
  const batch = [sessionEv('a'), useEv('a', 'k', { in: 1 })];
  s.apply(batch);
  const ch = s.apply(batch);
  assert.equal(ch.size, 0);
});

test('AC6 property: any order / duplication of a batch gives the same totals', () => {
  const batch = [
    sessionEv('a'), sessionEv('b', { parentSessionId: 'a', inferredParent: true }),
    useEv('a', 'k1', { in: 3 }), useEv('b', 'k2', { out: 9 }), useEv('a', 'k3', { cacheRead: 7 }),
  ];
  const ref = mk();
  ref.apply(batch);
  const totals = JSON.stringify(ref.snapshot().totals);
  let seed = 7;
  const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  for (let i = 0; i < 20; i++) {
    const s = mk();
    const shuffled = [...batch, ...batch].sort(() => rnd() - 0.5);
    s.apply(shuffled);
    assert.equal(JSON.stringify(s.snapshot().totals), totals);
    assert.deepEqual(s.get('a').tokens, ref.get('a').tokens);
  }
});

test('session fields: parent/children links and inferredParent flag', () => {
  const s = mk();
  s.apply([sessionEv('p'), sessionEv('c', { parentSessionId: 'p', inferredParent: true })]);
  assert.equal(s.get('c').parentId, 'p');
  assert.equal(s.get('c').inferredParent, true);
  assert.equal(s.get('p').parentId, null);
  assert.deepEqual(s.get('p').children, ['c']);
  s.apply([sessionEv('c', { parentSessionId: 'p', inferredParent: true })]);
  assert.deepEqual(s.get('p').children, ['c']);
});

test('session fields: child arriving before parent still links', () => {
  const s = mk();
  s.apply([sessionEv('c', { parentSessionId: 'p' })]);
  s.apply([sessionEv('p')]);
  assert.deepEqual(s.get('p').children, ['c']);
});

test('session shape and activity ring buffer of 8', () => {
  const s = mk();
  s.apply([sessionEv('a')]);
  for (let i = 0; i < 20; i++) s.apply([actEv('a', T0 + 100 + i, 'm' + i)]);
  const x = s.get('a');
  for (const k of ['id', 'harness', 'parentId', 'inferredParent', 'project', 'cwd', 'model', 'provider',
    'title', 'startedAt', 'lastActivityAt', 'status', 'activity', 'tokens', 'reportedCost', 'children']) {
    assert.ok(k in x, 'missing ' + k);
  }
  assert.equal(x.id, 'a');
  assert.equal(x.activity.length, 8);
  assert.equal(x.activity[x.activity.length - 1].text, 'm19');
  assert.ok(x.lastActivityAt >= T0 + 119);
});

test('list(), get() and snapshot() are consistent; unknown id is undefined', () => {
  const s = mk();
  s.apply([sessionEv('a'), sessionEv('b')]);
  assert.equal(s.get('zzz'), undefined);
  assert.equal(s.list().length, 2);
  const snap = s.snapshot();
  assert.equal(snap.sessions.length, 2);
  assert.ok(snap.totals && typeof snap.totals === 'object');
});

test('usageRecords carry the documented fields', () => {
  const s = mk();
  s.apply([sessionEv('a', { project: 'pp', model: 'mm', provider: 'prov' }),
    useEv('a', 'k', { in: 1, out: 2 }, { model: 'mm', provider: 'prov', project: 'pp', reportedCost: 0.25, ts: T0 + 5 })]);
  const [r] = s.usageRecords();
  for (const k of ['key', 'sessionId', 'harness', 'model', 'provider', 'project', 'ts', 'tokens', 'reportedCost']) {
    assert.ok(k in r, 'missing ' + k);
  }
  assert.equal(r.key, 'k');
  assert.equal(r.sessionId, 'a');
  assert.equal(r.reportedCost, 0.25);
  assert.equal(r.tokens.out, 2);
});

test('store computes no cost field of its own', () => {
  const s = mk();
  s.apply([sessionEv('a'), useEv('a', 'k', { in: 1000 })]);
  const x = s.get('a');
  assert.equal('costUsd' in x, false);
  assert.equal('billedUsd' in x, false);
  assert.equal(x.reportedCost, 0);
});

test('onChange fires with changes and unsubscribe stops it', () => {
  const s = mk();
  let n = 0;
  const off = s.onChange(() => { n++; });
  s.apply([sessionEv('a')]);
  assert.ok(n >= 1);
  const before = n;
  off();
  s.apply([sessionEv('b')]);
  assert.equal(n, before);
});

test('AC7 tick: finished is reported only after the grace window of staying non-running', () => {
  const s = mk();
  s.apply([sessionEv('a'), actEv('a', T0)]);
  const hints = new Map([['a', { pidAlive: false }]]);
  const t1 = T0 + 100_000; // quiet past idleMs with a dead pid -> would be finished
  let tr = s.tick(t1, hints);
  assert.ok(!tr.some((x) => x.to === 'finished'), 'finished must wait for grace');
  tr = s.tick(t1 + 10_000, hints);
  assert.ok(!tr.some((x) => x.to === 'finished'), 'still within grace');
  tr = s.tick(t1 + 21_000, hints);
  const fin = tr.find((x) => x.to === 'finished');
  assert.ok(fin, 'finished after grace');
  assert.equal(fin.id, 'a');
  assert.equal(fin.isRoot, true);
  assert.equal(fin.lastActivityAt, T0);
  assert.equal(s.get('a').status, 'finished');
  // not reported again
  assert.ok(!s.tick(t1 + 60_000, hints).some((x) => x.to === 'finished'));
});

test('AC7 tick: activity during the grace window cancels the finish', () => {
  const s = mk();
  s.apply([sessionEv('a'), actEv('a', T0)]);
  const hints = new Map([['a', { pidAlive: false }]]);
  const t1 = T0 + 100_000;
  s.tick(t1, hints);
  s.apply([actEv('a', t1 + 5_000)]);
  const tr = s.tick(t1 + 25_000, new Map([['a', { pidAlive: true }]]));
  assert.ok(!tr.some((x) => x.to === 'finished'));
  assert.equal(s.get('a').status, 'running');
});

test('AC7 tick: sessions quiet past finishMs finish after grace without a pid hint', () => {
  const s = mk();
  s.apply([sessionEv('a'), actEv('a', T0)]);
  const t1 = T0 + 310_000;
  s.tick(t1, new Map());
  const tr = s.tick(t1 + 21_000, new Map());
  assert.ok(tr.some((x) => x.id === 'a' && x.to === 'finished'));
});

test('AC7 tick: transitions carry from/to and isRoot false for children', () => {
  const s = mk();
  s.apply([sessionEv('p'), sessionEv('c', { parentSessionId: 'p' }), actEv('p', T0), actEv('c', T0)]);
  const t1 = T0 + 400_000;
  s.tick(t1, new Map());
  const tr = s.tick(t1 + 21_000, new Map());
  const c = tr.find((x) => x.id === 'c' && x.to === 'finished');
  const p = tr.find((x) => x.id === 'p' && x.to === 'finished');
  assert.ok(c && p);
  assert.equal(c.isRoot, false);
  assert.equal(p.isRoot, true);
  assert.ok(typeof c.from === 'string');
});

test('AC7 tick: a fresh running session yields no transitions', () => {
  const s = mk();
  s.apply([sessionEv('a'), actEv('a', T0 + 5_000)]);
  assert.deepEqual(s.tick(T0 + 6_000, new Map()), []);
  assert.equal(s.get('a').status, 'running');
});

test('AC7 tick: a finished session that gets new activity returns to running', () => {
  const s = mk();
  s.apply([sessionEv('a'), actEv('a', T0)]);
  s.tick(T0 + 400_000, new Map());
  s.tick(T0 + 430_000, new Map());
  assert.equal(s.get('a').status, 'finished');
  s.apply([actEv('a', T0 + 440_000)]);
  s.tick(T0 + 441_000, new Map());
  assert.equal(s.get('a').status, 'running');
});

test('replaying an evicted activity event with ts equal to ring[0].ts is a no-op', () => {
  const s = mk();
  s.apply([sessionEv('a')]);
  const evs = [];
  for (let i = 0; i < 12; i++) evs.push(actEv('a', T0 + 100, 'm' + i, { key: 'k' + i }));
  s.apply(evs);
  const before = JSON.stringify(s.get('a').activity);
  const changed = s.apply([evs[0]]);
  assert.equal(JSON.stringify(s.get('a').activity), before);
  assert.ok(!changed.has('a'));
});

test('an event with a missing ts does not lower startedAt to 0', () => {
  const s = mk();
  s.apply([sessionEv('a', { ts: T0 })]);
  s.apply([{ type: 'model_change', kind: 'model_change', sessionId: 'a', harness: 'claude', model: 'm2' }]);
  assert.equal(s.get('a').startedAt, T0);
  const s2 = mk();
  s2.apply([{ type: 'model_change', kind: 'model_change', sessionId: 'b', harness: 'claude', model: 'm2' }]);
  s2.apply([sessionEv('b', { ts: T0 })]);
  assert.equal(s2.get('b').startedAt, T0);
});
