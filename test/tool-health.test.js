// core/tool-health.js: classification, key/call dedupe, latency quantiles, error fallback,
// malformed input, caps and privacy (no summaries/paths in snapshots).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyTool, createToolHealth } from '../src/core/tool-health.js';

const tool = (key, name, ts, callId, extra = {}) => ({
  type: 'tool', key, sessionId: 's1', callId, ts, tool: { name, ...(extra.tool || {}) }, ...extra.ev,
});
const result = (key, ts, callId, ok, extra = {}) => ({
  type: 'tool_result', key, sessionId: 's1', callId, ts, ok, ...extra,
});
const errorEv = (key, ts, callId) => ({ type: 'tool_error', key, sessionId: 's1', callId, ts });
const json = (v) => JSON.stringify(v);

test('classifyTool parses mcp__server__tool and clips malformed names', () => {
  assert.deepEqual(classifyTool('Bash'), { name: 'Bash', mcp: null });
  assert.deepEqual(classifyTool('mcp__github__create_issue'), { name: 'mcp__github__create_issue', mcp: 'github' });
  assert.deepEqual(classifyTool(' mcp__my_server__do__thing '), { name: 'mcp__my_server__do__thing', mcp: 'my_server' });
  assert.deepEqual(classifyTool('mcp__server__'), { name: 'mcp__server__', mcp: null });
  assert.deepEqual(classifyTool('mcp____tool'), { name: 'mcp____tool', mcp: null });
  assert.deepEqual(classifyTool(null), { name: '', mcp: null });
  assert.deepEqual(classifyTool(42), { name: '', mcp: null });
  const longName = `mcp__${'s'.repeat(200)}__${'t'.repeat(200)}`;
  const c = classifyTool(longName);
  assert.equal(c.name.length, 120);
  assert.equal(c.mcp.length, 80);
});

test('identity and key dedupe: calls/results count once per key; callId pairs outcome and duration', () => {
  const th = createToolHealth({ now: () => 9999 });
  th.observe(tool('k1', 'Bash', 1000, 'c1'));
  th.observe(tool('k1', 'Bash', 1000, 'c1')); // duplicate key
  th.observe(result('r1', 1100, 'c1', true));
  th.observe(result('r1', 1100, 'c1', true)); // duplicate result key
  th.observe(tool('k2', 'Bash', 1200, 'c2'));
  th.observe(result('r2', 1600, 'c2', false));
  th.observe(tool('k3', 'Read', 1300, 'c3'));
  th.observe(result('r3', 1500, 'c3', true));

  const s = th.snapshot(5000);
  assert.equal(s.generatedAt, 5000);
  assert.equal(s.totals.calls, 3);
  assert.equal(s.totals.errors, 1);
  assert.equal(s.totals.latencySamples, 3);
  const bash = s.tools.find((t) => t.name === 'Bash');
  assert.deepEqual(bash, {
    name: 'Bash',
    mcp: null,
    calls: 2,
    errors: 1,
    errorRate: 0.5,
    p50Ms: 100,
    p95Ms: 400,
    latencySamples: 2,
    lastTs: 1600,
    lastErrorAt: 1600,
  });
  const read = s.tools.find((t) => t.name === 'Read');
  assert.equal(read.calls, 1);
  assert.equal(read.errorRate, 0);
  assert.equal(read.p50Ms, 200);
  assert.equal(read.p95Ms, 200);
  assert.equal(read.lastErrorAt, null);
  // Sorted calls desc then name.
  assert.deepEqual(s.tools.map((t) => t.name), ['Bash', 'Read']);
  assert.equal(s.mcp.length, 0);
  // Fresh snapshot default generatedAt follows now().
  const th2 = createToolHealth({ now: () => 7777 });
  assert.equal(th2.snapshot().generatedAt, 7777);
});

