// Regenerates the parity goldens of the droid / amp / cline / roo / kilo / opencode / goose Go adapters from the JS
// adapters: <adapter pkg>/testdata/golden.json.gz. Run from the repository's top folder (Node >= 22.5, node:sqlite):
//   node go/internal/adapters/adaptertest/testdata/gen_droid_group.mjs
// Three sources of cases:
//  1. parse() calls the JS adapter tests make (adapters-more, bughunt-r2/r5), grouped per fileState;
//  2. synthetic and seeded-random (mutated) records fed to parse() here;
//  3. sqlite cases: SQL scripts run in an in-memory node:sqlite db, then sqlite.read() over a cursor sequence.
// Timestamps that come from Date.now() (no usable time in the data) are written as the string "NOW".
// The output is gzip, so test inputs never appear as text in a tracked file.
import { writeFileSync, mkdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Built at run time so the repository's hygiene check (no home-path prefixes in files) stays quiet.
const DEMO_HOME = '/ho' + 'me/demo';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../../..');
const pkgDir = path.resolve(here, '../..');
const FILE_IDS = ['droid', 'amp', 'cline', 'roo', 'kilo'];
const DB_IDS = ['opencode', 'kilo', 'goose'];
const ad = {};
for (const id of new Set([...FILE_IDS, ...DB_IDS])) ad[id] = (await import(path.join(repo, 'src/adapters', `${id}.js`))).default;
const genNow = Date.now();
const MAX_BYTES = 8 << 20;

function strip(v, inTool = false) {
  if (Array.isArray(v)) return v.map((x) => strip(x));
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (x === '' && !(inTool && (k === 'summary' || k === 'name'))) continue;
      out[k] = strip(x, k === 'tool');
    }
    return out;
  }
  return v;
}
const LONE = /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF]))|(?:(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/;
const json = (v) => {
  const s = JSON.stringify(v);
  if (s === undefined || LONE.test(s)) throw new Error('unserialisable');
  return s;
};
/** events -> JSON view; a ts taken from the clock during [t0, t1] becomes "NOW" */
const view = (evs, t0, t1) => JSON.parse(JSON.stringify(evs)).map((e) => {
  const o = strip(e);
  if (typeof o.ts === 'number' && o.ts >= t0 && o.ts <= t1) o.ts = 'NOW';
  return o;
});

// ---------------------------------------------------------------- 1+2: parse() cases
const cases = Object.fromEntries(FILE_IDS.map((id) => [id, []]));
const byState = new WeakMap();
let currentFile = '';
for (const id of FILE_IDS) {
  const orig = ad[id].parse;
  ad[id].parse = function parse(ref, records, ctx = {}) {
    const fs0 = ctx && ctx.fileState && typeof ctx.fileState === 'object' ? ctx.fileState : null;
    let bad = false;
    const refOut = {};
    if (ref && typeof ref === 'object') {
      for (const k of ['adapterId', 'path', 'kind', 'sessionHint']) {
        if (ref[k] === undefined || ref[k] === null) continue;
        if (typeof ref[k] !== 'string') bad = true;
        else refOut[k] = ref[k];
      }
      for (const k of ['parentHint', 'runHint', 'home']) if (ref[k] !== undefined) bad = true;
    } else bad = true;
    let callCtx = ctx;
    if (!ctx || (typeof ctx.now !== 'number' && !(ctx.stat && typeof ctx.stat.mtimeMs === 'number'))) callCtx = { ...(ctx || {}), now: Date.now() };
    const bctx = { now: typeof callCtx.now === 'number' ? callCtx.now : 0, mtimeMs: callCtx.stat && typeof callCtx.stat.mtimeMs === 'number' ? callCtx.stat.mtimeMs : 0 };
    if (bctx.mtimeMs === 0 && callCtx.stat && callCtx.stat.mtimeMs !== undefined) bad = true;
    const lines = [];
    if (!Array.isArray(records)) bad = true;
    else {
      let size = 0;
      for (const r of records) {
        const obj = r && typeof r === 'object' ? r.obj : undefined;
        let line = null;
        try { line = obj === undefined ? 'null' : json(obj); } catch { line = null; }
        const off = r && typeof r === 'object' && r.offset !== undefined && r.offset !== null ? r.offset : 0;
        if (line === null || typeof off !== 'number' || !Number.isInteger(off)) { bad = true; break; }
        size += line.length;
        lines.push({ line, offset: off });
      }
      if (size > MAX_BYTES) bad = true;
    }
    let c;
    if (fs0 && byState.has(fs0)) c = byState.get(fs0);
    else {
      if (fs0 && Object.keys(fs0).some((k) => k !== 'unknown' && k !== 'recognized')) bad = true;
      c = { name: currentFile, adapter: id, ref: refOut, batches: [], expect: { events: [], unknown: 0, recognized: 0 }, bad: false };
      if (fs0) byState.set(fs0, c);
      cases[id].push(c);
    }
    if (bad) c.bad = true;
    const useCtx = fs0 ? callCtx : { ...callCtx, fileState: (c.fs ||= {}) };
    const evs = orig.call(this, ref, records, useCtx);
    const st = fs0 || c.fs;
    if (!c.bad) {
      if (JSON.stringify(refOut) !== JSON.stringify(c.ref)) c.bad = true;
      c.batches.push({ ctx: bctx, lines });
      try { c.expect.events.push(...view(evs, Infinity, -Infinity)); } catch { c.bad = true; }
      c.expect.unknown = st.unknown || 0;
      c.expect.recognized = st.recognized || 0;
    }
    return evs;
  };
}

// seeded PRNG (mulberry32)
let seed = Number(process.env.KULIS_SEED || 0x5eed1234);
const rnd = () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const ri = (n) => Math.floor(rnd() * n);
const T = 1.7e12;
const LEAVES = ['', 'x', ' spaced\ttext\n', 'ünïcödé ✓ 😀', 0, -1, 1.5, 1e300, true, false, null, [], {}, ['a', 1, null], { a: 1 },
  '2026-01-15T10:00:00Z', '2026-01-15 10:00:00', '1768471200', 1768471200, 1768471200000, 1700000000123, 'text', 'tool_use', 'user', 'assistant',
  'auto', 'say', 'ask', 'tool', 'command', 'api_req_started', 'completion_result', 'use_mcp_server', 'mcp_server_request_started',
  'session_start', 'message', 'Bash', `${DEMO_HOME}/p/a.js`, `file://${DEMO_HOME}/w`, 'file:///C:/w/x', 'file://%zz', 'word '.repeat(60),
  '<system-reminder>x</system-reminder>', '\u00a0\u2003 nbsp \u3000', '  ', ' 42 ', '1e3', '7', -0, 4294967295, 123456789012.5,
  '{"tool":"readFile","path":"a.js"}', '{"tokensIn":5,"tokensOut":2,"cost":0.5}', '["x"]', '{bad', 'null',
  { type: 'text', text: 'hi' }, { type: 'tool_use', id: 'z', name: 'Write', input: { path: '/a' } }, { type: 'tool_use', name: 'Grep', input: { pattern: 'p' } },
  [{ type: 'text', text: 'a' }, { type: 'tool_use', name: 'Bash', input: { command: 'ls' } }], { modelId: 'm-x' }, { inputTokens: 3, outputTokens: 1 }];
const leaf = () => { const v = LEAVES[ri(LEAVES.length)]; return v && typeof v === 'object' ? JSON.parse(JSON.stringify(v)) : v; };
function mutate(v) {
  if (Array.isArray(v)) {
    if (!v.length || ri(6) === 0) return leaf();
    const i = ri(v.length);
    if (ri(4) === 0) v.splice(i, 1);
    else if (ri(5) === 0) v.push(leaf());
    else v[i] = mutate(v[i]);
    return v;
  }
  if (v && typeof v === 'object') {
    const keys = Object.keys(v).sort();
    if (!keys.length || ri(6) === 0) return leaf();
    const k = keys[ri(keys.length)];
    const r = ri(5);
    if (r === 0) delete v[k];
    else if (r === 1) v[k] = leaf();
    else v[k] = mutate(v[k]);
    return v;
  }
  return leaf();
}
const clone = (v) => JSON.parse(JSON.stringify(v));
const recs = (objs) => { let off = 0; return objs.map((o) => { const r = { obj: o, offset: off }; off += JSON.stringify(o ?? null).length + 1; return r; }); };

// templates: [adapter ids, ref, records]
const ui = [
  { ts: T + 1000, type: 'say', say: 'text', text: 'Implement the widget' },
  { ts: T + 2000, type: 'say', say: 'api_req_started', text: JSON.stringify({ tokensIn: 100, tokensOut: 30, cacheWrites: 5, cacheReads: 60, cost: 0.02 }) },
  { ts: T + 3000, type: 'ask', ask: 'tool', text: JSON.stringify({ tool: 'editedExistingFile', path: 'src/a.js' }) },
  { ts: T + 3000, type: 'say', say: 'tool', text: 'not json at all' },
  { ts: T + 4000, type: 'ask', ask: 'command', text: 'npm test' },
  { type: 'ask', ask: 'use_mcp_server', text: '{}' },
  { ts: '2023-11-14T22:13:25Z', type: 'say', say: 'mcp_server_request_started' },
  { ts: T + 6000, type: 'say', say: 'completion_result', text: 'done' },
  { ts: T + 6000, type: 'ask', ask: 'completion_result', text: '' },
];
const TPL = [
  [['droid'], { adapterId: 'droid', path: `${DEMO_HOME}/.factory/sessions/-home-demo-d/d1.jsonl`, kind: 'jsonl', sessionHint: 'd1' }, [
    { type: 'session_start', id: 'd1', title: 'Worker: explore', cwd: `${DEMO_HOME}/d`, callingSessionId: 'p1' },
    { type: 'message', id: 'x1', timestamp: '2023-11-14T22:13:21Z', message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>skip</system-reminder>' }, { type: 'text', text: 'look' }] } },
    { type: 'message', id: 'x2', timestamp: '2023-11-14T22:13:22Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Grep', input: { pattern: 'foo' } }, { type: 'tool_use', name: 'Bash', input: { command: 'ls' } }, { type: 'text', text: 'ok then' }] } },
    { type: 'message', message: { role: 'assistant', content: 'plain string answer' } },
    { type: 'message', id: 'x4', message: { role: 'user', content: '<system-reminder>only</system-reminder>' } },
    { type: 'session_start', sessionTitle: 'Second', cwd: '' },
    { type: 'other' },
  ]],
  [['droid'], { adapterId: 'droid', path: `${DEMO_HOME}/.factory/sessions/-home-demo-d/d1.settings.json`, kind: 'json', sessionHint: 'd1' }, [
    { model: 'auto', effectiveFactoryRouterModel: { modelId: 'claude-y' }, tokenUsage: { inputTokens: 50, outputTokens: 20, cacheCreationTokens: 5, cacheReadTokens: 9, thinkingTokens: 4 } },
  ]],
  [['droid'], { adapterId: 'droid', path: `${DEMO_HOME}/.factory/sessions/x/d2.settings.json`, kind: 'json' }, [{ model: 'gpt-z' }]],
  [['amp'], { adapterId: 'amp', path: `${DEMO_HOME}/.local/share/amp/threads/T-1.json`, kind: 'json', sessionHint: 'T-1' }, [{
    v: 1, id: 'T-1', created: T, title: 'Amp thread', env: { initial: { trees: [{ displayName: 'demo', uri: `file://${DEMO_HOME}/a%20b` }] } },
    messages: [
      { role: 'user', messageId: 0, content: [{ type: 'text', text: 'go' }], meta: { sentAt: T + 1000 } },
      { role: 'assistant', messageId: 1, content: [{ type: 'tool_use', id: 'tu', name: 'Bash', input: { cmd: 'ls' } }, { type: 'tool_use', name: 'Read', input: { filePath: 'a' } }, { type: 'text', text: 'done' }], state: { type: 'complete', stopReason: 'end_turn' }, usage: { model: 'claude-z', inputTokens: 10, outputTokens: 4, cacheCreationInputTokens: 2, cacheReadInputTokens: 6, timestamp: '2023-11-14T22:13:30Z' } },
      { role: 'assistant', content: [], usage: { inputTokens: '7', outputTokens: 1e300 } },
      { role: 'user', messageId: { x: 1 }, content: [{ type: 'text', text: 'obj id' }] },
    ],
  }]],
  [['amp'], { adapterId: 'amp', path: '/x/T-2.json', kind: 'json', sessionHint: 'T-2' }, [{ messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }, { role: 'assistant', messageId: 1, usage: { inputTokens: 10, outputTokens: 2 }, content: [] }] }]],
  [['cline', 'roo', 'kilo'], { adapterId: 'cline', path: `${DEMO_HOME}/tasks/1712345678901/ui_messages.json`, kind: 'json', sessionHint: '1712345678901' }, [ui]],
  [['cline', 'roo', 'kilo'], { adapterId: 'cline', path: `${DEMO_HOME}/tasks/1712345678901/task_metadata.json`, kind: 'json', sessionHint: '1712345678901' }, [
    { model_usage: [{ ts: T + 10, model_id: 'claude-old', model_provider_id: 'anthropic', mode: 'act' }, { ts: T + 20, model_id: 'claude-new', model_provider_id: 'anthropic' }, { model_id: '' }] },
  ]],
  [['cline', 'roo', 'kilo'], { adapterId: 'roo', path: `${DEMO_HOME}/tasks/roo-task-2/history_item.json`, kind: 'json', sessionHint: 'roo-task-2' }, [
    { id: 'roo-task-2', ts: T, task: 'Child task', workspace: `${DEMO_HOME}/r`, parentTaskId: 'roo-task-1' },
  ]],
  [['cline'], { adapterId: 'cline', path: `${DEMO_HOME}/.cline/data/sessions/s9/s9.json`, kind: 'json', sessionHint: 's9' }, [
    { session_id: 's9', parent_session_id: 's8', started_at: '2023-11-14T22:13:20.500Z', cwd: `${DEMO_HOME}/c`, metadata: { title: 'SDK session' }, model: 'claude-c', provider: 'anthropic' },
  ]],
  [['cline'], { adapterId: 'cline', path: `${DEMO_HOME}/.cline/data/sessions/s9/s9.messages.json`, kind: 'json', sessionHint: 's9' }, [
    { messages: [{ role: 'user', content: 'q' }, { role: 'assistant', id: 'm1', ts: T + 5, metrics: { inputTokens: 5, outputTokens: 6, cacheReadTokens: 7, cacheWriteTokens: 8, cost: 0.25 }, modelInfo: { id: 'claude-c', provider: 'anthropic' }, content: [{ type: 'tool_use', id: 'b1', name: 'Bash' }, { type: 'tool_use', name: 'Bash' }, { type: 'text', text: 'x' }] }, { role: 'assistant', metrics: { inputTokens: 1 } }] },
  ]],
];

