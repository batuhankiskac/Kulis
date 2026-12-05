// AC3: Claude adapter (spec-only tests).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import claude from '../src/adapters/claude.js';
import { makeFakeHome, claudeAssistant, claudeUser, T0 } from './fixtures/make.js';

const mkenv = (home) => ({ home, platform: 'darwin', now: T0 + 3_600_000 });
const opts = { sinceMs: 0, maxDepth: 10, maxFiles: 1000 };
const SID = 'aaaaaaaa-1111-2222-3333-444444444444';
const proj = '-home-demo-proj';

async function readRecords(file) {
  const text = await fs.readFile(file, 'utf8');
  let off = 0;
  return text.split('\n').filter(Boolean).map((l) => { const r = { obj: JSON.parse(l), offset: off }; off += Buffer.byteLength(l) + 1; return r; });
}
const parseFile = async (ref, now) => {
  const fileState = {};
  const events = claude.parse(ref, await readRecords(ref.path), { now, fileState });
  return { events, fileState };
};
// Minimal replace-by-key model of the store contract: sum of usage events, one per key.
function foldTokens(events) {
  const byKey = new Map();
  for (const e of events) if (e.type === 'usage') byKey.set(e.key, e);
  const t = { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 };
  for (const e of byKey.values()) for (const k of Object.keys(t)) t[k] += e.tokens[k] || 0;
  return t;
}

test('AC3 streaming lines sharing message.id yield the same key; last usage wins', async () => {
  const lines = [
    claudeAssistant({ sid: SID, id: 'msg_A', ts: T0, usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 } }),
    claudeAssistant({ sid: SID, id: 'msg_A', ts: T0 + 500, usage: { input_tokens: 10, output_tokens: 42, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 }, stop: 'end_turn' }),
  ];
  const { home, cleanup } = await makeFakeHome({ claude: { files: { [`projects/${proj}/${SID}.jsonl`]: lines } } });
  try {
    const refs = claude.discover(mkenv(home), opts);
    const ref = refs.find((r) => r.path.endsWith(`${SID}.jsonl`));
    assert.ok(ref, 'main transcript discovered');
    assert.equal(ref.kind, 'jsonl');
    const { events } = await parseFile(ref, T0 + 1000);
    const usage = events.filter((e) => e.type === 'usage');
    assert.equal(usage.length, 2);
    assert.equal(usage[0].key, usage[1].key);
    assert.match(usage[0].key, /^claude:/);
    assert.deepEqual(foldTokens(events), { in: 10, out: 42, cacheRead: 5, cacheWrite: 2 });
    assert.equal(usage[1].sessionId, SID);
    assert.equal(usage[1].harness, 'claude');
    assert.equal(usage[1].model, 'claude-sonnet-4-5');
    assert.equal(usage[1].ts, T0 + 500);
  } finally { await cleanup(); }
});

test('AC3 requestId is the key fallback when message.id is missing', () => {
  const ref = { adapterId: 'claude', path: '/x/y.jsonl', kind: 'jsonl' };
  const a = claudeAssistant({ sid: SID, id: null, requestId: 'req_9', ts: T0, usage: { input_tokens: 1, output_tokens: 1 } });
  const b = claudeAssistant({ sid: SID, id: null, requestId: 'req_9', ts: T0 + 10, usage: { input_tokens: 1, output_tokens: 9 } });
  const c = claudeAssistant({ sid: SID, id: null, requestId: 'req_10', ts: T0 + 20, usage: { input_tokens: 1, output_tokens: 3 } });
  const ev = claude.parse(ref, [a, b, c].map((obj, i) => ({ obj, offset: i * 100 })), { now: T0 + 100, fileState: {} }).filter((e) => e.type === 'usage');
  assert.equal(ev.length, 3);
  assert.equal(ev[0].key, ev[1].key);
  assert.notEqual(ev[1].key, ev[2].key);
  assert.equal(foldTokens(ev).out, 9 + 3);
});

test('AC3 distinct message ids produce distinct keys and sum', () => {
  const ref = { adapterId: 'claude', path: '/x/y.jsonl', kind: 'jsonl' };
  const objs = [claudeAssistant({ sid: SID, id: 'm1', usage: { input_tokens: 4, output_tokens: 6 } }), claudeAssistant({ sid: SID, id: 'm2', usage: { input_tokens: 1, output_tokens: 2 } })];
  const ev = claude.parse(ref, objs.map((obj, i) => ({ obj, offset: i })), { now: T0, fileState: {} });
  const keys = new Set(ev.filter((e) => e.type === 'usage').map((e) => e.key));
  assert.equal(keys.size, 2);
  assert.deepEqual(foldTokens(ev), { in: 5, out: 8, cacheRead: 0, cacheWrite: 0 });
});

