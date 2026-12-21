// Lane L2 acceptance tests: AC10 (omp), AC11 (claude + codex estimates), AC21 (docs/ADAPTERS.md).
// Written from the spec only; JSONL is built inline. Field placement for omp message records is probed on both
// the message and the record so the tests do not depend on one particular harness shape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import omp from '../src/adapters/omp.js';
import claude from '../src/adapters/claude.js';
import codex from '../src/adapters/codex.js';
import { claudeAssistant, claudeUser, T0 } from './fixtures/make.js';

const iso = (ms) => new Date(ms).toISOString();
const asRecs = (objs) => { let off = 0; return objs.map((obj) => { const r = { obj, offset: off }; off += JSON.stringify(obj).length + 1; return r; }); };
const usageOf = (evs) => evs.filter((e) => e.type === 'usage');
const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-perf-'));
const rm = (d) => fs.rmSync(d, { recursive: true, force: true });

// ------------------------------------------------------------------ AC10 omp

const OSID = 'omp-perf-1';
const oref = { adapterId: 'omp', path: '/x/omp-perf.jsonl', kind: 'jsonl', sessionHint: OSID };
const ompBase = () => [
  { type: 'session', version: 3, id: OSID, timestamp: iso(T0), cwd: '/home/demo/ompproj' },
  { type: 'model_change', id: 'm1', parentId: null, timestamp: iso(T0 + 10), model: 'z-ai/glm-4.7', provider: 'nvidia-nim' },
  { type: 'message', id: 'p1', parentId: 'm1', timestamp: iso(T0 + 20), message: { role: 'user', content: [{ type: 'text', text: 'go' }] } },
];
function ompAssistant(extra = {}, msgExtra = {}) {
  const message = { role: 'assistant', provider: 'nvidia-nim', model: 'z-ai/glm-4.7', stopReason: 'stop', content: [{ type: 'text', text: 'ok' }], ...msgExtra };
  return { type: 'message', id: 'p2', parentId: 'p1', timestamp: iso(T0 + 8000), message, ...extra };
}
const parseOmp = (objs) => omp.parse(oref, asRecs(objs), { now: T0 + 60_000, fileState: {} });

test('AC10 omp assistant message with duration/ttft/usage emits measured timing and reasoningTokens', () => {
  const usage = { input: 2000, output: 500, cacheRead: 10, cacheWrite: 0, reasoningTokens: 120, totalTokens: 2510, cost: { total: 0.01 } };
  const msg = ompAssistant({ duration: 6000, ttft: 1000 }, { usage, duration: 6000, ttft: 1000 });
  const ev = usageOf(parseOmp([...ompBase(), msg]));
  assert.ok(ev.length >= 1, 'a usage event is emitted');
  const u = ev.find((e) => e.durationMs === 6000) || ev[0];
  assert.equal(u.durationMs, 6000);
  assert.equal(u.ttftMs, 1000);
  assert.equal(u.speedBasis, 'measured');
  assert.equal(u.reasoningTokens, 120);
  assert.equal(u.tokens.out, 500);
  assert.equal(u.tokens.in, 2000);
  assert.equal(u.harness, 'omp');
  assert.equal(typeof u.key, 'string');
});

test('AC10 omp error assistant with HTTP 530 and an HTML errorMessage is sanitised', () => {
  const html = '<!DOCTYPE html><html><head><title>Tunnel error</title></head><body><h1>Error 530</h1><p>sk' + '-secret-should-not-leak</p></body></html>';
  const msg = ompAssistant({ errorStatus: 530 }, { stopReason: 'error', errorStatus: 530, errorMessage: html, usage: { input: 300, output: 0, cacheRead: 0, cacheWrite: 0 } });
  const ev = usageOf(parseOmp([...ompBase(), msg]));
  assert.ok(ev.length >= 1);
  const u = ev.find((e) => e.errorStatus === 530);
  assert.ok(u, 'a usage event carries errorStatus 530');
  assert.equal(u.errorText, 'HTML error page (status 530)');
  assert.ok(!String(u.errorText).includes('<'));
  assert.ok(!JSON.stringify(ev).includes('<h1>'), 'raw HTML never reaches events');
});