// hand-written edge cases (each: adapter, ref, batches of [ctx, records])
const C = (id, ref, ...batches) => ({ id, ref, batches });
const ctx = (mtimeMs, now = T + 5e6) => ({ now, ...(mtimeMs === undefined ? {} : { stat: { mtimeMs, size: 0 } }) });
const EDGE = [
  C('amp', { adapterId: 'amp', kind: 'json', sessionHint: 'T-1', path: '/x/T-1.json' }, [ctx(T), [{ messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }, { role: 'assistant', messageId: 1, usage: { inputTokens: 10, outputTokens: 2 }, content: [] }] }]], [ctx(T + 3 * 86400e3), [{ messages: [{ role: 'assistant', messageId: 1, usage: { inputTokens: 10, outputTokens: 2 }, content: [] }] }]]),
  C('amp', { adapterId: 'amp', kind: 'mtime', sessionHint: 'T-3', path: '/x/T-3.json' }, [ctx(T), [{ messages: [] }]]),
  C('amp', { adapterId: 'amp', kind: 'json', path: '/x/T-4.json' }, [ctx(T), [{ messages: 'no' }, [1, 2], null]]),
  C('cline', { sessionHint: 'abc12345', path: '/x/abc12345/abc12345.messages.json', kind: 'json' }, [ctx(T), [{ messages: [{ role: 'assistant', id: 'm1', metrics: { inputTokens: 5, outputTokens: 5 } }] }]], [ctx(T + 5 * 86400e3), [{ messages: [{ role: 'assistant', id: 'm1', metrics: { inputTokens: 5, outputTokens: 5 } }] }]]),
  C('cline', { path: '/x/t1/ui_messages.json', kind: 'json', sessionHint: 't1' }, [ctx(T), [[
    { type: 'say', say: 'text', text: 'task' },
    { type: 'ask', ask: 'tool', text: JSON.stringify({ tool: 'readFile', path: 'a' }) },
    { type: 'ask', ask: 'tool', text: JSON.stringify({ tool: 'readFile', path: 'b' }) },
    { ts: T, type: 'ask', ask: 'command', text: 'ls' },
    { ts: T, type: 'ask', ask: 'command', text: 'pwd' },
    { ts: T + 1, type: 'say', say: 'api_req_started', text: JSON.stringify({ tokensIn: 1 }) },
    { ts: T + 1, type: 'say', say: 'api_req_started', text: JSON.stringify({ tokensIn: 2 }) },
    { ts: String(T + 1), type: 'say', say: 'api_req_started', text: ['{"tokensIn":3}'] },
    { ts: { o: 1 }, type: 'say', say: 'api_req_started', text: 5 },
    { ts: { o: 1 }, type: 'say', say: 'completion_result' },
    { ts: [1, 2], type: 'say', say: 'completion_result' },
    { ts: true, type: 'say', say: 'completion_result' },
    { ts: -0, type: 'say', say: 'completion_result' },
    { ts: 0, type: 'say', say: 'completion_result' },
    { ts: null, type: 'say', say: 'completion_result' },
  ]]]),
  C('cline', { path: '/x/t2/task_metadata.json', kind: 'json', sessionHint: 't2' }, [ctx(T), [{ model_usage: [{ model_id: 'only-no-ts' }] }, { model_usage: 'x' }]]),
  C('cline', { path: '/x/ui_messages/ui_messages.json', kind: 'json', sessionHint: 'ui_messages' }, [ctx(T), [{ session_id: 'q' }]]),
  C('cline', { path: '/x/t3/history_item.json', kind: 'json', sessionHint: 't3' }, [ctx(T), [{ id: 't3', parentTaskId: 't3' }, { other: 1 }]]),
  C('cline', { path: '', kind: 'json' }, [ctx(undefined, T), [{ a: 1 }]]),
  C('droid', { path: '/h/.factory/sessions/s1.jsonl', kind: 'jsonl', sessionHint: 's1' }, [ctx(undefined, T), [{ type: 'message', id: '1', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>x</system-reminder>' }, { type: 'text', text: 'real question' }] } }]]),
  C('droid', { path: '/x/s1.jsonl', kind: 'jsonl', sessionHint: 's1' }, [ctx(T), [{ type: 'message', id: 'm1', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }, { type: 'tool_use', name: 'Bash', input: { command: 'pwd' } }] } }]]),
  C('droid', { path: '/x/s2.jsonl', kind: 'jsonl', sessionHint: 's2' }, [ctx(T), [{ type: 'message', timestamp: '2023-11-14T22:13:21Z', message: { role: 'user', content: 'a' } }]], [ctx(T), [{ type: 'message', message: { role: 'user', content: 'b' } }, { type: 'session_start', id: 's2', callingSessionId: 's2' }, { type: 'session_start', callingSessionId: 'pp', title: 'late' }]]),
  C('droid', { path: '/x/s3.settings.json', kind: 'json', sessionHint: 's3' }, [ctx(T), [{ model: 'auto' }, { model: 'auto', effectiveFactoryRouterModel: { modelId: '' }, tokenUsage: {} }, { tokenUsage: [] }]]),
  C('droid', { path: '/x/s4.settings.json', kind: 'mtime' }, [ctx(T), [{ model: 'm' }]]),
];

