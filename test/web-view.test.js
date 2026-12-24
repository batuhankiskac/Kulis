// lib/view.js pollView: poll schedule, dropped stale answers, error state and hide().
import test from 'node:test';
import assert from 'node:assert/strict';
import { pollView } from '../web/lib/view.js';

function mk(tag) {
  return {
    tag, children: [], className: '', hidden: false, _text: '',
    append(...c) { this.children.push(...c); },
    replaceChildren(...c) { this._text = ''; this.children = [...c]; },
    set textContent(v) { this._text = String(v); this.children = []; },
    get textContent() { return this._text + this.children.map((c) => c.textContent).join('|'); },
  };
}

const settle = () => new Promise((r) => setImmediate(r));

/** A view over a fetch whose answers the test releases by hand. */
function setup(t, extra = {}) {
  const saved = globalThis.document;
  globalThis.document = { createElement: mk };
  t.after(() => { globalThis.document = saved; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = [];
  const root = mk('section');
  const view = pollView(root, {
    path: '/api/x', ms: 1000, title: 'X', sub: 'about x', bodyClass: 'x-body', errorText: 'Could not load x.',
    fetchJson: (path) => new Promise((resolve, reject) => pending.push({ path, resolve, reject })),
    render: (body, data) => { const e = mk('p'); e.textContent = data.name; body.append(e); },
    ...extra,
  });
  const body = root.children[1];
  return { root, view, body, pending };
}

test('pollView polls on a chain: the next request starts ms after the last answer', async (t) => {
  const { root, view, body, pending } = setup(t);
  assert.equal(pending.length, 0, 'nothing is fetched before show()');
  view.show();
  assert.equal(root.hidden, false);
  assert.equal(body.textContent, 'Loading…');
  assert.deepEqual(pending.map((p) => p.path), ['/api/x']);
  t.mock.timers.tick(5000);
  assert.equal(pending.length, 1, 'no second request while the first is unanswered');
  pending[0].resolve({ name: 'one' });
  await settle();
  assert.equal(body.textContent, 'one');
  t.mock.timers.tick(999);
  assert.equal(pending.length, 1);
  t.mock.timers.tick(1);
  assert.equal(pending.length, 2);
});

test('pollView drops an answer overtaken by a newer request or by hide()', async (t) => {
  const { view, body, pending } = setup(t);
  view.show();
  view.show();
  pending[1].resolve({ name: 'new' });
  await settle();
  pending[0].resolve({ name: 'old' });
  await settle();
  assert.equal(body.textContent, 'new');
  t.mock.timers.tick(1000);
  view.hide();
  pending[2].resolve({ name: 'late' });
  await settle();
  assert.equal(body.textContent, 'new');
});

test('pollView error state: a message without data, the previous data with it', async (t) => {
  const { view, body, pending } = setup(t);
  view.show();
  pending[0].reject(new Error('offline'));
  await settle();
  assert.equal(body.textContent, 'Could not load x.');
  t.mock.timers.tick(1000);
  pending[1].resolve([1]);
  await settle();
  assert.equal(body.textContent, 'Could not load x.', 'a payload that is not an object is rejected');
  t.mock.timers.tick(1000);
  pending[2].resolve({ name: 'back' });
  await settle();
  t.mock.timers.tick(1000);
  pending[3].resolve(null);
  await settle();
  assert.equal(body.textContent, 'back');
});

test('pollView hide() stops the polling', async (t) => {
  const { root, view, pending } = setup(t);
  view.show();
  pending[0].resolve({ name: 'one' });
  await settle();
  view.hide();
  assert.equal(root.hidden, true);
  t.mock.timers.tick(60_000);
  assert.equal(pending.length, 1);
});
