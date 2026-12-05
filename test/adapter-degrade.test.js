// AC1: absent homes and garbage input degrade gracefully, never throw.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import claude from '../src/adapters/claude.js';
import omp from '../src/adapters/omp.js';
import codex from '../src/adapters/codex.js';
import vibe from '../src/adapters/vibe.js';
import agy from '../src/adapters/agy.js';
import { makeFakeHome, garbagePayloads } from './fixtures/make.js';

const adapters = [claude, omp, codex, vibe, agy];
const opts = { sinceMs: 0, maxDepth: 8, maxFiles: 500 };
const mkenv = (home) => ({ home, platform: 'darwin', now: Date.parse('2026-03-01T12:00:00Z') });

test('AC1 adapters expose the declared interface', () => {
  for (const a of adapters) {
    assert.match(a.id, /^(claude|omp|codex|vibe|agy)$/);
    assert.equal(typeof a.label, 'string');
    assert.match(a.color, /^#[0-9a-fA-F]{3,8}$/);
    assert.equal(a.apiVersion, 1);
    for (const f of ['roots', 'detect', 'discover', 'parse']) assert.equal(typeof a[f], 'function', `${a.id}.${f}`);
    assert.ok(Array.isArray(a.roots(mkenv('/home/demo'))));
  }
});

test('AC1 empty synthetic home: detect absent, discover empty', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kulis-empty-'));
  try {
    const env = mkenv(home);
    for (const a of adapters) {
      assert.equal(a.detect(env).state, 'absent', a.id);
      assert.deepEqual(a.discover(env, opts), [], a.id);
    }
  } finally { await fs.rm(home, { recursive: true, force: true }); }
});

test('AC1 nonexistent home does not throw', () => {
  const env = mkenv('/nonexistent/kulis-no-such-home');
  for (const a of adapters) {
    assert.equal(a.detect(env).state, 'absent');
    assert.deepEqual(a.discover(env, opts), []);
  }
});

test('AC1 garbage trees: detect/discover never throw and refs are well-formed', async () => {
  const { home, cleanup } = await makeFakeHome({ garbage: true });
  try {
    const env = mkenv(home);
    for (const a of adapters) {
      const d = a.detect(env);
      assert.ok(['ok', 'absent', 'unknown-format'].includes(d.state), a.id);
      const refs = a.discover(env, opts);
      assert.ok(Array.isArray(refs));
      for (const r of refs) {
        assert.equal(r.adapterId, a.id);
        assert.ok(['jsonl', 'sqlite', 'mtime'].includes(r.kind));
        assert.equal(typeof r.path, 'string');
      }
    }
  } finally { await cleanup(); }
});

const junkRecords = [null, undefined, 1, 'str', true, [], [1, 2], {}, { type: 42 }, { type: 'assistant', message: 'nope' },
  { type: 'assistant', message: { usage: 'x', id: {} } }, { message: { usage: { input_tokens: 'a' } } },
  { type: 'model_usage', input: {}, cost: 'free' }, { type: 'session', id: 5 }, { payload: { type: 'token_count' } }, { type: 'mystery', foo: 1 }];

test('AC1 parse never throws on garbage records and counts unrecognised ones', () => {
  const now = Date.parse('2026-03-01T12:00:00Z');
  for (const a of adapters) {
    const ref = { adapterId: a.id, path: path.join(os.tmpdir(), 'nowhere', 'x.jsonl'), kind: 'jsonl' };
    const fileState = {};
    const recs = junkRecords.map((obj, i) => ({ obj, offset: i * 10 }));
    let out;
    assert.doesNotThrow(() => { out = a.parse(ref, recs, { now, fileState }); }, a.id);
    assert.ok(Array.isArray(out), a.id);
    for (const e of out) {
      assert.equal(typeof e.key, 'string');
      assert.equal(typeof e.sessionId, 'string');
      assert.equal(Number.isFinite(e.ts), true);
    }
    if (a.id === 'claude' || a.id === 'omp') assert.ok(fileState.unknown > 0, `${a.id} counts unknown`);
  }
});

test('AC1 codex/vibe/agy fall back to mtime-only sessions', () => {
  const now = Date.parse('2026-03-01T12:00:00Z');
  const stat = { mtimeMs: now - 5000, size: 1234 };
  for (const a of [codex, vibe, agy]) {
    const ref = { adapterId: a.id, path: path.join(os.tmpdir(), 'nowhere', 'sess-abc'), kind: 'mtime', sessionHint: 'sess-abc' };
    let out;
    assert.doesNotThrow(() => { out = a.parse(ref, [], { now, stat, fileState: {} }); }, a.id);
    assert.ok(Array.isArray(out));
    assert.ok(out.length >= 1, `${a.id} yields a session from mtime`);
    for (const e of out) {
      assert.equal(e.harness, a.id);
      assert.ok(e.ts <= now && e.ts >= now - 10 * 60_000);
    }
    assert.equal(out.some((e) => e.type === 'usage'), false, 'mtime-only yields no usage');
  }
});

test('AC1 garbage bytes through parse of jsonl refs for codex/vibe/agy do not throw', () => {
  const g = garbagePayloads();
  const now = Date.now();
  for (const a of [codex, vibe, agy]) {
    const ref = { adapterId: a.id, path: '/nowhere/x.jsonl', kind: 'jsonl' };
    const recs = [g.invalidJson, g.bytes.toString('latin1'), ...junkRecords].map((obj, i) => ({ obj, offset: i }));
    assert.doesNotThrow(() => a.parse(ref, recs, { now, stat: { mtimeMs: now, size: 1 }, fileState: {} }));
  }
});