test('AC3 re-parsing the same records yields identical keys (determinism)', () => {
  const ref = { adapterId: 'claude', path: '/x/y.jsonl', kind: 'jsonl' };
  const recs = [claudeUser({ sid: SID }), claudeAssistant({ sid: SID, id: 'm1' })].map((obj, i) => ({ obj, offset: i * 50 }));
  const k = (evs) => evs.map((e) => e.key);
  const a = k(claude.parse(ref, recs, { now: T0, fileState: {} }));
  const b = k(claude.parse(ref, recs, { now: T0 + 999, fileState: {} }));
  assert.deepEqual(a, b);
  assert.equal(new Set(a).size, a.length, 'keys unique within a batch');
});

test('AC3 cwd comes from the record cwd field', () => {
  const ref = { adapterId: 'claude', path: '/x/y.jsonl', kind: 'jsonl' };
  const recs = [claudeUser({ sid: SID, cwd: '/home/demo/custom-dir' }), claudeAssistant({ sid: SID, id: 'm1', cwd: '/home/demo/custom-dir' })].map((obj, i) => ({ obj, offset: i }));
  const ev = claude.parse(ref, recs, { now: T0, fileState: {} });
  assert.ok(ev.some((e) => e.cwd === '/home/demo/custom-dir'));
  assert.ok(ev.every((e) => e.cwd === undefined || e.cwd === '/home/demo/custom-dir'));
});

test('AC3 subagent transcripts yield sessions whose parentSessionId is the parent', async () => {
  const sub = (agentId) => [
    claudeAssistant({ sid: SID, id: `sub_${agentId}_1`, agentId, sidechain: true, ts: T0 + 100, usage: { input_tokens: 3, output_tokens: 4 } }),
  ];
  const files = {
    [`projects/${proj}/${SID}.jsonl`]: [claudeUser({ sid: SID }), claudeAssistant({ sid: SID, id: 'm1' })],
    [`projects/${proj}/${SID}/subagents/agent-abc123.jsonl`]: sub('abc123'),
    [`projects/${proj}/${SID}/subagents/nested/deeper/agent-def456.jsonl`]: sub('def456'),
  };
  const { home, cleanup } = await makeFakeHome({ claude: { files } });
  try {
    const refs = claude.discover(mkenv(home), opts);
    const subs = refs.filter((r) => /agent-[^/]+\.jsonl$/.test(r.path));
    assert.equal(subs.length, 2, 'both subagent files found, including nested');
    for (const ref of subs) {
      const { events } = await parseFile(ref, T0 + 1000);
      assert.ok(events.length > 0);
      const withParent = events.filter((e) => e.parentSessionId === SID);
      assert.equal(withParent.length, events.length, 'every event links to the parent');
      assert.ok(events.every((e) => e.sessionId && e.sessionId !== SID), 'subagent has its own session id');
    }
    const mainRef = refs.find((r) => r.path.endsWith(`${SID}.jsonl`) && !/agent-/.test(r.path));
    const { events } = await parseFile(mainRef, T0 + 1000);
    assert.ok(events.every((e) => e.parentSessionId === undefined));
  } finally { await cleanup(); }
});

test('AC3 liveHints read only sessions/<digits>.json and never *.key', async () => {
  const files = {
    'sessions/4242.json': { pid: 4242, sessionId: SID, status: 'busy', updatedAt: T0 },
    'sessions/77.json': { pid: 77, sessionId: 'other', status: 'idle', updatedAt: T0 + 5 },
    'sessions/4242.key': 'SECRET-SENTINEL',
    'sessions/abc.json': { pid: 1, sessionId: 'nope' },
    'sessions/notes.txt': 'x',
    'projects/p/1.json': { pid: 1, sessionId: 'nope2' },
  };
  const { home, cleanup } = await makeFakeHome({ claude: { files } });
  try {
    assert.equal(typeof claude.liveHints, 'function');
    const seen = [];
    const readJson = (p) => {
      seen.push(p);
      try { return JSON.parse(require_sync(p)); } catch { return null; }
    };
    const hints = claude.liveHints(mkenv(home), readJson);
    assert.ok(Array.isArray(hints));
    assert.ok(seen.length >= 1);
    for (const p of seen) {
      assert.match(path.basename(p), /^\d+\.json$/);
      assert.equal(path.basename(path.dirname(p)), 'sessions');
      assert.equal(p.endsWith('.key'), false);
    }
    assert.deepEqual(hints.map((h) => h.pid).sort((a, b) => a - b), [77, 4242]);
    const h = hints.find((x) => x.pid === 4242);
    assert.equal(h.sessionId, SID);
    assert.equal(JSON.stringify(hints).includes('SECRET-SENTINEL'), false);
  } finally { await cleanup(); }
});

test('AC3 liveHints tolerate readJson returning null or throwing', async () => {
  const { home, cleanup } = await makeFakeHome({ claude: { files: { 'sessions/5.json': { pid: 5, sessionId: 'x' } } } });
  try {
    assert.deepEqual(claude.liveHints(mkenv(home), () => null), []);
    assert.doesNotThrow(() => claude.liveHints(mkenv(home), () => { throw new Error('boom'); }));
    assert.deepEqual(claude.liveHints(mkenv('/nonexistent/h'), () => null), []);
  } finally { await cleanup(); }
});

import { readFileSync } from 'node:fs';
function require_sync(p) { return readFileSync(p, 'utf8'); }
