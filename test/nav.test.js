// AC18 / AC19: Insights menu, hash parsing, static markup and CSS guards for the top bar.
// Spec-only: the DOM is a tiny fake, the markup and CSS are checked as text. The 800/1024/1280/1920 px overflow
// check needs a real browser; here the CSS contract that makes it hold (nowrap, min-width:0, collapsing search) is checked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const WEB = join(import.meta.dirname, '..', 'web');
const { VIEWS, GROUPED, parseHash, initNav } = await import('../web/lib/nav.js');

// ---- parseHash -------------------------------------------------------------------------------------------
test('AC18 VIEWS and GROUPED are the documented lists', () => {
  assert.deepEqual(VIEWS, ['live', 'today', 'sessions', 'waiting', 'projects', 'brain', 'limits', 'budget', 'runs', 'tools', 'tests', 'waste', 'trends', 'commits', 'stats', 'models', 'heatmap', 'records', 'health']);
  assert.deepEqual(GROUPED, ['limits', 'budget', 'runs', 'tools', 'tests', 'waste', 'trends', 'commits', 'stats', 'models', 'heatmap', 'records', 'health']);
  for (const g of GROUPED) assert.ok(VIEWS.includes(g));
});

test('AC18 parseHash maps every existing deep link', () => {
  for (const v of VIEWS) assert.deepEqual(parseHash(`#${v}`), { view: v, arg: null }, v);
});

test('AC18 parseHash: unknown, empty and odd input fall back to live', () => {
  for (const h of ['', '#', '#nope', '#STAGE-x', undefined, null, 42]) {
    const r = parseHash(h);
    assert.equal(r.view, 'live', String(h));
    assert.equal(r.arg, null, String(h));
  }
});

test('AC18 parseHash: #brain/<path> decodes the path, including non-ASCII and emoji', () => {
  const cases = ['Folder/Note.md', 'a b/c d.md', 'Gündem/Not 1.md', '\u{1F4DA} Books/über note.md', 'x#y?z&w.md'];
  for (const p of cases) assert.deepEqual(parseHash(`#brain/${encodeURIComponent(p)}`), { view: 'brain', arg: p }, p);
  assert.deepEqual(parseHash('#brain'), { view: 'brain', arg: null });
});

test('AC18 parseHash: bad percent-encoding gives arg null, never throws', () => {
  for (const h of ['#brain/%E0%A4%A', '#brain/%', '#brain/%zz']) {
    let r;
    assert.doesNotThrow(() => { r = parseHash(h); }, h);
    assert.deepEqual(r, { view: 'brain', arg: null }, h);
  }
});

