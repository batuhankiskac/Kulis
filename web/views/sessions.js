// views/sessions.js - sessions tree table + detail drawer.
// Drawer cards (summary, subagent cost tree, vault notes) are rendered by views/drawer-cards.js from lib/drawer.js models.
// Invariants: keyed reconciliation (one <tr> per session id, reused across updates so scroll
// position, hover and expanded state survive SSE patches); all text via textContent; read-only.
import { el, harnessChip, costChip, sparkline } from '../lib/charts.js';
import { fmtTokens, fmtDuration, fmtAgo, fmtUsd, clip, shortModel, hLabel, fmtTps, fmtMs, fmtPct, ctxLevelClass } from '../lib/format.js';
import { attentionKind, needsUser, attentionShort, attentionFor, attentionSentence, badgesOf } from '../lib/attention.js';
import { renderProgress } from '../lib/progress.js';
import { roundPct } from '../lib/limits.js';
import { timelineChart, timelineList, pendingNote, laneChart } from './timeline.js';
import { summaryCard, costTreeCard, vaultCard } from './drawer-cards.js';
import { filmCard } from './film.js';
import { compareModel } from '../lib/compare.js';
import { createPinStore } from '../lib/pins.js';
import { sessionCardModel, drawSessionCard, sessionMarkdown, sessionJson, downloadText } from '../lib/export.js';
import { savePng, shareName } from '../lib/share.js';

const ROOT_LIMIT = 150;
const totalTok = (t) => (t?.in ?? 0) + (t?.out ?? 0) + (t?.cacheRead ?? 0) + (t?.cacheWrite ?? 0);
const lastAct = (s) => (s.activity ?? []).reduce((m, a) => (!m || a.ts > m.ts ? a : m), null);
const actText = (s) => { const a = lastAct(s); return a ? `${a.type === 'tool' ? '⚙ ' : ''}${clip(a.text ?? '', 90)}` : ''; };

const finite = (v) => typeof v === 'number' && Number.isFinite(v);

/** Default local pin store backed by window.localStorage when available; memory-only in tests. */
function defaultPinStore() {
  let storage = null;
  try { if (typeof window !== 'undefined' && window.localStorage) storage = window.localStorage; } catch { storage = null; }
  return createPinStore(storage);
}

/**
 * Context-fill bar: square outlined meter (like .gauge). Unknown window (pct null) shows 'ctx 84k' with no bar fill:
 * the window is never guessed. Returns null when the server sent no ctx at all.
 */
export function ctxMeter(ctx) {
  if (!ctx || !finite(ctx.tokens)) return null;
  const w = el('span', `ctxm ${ctxLevelClass(ctx.level)}`);
  if (!finite(ctx.pct) || !finite(ctx.window)) {
    w.append(el('span', 'ctx-txt', `ctx ${fmtTokens(ctx.tokens)}`));
    w.title = 'Context window of this model is not in the context table, so no percentage is shown. Add it to ~/.config/kulis/context.json.';
    return w;
  }
  const track = el('span', 'ctx-track'); const fill = el('i'); fill.style.width = `${Math.max(0, Math.min(100, ctx.pct))}%`; track.append(fill);
  w.append(track, el('span', 'ctx-txt', `${roundPct(ctx.pct)}%`));
  w.title = `${fmtTokens(ctx.tokens)} of ${fmtTokens(ctx.window)} tokens in the last prompt${ctx.level === 'warn' || ctx.level === 'crit' ? ' (close to compaction)' : ''}`;
  return w;
}

/** Compact perf cell for a session row: tok/s (+est.), sparkline, cache hit %, context bar. Missing parts render nothing. */
function perfCell(s) {
  const box = el('div', 'perf');
  const sp = s.speed;
  if (sp && finite(sp.tps)) {
    const t = el('span', 'tps num', fmtTps(sp.tps, sp.basis));
    if (sp.basis === 'estimated') t.title = 'Estimated from timestamps (lower bound); this harness does not record call durations.';
    else if (finite(sp.ttftMs)) t.title = `Measured by the harness. Time to first token ${fmtMs(sp.ttftMs)}.`;
    box.append(t);
    if (Array.isArray(sp.spark) && sp.spark.length > 1) box.append(sparkline(sp.spark, { w: 54, h: 16, color: sp.basis === 'estimated' ? '#ffd166' : '#7aa2ff' }));
  }
  if (s.cache && finite(s.cache.ratio)) { const c = el('span', 'cache num', `cache ${fmtPct(s.cache.ratio)}`); c.title = 'Share of prompt tokens served from cache'; box.append(c); }
  const m = ctxMeter(s.ctx); if (m) box.append(m);
  return box;
}