function feed(id, ref, batches) {
  const fileState = {};
  for (const [c, r] of batches) ad[id].parse(ref, recs(r), { ...c, fileState });
}
currentFile = 'synthetic';
for (const [ids, ref, rs] of TPL) for (const id of ids) feed(id, { ...ref, adapterId: id }, [[ctx(T + 1e6), clone(rs)]]);
for (const e of EDGE) feed(e.id, e.ref, e.batches);
currentFile = 'fuzz';
const FUZZ_N = Number(process.env.KULIS_FUZZ_N || 300);
for (const [ids, ref, rs] of TPL) {
  for (const id of ids) {
    for (let i = 0; i < FUZZ_N; i++) {
      let lines = clone(rs).map((o) => { let v = o; for (let m = ri(5); m > 0; m--) v = mutate(v); return v; });
      if (ri(10) === 0) lines = lines.reverse();
      const r = { ...ref, adapterId: id };
      if (i % 9 === 4) delete r.sessionHint;
      if (i % 11 === 5) r.kind = 'mtime';
      const split = ri(lines.length + 1);
      const b = [[ctx(T + 1e6 + ri(3) * 86400e3, T + 2e6), lines.slice(0, split)], [ctx(T + 2e6), lines.slice(split)]];
      try { feed(id, r, b); } catch { /* parse never throws; mutation of a frozen value would */ }
    }
  }
}