// ---- fake DOM --------------------------------------------------------------------------------------------
function parseSimple(sel) {
  const m = /^([a-zA-Z][\w-]*)?((?:[.#][\w-]+|\[[^\]]+\])*)$/.exec(sel.trim());
  if (!m) return null;
  const out = { tag: m[1]?.toLowerCase() ?? null, classes: [], id: null, attrs: [] };
  for (const part of m[2].match(/[.#][\w-]+|\[[^\]]+\]/g) ?? []) {
    if (part[0] === '.') out.classes.push(part.slice(1));
    else if (part[0] === '#') out.id = part.slice(1);
    else {
      const a = /^\[([\w-]+)(?:=["']?([^"'\]]*)["']?)?\]$/.exec(part);
      out.attrs.push([a[1], a[2] ?? null]);
    }
  }
  return out;
}

class El {
  constructor(doc, tag, attrs = {}) {
    this.ownerDocument = doc; this.tag = tag.toLowerCase(); this.tagName = tag.toUpperCase();
    this.parent = null; this.children = []; this.attrs = {}; this.listeners = {}; this._text = ''; this.hidden = false; this.style = {};
    for (const [k, v] of Object.entries(attrs)) this.attrs[k] = String(v);
    const self = this;
    this.classList = {
      _set: () => new Set((self.attrs.class ?? '').split(/\s+/).filter(Boolean)),
      _put: (s) => { self.attrs.class = [...s].join(' '); },
      add(...c) { const s = this._set(); c.forEach((x) => s.add(x)); this._put(s); },
      remove(...c) { const s = this._set(); c.forEach((x) => s.delete(x)); this._put(s); },
      contains(c) { return this._set().has(c); },
      toggle(c, force) { const s = this._set(); const on = force ?? !s.has(c); on ? s.add(c) : s.delete(c); this._put(s); return on; },
    };
  }
  get className() { return this.attrs.class ?? ''; }
  set className(v) { this.attrs.class = String(v); }
  get id() { return this.attrs.id ?? ''; }
  get dataset() { const o = {}; for (const [k, v] of Object.entries(this.attrs)) if (k.startsWith('data-')) o[k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = v; return o; }
  get href() { return this.attrs.href ?? ''; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this._text = String(v); this.children = []; }
  get parentNode() { return this.parent; }
  get parentElement() { return this.parent; }
  get firstChild() { return this.children[0] ?? null; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  hasAttribute(k) { return k in this.attrs; }
  append(...c) { for (const x of c) { const n = typeof x === 'string' ? Object.assign(new El(this.ownerDocument, '#text'), { _text: x }) : x; n.parent = this; this.children.push(n); } }
  appendChild(n) { this.append(n); return n; }
  replaceChildren(...c) { this.children = []; this._text = ''; this.append(...c); }
  removeChild(n) { this.children = this.children.filter((x) => x !== n); return n; }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f); }
  removeEventListener(t, f) { this.listeners[t] = (this.listeners[t] ?? []).filter((x) => x !== f); }
  focus() { this.ownerDocument.activeElement = this; }
  blur() { if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body; }
  click() { fire(this, 'click'); }
  getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  contains(n) { for (let x = n; x; x = x.parent) if (x === this) return true; return false; }
  matches(sel) {
    return sel.split(',').some((s) => {
      const parts = s.trim().split(/\s+/);
      const last = parseSimple(parts.pop());
      if (!last || !this._simple(last)) return false;
      let anc = this.parent;
      for (let i = parts.length - 1; i >= 0; i--) {
        const p = parseSimple(parts[i]);
        while (anc && !(p && anc._simple?.(p))) anc = anc.parent;
        if (!anc) return false;
        anc = anc.parent;
      }
      return true;
    });
  }
  _simple(s) {
    if (s.tag && s.tag !== this.tag) return false;
    if (s.id && this.id !== s.id) return false;
    if (s.classes.some((c) => !this.classList.contains(c))) return false;
    return s.attrs.every(([k, v]) => this.hasAttribute(k) && (v === null || this.attrs[k] === v));
  }
  closest(sel) { for (let x = this; x && x.tag !== '#document'; x = x.parent) if (x.matches?.(sel)) return x; return null; }
  querySelectorAll(sel) { const out = []; const walk = (n) => { for (const c of n.children) { if (c.tag !== '#text' && c.matches(sel)) out.push(c); walk(c); } }; walk(this); return out; }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
}

function fire(target, type, init = {}) {
  const ev = { type, target, key: undefined, defaultPrevented: false, _stop: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this._stop = true; }, stopImmediatePropagation() { this._stop = true; }, ...init };
  const doc = target.ownerDocument;
  for (let n = target; n && !ev._stop; n = n.parent) { ev.currentTarget = n; for (const f of [...(n.listeners[type] ?? [])]) f.call(n, ev); }
  if (!ev._stop) { ev.currentTarget = doc; for (const f of [...(doc.listeners[type] ?? [])]) f.call(doc, ev); }
  return ev;
}

function build() {
  const doc = { tag: '#document', listeners: {}, activeElement: null, addEventListener(t, f) { (this.listeners[t] ??= []).push(f); }, removeEventListener(t, f) { this.listeners[t] = (this.listeners[t] ?? []).filter((x) => x !== f); } };
  doc.createElement = (t) => new El(doc, t);
  doc.createTextNode = (t) => Object.assign(new El(doc, '#text'), { _text: String(t) });
  doc.body = new El(doc, 'body');
  doc.activeElement = doc.body;
  const nav = new El(doc, 'nav', { id: 'tabs' });
  doc.body.append(nav);
  const mainLinks = ['live', 'sessions', 'projects', 'brain'].map((v) => new El(doc, 'a', { 'data-view': v, href: `#${v}` }));
  mainLinks.forEach((a) => { a.textContent = a.attrs['data-view']; });
  const wrap = new El(doc, 'div', { class: 'tab-group-wrap' });
  const trigger = new El(doc, 'button', { class: 'tab-group', 'aria-haspopup': 'menu', 'aria-expanded': 'false' });
  trigger.textContent = 'Insights';
  const menu = new El(doc, 'div', { role: 'menu', class: 'tab-menu' });
  const labels = { limits: 'Limits', stats: 'Stats', models: 'Models', records: 'Records', health: 'Health' };
  const items = GROUPED.map((v) => { const a = new El(doc, 'a', { 'data-view': v, href: `#${v}`, role: 'menuitem' }); a.textContent = labels[v]; return a; });
  menu.append(...items);
  wrap.append(trigger, menu);
  nav.append(...mainLinks, wrap);
  return { doc, nav, trigger, menu, items, mainLinks };
}

const isOpen = (t) => t.getAttribute('aria-expanded') === 'true';
const key = (el, k) => fire(el, 'keydown', { key: k });

test('AC18 initNav returns {setActive, close}; the trigger starts closed', () => {
  const d = build();
  const nav = initNav(d.nav, d.doc);
  assert.equal(typeof nav.setActive, 'function');
  assert.equal(typeof nav.close, 'function');
  assert.equal(d.trigger.getAttribute('aria-haspopup'), 'menu');
  assert.equal(isOpen(d.trigger), false);
});

test('AC18 clicking the trigger toggles the menu', () => {
  const d = build(); initNav(d.nav, d.doc);
  d.trigger.click();
  assert.equal(isOpen(d.trigger), true);
  d.trigger.click();
  assert.equal(isOpen(d.trigger), false);
});

test('AC18 Enter, Space and ArrowDown on the trigger open the menu', () => {
  for (const k of ['Enter', ' ', 'ArrowDown']) {
    const d = build(); initNav(d.nav, d.doc);
    d.trigger.focus();
    key(d.trigger, k);
    assert.equal(isOpen(d.trigger), true, `key ${JSON.stringify(k)}`);
  }
});

test('AC18 arrow keys move focus between menu items', () => {
  const d = build(); initNav(d.nav, d.doc);
  d.trigger.focus();
  key(d.trigger, 'ArrowDown');
  if (!d.items.includes(d.doc.activeElement)) key(d.trigger, 'ArrowDown');
  assert.ok(d.items.includes(d.doc.activeElement), 'focus lands on a menu item');
  const i = d.items.indexOf(d.doc.activeElement);
  key(d.doc.activeElement, 'ArrowDown');
  assert.equal(d.items.indexOf(d.doc.activeElement), i + 1, 'ArrowDown moves to the next item');
  key(d.doc.activeElement, 'ArrowUp');
  assert.equal(d.items.indexOf(d.doc.activeElement), i, 'ArrowUp moves back');
});

test('AC18 Esc closes the menu and refocuses the trigger', () => {
  const d = build(); initNav(d.nav, d.doc);
  d.trigger.click();
  d.items[1].focus();
  key(d.items[1], 'Escape');
  assert.equal(isOpen(d.trigger), false);
  assert.equal(d.doc.activeElement, d.trigger);
});

test('AC18 an outside click closes the menu; a route change closes it too', () => {
  const d = build(); const nav = initNav(d.nav, d.doc);
  d.trigger.click();
  fire(d.doc.body, 'click');
  assert.equal(isOpen(d.trigger), false, 'outside click');
  d.trigger.click();
  assert.equal(isOpen(d.trigger), true);
  nav.setActive('limits');
  assert.equal(isOpen(d.trigger), false, 'route change');
  d.trigger.click();
  nav.close();
  assert.equal(isOpen(d.trigger), false, 'close()');
  assert.doesNotThrow(() => nav.close(), 'closing twice is safe');
});

test('AC18 a grouped view lights the trigger with its name and the menu item', () => {
  const d = build(); const nav = initNav(d.nav, d.doc);
  nav.setActive('stats');
  assert.ok(d.trigger.classList.contains('on'));
  assert.match(d.trigger.textContent.trim(), /^Insights\s*·\s*Stats$/);
  assert.deepEqual(d.items.filter((a) => a.classList.contains('on')).map((a) => a.attrs['data-view']), ['stats']);
  nav.setActive('health');
  assert.match(d.trigger.textContent.trim(), /^Insights\s*·\s*Health$/);
  assert.deepEqual(d.items.filter((a) => a.classList.contains('on')).map((a) => a.attrs['data-view']), ['health']);
});

test('AC18 a top-level view lights its own tab and resets the trigger', () => {
  const d = build(); const nav = initNav(d.nav, d.doc);
  nav.setActive('limits');
  nav.setActive('sessions');
  assert.equal(d.trigger.classList.contains('on'), false);
  assert.equal(d.trigger.textContent.trim(), 'Insights');
  assert.equal(d.items.some((a) => a.classList.contains('on')), false);
  assert.deepEqual(d.mainLinks.filter((a) => a.classList.contains('on')).map((a) => a.attrs['data-view']), ['sessions']);
  nav.setActive('brain');
  assert.deepEqual(d.mainLinks.filter((a) => a.classList.contains('on')).map((a) => a.attrs['data-view']), ['brain']);
});

// ---- static markup ---------------------------------------------------------------------------------------
const html = readFileSync(join(WEB, 'index.html'), 'utf8');
const tagsOf = (name) => html.match(new RegExp(`<${name}\\b[^>]*>`, 'gi')) ?? [];

test('AC18 index.html: tabs, Insights trigger and menu links', () => {
  assert.match(html, /<nav\b[^>]*\bid="tabs"/);
  for (const v of VIEWS) {
    const a = tagsOf('a').find((t) => t.includes(`data-view="${v}"`));
    assert.ok(a, `<a data-view="${v}">`);
    assert.match(a, new RegExp(`href="#${v}"`), `href for ${v}`);
  }
  const btn = tagsOf('button').find((t) => /\btab-group\b/.test(t));
  assert.ok(btn, 'button.tab-group');
  assert.match(btn, /aria-haspopup="menu"/);
  assert.match(btn, /aria-expanded="false"/);
  assert.match(html, /<button\b[^>]*tab-group[^>]*>\s*Insights/i);
  const at = html.search(/role="menu"/);
  assert.ok(at > 0, 'role=menu container');
  const region = html.slice(at, at + 1500);
  for (const v of GROUPED) assert.ok(region.includes(`data-view="${v}"`), `menu holds ${v}`);
});

test('AC18 index.html keeps the ids, adds the Brain section and the new stylesheets', () => {
  for (const id of ['top-limit', 'search', 'search-results', 'score']) assert.match(html, new RegExp(`id="${id}"`), id);
  const sec = tagsOf('section').find((t) => /id="view-brain"/.test(t));
  assert.ok(sec, 'section#view-brain');
  assert.match(sec, /\bclass="view"/);
  assert.match(sec, /\bhidden\b/);
  assert.match(html, /href="[^"]*brain\.css"/);
  assert.match(html, /href="[^"]*progress\.css"/);
});

// ---- static CSS ------------------------------------------------------------------------------------------
const css = readFileSync(join(WEB, 'styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

function blockAt(text, openIdx) { // text[openIdx] is '{'; returns the body up to the matching brace
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return text.slice(openIdx + 1, i);
  }
  return text.slice(openIdx + 1);
}
function flatRules(text) { // rules at any depth; at-rule preludes are not rules
  const out = [];
  const re = /([^{}]+)\{/g;
  let m;
  while ((m = re.exec(text))) {
    const sel = m[1].trim();
    const body = blockAt(text, m.index + m[0].length - 1);
    re.lastIndex = m.index + m[0].length + body.length + 1;
    if (sel.startsWith('@')) out.push(...flatRules(body));
    else out.push({ sel, body });
  }
  return out;
}
const rules = flatRules(css);
const navRules = rules.filter((r) => /#tabs|\.tab-group|\.tab-menu|\[role=["']?menu/.test(r.sel));

test('AC19 CSS: top bar is nowrap flex with min-width:0', () => {
  const bar = rules.filter((r) => /#tabs|\.tab-group|header|\.topbar|\.top\b/.test(r.sel));
  assert.ok(bar.some((r) => /flex-wrap:\s*nowrap|white-space:\s*nowrap/.test(r.body)), 'a nowrap rule on the bar');
  assert.ok(bar.some((r) => /min-width:\s*0/.test(r.body)), 'min-width:0 on a bar item');
});

test('AC19 CSS: search collapses to an icon below about 900 px', () => {
  const re = /@media[^{]*\(\s*max-width:\s*(\d+)px\s*\)[^{]*\{/g;
  let m; let found = false;
  while ((m = re.exec(css))) {
    const w = Number(m[1]);
    const body = blockAt(css, m.index + m[0].length - 1);
    if (w >= 800 && w <= 1000 && /#search|\.search/.test(body)) found = true;
  }
  assert.ok(found, 'a max-width media query between 800 and 1000 px restyles the search');
});

test('AC18 CSS: nothing in the nav is pill-shaped and nothing clips the menu', () => {
  assert.ok(navRules.length > 0, 'there are rules for the Insights trigger or menu');
  for (const r of navRules) {
    for (const m of r.body.matchAll(/border-radius:\s*([^;]+)/g)) {
      for (const v of m[1].match(/[\d.]+(px|%|em|rem)?/g) ?? []) {
        const n = parseFloat(v);
        if (v.endsWith('%')) assert.ok(n < 50, `${r.sel}: ${m[0]}`);
        else assert.ok(n <= 6, `${r.sel}: ${m[0]}`);
      }
    }
    assert.doesNotMatch(r.body, /overflow(-x|-y)?:\s*(hidden|auto|scroll)/, `${r.sel} must not clip the menu`);
  }
});
