// safe.spawnedHarnesses plus the adapter events that feed spawn adoption, pending tools, exit markers and
// Codex rate limits. Records are synthetic and shaped like the real formats (keys only).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnedHarnesses } from '../src/adapters/safe.js';
import claude from '../src/adapters/claude.js';
import omp from '../src/adapters/omp.js';
import codex from '../src/adapters/codex.js';

const recs = (objs) => objs.map((obj, i) => ({ obj, offset: i * 100 }));
const ts = (s) => new Date(Date.UTC(2026, 0, 15, 10, 0, s)).toISOString();

test('spawnedHarnesses: agent CLIs in command position, one entry per invocation', () => {
  const cases = [
    ['omp -p "summarise the repo"', ['omp']],
    ['cd /work/x && timeout 200 omp -p "a"', ['omp']],
    ['echo hi | claude -p "x"', ['claude']],
    ['/opt/tools/bin/codex exec "fix it"', ['codex']],
    ['for i in 1 2; do omp -p "x $i"; done', ['omp']],
    ['out=$(agy -p hi)', ['agy']],
    ['nohup env A=1 gemini -p q &', ['gemini']],
    ['omp -p a; omp -p b && codex exec c', ['omp', 'omp', 'codex']],
    ['x=`vibe --prompt hi`', ['vibe']],
  ];
  for (const [cmd, want] of cases) assert.deepEqual(spawnedHarnesses(cmd), want, cmd);
});

test('spawnedHarnesses: housekeeping calls, quoted mentions and look-alikes are not runs', () => {
  for (const cmd of ['omp -p --no-session "x"', 'time omp -p --no-session --max-time 180 "y"', 'codex exec --ephemeral "z"', 'omp --version', 'claude mcp list', 'codex login', 'gemini --help', 'pgrep -f "omp -p"', 'ompx -p', 'git commit -m done', 'ls ~/.omp', 'omp', '', null, 42]) {
    assert.deepEqual(spawnedHarnesses(cmd), [], String(cmd));
  }
  assert.ok(spawnedHarnesses(Array.from({ length: 20 }, () => 'omp -p x').join('; ')).length <= 8, 'bounded');
  assert.doesNotThrow(() => spawnedHarnesses('a'.repeat(100_000)));
});

test('claude: a Bash tool call that starts an agent CLI emits a spawn event; tool results and progress are events too', () => {
  const ref = { adapterId: 'claude', path: '/x/s.jsonl', kind: 'jsonl', sessionHint: 'S1' };
  const ev = claude.parse(ref, recs([
    { type: 'assistant', timestamp: ts(1), uuid: 'u1', cwd: '/work/p', message: { id: 'm1', model: 'claude-sonnet-4-5', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'omp -p "review"' } }], usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: 'progress', timestamp: ts(2), uuid: 'u2', data: { type: 'hook_progress' } },
    { type: 'progress', timestamp: ts(3), uuid: 'u3', data: { type: 'bash_progress' } },
    { type: 'user', timestamp: ts(4), uuid: 'u4', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'done' }] } },
  ]), { fileState: {} });
  const spawn = ev.filter((e) => e.type === 'spawn');
  assert.deepEqual(spawn.map((e) => e.spawn), [{ harness: 'omp' }]);
  assert.equal(spawn[0].sessionId, 'S1');
  const prog = ev.filter((e) => e.type === 'progress');
  assert.deepEqual(prog.map((e) => !!e.toolStarted), [false, true, false], 'hook progress runs before approval: not a start');
  assert.equal(ev.filter((e) => e.type === 'message').length, 0, 'tool results are not shown as user messages');
  assert.equal(new Set(ev.map((e) => e.key)).size, ev.length, 'keys unique');
});

test('omp: shell spawn, tool_execution_start, toolResult and session_exit become spawn/progress/exit events', () => {
  const ref = { adapterId: 'omp', path: '/x/omp.jsonl', kind: 'jsonl', sessionHint: 'O1' };
  const ev = omp.parse(ref, recs([
    { type: 'session', id: 'a0', timestamp: ts(0), cwd: '/work/p' },
    { type: 'message', id: 'a1', timestamp: ts(1), message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'codex exec "x"' } }] } },
    { type: 'custom', id: 'a2', customType: 'tool_execution_start', timestamp: ts(2), data: { toolCallId: 'c1', toolName: 'bash' } },
    { type: 'message', id: 'a3', timestamp: ts(3), message: { role: 'toolResult', content: [{ type: 'text', text: 'ok' }] } },
    { type: 'custom', id: 'a4', customType: 'session_exit', timestamp: ts(4), data: { reason: 'dispose' } },
  ]), { fileState: {} });
  assert.deepEqual(ev.filter((e) => e.type === 'spawn').map((e) => e.spawn.harness), ['codex']);
  assert.deepEqual(ev.filter((e) => e.type === 'progress').map((e) => !!e.toolStarted), [true, false]);
  assert.equal(ev.filter((e) => e.type === 'exit').length, 1);
});

test('codex: token_count.rate_limits becomes a limits event with plain numbers only', () => {
  const ref = { adapterId: 'codex', path: '/x/rollout.jsonl', kind: 'jsonl', sessionHint: 'X1' };
  const resetS = Math.floor(Date.UTC(2026, 0, 15, 15) / 1000);
  const ev = codex.parse(ref, recs([
    { timestamp: ts(1), type: 'session_meta', payload: { id: 'X1', cwd: '/work/p', timestamp: ts(1) } },
    { timestamp: ts(2), type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: { limit_id: 'codex', primary: { used_percent: 12.5, window_minutes: 300, resets_at: resetS }, secondary: { used_percent: 40, window_minutes: 10080, resets_at: resetS + 86400 }, credits: { balance: null }, plan_type: 'plus' } } },
    { timestamp: ts(3), type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 10, output_tokens: 2 }, total_token_usage: { total_tokens: 12 } }, rate_limits: { primary: { used_percent: 'x' } } } },
  ]), { fileState: {} });
  const l = ev.filter((e) => e.type === 'limits');
  assert.equal(l.length, 1, 'malformed readings are dropped');
  assert.deepEqual(l[0].limits, {
    provider: 'codex', planType: 'plus',
    primary: { usedPct: 12.5, windowMinutes: 300, resetsAt: resetS * 1000 },
    secondary: { usedPct: 40, windowMinutes: 10080, resetsAt: (resetS + 86400) * 1000 },
  });
  assert.equal(ev.filter((e) => e.type === 'usage').length, 1, 'usage from token_count still counted');
});
