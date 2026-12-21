// Bug hunt round 5 adapter regression tests (ids from .bughunt/ledger.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import adapters from '../src/adapters/index.js';

const agy = adapters.find((a) => a.id === 'agy');
const vi = (n) => { const o = []; n = BigInt(n); do { let b = Number(n & 127n); n >>= 7n; if (n) b |= 128; o.push(b); } while (n); return Buffer.from(o); };
const fv = (f, n) => Buffer.concat([vi((f << 3) | 0), vi(n)]);
const fb = (f, buf) => { const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf); return Buffer.concat([vi((f << 3) | 2), vi(b.length), b]); };

test('R5-02 agy: a model response at steps.idx 0 that completes after the first scan is still read', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r5-'));
  try {
    const dbp = path.join(dir, '88888888-8888-4888-8888-888888888888.db');
    const db = new DatabaseSync(dbp);
    db.exec('CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, metadata blob, PRIMARY KEY (idx))');
    db.exec('CREATE TABLE gen_metadata (idx integer, data blob, PRIMARY KEY (idx))');
    db.prepare('INSERT INTO steps VALUES (?,?,?,?)').run(0, 15, 0, fb(9, Buffer.concat([fv(2, 100), fv(3, 50)])));
    const r1 = agy.sqlite.read(db, null, { path: dbp });
    assert.equal(r1.events.filter((e) => e.type === 'usage').length, 0, 'in flight: not read yet');
    db.exec('UPDATE steps SET status = 3 WHERE idx = 0');
    const r2 = agy.sqlite.read(db, JSON.parse(JSON.stringify(r1.cursor)), { path: dbp });
    const u = r2.events.filter((e) => e.type === 'usage');
    assert.equal(u.length, 1);
    assert.equal(u[0].tokens.in, 100);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('R5-05 goose: a naive-UTC text created_timestamp in usage_ledger is read as UTC, not local time', () => {
  const prevTz = process.env.TZ;
  process.env.TZ = 'Asia/Tokyo';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r5-'));
  try {
    const goose = adapters.find((a) => a.id === 'goose');
    const dbp = path.join(dir, 'sessions.db');
    const db = new DatabaseSync(dbp);
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, created_at TEXT, updated_at TEXT)');
    db.exec('CREATE TABLE usage_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, created_timestamp TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER)');
    const ms = Math.floor((Date.now() - 3600e3) / 1000) * 1000;
    const naive = new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
    db.prepare('INSERT INTO sessions VALUES (?,?,?)').run('g1', naive, naive);
    db.prepare('INSERT INTO usage_ledger VALUES (NULL,?,?,?,?,?)').run('g1', naive, 'm', 5, 1);
    const { events } = goose.sqlite.read(db, null, { path: dbp });
    const u = events.find((e) => e.type === 'usage');
    assert.ok(u);
    assert.equal(u.ts, ms);
    db.close();
  } finally {
    if (prevTz === undefined) delete process.env.TZ; else process.env.TZ = prevTz;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

import { toMs } from '../src/adapters/safe.js';

test('R5-05 class: toMs reads SQLite naive datetime text as UTC in every adapter', () => {
  const prevTz = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    assert.equal(toMs('2026-01-07 10:00:00'), Date.UTC(2026, 0, 7, 10));
    assert.equal(toMs('2026-01-07 10:00:00.250'), Date.UTC(2026, 0, 7, 10, 0, 0, 250));
    assert.equal(toMs('2026-01-07T10:00:00Z'), Date.UTC(2026, 0, 7, 10));
  } finally {
    if (prevTz === undefined) delete process.env.TZ; else process.env.TZ = prevTz;
  }
});

test('R7-07 droid: a reminder block before the real prompt block does not drop the user message', () => {
  const droid = adapters.find((a) => a.id === 'droid');
  const rec = { offset: 0, obj: { type: 'message', id: '1', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>x</system-reminder>' }, { type: 'text', text: 'real question' }] } } };
  const evs = droid.parse({ path: '/h/.factory/sessions/s1.jsonl', kind: 'jsonl', sessionHint: 's1' }, [rec], { now: Date.now() });
  const m = evs.filter((e) => e.type === 'message');
  assert.equal(m.length, 1);
  assert.equal(m[0].text, 'real question');
  const only = { offset: 10, obj: { ...rec.obj, id: '2', message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>x</system-reminder>' }] } } };
  assert.equal(droid.parse({ path: '/h/.factory/sessions/s1.jsonl', kind: 'jsonl', sessionHint: 's1' }, [only], { now: Date.now() }).filter((e) => e.type === 'message').length, 0);
});

test('R7-08 claude: an IDE/reminder block before the prompt block does not hide the prompt', () => {
  const claude = adapters.find((a) => a.id === 'claude');
  const obj = { type: 'user', uuid: 'u1', sessionId: 's1', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: [
    { type: 'text', text: '<ide_opened_file>The user opened the file /w/a.js in the IDE.</ide_opened_file>' },
    { type: 'text', text: 'fix the failing test' },
  ] } };
  const evs = claude.parse({ path: '/h/.claude/projects/p/s1.jsonl', kind: 'jsonl', sessionHint: 's1' }, [{ obj, offset: 0 }], { now: Date.parse('2026-01-01T00:01:00Z'), fileState: {} });
  const m = evs.filter((e) => e.type === 'message');
  assert.equal(m.length, 1);
  assert.equal(m[0].text, 'fix the failing test');
});

test('R7-08 codex: an image wrapper block before the prompt block does not hide the prompt', () => {
  const codex = adapters.find((a) => a.id === 'codex');
  const lines = [
    { timestamp: '2026-01-01T00:00:00Z', type: 'session_meta', payload: { id: 'c1', cwd: '/w' } },
    { timestamp: '2026-01-01T00:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [
      { type: 'input_text', text: '<image name=[Image #1]>' }, { type: 'input_text', text: '</image>' }, { type: 'input_text', text: 'why is this red' },
    ] } },
  ];
  const evs = codex.parse({ path: '/h/.codex/sessions/2026/01/01/rollout-c1.jsonl', kind: 'jsonl', sessionHint: 'c1' }, lines.map((obj, i) => ({ obj, offset: i * 100 })), { now: Date.parse('2026-01-01T00:01:00Z'), fileState: {} });
  const m = evs.filter((e) => e.type === 'message' && e.role === 'user');
  assert.equal(m.length, 1);
  assert.equal(m[0].text, 'why is this red');
});

import { createRegistry } from '../src/core/registry.js';

test('R9-02/03 registry: a sqlite backlog larger than one batch is read on following scans; a recreated db starts its cursor over', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r9-'));
  try {
    const omp = adapters.find((a) => a.id === 'omp');
    const p = path.join(dir, 'agent.db');
    const mk = (n, model, t0) => {
      for (const s of ['', '-wal', '-shm']) fs.rmSync(p + s, { force: true });
      const db = new DatabaseSync(p);
      db.exec('create table model_usage(id integer primary key, model text, input_tokens integer, output_tokens integer, timestamp integer)');
      const ins = db.prepare('insert into model_usage(model,input_tokens,output_tokens,timestamp) values(?,?,?,?)');
      for (let i = 0; i < n; i++) ins.run(model, 1, 1, t0 + i);
      db.close();
    };
    mk(3500, 'acme/m', Date.now() - 3600e3);
    const ad = { ...omp, sqlite: { path: () => p, read: omp.sqlite.read }, roots: () => [], detect: () => ({ state: 'ok' }), discover: () => [], parse: () => [] };
    const reg = createRegistry([ad], { env: {}, tailer: {}, guard: () => {}, openSqlite: (f) => new DatabaseSync(f, { readOnly: true }) });
    let total = 0;
    for (let i = 0; i < 6; i++) total += (await reg.scan()).filter((e) => e.type === 'usage').length;
    assert.equal(total, 3500, 'whole backlog read without new writes');
    mk(5, 'acme/n', Date.now() - 60e3);
    let fresh = 0;
    for (let i = 0; i < 2; i++) fresh += (await reg.scan()).filter((e) => e.type === 'usage' && e.model === 'n').length;
    assert.equal(fresh, 5, 'rows of a recreated db are read');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('R10-07/08 registry: a recreated db adds to the old records (no key reuse); a ctime-like birth time does not reset the cursor', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r10r-'));
  try {
    const omp = adapters.find((a) => a.id === 'omp');
    const p = path.join(dir, 'agent.db');
    const mk = (n, t0, fresh = true) => {
      if (fresh) for (const s of ['', '-wal', '-shm']) fs.rmSync(p + s, { force: true });
      const db = new DatabaseSync(p);
      db.exec('create table if not exists model_usage(id integer primary key, model text, input_tokens integer, output_tokens integer, timestamp integer)');
      const ins = db.prepare('insert into model_usage(model,input_tokens,output_tokens,timestamp) values(?,?,?,?)');
      for (let i = 0; i < n; i++) ins.run('acme/m', 1, 1, t0 + i);
      db.close();
    };
    const ad = { ...omp, sqlite: { path: () => p, read: omp.sqlite.read }, roots: () => [], detect: () => ({ state: 'ok' }), discover: () => [], parse: () => [] };
    const keys = new Set();
    const scanAll = async (reg) => { for (let i = 0; i < 3; i++) for (const e of await reg.scan()) if (e.type === 'usage') keys.add(e.key); };
    mk(10, Date.now() - 3600e3);
    const reg = createRegistry([ad], { env: {}, tailer: {}, guard: () => {}, openSqlite: (f) => new DatabaseSync(f, { readOnly: true }) });
    await scanAll(reg);
    mk(3, Date.now() - 60e3);
    await scanAll(reg);
    assert.equal(keys.size, 13, 'old and new calls have distinct keys');
    // a copy of the same db (new inode, same rows) replaces its records instead of counting them twice
    fs.copyFileSync(p, p + '.tmp'); for (const x of ['', '-wal', '-shm']) fs.rmSync(p + x, { force: true }); fs.renameSync(p + '.tmp', p);
    await scanAll(reg);
    assert.equal(keys.size, 13, 'a copied db adds no keys');

    // birth time reported as ctime (hosts without statx): writes must not restart the cursor
    const fsp = await import('node:fs/promises');
    const statFn = async (f) => { const s = await fsp.stat(f); s.birthtimeMs = s.ctimeMs; return s; };
    const reg2 = createRegistry([ad], { env: {}, tailer: {}, guard: () => {}, statFn, openSqlite: (f) => new DatabaseSync(f, { readOnly: true }) });
    {
      let n = 0;
      for (let i = 0; i < 4; i++) { n += (await reg2.scan()).filter((e) => e.type === 'usage').length; mk(1, Date.now() - 1000, false); await new Promise((r) => setTimeout(r, 15)); }
      n += (await reg2.scan()).filter((e) => e.type === 'usage').length;
      assert.equal(n, 3 + 4, 'each row read once');
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('R11-08 registry: a db replaced by a copy keeps running-total keys (no generation suffix outside rowid keys)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r11g-'));
  try {
    const p = path.join(dir, 'x.db');
    const db = new DatabaseSync(p); db.exec('create table t(v integer)'); db.exec('insert into t values (1)'); db.close();
    const gens = [];
    const ad = {
      id: 'fake', roots: () => [], detect: () => ({ state: 'ok' }), discover: () => [], parse: () => [],
      sqlite: { path: () => p, read: (_db, cur, o) => { gens.push(o.gen); return { cursor: { n: (cur?.n ?? 0) }, events: [{ key: 'fake:s1:agg', sessionId: 's1', harness: 'fake', ts: Date.now(), type: 'usage', tokens: { in: 1000 } }] }; } },
    };
    const reg = createRegistry([ad], { env: {}, tailer: {}, guard: () => {}, openSqlite: (f) => new DatabaseSync(f, { readOnly: true }) });
    const keys = new Set();
    for (const e of await reg.scan()) keys.add(e.key);
    fs.copyFileSync(p, p + '.tmp'); fs.rmSync(p); fs.renameSync(p + '.tmp', p);
    fs.utimesSync(p, new Date(), new Date(Date.now() + 5000));
    for (const e of await reg.scan()) keys.add(e.key);
    assert.deepEqual([...keys], ['fake:s1:agg']);
    assert.equal(gens.length, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('R13-01 registry: a clock stepped back does not keep a degraded adapter skipped for the size of the step', async () => {
  const { createTailer } = await import('../src/core/tailer.js');
  let t = 1_800_000_000_000, n = 0, ok = false;
  const ad = { id: 'f', label: 'F', color: '#111', detect: () => ({ state: 'ok' }), discover() { n++; if (!ok) throw new Error('x'); return []; }, parse: () => [] };
  const reg = createRegistry([ad], { env: { home: '/x' }, tailer: createTailer({}), now: () => t, backoffMs: 30000 });
  await reg.scan({}); const n1 = n; ok = true;
  t -= 3600e3;
  for (let i = 0; i < 5; i++) { t += 60e3; await reg.scan({}); }
  assert.ok(n - n1 >= 1, 'scanned again within minutes');
});

test('R13-02 project: cached branch entries expire after a clock step back', async () => {
  const { createProjectResolver } = await import('../src/core/project.js');
  const { join, resolve } = await import('node:path');
  // Host spelling of the fixture paths (on Windows /r is <drive>:\r), the way the resolver builds them.
  const root = resolve('/r'), git = join(root, '.git'), headPath = join(git, 'HEAD');
  let head = 'ref: refs/heads/main\n', c = 1_800_000_000_000;
  const files = { [headPath]: () => head };
  const r = createProjectResolver({ guard: () => {}, readFile: (p) => { if (files[p]) return files[p](); throw new Error('enoent'); }, stat: (p) => { if (p === git || p === headPath) return { isDirectory: () => p === git, isFile: () => p !== git }; throw new Error('x'); }, now: () => c });
  assert.equal(r.resolveBranch(root), 'main');
  c -= 3600e3; head = 'ref: refs/heads/other\n'; c += 5 * 60e3;
  assert.equal(r.resolveBranch(root), 'other');
});

test('R13-05/06 claude: a forked transcript does not move the original session spend; a compaction summary is not a user turn', async () => {
  const claude = adapters.find((a) => a.id === 'claude');
  const { createStore } = await import('../src/core/store.js');
  const R = (a) => a.map((obj, i) => ({ obj, offset: i * 100 }));
  const ref = (n) => ({ adapterId: 'claude', path: `/x/${n}.jsonl`, kind: 'jsonl', sessionHint: n });
  const mk = (id, ts, out) => ({ type: 'assistant', uuid: 'u' + id + ts, timestamp: ts, message: { id, model: 'claude-sonnet-4-5', usage: { input_tokens: 10, output_tokens: out }, content: [{ type: 'text', text: 'x' }] } });
  const hist = [mk('m1', '2026-01-01T00:00:00Z', 50), mk('m2', '2026-01-01T00:01:00Z', 60)];
  const st = createStore({ now: () => Date.parse('2026-01-02') });
  st.apply(claude.parse(ref('ORIG'), R([...hist, mk('m3', '2026-01-01T00:02:00Z', 70)]), { fileState: {}, now: 0 }));
  st.apply(claude.parse(ref('FORK'), R(hist), { fileState: {}, now: 0 }));
  const by = Object.fromEntries(st.list().map((s) => [s.id, s.tokens?.out ?? 0]));
  assert.equal(by.ORIG, 180);
  const evs = claude.parse(ref('C'), R([{ type: 'user', uuid: 'u2', isCompactSummary: true, isVisibleInTranscriptOnly: true, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: [{ type: 'text', text: 'This session is being continued from a previous conversation.' }] } }]), { fileState: {}, now: 0 });
  assert.ok(!evs.some((e) => e.type === 'message' && e.role === 'user'));
});

test('R14-07 claude: a forked transcript read first (cold scan, newest first) does not take the original session spend', async () => {
  const claude = adapters.find((a) => a.id === 'claude');
  const { createStore } = await import('../src/core/store.js');
  const R = (a) => a.map((obj, i) => ({ obj, offset: i * 100 }));
  const ref = (n) => ({ adapterId: 'claude', path: `/x/${n}.jsonl`, kind: 'jsonl', sessionHint: n });
  const mk = (sid, id, ts, out) => ({ type: 'assistant', sessionId: sid, uuid: 'u' + id + ts, timestamp: ts, message: { id, model: 'claude-sonnet-4-5', usage: { input_tokens: 10, output_tokens: out }, content: [{ type: 'text', text: 'x' }] } });
  const orig = [mk('ORIG', 'm1', '2026-01-01T00:00:00Z', 50), mk('ORIG', 'm2', '2026-01-01T00:01:00Z', 60), mk('ORIG', 'm3', '2026-01-01T00:02:00Z', 70)];
  const fork = [mk('ORIG', 'm1', '2026-01-01T00:00:00Z', 50), mk('ORIG', 'm2', '2026-01-01T00:01:00Z', 60), mk('FORK', 'm4', '2026-01-01T05:00:00Z', 5)];
  for (const order of [['FORK', 'ORIG'], ['ORIG', 'FORK']]) {
    const st = createStore({ now: () => Date.parse('2026-01-02') });
    for (const n of order) st.apply(claude.parse(ref(n), R(n === 'ORIG' ? orig : fork), { fileState: {}, now: 0 }));
    const by = Object.fromEntries(st.list().map((s) => [s.id, s.tokens?.out ?? 0]));
    assert.deepEqual(by, { ORIG: 180, FORK: 5 }, order.join(' then '));
  }
  // No copy marker: the session that started earlier keeps the shared message, in either order.
  const late = [mk('L', 'm0', '2026-01-01T00:00:30Z', 1), mk('L', 'm2', '2026-01-01T00:01:00Z', 60)];
  for (const order of [['L', 'ORIG'], ['ORIG', 'L']]) {
    const st = createStore({ now: () => Date.parse('2026-01-02') });
    for (const n of order) st.apply(claude.parse(ref(n), R(n === 'ORIG' ? orig : late), { fileState: {}, now: 0 }));
    const by = Object.fromEntries(st.list().map((s) => [s.id, s.tokens?.out ?? 0]));
    assert.deepEqual(by, { ORIG: 180, L: 1 }, order.join(' then '));
  }
});

test('R15-04 claude: a fork of a resumed session (source out of the scan window) never takes its spend, in either read order', async () => {
  const { createStore } = await import('../src/core/store.js');
  const claude = adapters.find((a) => a.id === 'claude');
  const R = (a) => a.map((obj, i) => ({ obj, offset: i * 100 }));
  const ref = (n) => ({ adapterId: 'claude', path: `/x/${n}.jsonl`, kind: 'jsonl', sessionHint: n });
  const mk = (sid, id, ts, out) => ({ type: 'assistant', sessionId: sid, uuid: 'u' + id + sid, timestamp: ts, message: { id, model: 'claude-sonnet-4-5', usage: { input_tokens: 10, output_tokens: out }, content: [{ type: 'text', text: 'x' }] } });
  const o1 = [mk('O0', 'm1', '2026-01-01T00:00:00Z', 50), mk('O0', 'm2', '2026-01-01T00:01:00Z', 60), mk('O1', 'm3', '2026-01-02T00:00:00Z', 70)];
  const f = [mk('O0', 'm1', '2026-01-01T00:00:00Z', 50), mk('O0', 'm2', '2026-01-01T00:01:00Z', 60), mk('O1', 'm3', '2026-01-02T00:00:00Z', 70), mk('F', 'm4', '2026-01-03T00:00:00Z', 5)];
  const res = {};
  for (const order of [['F', 'O1'], ['O1', 'F']]) {
    const st = createStore({ now: () => Date.parse('2026-01-04') });
    for (const n of order) st.apply(claude.parse(ref(n), R(n === 'O1' ? o1 : f), { fileState: {}, now: 0 }));
    res[order.join('>')] = Object.fromEntries(st.list().map((s) => [s.id, s.tokens?.out ?? 0]));
  }
  assert.deepEqual(res['O1>F'], { O1: 180, F: 5 });
  assert.deepEqual(res['F>O1'], res['O1>F'], 'ownership depends on parse order');
});
