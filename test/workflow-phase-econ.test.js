/** workflow phase economics: timeline boundaries, rework/retries, agent durations and usage allocation. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkflowRuns, phaseEconomics } from '../src/core/workflow-runs.js';

const T0 = Date.parse('2026-03-01T10:00:00Z');
const wf = (sid, ts, plan, extra = {}) => ({ sessionId: sid, harness: 'claude', ts, plan, ...extra });

test('phase timeline: durations, end boundaries, pending phases, rework and agent phase durations', () => {
  const wr = createWorkflowRuns();
  wr.observe(wf('s1', T0, { source: 'workflow', op: 'phase', runId: 'r1', phases: ['a', 'b', 'c'] }));
  wr.observe(wf('s1', T0 + 100, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'started', phase: 'a', agentId: 'a1' } }));
  wr.observe(wf('s1', T0 + 200, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'result', phase: 'a', agentId: 'a1' } }));
  wr.observe(wf('s1', T0 + 250, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'started', phase: 'b', agentId: 'b1' } }));
  wr.observe(wf('s1', T0 + 300, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'result', phase: 'b', agentId: 'b1' } }));
  wr.observe(wf('s1', T0 + 400, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'started', phase: 'b', agentId: 'b2' } }));
  wr.observe(wf('s1', T0 + 550, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'result', phase: 'b', agentId: 'b2' } }));
  wr.observe(wf('s1', T0 + 600, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'started', phase: 'a', agentId: 'a2' } }));
  wr.observe(wf('s1', T0 + 750, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'result', phase: 'a', agentId: 'a2' } }));
  wr.observe(wf('s1', T0 + 1000, { source: 'workflow', op: 'finish', runId: 'r1' }));
  const [run] = wr.list();
  const tl = run.phaseTimeline;
  assert.equal(tl.length, 4, 'a, b, a rework, pending c');
  assert.deepEqual(
    tl.map((p) => ({ title: p.title, status: p.status, startedAt: p.startedAt, endedAt: p.endedAt, durationMs: p.durationMs, previousPhase: p.previousPhase })),
    [
      { title: 'a', status: 'completed', startedAt: T0 + 100, endedAt: T0 + 250, durationMs: 150, previousPhase: null },
      { title: 'b', status: 'completed', startedAt: T0 + 250, endedAt: T0 + 600, durationMs: 350, previousPhase: 'a' },
      { title: 'a', status: 'completed', startedAt: T0 + 600, endedAt: T0 + 1000, durationMs: 400, previousPhase: 'b' },
      { title: 'c', status: 'pending', startedAt: null, endedAt: null, durationMs: null, previousPhase: 'a' },
    ],
  );
  assert.equal(tl[2].rework, true, 'phase repeated after leaving is rework');
  assert.equal(tl[0].rework, undefined);
  assert.equal(run.reworkCount, 1);
  assert.equal(tl[0].agentCount, 1);
  assert.equal(tl[0].agentMs, 100);
  assert.equal(tl[1].agentCount, 2);
  assert.equal(tl[1].agentMs, 200);
  assert.equal(tl[2].agentCount, 1);
  assert.equal(tl[2].agentMs, 150);
  assert.equal(tl[3].agentMs, 0);
  // Existing fields remain intact and copies stay detached.
  assert.deepEqual(run.phaseTimes, { a: T0 + 100, b: T0 + 250 });
  tl[0].title = 'mutated';
  assert.equal(wr.list()[0].phaseTimeline[0].title, 'a');
});

test('active run: last phase has no endedAt but elapsed duration; retries counted on agent restart', () => {
  const wr = createWorkflowRuns();
  wr.observe(wf('s1', T0, { source: 'workflow', op: 'phase', runId: 'r1', phases: ['a', 'b'] }));
  wr.observe(wf('s1', T0 + 10, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'started', phase: 'a', agentId: 'x' } }));
  wr.observe(wf('s1', T0 + 20, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'result', phase: 'a', agentId: 'x' } }));
  wr.observe(wf('s1', T0 + 30, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'started', phase: 'a', agentId: 'x' } }));
  wr.observe(wf('s1', T0 + 40, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'result', phase: 'a', agentId: 'x' } }));
  let [run] = wr.list();
  assert.equal(run.done, false);
  assert.equal(run.retries, 1);
  assert.equal(run.reworkCount, 0, 'same phase starting again is a retry, not rework');
  const [first] = run.phaseTimeline;
  assert.equal(first.status, 'in_progress');
  assert.equal(first.endedAt, null);
  assert.equal(first.durationMs, 30);
  assert.equal(first.agentMs, 10, 'restarted agent segment starts at retry ts');
  assert.equal(run.phaseTimeline[1].status, 'pending');

  // Finishing marks last started phase completed and ends it at the finish time.
  wr.observe(wf('s1', T0 + 100, { source: 'workflow', op: 'finish', runId: 'r1' }));
  [run] = wr.list();
  assert.equal(run.phaseTimeline[0].status, 'completed');
  assert.equal(run.phaseTimeline[0].endedAt, T0 + 100);
  assert.equal(run.phaseTimeline[0].durationMs, 90);
});

test('phaseEconomics allocates usage to active phase intervals; unpriced stays null; boundaries respected', () => {
  const wr = createWorkflowRuns();
  wr.observe(wf('s1', T0, { source: 'workflow', op: 'phase', runId: 'r1', phases: ['Plan', 'Build', 'Verify'] }));
  wr.observe(wf('s1', T0 + 100, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'started', phase: 'Plan', agentId: 'a1' } }));
  wr.observe(wf('s1', T0 + 450, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'result', phase: 'Plan', agentId: 'a1' } }));
  wr.observe(wf('s1', T0 + 500, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'started', phase: 'Build', agentId: 'b1' } }));
  wr.observe(wf('s1', T0 + 650, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'result', phase: 'Build', agentId: 'b1' } }));
  wr.observe(wf('s1', T0 + 700, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'started', phase: 'Verify', agentId: 'v1' } }));
  wr.observe(wf('s1', T0 + 900, { source: 'workflow', op: 'finish', runId: 'r1' }));
  const [run] = wr.list();
  const usage = [
    { ts: T0 - 50, apiEquivalentUsd: 9, billedUsd: 9, basis: 'billed', tokens: { in: 1 } }, // before run start
    { ts: T0 + 50, apiEquivalentUsd: 8, billedUsd: 8, basis: 'billed', tokens: { in: 1 } }, // after run start, before first phase
    { ts: T0 + 100, apiEquivalentUsd: 0.5, billedUsd: null, basis: 'notional', tokens: { in: 100, out: 50, cacheRead: 10, cacheWrite: 5 } }, // Plan start boundary, priced
    { ts: T0 + 499, apiEquivalentUsd: null, billedUsd: null, basis: 'unpriced', tokens: { in: 10, out: 5 } }, // Plan unpriced
    { ts: T0 + 500, apiEquivalentUsd: 1.25, billedUsd: 1.0, basis: 'billed', tokens: { total: 200 } }, // Build start boundary
    { ts: T0 + 650, apiEquivalentUsd: 0.25, billedUsd: null, basis: 'notional', tokens: { in: 1000 } }, // Build
    { ts: T0 + 700, apiEquivalentUsd: null, billedUsd: null, basis: 'unpriced', tokens: { in: 7 } }, // Verify start, unpriced-only
    { ts: T0 + 900, apiEquivalentUsd: null, billedUsd: null, basis: 'unpriced', tokens: { in: 3 } }, // end boundary belongs to last phase
    { ts: T0 + 901, apiEquivalentUsd: 99, billedUsd: 99, basis: 'billed', tokens: { in: 999 } }, // after run ended
  ];
  const snapshot = JSON.stringify({ run, usage });
  const out = phaseEconomics(run, usage);
  assert.equal(JSON.stringify({ run, usage }), snapshot, 'pure: inputs not mutated');
  assert.equal(out.totalDurationMs, 800);
  assert.equal(out.phases.length, 3);
  const [plan, build, verify] = out.phases;
  assert.deepEqual(
    { title: plan.title, startedAt: plan.startedAt, endedAt: plan.endedAt, durationMs: plan.durationMs },
    { title: 'Plan', startedAt: T0 + 100, endedAt: T0 + 500, durationMs: 400 },
  );
  assert.equal(plan.apiEquivalentUsd, 0.5);
  assert.equal(plan.billedUsd, null, 'no billed value known -> null, not 0');
  assert.equal(plan.calls, 2);
  assert.equal(plan.tokensTotal, 180);
  assert.equal(plan.pricedCalls, 1);
  assert.equal(plan.unpricedCalls, 1);
  assert.equal(plan.agents, 1);

  assert.equal(build.title, 'Build');
  assert.equal(build.startedAt, T0 + 500);
  assert.equal(build.endedAt, T0 + 700);
  assert.equal(build.durationMs, 200);
  assert.equal(build.apiEquivalentUsd, 1.5);
  assert.equal(build.billedUsd, 1);
  assert.equal(build.calls, 2);
  assert.equal(build.tokensTotal, 1200);
  assert.equal(build.pricedCalls, 2);
  assert.equal(build.unpricedCalls, 0);
  assert.equal(build.agents, 1);

  assert.equal(verify.title, 'Verify');
  assert.equal(verify.startedAt, T0 + 700);
  assert.equal(verify.endedAt, T0 + 900);
  assert.equal(verify.durationMs, 200);
  assert.equal(verify.apiEquivalentUsd, null, 'unpriced-only phase never reports $0');
  assert.equal(verify.billedUsd, null);
  assert.equal(verify.calls, 2, 'boundary at endedAt counts, ts > endedAt is ignored');
  assert.equal(verify.tokensTotal, 10);
  assert.equal(verify.pricedCalls, 0);
  assert.equal(verify.unpricedCalls, 2);
  assert.equal(verify.agents, 1);
  for (const p of out.phases) {
    assert.deepEqual(Object.keys(p), [
      'title', 'startedAt', 'endedAt', 'durationMs', 'apiEquivalentUsd', 'billedUsd',
      'calls', 'tokensTotal', 'pricedCalls', 'unpricedCalls', 'agents',
    ]);
  }
});

test('phaseEconomics: live run accepts usage after lastTs into last phase; empty/malformed input safe', () => {
  const wr = createWorkflowRuns();
  wr.observe(wf('s1', T0, { source: 'workflow', op: 'phase', runId: 'r1', phases: ['Only'] }));
  wr.observe(wf('s1', T0 + 100, { source: 'workflow', op: 'phase', runId: 'r1', journal: { type: 'started', phase: 'Only' } }));
  const [live] = wr.list();
  const out = phaseEconomics(live, [{ ts: T0 + 500, apiEquivalentUsd: 2, billedUsd: null, basis: 'notional', tokens: { in: 5 } }]);
  assert.equal(out.phases.length, 1);
  assert.equal(out.phases[0].endedAt, null);
  assert.equal(out.phases[0].calls, 1, 'usage after lastTs on a live run belongs to the last phase');
  assert.equal(out.phases[0].apiEquivalentUsd, 2);

  // No starts: empty, even when usage exists.
  assert.deepEqual(phaseEconomics({ phases: ['a'], startedAt: T0 }, [{ ts: T0 + 5, apiEquivalentUsd: 1 }]), { phases: [], totalDurationMs: 0 });
  assert.deepEqual(phaseEconomics(null, []), { phases: [], totalDurationMs: 0 });
  assert.deepEqual(phaseEconomics({}, []), { phases: [], totalDurationMs: 0 });
  assert.deepEqual(phaseEconomics(42), { phases: [], totalDurationMs: 0 });

  // No usage: phase timings still returned with null costs and zero counts.
  const empty = phaseEconomics(live, []);
  assert.equal(empty.phases[0].calls, 0);
  assert.equal(empty.phases[0].apiEquivalentUsd, null);
  assert.equal(empty.phases[0].billedUsd, null);
  assert.equal(empty.phases[0].tokensTotal, 0);

  // Malformed usage/run entries never throw and never produce NaN/Infinity.
  const malformed = phaseEconomics(live, [
    null, 7, 'x', { ts: NaN }, { ts: T0 + 200, tokens: 'bad', apiEquivalentUsd: 'nope' },
    { ts: T0 + 210, tokens: { in: -5, out: Infinity, cacheRead: 3 }, apiEquivalentUsd: -1, billedUsd: -2, basis: 'billed' },
    { ts: T0 + 220, tokens: { in: 1e300, out: 1e300 }, apiEquivalentUsd: 1e300, billedUsd: 1e300, basis: 'notional' },
  ]);
  for (const p of malformed.phases) {
    for (const k of ['startedAt', 'durationMs', 'calls', 'tokensTotal', 'pricedCalls', 'unpricedCalls', 'agents']) {
      assert.ok(Number.isFinite(p[k]), `${k} finite`);
    }
  }
  assert.doesNotThrow(() => phaseEconomics({ phases: [{ title: 'x', startedAt: 5 }], agents: 'nope' }, 'nope'));
});

test('phaseEconomics falls back to API-shaped run with derived phases and agents', () => {
  const apiRun = {
    startedAt: T0,
    lastTs: T0 + 900,
    endedAt: T0 + 900,
    done: true,
    phases: [
      { title: 'Plan', status: 'completed', startedAt: T0 + 100 },
      { title: 'Build', status: 'completed', startedAt: T0 + 500 },
      { title: 'Later', status: 'pending', startedAt: null },
    ],
    agents: [{ label: 'x', phase: 'Plan', active: false, startedAt: T0 + 100, resultAt: T0 + 200 }],
  };
  const out = phaseEconomics(apiRun, [
    { ts: T0 + 200, apiEquivalentUsd: 0.25, billedUsd: null, basis: 'notional', tokens: { in: 10, out: 5 } },
    { ts: T0 + 600, apiEquivalentUsd: null, billedUsd: null, basis: 'unpriced', tokens: { in: 4 } },
  ]);
  assert.equal(out.phases.length, 2, 'pending phase omitted from economics');
  assert.equal(out.phases[0].title, 'Plan');
  assert.equal(out.phases[0].endedAt, T0 + 500);
  assert.equal(out.phases[0].agents, 1);
  assert.equal(out.phases[0].apiEquivalentUsd, 0.25);
  assert.equal(out.phases[1].title, 'Build');
  assert.equal(out.phases[1].apiEquivalentUsd, null);
  assert.equal(out.phases[1].unpricedCalls, 1);
  assert.equal(out.totalDurationMs, 800);
});