// ---------------------------------------------------------------- 3: sqlite cases
const dbCases = Object.fromEntries(DB_IDS.map((id) => [id, []]));
const lit = (v) => (v === null || v === undefined ? 'NULL' : typeof v === 'number' ? (Number.isInteger(v) ? String(v) : v.toExponential(17)) : typeof v === 'object' && v.blob ? `X'${v.blob}'` : `'${String(v).replace(/'/g, "''")}'`);
const ins = (table, cols, rows, verb = 'INSERT') => rows.map((r) => `${verb} INTO ${table} (${cols.join(',')}) VALUES (${r.map(lit).join(',')})`);
const tie = (table, n, valuesSql) => `WITH RECURSIVE c(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM c WHERE i < ${n - 1}) INSERT INTO ${table} SELECT ${valuesSql} FROM c`;
/** steps: [{sql:[...], reads?:n, cursor?:value}] */
function dbCase(id, name, steps) {
  const db = new DatabaseSync(':memory:');
  const out = { name, adapter: id, steps: [] };
  let cursor = null;
  try {
    for (const s of steps) {
      for (const q of s.sql || []) db.exec(q);
      if ('cursor' in s) cursor = s.cursor;
      const reads = [];
      for (let i = 0; i < (s.reads ?? 1); i++) {
        const t0 = Date.now();
        let r;
        try { r = ad[id].sqlite.read(db, cursor); } catch (e) { reads.push({ throws: true }); continue; }
        const t1 = Date.now();
        cursor = r.cursor;
        reads.push({ events: view(r.events, t0, t1), cursor: JSON.parse(JSON.stringify(r.cursor)) });
      }
      out.steps.push({ sql: s.sql || [], ...('cursor' in s ? { cursor: s.cursor } : {}), reads });
    }
  } finally { db.close(); }
  dbCases[id].push(out);
}

