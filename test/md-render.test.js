// Markdown parser/renderer: structure, inert HTML, link and image policy, no HTML-injection APIs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, render } from '../web/lib/md.js';

const WEB = join(import.meta.dirname, '..', 'web');

// Minimal fake DOM. Any HTML-injection API throws so the tests catch it.
function makeDoc() {
  const bad = (n) => () => { throw new Error('forbidden DOM API: ' + n); };
  class Txt { constructor(t) { this.nodeType = 3; this.data = String(t); this.parentNode = null; } get textContent() { return this.data; } set textContent(v) { this.data = String(v); } }
  class Parent {
    constructor() { this.childNodes = []; this.parentNode = null; }
    _adopt(c) {
      if (typeof c === 'string' || typeof c === 'number') c = new Txt(c);
      if (c.nodeType === 11) { const k = [...c.childNodes]; c.childNodes = []; k.forEach((x) => this._adopt(x)); return; }
      if (c.parentNode) c.parentNode.childNodes = c.parentNode.childNodes.filter((x) => x !== c);
      c.parentNode = this; this.childNodes.push(c);
    }
    append(...c) { c.forEach((x) => x != null && this._adopt(x)); }
    appendChild(c) { this._adopt(c); return c; }
    prepend(...c) { const old = this.childNodes; this.childNodes = []; this.append(...c); old.forEach((x) => { x.parentNode = null; this._adopt(x); }); }
    insertBefore(c, ref) { this._adopt(c); const i = this.childNodes.indexOf(ref); if (i >= 0) { this.childNodes.pop(); this.childNodes.splice(i, 0, c); } return c; }
    removeChild(c) { this.childNodes = this.childNodes.filter((x) => x !== c); c.parentNode = null; return c; }
    replaceChildren(...c) { this.childNodes.forEach((x) => { x.parentNode = null; }); this.childNodes = []; this.append(...c); }
    get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
    get firstChild() { return this.childNodes[0] ?? null; }
    get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
    get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
    set textContent(v) { this.replaceChildren(); if (v !== '' && v != null) this._adopt(String(v)); }
    querySelectorAll(sel) { const parts = sel.trim().split(/\s+/); const out = []; const walk = (n, depth) => { for (const c of n.childNodes) { if (c.nodeType !== 1) continue; if (matches(c, parts[parts.length - 1]) && (parts.length === 1 || ancestorsMatch(c, parts.slice(0, -1)))) out.push(c); walk(c); } }; walk(this); return out; }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  }
  const ancestorsMatch = (el, parts) => { let p = el.parentNode; let i = parts.length - 1; while (p && i >= 0) { if (p.nodeType === 1 && matches(p, parts[i])) i--; p = p.parentNode; } return i < 0; };
  const matches = (el, s) => {
    const re = /([#.][\w-]+|\[[^\]]+\]|^[\w-]+)/g; let m;
    while ((m = re.exec(s))) {
      const t = m[1];
      if (t[0] === '#') { if (el.id !== t.slice(1)) return false; }
      else if (t[0] === '.') { if (!el.classList.contains(t.slice(1))) return false; }
      else if (t[0] === '[') { const [k, v] = t.slice(1, -1).split('='); const a = el.getAttribute(k); if (a == null) return false; if (v != null && a !== v.replace(/["']/g, '')) return false; }
      else if (t.toLowerCase() !== el.localName) return false;
    }
    return true;
  };
  class El extends Parent {
    constructor(tag) {
      super(); this.nodeType = 1; this.localName = String(tag).toLowerCase(); this.tagName = this.localName.toUpperCase();
      this.attrs = {}; this.style = {}; this.dataset = {}; this.listeners = {}; this.hidden = false; this.className = ''; this.id = ''; this.value = '';
      const self = this;
      this.classList = {
        contains: (c) => self.className.split(/\s+/).includes(c),
        add: (...c) => { const s = new Set(self.className.split(/\s+/).filter(Boolean)); c.forEach((x) => s.add(x)); self.className = [...s].join(' '); },
        remove: (...c) => { self.className = self.className.split(/\s+/).filter((x) => x && !c.includes(x)).join(' '); },
        toggle: (c, f) => { const has = self.classList.contains(c); const want = f ?? !has; self.classList[want ? 'add' : 'remove'](c); return want; },
      };
      if (this.localName === 'canvas') {
        this.width = 400; this.height = 300; this.clientWidth = 400; this.clientHeight = 300;
        this.getContext = () => doc.__ctx;
      }
    }
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); if (k === 'class') this.className = String(v); }
    getAttribute(k) { if (k === 'id') return this.id || (this.attrs.id ?? null); if (k === 'class') return this.className || null; return k in this.attrs ? this.attrs[k] : (this[k] != null && typeof this[k] === 'string' ? this[k] : null); }
    hasAttribute(k) { return this.getAttribute(k) != null; }
    removeAttribute(k) { delete this.attrs[k]; }
    addEventListener(t, f) { (this.listeners[t] ||= []).push(f); }
    removeEventListener(t, f) { this.listeners[t] = (this.listeners[t] || []).filter((x) => x !== f); }
    dispatch(t, ev = {}) { const e = { type: t, target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...ev }; for (const f of [...(this.listeners[t] || [])]) f(e); let p = this.parentNode; while (p && p.nodeType === 1 && ev.bubbles !== false) { for (const f of [...(p.listeners[t] || [])]) f({ ...e, currentTarget: p }); p = p.parentNode; } }
    remove() { this.parentNode?.removeChild(this); }
    closest(s) { let n = this; while (n && n.nodeType === 1) { if (matches(n, s)) return n; n = n.parentNode; } return null; }
    contains(o) { for (let n = o; n; n = n.parentNode) if (n === this) return true; return false; }
    focus() {} blur() {} scrollIntoView() {} setPointerCapture() {} releasePointerCapture() {}
    getBoundingClientRect() { return { left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300, x: 0, y: 0 }; }
    set innerHTML(v) { bad('innerHTML')(); } get innerHTML() { return ''; }
    set outerHTML(v) { bad('outerHTML')(); } get outerHTML() { return ''; }
    insertAdjacentHTML() { bad('insertAdjacentHTML')(); }
  }
  class Frag extends Parent { constructor() { super(); this.nodeType = 11; } }
  const store = {};
  const ctx = new Proxy(store, {
    get: (t, k) => (k in t ? t[k] : k === 'measureText' ? () => ({ width: 10 }) : k === 'createLinearGradient' || k === 'createRadialGradient' ? () => ({ addColorStop() {} }) : () => undefined),
    set: (t, k, v) => { t[k] = v; ctx.__log.push([k, v]); return true; },
  });
  ctx.__log = [];
  const doc = {
    __ctx: ctx, nodeType: 9,
    createElement: (t) => new El(t), createElementNS: (_, t) => new El(t),
    createTextNode: (t) => new Txt(t), createDocumentFragment: () => new Frag(),
    write: bad('document.write'), writeln: bad('document.write'),
    getElementById: () => null, addEventListener() {}, removeEventListener() {},
  };
  return doc;
}
const walkEls = (n, out = []) => { for (const c of n.childNodes || []) { if (c.nodeType === 1) { out.push(c); walkEls(c, out); } } return out; };
const byTag = (n, t) => walkEls(n).filter((e) => e.localName === t);
const attr = (e, k) => e.getAttribute(k);
const flush = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

const opts = {
  linkFor: (t) => '#brain/' + encodeURIComponent(t),
  imageSrc: (rel) => '/api/vault/file?path=' + encodeURIComponent(rel),
};
const R = (md, o = opts) => { const doc = makeDoc(); const f = render(parse(md), doc, o); return { doc, f, els: walkEls(f), text: f.textContent }; };
const anchors = (r) => r.els.filter((e) => e.localName === 'a');

test('parse is pure: no document needed, never throws on odd input', () => {
  const saved = globalThis.document;
  delete globalThis.document;
  try {
    for (const s of ['', '\n\n', '#', '```', '| a |', '[[', '![', '- [ ]', '> ', '\u0000\u0001', 'x'.repeat(100000), '[[a]] ```\n[[b]]']) {
      assert.doesNotThrow(() => parse(s), JSON.stringify(s.slice(0, 20)));
    }
    assert.ok(parse('# hi') && typeof parse('# hi') === 'object');
  } finally { if (saved) globalThis.document = saved; }
});

test('AC9 headings, paragraphs, emphasis, inline code, blockquote', () => {
  const r = R('# One\n\n## Two\n\n### Three\n\nsome *em* and **strong** and `code <b>` here\n\n> quoted words\n');
  assert.deepEqual(['h1', 'h2', 'h3'].map((t) => byTag(r.f, t).length), [1, 1, 1]);
  assert.equal(byTag(r.f, 'h1')[0].textContent, 'One');
  assert.ok(byTag(r.f, 'em').length + byTag(r.f, 'i').length >= 1);
  assert.ok(byTag(r.f, 'strong').length + byTag(r.f, 'b').length >= 1);
  const code = byTag(r.f, 'code').find((c) => c.textContent === 'code <b>');
  assert.ok(code, 'inline code keeps its text verbatim');
  assert.equal(byTag(r.f, 'b').length, 0, 'markup inside code stays text');
  assert.equal(byTag(r.f, 'blockquote').length, 1);
  assert.match(byTag(r.f, 'blockquote')[0].textContent, /quoted words/);
});

test('AC9 lists, ordered lists and task lists', () => {
  const r = R('- apple\n- pear\n\n1. first\n2. second\n\n- [ ] todo item\n- [x] done item\n');
  assert.ok(byTag(r.f, 'ul').length >= 1);
  assert.equal(byTag(r.f, 'ol').length, 1);
  assert.ok(byTag(r.f, 'li').length >= 6);
  for (const w of ['apple', 'pear', 'first', 'second', 'todo item', 'done item']) assert.ok(r.text.includes(w), w);
  const boxes = byTag(r.f, 'input').filter((i) => attr(i, 'type') === 'checkbox');
  if (boxes.length) assert.equal(boxes.length, 2);
});

test('AC9 fenced code keeps content verbatim and unparsed', () => {
  const r = R('before\n\n```js\nconst a = "<script>x</script>";\n**not bold** [[nolink]]\n```\n\nafter');
  const pre = byTag(r.f, 'pre');
  assert.equal(pre.length, 1);
  assert.match(pre[0].textContent, /const a = "<script>x<\/script>";/);
  assert.match(pre[0].textContent, /\*\*not bold\*\* \[\[nolink\]\]/);
  assert.equal(byTag(pre[0], 'strong').length, 0);
  assert.equal(anchors(r).length, 0);
  assert.equal(byTag(r.f, 'script').length, 0);
});

test('AC9 tables render plain cells', () => {
  const r = R('| name | n |\n|------|---|\n| a <b>x</b> | 1 |\n| b | 2 |\n');
  assert.equal(byTag(r.f, 'table').length, 1);
  assert.equal(byTag(r.f, 'th').length, 2);
  assert.ok(byTag(r.f, 'td').length >= 4);
  assert.equal(byTag(r.f, 'b').length, 0);
  assert.match(r.text, /a <b>x<\/b>/);
});

test('AC9 raw HTML and script payloads are inert text', () => {
  const r = R('<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n<div onclick="x()">hi</div>\n\ntext <b>bold</b> end');
  for (const t of ['script', 'img', 'div', 'b', 'iframe', 'style']) assert.equal(byTag(r.f, t).length, 0, t);
  assert.match(r.text, /<script>/);
  assert.match(r.text, /alert\(1\)/);
  assert.match(r.text, /<img src=x onerror=alert\(1\)>/);
  for (const e of r.els) {
    assert.equal(Object.keys(e.attrs).filter((k) => /^on/i.test(k) || k === 'style').length, 0, e.localName);
  }
});

test('AC9 http(s) and mailto links open safely', () => {
  const r = R('[site](https://example.com/a?b=1) [plain](http://example.org) [mail](mailto:me@example.com)');
  const a = anchors(r);
  assert.equal(a.length, 3);
  assert.deepEqual(a.map((x) => attr(x, 'href')), ['https://example.com/a?b=1', 'http://example.org', 'mailto:me@example.com']);
  for (const x of a) {
    assert.equal(attr(x, 'target'), '_blank');
    assert.match(attr(x, 'rel') || '', /noopener/);
  }
  assert.equal(a[0].textContent, 'site');
});

test('AC9 javascript: and data: links (any case) become inert text', () => {
  const r = R('[a](javascript:alert(1)) [b](JaVaScRiPt:alert(2)) [c](data:text/html;base64,AAAA) [d](vbscript:x) [e](file:///etc/passwd)');
  assert.equal(anchors(r).length, 0);
  for (const w of ['a', 'b', 'c', 'd', 'e']) assert.ok(r.text.includes(w));
  assert.equal(r.els.filter((e) => /^(javascript|data|vbscript|file):/i.test(attr(e, 'href') || attr(e, 'src') || '')).length, 0);
});

test('AC9 wikilinks and relative .md links become #brain hashes', () => {
  const r = R('See [[notes/Plan]] and [[folder/Other#Part|the alias]] and [rel](sub/page.md).');
  const a = anchors(r);
  assert.equal(a.length, 3);
  for (const x of a) {
    assert.match(attr(x, 'href'), /^#brain\//);
    assert.notEqual(attr(x, 'target'), '_blank');
  }
  assert.equal(attr(a[0], 'href'), '#brain/' + encodeURIComponent('notes/Plan'));
  assert.equal(a[1].textContent, 'the alias');
  assert.equal(a[2].textContent, 'rel');
});

test('AC9 linkFor receives non-ASCII targets and a null answer leaves plain text', () => {
  const seen = [];
  const r = R('[[Çalışma/not]] [[🔥/x]] [[Ghost]]', { ...opts, linkFor: (t) => { seen.push(t); return t === 'Ghost' ? null : '#brain/' + encodeURIComponent(t); } });
  assert.ok(seen.includes('Çalışma/not') && seen.includes('🔥/x') && seen.includes('Ghost'));
  const a = anchors(r);
  assert.equal(a.length, 2);
  assert.equal(attr(a[0], 'href'), '#brain/' + encodeURIComponent('Çalışma/not'));
  assert.equal(attr(a[1], 'href'), '#brain/' + encodeURIComponent('🔥/x'));
  assert.match(r.text, /Ghost/);
});

test('AC9 images load only from the vault file endpoint', () => {
  const r = R('![logo](assets/pic one.png)\n\n![ext](https://evil.example/t.png)\n\n![js](javascript:alert(1))\n\n![d](data:image/png;base64,AAAA)\n\n![[embedded.png]]');
  const imgs = byTag(r.f, 'img');
  assert.ok(imgs.length >= 1);
  for (const i of imgs) {
    assert.match(attr(i, 'src'), /^\/api\/vault\/file\?path=/);
    assert.equal(Object.keys(i.attrs).filter((k) => /^on/i.test(k)).length, 0);
  }
  assert.ok(imgs.some((i) => attr(i, 'src') === '/api/vault/file?path=' + encodeURIComponent('assets/pic one.png')));
  assert.equal(attr(imgs.find((i) => /pic/.test(attr(i, 'src'))), 'alt'), 'logo');
  assert.ok(!r.els.some((e) => /evil\.example/.test(attr(e, 'src') || '') && e.localName === 'img'));
});

test('AC9 render uses only text-safe DOM calls: forbidden APIs would throw', () => {
  // The fake DOM throws on innerHTML/outerHTML/insertAdjacentHTML/document.write.
  assert.doesNotThrow(() => R('# t\n\n`c`\n\n```\nx\n```\n\n- [ ] a\n\n| a |\n|---|\n| b |\n\n[l](https://e.com) ![i](a.png) [[w]]'));
});

test('AC9/AC10 static scan: no HTML-injection APIs in md.js, graph.js, brain.js', () => {
  const bad = /\b(innerHTML|outerHTML|insertAdjacentHTML)\b|document\s*\.\s*write\b/;
  for (const f of ['lib/md.js', 'lib/graph.js', 'views/brain.js']) {
    const src = readFileSync(join(WEB, f), 'utf8');
    assert.doesNotMatch(src, bad, f);
  }
});
