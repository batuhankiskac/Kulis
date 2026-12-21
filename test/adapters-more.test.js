// Adapters added after the first five (pi, qwen, gemini, copilot, droid, amp, opencode, kilo, goose, cline,
// roo) plus the tightened codex/vibe/agy parsers. Everything is synthetic: fake homes under os.tmpdir(), ids and
// paths invented, protobuf blobs built here. Each test runs the REAL registry/tailer/guard stack end to end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import adapters from '../src/adapters/index.js';
import { createRegistry } from '../src/core/registry.js';
import { createTailer } from '../src/core/tailer.js';
import { assertReadable, isAllowedPath, guardTable, safeSelectSince } from '../src/adapters/safe.js';

const byId = Object.fromEntries(adapters.map((a) => [a.id, a]));
const NOW = Date.now();
const iso = (d = 0) => new Date(NOW - 60000 + d).toISOString();
const jl = (xs) => xs.map((x) => JSON.stringify(x)).join('\n') + '\n';

function tmpHome() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-more-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  return { home, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}
function put(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
async function run(ids, home, { vars = {}, platform = 'linux', sinceMs } = {}) {
  const list = ids.map((i) => byId[i]);
  const env = { home, platform, vars, get now() { return Date.now(); } };
  const guard = (p) => {
    for (const a of list) { try { assertReadable(a.id, p, env); return; } catch { /* next */ } }
    const e = new Error('denied'); e.code = 'KULIS_DENIED'; throw e;
  };
  const reg = createRegistry(list, { env, tailer: createTailer({ guard }), guard, openSqlite: (p) => new DatabaseSync(p, { readOnly: true }), ...(sinceMs ? { sinceMs } : {}) });
  const events = await reg.scan();
  return { events, reg, health: reg.health() };
}
// Mirrors the store's replace-by-key: when a key repeats, the LAST event wins.
const usage = (evs) => [...new Map(evs.filter((e) => e.type === 'usage').map((e) => [e.key, e])).values()];
const sum = (evs, k) => usage(evs).reduce((n, e) => n + e.tokens[k], 0);

test('every adapter exposes id/label/color/confidence and a roots() that never throws on a missing home', () => {
  assert.ok(adapters.length >= 16);
  const ids = new Set();
  for (const a of adapters) {
    assert.ok(!ids.has(a.id), `duplicate id ${a.id}`);
    ids.add(a.id);
    assert.match(a.id, /^[a-z][a-z0-9-]*$/);
    assert.ok(a.label && /^#[0-9a-f]{6}$/i.test(a.color), a.id);
    assert.match(a.confidence, /verified|from docs/, a.id);
    assert.equal(a.apiVersion, 1);
    const env = { home: path.join(os.tmpdir(), 'kulis-nope-' + a.id), platform: 'linux', now: NOW };
    assert.ok(Array.isArray(a.roots(env)));
    assert.equal(a.detect(env).state, 'absent', a.id);
    assert.deepEqual(a.discover(env, {}), []);
  }
});

test('health carries the confidence label and every adapter detail names its confidence level', async () => {
  const { home, done } = tmpHome();
  try {
    put(path.join(home, '.pi', 'agent', 'sessions', '--x--', '2026-01-01T00-00-00-000Z_11111111-1111-4111-8111-111111111111.jsonl'), jl([{ type: 'session', version: 3, id: 'a', timestamp: iso(), cwd: '/home/demo/p' }]));
    const { health } = await run(['pi'], home);
    assert.equal(health[0].confidence, 'from docs');
    assert.match(health[0].reason, /from docs/);
  } finally { done(); }
});

// ---------------------------------------------------------------- allowlist

test('allowlists: env-aware roots accept only the intended files and deny credentials', () => {
  const home = path.join(os.tmpdir(), 'kulis-fake-allow');
  const env = { home, platform: 'linux', vars: {}, now: NOW };
  const ok = [
    ['pi', ['.pi', 'agent', 'sessions', '--p--', 'a_b.jsonl']],
    ['qwen', ['.qwen', 'projects', '-p', 'chats', 'abc.jsonl']],
    ['gemini', ['.gemini', 'tmp', 'slug', 'chats', 'session-1.jsonl']],
    ['gemini', ['.gemini', 'tmp', 'slug', 'chats', 'parent', 'sub.jsonl']],
    ['copilot', ['.copilot', 'session-state', 'sid', 'events.jsonl']],
    ['droid', ['.factory', 'sessions', '-p', 'abcdef12-aaaa.settings.json']],
    ['amp', ['.local', 'share', 'amp', 'threads', 'T-abc-123.json']],
    ['opencode', ['.local', 'share', 'opencode', 'opencode.db']],
    ['opencode', ['.local', 'share', 'opencode', 'opencode.db-wal']],
    ['goose', ['.local', 'share', 'goose', 'sessions', 'sessions.db']],
    ['kilo', ['.local', 'share', 'kilo', 'kilo.db']],
    ['cline', ['.config', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'tasks', '1712345678901', 'ui_messages.json']],
    ['roo', ['.config', 'Cursor', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'tasks', 'abc-def-1234', 'history_item.json']],
  ];
  for (const [id, parts] of ok) assert.equal(isAllowedPath(id, path.join(home, ...parts), env), true, `${id} ${parts.join('/')}`);
  const bad = [
    ['gemini', ['.gemini', 'oauth_creds.json']],
    ['gemini', ['.gemini', 'tmp', 'slug', 'chats', 'oauth_creds.json']],
    ['gemini', ['.gemini', 'tmp', 'slug', 'logs.json']],
    ['qwen', ['.qwen', 'oauth_creds.json']],
    ['qwen', ['.qwen', 'projects', '-p', 'chats', 'archive', 'x.jsonl']],
    ['copilot', ['.copilot', 'config.json']],
    ['copilot', ['.copilot', 'session-store.db']],
    ['droid', ['.factory', 'settings.json']],
    ['droid', ['.factory', 'sessions', '-p', 'config.json']],
    ['amp', ['.local', 'share', 'amp', 'secrets.json']],
    ['opencode', ['.local', 'share', 'opencode', 'auth.json']],
    ['goose', ['.config', 'goose', 'secrets.yaml']],
    ['cline', ['.cline', 'data', 'secrets.json']],
    ['cline', ['.config', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'tasks', '123456', 'api_conversation_history.json']],
    ['pi', ['.pi', 'agent', 'auth.json']],
  ];
  for (const [id, parts] of bad) assert.equal(isAllowedPath(id, path.join(home, ...parts), env), false, `${id} ${parts.join('/')}`);
  // a different adapter's file is never allowed
  assert.equal(isAllowedPath('pi', path.join(home, '.qwen', 'projects', 'p', 'chats', 'a.jsonl'), env), false);
});

test('XDG_DATA_HOME / per-tool env overrides move the allowlisted roots (and only then)', () => {
  const home = path.join(os.tmpdir(), 'kulis-fake-xdg');
  const xdg = path.join(os.tmpdir(), 'kulis-fake-xdg-data');
  const env = { home, platform: 'linux', vars: { XDG_DATA_HOME: xdg, PI_CODING_AGENT_DIR: path.join(os.tmpdir(), 'kulis-pi-dir') }, now: NOW };
  assert.equal(isAllowedPath('opencode', path.join(xdg, 'opencode', 'opencode.db'), env), true);
  assert.equal(isAllowedPath('opencode', path.join(home, '.local', 'share', 'opencode', 'opencode.db'), env), false);
  assert.equal(isAllowedPath('pi', path.join(os.tmpdir(), 'kulis-pi-dir', 'sessions', '--p--', 'a_b.jsonl'), env), true);
  assert.equal(byId.opencode.roots(env)[0], path.join(xdg, 'opencode'));
  // relative override values are ignored (never resolve against the cwd)
  const rel = { ...env, vars: { XDG_DATA_HOME: 'relative/dir' } };
  assert.equal(byId.opencode.roots(rel)[0], path.join(home, '.local', 'share', 'opencode'));
});

test('VS Code globalStorage roots follow the platform', () => {
  const home = '/home/demo';
  const mac = byId.cline.roots({ home, platform: 'darwin', vars: {}, now: 0 });
  assert.ok(mac.some((r) => r.includes(path.join('Library', 'Application Support', 'Code', 'User', 'globalStorage'))));
  const win = byId.cline.roots({ home, platform: 'win32', vars: { APPDATA: path.resolve('/appdata-demo') }, now: 0 });
  assert.ok(win.some((r) => r.startsWith(path.resolve('/appdata-demo'))));
});

test('guardTable: per-adapter tables are reachable only for their adapter; credential tables never', () => {
  assert.equal(guardTable('session', 'opencode'), 'session');
  assert.throws(() => guardTable('session'), (e) => e.code === 'KULIS_DENIED');
  assert.throws(() => guardTable('session', 'goose'), (e) => e.code === 'KULIS_DENIED');
  for (const t of ['credential', 'control_account', 'account', 'kv', 'auth_kv', 'messages']) {
    assert.throws(() => guardTable(t, 'opencode'), (e) => e.code === 'KULIS_DENIED', t);
  }
  assert.throws(() => guardTable('sessions', 'opencode'), (e) => e.code === 'KULIS_DENIED');
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE session (id TEXT, time_updated INTEGER, secret_col TEXT)');
  db.exec("INSERT INTO session VALUES ('a', 5, 'x'), ('b', 9, 'y')");
  assert.deepEqual(safeSelectSince(db, 'session', ['id'], 'time_updated', 6, { adapterId: 'opencode' }).map((r) => r.id), ['b']);
  assert.throws(() => safeSelectSince(db, 'session', ['id'], 'time_updated', 0), (e) => e.code === 'KULIS_DENIED');
  assert.throws(() => safeSelectSince(db, 'session', ['secret_col'], 'time_updated', 0, { adapterId: 'opencode' }), (e) => e.code === 'KULIS_DENIED');
  db.close();
});

// ---------------------------------------------------------------- jsonl harnesses

test('pi: omp-style tree, modelId/usage/session_info translation, explicit fork parent', async () => {
  const { home, done } = tmpHome();
  try {
    const dir = path.join(home, '.pi', 'agent', 'sessions', '--home-demo-p--');
    const sid = '22222222-2222-4222-8222-222222222222';
    const parentFile = '/elsewhere/2026-01-01T00-00-00-000Z_33333333-3333-4333-8333-333333333333.jsonl';
    put(path.join(dir, `2026-01-01T00-00-00-000Z_${sid}.jsonl`), jl([
      { type: 'session', version: 3, id: sid, timestamp: iso(), cwd: '/home/demo/p', parentSession: parentFile },
      { type: 'model_change', id: 'm1', parentId: null, timestamp: iso(1), provider: 'anthropic', modelId: 'claude-x' },
      { type: 'message', id: 'a1', parentId: 'm1', timestamp: iso(2), message: { role: 'assistant', provider: 'anthropic', model: 'claude-x', stopReason: 'stop', content: [{ type: 'text', text: 'hi' }], usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, cost: { total: 0.01 } } } },
      { type: 'usage', id: 'u1', parentId: 'a1', timestamp: iso(3), kind: 'cache_warm', provider: 'anthropic', model: 'claude-x', usage: { input: 4, output: 0, cacheRead: 0, cacheWrite: 0 } },
      { type: 'session_info', id: 's1', parentId: 'u1', timestamp: iso(4), name: 'My pi session' },
    ]));
    const { events, health } = await run(['pi'], home);
    assert.equal(health[0].state, 'ok');
    assert.ok(events.every((e) => e.harness === 'pi' && e.key.startsWith('pi:')));
    assert.equal(sum(events, 'in'), 14);
    const s = events.find((e) => e.type === 'session');
    assert.equal(s.sessionId, sid);
    assert.equal(s.parentSessionId, '33333333-3333-4333-8333-333333333333');
    assert.equal(s.inferredParent, undefined);
    assert.ok(events.some((e) => e.type === 'title' && e.title === 'My pi session'));
    assert.ok(events.some((e) => e.type === 'model' && e.model === 'claude-x'));
  } finally { done(); }
});

test('qwen: usageMetadata maps to tokens, tools/title/parent come from records, duplicates collapse', async () => {
  const { home, done } = tmpHome();
  try {
    const sid = '44444444-4444-4444-8444-444444444444';
    const rec = (o) => ({ sessionId: sid, cwd: '/home/demo/q', timestamp: iso(), version: '1', ...o });
    const lines = [
      rec({ uuid: 'u1', parentUuid: null, type: 'user', message: { role: 'user', parts: [{ text: 'do it' }] } }),
      rec({ uuid: 'a1', parentUuid: 'u1', type: 'assistant', model: 'qwen3-coder', message: { role: 'model', parts: [{ text: 'ok' }, { functionCall: { name: 'run_shell_command', args: { command: 'ls' } } }] }, usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, cachedContentTokenCount: 30, thoughtsTokenCount: 5 } }),
      rec({ uuid: 's1', type: 'system', subtype: 'custom_title', systemPayload: { customTitle: 'Qwen title' } }),
      rec({ uuid: 's2', type: 'system', subtype: 'parent_session', systemPayload: { parentSessionId: 'parent-1' } }),
    ];
    const file = path.join(home, '.qwen', 'projects', '-home-demo-q', 'chats', `${sid}.jsonl`);
    put(file, jl(lines) + JSON.stringify(lines[1]) + '\n'); // replayed record
    const { events } = await run(['qwen'], home);
    const u = usage(events);
    assert.equal(u.length, 1);
    assert.deepEqual(u[0].tokens, { in: 70, out: 25, cacheRead: 30, cacheWrite: 0 });
    assert.equal(u[0].model, 'qwen3-coder');
    assert.ok(events.some((e) => e.type === 'tool' && e.tool.name === 'run_shell_command' && e.tool.summary === 'ls'));
    assert.ok(events.some((e) => e.type === 'title' && e.title === 'Qwen title'));
    assert.ok(events.some((e) => e.parentSessionId === 'parent-1'));
    assert.equal(events.find((e) => e.type === 'session').cwd, '/home/demo/q');
  } finally { done(); }
});

