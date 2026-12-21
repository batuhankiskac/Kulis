/**
 * Adapter tool fields: tool.files / tool.sig, 'tool_error' events and branch hints (claude, codex, omp).
 * Pure parser tests with synthetic records; no I/O.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolSig, errorSig, filesFromToolInput, parseApplyPatchFiles } from '../src/adapters/kit.js';
import claude from '../src/adapters/claude.js';
import codex from '../src/adapters/codex.js';
import omp from '../src/adapters/omp.js';
import { claudeToolUse, claudeToolResult, codexLine as codexRec, T0 } from './fixtures/make.js';

const patchText = (files) => `*** Begin Patch\n${files.map((f) => `*** Update File: ${f}\n@@\n-a\n+b`).join('\n')}\n*** End Patch`;
const recs = (arr) => arr.map((obj, i) => ({ obj, offset: i * 10 }));

test('toolSig is deterministic and ignores key order, whitespace and ids', () => {
  assert.match(toolSig('Bash', { command: 'ls  -la', b: 1 }), /^[0-9a-f]{8}$/);
  assert.equal(toolSig('Bash', { b: 1, command: 'ls -la' }), toolSig('Bash', { command: 'ls   -la', b: 1, id: 'x1' }));
  assert.equal(toolSig('Bash', '{"command":"ls","a":1}'), toolSig('Bash', { a: 1, command: 'ls' }));
  assert.notEqual(toolSig('Bash', { command: 'ls' }), toolSig('Read', { command: 'ls' }));
  assert.notEqual(toolSig('Bash', { command: 'ls' }), toolSig('Bash', { command: 'pwd' }));
  assert.doesNotThrow(() => toolSig(undefined, undefined));
  const circ = {};
  circ.self = circ;
  assert.doesNotThrow(() => toolSig('x', circ));
});

test('errorSig groups the same error and masks volatile numbers', () => {
  assert.equal(errorSig('Bash', 'failed after 12345 ms'), errorSig('Bash', 'failed after  99999 ms'));
  assert.notEqual(errorSig('Bash', 'boom'), errorSig('Read', 'boom'));
  assert.doesNotThrow(() => errorSig(null, null));
});

test('filesFromToolInput resolves edit tools against cwd and never throws', () => {
  assert.deepEqual(filesFromToolInput('Edit', { file_path: 'src/a.js' }, '/w/p'), ['/w/p/src/a.js']);
  assert.deepEqual(filesFromToolInput('Write', { file_path: '/abs/x.txt' }, '/w/p'), ['/abs/x.txt']);
  assert.deepEqual(filesFromToolInput('NotebookEdit', { notebook_path: '/n.ipynb' }, null), ['/n.ipynb']);
  assert.deepEqual(filesFromToolInput('Read', { file_path: '/abs/x.txt' }, '/w'), []);
  assert.deepEqual(filesFromToolInput('Edit', { file_path: 'rel.js' }, undefined), []);
  assert.deepEqual(filesFromToolInput('Edit', null, '/w'), []);
  assert.deepEqual(filesFromToolInput('Edit', 'not json', '/w'), []);
  assert.deepEqual(filesFromToolInput('str_replace_based_edit', { path: 'a.js' }, '/w'), ['/w/a.js']);
});

test('parseApplyPatchFiles reads Update/Add/Delete/Move lines', () => {
  const t = '*** Begin Patch\n*** Update File: a.txt\n*** Add File: /x/b.txt\n*** Delete File: c.txt\n*** Move to: d.txt\n*** End Patch';
  assert.deepEqual(parseApplyPatchFiles(t, '/r'), ['/r/a.txt', '/x/b.txt', '/r/c.txt', '/r/d.txt']);
  assert.deepEqual(parseApplyPatchFiles(null, '/r'), []);
  assert.deepEqual(parseApplyPatchFiles(12, '/r'), []);
});

test('tool paths follow the session path style, not the host: a Windows cwd resolves relative paths', () => {
  // A Windows cwd used to be refused (it does not start with '/'), so relative edits and apply_patch files of Windows
  // sessions were dropped.
  assert.deepEqual(filesFromToolInput('Edit', { file_path: 'src\\a.js' }, 'C:\\proj'), ['C:\\proj\\src\\a.js']);
  assert.deepEqual(filesFromToolInput('Edit', { file_path: 'src/a.js' }, 'c:\\proj'), ['c:\\proj\\src\\a.js']);
  assert.deepEqual(filesFromToolInput('Write', { file_path: 'C:/x/../y.js' }, '/w'), ['C:\\y.js']);
  assert.deepEqual(filesFromToolInput('Edit', { file_path: 'a.js' }, '\\\\srv\\share\\p'), ['\\\\srv\\share\\p\\a.js']);
  assert.deepEqual(parseApplyPatchFiles('*** Begin Patch\n*** Update File: sub/b.txt\n*** End Patch', 'D:\\r'), ['D:\\r\\sub\\b.txt']);
  assert.deepEqual(filesFromToolInput('Edit', { file_path: '/abs/../x.txt' }, 'C:\\proj'), ['/x.txt'], 'a POSIX path stays POSIX');
  assert.deepEqual(filesFromToolInput('Edit', { file_path: 'a.js' }, 'relative\\dir'), []);
});

test('claude: tool.files, tool.sig, branch and tool_error', () => {
  const sid = 'cs1';
  const out = claude.parse({ sessionHint: sid }, recs([
    claudeToolUse({ sid, ts: T0, cwd: '/w/p', gitBranch: 'feat/x', toolId: 'tu1', name: 'Edit', input: { file_path: 'a.js', old_string: 'x', new_string: 'y' } }),
    claudeToolUse({ sid, ts: T0 + 500, cwd: '/w/p', toolId: 'tu2', name: 'Bash', input: { command: 'npm test' }, id: 'msg_b' }),
    claudeToolResult({ sid, ts: T0 + 1000, cwd: '/w/p', toolId: 'tu2', text: 'Exit 1: boom', isError: true }),
    claudeToolResult({ sid, ts: T0 + 2000, cwd: '/w/p', toolId: 'tu1', text: 'fine' }),
  ]), {});
  const tools = out.filter((e) => e.type === 'tool');
  assert.deepEqual(tools[0].tool.files, ['/w/p/a.js']);
  assert.match(tools[0].tool.sig, /^[0-9a-f]{8}$/);
  assert.equal(tools[1].tool.files, undefined);
  assert.equal(out.find((e) => e.type === 'session').branch, 'feat/x');
  const errs = out.filter((e) => e.type === 'tool_error');
  assert.equal(errs.length, 1);
  assert.equal(errs[0].sig, errorSig('Bash', 'Exit 1: boom'));
  assert.equal(errs[0].callId, 'tu2');
});

test('claude: malformed tool input degrades without throwing', () => {
  const sid = 'cs2';
  const out = claude.parse({ sessionHint: sid }, recs([
    claudeToolUse({ sid, toolId: 't', name: 'Edit', input: 42 }),
    claudeToolUse({ sid, toolId: 'u', name: 'Write', input: null, id: 'm2' }),
  ]), {});
  const tools = out.filter((e) => e.type === 'tool');
  assert.equal(tools.length, 2);
  assert.ok(tools.every((e) => e.tool.files === undefined));
});

test('codex: apply_patch files, session_meta branch, failed output -> tool_error', () => {
  const out = codex.parse({ sessionHint: 'cx1' }, recs([
    codexRec('session_meta', { id: 'cx1', cwd: '/w/cx', git: { branch: 'main' } }, T0),
    codexRec('response_item', { type: 'custom_tool_call', name: 'apply_patch', call_id: 'c1', input: patchText(['a.txt', 'sub/b.txt']) }, T0 + 1000),
    codexRec('response_item', { type: 'function_call', name: 'shell', call_id: 'c2', arguments: JSON.stringify({ command: ['bash', '-lc', 'false'] }) }, T0 + 2000),
    codexRec('response_item', { type: 'function_call_output', call_id: 'c2', output: JSON.stringify({ output: 'nope', metadata: { exit_code: 1 } }) }, T0 + 3000),
    codexRec('response_item', { type: 'function_call_output', call_id: 'c1', output: JSON.stringify({ output: 'ok', metadata: { exit_code: 0 } }) }, T0 + 3500),
  ]), {});
  assert.equal(out.find((e) => e.type === 'session').branch, 'main');
  const tools = out.filter((e) => e.type === 'tool');
  assert.deepEqual(tools[0].tool.files, ['/w/cx/a.txt', '/w/cx/sub/b.txt']);
  assert.match(tools[1].tool.sig, /^[0-9a-f]{8}$/);
  const errs = out.filter((e) => e.type === 'tool_error');
  assert.equal(errs.length, 1);
  assert.equal(errs[0].sig, errorSig('shell', 'nope'));
});

test('codex: patch passed through a shell command still yields files', () => {
  const out = codex.parse({ sessionHint: 'cx2' }, recs([
    codexRec('session_meta', { id: 'cx2', cwd: '/w/cx' }, T0),
    codexRec('response_item', { type: 'function_call', name: 'shell', call_id: 'c1', arguments: JSON.stringify({ command: ['apply_patch', patchText(['z.js'])] }) }, T0 + 10),
  ]), {});
  assert.deepEqual(out.find((e) => e.type === 'tool').tool.files, ['/w/cx/z.js']);
});

test('omp: edit tool files, sig and toolResult error', () => {
  const out = omp.parse({ sessionHint: 'o1' }, recs([
    { type: 'session', id: 'o1', timestamp: new Date(T0).toISOString(), cwd: '/w/omp' },
    { type: 'message', id: 'm1', timestamp: new Date(T0 + 10).toISOString(), message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tc1', name: 'edit', arguments: { path: 'src/x.ts', old: 'a', new: 'b' } }] } },
    { type: 'message', id: 'm2', timestamp: new Date(T0 + 20).toISOString(), message: { role: 'toolResult', toolCallId: 'tc1', toolName: 'edit', isError: true, content: [{ type: 'text', text: 'no match' }] } },
  ]), {});
  const t = out.find((e) => e.type === 'tool');
  assert.deepEqual(t.tool.files, ['/w/omp/src/x.ts']);
  assert.match(t.tool.sig, /^[0-9a-f]{8}$/);
  const er = out.find((e) => e.type === 'tool_error');
  assert.equal(er.sig, errorSig('edit', 'no match'));
});

test('toolSig keeps polling target ids so polls of different processes differ', async () => {
  const { toolSig } = await import('../src/adapters/kit.js');
  assert.notEqual(toolSig('BashOutput', { bash_id: 'abc' }), toolSig('BashOutput', { bash_id: 'xyz' }));
  assert.notEqual(toolSig('write_stdin', { session_id: 7, chars: '' }), toolSig('write_stdin', { session_id: 8, chars: '' }));
  assert.notEqual(toolSig('KillShell', { shell_id: 'a' }), toolSig('KillShell', { shell_id: 'b' }));
  assert.notEqual(toolSig('TaskOutput', { task_id: 'a' }), toolSig('TaskOutput', { task_id: 'b' }));
  // genuinely volatile keys are still ignored
  assert.equal(toolSig('X', { a: 1, tool_use_id: 'p' }), toolSig('X', { a: 1, tool_use_id: 'q' }));
});
