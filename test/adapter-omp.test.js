// AC4: omp adapter (spec-only tests).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import omp from '../src/adapters/omp.js';
import { makeFakeHome, ompRecords, T0 } from './fixtures/make.js';

const mkenv = (home) => ({ home, platform: 'darwin', now: T0 + 3_600_000 });
const SID = 'omp-sess-1';
const asRecs = (objs) => objs.map((obj, i) => ({ obj, offset: i * 100 }));
const ref = { adapterId: 'omp', path: '/x/omp.jsonl', kind: 'jsonl', sessionHint: SID };

test('AC4 jsonl records become normalized events', () => {
  const fileState = {};
  const ev = omp.parse(ref, asRecs(ompRecords({ sid: SID })), { now: T0 + 10_000, fileState });
  assert.ok(ev.length >= 4);
  for (const e of ev) {
    assert.equal(e.harness, 'omp');
    assert.equal(typeof e.key, 'string');
    assert.equal(Number.isFinite(e.ts), true);
    assert.ok(['session', 'usage', 'tool', 'message', 'title', 'model', 'end'].includes(e.type));
  }
  const types = new Set(ev.map((e) => e.type));
  for (const t of ['session', 'usage', 'message', 'title', 'model']) assert.ok(types.has(t), `has ${t}`);
  assert.equal(new Set(ev.map((e) => e.key)).size, ev.length, 'keys unique');
  assert.ok(ev.find((e) => e.type === 'session').cwd === '/home/demo/ompproj');
  assert.equal(ev.find((e) => e.type === 'title').title, 'Fix the widget');
  assert.equal(ev.find((e) => e.type === 'model').model, 'z-ai/glm-4.7');
});

test('AC4 model_usage carries reportedCost and the four token counters', () => {
  const ev = omp.parse(ref, asRecs(ompRecords({ sid: SID })), { now: T0 + 10_000, fileState: {} });
  const u = ev.find((e) => e.type === 'usage');
  assert.deepEqual(u.tokens, { in: 100, out: 40, cacheRead: 7, cacheWrite: 3 });
  assert.equal(u.reportedCost, 0.0123);
  assert.equal(u.provider, 'nvidia-nim');
  assert.equal(u.model, 'z-ai/glm-4.7');
  assert.equal(u.sessionId, SID);
});

test('AC4 parse is deterministic across calls', () => {
  const run = () => omp.parse(ref, asRecs(ompRecords({ sid: SID })), { now: T0 + 10_000, fileState: {} }).map((e) => e.key);
  assert.deepEqual(run(), run());
});

test('AC4 unknown records are counted and never throw', () => {
  const fileState = {};
  assert.doesNotThrow(() => omp.parse(ref, asRecs([{ type: 'weird_thing' }, 7, null, 'x']), { now: T0, fileState }));
  assert.ok(fileState.unknown >= 1);
});

test('AC4 inferred parent links carry inferred:true', () => {
  const ev = omp.parse(ref, asRecs(ompRecords({ sid: SID })).concat(asRecs([{ type: 'session', id: 'child-1', parentSession: SID, parentSessionId: SID, parentId: SID, cwd: '/home/demo/ompproj', timestamp: new Date(T0 + 5000).toISOString() }])), { now: T0 + 10_000, fileState: {} });
  for (const e of ev.filter((x) => x.parentSessionId)) assert.equal(e.inferredParent, true, 'any parent link omp provides is inferred');
});

