/** workflow-runs: phase/agent tracking from plan events, finish handling, pruning, copies and derivePhases. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkflowRuns, derivePhases } from '../src/core/workflow-runs.js';

const T0 = Date.parse('2026-03-01T10:00:00Z');

const wf = (sid, ts, plan, extra = {}) => ({ sessionId: sid, harness: 'claude', ts, plan, ...extra });

test('workflow phases: cleaned, deduped, ordered and capped', () => {
  const wr = createWorkflowRuns();
  const long = 'p'.repeat(200);
  const phases = ['  alpha  ', 'beta', 'alpha', '', '   ', 42, null, long];
  for (let i = 0; i < 60; i++) phases.push(`phase-${i}`);
  wr.observe(wf('s1', T0, { source: 'workflow', op: 'phase', runId: 'r1', phases, callId: 'call-1' }));
  const [run] = wr.list();
  assert.equal(run.runId, 'r1');
  assert.equal(run.sessionId, 's1');
  assert.equal(run.harness, 'claude');
  assert.equal(run.callId, 'call-1');
  assert.equal(run.phases.length, 50);
  assert.deepEqual(run.phases.slice(0, 3), ['alpha', 'beta', 'p'.repeat(120)]);
  assert.equal(run.done, false);
  assert.equal(run.current, null);
  assert.equal(run.startedAt, T0);
  assert.equal(run.lastTs, T0);
  assert.deepEqual(run.agents, []);
});

test('workflow journal: launched, started and result update current, agents and times', () => {
  const wr = createWorkflowRuns();
  wr.observe(wf('s1', T0, { source: 'workflow', op: 'phase', runId: 'r1', phases: ['a', 'b', 'c'] }));
  wr.observe(wf('s1', T0 + 10, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'launched', phase: 'a', label: 'L1' } }));
  wr.observe(wf('s1', T0 + 5, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'started', phase: 'a', agentId: 'ag0' } }));
  wr.observe(wf('s1', T0 + 20, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'started', phase: 'b', agentId: 'ag1', label: 'L1' } }));
  wr.observe(wf('s1', T0 + 30, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'started', phase: 'b', label: 'L2' } }));
  wr.observe(wf('s1', T0 + 40, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'result', phase: 'b', agentId: 'ag1' } }));
  wr.observe(wf('s1', T0 + 50, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'result', label: 'L3' } }));
  const [run] = wr.list();
  assert.equal(run.current, 'b');
  assert.equal(run.startedAt, T0);
  assert.equal(run.lastTs, T0 + 50);
  assert.deepEqual(run.phaseTimes, { a: T0 + 5, b: T0 + 20 });
  const byId = Object.fromEntries(run.agents.map((a) => [a.id || a.label, a]));
  assert.equal(byId.L1.active, true);
  assert.equal(byId.L1.startedAt, T0 + 10);
  assert.equal(byId.L1.phase, 'a');
  assert.deepEqual(byId.ag1, { id: 'ag1', label: 'L1', phase: 'b', startedAt: T0 + 20, resultAt: T0 + 40, active: false });
  assert.equal(byId.L2.startedAt, T0 + 30);
  assert.equal(byId.L2.active, true);
  assert.deepEqual(byId.L3, { id: null, label: 'L3', phase: null, startedAt: T0 + 50, resultAt: T0 + 50, active: false });
  assert.equal(byId.ag0.active, true);
  assert.equal(byId.ag0.startedAt, T0 + 5);
  // Agents are sorted by startedAt then label.
  assert.deepEqual(run.agents.map((a) => a.startedAt), [T0 + 5, T0 + 10, T0 + 20, T0 + 30, T0 + 50]);
});

test('workflow finish keeps current, marks done/endedAt and deactivates agents', () => {
  const wr = createWorkflowRuns();
  wr.observe(wf('s1', T0, { source: 'workflow', op: 'phase', runId: 'r1', phases: ['a', 'b'] }));
  wr.observe(wf('s1', T0 + 10, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'started', phase: 'a', agentId: 'ag1' } }));
  wr.observe(wf('s1', T0 + 20, { source: 'workflow', op: 'finish', runId: 'r1' }));
  const [run] = wr.list();
  assert.equal(run.done, true);
  assert.equal(run.endedAt, T0 + 20);
  assert.equal(run.current, 'a');
  assert.equal(run.lastTs, T0 + 20);
  assert.equal(run.agents[0].active, false);
});

test('agents finish closes only runs with matching callId and session', () => {
  const wr = createWorkflowRuns();
  wr.observe(wf('s1', T0, { source: 'workflow', op: 'phase', runId: 'r1', callId: 'c1' }));
  wr.observe(wf('s1', T0 + 1, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'started', phase: 'a', agentId: 'ag1' } }));
  wr.observe(wf('s1', T0 + 2, { source: 'workflow', op: 'phase', runId: 'r2', callId: 'c2' }));
  wr.observe(wf('s2', T0 + 3, { source: 'workflow', op: 'phase', runId: 'r1', callId: 'c1' }));
  wr.observe(wf('s1', T0 + 10, { source: 'agents', op: 'finish', callId: 'c1' }));
  const runs = wr.list();
  const by = Object.fromEntries(runs.map((r) => [`${r.sessionId}:${r.runId}`, r]));
  assert.equal(by['s1:r1'].done, true);
  assert.equal(by['s1:r1'].endedAt, T0 + 10);
  assert.equal(by['s1:r1'].agents[0].active, false);
  assert.equal(by['s1:r2'].done, false);
  assert.equal(by['s2:r1'].done, false);
  // Unrelated callId and missing callId are ignored.
  wr.observe(wf('s1', T0 + 20, { source: 'agents', op: 'finish', callId: 'nope' }));
  wr.observe(wf('s1', T0 + 21, { source: 'agents', op: 'finish' }));
  assert.equal(wr.list().find((r) => r.key === 's1\u0000r2').done, false);
});

test('prune drops oldest runs by lastTs and caps maxRuns', () => {
  const wr = createWorkflowRuns({ maxRuns: 3 });
  wr.observe(wf('s1', T0 + 300, { source: 'workflow', op: 'phase', runId: 'new' }));
  wr.observe(wf('s1', T0 + 100, { source: 'workflow', op: 'phase', runId: 'old' }));
  wr.observe(wf('s1', T0 + 200, { source: 'workflow', op: 'phase', runId: 'mid' }));
  wr.observe(wf('s1', T0 + 50, { source: 'workflow', op: 'phase', runId: 'oldest' }));
  const ids = wr.list().map((r) => r.runId);
  assert.deepEqual(ids, ['new', 'mid', 'old']);
  // Touching an old run refreshes its lastTs so another run is evicted instead.
  wr.observe(wf('s1', T0 + 400, { source: 'workflow', op: 'phase', runId: 'old' }));
  wr.observe(wf('s1', T0 + 500, { source: 'workflow', op: 'phase', runId: 'fresh' }));
  assert.deepEqual(wr.list().map((r) => r.runId), ['fresh', 'old', 'new']);
});

test('list returns copies sorted newest lastTs first without internal refs', () => {
  const wr = createWorkflowRuns();
  wr.observe(wf('s1', T0, { source: 'workflow', op: 'phase', runId: 'r1', phases: ['a'] }));
  wr.observe(wf('s1', T0 + 5, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'started', phase: 'a', agentId: 'ag1' } }));
  wr.observe(wf('s2', T0 + 1, { source: 'workflow', op: 'phase', runId: 'r2', phases: ['x'] }));
  const listed = wr.list();
  assert.deepEqual(listed.map((r) => r.runId), ['r1', 'r2']);
  listed[0].phases.push('mutated');
  listed[0].agents[0].active = false;
  listed[0].phaseTimes.a = 999;
  listed[0].current = 'mutated';
  assert.equal(listed[0].agents instanceof Array, true);
  const again = wr.list();
  assert.deepEqual(again[0].phases, ['a']);
  assert.equal(again[0].agents[0].active, true);
  assert.equal(again[0].phaseTimes.a, T0 + 5);
  assert.equal(again[0].current, 'a');
});

test('malformed events are ignored and non-finite ts falls back to now()', () => {
  let clock = T0 + 77;
  const wr = createWorkflowRuns({ now: () => clock });
  assert.doesNotThrow(() => {
    wr.observe(null);
    wr.observe({});
    wr.observe(wf('', T0, { source: 'workflow', op: 'phase', runId: 'r1' }));
    wr.observe(wf('s1', T0, { source: 'workflow', op: 'phase', runId: '' }));
    wr.observe(wf('s1', T0, { source: 'workflow', op: 'phase', runId: 'r1' }, { plan: null }));
    wr.observe(wf('s1', T0, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'started', agentId: 42 } }));
  });
  wr.observe(wf('s1', NaN, { source: 'workflow', op: 'phase', runId: 'r1' }));
  const [run] = wr.list();
  assert.equal(wr.list().length, 1);
  assert.equal(run.lastTs, clock);
  assert.equal(run.startedAt, T0);
  assert.deepEqual(run.agents, []);
});

test('runId longer than 80 chars is clipped; missing journal id still updates lastTs', () => {
  const wr = createWorkflowRuns();
  const longId = 'r'.repeat(100);
  wr.observe(wf('s1', T0, { source: 'workflow', op: 'phase', runId: longId }));
  wr.observe(wf('s1', T0 + 15, { source: 'workflow', op: 'phase', runId: longId, journal: { type: 'result' } }));
  const [run] = wr.list();
  assert.equal(run.runId.length, 80);
  assert.equal(run.lastTs, T0 + 15);
  assert.deepEqual(run.agents, []);
});

test('derivePhases handles done, current position, unknown current and empty phases', () => {
  const base = { phases: ['a', 'b', 'c'], current: 'b', done: false, phaseTimes: { a: 10, b: 20 } };
  assert.deepEqual(derivePhases(base), [
    { title: 'a', status: 'completed', startedAt: 10 },
    { title: 'b', status: 'in_progress', startedAt: 20 },
    { title: 'c', status: 'pending', startedAt: null },
  ]);
  assert.deepEqual(derivePhases({ phases: ['a', 'b'], done: true, current: null, phaseTimes: { a: 5 } }), [
    { title: 'a', status: 'completed', startedAt: 5 },
    { title: 'b', status: 'completed', startedAt: null },
  ]);
  assert.deepEqual(derivePhases({ phases: ['a', 'b'], current: null, done: false }), [
    { title: 'a', status: 'pending', startedAt: null },
    { title: 'b', status: 'pending', startedAt: null },
  ]);
  assert.deepEqual(derivePhases({ phases: ['a', 'b'], current: 'zzz', done: false }), [
    { title: 'a', status: 'pending', startedAt: null },
    { title: 'b', status: 'pending', startedAt: null },
  ]);
  assert.deepEqual(derivePhases({ phases: [], done: true }), []);
  assert.deepEqual(derivePhases(null), []);
  // Works on a listed copy and on an internal-style Map phaseTimes.
  const wr = createWorkflowRuns();
  wr.observe(wf('s1', T0, { source: 'workflow', op: 'phase', runId: 'r1', phases: ['x', 'y'] }));
  wr.observe(wf('s1', T0 + 1, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'started', phase: 'y' } }));
  assert.deepEqual(derivePhases(wr.list()[0]), [
    { title: 'x', status: 'completed', startedAt: null },
    { title: 'y', status: 'in_progress', startedAt: T0 + 1 },
  ]);
  assert.deepEqual(derivePhases({ phases: ['x'], done: true, phaseTimes: new Map([['x', 42]]) }), [
    { title: 'x', status: 'completed', startedAt: 42 },
  ]);
});
