import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import droid from '../src/adapters/droid.js';
import amp from '../src/adapters/amp.js';
import cline from '../src/adapters/cline.js';
import omp from '../src/adapters/omp.js';
import vibe from '../src/adapters/vibe.js';
import copilot from '../src/adapters/copilot.js';
import opencode from '../src/adapters/opencode.js';
import goose from '../src/adapters/goose.js';

const T = 1.7e12;
const mk = (rs) => rs.map((o, i) => ({ obj: o, offset: i * 10 }));
const ctx = () => ({ stat: { mtimeMs: T }, now: T, fileState: {} });
const toolKeys = (evs) => evs.filter((e) => e.type === 'tool').map((e) => e.key);
const twoBash = [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }, { type: 'tool_use', name: 'Bash', input: { command: 'pwd' } }];
const parseTwice = (ad, ref, recs) => [toolKeys(ad.parse(ref, mk(recs), ctx())), toolKeys(ad.parse(ref, mk(recs), ctx()))];
const distinctStable = (name, ad, ref, recs) => {
  const [a, b] = parseTwice(ad, ref, recs);
  assert.equal(a.length, 2, name);
  assert.equal(new Set(a).size, 2, `${name}: keys must be distinct`);
  assert.deepEqual(a, b, `${name}: keys stable across re-reads`);
};

test('D1 droid same-name tool calls without id keep distinct keys', () => {
  distinctStable('droid', droid, { path: '/x/s1.jsonl', kind: 'jsonl', sessionHint: 's1' }, [{ type: 'message', id: 'm1', message: { role: 'assistant', content: twoBash } }]);
});
test('D1 amp same-name tool calls without id keep distinct keys', () => {
  distinctStable('amp', amp, { path: '/x/T-1.json', kind: 'json', sessionHint: 'T-1' }, [{ id: 'T-1', created: T, messages: [{ role: 'assistant', messageId: 1, content: twoBash }] }]);
});
test('D1 cline messages.json same-name tool calls without id keep distinct keys', () => {
  distinctStable('cline', cline, { path: '/x/t1/t1.messages.json', kind: 'json', sessionHint: 't1' }, [{ messages: [{ role: 'assistant', id: 'a', content: twoBash }] }]);
});
test('D1 omp same-name tool calls without id keep distinct keys', () => {
  const c = [{ type: 'toolCall', name: 'bash', arguments: { command: 'a' } }, { type: 'toolCall', name: 'bash', arguments: { command: 'b' } }];
  distinctStable('omp', omp, { path: '/x/a/1_s1.jsonl', kind: 'jsonl', sessionHint: 's1' }, [{ type: 'message', id: 'm1', message: { role: 'assistant', content: c } }]);
});
test('D1 vibe same-name tool calls without id keep distinct keys', () => {
  const calls = [{ function: { name: 'bash', arguments: '{"command":"a"}' } }, { function: { name: 'bash', arguments: '{"command":"b"}' } }];
  distinctStable('vibe', vibe, { path: '/x/s_abcdef12/m.jsonl', kind: 'jsonl', sessionHint: 'abcdef12' }, [{ role: 'assistant', message_id: 'a', tool_calls: calls }]);
});

test('D2 copilot streamed output is not double counted when selectedModel differs from metrics key', () => {
  const ev = copilot.parse({ path: '/x/s1/events.jsonl', kind: 'jsonl', sessionHint: 's1' }, mk([
    { type: 'session.start', id: 'e0', data: { selectedModel: 'auto' } },
    { type: 'assistant.message', id: 'e2', data: { messageId: 'mm', outputTokens: 50 } },
    { type: 'session.shutdown', id: 'e5', data: { modelMetrics: { 'claude-sonnet-4.5': { usage: { inputTokens: 10, outputTokens: 50 } } } } },
  ]), ctx());
  assert.equal(ev.filter((e) => e.type === 'usage').reduce((s, e) => s + e.tokens.out, 0), 50);
});

test('D3 vibe usageOf subtracts cached_tokens from prompt_tokens', () => {
  const ev = vibe.parse({ path: '/x/s_abcdef12/m.jsonl', kind: 'jsonl', sessionHint: 'abcdef12' }, mk([{ role: 'assistant', content: 'a', usage: { prompt_tokens: 100, cached_tokens: 80, completion_tokens: 5 } }]), ctx());
  const t = ev.find((e) => e.type === 'usage').tokens;
  assert.deepEqual([t.in, t.cacheRead, t.out], [20, 80, 5]);
});

test('D4 opencode paging makes progress when >1000 rows share one time_updated', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('create table session(id text primary key, parent_id text, directory text, title text, time_created integer, time_updated integer)');
  const ins = db.prepare('insert into session values(?,?,?,?,?,?)');
  for (let i = 0; i < 2500; i++) ins.run('s' + i, null, '/p', 't', T, T);
  let cur = null;
  const seen = new Set();
  for (let r = 0; r < 6; r++) {
    const out = opencode.sqlite.read(db, cur);
    cur = out.cursor;
    out.events.forEach((e) => seen.add(e.sessionId));
  }
  assert.equal(seen.size, 2500);
});

test('D4 goose paging makes progress when >1000 sessions share one updated_at', () => {
  const g = new DatabaseSync(':memory:');
  g.exec('create table sessions(id text primary key, name text, working_dir text, created_at text, updated_at text)');
  const gi = g.prepare('insert into sessions values(?,?,?,?,?)');
  for (let i = 0; i < 2500; i++) gi.run('g' + i, 'n', '/p', '2024-01-01 00:00:00', '2024-01-01 00:00:00');
  let cur = null;
  const seen = new Set();
  for (let r = 0; r < 6; r++) {
    const out = goose.sqlite.read(g, cur);
    cur = out.cursor;
    out.events.forEach((e) => seen.add(e.sessionId));
  }
  assert.equal(seen.size, 2500);
});

test('D5 cline ui_messages with missing or repeated ts keep distinct stable keys', () => {
  const ref = { path: '/x/t1/ui_messages.json', kind: 'json', sessionHint: 't1' };
  const recs = [[
    { type: 'say', say: 'text', text: 'task' },
    { type: 'ask', ask: 'tool', text: JSON.stringify({ tool: 'readFile', path: 'a' }) },
    { type: 'ask', ask: 'tool', text: JSON.stringify({ tool: 'readFile', path: 'b' }) },
    { ts: T, type: 'ask', ask: 'command', text: 'ls' },
    { ts: T, type: 'ask', ask: 'command', text: 'pwd' },
    { ts: T + 1, type: 'say', say: 'api_req_started', text: JSON.stringify({ tokensIn: 1 }) },
    { ts: T + 1, type: 'say', say: 'api_req_started', text: JSON.stringify({ tokensIn: 2 }) },
  ]];
  const a = cline.parse(ref, mk(recs), ctx()).filter((e) => e.type !== 'session');
  const b = cline.parse(ref, mk(recs), ctx()).filter((e) => e.type !== 'session');
  assert.equal(a.length, 6);
  assert.equal(new Set(a.map((e) => e.key)).size, 6);
  assert.deepEqual(a.map((e) => e.key), b.map((e) => e.key));
});
