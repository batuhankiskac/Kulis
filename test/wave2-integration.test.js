// Integration checks for the wave-2 features: demo endpoints, hidden-project event filtering and Curtain masks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCurtain } from '../web/lib/curtain.js';

test('Curtain masks names and text in the new payloads', () => {
  const c = createCurtain();
  const today = c.maskToday({
    events: [{ type: 'session_started', project: 'secret-proj', title: 'secret title', sessionId: 'sid1' }],
    top: { project: 'secret-proj', model: 'model-a', harness: 'claude' },
  });
  assert.ok(!JSON.stringify(today).includes('secret-proj'));
  assert.ok(!JSON.stringify(today).includes('secret title'));

  const commits = c.maskCommits({ projects: [{ key: 'secret-proj#123456', name: 'secret-proj', branch: 'secret-branch', commits: [{ sha: 'a'.repeat(40), short: 'aaaaaaa', message: 'secret commit message', ref: 'secret-branch' }] }] });
  const ctext = JSON.stringify(commits);
  for (const leak of ['secret-proj', 'secret-branch', 'secret commit message']) assert.ok(!ctext.includes(leak), `commits leaked ${leak}`);

  const tests = c.maskTests({ projects: [{ project: 'secret-proj', lastTest: { kind: 'test', command: 'npm test -- secret', ok: true }, timeline: [{ command: 'pytest secret' }] }] });
  const ttext = JSON.stringify(tests);
  assert.ok(!ttext.includes('secret-proj') && !ttext.includes('secret'));

  const waste = c.maskWaste({ rows: { byProject: [{ name: 'secret-proj' }] }, stuck: { sessions: [] } });
  assert.ok(!JSON.stringify(waste).includes('secret-proj'));

  const tools = c.maskTools({ tools: [{ name: 'mcp__secret__query', mcp: 'secret' }], mcp: [{ server: 'secret' }] });
  const too = JSON.stringify(tools);
  assert.ok(!too.includes('secret'));

  const runs = c.maskRuns({ runs: [{ key: 'k', label: 'secret agent', phases: [{ title: 'secret phase', status: 'completed' }], phaseEconomics: { phases: [{ title: 'secret phase', durationMs: 1 }] } }] });
  assert.ok(!JSON.stringify(runs).includes('secret phase'));
});