test('gemini: real-shape $set.messages envelope, streamed duplicates, subagent dir parent, legacy json document', async () => {
  const { home, done } = tmpHome();
  try {
    const chats = path.join(home, '.gemini', 'tmp', 'proj', 'chats');
    const sid = 'abcd1234-aaaa-bbbb-cccc-000000000000';
    const m = (id, o) => ({ id, timestamp: iso(), ...o });
    const g1 = m('g1', { type: 'gemini', content: 'a', model: 'gemini-x', tokens: { input: 100, output: 10, cached: 40, thoughts: 3, tool: 2, total: 115 } });
    put(path.join(chats, 'session-2026-01-15T10-00-abcd1234.jsonl'), jl([
      { sessionId: sid, projectHash: 'h', startTime: iso(), lastUpdated: iso(), kind: 'main', directories: ['/home/demo/g'] },
      { $set: { messages: [m('u1', { type: 'user', content: [{ text: 'hello' }] })], lastUpdated: iso() } },
      g1,
      { ...g1, toolCalls: [{ id: 't1', name: 'read_file', args: { absolute_path: '/home/demo/g/a.txt' } }] },
      { $set: { summary: 'Gemini summary' } },
      { $patch: { id: 'g1' } },
    ]));
    put(path.join(chats, sid, 'sub-0001.jsonl'), jl([
      { sessionId: 'sub-0001', projectHash: 'h', startTime: iso(), lastUpdated: iso(), kind: 'subagent' },
      m('sg1', { type: 'gemini', content: 'x', model: 'gemini-y', tokens: { input: 5, output: 1, cached: 0, total: 6 } }),
    ]));
    put(path.join(chats, 'session-2026-01-14T09-00-eeee5555.json'), { sessionId: 'legacy-1', projectHash: 'h', startTime: iso(), lastUpdated: iso(), messages: [m('lg1', { type: 'gemini', content: 'z', model: 'gemini-x', tokens: { input: 7, output: 2, cached: 0, total: 9 } })] });
    const { events } = await run(['gemini'], home);
    const main = events.filter((e) => e.sessionId === sid);
    assert.equal(usage(main).length, 1, 'rewritten message keeps one key');
    assert.deepEqual(usage(main)[0].tokens, { in: 60, out: 15, cacheRead: 40, cacheWrite: 0 });
    assert.ok(main.some((e) => e.type === 'tool' && e.tool.name === 'read_file'));
    assert.ok(main.some((e) => e.type === 'message' && e.role === 'user' && e.text === 'hello'));
    assert.ok(main.some((e) => e.type === 'title' && e.title === 'Gemini summary'));
    assert.equal(main.find((e) => e.type === 'session').cwd, '/home/demo/g');
    const sub = events.filter((e) => e.sessionId === 'sub-0001');
    assert.ok(sub.length && sub.every((e) => e.parentSessionId === sid));
    assert.equal(sum(events.filter((e) => e.sessionId === 'legacy-1'), 'in'), 7);
  } finally { done(); }
});

