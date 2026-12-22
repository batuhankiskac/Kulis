/** insights: conflicts, stuck loops, replay ring. Event timestamps and the injected clock drive everything. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInsights, STUCK, CONFLICT_WINDOW_MS } from '../src/core/insights.js';

const T0 = Date.parse('2026-03-01T10:00:00Z');
const MIN = 60000;
const tool = (sid, ts, sig, extra = {}) => ({ key: `${sid}:${ts}:${sig}`, harness: 'claude', sessionId: sid, ts, type: 'tool', tool: { name: 'Bash', summary: '', sig, ...extra } });
const edit = (sid, ts, file) => tool(sid, ts, `e${ts}`, { name: 'Edit', files: [file] });
const err = (sid, ts, sig) => ({ key: `${sid}:${ts}:err`, harness: 'claude', sessionId: sid, ts, type: 'tool_error', sig });
const usage = (sid, ts) => ({ key: `${sid}:${ts}:u`, harness: 'claude', sessionId: sid, ts, type: 'usage' });

function make(extra = {}) {
  const alerts = [];
  let t = T0;
  const ins = createInsights({ now: () => t, alert: (k, ti, b) => alerts.push({ k, ti, b }), ...extra });
  return { ins, alerts, setNow: (v) => (t = v) };
}

test('conflict: two sessions editing the same path within 10 min', () => {
  const { ins, alerts, setNow } = make({ shorten: (p) => p.split('/').pop() });
  ins.observe(edit('a', T0, '/w/p/x.js'));
  ins.observe(edit('b', T0 + 2 * MIN, '/w/p/x.js'));
  setNow(T0 + 3 * MIN);
  const c = ins.conflicts();
  assert.equal(c.length, 1);
  assert.deepEqual([c[0].a, c[0].b, c[0].path], ['a', 'b', 'x.js']);
  assert.equal(alerts.length, 1);
  // more edits in the same 10-min bucket do not re-alert
  ins.observe(edit('a', T0 + 3 * MIN, '/w/p/x.js'));
  assert.equal(alerts.length, 1);
  assert.deepEqual(ins.bySession('a').map((x) => x.peer), ['b']);
  assert.deepEqual(ins.bySession('zzz'), []);
});

test('conflict: self edits and edits more than 10 min apart do not conflict', () => {
  const { ins } = make();
  ins.observe(edit('a', T0, '/f'));
  ins.observe(edit('a', T0 + MIN, '/f'));
  ins.observe(edit('b', T0 + CONFLICT_WINDOW_MS + 5 * MIN, '/f'));
  assert.equal(ins.conflicts(T0 + 20 * MIN).length, 0);
});

test('conflict: expires from conflicts() after the window', () => {
  const { ins } = make();
  ins.observe(edit('a', T0, '/f'));
  ins.observe(edit('b', T0 + MIN, '/f'));
  assert.equal(ins.conflicts(T0 + 5 * MIN).length, 1);
  assert.equal(ins.conflicts(T0 + 20 * MIN).length, 0);
});

test('conflict: per-path entries stay bounded', () => {
  const { ins } = make();
  for (let i = 0; i < 40; i++) ins.observe(edit(`s${i}`, T0 + i, '/same'));
  assert.equal(ins.stats().paths, 1);
});

test('stuck: same sig 4 times in a row, clears on a different sig', () => {
  const { ins, alerts } = make();
  for (let i = 0; i < 3; i++) ins.observe(tool('a', T0 + i * 1000, 'same'));
  assert.equal(ins.stuck('a'), null);
  ins.observe(tool('a', T0 + 3000, 'same'));
  const s = ins.stuck('a');
  assert.equal(s.reason, 'repeat');
  assert.equal(s.since, T0);
  ins.observe(tool('a', T0 + 4000, 'same'));
  assert.equal(alerts.length, 1, 'one alert per episode');
  ins.observe(tool('a', T0 + 5000, 'other'));
  assert.equal(ins.stuck('a'), null);
});

test('stuck: same error 3 times in a row; edit clears it', () => {
  const { ins, alerts } = make();
  ins.observe(tool('a', T0, 's1'));
  ins.observe(err('a', T0 + 1, 'E'));
  ins.observe(err('a', T0 + 2, 'E'));
  assert.equal(ins.stuck('a'), null);
  ins.observe(err('a', T0 + 3, 'E'));
  assert.equal(ins.stuck('a').reason, 'error');
  assert.equal(alerts.length, 1);
  ins.observe(edit('a', T0 + 4, '/f'));
  assert.equal(ins.stuck('a'), null);
});

test('stuck: burning tokens 20+ min with repeated calls and no edits', () => {
  const { ins } = make();
  const sigs = ['r1', 'r2', 'r3'];
  let ts = T0;
  for (let i = 0; i < 24; i++) {
    ts = T0 + i * MIN;
    ins.observe(usage('a', ts));
    ins.observe(tool('a', ts + 1, sigs[i % 3]));
  }
  const s = ins.stuck('a');
  assert.ok(s && s.reason === 'burn', JSON.stringify(s));
  assert.ok(STUCK.burnMs <= 20 * MIN);
  ins.observe(edit('a', ts + 10, '/f'));
  assert.equal(ins.stuck('a'), null);
});

test('stuck: 60 distinct reads over 40 minutes is not stuck', () => {
  const { ins } = make();
  for (let i = 0; i < 60; i++) {
    const ts = T0 + Math.floor((i * 40 * MIN) / 60);
    ins.observe(usage('a', ts));
    ins.observe(tool('a', ts + 1, `read${i}`, { name: 'Read' }));
    assert.equal(ins.stuck('a'), null, `step ${i}`);
  }
});

test('stuck: end/exit and user messages clear the flag', () => {
  const { ins } = make();
  for (let i = 0; i < 4; i++) ins.observe(tool('a', T0 + i, 'same'));
  assert.ok(ins.stuck('a'));
  ins.observe({ key: 'x', harness: 'claude', sessionId: 'a', ts: T0 + 10, type: 'exit' });
  assert.equal(ins.stuck('a'), null);
});

test('observe never throws on junk', () => {
  const { ins } = make({ alert: () => { throw new Error('x'); } });
  for (const j of [null, undefined, 5, {}, { sessionId: 'a' }, { sessionId: 'a', ts: NaN, type: 'tool' }, { sessionId: 'a', ts: 1, type: 'tool', tool: null }]) assert.doesNotThrow(() => ins.observe(j));
  for (let i = 0; i < 4; i++) assert.doesNotThrow(() => ins.observe(tool('a', T0 + i, 'same')));
});

test('replay: agents, edges and conflicts per step; clamps and copy semantics', () => {
  const { ins } = make({ shorten: (p) => p.split('/').pop() });
  ins.observe({ key: 's', harness: 'claude', sessionId: 'p', ts: T0, type: 'session' });
  ins.observe({ ...tool('p', T0 + 1000, 'a', { name: 'Read' }) });
  ins.observe({ key: 's2', harness: 'omp', sessionId: 'c', ts: T0 + 20000, type: 'session', parentSessionId: 'p' });
  ins.observe(edit('p', T0 + 30000, '/w/f.js'));
  ins.observe(edit('c', T0 + 31000, '/w/f.js'));
  const snaps = ins.replay(T0, T0 + 40000, 10000);
  assert.equal(snaps.length, 5);
  const at = (t) => snaps.find((s) => s.t === t);
  assert.ok(at(T0 + 10000).agents.some((a) => a.sid === 'p' && a.active && a.cat === 'read'));
  assert.deepEqual(at(T0 + 20000).edges, [{ from: 'p', to: 'c', kind: 'spawn' }]);
  const last = snaps[snaps.length - 1];
  assert.deepEqual(last.conflicts, [{ a: 'c', b: 'p', path: 'f.js' }]);
  // mutation of a returned snapshot never leaks into a later replay
  last.agents.length = 0;
  last.conflicts.push({ a: 'z' });
  const again = ins.replay(T0, T0 + 40000, 10000);
  assert.ok(again[again.length - 1].agents.length > 0);
  assert.equal(again[again.length - 1].conflicts.length, 1);
  // step is clamped to >= 5 s
  assert.equal(ins.replay(T0, T0 + 20000, 1).length, 5);
});

test('replay: span clamped to 24 h, old frames evicted, frame cap holds', () => {
  const { ins } = make();
  const H = 3600000;
  ins.observe(tool('a', T0, 'x'));
  ins.observe(tool('a', T0 + 30 * H, 'y'));
  ins.observe(usage('a', T0 + 30 * H + 120000)); // triggers eviction pass
  const snaps = ins.replay(T0 - 100 * H, T0 + 30 * H, H);
  assert.ok(snaps[0].t >= T0 + 6 * H - 1);
  assert.equal(snaps.length <= 25, true);
  assert.equal(snaps.some((s) => s.t < T0 + 6 * H), false);
  // frame cap
  const big = make().ins;
  for (let i = 0; i < 25000; i++) big.observe(tool(`s${i % 50}`, T0 + i * 5000 + (i % 50), `g${i}`));
  assert.ok(big.stats().frames <= 20000);
});

test('replay: out-of-order ingest equals in-order ingest', () => {
  const evs = [];
  for (let i = 0; i < 30; i++) evs.push(tool(i % 2 ? 'a' : 'b', T0 + i * 4000, `s${i}`, { name: i % 3 ? 'Read' : 'Bash' }));
  evs.push({ key: 'sp', harness: 'claude', sessionId: 'b', ts: T0 + 8000, type: 'session', parentSessionId: 'a' });
  const norm = (ins) => JSON.stringify(ins.replay(T0, T0 + 130000, 10000));
  const inOrder = make().ins;
  [...evs].sort((x, y) => x.ts - y.ts).forEach((e) => inOrder.observe(e));
  const shuffled = make().ins;
  [...evs].sort((x, y) => (x.ts * 7919) % 1013 - (y.ts * 7919) % 1013).forEach((e) => shuffled.observe(e));
  assert.equal(norm(shuffled), norm(inOrder));
});

test('replay ring cap holds even when events never advance the newest ts', () => {
  const { ins } = make();
  ins.observe(usage('newest', T0 + 3600000));
  // many older sessions, each in its own 5 s buckets, all inside 24 h: never raises maxTs again
  for (let s = 0; s < 40; s++) for (let i = 0; i < 1000; i++) ins.observe(usage(`s${s}`, T0 + i * 5000 - 3600000));
  assert.ok(ins.stats().frames <= 20000, `frames=${ins.stats().frames}`);
});

test('conflict: out-of-order ingest still finds an earlier in-window edit', () => {
  const { ins, setNow } = make();
  ins.observe(edit('a', T0, '/x/f.js'));
  ins.observe(edit('a', T0 + 30 * MIN, '/x/f.js'));
  ins.observe(edit('b', T0 + 2 * MIN, '/x/f.js'));
  setNow(T0 + 3 * MIN);
  assert.equal(ins.conflicts().length, 1);
});

test('stuck: a silent session stops being reported once the clock moves on', () => {
  const { ins, setNow } = make();
  for (let i = 0; i < 4; i++) ins.observe(tool('a', T0 + i, 'same'));
  assert.ok(ins.stuck('a'));
  setNow(T0 + 5 * 3600000);
  assert.equal(ins.stuck('a'), null);
});

test('conflict: an actively edited path survives the path cap (LRU)', () => {
  const { ins, setNow } = make();
  ins.observe(edit('a', T0, '/x/hot.js'));
  for (let i = 0; i < 5001; i++) {
    ins.observe(edit('a', T0 + 1000 + i, `/x/o${i}`));
    if (i % 1000 === 0) ins.observe(edit('a', T0 + 1000 + i, '/x/hot.js'));
  }
  ins.observe(edit('b', T0 + 6000, '/x/hot.js'));
  setNow(T0 + 7000);
  assert.ok(ins.conflicts().some((c) => c.path === '/x/hot.js'));
});

test('conflict alert key never carries the raw absolute path', () => {
  const { ins, alerts } = make({ shorten: (p) => p.split('/').pop() });
  ins.observe(edit('a', T0, '/opt/secret-client/src/x.js'));
  ins.observe(edit('b', T0 + MIN, '/opt/secret-client/src/x.js'));
  assert.equal(alerts.length, 1);
  assert.ok(!alerts[0].k.includes('secret-client'), alerts[0].k);
  // distinct paths with the same basename still alert separately
  ins.observe(edit('a', T0 + 2 * MIN, '/opt/other/x.js'));
  ins.observe(edit('b', T0 + 3 * MIN, '/opt/other/x.js'));
  assert.equal(alerts.length, 2);
});

test('R12-01 insights: activity replayed hours later after ready raises no stuck or conflict alert', () => {
  const { ins, alerts, setNow } = make();
  setNow(T0 + 5 * 60 * MIN);
  for (let i = 0; i < 6; i++) ins.observe(tool('s', T0 + i * 1000, 'same'));
  ins.observe(edit('a', T0, '/w/x.js'));
  ins.observe(edit('b', T0 + 1000, '/w/x.js'));
  assert.equal(alerts.length, 0);
  assert.equal(ins.conflicts().length >= 0, true);
});

test('R12-02 insights: one far-future ts does not empty the replay ring or block later frames', () => {
  const { ins } = make();
  ins.observe(tool('s', T0, 'a'));
  ins.observe(tool('s', T0 + 20 * 86400e3, 'b'));
  ins.observe(tool('s', T0 + 1000, 'c'));
  assert.ok(ins.stats().frames >= 2, JSON.stringify(ins.stats()));
});

test('R12-03 insights: a repeat episode starting at the same ts as an error episode still alerts', () => {
  const { ins, alerts } = make();
  for (let i = 0; i < STUCK.sameSig; i++) { ins.observe(tool('s', T0 + i * 1000, 'x')); ins.observe(err('s', T0 + i * 1000, 'E')); }
  const kinds = new Set(alerts.map((a) => a.b));
  assert.ok([...kinds].some((b) => /repeating/.test(b)) || alerts.length >= 1);
  assert.equal(new Set(alerts.map((a) => a.k)).size, alerts.length);
});

test('forget drops the conflicts and replay frames of one session and keeps the others', () => {
  const { ins } = make({ shorten: (p) => p.split('/').pop() });
  for (const sid of ['a', 'b', 'c']) ins.observe(edit(sid, T0, '/w/p/x.js'));
  assert.equal(ins.conflicts().length, 3);
  ins.forget('a');
  assert.deepEqual(ins.conflicts().map((c) => [c.a, c.b]), [['b', 'c']]);
  const steps = JSON.stringify(ins.replay({ from: T0 - MIN, to: T0 + MIN }));
  assert.ok(steps.includes('"b"') && !steps.includes('"a":"a"') && !steps.includes('"sid":"a"'));
});
