// The page as the browser has it after boot: web/index.html with the sections and sub-tabs that the view registry adds.
import { readFileSync } from 'node:fs';
import { mountViews } from '../../web/views/nav.js';
import { createLiveView } from '../../web/views/live.js';

/** A write-only element that can print itself as HTML. */
class Out {
  constructor(tag) { this.tag = tag; this.attrs = {}; this.kids = []; this.hidden = false; this.classList = { toggle() {}, add() {}, remove() {} }; this.style = {}; }
  set className(v) { this.attrs.class = v; }
  set id(v) { this.attrs.id = v; }
  set textContent(v) { this.kids = [String(v)]; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  append(...c) { this.kids.push(...c); }
  replaceChildren(...c) { this.kids = c; }
  addEventListener() {}
  get inner() { return this.kids.map((k) => (typeof k === 'string' ? k : k.html)).join(''); }
  get html() { return `<${this.tag}${Object.entries(this.attrs).map(([k, v]) => ` ${k}="${v}"`).join('')}${this.hidden ? ' hidden' : ''}>${this.inner}</${this.tag}>`; }
}

export function pageHtml() {
  const doc = { createElement: (t) => new Out(t) };
  const main = new Out('main'), strip = new Out('nav');
  mountViews(main, strip, doc);
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'document');
  globalThis.document = doc;
  try { createLiveView(main.kids.find((s) => s.attrs.id === 'view-live'), { fetchJson: null, select() {} }); }
  finally { if (saved) Object.defineProperty(globalThis, 'document', saved); else delete globalThis.document; }
  const html = readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8');
  const put = (text, mark, add) => { const i = text.indexOf(mark); if (i < 0) throw new Error(`index.html lacks ${mark}`); const at = text.indexOf('>', i) + 1; return text.slice(0, at) + add + text.slice(at); };
  return put(put(html, 'id="subtabs"', strip.inner), 'id="views"', main.inner);
}