test('copilot: per-message output now, exact totals at shutdown without double counting', async () => {
  const { home, done } = tmpHome();
  try {
    const sid = '55555555-5555-4555-8555-555555555555';
    const ev = (id, type, data, d = 0) => ({ id, type, timestamp: iso(d), data });
    put(path.join(home, '.copilot', 'session-state', sid, 'events.jsonl'), jl([
      ev('e1', 'session.start', { sessionId: sid, selectedModel: 'gpt-x', context: { cwd: '/home/demo/c' } }),
      ev('e2', 'user.message', { content: 'fix it' }, 1),
      ev('e3', 'assistant.message', { messageId: 'm1', content: 'working', outputTokens: 40, toolRequests: [] }, 2),
      ev('e4', 'tool.execution_start', { toolCallId: 'tc1', toolName: 'bash', arguments: { command: 'npm test' } }, 3),
      ev('e5', 'session.shutdown', { shutdownType: 'routine', modelMetrics: { 'gpt-x': { usage: { inputTokens: 1000, cacheReadTokens: 300, cacheWriteTokens: 100, outputTokens: 100, reasoningTokens: 7 } } } }, 4),
    ]));
    const { events } = await run(['copilot'], home);
    assert.equal(sum(events, 'out'), 100, 'exact output, not 140');
    assert.equal(sum(events, 'in'), 600);
    assert.equal(sum(events, 'cacheRead'), 300);
    assert.ok(events.some((e) => e.type === 'tool' && e.tool.summary === 'npm test'));
    assert.ok(events.some((e) => e.type === 'end' && e.stopReason === 'end_turn'));
    assert.equal(events.find((e) => e.type === 'session').cwd, '/home/demo/c');
  } finally { done(); }
});

