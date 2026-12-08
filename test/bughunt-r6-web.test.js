// Bug hunt round 6 web regression tests (ids from .bughunt/ledger.md).
import test from 'node:test';
import assert from 'node:assert/strict';

const any = () => new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive ? () => 0 : k === 'then' ? undefined : any()), apply: () => any(), construct: () => any() });

test('R6-05 a stopped stage does not queue spawn/finish effects (the queue only drains while animating)', async () => {
  globalThis.window ??= any(); globalThis.document ??= any();
  globalThis.ResizeObserver ??= class { observe() {} disconnect() {} };
  globalThis.requestAnimationFrame ??= () => 1; globalThis.cancelAnimationFrame ??= () => {};
  const { createStage } = await import('../web/stage.js');
  const st = createStage({ canvas: any(), tip: any(), ticker: any() });
  const now = Date.now();
  const root = { id: 'root', harness: 'claude', status: 'running', startedAt: now - 60000, lastActivityAt: now };
  st.setSessions(new Map([['root', root]]));
  st.stop();
  for (let i = 0; i < 50; i++) {
    const kid = { id: `k${i}`, parentId: 'root', harness: 'claude', status: 'running', startedAt: now, lastActivityAt: now };
    st.noteChanged([kid]);
    st.noteChanged([{ ...kid, status: 'finished' }]);
  }
  assert.equal(st.pendingFx(), 0);
});

import { readFileSync } from 'node:fs';

test('R6-06/07 app.js: a hello snapshot re-baselines the burn meter, and a CLOSED EventSource reconnects', () => {
  const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const hello = app.slice(app.indexOf("case 'hello':"), app.indexOf("case 'patch':"));
  assert.match(hello, /prevCost\.clear\(\)/);
  assert.match(hello, /samples\.length = 0/);
  assert.match(app, /readyState === EventSource\.CLOSED\)[^\n]*setTimeout\(connect/);
});

test('R7-06 a stage started in a hidden (background) tab does not run, so it queues no effects', async () => {
  const prevDoc = globalThis.document;
  globalThis.document = new Proxy({}, { get: (t, k) => (k === 'hidden' ? true : any()) });
  try {
    globalThis.window ??= any();
    globalThis.ResizeObserver ??= class { observe() {} disconnect() {} };
    globalThis.requestAnimationFrame ??= () => 1; globalThis.cancelAnimationFrame ??= () => {};
    const { createStage } = await import('../web/stage.js');
    const st = createStage({ canvas: any(), tip: any(), ticker: any() });
    const now = Date.now();
    st.setSessions(new Map([['root', { id: 'root', harness: 'claude', status: 'running', startedAt: now - 60000, lastActivityAt: now }]]));
    st.start();
    for (let i = 0; i < 20; i++) st.noteChanged([{ id: `k${i}`, parentId: 'root', harness: 'claude', status: 'running', startedAt: now, lastActivityAt: now }]);
    assert.equal(st.pendingFx(), 0);
  } finally { globalThis.document = prevDoc; }
});

import { costTree, summaryModel } from '../web/lib/drawer.js';

test('R8-01 drawer: unpriced sessions are never shown as $0; a mixed subtree total is a lower bound', () => {
  const S = {
    a: { id: 'a', status: 'finished', children: ['b', 'c'], cost: { apiEquivalentUsd: null, basis: 'unpriced' } },
    b: { id: 'b', status: 'finished', children: [], cost: { apiEquivalentUsd: null, basis: 'unpriced' } },
    c: { id: 'c', status: 'finished', children: [], cost: { apiEquivalentUsd: 2, basis: 'notional' } },
  };
  const t = costTree('a', (id) => S[id]);
  const row = (id) => t.rows.find((r) => r.id === id);
  assert.equal(row('a').own, null);
  assert.equal(row('b').total, null);
  assert.equal(row('a').total, 2);
  assert.equal(row('a').partial, true);
  assert.match(summaryModel(S.a, null, (id) => S[id], 0).stats[1].value, /^\$2\.00\+$/);
  const U = { a: { ...S.a, children: ['b'] }, b: S.b };
  assert.equal(summaryModel(U.a, null, (id) => U[id], 0).stats[1].value, 'unpriced');
});

