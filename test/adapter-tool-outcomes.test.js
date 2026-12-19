// Adapter tool_result events: additive normalized outcomes for claude, omp and codex.
// Pure parser tests with synthetic records; existing tool/progress/tool_error behavior stays intact.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import claude from '../src/adapters/claude.js';
import omp from '../src/adapters/omp.js';
import codex from '../src/adapters/codex.js';
import { claudeToolResult, codexLine, T0 } from './fixtures/make.js';

const iso = (ms) => new Date(ms).toISOString();
const recs = (objs) => objs.map((obj, i) => ({ obj, offset: i * 100 }));
const keysOf = (events) => events.map((e) => e.key);

function claudeMultiResult(sid, ts) {
  return {
    type: 'user', uuid: 'tr_multi', sessionId: sid, cwd: '/home/demo/proj', timestamp: iso(ts),
    message: {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'tu_ok', content: 'fine' },
        { type: 'tool_result', tool_use_id: 'tu_bad', content: 'boom', is_error: true },
      ],
    },
  };
}

test('claude: every tool_result block emits one additive tool_result event; tool_error/keys stay stable', () => {
  const sid = 'cs-out';
  const objects = [
    claudeToolResult({ sid, ts: T0 + 100, toolId: 'tu_ok', text: 'ok' }),
    claudeToolResult({ sid, ts: T0 + 200, toolId: 'tu_bad', text: 'boom', isError: true }),
    claudeMultiResult(sid, T0 + 300),
  ];
  const out = claude.parse({ sessionHint: sid }, recs(objects), { now: T0 + 1000, fileState: {} });
  const results = out.filter((e) => e.type === 'tool_result');
  assert.equal(results.length, 4, 'one per tool_result block');
  assert.deepEqual(results.map((e) => [e.callId, e.ok]), [
    ['tu_ok', true],
    ['tu_bad', false],
    ['tu_ok', true],
    ['tu_bad', false],
  ]);
  for (const e of results) {
    assert.equal(e.harness, 'claude');
    assert.equal(e.sessionId, sid);
    assert.equal(typeof e.ts, 'number');
    assert.equal(typeof e.key, 'string');
  }
  assert.equal(new Set(keysOf(out)).size, out.length, 'all event keys remain unique');
  assert.equal(out.filter((e) => e.type === 'progress').length, 4, 'existing progress events preserved');
  const errs = out.filter((e) => e.type === 'tool_error');
  assert.equal(errs.length, 2, 'existing tool_error events preserved');
  assert.deepEqual(errs.map((e) => e.callId), ['tu_bad', 'tu_bad']);

  const again = claude.parse({ sessionHint: sid }, recs(objects), { now: T0 + 2000, fileState: {} });
  assert.deepEqual(keysOf(again), keysOf(out), 'rescanning yields stable keys');
});

test('omp: every toolResult message emits additive tool_result; tool_error preserved', () => {
  const sid = 'omp-out';
  const objects = [
    { type: 'session', id: sid, timestamp: iso(T0), cwd: '/home/demo/omp' },
    { type: 'message', id: 'm1', timestamp: iso(T0 + 100), message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tc1', name: 'Bash', arguments: { command: 'npm test' } }] } },
    { type: 'message', id: 'm2', timestamp: iso(T0 + 200), message: { role: 'toolResult', toolCallId: 'tc1', toolName: 'Bash', content: [{ type: 'text', text: 'ok' }] } },
    { type: 'message', id: 'm3', timestamp: iso(T0 + 300), message: { role: 'toolResult', toolCallId: 'tc2', toolName: 'Bash', isError: true, content: [{ type: 'text', text: 'boom' }] } },
    { type: 'message', id: 'm4', timestamp: iso(T0 + 400), message: { role: 'toolResult', content: [{ type: 'text', text: 'no id' }] } },
  ];
  const out = omp.parse({ adapterId: 'omp', sessionHint: sid }, recs(objects), { now: T0 + 1000, fileState: {} });
  const results = out.filter((e) => e.type === 'tool_result');
  assert.equal(results.length, 3);
  assert.deepEqual(results.map((e) => [e.callId, e.ok]), [
    ['tc1', true],
    ['tc2', false],
    [null, true],
  ]);
  for (const e of results) {
    assert.equal(e.harness, 'omp');
    assert.equal(e.sessionId, sid);
    assert.equal(typeof e.key, 'string');
  }
  assert.equal(new Set(keysOf(out)).size, out.length);
  assert.equal(out.filter((e) => e.type === 'progress').length, 3, 'existing progress events preserved');
  const errs = out.filter((e) => e.type === 'tool_error');
  assert.equal(errs.length, 1);
  assert.equal(errs[0].callId, 'tc2');

  const again = omp.parse({ adapterId: 'omp', sessionHint: sid }, recs(objects), { now: T0 + 2000, fileState: {} });
  assert.deepEqual(keysOf(again), keysOf(out));
});

test('codex: output events emit tool_result using existing failure/exit-code detection', () => {
  const sid = 'cx-out';
  const objects = [
    codexLine('session_meta', { id: sid, cwd: '/w/cx' }, T0, 0),
    codexLine('response_item', { type: 'function_call_output', call_id: 'c_ok', output: JSON.stringify({ output: 'ok', metadata: { exit_code: 0 } }) }, T0 + 100, 1),
    codexLine('response_item', { type: 'function_call_output', call_id: 'c_exit', output: JSON.stringify({ output: 'nope', metadata: { exit_code: 2 } }) }, T0 + 200, 2),
    codexLine('response_item', { type: 'custom_tool_call_output', call_id: 'c_success_false', success: false, output: 'failed' }, T0 + 300, 3),
    codexLine('response_item', { type: 'custom_tool_call_output', call_id: 'c_text', output: 'command exited with code 3' }, T0 + 400, 4),
  ];
  const out = codex.parse({ sessionHint: sid }, recs(objects), { now: T0 + 1000, fileState: {} });
  const results = out.filter((e) => e.type === 'tool_result');
  assert.equal(results.length, 4);
  assert.deepEqual(results.map((e) => [e.callId, e.ok]), [
    ['c_ok', true],
    ['c_exit', false],
    ['c_success_false', false],
    ['c_text', false],
  ]);
  for (const e of results) {
    assert.equal(e.harness, 'codex');
    assert.equal(e.sessionId, sid);
    assert.equal(typeof e.key, 'string');
  }
  assert.equal(new Set(keysOf(out)).size, out.length);
  assert.equal(out.filter((e) => e.type === 'progress').length, 4, 'existing progress events preserved');
  const errs = out.filter((e) => e.type === 'tool_error');
  assert.deepEqual(errs.map((e) => e.callId), ['c_exit', 'c_success_false', 'c_text']);

  const again = codex.parse({ sessionHint: sid }, recs(objects), { now: T0 + 2000, fileState: {} });
  assert.deepEqual(keysOf(again), keysOf(out));
});