/** Cache savings are always computed from list prices (notional), whatever the session's cost basis is. */
export function cacheSavedLabel(_ca) {
  return 'Saved (API-equiv.)';
}

export function createSessionsView(root, { select, getSessions, pins, isCurtainActive } = {}) {
  const state = { filter: 'active', q: '', limit: ROOT_LIMIT, compare: false, picked: [] };
  const collapsed = new Set();
  const rows = new Map();
  let lastSig = '';
  const pinStore = pins ?? defaultPinStore();
  let pinMutation = false;
  const isPinned = (id) => { try { return typeof pinStore?.isPinned === 'function' && !!pinStore.isPinned(id); } catch { return false; } };
  const callPin = (fn) => { pinMutation = true; try { return fn(); } finally { pinMutation = false; } };
  void isCurtainActive;

  const bar = el('div', 'toolbar');
  const search = el('input'); search.type = 'search'; search.placeholder = 'Filter by project, title, model, harness...';
  search.addEventListener('input', () => { state.q = search.value.trim().toLowerCase(); render(); });
  const seg = el('div', 'seg');
  for (const [k, label] of [['active', 'Active'], ['all', 'All'], ['finished', 'Finished'], ['pinned', 'Pinned']]) {
    const b = el('button', k === state.filter ? 'on' : '', label); b.type = 'button';
    b.addEventListener('click', () => { state.filter = k; for (const x of seg.children) x.classList.toggle('on', x === b); render(); });
    seg.append(b);
  }
  const count = el('span', 'sub');
  const compareBtn = el('button', 'icon-btn compare-btn', 'Compare'); compareBtn.type = 'button'; compareBtn.setAttribute('aria-pressed', 'false');
  bar.append(search, seg, compareBtn, count);
  const table = el('table', 'tbl sess-tbl');
  const thead = el('thead'); const hr = el('tr');
  for (const h of ['Session', 'Harness', 'Model', 'Now', 'Speed / cache / ctx', 'Run time', 'Tokens', 'Cost', 'Last seen']) hr.append(el('th', '', h));
  thead.append(hr);
  const tbody = el('tbody');
  table.append(thead, tbody);
  const more = el('button', 'icon-btn more-btn', 'Show more'); more.hidden = true;
  more.addEventListener('click', () => { state.limit += ROOT_LIMIT; render(); });
  const panel = el('div', 'card compare-panel'); panel.hidden = true;
  const layout = () => root.replaceChildren(bar, ...(state.compare ? [panel] : []), table, more);
  root.append(bar, table, more);
  compareBtn.addEventListener('click', () => {
    state.compare = !state.compare;
    if (!state.compare) state.picked = [];
    compareBtn.setAttribute('aria-pressed', String(state.compare));
    layout();
    render();
  });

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
    const filterOk = (s) => (state.filter === 'all' ? true : state.filter === 'active' ? isActive(s) : state.filter === 'pinned' ? isPinned(s.id) : !isActive(s));
    const subtreeOk = (s) => filterOk(s) && match(s);
    const treeOk = (s) => subtreeOk(s) || (byParent.get(s.id) ?? []).some(treeOk);
    const rank = { running: 0, waiting: 1, idle: 2, finished: 3 };
    // Sessions that need the human float to the top of their status group.
    const sortFn = (a, b) => (needsUser(b) - needsUser(a)) || (rank[a.status] - rank[b.status]) || (b.lastActivityAt - a.lastActivityAt);
    const vis = roots.filter(treeOk).sort(sortFn);
    state.total = vis.length;
    const out = [];
    // A hidden descendant that needs the user (parent collapsed) is flagged on the visible row.
    const hiddenNeeds = (s) => (byParent.get(s.id) ?? []).some((c) => needsUser(c) || hiddenNeeds(c));
    const walk = (s, depth) => {
      // Count only the children this filter shows, so "N sub" matches the rows under it.
      const kids = (byParent.get(s.id) ?? []).filter(treeOk).sort(sortFn);
      const folded = collapsed.has(s.id);
      out.push({ s, depth, kids: kids.length, needsBelow: folded && hiddenNeeds(s) });
      if (folded) return;
      for (const c of kids) walk(c, depth + 1);
    };
    for (const r of vis.slice(0, state.limit)) walk(r, 0);
    return out;
  }

  function cells(tr) {
    for (let i = 0; i < 9; i++) tr.append(el('td'));
    return [...tr.children];
  }

  function paint(tr, { s, depth, kids, needsBelow }, now) {
    const ak = attentionKind(s);
    const picked = state.compare && state.picked.includes(s.id);
    const pinned = isPinned(s.id);
    const sig = [s.status, ak, s.attention?.since, s.attention?.tool, s.lastActivityAt, s.model, totalTok(s.tokens), s.cost?.apiEquivalentUsd, s.cost?.billedUsd, s.cost?.basis, s.title, Math.round(s.speed?.tps ?? -1), s.speed?.basis, s.speed?.spark?.length, s.cache?.ratio, s.ctx?.tokens, s.ctx?.pct, s.ctx?.level, depth, kids, needsBelow, collapsed.has(s.id), s.stuck?.reason, s.conflicts?.length, s.conflicts?.[0]?.path, s.progress ? JSON.stringify([s.progress.done, s.progress.total, s.progress.current, s.progress.source, s.progress.subagents]) : '', Math.floor(now / 1000), picked, pinned].join('|');
    if (tr._sig === sig) return;
    const fresh = tr._sig !== undefined && tr._lastAct !== s.lastActivityAt;
    tr._sig = sig; tr._lastAct = s.lastActivityAt;
    markPicked(tr, picked);
    const td = tr._cells;
    // name cell
    const name = el('div', 'name');
    name.style.paddingLeft = depth * 22 + 'px';
    const caret = el('span', 'caret' + (kids ? ' has' : ''), kids ? (collapsed.has(s.id) ? '▸' : '▾') : '');
    if (kids) caret.addEventListener('click', (ev) => { ev.stopPropagation(); collapsed.has(s.id) ? collapsed.delete(s.id) : collapsed.add(s.id); render(); });
    const dot = el('span', `dot s-${s.status}${needsUser(s) || needsBelow ? ' needs' : ''}`); dot.title = needsUser(s) ? attentionShort(s) : needsBelow ? 'A collapsed sub-session needs you' : s.status;
    const pinBtn = el('button', `pin-btn${pinned ? ' on' : ''}`, pinned ? '★' : '☆');
    pinBtn.type = 'button';
    pinBtn.setAttribute('aria-pressed', String(pinned));
    pinBtn.setAttribute('aria-label', pinned ? 'Unpin session' : 'Pin session');
    pinBtn.title = pinned ? 'Unpin session (local only)' : 'Pin session (local only)';
    pinBtn.addEventListener('click', (ev) => {
      ev?.stopPropagation?.();
      callPin(() => { try { pinStore?.toggle?.(s.id); } catch { /* storage failure keeps rows alive */ } });
      render();
    });
    const t = el('span', 't', s.title || s.project || s.id.slice(0, 8)); t.title = s.title || s.project || s.id;
    name.append(caret, dot, pinBtn, t);
    if (kids) name.append(el('span', 'sub', `${kids} sub`));
    // Insight badges (same-file conflict with another session, stuck loop): hints from the server, never "needs you".
    for (const b of badgesOf(s, now)) { const bd = el('span', `badge badge-${b.kind}`, b.short); bd.title = b.title; name.append(bd); }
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
    const pg = renderProgress(s.progress, document, { compact: true });
    if (pg) td[3].appendChild(pg);
    td[4].replaceChildren(perfCell(s));
    td[5].className = 'num'; td[5].textContent = fmtDuration((s.status === 'finished' ? s.lastActivityAt : now) - s.startedAt); td[5].title = td[5].textContent;
    td[6].className = 'num'; td[6].textContent = fmtTokens(totalTok(s.tokens));
    td[7].replaceChildren(costChip(s.cost));
    td[8].className = 's-' + s.status; td[8].textContent = s.status === 'running' ? 'live' : fmtAgo(s.lastActivityAt, now);
    if (fresh && s.status === 'running') { tr.classList.remove('flash'); void tr.offsetWidth; tr.classList.add('flash'); }
  }

  function markPicked(tr, on) {
    tr.classList.toggle('picked', on);
    // Some minimal DOM stubs make classList a no-op; keep className truthful as well.
    const cls = String(tr.className ?? '');
    if (on && !/\bpicked\b/.test(cls)) tr.className = `${cls ? cls + ' ' : ''}picked`;
    else if (!on && /\bpicked\b/.test(cls)) tr.className = cls.split(/\s+/).filter((c) => c && c !== 'picked').join(' ');
  }

  function togglePick(id) {
    const i = state.picked.indexOf(id);
    if (i >= 0) state.picked.splice(i, 1);
    else {
      if (state.picked.length >= 2) state.picked.shift();
      state.picked.push(id);
    }
    render();
  }

  function renderCompare(sessions, now) {
    if (!state.compare) { panel.hidden = true; panel.replaceChildren(); return; }
    panel.hidden = false;
    const live = state.picked.filter((id) => sessions.has(id));
    if (live.length !== state.picked.length) state.picked = live;
    if (state.picked.length < 2) {
      panel.replaceChildren(el('div', 'compare-hint', 'Pick two sessions to compare'));
      if (state.picked.length === 1) panel.append(el('div', 'compare-sub', '1 of 2 picked. Click another row.'));
      return;
    }
    const idA = state.picked[0], idB = state.picked[1];
    const a = sessions.get(idA), b = sessions.get(idB);
    const model = compareModel(a, b, now);
    if (!model) { panel.replaceChildren(el('div', 'compare-hint', 'Pick two sessions to compare')); return; }
    const titleOf = (s) => s?.title || s?.project || (typeof s?.model === 'string' && s.model ? shortModel(s.model) : '') || String(s?.id ?? '').slice(0, 8);
    const tbl = el('table', 'compare-tbl');
    const thead = el('thead'); const hr = el('tr');
    hr.append(el('th', '', 'Field'), el('th', '', titleOf(a)), el('th', '', titleOf(b)));
    thead.append(hr);
    const tbody = el('tbody');
    for (const r of model.rows) {
      const row = el('tr');
      row.append(el('th', '', r.label), el('td', '', r.a), el('td', '', r.b));
      tbody.append(row);
    }
    tbl.append(thead, tbody);
    const actions = el('div', 'compare-actions');
    const act = (label, fn) => { const btn = el('button', 'icon-btn', label); btn.type = 'button'; btn.addEventListener('click', fn); actions.append(btn); };
    act('Open A', () => select(idA));
    act('Open B', () => select(idB));
    act('Clear', () => { state.picked = []; render(); });
    panel.replaceChildren(tbl, actions);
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
        tr.addEventListener('click', () => { if (state.compare) togglePick(id); else select(id); });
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
      if (!tbody.querySelector('.none')) { const tr = el('tr', 'none'); const td = el('td', 'empty', 'Nothing here yet.'); td.colSpan = 9; tr.append(td); tbody.append(tr); }
    } else tbody.querySelector('.none')?.remove();
    renderCompare(sessions, now);
  }

  try { pinStore?.subscribe?.((change) => { if (pinMutation) return; render(); }); } catch { /* optional store */ }
  return { update: render };
}