test('AC10 omp error assistant without a usage object still emits a zero-token usage event', () => {
  const msg = ompAssistant({}, { stopReason: 'error', errorMessage: 'Connection error.', errorStatus: 503 });
  const ev = usageOf(parseOmp([...ompBase(), msg]));
  assert.equal(ev.length, 1);
  assert.deepEqual({ in: 0, out: 0, cacheRead: 0, cacheWrite: 0 }, { in: ev[0].tokens.in || 0, out: ev[0].tokens.out || 0, cacheRead: ev[0].tokens.cacheRead || 0, cacheWrite: ev[0].tokens.cacheWrite || 0 });
  assert.equal(ev[0].errorStatus, 503);
  assert.ok(typeof ev[0].errorText === 'string' && ev[0].errorText.length <= 120 && !ev[0].errorText.includes('<'));
});

test('AC10 omp event keys are unchanged: unique, deterministic, same set with or without timing fields', () => {
  const usage = { input: 100, output: 40, cacheRead: 7, cacheWrite: 3 };
  const plain = parseOmp([...ompBase(), ompAssistant({}, { usage })]);
  const timed = parseOmp([...ompBase(), ompAssistant({ duration: 900, ttft: 100 }, { usage, duration: 900, ttft: 100 })]);
  assert.deepEqual(plain.map((e) => e.key), timed.map((e) => e.key), 'timing fields never change keys');
  assert.equal(new Set(timed.map((e) => e.key)).size, timed.length);
  assert.deepEqual(parseOmp([...ompBase(), ompAssistant({}, { usage })]).map((e) => e.key), plain.map((e) => e.key));
});

test('AC10 omp ordinary assistant without timing carries no speed fields', () => {
  const ev = usageOf(parseOmp([...ompBase(), ompAssistant({}, { usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 } })]));
  for (const u of ev) {
    assert.equal(u.speedBasis, undefined);
    assert.equal(u.durationMs, undefined);
    assert.equal(u.errorStatus, undefined);
  }
});

test('AC10 omp model_usage SQLite path adds timing fields only when the columns exist', async () => {
  const mk = (cols) => {
    const root = tmpRoot();
    const env = { home: root, platform: 'darwin', now: T0 + 3_600_000 };
    const p = omp.sqlite.path(env);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const db = new DatabaseSync(p);
    db.exec(`CREATE TABLE model_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, model TEXT, provider TEXT,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL, timestamp INTEGER, created_at INTEGER${cols})`);
    return { root, env, p, db };
  };
  const readAll = async (env, p) => {
    const ro = new DatabaseSync(p, { readOnly: true });
    try { return omp.sqlite.read(ro, null).events; } finally { ro.close(); }
  };
  const bare = mk('');
  const rich = mk(', duration INTEGER, ttft INTEGER');
  try {
    for (const t of [bare, rich]) {
      const cols = t === rich ? '(session_id, model, provider, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost, timestamp, created_at, duration, ttft) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)' : '(session_id, model, provider, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost, timestamp, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)';
      const args = ['s1', 'z-ai/glm-4.7', 'nvidia-nim', 100, 50, 0, 0, 0.1, T0, T0];
      if (t === rich) args.push(5000, 800);
      t.db.prepare(`INSERT INTO model_usage ${cols}`).run(...args);
      t.db.close();
    }
    const a = usageOf(await readAll(bare.env, bare.p));
    const b = usageOf(await readAll(rich.env, rich.p));
    assert.equal(a.length, 1);
    assert.equal(b.length, 1);
    assert.deepEqual(a[0].tokens, b[0].tokens);
    assert.equal(a[0].key, b[0].key, 'key unchanged by extra columns');
    assert.equal(a[0].durationMs, undefined);
    assert.equal(a[0].speedBasis, undefined);
    assert.equal(b[0].durationMs, 5000);
    assert.equal(b[0].ttftMs, 800);
    assert.equal(b[0].speedBasis, 'measured');
  } finally { rm(bare.root); rm(rich.root); }
});

// ------------------------------------------------------------------ AC11 claude

