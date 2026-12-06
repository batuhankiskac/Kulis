// AC16: the store derives session.progress from plan events and Agent/Task tool pairs. Synthetic events only.
// The plan field is carried on a 'tool' event; progress events without toolStarted/heartbeat are tool results.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../src/core/store.js';

const T0 = 1_700_000_000_000;
const CFG = { idleMs: 90_000, finishMs: 300_000, graceMs: 20_000 };
const mk = (o = {}) => createStore({ now: () => T0 + 5000, cfg: CFG, ...o });
let n = 0;
const sess = (id) => ({ type: 'session', kind: 'session', sessionId: id, harness: 'claude', parentSessionId: null, inferredParent: false,
  project: 'proj', cwd: '/fake/proj', model: 'm1', provider: 'anthropic', title: 't', ts: T0 });
const planEv = (id, plan, o = {}) => ({ type: 'tool', kind: 'tool', sessionId: id, harness: 'claude', ts: T0 + 10 + (n++), tool: { name: 'TodoWrite', summary: '' }, plan, ...o });
const agentEv = (id, callId, name = 'Agent') => ({ type: 'tool', kind: 'tool', sessionId: id, harness: 'claude', ts: T0 + 10 + (n++), callId, tool: { name, summary: 'sub' } });
const resultEv = (id, callId) => ({ type: 'progress', kind: 'progress', sessionId: id, harness: 'claude', ts: T0 + 10 + (n++), callId });
const replace = (steps) => ({ source: 'tasks', op: 'replace', steps });
const prog = (s, id = 'a') => JSON.parse(JSON.stringify(s.get(id) ?? {})).progress;

test('AC16 progress is absent when nothing was counted', () => {
  const s = mk();
  s.apply([sess('a'), { type: 'message', kind: 'message', sessionId: 'a', harness: 'claude', ts: T0 + 1, text: 'hi' }, agentEv('a', 'c0', 'Read')]);
  assert.equal(s.get('a').progress, undefined);
  s.apply([planEv('a', replace([]))]);
  assert.equal(s.get('a').progress, undefined);
});

test('AC16 a task list replace counts done, total and the in-progress step', () => {
  const s = mk();
  s.apply([sess('a'), planEv('a', replace([
    { text: 'one', status: 'completed' }, { text: 'two', status: 'in_progress' }, { text: 'three', status: 'pending' }]))]);
  const p = prog(s);
  assert.equal(p.source, 'tasks');
  assert.equal(p.done, 1);
  assert.equal(p.total, 3);
  assert.equal(p.current, 'two');
  assert.deepEqual(p.subagents, { running: 0, finished: 0 });
  assert.deepEqual(p.steps.map((x) => [x.text, x.status]), [['one', 'completed'], ['two', 'in_progress'], ['three', 'pending']]);
});

test('AC16 a later replace overwrites the earlier list', () => {
  const s = mk();
  s.apply([sess('a'), planEv('a', replace([{ text: 'old', status: 'pending' }])), planEv('a', replace([{ text: 'x', status: 'completed' }, { text: 'y', status: 'completed' }]))]);
  const p = prog(s);
  assert.equal(p.total, 2);
  assert.equal(p.done, 2);
});

test('AC16 upsert adds and updates steps by id', () => {
  const s = mk();
  s.apply([sess('a'),
    planEv('a', { source: 'tasks', op: 'upsert', steps: [{ id: '1', text: 'first', status: 'pending' }] }),
    planEv('a', { source: 'tasks', op: 'upsert', steps: [{ id: '2', text: 'second', status: 'pending' }] }),
    planEv('a', { source: 'tasks', op: 'upsert', steps: [{ id: '1', text: 'first', status: 'completed' }] })]);
  const p = prog(s);
  assert.equal(p.total, 2);
  assert.equal(p.done, 1);
  assert.deepEqual(p.steps.map((x) => x.status), ['completed', 'pending']);
});

test('AC16 advance moves the pointer and finish completes everything', () => {
  const s = mk();
  s.apply([sess('a'), planEv('a', replace([{ text: 'one', status: 'in_progress' }, { text: 'two', status: 'pending' }, { text: 'three', status: 'pending' }])),
    planEv('a', { source: 'tasks', op: 'advance' })]);
  let p = prog(s);
  assert.equal(p.done, 1);
  assert.equal(p.current, 'two');
  s.apply([planEv('a', { source: 'tasks', op: 'finish' })]);
  p = prog(s);
  assert.equal(p.done, 3);
  assert.equal(p.total, 3);
});

const PH = ['Scout', 'Build', 'Review'];
const phases = (id, runId = 'r1') => planEv(id, { source: 'workflow', op: 'phase', runId, phases: PH });
const jr = (id, journal, runId = 'r1') => planEv(id, { source: 'workflow', op: 'phase', runId, journal });

