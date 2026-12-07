import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEventLog } from '../web/lib/score.js';
import { createScore } from '../web/views/score.js';
import { recordCanvas } from '../web/lib/share.js';

const NOW = 1_800_000_000_000;
const ctxStub = new Proxy({}, { get: (t, k) => k === 'measureText' ? () => ({ width: 10 }) : (t[k] ?? (() => {})), set: (t, k, v) => { t[k] = v; return true; } });
const canvas = () => ({ clientWidth: 800, clientHeight: 400, width: 0, height: 0, getContext: () => ctxStub, addEventListener() {}, removeEventListener() {}, getBoundingClientRect: () => ({ left: 0, top: 0 }) });
const sess = { id: 's1', harness: 'claude', title: 't', status: 'running', startedAt: NOW - 120000, lastActivityAt: NOW - 1000, parentId: null, attention: null, activity: [], children: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

for (const mode of ['rejects', 'null']) test(`V1 (${mode}): failed /api/session is retried later, with backoff`, async () => {
  let calls = 0, t = NOW;
  // production fetchJson (web/app.js getJson) resolves null on failure; a rejection is also handled
  const fetchJson = async (u) => { if (u.startsWith('/api/session')) { calls++; if (mode === 'null') return null; throw new Error('503'); } return { frames: [] }; };
  const sc = createScore({ canvas: canvas(), fetchJson, reducedMotion: true, clockNow: () => t });
  sc.setSessions(new Map([['s1', sess]]));
  sc.start(); await sleep(10);
  assert.equal(calls, 1);
  sc.stop(); sc.start(); await sleep(10); // immediately again: still backing off
  assert.equal(calls, 1, 'no hammering');
  t += 60_000; sc.stop(); sc.start(); await sleep(10);
  assert.ok(calls >= 2, `fetched ${calls} time(s) after failure`);
  sc.destroy();
});

for (const mode of ['rejects', 'null']) test(`V2 (${mode}): failed /api/replay is retried while panned (same key)`, async () => {
  let calls = 0, t = NOW;
  const fetchJson = async (u) => { if (u.startsWith('/api/replay')) { calls++; if (mode === 'null') return null; throw new Error('503'); } return { timeline: [] }; };
  const sc = createScore({ canvas: canvas(), fetchJson, reducedMotion: true, clockNow: () => t });
  sc.setSessions(new Map([['s1', sess]]));
  sc.start(); await sleep(10);
  t += 1000; sc.stop(); sc.start(); await sleep(10);
  assert.ok(calls >= 2, `replay fetched ${calls} time(s)`);
  sc.destroy();
});

test('V3: same-ms events sharing a long prefix stay distinct; snapshot and timeline still dedupe', () => {
  const log = createEventLog();
  const p = 'Bash ' + 'x'.repeat(80);
  log.add('a', [{ ts: NOW, type: 'tool', text: p + ' one' }, { ts: NOW, type: 'tool', text: p + ' two' }]);
  assert.equal(log.get('a').length, 2);
  const log2 = createEventLog();
  log2.add('a', [{ ts: NOW, type: 'tool', text: p + ' one' }, { ts: NOW, type: 'tool', text: p + ' two' }]);
  log2.add('a', [{ ts: NOW, type: 'tool', text: p + ' one', key: 'k1' }, { ts: NOW, type: 'tool', text: p + ' two', key: 'k2' }]);
  assert.equal(log2.get('a').length, 2);
  log2.add('a', [{ ts: NOW, type: 'tool', text: p + ' one', key: 'k1' }]);
  assert.equal(log2.get('a').length, 2);
  const log3 = createEventLog();
  log3.add('a', [{ ts: NOW, type: 'tool', text: 'T', key: 'k1' }]);
  log3.add('a', [{ ts: NOW, type: 'tool', text: 'T' }]);
  assert.equal(log3.get('a').length, 1);
});

test('V4: capture tracks are stopped when MediaRecorder throws, stop() throws, or onerror fires', async () => {
  const saved = globalThis.MediaRecorder;
  try {
    let stopped = 0;
    const c = { captureStream: () => ({ getTracks: () => [{ stop: () => stopped++ }] }) };
    globalThis.MediaRecorder = class { constructor() { throw new Error('bad mime'); } };
    assert.equal(await recordCanvas(c, 'x.webm', 500), false);
    assert.equal(stopped, 1, 'constructor throw');

    stopped = 0;
    globalThis.MediaRecorder = class { constructor() { this.state = 'recording'; } start() {} stop() { throw new Error('boom'); } };
    assert.equal(await recordCanvas(c, 'x.webm', 500), false);
    assert.equal(stopped, 1, 'stop() throw');

    stopped = 0;
    globalThis.MediaRecorder = class { constructor() { this.state = 'recording'; } start() { queueMicrotask(() => this.onerror()); } stop() {} };
    assert.equal(await recordCanvas(c, 'x.webm', 500), false);
    assert.equal(stopped, 1, 'onerror');
  } finally { globalThis.MediaRecorder = saved; }
});
