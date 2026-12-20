// R95: bug-hunt round 95 regression tests (see .bughunt/ledger.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import omp from '../src/adapters/omp.js';
import { startApp } from '../src/app.js';

const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const stamp = (ms) => new Date(ms).toISOString().replace(/:/g, '-').replace('.', '-');
function fakeOmpHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r95-'));
  fs.mkdirSync(path.join(home, '.omp', 'agent', 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(home, '.omp', 'debug'), { recursive: true });
  return home;
}
const ready = (home, pid, startedAt) => fs.writeFileSync(path.join(home, '.omp', 'debug', `${pid}.ready`), JSON.stringify({ pid, startedAt: startedAt + 0.5 }));
function sessionFile(home, slug, bornMs, lines = []) {
  const dir = path.join(home, '.omp', 'agent', 'sessions', slug);
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${stamp(bornMs)}_01a2-${bornMs}.jsonl`);
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + (lines.length ? '\n' : ''));
  return f;
}

test('R95-01 omp pendingStarts lists a running omp with no session file yet, with its cwd', () => {
  const home = fakeOmpHome();
  try {
    const work = path.join(home, 'Work', 'proj');
    fs.mkdirSync(work, { recursive: true });
    const t = Date.now();
    ready(home, 4242, t);
    fs.mkdirSync(path.join(home, '.omp', 'agent', 'sessions', '-Work-proj')); // omp creates the folder at start
    assert.deepEqual(omp.pendingStarts({ home }, readJson), [{ pid: 4242, startedAt: t, cwd: work }]);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('R95-01 omp pendingStarts drops a start once its new or resumed session file exists, one file per process', () => {
  const home = fakeOmpHome();
  try {
    const t = Date.now();
    ready(home, 11, t);
    ready(home, 12, t + 1000);
    sessionFile(home, '-a', t + 150); // new session of pid 11 (nearest)
    assert.deepEqual(omp.pendingStarts({ home }, readJson).map((p) => p.pid), [12]);
    // pid 12 resumed an old session (old name) that it wrote after it started.
    const old = sessionFile(home, '-b', t - 3_600_000);
    fs.utimesSync(old, new Date(t + 2000), new Date(t + 2000));
    assert.deepEqual(omp.pendingStarts({ home }, readJson), []);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('R95-01 omp pendingStarts ignores malformed or mismatched ready files and never throws', () => {
  const home = fakeOmpHome();
  try {
    const d = path.join(home, '.omp', 'debug');
    fs.writeFileSync(path.join(d, '5.ready'), 'not json');
    fs.writeFileSync(path.join(d, '6.ready'), JSON.stringify({ pid: 7, startedAt: Date.now() }));
    fs.writeFileSync(path.join(d, '8.ready'), JSON.stringify({ pid: 8 }));
    fs.writeFileSync(path.join(d, 'x.ready'), JSON.stringify({ pid: 9, startedAt: Date.now() }));
    assert.deepEqual(omp.pendingStarts({ home }, readJson), []);
    assert.deepEqual(omp.pendingStarts({}, readJson), []);
    assert.deepEqual(omp.pendingStarts({ home }, null), []);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

const get = (port, p) => new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: p, headers: { Host: `127.0.0.1:${port}` }, setHost: false }, (r) => { let b = ''; r.on('data', (x) => (b += x)); r.on('end', () => res(b)); }).on('error', rej));

test('R95-01 a running omp without a transcript is shown live, then replaced by its real session', async () => {
  const home = fakeOmpHome();
  const t = Date.now() - 5000;
  const pid = process.pid; // a live pid
  ready(home, pid, t);
  const app = await startApp({ home, port: 0, notify: false, history: false });
  const ids = async () => JSON.parse(await get(app.port, '/api/snapshot')).sessions.map((s) => `${s.id}|${s.status}|${s.harness}`);
  const waitFor = async (pred) => { for (let i = 0; i < 60; i++) { const v = await ids(); if (pred(v)) return v; await new Promise((r) => setTimeout(r, 150)); } return ids(); };
  try {
    const pendingId = `omp:start:${pid}:${t}`;
    let v = await waitFor((l) => l.some((x) => x.startsWith(pendingId)));
    assert.ok(v.includes(`${pendingId}|running|omp`), v.join(','));
    // omp writes the session file after the first model answer: the placeholder goes, the real session stays.
    sessionFile(home, '-w', t + 150, [
      { type: 'session', version: 3, id: 'real-1', timestamp: new Date(t + 150).toISOString(), cwd: '/w' },
      { type: 'message', id: 'm1', timestamp: new Date(t + 9000).toISOString(), message: { role: 'user', content: 'hi' } },
    ]);
    v = await waitFor((l) => !l.some((x) => x.startsWith(pendingId)) && l.some((x) => x.includes('real-1') || x.includes('01a2-')));
    assert.ok(!v.some((x) => x.startsWith(pendingId)), v.join(','));
  } finally {
    await app.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('R95-01 a dead pid never shows a placeholder', async () => {
  const home = fakeOmpHome();
  ready(home, 999_999_9, Date.now());
  const app = await startApp({ home, port: 0, notify: false, history: false, pidAliveImpl: () => false });
  try {
    await new Promise((r) => setTimeout(r, 2500));
    const s = JSON.parse(await get(app.port, '/api/snapshot')).sessions;
    assert.equal(s.filter((x) => x.id.includes(':start:')).length, 0);
  } finally {
    await app.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('R95-01 a removed session reaches SSE clients as a tombstone, coalesced with patches', async () => {
  const { EventEmitter } = await import('node:events');
  const { createServer } = await import('../src/server.js');
  const bus = new EventEmitter();
  const api = { snapshot: async () => ({ sessions: [] }), stats: async () => ({}), health: async () => ({}), pricing: async () => ({}) };
  const srv = await createServer({ port: 0, api, bus });
  let body = '';
  const req = http.get({ host: '127.0.0.1', port: srv.port, path: '/api/events', headers: { Host: `127.0.0.1:${srv.port}` }, setHost: false }, (r) => r.on('data', (d) => (body += d)));
  try {
    for (let i = 0; i < 40 && !body.includes('hello'); i++) await new Promise((r) => setTimeout(r, 50));
    bus.emit('patch', { sessions: [{ id: 'a', status: 'running' }] });
    bus.emit('patch', { sessions: [], removed: ['a', 'b'] });
    for (let i = 0; i < 40 && !body.includes('"removed"'); i++) await new Promise((r) => setTimeout(r, 50));
    const frame = body.split('\n').filter((l) => l.startsWith('data:') && l.includes('"patch"')).pop();
    const sessions = JSON.parse(frame.slice(5)).data.sessions;
    assert.deepEqual(sessions, [{ id: 'a', removed: true }, { id: 'b', removed: true }]);
  } finally { req.destroy(); await srv.close(); }
});

test('R95-01 the web client deletes tombstoned sessions instead of storing them', () => {
  const src = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const i = src.indexOf("case 'patch'");
  assert.ok(i > 0);
  assert.match(src.slice(i, i + 600), /removed === true\) state\.sessions\.delete/);
});