test('droid: jsonl activity + cumulative settings.json usage + explicit parent', async () => {
  const { home, done } = tmpHome();
  try {
    const dir = path.join(home, '.factory', 'sessions', '-home-demo-d');
    const sid = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
    const parent = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
    put(path.join(dir, `${sid}.jsonl`), jl([
      { type: 'session_start', id: sid, title: 'Worker: explore', cwd: '/home/demo/d', callingSessionId: parent },
      { type: 'message', id: 'x1', timestamp: iso(), message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>skip</system-reminder>' }, { type: 'text', text: 'look' }] } },
      { type: 'message', id: 'x2', timestamp: iso(5), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Grep', input: { pattern: 'foo' } }] } },
    ]));
    put(path.join(dir, `${sid}.settings.json`), { model: 'auto', effectiveFactoryRouterModel: { modelId: 'claude-y' }, tokenUsage: { inputTokens: 50, outputTokens: 20, cacheCreationTokens: 5, cacheReadTokens: 9, thinkingTokens: 4 } });
    const { events } = await run(['droid'], home);
    assert.equal(usage(events).length, 1);
    assert.deepEqual(usage(events)[0].tokens, { in: 50, out: 24, cacheRead: 9, cacheWrite: 5 });
    assert.equal(usage(events)[0].model, 'claude-y');
    assert.ok(events.some((e) => e.type === 'session' && e.parentSessionId === parent && e.cwd === '/home/demo/d'));
    assert.ok(events.some((e) => e.type === 'tool' && e.tool.name === 'Grep'));
  } finally { done(); }
});

// ---------------------------------------------------------------- whole-document json harnesses

test('amp: thread json yields usage, tools, title and workspace cwd; rewrite is idempotent by key', async () => {
  const { home, done } = tmpHome();
  try {
    const tid = 'T-0000aaaa-1111-2222-3333-444455556666';
    const thread = {
      v: 1, id: tid, created: NOW - 60000, title: 'Amp thread',
      env: { initial: { trees: [{ displayName: 'demo', uri: 'file:///home/demo/a' }] } },
      messages: [
        { role: 'user', messageId: 0, content: [{ type: 'text', text: 'go' }], meta: { sentAt: NOW - 59000 } },
        { role: 'assistant', messageId: 1, content: [{ type: 'tool_use', id: 'tu', name: 'Bash', input: { cmd: 'ls' } }], state: { type: 'complete', stopReason: 'end_turn' }, usage: { model: 'claude-z', inputTokens: 10, outputTokens: 4, cacheCreationInputTokens: 2, cacheReadInputTokens: 6, timestamp: iso(1000) } },
      ],
    };
    put(path.join(home, '.local', 'share', 'amp', 'threads', `${tid}.json`), thread);
    const r1 = await run(['amp'], home);
    assert.deepEqual(usage(r1.events)[0].tokens, { in: 10, out: 4, cacheRead: 6, cacheWrite: 2 });
    assert.equal(usage(r1.events)[0].stopReason, 'end_turn');
    assert.equal(r1.events.find((e) => e.type === 'session').cwd, '/home/demo/a');
    assert.ok(r1.events.some((e) => e.type === 'tool' && e.tool.summary === 'ls'));
    const keys = r1.events.map((e) => e.key);
    assert.equal(new Set(keys).size, keys.length, 'keys are unique within one parse');
  } finally { done(); }
});

test('cline / roo: ui_messages api_req_started tokens, tools, completion, task_metadata model, roo history_item parent', async () => {
  const { home, done } = tmpHome();
  try {
    const gs = path.join(home, '.config', 'Code', 'User', 'globalStorage');
    const ui = [
      { ts: NOW - 50000, type: 'say', say: 'text', text: 'Implement the widget' },
      { ts: NOW - 49000, type: 'say', say: 'api_req_started', text: JSON.stringify({ tokensIn: 100, tokensOut: 30, cacheWrites: 5, cacheReads: 60, cost: 0.02 }) },
      { ts: NOW - 48000, type: 'ask', ask: 'tool', text: JSON.stringify({ tool: 'editedExistingFile', path: 'src/a.js' }) },
      { ts: NOW - 47000, type: 'ask', ask: 'command', text: 'npm test' },
      { ts: NOW - 46000, type: 'say', say: 'completion_result', text: 'done' },
    ];
    put(path.join(gs, 'saoudrizwan.claude-dev', 'tasks', '1712345678901', 'ui_messages.json'), ui);
    put(path.join(gs, 'saoudrizwan.claude-dev', 'tasks', '1712345678901', 'task_metadata.json'), { model_usage: [{ ts: NOW - 49500, model_id: 'claude-old', model_provider_id: 'anthropic', mode: 'act' }, { ts: NOW - 49400, model_id: 'claude-new', model_provider_id: 'anthropic' }] });
    put(path.join(gs, 'rooveterinaryinc.roo-cline', 'tasks', 'roo-task-0002', 'ui_messages.json'), ui);
    put(path.join(gs, 'rooveterinaryinc.roo-cline', 'tasks', 'roo-task-0002', 'history_item.json'), { id: 'roo-task-0002', ts: NOW - 50000, task: 'Child task', workspace: '/home/demo/r', parentTaskId: 'roo-task-0001' });
    const { events } = await run(['cline', 'roo'], home);
    const c = events.filter((e) => e.harness === 'cline');
    assert.deepEqual(usage(c)[0].tokens, { in: 100, out: 30, cacheRead: 60, cacheWrite: 5 });
    assert.equal(usage(c)[0].reportedCost, 0.02);
    assert.ok(c.some((e) => e.type === 'tool' && e.tool.name === 'editedExistingFile' && e.tool.summary === 'src/a.js'));
    assert.ok(c.some((e) => e.type === 'tool' && e.tool.name === 'command'));
    assert.ok(c.some((e) => e.type === 'end'));
    assert.equal(c.find((e) => e.type === 'model').model, 'claude-new');
    assert.equal(c.find((e) => e.type === 'session').title, 'Implement the widget');
    const r = events.filter((e) => e.harness === 'roo');
    assert.ok(r.some((e) => e.type === 'session' && e.parentSessionId === 'roo-task-0001' && e.cwd === '/home/demo/r'));
    assert.equal(usage(r).length, 1);
  } finally { done(); }
});

test('a corrupt json document leaves an mtime-only session instead of throwing or degrading the adapter', async () => {
  const { home, done } = tmpHome();
  try {
    put(path.join(home, '.local', 'share', 'amp', 'threads', 'T-bad-1.json'), '{not json');
    const { events, health } = await run(['amp'], home);
    assert.equal(health[0].state, 'ok');
    assert.ok(events.some((e) => e.key === 'amp:T-bad-1:mtime'));
  } finally { done(); }
});

// ---------------------------------------------------------------- sqlite harnesses

test('opencode v1 schema: messages carry usage, parts carry tools, parent_id links, updates re-read by time_updated', async () => {
  const { home, done } = tmpHome();
  try {
    const dbp = path.join(home, '.local', 'share', 'opencode', 'opencode.db');
    fs.mkdirSync(path.dirname(dbp), { recursive: true });
    const db = new DatabaseSync(dbp);
    db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, share_url TEXT)');
    db.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)');
    db.exec('CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)');
    db.exec('CREATE TABLE credential (id TEXT, value TEXT)');
    db.exec("INSERT INTO credential VALUES ('c', 'SENTINEL-NEVER-READ')");
    const t = NOW - 30000;
    db.prepare('INSERT INTO session VALUES (?,?,?,?,?,?,?)').run('ses_root', null, '/home/demo/o', 'Root', t, t + 10, 'https://share.invalid/x');
    db.prepare('INSERT INTO session VALUES (?,?,?,?,?,?,?)').run('ses_child', 'ses_root', '/home/demo/o', 'Child', t + 1, t + 11, null);
    const asst = (tokens) => JSON.stringify({ role: 'assistant', modelID: 'm-1', providerID: 'prov', cost: 0.5, finish: 'stop', time: { created: t, completed: t + 5 }, tokens });
    db.prepare('INSERT INTO message VALUES (?,?,?,?,?)').run('msg_1', 'ses_root', t, t + 5, asst({ input: 10, output: 4, reasoning: 2, cache: { read: 7, write: 1 } }));
    db.prepare('INSERT INTO message VALUES (?,?,?,?,?)').run('msg_u', 'ses_root', t, t + 1, JSON.stringify({ role: 'user' }));
    db.prepare('INSERT INTO part VALUES (?,?,?,?,?,?)').run('prt_1', 'msg_1', 'ses_root', t, t + 3, JSON.stringify({ type: 'tool', tool: 'bash', callID: 'call_1', state: { status: 'completed', input: { command: 'ls' } } }));
    db.close();
    const list = [byId.opencode];
    const env = { home, platform: 'linux', vars: {}, get now() { return Date.now(); } };
    const guard = (p) => assertReadable('opencode', p, env);
    const reg = createRegistry(list, { env, tailer: createTailer({ guard }), guard, openSqlite: (p) => new DatabaseSync(p, { readOnly: true }) });
    const e1 = await reg.scan();
    assert.deepEqual(usage(e1)[0].tokens, { in: 10, out: 6, cacheRead: 7, cacheWrite: 1 });
    assert.equal(usage(e1)[0].reportedCost, 0.5);
    assert.equal(usage(e1)[0].model, 'm-1');
    assert.ok(e1.some((e) => e.type === 'session' && e.sessionId === 'ses_child' && e.parentSessionId === 'ses_root'));
    assert.ok(e1.some((e) => e.type === 'tool' && e.tool.name === 'bash' && e.tool.summary === 'ls'));
    assert.ok(!JSON.stringify(e1).includes('SENTINEL'));
    // streaming update: same message row finalised later with more tokens -> same key, new values
    const w = new DatabaseSync(dbp);
    w.prepare('UPDATE message SET time_updated = ?, data = ? WHERE id = ?').run(t + 9000, asst({ input: 10, output: 40, reasoning: 2, cache: { read: 7, write: 1 } }), 'msg_1');
    w.close();
    const e2 = await reg.scan();
    const u2 = usage(e2).find((e) => e.key === usage(e1)[0].key);
    assert.ok(u2, 'updated row re-delivered');
    assert.equal(u2.tokens.out, 42);
  } finally { done(); }
});

