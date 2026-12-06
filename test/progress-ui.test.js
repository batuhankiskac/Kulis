// AC17: web/lib/progress.js renders from DOM nodes only. Uses a minimal fake DOM that throws on HTML-injection APIs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

class El {
  constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.style = { setProperty: (k, v) => { this.style[k] = v; } }; this._text = ''; this.className = ''; this.dataset = {}; this.listeners = {}; }
  get classList() {
    const self = this;
    const set = () => new Set(self.className.split(/\s+/).filter(Boolean));
    return {
      add(...c) { const s = set(); c.forEach((x) => s.add(x)); self.className = [...s].join(' '); },
      remove(...c) { const s = set(); c.forEach((x) => s.delete(x)); self.className = [...s].join(' '); },
      toggle(c, on) { const s = set(); (on ?? !s.has(c)) ? s.add(c) : s.delete(c); self.className = [...s].join(' '); },
      contains: (c) => set().has(c),
    };
  }
  _wrap(x) { return typeof x === 'string' ? Object.assign(new El('#text'), { _text: x }) : x; }
  append(...c) { for (const x of c) if (x != null) this.children.push(this._wrap(x)); }
  appendChild(x) { this.children.push(this._wrap(x)); return x; }
  replaceChildren(...c) { this.children = []; this.append(...c); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  addEventListener(t, f) { this.listeners[t] = f; }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set innerHTML(_) { throw new Error('innerHTML is forbidden'); }
  get innerHTML() { throw new Error('innerHTML is forbidden'); }
  set outerHTML(_) { throw new Error('outerHTML is forbidden'); }
  insertAdjacentHTML() { throw new Error('insertAdjacentHTML is forbidden'); }
}
const doc = { createElement: (t) => new El(t), createElementNS: (_, t) => new El(t), createTextNode: (t) => Object.assign(new El('#text'), { _text: String(t) }) };
globalThis.document = doc;
const { renderProgress } = await import('../web/lib/progress.js');

function* walk(n) { yield n; for (const c of n.children) yield* walk(c); }
const segs = (root) => [...walk(root)].filter((n) => n.tag !== '#text' && /seg/.test(n.className));
const countsByClass = (list) => { const m = new Map(); for (const n of list) m.set(n.className, (m.get(n.className) ?? 0) + 1); return [...m.values()].sort(); };
const WF = { done: 2, total: 5, current: 'Build', source: 'workflow', subagents: { running: 1, finished: 3 } };

test('AC17 absent progress renders null', () => {
  assert.equal(renderProgress(undefined, doc, {}), null);
  assert.equal(renderProgress(null, doc, {}), null);
  assert.equal(renderProgress(undefined, doc), null);
});

test('AC17 done/total draws one square segment per step with done ones distinguished', () => {
  const el = renderProgress(WF, doc, {});
  assert.ok(el);
  const s = segs(el);
  assert.equal(s.length, 5);
  assert.deepEqual(countsByClass(s), [2, 3]);
  assert.ok(!/radius|pill/i.test([...walk(el)].map((n) => n.className).join(' ')), 'nothing is pill-shaped');
});

test('AC17 a finished list has a single segment state', () => {
  const s = segs(renderProgress({ done: 4, total: 4, current: null, source: 'tasks', subagents: { running: 0, finished: 0 } }, doc, {}));
  assert.equal(s.length, 4);
  assert.deepEqual(countsByClass(s), [4]);
});

test('AC17 above 24 segments the bar becomes one continuous element', () => {
  const el = renderProgress({ done: 10, total: 40, current: 'x', source: 'tasks', subagents: { running: 0, finished: 0 } }, doc, {});
  assert.ok(el);
  assert.ok(segs(el).length < 24, 'no per-step segments');
  const boundary = renderProgress({ done: 3, total: 24, current: null, source: 'tasks', subagents: { running: 0, finished: 0 } }, doc, {});
  assert.equal(segs(boundary).length, 24);
});

test('AC17 shows the current step name and the subagent summary', () => {
  const t = renderProgress(WF, doc, {}).textContent;
  assert.match(t, /Build/);
  assert.match(t, /sub\s+3 done \/ 1 running/);
  assert.ok(!t.includes('%'), 'no percentage text');
});

test('AC17 subagent-only progress renders counts without segments', () => {
  const el = renderProgress({ done: null, total: null, current: null, source: 'agents', subagents: { running: 2, finished: 1 } }, doc, {});
  assert.ok(el);
  assert.equal(segs(el).length, 0);
  assert.match(el.textContent, /sub\s+1 done \/ 2 running/);
});

test('AC17 compact mode still renders and step text stays text', () => {
  const evil = { done: 1, total: 2, current: '<img src=x onerror=alert(1)>', source: 'tasks', subagents: { running: 0, finished: 0 } };
  const full = renderProgress(evil, doc, {});
  const compact = renderProgress(evil, doc, { compact: true });
  assert.ok(full && compact);
  assert.ok(segs(compact).length === 2);
  assert.ok([...walk(full)].every((n) => n.tag !== 'img'));
  assert.match(full.textContent, /<img src=x onerror=alert\(1\)>/);
});

test('AC17 progress.js and its consumers use DOM nodes, not HTML strings', () => {
  const src = fs.readFileSync(path.join(ROOT, 'web/lib/progress.js'), 'utf8');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(src));
  assert.match(src, /renderProgress/);
  for (const f of ['web/views/sessions.js', 'web/stage.js']) {
    const t = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.match(t, /renderProgress/, `${f} uses the progress renderer`);
    assert.match(t, /progress/, `${f} reads session.progress`);
  }
  assert.ok(fs.existsSync(path.join(ROOT, 'web/progress.css')));
});
