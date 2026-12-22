// Regression tests: named pipes in place of files the server opens synchronously.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const SRC = new URL('../src/', import.meta.url).href;
/** Runs a module script in a child process: a synchronous open() of a FIFO would block this one forever. */
const child = (code, ...args) => spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', code, ...args], { timeout: 8000, encoding: 'utf8' });

test('a FIFO in place of a sqlite database is skipped by the scan', { skip: process.platform === 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-fifo-'));
  try {
    const p = path.join(dir, 'agent.db');
    execFileSync('mkfifo', [p]);
    const r = child(`
      const { createRegistry } = await import('${SRC}core/registry.js');
      const { createTailer } = await import('${SRC}core/tailer.js');
      const ad = { id: 'x', label: 'x', color: '', apiVersion: 1, roots: () => [], detect: () => ({ state: 'ok', reason: '' }), discover: () => [], parse: () => [],
        sqlite: { paths: () => [process.argv[1]], read: () => ({ events: [], cursor: null }) } };
      const reg = createRegistry([ad], { env: { home: '/nonexistent-home' }, tailer: createTailer({}) });
      await reg.scan({});
      console.log('done');`, p);
    assert.equal(r.stdout.trim(), 'done', String(r.error || r.stderr));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a FIFO in place of a workflow script does not block parse()', { skip: process.platform === 'win32' }, () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-fifo-')));
  try {
    const sid = path.join(home, '.claude', 'projects', '-p', 's1');
    fs.mkdirSync(path.join(sid, 'workflows', 'scripts'), { recursive: true });
    execFileSync('mkfifo', [path.join(sid, 'workflows', 'scripts', 'demo-run1.js')]);
    const r = child(`
      const ad = (await import('${SRC}adapters/claude.js')).default;
      const evs = ad.parse({ path: process.argv[1], home: process.argv[2] }, [{ obj: { type: 'started' }, offset: 0 }], { now: 1 });
      console.log(evs.length);`, path.join(sid, 'subagents', 'workflows', 'run1', 'journal.jsonl'), home);
    assert.equal(r.stdout.trim(), '1', String(r.error || r.stderr));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('pi: a fork header read in an earlier batch still marks the copied entries after it', async () => {
  const pi = (await import(`${SRC}adapters/pi.js`)).default;
  const msg = (id, h) => ({ type: 'message', id, timestamp: `2026-01-15T${h}:00:00.000Z`, message: { role: 'assistant', model: 'm', content: [], usage: { input: 10, output: 5 } } });
  const recs = [{ type: 'session', id: 'FORK', timestamp: '2026-01-15T12:00:00.000Z', cwd: '/w/p', parentSession: 'ORIG' }, msg('a1', 10), msg('a2', 13)];
  const fileState = { unknown: 0 };
  const evs = recs.flatMap((obj, offset) => pi.parse({ path: '/x/1_FORK.jsonl', sessionHint: 'FORK' }, [{ obj, offset }], { now: 1768500000000, fileState }));
  assert.deepEqual(evs.filter((e) => e.type === 'usage').map((e) => e.copiedFrom ?? null), ['ORIG', null]);
});