test('AC16 workflow progress: current phase, done index, total and subagent counts', () => {
  const s = mk();
  s.apply([sess('a'), phases('a'),
    jr('a', { type: 'launched' }),
    jr('a', { type: 'started', phase: 'Scout', label: 'l1', agentId: 'g1' }),
    jr('a', { type: 'started', phase: 'Scout', label: 'l2', agentId: 'g2' }),
    jr('a', { type: 'result', agentId: 'g1' }),
    jr('a', { type: 'started', phase: 'Build', label: 'l3', agentId: 'g3' })]);
  const p = prog(s);
  assert.equal(p.source, 'workflow');
  assert.equal(p.current, 'Build');
  assert.equal(p.done, 1);
  assert.equal(p.total, 3);
  assert.deepEqual(p.subagents, { running: 2, finished: 1 });
});

test('AC16 without phase meta total is null and only the current phase and counts remain', () => {
  const s = mk();
  s.apply([sess('a'), jr('a', { type: 'started', phase: 'Scout', label: 'l1', agentId: 'g1' }), jr('a', { type: 'started', phase: 'Scout', label: 'l2', agentId: 'g2' }), jr('a', { type: 'result', agentId: 'g1' })]);
  const p = prog(s);
  assert.equal(p.source, 'workflow');
  assert.equal(p.total, null);
  assert.equal(p.current, 'Scout');
  assert.deepEqual(p.subagents, { running: 1, finished: 1 });
});

test('AC16 a running workflow wins the bar while the task list steps stay available', () => {
  const s = mk();
  s.apply([sess('a'), planEv('a', replace([{ text: 't1', status: 'completed' }, { text: 't2', status: 'pending' }])),
    phases('a'), jr('a', { type: 'started', phase: 'Review', label: 'l', agentId: 'g1' })]);
  const p = prog(s);
  assert.equal(p.source, 'workflow');
  assert.equal(p.total, 3);
  assert.equal(p.done, 2);
  assert.deepEqual(p.steps.map((x) => x.text), ['t1', 't2']);
});

test('AC16 Agent and Task tool_use/tool_result pairs count running and finished subagents', () => {
  const s = mk();
  s.apply([sess('a'), agentEv('a', 'c1', 'Agent'), agentEv('a', 'c2', 'Task'), agentEv('a', 'c3', 'Bash')]);
  let p = prog(s);
  assert.equal(p.source, 'agents');
  assert.deepEqual(p.subagents, { running: 2, finished: 0 });
  assert.equal(p.total, null);
  s.apply([resultEv('a', 'c1'), resultEv('a', 'zzz')]);
  p = prog(s);
  assert.deepEqual(p.subagents, { running: 1, finished: 1 });
  s.apply([agentEv('a', 'c2', 'Task'), resultEv('a', 'c1')]);
  p = prog(s);
  assert.deepEqual(p.subagents, { running: 1, finished: 1 }, 'replays are not double counted');
});

test('AC16 progress never carries a percentage and stays per session', () => {
  const s = mk();
  s.apply([sess('a'), sess('b'), planEv('a', replace([{ text: 'x', status: 'completed' }, { text: 'y', status: 'pending' }])), agentEv('a', 'c1')]);
  const text = JSON.stringify(prog(s));
  assert.ok(!/pct|percent|ratio|fraction/i.test(text));
  assert.ok(!text.includes('%'));
  assert.equal(s.get('b').progress, undefined);
});

test('AC16 step and phase text passes through the injected redact function at ingest', () => {
  const s = mk({ redact: (str) => String(str).replace(/TOPSECRET/g, '[x]') });
  s.apply([sess('a'), planEv('a', replace([{ text: 'deploy TOPSECRET now', status: 'in_progress' }])),
    planEv('a', { source: 'workflow', op: 'phase', runId: 'r', phases: ['Phase TOPSECRET'] }),
    jr('a', { type: 'started', phase: 'Phase TOPSECRET', label: 'l', agentId: 'g' }, 'r')]);
  const text = JSON.stringify(prog(s));
  assert.ok(!text.includes('TOPSECRET'), text);
  assert.match(text, /\[x\]/);
});

test('AC16 the default redact is the identity', () => {
  const s = mk();
  s.apply([sess('a'), planEv('a', replace([{ text: 'plain text', status: 'pending' }]))]);
  assert.equal(prog(s).steps[0].text, 'plain text');
});

test('AC16 per-session plan state is capped at 200 and exposed steps at 50', () => {
  const s = mk();
  const evs = [sess('a')];
  for (let i = 0; i < 300; i++) evs.push(planEv('a', { source: 'tasks', op: 'upsert', steps: [{ id: String(i), text: `task ${i}`, status: 'pending' }] }));
  s.apply(evs);
  const p = prog(s);
  assert.ok(p.total <= 200, `total ${p.total}`);
  assert.ok(p.steps.length <= 50);
  assert.doesNotThrow(() => s.snapshot());
});

test('AC16 progress rides in the snapshot and malformed plan events never throw', () => {
  const s = mk();
  s.apply([sess('a'), planEv('a', replace([{ text: 'x', status: 'pending' }]))]);
  assert.ok(JSON.stringify(s.snapshot()).includes('"progress"'));
  assert.doesNotThrow(() => s.apply([planEv('a', null), planEv('a', {}), planEv('a', { source: 'tasks', op: 'bogus' }), planEv('a', { source: 'tasks', op: 'replace', steps: 'no' }), planEv('a', { source: 'workflow', op: 'phase', journal: { type: 'started' } })]));
});
