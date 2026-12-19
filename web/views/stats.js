// views/stats.js - totals by window, breakdowns, heatmap, streak.
// Invariant: the StatsPayload shape comes from src/core/stats.js; this view normalises it
// defensively (numbers or {in,out,..} token objects, arrays or keyed maps) so a small shape
// change degrades to empty cards instead of a blank page. Read-only; text via textContent.
import { el, barList, heatmap, donut, costChip } from '../lib/charts.js';
import { fmtTokens, fmtUsd, fmtPct, hColor, hLabel, fmtLocalDate } from '../lib/format.js';
import { drawCard, cardBlob } from './weekly.js';

const first = (o, ...ks) => { for (const k of ks) if (o && o[k] !== undefined && o[k] !== null) return o[k]; return undefined; };
const n = (v) => (Number.isFinite(v) ? v : 0);
export function tokensOf(w) {
  const t = first(w, 'tokens', 'totalTokens');
  if (t && typeof t === 'object') return n(t.in) + n(t.out) + n(t.cacheRead) + n(t.cacheWrite);
  return n(t);
}
export const apiOf = (w) => n(first(w, 'apiEquivalentUsd', 'apiUsd', 'apiEquivalent', 'costUsd', 'cost'));
/** True when the server says nothing in this group was priced (apiEquivalentUsd null): unknown, never $0. */
export const unpricedOf = (w) => !!w && typeof w === 'object' && w.apiEquivalentUsd === null && n(w.calls) > 0;
export const billedOf = (w) => n(first(w, 'billedUsd', 'billed'));
function entries(by) {
  if (!by) return [];
  const list = Array.isArray(by) ? by : Object.entries(by).map(([k, v]) => (v && typeof v === 'object' ? { key: k, ...v } : { key: k, tokens: v }));
  return list.map((e) => ({
    label: String(first(e, 'key', 'name', 'label', 'model', 'provider', 'project', 'harness') ?? '?'),
    tokens: tokensOf(e), api: apiOf(e), unpriced: unpricedOf(e), billed: billedOf(e), sessions: n(first(e, 'sessions', 'sessionCount')),
  }));
}

