// dom.js - small DOM helpers shared by the views. Invariant: text is only ever set through textContent.

/** Element factory for one document: el(tag, cls, text). The document is injectable for tests. */
export const elFor = (doc) => (tag, cls, text) => {
  const e = doc.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = text;
  return e;
};

/** Element factory for the page: el('div', 'cls', 'text'). */
export const el = (tag, cls, text) => elFor(document)(tag, cls, text);

/** A table from column headers (text, or [text, tooltip]) and ready-made rows. */
export function table(cls, headers, rows) {
  const t = el('table', cls);
  const hr = el('tr');
  for (const h of headers) {
    const [text, tip] = Array.isArray(h) ? h : [h];
    const th = el('th', '', text);
    if (tip) th.title = tip;
    hr.append(th);
  }
  const thead = el('thead'); thead.append(hr);
  const tbody = el('tbody'); tbody.append(...rows);
  t.append(thead, tbody);
  return t;
}

/** A row of buttons of which one is on. items: [[key, label]]; pick(key) runs on every click, also on the one that is on. */
export function segmented(items, current, pick, { cls = '', label } = {}) {
  const seg = el('div', `seg ${cls}`.trim());
  if (label) { seg.setAttribute('role', 'group'); seg.setAttribute('aria-label', label); }
  const buttons = items.map(([key, text]) => {
    const b = el('button', '', text); b.type = 'button';
    b.addEventListener('click', () => { mark(key); pick(key); });
    return b;
  });
  const mark = (on) => buttons.forEach((b, i) => { b.className = items[i][0] === on ? 'on' : ''; b.setAttribute('aria-pressed', String(items[i][0] === on)); });
  mark(current);
  seg.append(...buttons);
  return seg;
}

/** A headline figure: label, value and an optional line under it. `part` prefixes the class of label and value. */
export function statCard(cls, part, label, value, sub, subCls = 'sub') {
  const card = el('div', cls);
  card.append(el('small', `${part}-label`, label), el('b', `${part}-val mono`, value));
  if (sub) card.append(el('span', subCls, sub));
  return card;
}

/** A card holding only an empty / loading / error message. */
export function emptyCard(text, cls = 'card') {
  const card = el('div', cls);
  card.append(el('div', 'empty', text));
  return card;
}

/** The injected boolean when given (tests), else the user's reduced-motion preference. */
export const prefersReducedMotion = (override) => (typeof override === 'boolean' ? override : !!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);

/** A pointer event's position in the canvas' own coordinates. */
export function canvasPoint(canvas, e) {
  const r = canvas.getBoundingClientRect?.() ?? { left: 0, top: 0 };
  return [(e.clientX ?? 0) - r.left, (e.clientY ?? 0) - r.top];
}
