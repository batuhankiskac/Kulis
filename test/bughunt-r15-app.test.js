// Bug hunt round 15: app-level regressions (cost bookkeeping follows the store's usage owner).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const get = (port, p) => new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: p, headers: { Host: `127.0.0.1:${port}` }, setHost: false }, (r) => { let b = ''; r.on('data', (d) => (b += d)); r.on('end', () => res(b)); }).on('error', rej));

test('R16-02 weekly card: harness shares are of the week, not of the five listed', async () => {
  const { drawCard } = await import('../web/views/weekly.js');
  const texts = [];
  const ctx = new Proxy({}, {
    get: (t, k) => k === 'fillText' ? (s) => texts.push(String(s)) : k === 'measureText' ? (s) => ({ width: String(s).length * 8 }) : k in t ? t[k] : () => ({ addColorStop() {} }),
    set: (t, k, v) => { t[k] = v; return true; },
  });
  const canvas = { width: 0, height: 0, getContext: () => ctx };
  const e = (n, t) => ({ name: n, tokens: { total: t, in: t, out: 0, cacheRead: 0, cacheWrite: 0 }, apiEquivalentUsd: t });
  drawCard(canvas, { windows: { d7: { tokens: { total: 700, in: 700, out: 0, cacheRead: 0, cacheWrite: 0 } } }, byWindow: { d7: { harness: ['claude', 'codex', 'omp', 'agy', 'goose', 'gemini', 'cline'].map((h) => e(h, 100)) } } });
  const shares = texts.filter((s) => /\d+%$/.test(s));
  assert.equal(shares.length, 5, String(texts));
  for (const s of shares) assert.match(s, / 14%$/);
});