test('p50/p95 use observed latency samples only and ignore absurd durations', () => {
  const th = createToolHealth();
  const samples = [100, 200, 300, 400];
  samples.forEach((d, i) => {
    th.observe(tool(`t${i}`, 'Bash', 1000 + i * 1000, `c${i}`));
    th.observe(result(`r${i}`, 1000 + i * 1000 + d, `c${i}`, true));
  });
  // Too-long latency (>24h) is ignored; negative delta clamps to 0.
  th.observe(tool('t-long', 'Bash', 1000, 'c-long'));
  th.observe(result('r-long', 1000 + 25 * 3600_000, 'c-long', true));
  th.observe(tool('t-neg', 'Bash', 2000, 'c-neg'));
  th.observe(result('r-neg', 1500, 'c-neg', true));
  const row = th.snapshot().tools.find((t) => t.name === 'Bash');
  assert.equal(row.latencySamples, 5);
  assert.equal(row.p50Ms, 200);
  assert.equal(row.p95Ms, 400);
});

test('MCP rollup aggregates server tools, calls, errors, latency and last times', () => {
  const th = createToolHealth();
  th.observe(tool('k1', 'mcp__github__list_issues', 1000, 'c1'));
  th.observe(result('r1', 1100, 'c1', true));
  th.observe(tool('k2', 'mcp__github__create_issue', 1200, 'c2'));
  th.observe(result('r2', 1500, 'c2', false));
  th.observe(tool('k3', 'mcp__slack__post', 1300, 'c3'));
  th.observe(result('r3', 1400, 'c3', true));
  th.observe(tool('k4', 'mcp__slack__post', 1600, 'c4'));
  th.observe(result('r4', 1700, 'c4', true));
  const s = th.snapshot();
  assert.deepEqual(s.mcp.map((m) => m.server), ['github', 'slack']);
  const github = s.mcp.find((m) => m.server === 'github');
  assert.equal(github.tools, 2);
  assert.equal(github.calls, 2);
  assert.equal(github.errors, 1);
  assert.equal(github.errorRate, 0.5);
  assert.equal(github.latencySamples, 2);
  assert.equal(github.p50Ms, 100);
  assert.equal(github.p95Ms, 300);
  assert.equal(github.lastTs, 1500);
  assert.equal(github.lastErrorAt, 1500);
  const slack = s.mcp.find((m) => m.server === 'slack');
  assert.equal(slack.tools, 1);
  assert.equal(slack.calls, 2);
  assert.equal(slack.latencySamples, 2);
  assert.equal(slack.p50Ms, 100);
  assert.equal(slack.p95Ms, 100);
  const tools = s.tools.find((t) => t.name === 'mcp__github__create_issue');
  assert.equal(tools.mcp, 'github');
});

test('tool_error is fallback only: no double count with tool_result and result is authoritative', () => {
  const th = createToolHealth();
  // 1) tool_error + failed result -> one error.
  th.observe(tool('a1', 'Bash', 100, 'c1'));
  th.observe(errorEv('a2', 150, 'c1'));
  th.observe(result('a3', 200, 'c1', false));
  // 2) successful result then tool_error -> error ignored.
  th.observe(tool('b1', 'Bash', 300, 'c2'));
  th.observe(result('b2', 400, 'c2', true));
  th.observe(errorEv('b3', 450, 'c2'));
  // 3) tool_error then successful result -> provisional error rolled back.
  th.observe(tool('c1', 'Bash', 500, 'c3'));
  th.observe(errorEv('c2', 550, 'c3'));
  th.observe(result('c3', 600, 'c3', true));
  let row = th.snapshot().tools.find((t) => t.name === 'Bash');
  assert.equal(row.calls, 3);
  assert.equal(row.errors, 1);
  assert.equal(row.errorRate, 1 / 3);
  assert.equal(row.lastErrorAt, 150);
  assert.equal(row.latencySamples, 3);

  // 4) tool_error alone counts the error while the result is still pending.
  th.observe(tool('d1', 'Bash', 700, 'c4'));
  th.observe(errorEv('d2', 750, 'c4'));
  row = th.snapshot().tools.find((t) => t.name === 'Bash');
  assert.equal(row.calls, 4);
  assert.equal(row.errors, 2);
  assert.equal(row.lastErrorAt, 750);
  // A non-matching callId never increments.
  th.observe(errorEv('d3', 760, 'c-missing'));
  assert.equal(th.snapshot().tools.find((t) => t.name === 'Bash').errors, 2);
});