// ---- drawer -----------------------------------------------------------------------------------
/** Drawer blocks: speed / TTFT / prefill, cache efficiency, context fill, recent failures. Each block is skipped when its data is absent. */
function appendPerf(root, s, detail, now) {
  const sp = s.speed;
  if (sp && finite(sp.tps)) {
    const card = el('div', 'card');
    card.append(el('h3', '', 'Speed'));
    const grid = el('div', 'tokgrid');
    for (const [v, l] of [[fmtTps(sp.tps, sp.basis), 'decode'], [fmtMs(sp.ttftMs), 'first token'], [finite(sp.prefillTps) ? `${fmtTokens(sp.prefillTps)} tok/s` : '\u2014', 'prefill (approx.)']]) { const d = el('div'); d.append(el('b', '', v), el('span', '', l)); grid.append(d); }
    grid.style.gridTemplateColumns = 'repeat(3, 1fr)';
    card.append(grid);
    if (Array.isArray(sp.spark) && sp.spark.length > 1) card.append(sparkline(sp.spark, { w: 380, h: 36, color: sp.basis === 'estimated' ? '#ffd166' : '#7aa2ff' }));
    card.append(el('div', 'note', sp.basis === 'estimated' ? 'Estimated: this harness records no call durations, so speed is derived from timestamps and is a lower bound. No first-token or prefill figure is available.' : 'Measured: durations come from the harness itself. Sparkline shows the most recent calls.'));
    root.append(card);
  }
  const ca = s.cache;
  if (ca && finite(ca.ratio)) {
    const card = el('div', 'card');
    card.append(el('h3', '', 'Cache'));
    const r1 = el('div', 'row'); r1.append(el('span', 'sub', 'Cache hit rate'), el('b', 'num', fmtPct(ca.ratio)));
    const r2 = el('div', 'row'); r2.append(el('span', 'sub', cacheSavedLabel(ca)), el('b', 'num', finite(ca.savedUsd) ? fmtUsd(ca.savedUsd) : '\u2014'));
    card.append(r1, r2);
    if (!finite(ca.savedUsd)) card.append(el('div', 'note', 'No cache-read price for this model in pricing.json, so no saving is estimated (not zero).'));
    root.append(card);
  }
  const m = ctxMeter(s.ctx);
  if (m) {
    const card = el('div', 'card');
    card.append(el('h3', '', 'Context window'));
    card.append(m);
    card.append(el('div', 'note', finite(s.ctx.window) ? `Last prompt: ${fmtTokens(s.ctx.tokens)} of ${fmtTokens(s.ctx.window)} tokens.${s.ctx.level === 'warn' || s.ctx.level === 'crit' ? ' The agent may compact or fail soon.' : ''}` : `Last prompt: ${fmtTokens(s.ctx.tokens)} tokens. The window for this model is unknown (see the context table).`));
    root.append(card);
  }
  const errs = detail?.errors?.recent ?? s.errors?.recent;
  const count = finite(s.errors?.count) ? s.errors.count : Array.isArray(errs) ? errs.length : 0;
  if (count > 0 || (Array.isArray(errs) && errs.length)) {
    root.append(el('div', 'section-title', `Recent failures (${count})`));
    const ul = el('ul', 'actlist');
    for (const e of (errs ?? []).slice(0, 5)) {
      const li = el('li'); li.append(el('b', 'lv-hot', `${e.status ?? ''} ${e.kind ?? 'error'}`.trim()), document.createTextNode(`${finite(e.ts) ? fmtAgo(e.ts, now) : ''}  ${e.text ?? ''}`));
      ul.append(li);
    }
    root.append(ul);
  }
}