const CSID = 'cccccccc-1111-2222-3333-444444444444';
const cref = { adapterId: 'claude', path: `/x/${CSID}.jsonl`, kind: 'jsonl' };
const cusage = (out, extra = {}) => ({ input_tokens: 50, output_tokens: out, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...extra });
const toolResultUser = (ts, n = 1, idBase = 'tu') => ({
  type: 'user', uuid: `ur_${ts}`, sessionId: CSID, cwd: '/home/demo/proj', timestamp: iso(ts),
  message: { role: 'user', content: Array.from({ length: n }, (_, i) => ({ type: 'tool_result', tool_use_id: `${idBase}_${i}`, content: 'ok' })) },
});
const parseClaude = (objs, fileState = {}) => claude.parse(cref, asRecs(objs), { now: T0 + 3_600_000, fileState });
const lastUsage = (ev) => usageOf(ev).at(-1);

test('AC11 claude: single user prompt then assistant gives an estimated duration equal to the gap', () => {
  const ev = parseClaude([claudeUser({ sid: CSID, ts: T0 }), claudeAssistant({ sid: CSID, id: 'm1', ts: T0 + 4000, usage: cusage(100) })]);
  const u = lastUsage(ev);
  assert.equal(u.durationMs, 4000);
  assert.equal(u.speedBasis, 'estimated');
  assert.equal(u.ttftMs, undefined);
});

test('AC11 claude: a single tool_result before the assistant also yields an estimate from that result', () => {
  const ev = parseClaude([claudeUser({ sid: CSID, ts: T0 }), claudeAssistant({ sid: CSID, id: 'm1', ts: T0 + 1000, usage: cusage(100) }),
    toolResultUser(T0 + 2000), claudeAssistant({ sid: CSID, id: 'm2', ts: T0 + 7000, usage: cusage(60) })]);
  const u = usageOf(ev).find((e) => e.key.includes('m2'));
  assert.equal(u.durationMs, 5000);
  assert.equal(u.speedBasis, 'estimated');
});

test('AC11 claude: parallel tool results (two records or one record with two blocks) omit the estimate', () => {
  for (const results of [[toolResultUser(T0 + 2000), toolResultUser(T0 + 2100)], [toolResultUser(T0 + 2000, 2)]]) {
    const ev = parseClaude([claudeUser({ sid: CSID, ts: T0 }), claudeAssistant({ sid: CSID, id: 'm1', ts: T0 + 1000, usage: cusage(100) }),
      ...results, claudeAssistant({ sid: CSID, id: 'm2', ts: T0 + 7000, usage: cusage(60) })]);
    const u = usageOf(ev).find((e) => e.key.includes('m2'));
    assert.ok(u);
    assert.equal(u.durationMs, undefined);
    assert.equal(u.speedBasis, undefined);
  }
});

test('AC11 claude: no prior input in this read (tailer restart / offset resume) omits the estimate', () => {
  const ev = parseClaude([claudeAssistant({ sid: CSID, id: 'm1', ts: T0 + 4000, usage: cusage(100) })]);
  const u = lastUsage(ev);
  assert.equal(u.durationMs, undefined);
  assert.equal(u.speedBasis, undefined);
});

test('AC11 claude: gap bounds are (300ms, 10min] and output must be >=20', () => {
  const at = (gap, out) => lastUsage(parseClaude([claudeUser({ sid: CSID, ts: T0 }), claudeAssistant({ sid: CSID, id: `m${gap}_${out}`, ts: T0 + gap, usage: cusage(out) })]));
  assert.equal(at(300, 100).durationMs, undefined, 'gap of exactly 300ms is excluded');
  assert.equal(at(200, 100).durationMs, undefined);
  assert.equal(at(301, 100).durationMs, 301);
  assert.equal(at(600_000, 100).durationMs, 600_000, '10 minutes is included');
  assert.equal(at(600_001, 100).durationMs, undefined);
  assert.equal(at(5000, 19).durationMs, undefined, 'output below 20 omitted');
  assert.equal(at(5000, 20).durationMs, 5000);
  assert.equal(at(5000, 19).speedBasis, undefined);
});

