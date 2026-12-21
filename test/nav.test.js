// AC18 / AC19: sections and sub-tabs, hash parsing, static markup and CSS guards for the top bar.
// Spec-only: the DOM is a tiny fake, the markup and CSS are checked as text. The 800/1024/1280/1920 px overflow
// check needs a real browser; here the CSS contract that makes it hold (nowrap, min-width:0, collapsing search) is checked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const WEB = join(import.meta.dirname, '..', 'web');
const { VIEWS, SECTIONS, sectionOf, parseHash, initNav } = await import('../web/lib/nav.js');

// ---- parseHash -------------------------------------------------------------------------------------------
test('AC18 every view belongs to exactly one section', () => {
  assert.deepEqual(SECTIONS.map((x) => x.id), ['live', 'sessions', 'projects', 'usage', 'history', 'health', 'brain']);
  assert.equal(new Set(VIEWS).size, VIEWS.length, 'no view twice');
  for (const v of ['live', 'today', 'sessions', 'waiting', 'projects', 'brain', 'limits', 'budget', 'runs', 'tools', 'tests', 'waste', 'trends', 'commits', 'models', 'heatmap', 'health']) assert.ok(VIEWS.includes(v), v);
  assert.equal(sectionOf('waste'), 'usage');
  assert.equal(sectionOf('heatmap'), 'history');
  assert.equal(sectionOf('nope'), 'live');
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
  doc.body = new El(doc, 'body');
  const nav = new El(doc, 'nav', { id: 'tabs' });
  const sub = new El(doc, 'nav', { id: 'subtabs' });
  doc.body.append(nav, sub);
  const sectionLinks = SECTIONS.map((x) => { const a = new El(doc, 'a', { 'data-section': x.id, href: `#${x.views[0]}` }); a.textContent = x.label; return a; });
  nav.append(...sectionLinks);
  const groups = SECTIONS.map((x) => {
    const g = new El(doc, 'div', { 'data-section': x.id });
    g.append(...x.views.map((v) => new El(doc, 'a', { 'data-view': v, href: `#${v}` })));
    return g;
  });
  sub.append(...groups);
  return { doc, nav, sub, sectionLinks, groups };
}
const onSections = (d) => d.sectionLinks.filter((a) => a.classList.contains('on')).map((a) => a.attrs['data-section']);
const onViews = (d) => d.sub.querySelectorAll('a[data-view]').filter((a) => a.classList.contains('on')).map((a) => a.attrs['data-view']);

test('AC18 initNav returns {setActive}; a view lights its section and its sub-tab', () => {
  const d = build(); const nav = initNav(d.nav, d.sub, d.doc);
  assert.equal(typeof nav.setActive, 'function');
  nav.setActive('waste');
  assert.deepEqual(onSections(d), ['usage']);
  assert.deepEqual(onViews(d), ['waste']);
  assert.equal(d.sub.hidden, false);
  assert.deepEqual(d.groups.filter((g) => !g.hidden).map((g) => g.attrs['data-section']), ['usage']);
});

test('AC18 single-view sections hide the strip', () => {
  const d = build(); const nav = initNav(d.nav, d.sub, d.doc);
  for (const v of ['live', 'brain']) { nav.setActive(v); assert.equal(d.sub.hidden, true, v); assert.deepEqual(onSections(d), [v]); }
});

test('AC18 a section link remembers the last view opened in it', () => {
  const d = build(); const nav = initNav(d.nav, d.sub, d.doc);
  nav.setActive('trends');
  nav.setActive('live');
  assert.equal(d.sectionLinks.find((a) => a.attrs['data-section'] === 'history').attrs.href, '#trends');
});

test('AC18 initNav is idempotent and tolerates a missing strip', () => {
  const d = build();
  const a = initNav(d.nav, d.sub, d.doc);
  assert.equal(initNav(d.nav, d.sub, d.doc), a);
  const e = build();
  assert.doesNotThrow(() => initNav(e.nav, null, e.doc).setActive('tools'));
  assert.deepEqual(onSections(e), ['health']);
});

// ---- static markup ---------------------------------------------------------------------------------------
const html = readFileSync(join(WEB, 'index.html'), 'utf8');
const tagsOf = (name) => html.match(new RegExp(`<${name}\\b[^>]*>`, 'gi')) ?? [];

test('AC18 index.html: section links and a sub-tab for every view', () => {
  assert.match(html, /<nav\b[^>]*\bid="tabs"/);
  assert.match(html, /<nav\b[^>]*\bid="subtabs"/);
  for (const x of SECTIONS) assert.ok(tagsOf('a').some((t) => t.includes(`data-section="${x.id}"`)), `section link ${x.id}`);
  for (const x of SECTIONS.filter((y) => y.views.length > 1)) {
    for (const v of x.views) {
      const a = tagsOf('a').find((t) => t.includes(`data-view="${v}"`));
      assert.ok(a, `<a data-view="${v}">`);
      assert.match(a, new RegExp(`href="#${v}"`), `href for ${v}`);
    }
  }
  assert.doesNotMatch(html, /tab-group|role="menu"/, 'the old Insights menu is gone');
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
const navRules = rules.filter((r) => /#tabs|\.tabs|\.subtabs/.test(r.sel));

test('AC19 CSS: top bar is nowrap flex with min-width:0', () => {
  const bar = rules.filter((r) => /#tabs|\.tabs|header|\.topbar|\.top\b/.test(r.sel));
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

test('AC18 CSS: nothing in the nav is pill-shaped', () => {
  assert.ok(navRules.length > 0, 'there are rules for the section bar and strip');
  for (const r of navRules) {
    for (const m of r.body.matchAll(/border-radius:\s*([^;]+)/g)) {
      for (const v of m[1].match(/[\d.]+(px|%|em|rem)?/g) ?? []) {
        const n = parseFloat(v);
        if (v.endsWith('%')) assert.ok(n < 50, `${r.sel}: ${m[0]}`);
        else assert.ok(n <= 6, `${r.sel}: ${m[0]}`);
      }
    }
  }
});

test('retired hashes #stats and #records resolve to Trends and Activity', () => {
  assert.equal(parseHash('#stats').view, 'trends');
  assert.equal(parseHash('#records').view, 'heatmap');
  assert.deepEqual(SECTIONS.find((s) => s.id === 'history').views, ['today', 'trends', 'heatmap']);
});
