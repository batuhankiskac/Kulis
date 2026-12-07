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