test('AC11 claude: later streaming snapshots of one message id reuse the same base timestamp', () => {
  const ev = parseClaude([claudeUser({ sid: CSID, ts: T0 }),
    claudeAssistant({ sid: CSID, id: 'msg_S', ts: T0 + 3000, usage: cusage(30) }),
    claudeAssistant({ sid: CSID, id: 'msg_S', ts: T0 + 5000, usage: cusage(80), stop: 'end_turn' })]);
  const us = usageOf(ev);
  assert.equal(us.length, 2);
  assert.equal(us[0].key, us[1].key);
  assert.equal(us[0].durationMs, 3000);
  assert.equal(us[1].durationMs, 5000, 'measured from the original prompt, not from the first snapshot');
  assert.equal(us[1].speedBasis, 'estimated');
});

test('AC11 claude: event keys are identical with and without timing context', () => {
  const withPrompt = parseClaude([claudeUser({ sid: CSID, ts: T0 }), claudeAssistant({ sid: CSID, id: 'mk', ts: T0 + 4000, usage: cusage(100) })]);
  const without = parseClaude([claudeAssistant({ sid: CSID, id: 'mk', ts: T0 + 4000, usage: cusage(100) })]);
  assert.equal(lastUsage(withPrompt).key, lastUsage(without).key);
  assert.deepEqual(lastUsage(withPrompt).tokens, lastUsage(without).tokens);
});

// ------------------------------------------------------------------ AC11 codex

const XSID = '01a00000-0000-7000-8000-0000000000cc';
const tok = (i, c, o) => ({ input_tokens: i, cached_input_tokens: c, cache_write_input_tokens: 0, output_tokens: o, reasoning_output_tokens: 0, total_tokens: i + o });
const L = (ts, type, payload) => ({ timestamp: iso(ts), type, payload });
const codexHead = () => [
  L(T0 - 5000, 'session_meta', { id: XSID, cwd: '/home/demo/x', timestamp: iso(T0 - 5000), model_provider: 'openai' }),
  L(T0 - 4000, 'turn_context', { turn_id: 't1', cwd: '/home/demo/x', model: 'gpt-x' }),
];
const prompt = (ts) => [
  L(ts, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'do it' }] }),
  L(ts, 'event_msg', { type: 'user_message', message: 'do it' }),
];
const toolOut = (ts, id) => L(ts, 'response_item', { type: 'function_call_output', call_id: id, output: 'ok' });
const record = (ts, resp, out) => L(ts, 'token_usage_record', { thread_id: XSID, response_id: resp, usage: tok(1000, 0, out), thread_token_usage: tok(1000, 0, out) });
const countEv = (ts, total, out, cum) => L(ts, 'event_msg', { type: 'token_count', info: { total_token_usage: { total_tokens: cum }, last_token_usage: tok(1000, 0, out) } });

async function parseCodex(allObjs) {
  const root = tmpRoot();
  try {
    const dir = path.join(root, '.codex', 'sessions', '2026', '01', '15');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `rollout-2026-01-15T10-00-00-${XSID}.jsonl`);
    fs.writeFileSync(file, allObjs.map((o) => JSON.stringify(o)).join('\n') + '\n');
    const env = { home: root, platform: 'darwin', vars: {}, now: T0 + 3_600_000 };
    const refs = await codex.discover(env, { sinceMs: 0, maxDepth: 10, maxFiles: 1000 });
    const ref = refs.find((r) => r.path === file) || refs[0];
    assert.ok(ref, 'rollout discovered');
    return (objs, fileState = {}) => codex.parse(ref, asRecs(objs), { now: T0 + 3_600_000, fileState });
  } finally { /* removed by caller via process exit of tmp; cleaned below */ rmLater.push(root); }
}
const rmLater = [];
test.after(() => { for (const d of rmLater) rm(d); });

test('AC11 codex: a single prompt then token_usage_record carries an estimated duration', async () => {
  const parse = await parseCodex([L(T0, 'session_meta', { id: XSID })]);
  const ev = usageOf(parse([...codexHead(), ...prompt(T0), record(T0 + 4000, 'r1', 100)]));
  assert.equal(ev.length, 1);
  assert.equal(ev[0].durationMs, 4000);
  assert.equal(ev[0].speedBasis, 'estimated');
  assert.equal(ev[0].ttftMs, undefined);
});