test('opencode v2 schema: session_v2 token columns become one replace-by-key aggregate; message table is ignored', async () => {
  const { home, done } = tmpHome();
  try {
    const dbp = path.join(home, '.local', 'share', 'opencode', 'opencode.db');
    fs.mkdirSync(path.dirname(dbp), { recursive: true });
    const db = new DatabaseSync(dbp);
    db.exec('CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, model TEXT, cost REAL, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER, time_created INTEGER, time_updated INTEGER)');
    db.exec('CREATE TABLE message (id TEXT, session_id TEXT, time_updated INTEGER, data TEXT)');
    db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('m', 'ses_2', NOW, JSON.stringify({ role: 'assistant', tokens: { input: 999, output: 999 } }));
    const t = NOW - 20000;
    db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run('ses_2', null, '/home/demo/o2', 'T', JSON.stringify({ id: 'model-v2', providerID: 'pv' }), 1.25, 100, 10, 5, 50, 7, t, t + 100);
    db.close();
    const { events } = await run(['opencode'], home);
    assert.equal(usage(events).length, 1);
    assert.deepEqual(usage(events)[0].tokens, { in: 100, out: 15, cacheRead: 50, cacheWrite: 7 });
    assert.equal(usage(events)[0].model, 'model-v2');
  } finally { done(); }
});

test('kilo: v7 kilo.db through the opencode reader and legacy task files through the cline parser', async () => {
  const { home, done } = tmpHome();
  try {
    const dbp = path.join(home, '.local', 'share', 'kilo', 'kilo.db');
    fs.mkdirSync(path.dirname(dbp), { recursive: true });
    const db = new DatabaseSync(dbp);
    db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER)');
    db.exec('CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)');
    db.prepare('INSERT INTO session VALUES (?,?,?,?,?,?)').run('k1', null, '/home/demo/k', 'Kilo', NOW - 9000, NOW - 8000);
    db.prepare('INSERT INTO message VALUES (?,?,?,?,?)').run('m1', 'k1', NOW - 9000, NOW - 8000, JSON.stringify({ role: 'assistant', modelID: 'km', tokens: { input: 3, output: 2, cache: { read: 0, write: 0 } } }));
    db.close();
    put(path.join(home, '.config', 'Code', 'User', 'globalStorage', 'kilocode.kilo-code', 'tasks', 'legacy-task-9', 'ui_messages.json'), [{ ts: NOW - 5000, type: 'say', say: 'api_req_started', text: JSON.stringify({ tokensIn: 11, tokensOut: 1 }) }]);
    const { events } = await run(['kilo'], home);
    assert.equal(sum(events.filter((e) => e.sessionId === 'k1'), 'in'), 3);
    assert.equal(sum(events.filter((e) => e.sessionId === 'legacy-task-9'), 'in'), 11);
    assert.ok(events.every((e) => e.harness === 'kilo'));
  } finally { done(); }
});

test('goose: sessions rows (utc text times, sub_agent parent) and ledger tokens; aggregates only without a ledger', async () => {
  const { home, done } = tmpHome();
  try {
    const mk = (withLedger) => {
      const dbp = path.join(home, '.local', 'share', 'goose', 'sessions', 'sessions.db');
      fs.rmSync(dbp, { force: true });
      fs.mkdirSync(path.dirname(dbp), { recursive: true });
      const db = new DatabaseSync(dbp);
      db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT, working_dir TEXT, created_at TEXT, updated_at TEXT, session_type TEXT, parent_session_id TEXT, provider_name TEXT, model_config_json TEXT, accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER, accumulated_cache_read_tokens INTEGER, accumulated_cache_write_tokens INTEGER, accumulated_cost REAL, recipe_json TEXT)');
      const stamp = new Date(NOW - 30000).toISOString().slice(0, 19).replace('T', ' ');
      db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('g1', 'Goose chat', '/home/demo/g', stamp, stamp, 'user', null, 'anthropic', JSON.stringify({ model_name: 'claude-g' }), 100, 20, 0, 0, 0.3, 'RECIPE-SENTINEL');
      db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('g2', 'sub', '/home/demo/g', stamp, stamp, 'sub_agent', 'g1', 'anthropic', null, 0, 0, 0, 0, 0, null);
      if (withLedger) {
        db.exec('CREATE TABLE usage_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, created_timestamp INTEGER, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL)');
        db.prepare('INSERT INTO usage_ledger VALUES (NULL,?,?,?,?,?,?,?,?)').run('g1', Math.floor((NOW - 20000) / 1000), 'claude-g', 7, 3, 1, 0, 0.1);
        db.prepare('INSERT INTO usage_ledger VALUES (NULL,?,?,?,?,?,?,?,?)').run('g1', Math.floor((NOW - 10000) / 1000), 'claude-g', 8, 4, 2, 0, 0.1);
      }
      db.close();
    };
    mk(false);
    const a = await run(['goose'], home);
    assert.deepEqual(usage(a.events).map((e) => e.tokens.in), [100]);
    assert.ok(a.events.some((e) => e.sessionId === 'g2' && e.parentSessionId === 'g1'));
    assert.ok(Math.abs(a.events.find((e) => e.key === 'goose:g1:session').ts - (NOW - 30000)) < 1500, 'naive UTC text is read as UTC');
    assert.ok(!JSON.stringify(a.events).includes('RECIPE-SENTINEL'));
    mk(true);
    const b = await run(['goose'], home);
    assert.equal(usage(b.events).length, 2, 'ledger only, no aggregate on top');
    assert.equal(sum(b.events, 'in'), 15);
  } finally { done(); }
});

