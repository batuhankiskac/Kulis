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
