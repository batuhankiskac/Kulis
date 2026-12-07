// R44: stage shelf age cutoff and token/activity baselines across reconnects. Fake canvas/DOM, own process.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const calls = [];
const stops = [];
const mkctx = () => new Proxy({}, {
  get: (t, k) => k === 'measureText' ? (s) => ({ width: String(s).length * 6 })
    : k === 'createRadialGradient' ? () => ({ addColorStop: (o, c) => stops.push(c) })
    : k in t ? t[k] : (...a) => { calls.push([k, a]); return new Proxy(function () {}, { get: () => () => {} }); },
  set: (t, k, v) => { t[k] = v; return true; },
});
const mkEl = () => {
  const el = { width: 0, height: 0, style: {}, hidden: false, offsetParent: {}, getContext: mkctx, getBoundingClientRect: () => ({ width: 1000, height: 600, left: 0, top: 0, right: 1000, bottom: 600 }), addEventListener() {}, classList: { toggle() {}, contains: () => false }, querySelectorAll: () => [], replaceChildren() {}, append() {}, setAttribute() {} };
  el.parentElement = el;
  return el;
};
globalThis.window = { matchMedia: () => ({ matches: false, addEventListener() {} }), devicePixelRatio: 1 };
globalThis.document = { hidden: false, addEventListener() {}, createElement: () => mkEl() };
globalThis.ResizeObserver = class { observe() {} };
let cb;
globalThis.requestAnimationFrame = (f) => { cb = f; return 1; };
globalThis.cancelAnimationFrame = () => {};
const { createStage } = await import('../web/stage.js');

test('R44-01 finished sessions older than SHELF_MAX_AGE stay off the backstage shelf', () => {
  const st = createStage({ canvas: mkEl(), tip: mkEl(), ticker: mkEl() });
  const now = Date.now(), DAY = 86400000;
  const m = new Map();
  for (let i = 0; i < 4; i++) m.set('old' + i, { id: 'old' + i, harness: 'claude', status: 'finished', startedAt: now - 5 * DAY, lastActivityAt: now - 3 * DAY, title: 't' });
  m.set('new', { id: 'new', harness: 'claude', status: 'finished', startedAt: now - 5000, lastActivityAt: now - 60000 });
  st.setSessions(m, { reset: true });
  st.start();
  let t = performance.now() + 20;
  for (let i = 0; i < 30; i++) cb(t += 16);
  calls.length = 0; cb(t += 16);
  const heads = calls.filter(([k, a]) => k === 'arc' && a[2] === 6.2).length;
  st.stop();
  assert.equal(heads, 1);
});

test('R44-02 a reconnect snapshot re-baselines tokens, so the next small patch does not flare the figure', () => {
  const st = createStage({ canvas: mkEl(), tip: mkEl(), ticker: mkEl() });
  const now = Date.now();
  const mk = (tok, acts) => ({ id: 'a', harness: 'claude', status: 'running', startedAt: now - 9e5, lastActivityAt: now, tokens: { in: tok, out: 0, cacheWrite: 0 }, activity: acts });
  let clock = performance.now() + 1000; // rAF time only moves forward
  const run = (n) => { for (let i = 0; i < n; i++) cb(clock += 16); };
  const glowAlpha = () => { stops.length = 0; cb(clock += 16); const a = stops.filter((s) => s.startsWith('rgba') && !s.endsWith(',0)')).map((s) => +s.split(',')[3].replace(')', '')); return Math.max(0, ...a); };
  st.setSessions(new Map([['a', mk(1000, [])]]), { reset: true }); st.start(); run(40);
  const acts = [1, 2, 3].map((i) => ({ ts: now + i, type: 'tool', text: 'Edit', tool: 'Edit', name: 'Edit' }));
  st.setSessions(new Map([['a', mk(5_000_000, acts)]]), { reset: true });
  run(5);
  const base = glowAlpha();
  st.setSessions(new Map([['a', mk(5_000_100, acts)]]));
  st.noteChanged([mk(5_000_100, acts)]);
  run(5);
  const after = glowAlpha();
  st.stop();
  assert.ok(after < base + 0.1, `glow ${base.toFixed(2)} -> ${after.toFixed(2)}`);
});