// ---- antigravity protobuf (encoder built here; layout copied from structure observed on a real db)
const vi = (n) => { const o = []; n = BigInt(n); do { let b = Number(n & 127n); n >>= 7n; if (n) b |= 128; o.push(b); } while (n); return Buffer.from(o); };
const fv = (f, n) => Buffer.concat([vi((f << 3) | 0), vi(n)]);
const fb = (f, buf) => { const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf); return Buffer.concat([vi((f << 3) | 2), vi(b.length), b]); };
const tsMsg = (ms) => Buffer.concat([fv(1, Math.floor(ms / 1000)), fv(2, (ms % 1000) * 1e6)]);

test('agy: usage, model, timestamps and inferred parent decoded from protobuf blobs; in-flight steps are retried', async () => {
  const { home, done } = tmpHome();
  try {
    const cid = '66666666-6666-4666-8666-666666666666';
    const dbp = path.join(home, '.gemini', 'antigravity', 'conversations', `${cid}.db`);
    fs.mkdirSync(path.dirname(dbp), { recursive: true });
    const db = new DatabaseSync(dbp);
    db.exec('CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, has_subtrajectory numeric, metadata blob, error_details blob, permissions blob, task_details blob, render_info blob, step_payload blob, step_format integer DEFAULT 0, PRIMARY KEY (idx))');
    db.exec('CREATE TABLE gen_metadata (idx integer, data blob, size integer DEFAULT 0, PRIMARY KEY (idx))');
    const usageMsg = (i, o, cw, cr) => Buffer.concat([fv(1, 1533), fv(2, i), fv(3, o), ...(cw ? [fv(4, cw)] : []), fv(5, cr), fv(6, 24)]);
    const stepMd = (ms, u) => Buffer.concat([fb(1, tsMsg(ms)), fb(8, tsMsg(ms + 2000)), ...(u ? [fb(9, u)] : [])]);
    const genMd = (model, root) => fb(1, Buffer.concat([fv(3, 1533), fb(19, model), fb(20, Buffer.concat([fb(1, 'root_cascade_id'), fb(2, root)]))]));
    const ins = db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?,?,?,?,?)');
    ins.run(0, 14, 3, stepMd(NOW - 90000), Buffer.from('PAYLOAD-SENTINEL'));
    ins.run(1, 15, 3, stepMd(NOW - 80000, usageMsg(1000, 50, 0, 4000)), Buffer.from('PAYLOAD-SENTINEL'));
    ins.run(2, 132, 3, stepMd(NOW - 70000), null);
    ins.run(3, 15, 3, stepMd(NOW - 60000, usageMsg(200, 20, 5, 6000)), null);
    ins.run(4, 15, 0, stepMd(NOW - 50000, null), null); // in flight
    const root = '77777777-7777-4777-8777-777777777777';
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?,?)').run(0, genMd('model-a', root));
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?,?)').run(1, genMd('model-b', root));
    db.close();
    put(path.join(home, '.gemini', 'antigravity', 'brain', cid, 'x.md'), 'n');
    const list = [byId.agy];
    const env = { home, platform: 'linux', vars: {}, get now() { return Date.now(); } };
    const guard = (p) => assertReadable('agy', p, env);
    const reg = createRegistry(list, { env, tailer: createTailer({ guard }), guard, openSqlite: (p) => new DatabaseSync(p, { readOnly: true }) });
    const e1 = await reg.scan();
    const u = usage(e1);
    assert.equal(u.length, 2);
    assert.deepEqual(u[0].tokens, { in: 1000, out: 50, cacheRead: 4000, cacheWrite: 0 });
    assert.deepEqual(u[1].tokens, { in: 200, out: 20, cacheRead: 6000, cacheWrite: 5 });
    assert.equal(u[0].model, 'model-a');
    assert.equal(u[1].model, 'model-b');
    assert.ok(Math.abs(u[0].ts - (NOW - 78000)) < 1000, 'completion time from step metadata');
    assert.ok(e1.some((e) => e.parentSessionId === root && e.inferredParent === true));
    assert.ok(e1.some((e) => e.key === `agy:${cid}:mtime`), 'liveness event kept');
    assert.ok(!JSON.stringify(e1).includes('SENTINEL'));
    assert.equal(reg.health()[0].state, 'ok');
    // the in-flight step completes later (+ its gen row): picked up exactly once
    const w = new DatabaseSync(dbp);
    w.prepare('UPDATE steps SET status = 3, metadata = ? WHERE idx = 4').run(stepMd(NOW - 50000, usageMsg(30, 3, 0, 7000)));
    w.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?,?)').run(2, genMd('model-b', root));
    w.close();
    const e2 = await reg.scan();
    const u2 = usage(e2).filter((e) => e.key.includes(':step:'));
    assert.deepEqual(u2.map((e) => e.key), [`agy:${cid}:step:4`]);
    assert.equal(u2[0].tokens.cacheRead, 7000);
  } finally { done(); }
});

test('agy: a database with an unknown schema or random bytes never degrades the adapter', async () => {
  const { home, done } = tmpHome();
  try {
    const dir = path.join(home, '.gemini', 'antigravity', 'conversations');
    put(path.join(dir, '88888888-8888-4888-8888-888888888888.db'), Buffer.from('not a sqlite file at all'));
    const db = new DatabaseSync(path.join(dir, '99999999-9999-4999-8999-999999999999.db'));
    db.exec('CREATE TABLE other (a)');
    db.close();
    const { events, health } = await run(['agy'], home);
    assert.equal(health[0].state, 'ok');
    assert.equal(usage(events).length, 0);
    assert.equal(events.filter((e) => e.key.endsWith(':mtime')).length, 2);
  } finally { done(); }
});

// ---------------------------------------------------------------- tightened existing adapters

test('codex: parent_thread_id link, token_usage_record preferred over its token_count twin, model from thread settings, task_complete', async () => {
  const { home, done } = tmpHome();
  try {
    const sid = '01a00000-0000-7000-8000-000000000001';
    const parent = '01a00000-0000-7000-8000-000000000000';
    const L = (ordinal, type, payload, d = 0) => ({ timestamp: iso(d), ordinal, type, payload });
    const tok = (i, c, o, tot) => ({ input_tokens: i, cached_input_tokens: c, cache_write_input_tokens: 0, output_tokens: o, reasoning_output_tokens: 0, total_tokens: tot });
    const dir = path.join(home, '.codex', 'sessions', '2026', '01', '15');
    put(path.join(dir, `rollout-2026-01-15T10-00-00-${sid}.jsonl`), jl([
      L(0, 'session_meta', { id: sid, session_id: parent, cwd: '/home/demo/x', timestamp: iso(), model_provider: 'openai', parent_thread_id: parent, agent_nickname: 'Helper', agent_path: '/root/helper', source: { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1 } } } }),
      L(1, 'event_msg', { type: 'thread_settings_applied', thread_settings: { model: 'gpt-x' } }, 1),
      L(2, 'turn_context', { turn_id: 't1', cwd: '/home/demo/x', model: 'gpt-x' }, 2),
      L(3, 'token_usage_record', { thread_id: sid, response_id: 'resp_1', usage: tok(1000, 400, 50, 1050), thread_token_usage: tok(1000, 400, 50, 1050) }, 3),
      L(4, 'event_msg', { type: 'token_count', info: { total_token_usage: tok(1000, 400, 50, 1050), last_token_usage: tok(1000, 400, 50, 1050) } }, 3),
      L(5, 'response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'c1', input: 'ls -la' }, 4),
      L(6, 'event_msg', { type: 'task_complete', turn_id: 't1' }, 5),
    ]));
    const { events } = await run(['codex'], home);
    assert.equal(usage(events).length, 1, 'token_count twin ignored');
    assert.deepEqual(usage(events)[0].tokens, { in: 600, out: 50, cacheRead: 400, cacheWrite: 0 });
    assert.equal(usage(events)[0].model, 'gpt-x');
    const s = events.find((e) => e.type === 'session');
    assert.equal(s.parentSessionId, parent);
    assert.equal(s.inferredParent, undefined);
    assert.match(s.title, /Helper/);
    assert.ok(events.some((e) => e.type === 'end' && e.stopReason === 'end_turn'));
    assert.ok(events.some((e) => e.type === 'tool' && e.tool.name === 'exec'));
  } finally { done(); }
});

