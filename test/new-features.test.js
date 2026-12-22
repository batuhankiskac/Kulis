// Integration checks for the new Kulis features: demo API endpoints, budget config wiring and the Curtain runs masker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCurtain } from '../web/lib/curtain.js';

test('curtain masks workflow runs: labels, titles, projects, phases and agent labels', () => {
  const c = createCurtain();
  const masked = c.maskRuns({
    runs: [{
      key: 'sess-secret|run-secret', sessionId: 'sess-secret', runId: 'run-secret',
      label: 'Claude Code · secret launch plan', title: 'secret launch plan', project: 'secret-project',
      model: 'claude-sonnet-4-5', current: 'Review secret plan', done: 0, durationMs: 12345,
      phases: [{ title: 'Implement secret plan', status: 'completed' }, { title: 'Review secret plan', status: 'in_progress' }],
      agents: [{ label: 'security-reviewer', phase: 'Review secret plan', active: true, startedAt: 1000, resultAt: null }],
      cost: { apiEquivalentUsd: 1.25, billedUsd: null, basis: 'notional' },
    }],
  });
  const text = JSON.stringify(masked);
  for (const leak of ['secret launch plan', 'secret-project', 'Review secret plan', 'Implement secret plan', 'security-reviewer', 'run-secret']) {
    assert.ok(!text.includes(leak), `leaked ${leak}`);
  }
  const r = masked.runs[0];
  assert.match(r.label, /^Agent \d+$/);
  assert.match(r.project, /^Project \d+$/);
  assert.equal(r.key, 'run');
  assert.equal(r.model, 'claude-sonnet-4-5');
  assert.equal(r.durationMs, 12345);
  assert.equal(r.cost.apiEquivalentUsd, 1.25);
  assert.match(r.phases[0].title, /^Phase \d+$/);
  assert.match(r.agents[0].label, /^Subagent \d+$/);
  assert.equal(r.agents[0].active, true);
  assert.deepEqual(c.maskRuns({ runs: null }), { runs: null }, 'malformed input stays safe');
});
