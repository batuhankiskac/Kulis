// views/sessions.js - sessions tree table + detail drawer.
// Invariants: keyed reconciliation (one <tr> per session id, reused across updates so scroll
// position, hover and expanded state survive SSE patches); all text via textContent; read-only.
import { el, harnessChip, costChip } from '../lib/charts.js';
import { fmtTokens, fmtDuration, fmtAgo, fmtUsd, clip, shortModel, hLabel } from '../lib/format.js';
import { attentionKind, needsUser, attentionShort, attentionFor, attentionSentence } from '../lib/attention.js';
import { timelineChart, timelineList, pendingNote, laneChart } from './timeline.js';

const ROOT_LIMIT = 150;
const totalTok = (t) => (t?.in ?? 0) + (t?.out ?? 0) + (t?.cacheRead ?? 0) + (t?.cacheWrite ?? 0);
const lastAct = (s) => (s.activity ?? []).reduce((m, a) => (!m || a.ts > m.ts ? a : m), null);
const actText = (s) => { const a = lastAct(s); return a ? `${a.type === 'tool' ? '⚙ ' : ''}${clip(a.text ?? '', 90)}` : ''; };

export function createSessionsView(root, { select, getSessions }) {
  const state = { filter: 'active', q: '', limit: ROOT_LIMIT };
  const collapsed = new Set();
  const rows = new Map();
  let lastSig = '';

  const bar = el('div', 'toolbar');
  const search = el('input'); search.type = 'search'; search.placeholder = 'Filter by project, title, model, harness...';
  search.addEventListener('input', () => { state.q = search.value.trim().toLowerCase(); render(); });
  const seg = el('div', 'seg');
  for (const [k, label] of [['active', 'Active'], ['all', 'All'], ['finished', 'Finished']]) {
    const b = el('button', k === state.filter ? 'on' : '', label); b.type = 'button';
    b.addEventListener('click', () => { state.filter = k; for (const x of seg.children) x.classList.toggle('on', x === b); render(); });
    seg.append(b);
  }
  const count = el('span', 'sub');
  bar.append(search, seg, count);
  const table = el('table', 'tbl');
  const thead = el('thead'); const hr = el('tr');
  for (const h of ['Session', 'Harness', 'Model', 'Now', 'Run time', 'Tokens', 'Cost', 'Last seen']) hr.append(el('th', '', h));
  thead.append(hr);
  const tbody = el('tbody');
  table.append(thead, tbody);
  const more = el('button', 'icon-btn more-btn', 'Show more'); more.hidden = true;
  more.addEventListener('click', () => { state.limit += ROOT_LIMIT; render(); });
  root.append(bar, table, more);

  function match(s) {
    if (!state.q) return true;
    return [s.project, s.title, s.model, s.provider, s.harness, s.id].some((v) => typeof v === 'string' && v.toLowerCase().includes(state.q));
  }
  const isActive = (s) => s.status !== 'finished';

  function flatten(sessions) {
    const byParent = new Map();
    const roots = [];
    for (const s of sessions.values()) {
      if (s.parentId && sessions.has(s.parentId)) (byParent.get(s.parentId) ?? byParent.set(s.parentId, []).get(s.parentId)).push(s);
      else roots.push(s);
    }
    // A tree is shown when ANY member matches the filter (so a finished parent with a live child stays visible).
    const subtreeOk = (s) => (state.filter === 'all' ? true : state.filter === 'active' ? isActive(s) : !isActive(s)) && match(s);
    const treeOk = (s) => subtreeOk(s) || (byParent.get(s.id) ?? []).some(treeOk);
    const rank = { running: 0, waiting: 1, idle: 2, finished: 3 };
    // Sessions that need the human float to the top of their status group.
    const sortFn = (a, b) => (needsUser(b) - needsUser(a)) || (rank[a.status] - rank[b.status]) || (b.lastActivityAt - a.lastActivityAt);
    const vis = roots.filter(treeOk).sort(sortFn);
    state.total = vis.length;
    const out = [];
    const walk = (s, depth) => {
      out.push({ s, depth, kids: (byParent.get(s.id) ?? []).length });
      if (collapsed.has(s.id)) return;
      for (const c of (byParent.get(s.id) ?? []).filter(treeOk).sort(sortFn)) walk(c, depth + 1);
    };
    for (const r of vis.slice(0, state.limit)) walk(r, 0);
    return out;
  }

  function cells(tr) {
    for (let i = 0; i < 8; i++) tr.append(el('td'));
    return [...tr.children];
  }

  function paint(tr, { s, depth, kids }, now) {
    const ak = attentionKind(s);
    const sig = [s.status, ak, s.attention?.since, s.attention?.tool, s.lastActivityAt, s.model, totalTok(s.tokens), s.cost?.apiEquivalentUsd, s.cost?.billedUsd, s.cost?.basis, s.title, depth, kids, collapsed.has(s.id), Math.floor(now / 1000)].join('|');
    if (tr._sig === sig) return;
    const fresh = tr._sig !== undefined && tr._lastAct !== s.lastActivityAt;
    tr._sig = sig; tr._lastAct = s.lastActivityAt;
    const td = tr._cells;
    // name cell
    const name = el('div', 'name');
    name.style.paddingLeft = depth * 22 + 'px';
    const caret = el('span', 'caret' + (kids ? ' has' : ''), kids ? (collapsed.has(s.id) ? '▸' : '▾') : '');
    if (kids) caret.addEventListener('click', (ev) => { ev.stopPropagation(); collapsed.has(s.id) ? collapsed.delete(s.id) : collapsed.add(s.id); render(); });
    const dot = el('span', `dot s-${s.status}${needsUser(s) ? ' needs' : ''}`); dot.title = needsUser(s) ? attentionShort(s) : s.status;
    const t = el('span', 't', s.title || s.project || s.id.slice(0, 8));
    name.append(caret, dot, t);
    if (kids) name.append(el('span', 'sub', `${kids} sub`));
    if (s.inferredParent) { const i = el('span', 'inferred', 'inferred'); i.title = 'Parent link was inferred from cwd and timing, not recorded by the agent.'; name.append(i); }
    td[0].replaceChildren(name);
    td[1].replaceChildren(harnessChip(s.harness));
    td[2].textContent = s.model ? shortModel(s.model) : '—'; td[2].title = [s.provider, s.model].filter(Boolean).join(' / ');
    td[3].className = 'act-cell';
    if (ak && ak !== 'tool-quiet') {
      // Why it needs you, and for how long: a lit lamp plus plain words, in place of the last activity line.
      const w = el('span', `attn attn-${ak}`); w.append(el('span', '', attentionShort(s)));
      const dur = attentionFor(s, now); if (dur) w.append(el('small', '', dur));
      td[3].replaceChildren(w); td[3].title = attentionSentence(s, now);
    } else { td[3].textContent = (ak === 'tool-quiet' ? `${attentionShort(s)} · ` : '') + (actText(s) || s.project || ''); td[3].title = ak ? attentionSentence(s, now) : ''; }
    td[4].className = 'num'; td[4].textContent = fmtDuration((s.status === 'finished' ? s.lastActivityAt : now) - s.startedAt);
    td[5].className = 'num'; td[5].textContent = fmtTokens(totalTok(s.tokens));
    td[6].replaceChildren(costChip(s.cost));
    td[7].className = 's-' + s.status; td[7].textContent = s.status === 'running' ? 'live' : fmtAgo(s.lastActivityAt, now);
    if (fresh && s.status === 'running') { tr.classList.remove('flash'); void tr.offsetWidth; tr.classList.add('flash'); }
  }

  function render() {
    const sessions = getSessions();
    const now = Date.now();
    const flat = flatten(sessions);
    const keep = new Set();
    flat.forEach((item, i) => {
      const id = item.s.id;
      keep.add(id);
      let tr = rows.get(id);
      if (!tr) {
        tr = el('tr', 's'); tr._cells = cells(tr);
        tr.addEventListener('click', () => select(id));
        rows.set(id, tr);
      }
      paint(tr, item, now);
      if (tbody.children[i] !== tr) tbody.insertBefore(tr, tbody.children[i] ?? null);
    });
    for (const [id, tr] of rows) if (!keep.has(id)) { tr.remove(); rows.delete(id); }
    count.textContent = `${state.total ?? 0} root session${state.total === 1 ? '' : 's'}`;
    more.hidden = (state.total ?? 0) <= state.limit;
    more.textContent = `Show more (${(state.total ?? 0) - state.limit} hidden)`;
    if (!flat.length) {
      if (!tbody.querySelector('.none')) { const tr = el('tr', 'none'); const td = el('td', 'empty', 'Nothing here yet.'); td.colSpan = 8; tr.append(td); tbody.append(tr); }
    } else tbody.querySelector('.none')?.remove();
  }

  return { update: render };
}