test('codex: older builds without token_usage_record still count token_count once per cumulative total', async () => {
  const { home, done } = tmpHome();
  try {
    const sid = '01a00000-0000-7000-8000-0000000000aa';
    const tc = (o) => ({ timestamp: iso(), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 150 }, last_token_usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 30, total_tokens: 130, ...o } } } });
    put(path.join(home, '.codex', 'sessions', '2026', '01', '15', `rollout-2026-01-15T10-00-00-${sid}.jsonl`), jl([
      { timestamp: iso(), type: 'session_meta', payload: { id: sid, cwd: '/home/demo/y', model_provider: 'openai' } }, tc({}), tc({}),
    ]));
    const { events } = await run(['codex'], home);
    assert.equal(usage(events).length, 1);
    assert.equal(usage(events)[0].tokens.in, 80);
  } finally { done(); }
});

test('vibe: session dir short id, meta.json (parent, cwd, model, title, stats) and messages.jsonl share one session id', async () => {
  const { home, done } = tmpHome();
  try {
    const dir = path.join(home, '.vibe', 'logs', 'session', 'session_20260115_100000_abcdef12');
    put(path.join(dir, 'messages.jsonl'), jl([
      { role: 'user', content: 'hello', message_id: 'm1' },
      { role: 'assistant', content: 'hi', message_id: 'm2', tool_calls: [{ id: 'tc1', function: { name: 'read_file', arguments: '{"path":"a.py"}' } }] },
    ]));
    put(path.join(dir, 'meta.json'), { session_id: 'abcdef12-0000-4000-8000-000000000000', parent_session_id: '12345678-0000-4000-8000-000000000000', start_time: iso(), end_time: iso(9000), title: 'Vibe session', environment: { working_directory: '/home/demo/v' }, config: { active_model: 'alias', model_name: 'devstral-x' }, stats: { session_prompt_tokens: 500, session_completion_tokens: 40, session_cached_tokens: 100 } });
    put(path.join(home, '.vibe', 'logs', 'session', 'active', 'lock.json'), '{}');
    const { events } = await run(['vibe'], home);
    assert.ok(events.every((e) => e.sessionId === 'abcdef12'));
    const meta = events.find((e) => e.key === 'vibe:abcdef12:meta');
    assert.equal(meta.parentSessionId, '12345678');
    assert.equal(meta.cwd, '/home/demo/v');
    assert.equal(meta.title, 'Vibe session');
    assert.deepEqual(usage(events)[0].tokens, { in: 400, out: 40, cacheRead: 100, cacheWrite: 0 });
    assert.equal(usage(events)[0].model, 'devstral-x');
    assert.ok(events.some((e) => e.type === 'tool' && e.tool.name === 'read_file'));
  } finally { done(); }
});

test('legacy sqlite adapters keep working through the multi-path scan (omp single path)', () => {
  assert.equal(typeof byId.omp.sqlite.path, 'function');
  assert.equal(typeof byId.agy.sqlite.paths, 'function');
});

test('garbage never throws from detect/discover/parse for any new adapter', () => {
  const junk = [null, undefined, 42, 'x', [], [1, 2], { type: 7 }, { messages: 'no' }, { payload: 5 }];
  for (const a of adapters) {
    for (const kind of ['jsonl', 'json', 'mtime']) {
      const ref = { adapterId: a.id, path: path.join(os.tmpdir(), 'x', 'y.' + (kind === 'jsonl' ? 'jsonl' : 'json')), kind, sessionHint: 'h' };
      const recs = junk.map((obj, i) => ({ obj, offset: i }));
      assert.doesNotThrow(() => a.parse(ref, recs, { fileState: { unknown: 0 }, now: NOW, stat: { mtimeMs: NOW } }), `${a.id}/${kind}`);
      assert.doesNotThrow(() => a.parse(ref, [], { now: NOW }), `${a.id}/${kind} empty`);
    }
  }
});

test('R74-02: a rewritten copilot events.jsonl starts the adapter state fresh, so the shutdown remainder is not lost', async () => {
  const { home, done } = tmpHome();
  try {
    const f = path.join(home, '.copilot/session-state/sess-r74/events.jsonl');
    const live = [
      { id: 'a', type: 'session.start', timestamp: iso(), data: { selectedModel: 'gpt-5' } },
      { id: 'b', type: 'assistant.message', timestamp: iso(1000), data: { messageId: 'm1', outputTokens: 100 } },
      { id: 'c', type: 'assistant.message', timestamp: iso(2000), data: { messageId: 'm2', outputTokens: 100 } },
    ];
    put(f, jl(live));
    const { reg, events } = await run(['copilot'], home);
    const all = [...events];
    // rewritten in place (smaller first, so the tailer sees a truncation), then the shutdown appended
    put(f, jl(live.slice(0, 1)));
    all.push(...(await reg.scan()));
    put(f, jl([...live, { id: 'z', type: 'session.shutdown', timestamp: iso(3000), data: { modelMetrics: { 'gpt-5': { usage: { inputTokens: 5, outputTokens: 300 } } } } }]));
    all.push(...(await reg.scan()));
    assert.equal(sum(all, 'out'), 300);
  } finally { done(); }
});