test('malformed input never throws and yields JSON-safe bounded snapshots', () => {
  const th = createToolHealth({ now: () => 1234 });
  const bad = [
    null, undefined, 42, 'x', [], {},
    { type: 'unknown', key: 'u1' },
    { type: 'tool', key: 'm1' },
    { type: 'tool', key: 'm2', tool: null },
    { type: 'tool', key: 'm3', tool: { name: 42 } },
    { type: 'tool', key: 'm4', tool: { name: 'Bash' }, ts: 'nope', callId: 5 },
    { type: 'tool_result', key: 'm5', sessionId: {}, callId: null, ts: NaN, ok: 'x' },
    { type: 'tool_error', key: 'm6', callId: 7 },
    { type: 'tool', key: {}, tool: { name: 'X' }, ts: 1 },
  ];
  for (const ev of bad) assert.doesNotThrow(() => th.observe(ev));
  assert.equal(th.snapshot().tools.length, 2); // Bash (invalid ts, still a call) and X, no crashes
  assert.doesNotThrow(() => th.observe(tool('r1', 'Bash', 10, 'c')));
  assert.doesNotThrow(() => th.observe(result('r2', 20, 'c', true, { sessionId: null }))); // no pending match
  const s = th.snapshot('not-a-number');
  assert.equal(s.generatedAt, 1234);
  assert.doesNotThrow(() => JSON.stringify(s));
  assert.deepEqual(Object.keys(s).sort(), ['generatedAt', 'mcp', 'tools', 'totals']);
});

test('caps bound tools, mcp rows, pending calls and seen keys', () => {
  const th = createToolHealth({ maxTools: 2, maxMcp: 1, maxPending: 1, maxSeen: 1 });
  th.observe(tool('k1', 'A', 100, 'c1'));
  th.observe(tool('k1', 'A', 100, 'c1')); // duplicate ignored while seen
  th.observe(tool('k2', 'B', 200, 'c2'));
  th.observe(tool('k3', 'C', 300, 'c3')); // evicts A (maxTools 2)
  th.observe(tool('k1', 'A', 400, 'c4')); // k1 was evicted from seen (maxSeen 1), re-counts A
  const s = th.snapshot();
  assert.equal(s.tools.length, 2);
  assert.ok(s.tools.every((t) => t.name !== 'A' || t.calls === 1));
  assert.ok(s.tools.some((t) => t.name === 'C'));
  // maxPending 1 keeps only the latest pending call.
  const th2 = createToolHealth({ maxPending: 1 });
  th2.observe(tool('p1', 'Bash', 100, 'c1'));
  th2.observe(tool('p2', 'Bash', 200, 'c2')); // evicts c1 pending
  th2.observe(result('p3', 300, 'c1', true)); // unmatched -> no latency
  th2.observe(result('p4', 350, 'c2', true)); // matches -> 150ms
  const row = th2.snapshot().tools.find((t) => t.name === 'Bash');
  assert.equal(row.calls, 2);
  assert.equal(row.latencySamples, 1);
  assert.equal(row.p50Ms, 150);
  // maxMcp 1 keeps only the busiest server.
  const th3 = createToolHealth({ maxMcp: 1 });
  th3.observe(tool('s1', 'mcp__one__a', 10, 'c1'));
  th3.observe(tool('s2', 'mcp__two__b', 20, 'c2'));
  th3.observe(tool('s3', 'mcp__two__c', 30, 'c3'));
  const mcp = th3.snapshot().mcp;
  assert.equal(mcp.length, 1);
  assert.equal(mcp[0].server, 'two');
  assert.equal(mcp[0].tools, 2);
});

test('snapshots never contain tool summaries, arguments, paths or raw event fields', () => {
  const th = createToolHealth();
  th.observe({
    type: 'tool', key: 'p1', sessionId: 's1', callId: 'c1', ts: 100,
    tool: { name: 'Bash', summary: 'cat /private/secret-file.txt --token=hunter2', files: ['/private/secret-file.txt'] },
    cwd: '/private/project', input: { command: 'hunter2' },
  });
  th.observe(result('p2', 200, 'c1', true, { raw: 'should not copy' }));
  const s = th.snapshot();
  const text = json(s);
  for (const secret of ['secret-file', 'hunter2', '/private/project', 'should not copy']) {
    assert.equal(text.includes(secret), false, `snapshot leaked ${secret}`);
  }
  assert.equal(s.tools[0].name, 'Bash');
});