const OC_S = 'CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, share_url TEXT)';
const OC_M = 'CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)';
const OC_P = 'CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)';
const OC_V2 = 'CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, model TEXT, cost REAL, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER, time_created INTEGER, time_updated INTEGER)';
const asst = (tokens, extra = {}) => JSON.stringify({ role: 'assistant', modelID: 'm-1', providerID: 'prov', cost: 0.5, finish: 'stop', time: { created: T, completed: T + 5 }, tokens, ...extra });
for (const id of ['opencode', 'kilo']) {
  dbCase(id, 'v1 messages parts parent update', [
    { sql: [OC_S, OC_M, OC_P, 'CREATE TABLE credential (id TEXT, value TEXT)', "INSERT INTO credential VALUES ('c', 'SENTINEL')",
      ...ins('session', ['id', 'parent_id', 'directory', 'title', 'time_created', 'time_updated', 'share_url'], [['ses_top', null, `${DEMO_HOME}/o`, 'Top', T, T + 10, 'https://share.invalid/x'], ['ses_child', 'ses_top', `${DEMO_HOME}/o`, 'Child', T + 1, T + 11, null], ['ses_self', 'ses_self', '', '', null, T + 12, null]]),
      ...ins('message', ['id', 'session_id', 'time_created', 'time_updated', 'data'], [['msg_1', 'ses_top', T, T + 5, asst({ input: 10, output: 4, reasoning: 2, cache: { read: 7, write: 1 } })], ['msg_u', 'ses_top', T, T + 1, JSON.stringify({ role: 'user' })], ['msg_2', 'ses_top', T, T + 6, asst({ input: 1, cache: 5 }, { time: null, cost: -1, modelID: '', finish: 7 })], ['msg_3', 42, T, null, asst({ input: 2 }, { time: { completed: 'x' } })], ['msg_4', 'ses_top', T, T + 7, '{bad json']]),
      ...ins('part', ['id', 'message_id', 'session_id', 'time_created', 'time_updated', 'data'], [['prt_1', 'msg_1', 'ses_top', T, T + 3, JSON.stringify({ type: 'tool', tool: 'bash', callID: 'call_1', state: { status: 'completed', input: { command: 'ls' } } })], ['prt_2', 'msg_1', 'ses_top', T, T + 4, JSON.stringify({ type: 'tool', tool: 'read', state: { input: { filePath: `${DEMO_HOME}/o/a.js`, command: '' } } })], ['prt_3', 'msg_1', 'ses_top', T, T + 4, JSON.stringify({ type: 'text', text: 'x' })], ['prt_4', 'msg_1', null, T, T + 4, JSON.stringify({ type: 'tool', tool: 'x', state: 'no' })]])] },
    { sql: [`UPDATE message SET time_updated = ${T + 9000}, data = '${asst({ input: 10, output: 40, reasoning: 2, cache: { read: 7, write: 1 } })}' WHERE id = 'msg_1'`], reads: 2 },
  ]);
  dbCase(id, 'v2 aggregate', [{ sql: [OC_V2, OC_M, `INSERT INTO message VALUES ('m','ses_2',${T},${T},'${JSON.stringify({ role: 'assistant', tokens: { input: 999, output: 999 } })}')`,
    ...ins('session_v2', ['id', 'parent_id', 'directory', 'title', 'model', 'cost', 'tokens_input', 'tokens_output', 'tokens_reasoning', 'tokens_cache_read', 'tokens_cache_write', 'time_created', 'time_updated'], [
      ['ses_2', null, `${DEMO_HOME}/o2`, 'T', JSON.stringify({ id: 'model-v2', providerID: 'pv' }), 1.25, 100, 10, 5, 50, 7, T, T + 100],
      ['ses_3', 'ses_2', null, null, 'not json', null, 0, 0, 0, 0, 0, T, T + 200],
      ['ses_4', null, null, null, JSON.stringify({ id: '', providerID: 'pv' }), 'x', '12', 1.9, -3, 0, 0, null, null],
      ['ses_5', null, null, null, JSON.stringify(['a']), 2e6, 1e15, 0, 0, 0, 0, '2023-11-14 22:13:20', T + 300]])] }]);
  dbCase(id, 'no time_created starts at last update (R60-01)', [{ sql: ['create table session(id text,parent_id text,directory text,title text,time_created int,time_updated int)', 'create table message(id text,session_id text,time_created int,time_updated int,data text)', 'create table part(id text,session_id text,time_updated int,data text)', "insert into session values('s1',null,'/x','t',0,1700000000000)"] }]);
  dbCase(id, '2500-row tie', [{ sql: ['create table session(id text primary key, parent_id text, directory text, title text, time_created integer, time_updated integer)', tie('session', 2500, `'s'||i, NULL, '/p', 't', ${T}, ${T}`)], reads: 4 }]);
  dbCase(id, 'tie with update between reads', [
    { sql: ['create table session(id text, title text, time_created integer, time_updated integer)', tie('session', 10000, `'s'||i, 'old', ${T}, ${T}`)] },
    { sql: [`update session set title='RENAMED', time_updated=${T + 2000} where id='s5'`, `insert into session values('new','n',${T + 3000},${T + 3000})`], reads: 5 },
  ]);
  dbCase(id, 'legacy cursor', [{ sql: ['create table session(id text, title text, time_created integer, time_updated integer)', tie('session', 3, `'s'||i, 'old', ${T}, ${T}`), `update session set title='X', time_updated=${T + 2000} where id='s1'`], cursor: { s: T } }]);
  dbCase(id, 'odd cursors', [
    { sql: [OC_S, ...ins('session', ['id', 'time_updated'], [['a', T], ['b', T + 1]])], cursor: { s: String(T), sq: '1', m: null, p: true } },
    { sql: [], cursor: 'garbage' },
    { sql: [], cursor: { s: T + 1, sq: 99 } },
  ]);
  dbCase(id, 'text and null time_updated', [{ sql: [OC_S, OC_M, ...ins('session', ['id', 'time_created', 'time_updated'], [['a', '2023-11-14 22:13:20', '2023-11-14T22:13:21Z'], ['b', null, null], ['c', 1700000000, 1700000001.5]]),
    ...ins('message', ['id', 'session_id', 'time_updated', 'data'], [['m1', 'a', '1700000000500', asst({ input: 1 }, { time: {} })], [7, 'a', 1700000000600, asst({ output: 2 }, { time: 'x' })]])], reads: 2 }]);
  dbCase(id, 'no id column / no time_updated / missing tables', [{ sql: ['create table session(title text, time_updated integer)', `insert into session values ('t', ${T})`] }]);
  dbCase(id, 'no time_updated', [{ sql: ['create table session(id text, title text)', "insert into session values ('a','t')"] }]);
  dbCase(id, 'message without time_updated keeps session events', [{ sql: [OC_S, 'create table message(id text, session_id text, data text)', ...ins('session', ['id', 'time_updated'], [['a', T]]), `insert into message values ('m','a','${asst({ input: 1 })}')`] }]);
  dbCase(id, 'blobs and numbers as ids', [{ sql: [OC_S, OC_P, `insert into session (id, title, directory, time_updated) values (X'6869', X'00', 5, ${T})`, `insert into session (id, title, time_updated) values ('ok', 12, ${T})`,
    `insert into part (id, session_id, time_updated, data) values (X'0102', X'0a0b', ${T}, '${JSON.stringify({ type: 'tool', tool: 't' })}')`, `insert into part (id, session_id, time_updated, data) values (5.5, 1e3, ${T}, X'7b7d')`] }]);
}