export function createDrawer(root, { getSession, select, maskDetail = (x) => x, pins, isCurtainActive } = {}) {
  let openId = null;
  let renderedId = null;
  // Timeline detail from GET /api/session. null = not loaded or endpoint missing (falls back to s.activity).
  let detail = null, detailId = null, pollTimer = 0, missing = false;
  // Per-open token: every open()/close() bumps it, so a fetch still in flight from an earlier open (even of the
  // same session) ends its polling chain instead of running next to the new one.
  let gen = 0;
  const pinStore = pins ?? defaultPinStore();
  let noteDraft = '';
  let noteDraftId = null;
  let pinButton = null;
  let pinMutation = false;
  const curtainOn = () => {
    try { return typeof isCurtainActive === 'function' ? !!isCurtainActive() : false; }
    catch { return true; } // fail closed: local notes stay hidden when the curtain state is unreadable
  };
  const pinnedOf = (id) => { try { return typeof pinStore?.isPinned === 'function' && !!pinStore.isPinned(id); } catch { return false; } };
  const noteOf = (id) => { try { const it = pinStore?.get?.(id); return typeof it?.note === 'string' ? it.note : ''; } catch { return ''; } };
  const callPin = (fn) => { pinMutation = true; try { return fn(); } finally { pinMutation = false; } };
  const close = () => {
    gen++; openId = null; renderedId = null; detail = null; detailId = null;
    noteDraft = ''; noteDraftId = null; pinButton = null;
    clearTimeout(pollTimer);
    root.classList.remove('open'); root.setAttribute('aria-hidden', 'true');
  };
  try {
    pinStore?.subscribe?.((change) => {
      if (pinMutation || !openId) return;
      if (change && change.id && change.id !== openId) return;
      if (change?.id === openId) {
        if (change.type === 'remove' || change.type === 'unpin') noteDraft = '';
        else if (change.type === 'note' || change.type === 'pin') noteDraft = noteOf(openId);
        noteDraftId = openId;
      }
      render();
    });
  } catch { /* store without subscribe */ }

  async function loadDetail(id, tok) {
    clearTimeout(pollTimer);
    if (openId !== id || tok !== gen) return;
    if (!document.hidden) {
      let d = null;
      try {
        const r = await fetch(`/api/session?id=${encodeURIComponent(id)}`, { headers: { Accept: 'application/json' } });
        if (r.ok) d = await r.json(); else missing = r.status === 404 || r.status === 501;
        // The session is gone on the server (evicted, restart): its old timeline and waiting note are stale.
        if (r.status === 404 && openId === id && tok === gen && detailId === id && detail) { detail = null; render(); }
      } catch { /* offline or server restarting: keep what we have */ }
      if (openId !== id || tok !== gen) return; // the user moved on (or reopened) while the request was in flight
      if (d && Array.isArray(d.timeline)) { detail = d; detailId = id; missing = false; render(); }
    }
    // Keep polling while the drawer stays open; much slower when the endpoint is not there.
    pollTimer = setTimeout(() => loadDetail(id, tok), missing ? 30000 : 4000);
  }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });

  // Every refresh rebuilds the drawer: keep keyboard focus on the same control (same tag, text and position).
  function focusKey() {
    try {
      const ae = document.activeElement;
      if (!ae || ae === root || !root.contains(ae)) return null;
      const same = [...root.querySelectorAll(ae.tagName.toLowerCase())].filter((e) => e.textContent === ae.textContent);
      return { tag: ae.tagName.toLowerCase(), text: ae.textContent, i: same.indexOf(ae) };
    } catch { return null; }
  }
  function restoreFocus(k) {
    if (!k) return;
    try {
      const same = [...root.querySelectorAll(k.tag)].filter((e) => e.textContent === k.text);
      const t = same[Math.min(Math.max(0, k.i), same.length - 1)];
      if (t && typeof t.focus === 'function') t.focus({ preventScroll: true });
    } catch { /* focus is a courtesy */ }
  }
  function listNodes(sel) {
    try { const r = root.querySelectorAll(sel); return r ? [...r] : []; } catch { return []; }
  }
  // Native text controls lose focus, value and selection when the drawer is rebuilt on every poll/SSE update.
  function captureField() {
    try {
      const ae = document.activeElement;
      if (!ae || ae === root || !root.contains(ae)) return null;
      const tag = String(ae.tagName ?? '').toLowerCase();
      if (tag !== 'textarea' && tag !== 'input') return null;
      return {
        tag,
        value: typeof ae.value === 'string' ? ae.value : '',
        start: typeof ae.selectionStart === 'number' ? ae.selectionStart : null,
        end: typeof ae.selectionEnd === 'number' ? ae.selectionEnd : null,
      };
    } catch { return null; }
  }
  function restoreField(f) {
    if (!f) return;
    try {
      const list = listNodes(f.tag);
      const target = f.tag === 'textarea'
        ? (list.find((e) => e.classList?.contains?.('pin-note')) ?? list[0])
        : list[0];
      if (!target) return;
      if (f.tag === 'textarea' && target.classList?.contains?.('pin-note') && typeof f.value === 'string' && target.value !== f.value) target.value = f.value;
      if (typeof target.focus === 'function') target.focus({ preventScroll: true });
      if (f.start !== null && f.end !== null) {
        const max = typeof target.value === 'string' ? target.value.length : f.value.length;
        const s = Math.max(0, Math.min(max, f.start));
        const e = Math.max(s, Math.min(max, f.end));
        if (typeof target.setSelectionRange === 'function') target.setSelectionRange(s, e);
        else { target.selectionStart = s; target.selectionEnd = e; }
      }
    } catch { /* focus is a courtesy */ }
  }
  function syncPinButton() {
    if (!pinButton || !openId) return;
    const on = pinnedOf(openId);
    pinButton.textContent = on ? 'Unpin' : 'Pin';
    pinButton.className = `icon-btn pin-toggle${on ? ' on' : ''}`;
    pinButton.setAttribute('aria-pressed', String(on));
    pinButton.setAttribute('aria-label', on ? 'Unpin session' : 'Pin session');
  }
  function noteCard(s) {
    const card = el('div', 'card pin-card');
    card.append(el('h3', '', 'Local note'));
    if (curtainOn()) {
      card.append(el('div', 'note pin-hidden', 'Local notes are hidden while Curtain is on.'));
      return card;
    }
    const ta = el('textarea', 'pin-note');
    ta.rows = 3;
    ta.maxLength = 500;
    ta.value = noteDraftId === s.id ? noteDraft : noteOf(s.id);
    ta.setAttribute('aria-label', 'Local note');
    ta.setAttribute('placeholder', 'Private note, saved only in this browser');
    ta.addEventListener('input', () => {
      if (openId !== s.id) return;
      noteDraft = typeof ta.value === 'string' ? ta.value : '';
      noteDraftId = s.id;
      callPin(() => { try { pinStore?.setNote?.(s.id, noteDraft); } catch { /* storage full or blocked */ } });
      syncPinButton();
    });
    card.append(ta, el('div', 'sub pin-hint', 'Local only: saved in this browser and never sent to the server. Hidden while Curtain is on.'));
    return card;
  }
  function render() {
    const same = renderedId === openId;
    const field = same ? captureField() : null;
    const k = same ? focusKey() : null;
    if (field && field.tag === 'textarea' && openId && noteDraftId === openId) noteDraft = field.value;
    renderNow();
    renderedId = openId;
    if (field) restoreField(field);
    else if (same) restoreFocus(k);
  }
  function renderNow() {
    const s = openId ? getSession(openId) : null;
    if (!s) { if (openId) close(); return; }
    const now = Date.now();
    root.replaceChildren();
    const x = el('button', 'icon-btn x', 'Close'); x.type = 'button'; x.addEventListener('click', close);
    root.append(x, el('h2', '', s.title || s.project || s.id));
    const head = el('div', 'row'); head.append(harnessChip(s.harness), el('span', `chip-status s-${s.status}`, `● ${s.status}`), costChip(s.cost));
    root.append(head);
    const dd = detail && detailId === s.id ? maskDetail(detail) : null;
    const pinned = pinnedOf(s.id);
    const actions = el('div', 'drawer-actions');
    pinButton = el('button', `icon-btn pin-toggle${pinned ? ' on' : ''}`, pinned ? 'Unpin' : 'Pin');
    pinButton.type = 'button';
    pinButton.setAttribute('aria-pressed', String(pinned));
    pinButton.setAttribute('aria-label', pinned ? 'Unpin session' : 'Pin session');
    pinButton.title = 'Local only: pin this session and keep a private note in this browser.';
    pinButton.addEventListener('click', () => {
      if (!openId || openId !== s.id) return;
      const was = pinnedOf(s.id);
      callPin(() => { try { if (was) pinStore?.remove?.(s.id); else pinStore?.toggle?.(s.id); } catch { /* storage full or blocked */ } });
      noteDraft = was ? '' : noteOf(s.id);
      noteDraftId = s.id;
      render();
    });
    const shareBtn = el('button', 'icon-btn export-share', 'Share card');
    shareBtn.type = 'button';
    shareBtn.title = 'Save an anonymous PNG card (no title, project or file names)';
    shareBtn.addEventListener('click', () => {
      try {
        const canvas = document.createElement('canvas');
        if (drawSessionCard(canvas, sessionCardModel(s, dd))) savePng(canvas, shareName('session', 'png'));
      } catch { /* canvas unsupported or blocked */ }
    });
    const mdBtn = el('button', 'icon-btn export-md', 'Export MD');
    mdBtn.type = 'button';
    mdBtn.addEventListener('click', () => {
      try { downloadText(shareName('session', 'md'), sessionMarkdown(s, dd), 'text/markdown;charset=utf-8'); } catch { /* export failure */ }
    });
    const jsonBtn = el('button', 'icon-btn export-json', 'Export JSON');
    jsonBtn.type = 'button';
    jsonBtn.addEventListener('click', () => {
      try { downloadText(shareName('session', 'json'), sessionJson(s, dd), 'application/json;charset=utf-8'); } catch { /* export failure */ }
    });
    actions.append(pinButton, shareBtn, mdBtn, jsonBtn);
    root.append(actions);
    // false = the detail endpoint is missing: the files stat reads '—' instead of waiting forever.
    for (const card of [summaryCard(s, dd ?? (missing ? false : null), getSession, now), vaultCard(dd, close)]) if (card) root.append(card);
    root.append(noteCard(s));
    const ak = attentionKind(s);
    if (ak) root.append(el('div', `attn-banner attn-${ak}`, attentionSentence(s, now)));
    for (const b of badgesOf(s, now)) root.append(el('div', `attn-banner banner-${b.kind}`, `${b.text}. ${b.title}`));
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
    const r1 = el('div', 'row'); r1.append(el('span', 'sub', 'API-equivalent'), el('b', 'num', c.basis === 'unpriced' ? 'unknown' : fmtUsd(c.apiEquivalentUsd) + (c.partial ? '+' : '')));
    const r2 = el('div', 'row'); r2.append(el('span', 'sub', 'Actually billed'), el('b', 'num', c.billedUsd == null ? 'unknown' : fmtUsd(c.billedUsd)));
    cost.append(r1, r2, el('div', 'note', c.basis === 'notional' ? 'Free or flat-rate provider: nothing was billed. API-equivalent is what these tokens would cost at list prices.' : c.basis === 'unpriced' ? 'This model is missing from pricing.json, so its cost is unknown (not zero).' : 'Billed costs come from paid providers only.'));
    root.append(cost);
    const ct = costTreeCard(s, getSession, select, render);
    if (ct) root.append(ct);
    const pg = renderProgress(s.progress, document, { compact: false });
    if (pg) {
      const card = el('div', 'card');
      card.append(el('h3', '', s.progress.source === 'workflow' ? 'Workflow progress' : s.progress.source === 'tasks' ? 'Task list' : 'Subagents'), pg);
      if (s.progress.source === 'workflow' && s.progress.steps?.length) card.append(el('div', 'note', 'The bar follows the running workflow; the agent\'s own task list is below.'));
      root.append(card);
    }
    appendPerf(root, s, dd, now);
    const fc = filmCard(dd, now);
    if (fc) root.append(fc);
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
    if (dd) {
      root.append(el('div', 'section-title', 'Timeline'));
      const pn = pendingNote(dd, now); if (pn) root.append(pn);
      root.append(timelineChart(dd, s, now));
      const key = el('div', 'tl-key');
      for (const [c, l] of [['tl-k-user', 'you'], ['tl-k-msg', 'agent message'], ['tl-k-tool', 'tool call'], ['tl-k-gap', 'quiet stretch']]) { const sp = el('span'); sp.append(el('i', c), document.createTextNode(l)); key.append(sp); }
      root.append(key, timelineList(dd, now));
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
    open(id) {
      if (id !== openId) {
        // Flush the departing session's focused editor before switching; the old DOM must not seed the new draft.
        if (openId && renderedId === openId && noteDraftId === openId) {
          const f = captureField();
          if (f && f.tag === 'textarea') noteDraft = f.value;
        }
        detail = null; detailId = null; noteDraft = noteOf(id); noteDraftId = id;
      } else if (noteDraftId !== id) { noteDraft = noteOf(id); noteDraftId = id; }
      openId = id; const tok = ++gen; root.classList.add('open'); root.setAttribute('aria-hidden', 'false'); render(); loadDetail(id, tok);
    },
    close,
    update() { if (openId) render(); },
    get id() { return openId; },
  };
}