// ---- drawer -----------------------------------------------------------------------------------
export function createDrawer(root, { getSession, select }) {
  let openId = null;
  // Timeline detail from GET /api/session. null = not loaded or endpoint missing (falls back to s.activity).
  let detail = null, detailId = null, pollTimer = 0, missing = false;
  // Per-open token: every open()/close() bumps it, so a fetch still in flight from an earlier open (even of the
  // same session) ends its polling chain instead of running next to the new one.
  let gen = 0;
  const close = () => { gen++; openId = null; detail = null; detailId = null; clearTimeout(pollTimer); root.classList.remove('open'); root.setAttribute('aria-hidden', 'true'); };

  async function loadDetail(id, tok) {
    clearTimeout(pollTimer);
    if (openId !== id || tok !== gen) return;
    if (!document.hidden) {
      let d = null;
      try {
        const r = await fetch(`/api/session?id=${encodeURIComponent(id)}`, { headers: { Accept: 'application/json' } });
        if (r.ok) d = await r.json(); else missing = r.status === 404 || r.status === 501;
      } catch { /* offline or server restarting: keep what we have */ }
      if (openId !== id || tok !== gen) return; // the user moved on (or reopened) while the request was in flight
      if (d && Array.isArray(d.timeline)) { detail = d; detailId = id; missing = false; render(); }
    }
    // Keep polling while the drawer stays open; much slower when the endpoint is not there.
    pollTimer = setTimeout(() => loadDetail(id, tok), missing ? 30000 : 4000);
  }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });

  function render() {
    const s = openId ? getSession(openId) : null;
    if (!s) { if (openId) close(); return; }
    const now = Date.now();
    root.replaceChildren();
    const x = el('button', 'icon-btn x', 'Close'); x.type = 'button'; x.addEventListener('click', close);
    root.append(x, el('h2', '', s.title || s.project || s.id));
    const head = el('div', 'row'); head.append(harnessChip(s.harness), el('span', `chip-status s-${s.status}`, `● ${s.status}`), costChip(s.cost));
    root.append(head);
    const ak = attentionKind(s);
    if (ak) root.append(el('div', `attn-banner attn-${ak}`, attentionSentence(s, now)));
    const kv = el('dl', 'kv');
    const add = (k, v) => { if (v === null || v === undefined || v === '') return; kv.append(el('dt', '', k), el('dd', '', v)); };
    add('Project', s.project);
    add('Directory', s.cwd);
    add('Model', s.model);
    add('Provider', s.provider);
    add('Started', new Date(s.startedAt).toLocaleString('en-GB'));
    add('Run time', fmtDuration((s.status === 'finished' ? s.lastActivityAt : now) - s.startedAt));
    add('Last activity', fmtAgo(s.lastActivityAt, now));
    add('Session id', s.id);
    root.append(kv);
    const tg = el('div', 'tokgrid');
    for (const [k, l] of [['in', 'input'], ['out', 'output'], ['cacheRead', 'cache read'], ['cacheWrite', 'cache write']]) { const d = el('div'); d.append(el('b', '', fmtTokens(s.tokens?.[k] ?? 0)), el('span', '', l)); tg.append(d); }
    root.append(el('div', 'section-title', 'Tokens'), tg);
    const c = s.cost ?? {};
    const cost = el('div', 'card');
    cost.append(el('h3', '', 'Cost'));
    const r1 = el('div', 'row'); r1.append(el('span', 'sub', 'API-equivalent'), el('b', 'num', fmtUsd(c.apiEquivalentUsd)));
    const r2 = el('div', 'row'); r2.append(el('span', 'sub', 'Actually billed'), el('b', 'num', c.billedUsd == null ? 'unknown' : fmtUsd(c.billedUsd)));
    cost.append(r1, r2, el('div', 'note', c.basis === 'notional' ? 'Free or flat-rate provider: nothing was billed. API-equivalent is what these tokens would cost at list prices.' : c.basis === 'unpriced' ? 'This model is missing from pricing.json, so its cost is unknown (not zero).' : 'Billed costs come from paid providers only.'));
    root.append(cost);
    if (s.parentId) {
      const p = el('div', 'section-title', 'Parent'); root.append(p);
      const b = el('button', 'link', getSession(s.parentId)?.title || getSession(s.parentId)?.project || s.parentId); b.type = 'button'; b.addEventListener('click', () => select(s.parentId));
      root.append(b); if (s.inferredParent) root.append(el('div', 'note', 'This parent link is inferred (cwd + time overlap).'));
    }
    if (s.children?.length) {
      root.append(el('div', 'section-title', `Subagents (${s.children.length})`));
      const ul = el('ul', 'actlist');
      for (const cid of s.children.slice(0, 40)) { const cs = getSession(cid); const li = el('li'); const b = el('button', 'link', `${cs ? (cs.title || shortModel(cs.model)) : cid.slice(0, 8)} · ${cs?.status ?? ''}`); b.type = 'button'; b.addEventListener('click', () => select(cid)); li.append(b); ul.append(li); }
      root.append(ul);
    }
    const lanes = laneChart(s, getSession, select, now);
    if (lanes) {
      root.append(el('div', 'section-title', 'Subagent lanes'), lanes);
      if (Number(lanes.dataset.hidden) > 0) root.append(el('div', 'sub', `${lanes.dataset.hidden} more subagents not shown.`));
    }
    if (detail && detailId === s.id) {
      root.append(el('div', 'section-title', 'Timeline'));
      const pn = pendingNote(detail, now); if (pn) root.append(pn);
      root.append(timelineChart(detail, s, now));
      const key = el('div', 'tl-key');
      for (const [c, l] of [['tl-k-user', 'you'], ['tl-k-msg', 'agent message'], ['tl-k-tool', 'tool call'], ['tl-k-gap', 'quiet stretch']]) { const sp = el('span'); sp.append(el('i', c), document.createTextNode(l)); key.append(sp); }
      root.append(key, timelineList(detail, now));
    } else {
      root.append(el('div', 'section-title', 'Recent activity'));
      const ul = el('ul', 'actlist');
      const acts = [...(s.activity ?? [])].sort((a, b) => b.ts - a.ts);
      for (const a of acts) { const li = el('li'); li.append(el('b', '', a.type), document.createTextNode(`${fmtAgo(a.ts, now)}  ${a.text ?? ''}`)); ul.append(li); }
      if (!acts.length) ul.append(el('li', '', 'No activity recorded yet.'));
      root.append(ul);
    }
    root.append(el('div', 'note', `Source: ${hLabel(s.harness)}. Kulis is read-only; it cannot stop or message this session.`));
  }

  return {
    open(id) { if (id !== openId) { detail = null; detailId = null; } openId = id; const tok = ++gen; root.classList.add('open'); root.setAttribute('aria-hidden', 'false'); render(); loadDetail(id, tok); },
    close,
    update() { if (openId) render(); },
    get id() { return openId; },
  };
}