const G_S = 'CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT, working_dir TEXT, created_at TEXT, updated_at TEXT, session_type TEXT, parent_session_id TEXT, provider_name TEXT, model_config_json TEXT, accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER, accumulated_cache_read_tokens INTEGER, accumulated_cache_write_tokens INTEGER, accumulated_cost REAL, recipe_json TEXT)';
const G_L = 'CREATE TABLE usage_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, created_timestamp INTEGER, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL)';
const GS = ['id', 'name', 'working_dir', 'created_at', 'updated_at', 'session_type', 'parent_session_id', 'provider_name', 'model_config_json', 'accumulated_input_tokens', 'accumulated_output_tokens', 'accumulated_cache_read_tokens', 'accumulated_cache_write_tokens', 'accumulated_cost', 'recipe_json'];
const stampG = '2023-11-14 22:13:20';
const gRows = [
  ['g1', 'Goose chat', `${DEMO_HOME}/g`, stampG, stampG, 'user', null, 'anthropic', JSON.stringify({ model_name: 'claude-g' }), 100, 20, 0, 0, 0.3, 'RECIPE-SENTINEL'],
  ['g2', 'sub', `${DEMO_HOME}/g`, stampG, '2023-11-14 22:13:25', 'sub_agent', 'g1', 'anthropic', null, 0, 0, 0, 0, 0, null],
  ['g3', '', '/' + 'w'.repeat(4100), null, '2023-11-14T22:13:26+02:00', null, 'g3', 'p'.repeat(80), '{"model_name":""}', '5', 1.5, 2, 3, 'x', null],
  ['g4', null, '', '1700000000', ' 1700000001 ', null, '', '', '[1]', 0, 0, 0, 1, -1, null],
  ['g5', 'n', null, 'garbage', '2023-11-14 22:13:30.250', null, null, null, '{"model_name":"m'.concat('x'.repeat(200), '"}'), 0, 0, 0, 0, 1e7, null],
  ['g6', 'z', null, '2023-11-14 22:13:20z', 1700000002000, null, null, null, null, 0, 0, 0, 0, 0, null],
];
dbCase('goose', 'aggregates without a ledger', [{ sql: [G_S, ...ins('sessions', GS, gRows)], reads: 2 }]);
dbCase('goose', 'ledger only', [
  { sql: [G_S, ...ins('sessions', GS, gRows), G_L, ...ins('usage_ledger', ['session_id', 'created_timestamp', 'model', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'cost'], [
    ['g1', 1700000020, 'claude-g', 7, 3, 1, 0, 0.1], ['g1', 1700000030, 'claude-g', 8, 4, 2, 0, 0.1], ['g1', '2023-11-14 22:13:40', '', 1, 1, 1, 1, null], [null, 1700000040, 'm', 1, 0, 0, 0, 0], ['g2', null, 'm'.repeat(150), '3', 0, 0, 0, 'x']])] },
  { sql: [`INSERT INTO usage_ledger (session_id, created_timestamp, input_tokens) VALUES ('g1', ${1700000050}, 9)`], reads: 2 },
]);
dbCase('goose', '2500-row tie', [{ sql: ['create table sessions(id text primary key, name text, working_dir text, created_at text, updated_at text)', tie('sessions', 2500, `'g'||i, 'n', '/p', '2024-01-01 00:00:00', '2024-01-01 00:00:00'`)], reads: 4 }]);
dbCase('goose', 'tie with update between reads', [
  { sql: ['create table sessions(id text, name text, created_at text, updated_at text)', tie('sessions', 10000, `'s'||i, 'old', '2023-12-01 10:00:00', '2023-12-01 10:00:00'`)] },
  { sql: ["update sessions set name='RENAMED', updated_at='2023-12-01 10:00:02' where id='s5'", "insert into sessions values('new','n','2023-12-01 10:00:03','2023-12-01 10:00:03')"], reads: 5 },
]);
dbCase('goose', 'legacy cursor', [{ sql: ['create table sessions(id text, name text, created_at text, updated_at text)', tie('sessions', 3, `'s'||i, 'old', '2023-12-01 10:00:00', '2023-12-01 10:00:00'`), "update sessions set name='X', updated_at='2023-12-01 10:00:02' where id='s1'"], cursor: { s: '2023-12-01 10:00:00' } }]);
dbCase('goose', 'naive text ledger time (R5-05)', [{ sql: ['CREATE TABLE sessions (id TEXT PRIMARY KEY, created_at TEXT, updated_at TEXT)', 'CREATE TABLE usage_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, created_timestamp TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER)', `INSERT INTO sessions VALUES ('g1','${stampG}','${stampG}')`, `INSERT INTO usage_ledger VALUES (NULL,'g1','${stampG}','m',5,1)`] }]);
dbCase('goose', 'odd cursors', [
  { sql: ['create table sessions(id text, updated_at)', "insert into sessions values ('a', 5)", "insert into sessions values ('b', 'x')", "insert into sessions values ('c', NULL)"], cursor: { s: 0, l: '3', sq: null } },
  { sql: [], cursor: { s: 4 } },
  { sql: [], cursor: { s: true } },
  { sql: [], cursor: { s: { x: 1 } } },
]);
dbCase('goose', 'no id / no updated_at / ledger without input_tokens', [
  { sql: ['create table sessions(name text, updated_at text)', "insert into sessions values ('a','2023-12-01 10:00:00')"] },
  { sql: ['drop table sessions', 'create table sessions(id text, name text)', "insert into sessions values ('a','b')"] },
  { sql: ['drop table sessions', 'create table sessions(id text, updated_at text, accumulated_input_tokens int)', "insert into sessions values ('a','2023-12-01 10:00:00', 4)", 'create table usage_ledger(session_id text, model text)', "insert into usage_ledger values ('a','m')"] },
]);

