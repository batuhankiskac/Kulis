// views/brain.js - read-only notes browser: folder tree, rendered note, link graph.
// Invariants: every child is built with createElement/textContent (note text is never HTML); all data
// comes from the local /api/vault endpoints; nothing is cached outside this page; no writes anywhere.
// Side effects: fetches through the injected fetchJson; navigation goes through the injected navigate().
import { parse, render } from '../lib/md.js';
import { createGraph } from '../lib/graph.js';

const PAGE = 200;
const enc = encodeURIComponent;
const nfc = (s) => String(s ?? '').normalize('NFC').toLowerCase();
const REASONS = {
  none: 'No vault is configured.',
  bad_json: 'The vault.json file could not be parsed.',
  not_absolute: 'The configured path is not an absolute path.',
  not_found: 'The configured folder does not exist.',
  not_dir: 'The configured path is not a folder.',
  too_large: 'The vault.json file is too large.',
};

export function createBrainView(root, { fetchJson, navigate = () => {} } = {}) {
  const doc = root.ownerDocument ?? document;
  const el = (tag, cls, text) => {
    const e = doc.createElement(tag);
    if (cls) e.setAttribute('class', cls);
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  };

  let status = null, index = null, seenRev = -1, token = 0, current = null, visible = false;
  let graph = null, loading = null, localOn = false, filter = '', filterTimer = null;
  let aliasTo = new Map(), titles = new Map(), byPath = new Map(), byBase = new Map(), imgByBase = new Map(), imgPaths = new Set();
  const open = new Set(['']);
  const shown = new Map(); // folder path -> how many entries are rendered

  const wrap = el('div', 'brain');
  const side = el('aside', 'brain-side');
  const mainEl = el('div', 'brain-note');
  const gpane = el('div', 'brain-graph');
  const meta = el('div', 'brain-meta sub');
  const notice = el('div', 'brain-notice');
  notice.hidden = true;
  const filterIn = el('input', 'brain-filter');
  filterIn.setAttribute('type', 'search');
  filterIn.setAttribute('placeholder', 'Filter notes');
  filterIn.setAttribute('aria-label', 'Filter notes');
  const treeEl = el('div', 'brain-tree');
  treeEl.setAttribute('role', 'tree');
  side.append(filterIn, meta, notice, treeEl);
  const canvas = el('canvas', 'brain-canvas');
  const gbar = el('div', 'brain-gbar');
  const localBtn = el('button', 'brain-btn', 'Local graph');
  localBtn.setAttribute('type', 'button');
  localBtn.setAttribute('aria-pressed', 'false');
  const fitBtn = el('button', 'brain-btn', 'Fit');
  fitBtn.setAttribute('type', 'button');
  gbar.append(localBtn, fitBtn);
  gpane.append(gbar, canvas);
  const empty = el('div', 'brain-empty');
  empty.hidden = true;
  wrap.append(side, mainEl, gpane);
  root.append(wrap, empty);

  // ---- catalog (resolves [[names]] against the index; the server only ever sees vault-relative paths)
  function buildCatalog() {
    aliasTo = new Map(); titles = new Map(); byPath = new Map(); byBase = new Map(); imgByBase = new Map(); imgPaths = new Set();
    for (const nd of index?.nodes ?? []) {
      titles.set(nd.id, nd.t || nd.id);
      const key = nfc(nd.id).replace(/\.(md|markdown)$/, '');
      byPath.set(key, nd.id);
      byPath.set(nfc(nd.id), nd.id);
      const b = key.split('/').pop();
      const arr = byBase.get(b) ?? []; arr.push(nd.id); byBase.set(b, arr);
      for (const al of nd.a ?? []) { const k = nfc(al).trim(); const cur = aliasTo.get(k); if (k && (!cur || nd.id.length < cur.length || (nd.id.length === cur.length && nd.id < cur))) aliasTo.set(k, nd.id); }
    }
    for (const arr of byBase.values()) arr.sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
    const walk = (t) => {
      for (const im of t.images ?? []) { imgPaths.add(nfc(im)); const b = nfc(im).split('/').pop(); if (!imgByBase.has(b)) imgByBase.set(b, im); }
      for (const d of t.dirs ?? []) walk(d);
    };
    if (index?.tree) walk(index.tree);
  }
  function resolveNote(target) {
    const t = nfc(String(target).split('#')[0].trim());
    if (!t) return null;
    const key = t.replace(/\.(md|markdown)$/, '');
    if (byPath.has(key)) return byPath.get(key);
    const b = byBase.get(key.split('/').pop());
    if (b?.length) {
      if (!key.includes('/')) return b[0];
      const tail = '/' + key;
      const hit = b.find((c) => ('/' + nfc(c).replace(/\.(md|markdown)$/, '')).endsWith(tail));
      if (hit) return hit;
    }
    return aliasTo.get(t) ?? null;
  }
  const hashFor = (rel) => '#brain/' + enc(rel);
  const linkFor = (target) => { const r = resolveNote(target); return r ? hashFor(r) : null; };
  const imageSrc = (target) => {
    const t = nfc(target);
    let rel = null;
    if (imgPaths.has(t)) { rel = t; for (const im of imgByBase.values()) if (nfc(im) === t) { rel = im; break; } }
    else rel = imgByBase.get(t.split('/').pop()) ?? null;
    return rel ? '/api/vault/file?path=' + enc(rel) : null;
  };

  // ---- tree
  const goto = (rel) => navigate(hashFor(rel));
  function link(rel, label, cls) {
    const a = el('a', cls, label);
    a.setAttribute('href', hashFor(rel));
    a.addEventListener('click', (e) => { e.preventDefault?.(); goto(rel); });
    return a;
  }
  function noteRow(rel) {
    const a = link(rel, titles.get(rel) ?? rel.split('/').pop(), 'brain-item' + (rel === current ? ' on' : ''));
    a.setAttribute('role', 'treeitem');
    a.setAttribute('title', rel);
    return a;
  }
  const countNotes = (t) => (t.notes?.length ?? 0) + (t.dirs ?? []).reduce((s, d) => s + countNotes(d), 0);
  function sortedNotes(t) {
    return [...(t.notes ?? [])].sort((a, b) => (titles.get(a) ?? a).localeCompare(titles.get(b) ?? b));
  }
  function folderNode(t) {
    const box = el('div', 'brain-folder');
    const isOpen = open.has(t.path);
    const head = el('button', 'brain-fhead' + (isOpen ? ' open' : ''));
    head.setAttribute('type', 'button');
    head.setAttribute('role', 'treeitem');
    head.setAttribute('aria-expanded', String(isOpen));
    head.append(el('span', 'caret', isOpen ? '▾' : '▸'), el('span', 'fname', t.name), el('span', 'fcount sub', String(countNotes(t))));
    head.addEventListener('click', () => { if (open.has(t.path)) open.delete(t.path); else open.add(t.path); renderTree(); });
    box.append(head);
    if (isOpen) box.append(folderBody(t));
    return box;
  }
  function folderBody(t) {
    const body = el('div', 'brain-fbody');
    body.setAttribute('role', 'group');
    const entries = [...(t.dirs ?? []).slice().sort((a, b) => a.name.localeCompare(b.name)).map((d) => ({ d })), ...sortedNotes(t).map((n) => ({ n }))];
    const limit = shown.get(t.path) ?? PAGE;
    for (const en of entries.slice(0, limit)) body.append(en.d ? folderNode(en.d) : noteRow(en.n));
    if (entries.length > limit) {
      const more = el('button', 'brain-more', `Show ${Math.min(PAGE, entries.length - limit)} more of ${entries.length - limit}`);
      more.setAttribute('type', 'button');
      more.addEventListener('click', () => { shown.set(t.path, limit + PAGE); renderTree(); });
      body.append(more);
    }
    return body;
  }
  function renderTree() {
    treeEl.replaceChildren();
    if (!index?.tree) return;
    const q = nfc(filter).trim();
    if (q) {
      const hits = (index.nodes ?? []).filter((nd) => nfc(nd.t).includes(q) || nfc(nd.id).includes(q));
      const limit = shown.get('?filter') ?? PAGE;
      treeEl.append(el('div', 'sub brain-count', `${hits.length} match${hits.length === 1 ? '' : 'es'}`));
      for (const nd of hits.slice(0, limit)) treeEl.append(noteRow(nd.id));
      if (hits.length > limit) {
        const more = el('button', 'brain-more', `Show ${Math.min(PAGE, hits.length - limit)} more`);
        more.setAttribute('type', 'button');
        more.addEventListener('click', () => { shown.set('?filter', limit + PAGE); renderTree(); });
        treeEl.append(more);
      }
      return;
    }
    treeEl.append(folderBody(index.tree));
  }
  function openAncestors(rel) {
    const parts = rel.split('/'); parts.pop();
    let p = '';
    for (const seg of parts) { p = p ? `${p}/${seg}` : seg; open.add(p); }
  }

  // ---- note pane
  function noteMessage(text) {
    mainEl.replaceChildren(el('div', 'brain-placeholder sub', text));
  }
  async function showNote(rel) {
    const my = ++token;
    current = rel;
    openAncestors(rel);
    renderTree();
    graph?.setHighlight(rel);
    if (localOn) graph?.local(rel);
    let note;
    try { note = await fetchJson('/api/vault/note?path=' + enc(rel)); } catch { note = null; }
    if (my !== token) return;
    if (!note || typeof note.body !== 'string') { noteMessage('This note is not available.'); return; }
    const head = el('header', 'brain-nhead');
    head.append(el('h2', '', note.title || rel.split('/').pop()), el('div', 'sub mono', note.path ?? rel));
    const fm = note.frontmatter && typeof note.frontmatter === 'object' ? Object.entries(note.frontmatter) : [];
    if (fm.length) {
      const dl = el('div', 'brain-fm');
      for (const [k, v] of fm.slice(0, 12)) { const r = el('span', 'brain-fmrow'); r.append(el('b', '', k), el('span', '', ' ' + (Array.isArray(v) ? v.join(', ') : String(v)))); dl.append(r); }
      head.append(dl);
    }
    const bodyEl = el('article', 'brain-md');
    bodyEl.append(render(parse(note.body), doc, { linkFor, imageSrc, base: rel }));
    bodyEl.addEventListener('click', (e) => {
      let t = e.target;
      while (t && t !== bodyEl && !(t.tagName === 'A' || t.nodeName === 'A')) t = t.parentNode;
      const href = t && t !== bodyEl ? t.getAttribute?.('href') : null;
      if (href && href.startsWith('#brain/')) { e.preventDefault?.(); navigate(href); }
    });
    mainEl.replaceChildren(head, bodyEl);
    const back = Array.isArray(note.backlinks) ? note.backlinks : [];
    const bl = el('section', 'brain-back');
    bl.append(el('h3', '', `Backlinks (${back.length})`));
    if (!back.length) bl.append(el('div', 'sub', 'No other note links here.'));
    for (const b of back.slice(0, 100)) bl.append(link(b, titles.get(b) ?? b, 'brain-item'));
    mainEl.append(bl);
    if (mainEl.scrollTop) mainEl.scrollTop = 0;
  }

  // ---- loading
  function showEmpty(reason) {
    wrap.hidden = true; empty.hidden = false;
    empty.replaceChildren();
    const box = el('div', 'brain-emptybox');
    box.append(el('h2', '', 'Connect a notes folder'));
    if (reason && REASONS[reason] && reason !== 'none') box.append(el('p', 'brain-warn', REASONS[reason]));
    box.append(el('p', '', 'Brain shows a Markdown notes folder read-only: a folder tree, rendered notes and a link graph. The dashboard cannot change the folder; point it at one when you start Kulis:'));
    const p1 = el('pre'); p1.append(el('code', '', 'kulis --vault ~/Notes'));
    box.append(p1);
    box.append(el('p', '', 'Or keep it in the config file ~/.config/kulis/vault.json:'));
    const p2 = el('pre'); p2.append(el('code', '', '{\n  "path": "~/Notes",\n  "hidePrivate": false\n}'));
    box.append(p2);
    box.append(el('p', 'sub', 'Set hidePrivate to true to hide notes marked private while you share your screen. Restart Kulis after changing the file.'));
    empty.append(box);
  }
  function showMeta() {
    const c = status?.counts ?? {};
    const bits = [];
    if (status?.rootName) bits.push(String(status.rootName));
    if (Number.isFinite(c.notes)) bits.push(`${c.notes} notes`);
    if (Number.isFinite(c.edges)) bits.push(`${c.edges} links`);
    if (status?.hidden > 0) bits.push(`${status.hidden} hidden`);
    meta.textContent = bits.join(' · ');
    const trunc = !!(status?.truncated || index?.truncated);
    notice.hidden = !trunc;
    notice.textContent = trunc ? 'This vault is larger than the index limits, so some notes are not shown.' : '';
  }
  async function load() {
    const my = ++token;
    let st;
    try { st = await fetchJson('/api/vault'); } catch { st = null; }
    if (my !== token) return;
    status = st;
    if (!st || !st.connected) { index = null; showEmpty(st?.reason); return; }
    let ix;
    try { ix = await fetchJson('/api/vault/index'); } catch { ix = null; }
    if (my !== token) return;
    if (!ix) { wrap.hidden = false; empty.hidden = true; noteMessage('The notes index could not be loaded.'); return; }
    index = ix;
    if (Number.isFinite(ix.rev)) seenRev = Math.max(seenRev, ix.rev);
    if (Number.isFinite(st.rev)) seenRev = Math.max(seenRev, st.rev);
    wrap.hidden = false; empty.hidden = true;
    buildCatalog(); showMeta(); renderTree();
    if (!graph) {
      graph = createGraph(canvas, { nodes: ix.nodes, edges: ix.edges, groups: ix.groups, ambient: true, onOpen: (id) => goto(id) });
    } else graph.setData(ix);
    if (filter) graph.setFilter(filter);
    if (current) { graph.setHighlight(current); if (localOn) graph.local(current); }
  }
  let reloadPending = false;
  // A vault event during an in-flight load is coalesced into one more load after it finishes (never parallel loads).
  async function ensure() {
    if (!loading) {
      loading = (async () => {
        try {
          await load();
          while (reloadPending) { reloadPending = false; await load(); }
        } finally { loading = null; reloadPending = false; }
      })();
    }
    return loading;
  }
  function refresh() { if (loading) reloadPending = true; return ensure(); }

  filterIn.addEventListener('input', () => {
    clearTimeout(filterTimer);
    filterTimer = setTimeout(() => { filter = filterIn.value; shown.delete('?filter'); renderTree(); graph?.setFilter(filter); }, 120);
  });
  localBtn.addEventListener('click', () => {
    localOn = !localOn;
    localBtn.setAttribute('aria-pressed', String(localOn));
    localBtn.setAttribute('class', 'brain-btn' + (localOn ? ' on' : ''));
    graph?.local(localOn ? current : null);
    if (localOn && graph?.fit) graph.fit();
  });
  fitBtn.addEventListener('click', () => graph?.fit?.());

  return {
    async show(arg) {
      visible = true;
      root.hidden = false;
      if (!index && !status) await ensure();
      else if (!status?.connected && !index) await ensure();
      if (!visible || !index) return;
      graph?.resize?.();
      if (arg) await showNote(arg);
      else if (!current) noteMessage('Pick a note from the tree or click a node in the graph.');
    },
    hide() { visible = false; root.hidden = true; },
    onVaultEvent(ev) {
      const rev = ev?.rev;
      if (!Number.isFinite(rev) || rev <= seenRev) return;
      seenRev = rev;
      if (!status?.connected) { if (visible) refresh(); return; }
      refresh().then(() => { if (current && index) return showNote(current); return null; });
    },
  };
}