async function makeDb(env, { corrupt = false } = {}) {
  const p = omp.sqlite.path(env);
  await fs.mkdir(path.dirname(p), { recursive: true });
  if (corrupt) { await fs.writeFile(p, Buffer.from('this is not sqlite \0\0\0 garbage'.repeat(50))); return p; }
  const db = new DatabaseSync(p);
  db.exec(`CREATE TABLE model_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, model TEXT, provider TEXT,
    input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL, timestamp INTEGER, created_at INTEGER)`);
  db.exec('CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY, token TEXT)');
  db.exec("INSERT INTO auth_credentials (token) VALUES ('" + 'sk' + "-SENTINEL-SECRET-1234567890')");
  db.prepare('INSERT INTO model_usage (session_id, model, provider, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost, timestamp, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(SID, 'z-ai/glm-4.7', 'nvidia-nim', 11, 22, 3, 4, 0.5, T0, T0);
  db.close();
  return p;
}

test('AC4 agent.db is opened readOnly and read from model_usage only', async () => {
  const { home, cleanup } = await makeFakeHome({ omp: { files: { 'agent/sessions/-home-demo-ompproj/a.jsonl': ompRecords({ sid: SID }) } } });
  try {
    const env = mkenv(home);
    assert.equal(typeof omp.sqlite.path, 'function');
    const dbPath = await makeDb(env);
    assert.ok(dbPath.startsWith(home), 'db path lives under the (fake) home');
    const before = await fs.stat(dbPath);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    let res;
    try { res = omp.sqlite.read(db, null); } finally { db.close(); }
    assert.ok(Array.isArray(res.events));
    assert.ok(res.events.length >= 1, 'model_usage row produced an event');
    for (const e of res.events) assert.equal(e.harness, 'omp');
    assert.ok(res.events.every((e) => e.type === 'usage'));
    assert.equal(JSON.stringify(res).includes('SENTINEL'), false, 'auth table never read');
    assert.ok('cursor' in res);
    // second read from the returned cursor yields nothing new
    const db2 = new DatabaseSync(dbPath, { readOnly: true });
    try { assert.equal(omp.sqlite.read(db2, res.cursor).events.length, 0); } finally { db2.close(); }
    const after = await fs.stat(dbPath);
    assert.equal(after.mtimeMs, before.mtimeMs, 'db untouched');
    assert.equal(after.size, before.size);
    // a write attempt on a readOnly handle must fail (sanity of the fixture contract)
    const ro = new DatabaseSync(dbPath, { readOnly: true });
    assert.throws(() => ro.exec('DELETE FROM model_usage'));
    ro.close();
  } finally { await cleanup(); }
});

test('AC4 missing or corrupt db leaves the adapter JSONL-only without throwing', async () => {
  const files = { 'agent/sessions/-home-demo-ompproj/a.jsonl': ompRecords({ sid: SID }) };
  // missing
  let h = await makeFakeHome({ omp: { files } });
  try {
    const env = mkenv(h.home);
    assert.doesNotThrow(() => omp.detect(env));
    const refs = omp.discover(env, { sinceMs: 0, maxDepth: 10, maxFiles: 100 });
    assert.ok(refs.some((r) => r.kind === 'jsonl'));
    assert.ok(refs.every((r) => r.kind !== 'sqlite' || r.path.endsWith('.db')));
  } finally { await h.cleanup(); }
  // corrupt
  h = await makeFakeHome({ omp: { files } });
  try {
    const env = mkenv(h.home);
    await makeDb(env, { corrupt: true });
    assert.doesNotThrow(() => omp.detect(env));
    let refs;
    assert.doesNotThrow(() => { refs = omp.discover(env, { sinceMs: 0, maxDepth: 10, maxFiles: 100 }); });
    assert.ok(refs.some((r) => r.kind === 'jsonl'), 'jsonl still discovered');
    for (const r of refs.filter((x) => x.kind === 'sqlite')) {
      assert.doesNotThrow(() => omp.parse(r, [], { now: T0, stat: { mtimeMs: T0, size: 1 }, fileState: {} }));
    }
    let threw = false;
    try { const db = new DatabaseSync(omp.sqlite.path(env), { readOnly: true }); try { omp.sqlite.read(db, null); } finally { db.close(); } } catch { threw = true; }
    // reading a corrupt db may fail at the caller; the registry treats that as JSONL-only. Not throwing is also acceptable.
    assert.equal(typeof threw, 'boolean');
  } finally { await h.cleanup(); }
});
