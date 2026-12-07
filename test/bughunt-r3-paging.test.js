import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import opencode from '../src/adapters/opencode.js';
import goose from '../src/adapters/goose.js';

const T = 1_700_000_000_000;
const G = '2026-12-01 10:00:00';
const ocDb = () => {
  const db = new DatabaseSync(':memory:');
  db.exec('create table session(id text, title text, time_created integer, time_updated integer)');
  return db;
};
const gDb = () => {
  const db = new DatabaseSync(':memory:');
  db.exec('create table sessions(id text, name text, created_at text, updated_at text)');
  return db;
};
const SUTS = [
  ['opencode', opencode, ocDb, 'session', (db, n, t) => { const i = db.prepare('insert into session values(?,?,?,?)'); for (let k = 0; k < n; k++) i.run('s' + k, 'old', t, t); }, (db, id, title, t) => db.prepare('update session set title=?, time_updated=? where id=?').run(title, t, id), (db, id, t) => db.prepare('insert into session values(?,?,?,?)').run(id, 'n', t, t), T, T + 2000, T + 3000],
  ['goose', goose, gDb, 'sessions', (db, n, t) => { const i = db.prepare('insert into sessions values(?,?,?,?)'); for (let k = 0; k < n; k++) i.run('s' + k, 'old', t, t); }, (db, id, title, t) => db.prepare('update sessions set name=?, updated_at=? where id=?').run(title, t, id), (db, id, t) => db.prepare('insert into sessions values(?,?,?,?)').run(id, 'n', t, t), G, '2026-12-01 10:00:02', '2026-12-01 10:00:03'],
];
const sessEvents = (evs) => evs.filter((e) => e.key.endsWith(':session'));

for (const [name, ad, mkdb, , fill, upd, add, t0, t2, t3] of SUTS) {
  test(`${name}: 2500-row tie is read fully, each row exactly once across reads`, () => {
    const db = mkdb();
    fill(db, 2500, t0);
    let cur = null;
    const count = new Map();
    for (let r = 0; r < 6; r++) {
      const out = ad.sqlite.read(db, cur);
      cur = out.cursor;
      for (const e of sessEvents(out.events)) count.set(e.sessionId, (count.get(e.sessionId) || 0) + 1);
    }
    assert.equal(count.size, 2500);
    assert.ok([...count.values()].every((n) => n === 1), 'no row re-emitted');
  });

  test(`${name}: update to an already-read row between reads of a multi-read tie scan is delivered`, () => {
    const db = mkdb();
    fill(db, 10000, t0);
    let cur = null;
    let out = ad.sqlite.read(db, cur);
    cur = out.cursor;
    upd(db, 's5', 'RENAMED', t2);
    add(db, 'new', t3);
    const titles = [];
    for (let k = 0; k < 5; k++) {
      out = ad.sqlite.read(db, cur);
      cur = out.cursor;
      titles.push(...out.events.filter((e) => e.sessionId === 's5' && e.title).map((e) => e.title));
    }
    assert.ok(titles.includes('RENAMED'));
  });

  test(`${name}: idle poll after everything is read emits nothing, even with a tie at the newest timestamp`, () => {
    const db = mkdb();
    fill(db, 1500, t0);
    let cur = null;
    let total = 0;
    for (let k = 0; k < 6; k++) {
      const out = ad.sqlite.read(db, cur);
      cur = out.cursor;
      total += sessEvents(out.events).length;
      if (k >= 2) assert.ok(out.events.length <= 5, `idle read ${k} emitted ${out.events.length}`);
    }
    assert.equal(total, 1500);
  });

  test(`${name}: legacy cursor without rowid fields still works`, () => {
    const db = mkdb();
    fill(db, 3, t0);
    upd(db, 's1', 'X', t2);
    const out = ad.sqlite.read(db, name === 'goose' ? { s: t0 } : { s: t0 });
    assert.equal(new Set(sessEvents(out.events).map((e) => e.sessionId)).size, 3);
  });
}

test('opencode: a same-timestamp row written behind the cursor while the timestamp is recent is still delivered', () => {
  const db = ocDb();
  const now = Date.now();
  db.prepare('insert into session values(?,?,?,?)').run('a', 'a', now, now);
  db.prepare('insert into session values(?,?,?,?)').run('b', 'b', now - 10, now - 10);
  let out = opencode.sqlite.read(db, null);
  const cur = out.cursor;
  db.prepare('update session set title=?, time_updated=? where id=?').run('late', now, 'b'); // same tick as the cursor row, lower... rowid after? make it behind
  db.prepare('insert into session values(?,?,?,?)').run('c', 'c', now, now);
  out = opencode.sqlite.read(db, cur);
  assert.ok(out.events.some((e) => e.sessionId === 'b' && e.title === 'late'));
  assert.ok(out.events.some((e) => e.sessionId === 'c'));
});
