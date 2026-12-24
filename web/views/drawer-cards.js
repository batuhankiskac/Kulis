// views/drawer-cards.js - session drawer cards: summary ("So far" / "Summary"), subagent cost tree, vault notes edited.
// Invariants (for the AI maintainer): render only, all logic lives in lib/drawer.js (tested in Node); text reaches the
// DOM only through el()/textContent; file names are the server-shortened ones cut to their last segment; vault links are
// plain <a href="#brain/..."> anchors so the router (views/nav.js parseHash) opens the Brain view; read-only.
import { fmtUsd, fmtPct, DASH } from '../lib/format.js';
import { costText } from '../lib/session.js';
import { summaryModel, costTree, vaultLinks } from '../lib/drawer.js';
import { el } from '../lib/dom.js';

const FILES_SHOWN = 12;
const TREE_ROWS = 30;
/** Session ids whose full cost tree the user expanded (survives the drawer's re-render on every update; bounded). */
const expanded = new Set();

/** Summary card for the top of the drawer. `detail` may be null while /api/session loads (files show as pending). */
export function summaryCard(s, detail, getSession, now) {
  const m = summaryModel(s, detail, getSession, now);
  if (!m) return null;
  const card = el('div', 'card dr-summary');
  card.append(el('h3', '', m.title));
  const grid = el('div', 'dr-stats');
  for (const st of m.stats) { const d = el('div'); d.append(el('b', 'num', st.value), el('span', '', st.label)); grid.append(d); }
  card.append(grid);
  if (m.attention) card.append(el('div', 'dr-line dr-attn', m.attention));
  if (m.stuck) card.append(el('div', 'dr-line dr-stuck', m.stuck));
  if (m.files && m.files.length) {
    const ul = el('ul', 'dr-files');
    for (const f of m.files.slice(0, FILES_SHOWN)) {
      const li = el('li');
      li.append(el('span', 'dr-fname', f.name), el('span', 'dr-fcount num', `×${f.edits}`));
      if (f.sub) li.title = f.sub === f.edits ? 'Edited by subagents' : `${f.sub} of ${f.edits} edits by subagents`;
      ul.append(li);
    }
    card.append(ul);
    const rest = m.files.length - Math.min(FILES_SHOWN, m.files.length) + m.filesMore;
    if (rest > 0) card.append(el('div', 'sub', `and ${rest} more file${rest === 1 ? '' : 's'}`));
  } else if (m.files && m.filesMore > 0) card.append(el('div', 'sub', `${m.filesMore} file${m.filesMore === 1 ? '' : 's'} edited (not listed)`));
  else if (m.files) card.append(el('div', 'sub', m.live ? 'No file edits yet.' : 'No file edits recorded.'));
  return card;
}

/** Cost tree card: each node's own cost, its subtree total and its share of the whole (first TREE_ROWS rows until expanded; onChange re-renders). null without subagents. */
export function costTreeCard(s, getSession, select, onChange) {
  const t = costTree(s.id, getSession);
  if (!t) return null;
  const card = el('div', 'card dr-tree');
  card.append(el('h3', '', 'Cost by subagent'));
  const head = el('div', 'dr-trow dr-thead');
  head.append(el('span', '', 'Session'), el('span', 'num', 'own'), el('span', 'num', 'total'), el('span', 'num', 'share'));
  card.append(head);
  const all = expanded.has(s.id);
  for (const r of all ? t.rows : t.rows.slice(0, TREE_ROWS)) {
    const row = el('div', `dr-trow${r.id === s.id ? ' dr-troot' : ''}`);
    const name = el(r.id === s.id ? 'span' : 'button', 'dr-tname');
    name.style.paddingLeft = `${Math.min(r.depth, 8) * 14}px`;
    name.append(el('span', `dot s-${r.status || 'idle'}`), el('span', '', r.label));
    name.title = r.label;
    if (r.id !== s.id) { name.type = 'button'; name.addEventListener('click', () => select(r.id)); }
    const share = el('span', 'num dr-share');
    const bar = el('i'); bar.style.width = `${r.share === null ? 0 : Math.max(0, Math.min(100, r.share * 100))}%`;
    share.append(bar, el('span', '', r.share === null ? '—' : fmtPct(r.share)));
    row.append(name, el('span', 'num', fmtUsd(r.own)), el('span', 'num', costText(r.total, r.partial, DASH)), share);
    card.append(row);
  }
  const cut = all ? 0 : Math.max(0, t.rows.length - TREE_ROWS);
  if (cut > 0) {
    const more = el('button', 'link', `Show ${cut} more`); more.type = 'button';
    more.addEventListener('click', () => { if (expanded.size > 50) expanded.clear(); expanded.add(s.id); onChange?.(); });
    card.append(more);
  }
  if (t.hidden > 0) card.append(el('div', 'sub', `${t.hidden} more subagents not shown.`));
  card.append(el('div', 'note', 'API-equivalent cost at list prices, so free and flat-rate providers are comparable. "Total" adds every session below that row; the biggest branches come first.'));
  return card;
}

/** Vault notes the session (or its subagents) edited, as links into the Brain view (onOpen runs on click, e.g. closes the drawer). null when there are none. */
export function vaultCard(detail, onOpen) {
  const links = vaultLinks(detail);
  if (!links.length) return null;
  const card = el('div', 'card dr-vault');
  card.append(el('h3', '', `Notes edited (${links.length})`));
  const ul = el('ul', 'dr-files');
  for (const l of links) {
    const li = el('li');
    const a = el('a', 'dr-note', l.name); a.href = l.href; a.title = 'Open in Brain';
    if (onOpen) a.addEventListener('click', () => onOpen());
    li.append(a);
    if (l.folder) li.append(el('span', 'sub', l.folder));
    li.append(el('span', 'dr-fcount num', `×${l.edits}`));
    ul.append(li);
  }
  card.append(ul);
  return card;
}
