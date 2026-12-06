// Stage conflict lines and replay state: pure helpers from web/stage.js. Replay must never touch the live session map.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conflictEdges, createReplayState, replaySessions, sessionConflicts, normConflicts } from '../web/stage.js';

test('conflictEdges: unordered pairs once, both ends must exist, never a session with itself', () => {
  const nodes = new Map([['a', {}], ['b', {}], ['c', {}]]);
  const pairs = conflictEdges([{ a: 'a', b: 'b' }, { a: 'b', b: 'a' }, { a: 'a', b: 'a' }, { a: 'a', b: 'zzz' }, { a: 'b', b: 'c', path: '~/x' }], nodes);
  assert.deepEqual(pairs, [{ a: 'a', b: 'b' }, { a: 'b', b: 'c' }]);
  assert.deepEqual(conflictEdges([['a', 'c']], { a: 1, c: 2 }), [{ a: 'a', b: 'c' }], 'plain objects and pair arrays work too');
});

test('conflictEdges tolerates garbage', () => {
  for (const bad of [null, undefined, 'x', 5, [null, 3, {}, { a: 1, b: 2 }]]) assert.deepEqual(conflictEdges(bad, new Map([['a', 1]])), []);
  assert.deepEqual(conflictEdges([{ a: 'a', b: 'b' }], null), []);
  assert.deepEqual(normConflicts([{ a: 'x', b: 'y', path: '~/p' }]), [{ a: 'x', b: 'y', path: '~/p' }]);
});

test('sessionConflicts derives pairs from sessions, skipping finished ones', () => {
  const m = new Map([
    ['a', { id: 'a', status: 'running', conflicts: [{ peer: 'b', path: '~/f.js' }] }],
    ['b', { id: 'b', status: 'running', conflicts: [{ peer: 'a', path: '~/f.js' }] }],
    ['c', { id: 'c', status: 'finished', conflicts: [{ peer: 'a' }] }],
    ['d', { id: 'd', status: 'running' }],
  ]);
  const pairs = sessionConflicts(m);
  assert.equal(pairs.length, 2);
  assert.equal(conflictEdges(pairs, m).length, 1, 'both directions collapse into one line');
});

const FRAMES = [
  { t: 3000, agents: [{ sid: 'a', harness: 'claude', active: true, cat: 'edit' }], edges: [], conflicts: [] },
  { t: 1000, agents: [{ sid: 'a', harness: 'claude', active: false, cat: null }], edges: [], conflicts: [] },
  { t: 2000, agents: [{ sid: 'a', harness: 'claude', active: true, cat: 'read' }, { sid: 'b', harness: 'codex', active: true, cat: 'edit' }], edges: [{ from: 'a', to: 'b', kind: 'spawn' }], conflicts: [{ a: 'a', b: 'b' }] },
];

test('createReplayState: frames sorted, at(t) picks the newest frame at or before t, live() deactivates', () => {
  const r = createReplayState();
  assert.equal(r.active, false);
  assert.equal(r.t, null);
  assert.deepEqual(r.frames, []);
  r.set(FRAMES);
  assert.deepEqual(r.frames.map((f) => f.t), [1000, 2000, 3000]);
  assert.equal(r.active, false, 'loading frames does not start a replay');
  assert.equal(r.at(500), null, 'before the first frame');
  assert.equal(r.active, true);
  assert.equal(r.at(1000).t, 1000);
  assert.equal(r.at(2999).t, 2000);
  assert.equal(r.at(9e9).t, 3000);
  assert.equal(r.t, 9e9);
  r.live();
  assert.equal(r.active, false);
  assert.equal(r.t, null);
});

test('createReplayState never mutates the frames it is given and survives garbage', () => {
  const input = FRAMES.map((f) => ({ ...f }));
  const before = JSON.stringify(input);
  const r = createReplayState();
  r.set(input);
  r.frames.pop(); r.frames[0].agents.length = 0; // scribbling on the held copy must not reach the caller
  r.at(2500);
  assert.equal(JSON.stringify(input), before, 'caller frames untouched');
  assert.deepEqual(input.map((f) => f.t), [3000, 1000, 2000], 'caller order untouched');
  r.set(null); assert.deepEqual(r.frames, []);
  r.set([null, { t: 'x' }, { t: 5, agents: [] }]); assert.equal(r.frames.length, 1);
  assert.equal(r.at(NaN), null);
  assert.equal(r.active, false);
});

test('replaySessions builds a synthetic map and leaves the live map alone', () => {
  const live = new Map([['a', { id: 'a', harness: 'claude', title: 'Refactor store', model: 'claude-x', startedAt: 77, status: 'running', tokens: { in: 5 }, parentId: null }]]);
  const snap = JSON.stringify([...live]);
  const m = replaySessions(FRAMES[2], live);
  assert.deepEqual([...m.keys()].sort(), ['a', 'b']);
  assert.equal(m.get('a').title, 'Refactor store');
  assert.equal(m.get('a').startedAt, 77);
  assert.equal(m.get('a').status, 'running');
  assert.equal(m.get('b').parentId, 'a', 'spawn edge makes a the conductor of b');
  assert.equal(m.get('b').title, '', 'unknown sessions get no invented title');
  assert.equal(m.get('b').activity[0].text, 'Edit');
  assert.equal(replaySessions(FRAMES[1], live).get('a').status, 'idle');
  assert.equal(JSON.stringify([...live]), snap, 'live map untouched');
  assert.notEqual(m.get('a'), live.get('a'));
  assert.equal(replaySessions(null).size, 0);
  assert.equal(replaySessions({ agents: [null, { sid: 5 }] }).size, 0);
});