test('R9-04 drawer: a server-shaped unpriced session (apiEquivalentUsd 0, basis unpriced) is unpriced, not $0', async () => {
  const { costTree, summaryModel } = await import('../web/lib/drawer.js');
  const U = { apiEquivalentUsd: 0, billedUsd: null, basis: 'unpriced', partial: false };
  const S = {
    a: { id: 'a', status: 'finished', children: ['b'], cost: { apiEquivalentUsd: 2, billedUsd: null, basis: 'notional', partial: false } },
    b: { id: 'b', status: 'finished', children: [], cost: U },
  };
  assert.equal(summaryModel(S.b, null, (id) => S[id], 0).stats[1].value, 'unpriced');
  const t = costTree('a', (id) => S[id]);
  assert.equal(t.rows.find((r) => r.id === 'b').own, null);
  assert.equal(t.partial, true);
});

test('R10-01 score axis: ticks stay on round local hours across a DST change', async () => {
  const { scoreTicks } = await import('../web/lib/score.js');
  const H = 3600e3;
  const change = Date.UTC(2026, 10, 1, 6); // New York fall-back: -4 h before, -5 h after
  const off = (t) => (t < change ? -4 * H : -5 * H);
  const ticks = scoreTicks(change - 9 * H, change + 15 * H, off);
  const local = ticks.map((t) => new Date(t + off(t)).getUTCHours());
  assert.ok(ticks.length >= 4);
  assert.ok(local.every((h) => h % 4 === 0), `local hours ${local}`);
  // a plain number still works as before
  assert.deepEqual(scoreTicks(0, 4 * H, 0), [0, H, 2 * H, 3 * H, 4 * H]);
});

test('R11-06 score axis: a window inside the repeated fall-back hour keeps all its ticks', async () => {
  const { scoreTicks } = await import('../web/lib/score.js');
  const H = 3600e3, M = 60e3;
  const change = Date.UTC(2026, 10, 1, 6); // 02:00 EDT -> 01:00 EST
  const off = (t) => (t < change ? -4 * H : -5 * H);
  const ticks = scoreTicks(change - 10 * M, change + 20 * M, off); // 01:50 EDT .. 01:20 EST
  assert.equal(ticks.length, 7);
  for (let i = 1; i < ticks.length; i++) assert.equal(ticks[i] - ticks[i - 1], 5 * M);
  const two = scoreTicks(change - 30 * M, change + 90 * M, off); // 01:30 EDT .. 02:30 EST, 30 min steps
  assert.deepEqual(two.map((t, i) => (i ? t - two[i - 1] : 0)).slice(1), [30 * M, 30 * M, 30 * M, 30 * M]);
  // spring-forward: no tick in the skipped hour, no duplicates
  const sp = Date.UTC(2026, 2, 8, 7); // 02:00 EST -> 03:00 EDT
  const off2 = (t) => (t < sp ? -5 * H : -4 * H);
  const s2 = scoreTicks(sp - 3 * H, sp + 3 * H, off2);
  assert.ok(s2.every((t) => new Date(t + off2(t)).getUTCHours() % 1 === 0 && new Date(t + off2(t)).getUTCHours() !== 2));
  assert.equal(new Set(s2).size, s2.length);
});

test('R13-04 display rounding never contradicts the data (tiny cost, near-0/100 percent, 999.6 tokens, sub-second reset)', async () => {
  const { fmtUsd, fmtPct, fmtTokens } = await import('../web/lib/format.js');
  const { planningRows, fmtReset, roundPct } = await import('../web/lib/limits.js');
  assert.equal(fmtUsd(0.00004), '<$0.0001');
  assert.equal(fmtUsd(-0.00004), '-<$0.0001');
  assert.equal(fmtUsd(0.0012), '$0.0012');
  assert.equal(fmtPct(0.996), '>99%');
  assert.equal(fmtPct(0.003), '<1%');
  assert.equal(fmtPct(0), '0%');
  assert.equal(fmtPct(1), '100%');
  assert.equal(fmtTokens(999.6), '1k');
  assert.equal(fmtTokens(999), '999');
  assert.equal(roundPct(99.6), '>99');
  assert.equal(planningRows({ remainingPct: 0.4 })[0].text, '<1% left');
  assert.equal(fmtReset(1000400, 1000000), 'resetting now');
});