export function createStatsView(root, { fetchJson } = {}) {
  let metric = 'cost';
  let cardWindow = 'd7'; // 'd7' weekly card or 'd30' monthly card
  let last = null;
  let lastModels = null; // kept so a metric toggle (draw) redraws the cache line too
  let visible = false; // archive refresh runs on show(), never on update()

  const head = el('div', 'toolbar');
  const seg = el('div', 'seg');
  for (const [k, l] of [['cost', 'By API-equiv. cost'], ['tokens', 'By tokens']]) {
    const b = el('button', k === metric ? 'on' : '', l); b.type = 'button';
    b.addEventListener('click', () => { metric = k; for (const x of seg.children) x.classList.toggle('on', x === b); if (last) draw(last); });
    seg.append(b);
  }
  const periodSeg = el('div', 'seg');
  for (const [k, l] of [['d7', '7 days'], ['d30', '30 days']]) {
    const b = el('button', k === cardWindow ? 'on' : '', l); b.type = 'button';
    b.addEventListener('click', () => {
      cardWindow = k;
      for (const x of periodSeg.children) x.classList.toggle('on', x === b);
      syncCardButton();
      if (last) draw(last);
    });
    periodSeg.append(b);
  }
  const histNote = el('span', 'sub');
  const cardBtn = el('button', 'icon-btn', 'Weekly card'); cardBtn.type = 'button';
  function syncCardButton() {
    const monthly = cardWindow === 'd30';
    cardBtn.textContent = monthly ? 'Monthly card' : 'Weekly card';
    cardBtn.title = `Make a shareable picture of your last ${monthly ? 30 : 7} days. No project names or paths are on it.`;
  }
  cardBtn.title = 'Make a shareable picture of your last 7 days. No project names or paths are on it.';
  cardBtn.addEventListener('click', () => { if (last) showCard(last); });
  head.append(seg, periodSeg, cardBtn, el('span', 'sub', 'API-equiv. is notional for free/subscription providers; billed is real spend.'), histNote);
  const cardHost = el('div'); // survives redraws: the stats payload updates every few seconds
  const body = el('div');
  root.append(head, cardHost, body);

  // ---- weekly card: canvas preview, <a download> PNG link, optional clipboard copy ----------------
  let cardUrl = null;
  function closeCard() { if (cardUrl) URL.revokeObjectURL(cardUrl); cardUrl = null; cardHost.replaceChildren(); }
  async function showCard(s) {
    closeCard();
    const panel = el('div', 'card weekly');
    const monthly = cardWindow === 'd30';
    const now = Date.now();
    const canvas = document.createElement('canvas');
    canvas.className = 'weekly-canvas'; canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', monthly ? 'Monthly summary card preview' : 'Weekly summary card preview');
    drawCard(canvas, s, now, monthly ? 'd30' : 'd7');
    const actions = el('div', 'row weekly-actions');
    const dl = el('a', 'icon-btn', 'Download PNG'); dl.download = `kulis-${monthly ? 'month' : 'week'}-${fmtLocalDate(now)}.png`;
    const copy = el('button', 'icon-btn', 'Copy image'); copy.type = 'button';
    const status = el('span', 'sub', 'Counted on this machine. No project names or paths on the card.');
    const closeBtn = el('button', 'icon-btn', 'Close'); closeBtn.type = 'button'; closeBtn.addEventListener('click', closeCard);
    actions.append(dl, copy, closeBtn, status);
    panel.append(el('h3', '', monthly ? 'Monthly card' : 'Weekly card'), canvas, actions);
    cardHost.append(panel);
    const blob = await cardBlob(canvas);
    if (!blob) { dl.hidden = true; copy.hidden = true; status.textContent = 'This browser cannot save the picture. Take a screenshot of the card instead.'; return; }
    cardUrl = URL.createObjectURL(blob); dl.href = cardUrl;
    if (!(navigator.clipboard?.write && window.ClipboardItem)) copy.hidden = true;
    copy.addEventListener('click', async () => {
      try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]); status.textContent = 'Copied to the clipboard.'; }
      catch { status.textContent = 'Copy is not allowed here. Use Download PNG instead.'; }
    });
  }

  function winCard(title, w) {
    const c = el('div', 'card');
    c.append(el('h3', '', title));
    c.append(el('div', 'big', fmtTokens(tokensOf(w))), el('div', 'sub', 'tokens'));
    const r = el('div', 'row'); r.style.marginTop = '10px';
    r.append(unpricedOf(w) ? costChip({ basis: 'unpriced' }) : costChip({ basis: 'notional', apiEquivalentUsd: apiOf(w) }));
    if (billedOf(w) > 0) r.append(costChip({ basis: 'billed', billedUsd: billedOf(w) }));
    c.append(r);
    const sN = first(w, 'sessions', 'sessionCount'), aN = first(w, 'agents', 'agentCount');
    c.append(el('div', 'sub', `${sN ?? 0} sessions · ${aN ?? 0} agents`));
    return c;
  }

  function breakdown(title, by, colorFor) {
    const rows = entries(by).sort((a, b) => (metric === 'cost' ? (b.api - a.api) || (b.tokens - a.tokens) : b.tokens - a.tokens)).slice(0, 10);
    const card = el('div', 'card');
    card.append(el('h3', '', title));
    card.append(barList(rows.map((r) => ({
      label: r.label, value: metric === 'cost' ? r.api : r.tokens, color: colorFor?.(r.label),
      sub: `${fmtTokens(r.tokens)} tok${r.unpriced ? ' · unpriced' : ''}${r.billed > 0 ? ` · billed ${fmtUsd(r.billed)}` : ''}${r.sessions ? ` · ${r.sessions} sess.` : ''}`,
    })), { fmt: metric === 'cost' ? fmtUsd : fmtTokens }));
    return card;
  }

  function draw(s) {
    body.replaceChildren();
    const hi = s.history;
    histNote.textContent = hi && Number.isFinite(hi.days) && hi.days > 0 ? `History: ${hi.days} active day${hi.days === 1 ? '' : 's'}${hi.firstDay ? ` since ${hi.firstDay}` : ''}.` : '';
    const w = s.windows ?? {};
    const g1 = el('div', 'grid g3');
    g1.append(winCard('Today', w.today), winCard('Last 7 days', w.d7), winCard('Last 30 days', w.d30));
    body.append(g1);

    const g2 = el('div', 'grid g2'); g2.style.marginTop = '14px';
    const hm = el('div', 'card');
    const bh = s.busiestHour;
    const bhNum = typeof bh === 'object' ? first(bh, 'hour', 'value') : bh;
    const st = s.streak ?? {};
    hm.append(el('h3', '', 'When agents work'));
    hm.append(heatmap(s.heatmap));
    hm.append(el('div', 'sub', `Busiest hour: ${Number.isFinite(bhNum) ? String(bhNum).padStart(2, '0') + ':00' : '—'} (local time) · Streak: ${n(st.current)} day${n(st.current) === 1 ? '' : 's'} (best ${n(st.best)})`));
    // Every harness with usage stays listed: an unpriced one (cost null, not $0) shows 'unpriced' in cost mode (R7-04).
    const hs = entries(s.by?.harness).filter((e) => e.tokens > 0 || e.api > 0);
    const dn = el('div', 'card');
    dn.append(el('h3', '', 'Share by harness'));
    const wrap = el('div', 'row');
    wrap.append(donut(hs.map((e) => ({ label: `${hLabel(e.label)}`, value: metric === 'cost' ? e.api : e.tokens, color: hColor(e.label) }))));
    const leg = el('div');
    for (const e of hs) { const r = el('div', 'row'); const i = el('i'); i.style.cssText = `width:8px;height:8px;border-radius:1px;background:${hColor(e.label)};display:inline-block`; r.append(i, el('span', '', hLabel(e.label)), el('span', 'sub', metric === 'cost' ? (e.unpriced && !(e.api > 0) ? 'unpriced' : fmtUsd(e.api)) : fmtTokens(e.tokens))); leg.append(r); }
    if (!hs.length) leg.append(el('div', 'empty', 'No usage yet'));
    wrap.append(leg); dn.append(wrap);
    g2.append(hm, dn);
    body.append(g2);

    const g3 = el('div', 'grid g2'); g3.style.marginTop = '14px';
    g3.append(breakdown('By model', s.by?.model), breakdown('By provider', s.by?.provider), breakdown('By project', s.by?.project), breakdown('By harness', s.by?.harness, hColor));
    body.append(g3);
    if (fetchJson) { const ac = archiveCard(); if (ac) body.append(ac); }
    const line = cacheLine(lastModels);
    if (line) body.append(line);
  }

  // Cache efficiency over the last 30 days, summed from the /api/models rows (fetched by app.js). Absent -> no line.
  function cacheLine(models) {
    const rows = Array.isArray(models?.rows) ? models.rows : [];
    let read = 0, prompt = 0, saved = 0, priced = false;
    for (const r of rows) {
      const t = r.tokens && typeof r.tokens === 'object' ? r.tokens : null;
      if (t) { read += n(t.cacheRead); prompt += n(t.in) + n(t.cacheRead) + n(t.cacheWrite); }
      if (Number.isFinite(r.cacheSavedUsd)) { saved += r.cacheSavedUsd; priced = true; }
    }
    if (!prompt) return null;
    return el('div', 'sub', `Cache efficiency, last 30 days: ${fmtPct(read / prompt)} of prompt tokens came from cache${priced ? ` · saved about ${fmtUsd(saved)} (API-equiv., notional)` : ' · no saving estimate (models without a cache-read price)'}.`);
  }

  // ---- session archive: cached summary rows, refreshed on show() only -------------------------
  const archive = { data: null, fetchedAt: null, inflight: false, error: false };
  let archiveGen = 0; // a late response from an older request is ignored
  const ARCHIVE_MS = 10_000;
  function refreshArchive() {
    if (!fetchJson || archive.inflight) return;
    const now = Date.now();
    if (archive.fetchedAt !== null && now - archive.fetchedAt < ARCHIVE_MS) return;
    archive.fetchedAt = now;
    archive.inflight = true;
    archive.error = false;
    const g = ++archiveGen;
    Promise.resolve().then(() => fetchJson('/api/archive?days=30')).then((d) => {
      if (g !== archiveGen) return;
      archive.inflight = false;
      if (d && typeof d === 'object') { archive.data = d; archive.error = false; }
      else { archive.error = true; }
      if (last) draw(last);
    }, () => {
      if (g !== archiveGen) return;
      archive.inflight = false;
      archive.error = true; // keep the previous rows if there are any
      if (last) draw(last);
    });
  }
  function archiveDay(ts) {
    if (typeof ts === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(ts)) return ts;
    return fmtLocalDate(ts) || '—';
  }
  function archiveCost(s) {
    const cell = el('td');
    if (Number.isFinite(s.apiEquivalentUsd)) {
      const basis = s.basis === 'billed' ? 'billed' : s.basis === 'notional' ? 'notional' : 'unpriced';
      cell.append(costChip({ basis, apiEquivalentUsd: s.apiEquivalentUsd, billedUsd: s.billedUsd, partial: s.partial }));
    } else cell.append(el('span', 'sub', '—'));
    return cell;
  }
  function archiveCard() {
    const card = el('div', 'card archive');
    card.style.marginTop = '14px';
    card.append(el('h3', '', 'Session archive'));
    card.append(el('div', 'sub', 'Compact summaries kept in local history after harness transcripts age out. No prompts, titles or paths.'));
    if (archive.error) card.append(el('div', archive.data ? 'sub' : 'empty', 'Could not load the archive.'));
    const data = archive.data;
    if (!data) {
      if (!archive.error) card.append(el('div', 'empty', 'Loading…'));
      return card;
    }
    const list = Array.isArray(data.sessions) ? data.sessions.filter((r) => r && typeof r === 'object') : [];
    if (!list.length) { card.append(el('div', 'empty', 'No archived sessions yet.')); return card; }
    const t = el('table', 'tbl archive-tbl');
    const hr = el('tr');
    for (const h of ['Day', 'Harness', 'Model', 'Project', 'Tokens', 'Cost']) hr.append(el('th', '', h));
    const thead = el('thead'); thead.append(hr); t.append(thead);
    const tb = el('tbody');
    for (const s of list.slice(0, 50)) {
      const hu = first(s, 'harness', 'h');
      const project = s.project === undefined || s.project === null || s.project === '' ? '—' : String(s.project);
      const tr = el('tr');
      tr.append(
        el('td', '', archiveDay(s.ts)),
        el('td', '', hu === undefined || hu === null || hu === '' ? '—' : hLabel(hu)),
        el('td', '', s.model === undefined || s.model === null || s.model === '' ? '—' : String(s.model)),
        el('td', '', project),
        el('td', 'num', fmtTokens(tokensOf({ tokens: s.tokens }))),
        archiveCost(s),
      );
      tb.append(tr);
    }
    t.append(tb); card.append(t);
    return card;
  }
  function show() { visible = true; refreshArchive(); }
  function hide() { visible = false; }

  return {
    update(s, models) { if (!s) return; last = s; lastModels = models; draw(s); },
    show,
    hide,
  };
}