test('R75-01: goose epoch digits stored as TEXT keep their time; a missing created_at uses updated_at, not now', async () => {
  const { home, done } = tmpHome();
  try {
    const dbp = path.join(home, '.local', 'share', 'goose', 'sessions', 'sessions.db');
    fs.mkdirSync(path.dirname(dbp), { recursive: true });
    const db = new DatabaseSync(dbp);
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT, working_dir TEXT, created_at TEXT, updated_at TEXT, session_type TEXT, parent_session_id TEXT, provider_name TEXT, model_config_json TEXT, accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER, accumulated_cache_read_tokens INTEGER, accumulated_cache_write_tokens INTEGER, accumulated_cost REAL)');
    const stamp = new Date(NOW - 30000).toISOString().slice(0, 19).replace('T', ' ');
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('g9', 'x', '/home/demo/g', null, stamp, 'user', null, 'anthropic', null, 0, 0, 0, 0, 0);
    db.exec('CREATE TABLE usage_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, created_timestamp TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL)');
    db.prepare('INSERT INTO usage_ledger VALUES (NULL,?,?,?,?,?,?,?,?)').run('g9', String(Math.floor((NOW - 20000) / 1000)), 'claude-g', 7, 3, 0, 0, 0.1);
    db.close();
    const { events } = await run(['goose'], home);
    const u = usage(events)[0];
    assert.ok(Math.abs(u.ts - (NOW - 20000)) < 1500, `ledger ts ${u.ts}`);
    assert.ok(Math.abs(events.find((e) => e.key === 'goose:g9:session').ts - (NOW - 30000)) < 1500);
  } finally { done(); }
});

test('R75-02: a gemini file seen truncated to empty mid-rewrite does not spawn a phantom short-id session', async () => {
  const { home, done } = tmpHome();
  try {
    const f = path.join(home, '.gemini/tmp/proj/chats/session-2026-12-08T10-00-abcd1234.jsonl');
    const lines = [{ sessionId: '11111111-2222-3333-4444-555555555555', startTime: iso(), directories: ['/w'] }, { id: 'm1', type: 'user', timestamp: iso(), content: 'hi' }];
    put(f, jl(lines));
    const { reg, events } = await run(['gemini'], home);
    const all = [...events];
    put(f, '');
    all.push(...(await reg.scan()));
    put(f, jl(lines));
    all.push(...(await reg.scan()));
    assert.deepEqual([...new Set(all.map((e) => e.sessionId))], ['11111111-2222-3333-4444-555555555555']);
  } finally { done(); }
});

test('vibe unified layout: listing-summary tokens (cached is part of input), journal tools/messages, internal dirs ignored', async () => {
  const { home, done } = tmpHome();
  try {
    const root = path.join(home, '.vibe', 'logs', 'session');
    const sid = '745e6275-7158-4ae8-aa9e-eac0b48b7400';
    const dir = path.join(root, 'unified', sid);
    const t = Date.parse(iso());
    const sess = (inTok, outTok, cached, status, upd) => ({ id: sid, parentSessionId: null, title: 'Paraya Bak project', status: { type: status }, createdAt: t, updatedAt: upd, tokenUsage: { inputTokens: inTok, outputTokens: outTok, cachedInputTokens: cached } });
    put(path.join(dir, 'listing-summary.json'), { summary_version: 1, entry: { session: sess(1000, 50, 800, 'idle', t + 1000), metadata: { cwd: '/home/demo/v', active_model: 'mistral-x-flash' } } });
    put(path.join(dir, 'meta.json'), { session_id: sid, start_time: iso(), config: { model_name: 'mistral-x-flash' }, environment: { working_directory: '/home/demo/v' } });
    const fx = (op, st, upd) => ({ op, entry: { id: 'effect-a1', type: 'effect', title: 'file_system.bash', toolCallId: 'c1', generationStatus: st, createdAt: t + 10, updatedAt: upd, detail: { input: { command: 'ls -la' } } } });
    put(path.join(dir, 'journal', '0000000000000001.jsonl'), jl([
      { type: 'core_input', payload: {} },
      { type: 'projection_delta', payload: { delta: [fx('append_entry', 'in_progress', t + 10)] } },
      { type: 'projection_delta', payload: { delta: [fx('replace_entry', 'completed', t + 20)] } },
      { type: 'projection_delta', payload: { delta: [{ op: 'append_entry', entry: { id: 'assistant-1', type: 'message', role: 'assistant', content: [{ text: 'done' }], createdAt: t + 30 } }] } },
      { type: 'projection_delta', payload: { delta: [{ op: 'set_envelope', state: { session: sess(2000, 90, 1500, 'running', t + 2000) } }] } },
    ]));
    // A subagent dir has no meta.json; internal state files and plugin packages are never sessions.
    const child = path.join(root, 'unified', 'child-0d4f05aeae6166d3ed4d2585');
    put(path.join(child, 'listing-summary.json'), { entry: { session: { id: 'child-0d4f05aeae6166d3ed4d2585', parentSessionId: sid, title: 'lane', status: { type: 'idle' }, createdAt: t, updatedAt: t, tokenUsage: { inputTokens: 10, outputTokens: 2, cachedInputTokens: 0 } }, metadata: {} } });
    for (const f of ['chunks/ab.json', 'generations/0001/manifest.json', 'history-index/x.json', 'context-breakdown.json', 'owner.json']) put(path.join(dir, f), {});
    put(path.join(root, 'plugins', 'packages', 'd3', 'abc', 'plugin.json'), {});
    const { events } = await run(['vibe'], home);
    assert.deepEqual([...new Set(events.map((e) => e.sessionId))].sort(), ['child-0d4f05aeae6166d3ed4d2585', sid].sort());
    const u = events.filter((e) => e.type === 'usage' && e.sessionId === sid);
    assert.ok(u.every((e) => e.key === `vibe:${sid}:usage`), 'one cumulative key per session');
    const newest = u.reduce((a, b) => (b.ts > a.ts ? b : a));
    assert.deepEqual(newest.tokens, { in: 500, out: 90, cacheRead: 1500, cacheWrite: 0 });
    assert.equal(u.find((e) => e.ts === t + 1000).stopReason, 'end_turn');
    const tools = events.filter((e) => e.type === 'tool');
    assert.deepEqual([...new Set(tools.map((e) => e.key))], [`vibe:${sid}:fx:effect-a1`]);
    assert.equal(tools[0].tool.name, 'bash');
    assert.equal(tools[0].tool.summary, 'ls -la');
    assert.ok(events.some((e) => e.type === 'progress' && e.callId === 'c1'), 'the completed effect resolves the call');
    assert.ok(events.some((e) => e.type === 'message' && e.text === 'done'));
    assert.equal(events.find((e) => e.sessionId !== sid && e.type === 'session').parentSessionId, sid);
  } finally { done(); }
});

test('gemini: a Windows project directory (C:\\x) is the session cwd, like a POSIX one', async () => {
  const { home, done } = tmpHome();
  try {
    const f = path.join(home, '.gemini/tmp/proj/chats/session-2026-12-08T10-00-abcd1234.jsonl');
    const sid = '11111111-2222-3333-4444-555555555556';
    put(f, jl([{ sessionId: sid, startTime: iso(), directories: ['relative\\dir', 'C:\\Users\\demo\\proj'] }, { id: 'm1', type: 'user', timestamp: iso(), content: 'hi' }]));
    const { events } = await run(['gemini'], home);
    assert.equal(events.find((e) => e.type === 'session' && e.sessionId === sid)?.cwd, 'C:\\Users\\demo\\proj');
  } finally { done(); }
});