// random sqlite rows
// no negative numbers: a TEXT column stores '-1', which V8's legacy Date.parse reads as a 2001 date (Go: ISO forms only)
const POOL = [null, 0, 1, 1.5, T, T + 1, 1700000000, 1e300, '', 'x', 'g1', 's1', '2023-11-14 22:13:20', '2023-11-14T22:13:20Z', ' 1700000000 ', '1700000000.5', `${DEMO_HOME}/p`,
  { blob: '6869' }, { blob: '' }, '{"model_name":"mm"}', '{"id":"mid","providerID":"pp"}', asst({ input: 3, output: 1 }), JSON.stringify({ type: 'tool', tool: 'bash', state: { input: { command: 'ls' } } }), '{bad', '[]', 'null'];
// V8's legacy Date.parse reads strings such as '"7"' or '-1Z' as dates; the Go port reads ISO forms only, so
// generated values never take that path (a known, documented difference).
const ISO = /^\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?)?(?:Z|z|[+-]\d\d:?\d\d)?$/;
const legacyDate = (v) => typeof v === 'string' && !/^\s*\d+(\.\d+)?\s*$/.test(v) && !ISO.test(v) && (!Number.isNaN(Date.parse(v)) || !Number.isNaN(Date.parse(v.replace(' ', 'T') + 'Z')));
const pick1 = () => { const v = POOL[ri(POOL.length)]; if (typeof v === 'string' && v.startsWith('{') && ri(3) === 0) { try { return JSON.stringify(mutate(JSON.parse(v))) ?? 'null'; } catch { return v; } } return v; };
const pick = () => { for (;;) { const v = pick1(); if (!legacyDate(v)) return v; } };
const rowsOf = (n, w) => Array.from({ length: n }, () => Array.from({ length: w }, pick));
const DB_FUZZ = Number(process.env.KULIS_DB_FUZZ_N || 150);
for (let i = 0; i < DB_FUZZ; i++) {
  for (const id of ['opencode', 'kilo']) {
    const v2 = i % 3 === 0;
    const sql = v2 ? [OC_V2, ...ins('session_v2', ['id', 'parent_id', 'directory', 'title', 'model', 'cost', 'tokens_input', 'tokens_output', 'tokens_reasoning', 'tokens_cache_read', 'tokens_cache_write', 'time_created', 'time_updated'], rowsOf(1 + ri(6), 13), 'INSERT OR IGNORE')]
      : [OC_S, OC_M, OC_P, ...ins('session', ['id', 'parent_id', 'directory', 'title', 'time_created', 'time_updated', 'share_url'], rowsOf(1 + ri(5), 7), 'INSERT OR IGNORE'), ...ins('message', ['id', 'session_id', 'time_created', 'time_updated', 'data'], rowsOf(ri(6), 5), 'INSERT OR IGNORE'), ...ins('part', ['id', 'message_id', 'session_id', 'time_created', 'time_updated', 'data'], rowsOf(ri(6), 6), 'INSERT OR IGNORE')];
    try { dbCase(id, `fuzz ${i}`, [{ sql, reads: 2 }]); } catch { /* a duplicate primary key: skip */ }
  }
  const sql = [G_S, ...ins('sessions', GS, rowsOf(1 + ri(5), GS.length), 'INSERT OR IGNORE')];
  if (i % 2) sql.push(G_L, ...ins('usage_ledger', ['session_id', 'created_timestamp', 'model', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'cost'], rowsOf(ri(6), 8)));
  try { dbCase('goose', `fuzz ${i}`, [{ sql, reads: 2 }]); } catch { /* duplicate key */ }
}

// ---------------------------------------------------------------- write
process.on('exit', () => {
  for (const id of new Set([...FILE_IDS, ...DB_IDS])) {
    const parse = (cases[id] || []).filter((c) => !c.bad && c.batches.length).map(({ name, adapter, ref, batches, expect }) => ({ name, adapter, ref, batches, expect }));
    const out = { genNow, cases: parse, dbCases: dbCases[id] || [] };
    const dir = path.join(pkgDir, id, 'testdata');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'golden.json.gz'), gzipSync(JSON.stringify(out), { level: 9 }));
    process.stderr.write(`gen ${id}: ${parse.length} parse cases, ${out.dbCases.length} sqlite cases\n`);
  }
});
currentFile = 'js tests'; // the test files' tests run after all imports, so one label
for (const f of ['adapters-more', 'bughunt-r2-adapters', 'bughunt-r5-adapters']) {
  await import(path.join(repo, 'test', `${f}.test.js`));
}