test('AC11 codex: a single tool output before the record yields an estimate; two tool outputs omit it', async () => {
  const parse = await parseCodex([L(T0, 'session_meta', { id: XSID })]);
  const one = usageOf(parse([...codexHead(), ...prompt(T0), record(T0 + 1000, 'r1', 100), toolOut(T0 + 2000, 'c1'), record(T0 + 6000, 'r2', 80)]));
  assert.equal(one.length, 2);
  assert.equal(one[1].durationMs, 4000);
  assert.equal(one[1].speedBasis, 'estimated');
  const two = usageOf(parse([...codexHead(), ...prompt(T0), record(T0 + 1000, 'r1', 100), toolOut(T0 + 2000, 'c1'), toolOut(T0 + 2100, 'c2'), record(T0 + 6000, 'r2', 80)]));
  assert.equal(two.length, 2);
  assert.equal(two[1].durationMs, undefined);
  assert.equal(two[1].speedBasis, undefined);
});

test('AC11 codex: no prior input in this read, out-of-range gap, or output < 20 omit the estimate', async () => {
  const parse = await parseCodex([L(T0, 'session_meta', { id: XSID })]);
  const noInput = usageOf(parse([...codexHead(), record(T0 + 4000, 'r1', 100)]));
  assert.equal(noInput[0].durationMs, undefined);
  const tiny = usageOf(parse([...codexHead(), ...prompt(T0), record(T0 + 100, 'r1', 100)]));
  assert.equal(tiny[0].durationMs, undefined);
  const huge = usageOf(parse([...codexHead(), ...prompt(T0), record(T0 + 700_000, 'r1', 100)]));
  assert.equal(huge[0].durationMs, undefined);
  const small = usageOf(parse([...codexHead(), ...prompt(T0), record(T0 + 4000, 'r1', 19)]));
  assert.equal(small[0].durationMs, undefined);
  const edge = usageOf(parse([...codexHead(), ...prompt(T0), record(T0 + 4000, 'r1', 20)]));
  assert.equal(edge[0].durationMs, 4000);
});

test('AC11 codex: the estimate attaches only to the usage event that counts (record over token_count twin)', async () => {
  const parse = await parseCodex([L(T0, 'session_meta', { id: XSID })]);
  const ev = parse([...codexHead(), ...prompt(T0), record(T0 + 4000, 'r1', 100), countEv(T0 + 4000, 0, 100, 1100)]);
  const us = usageOf(ev);
  assert.equal(us.length, 1, 'token_count twin is ignored');
  assert.equal(us[0].durationMs, 4000);
  assert.equal(us[0].speedBasis, 'estimated');
});

test('AC11 codex: older builds (token_count only) attach the estimate to the counted event once', async () => {
  const parse = await parseCodex([L(T0, 'session_meta', { id: XSID })]);
  const ev = usageOf(parse([...codexHead(), ...prompt(T0), countEv(T0 + 3000, 0, 100, 1100), countEv(T0 + 3500, 0, 100, 1100)]));
  const keys = new Set(ev.map((e) => e.key));
  assert.equal(keys.size, 1, 'duplicate cumulative total counted once');
  const counted = ev.filter((e) => e.durationMs !== undefined);
  assert.ok(counted.length >= 1);
  assert.equal(counted[0].durationMs, 3000);
  assert.equal(counted[0].speedBasis, 'estimated');
});

// ------------------------------------------------------------------ AC21 docs

test('AC21 docs/ADAPTERS.md documents the optional usage fields and the measured/estimated rules', () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const t = fs.readFileSync(path.join(root, 'docs', 'ADAPTERS.md'), 'utf8');
  for (const f of ['durationMs', 'ttftMs', 'speedBasis', 'reasoningTokens', 'errorStatus', 'errorText']) assert.ok(t.includes(f), `documents ${f}`);
  assert.match(t, /measured/i);
  assert.match(t, /estimated/i);
  assert.match(t, /parallel/i, 'parallel tool results rule');
  assert.match(t, /optional/i);
});
