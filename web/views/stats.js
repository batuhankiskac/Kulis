// views/stats.js - totals by window, breakdowns, heatmap, streak.
// Invariant: the StatsPayload shape comes from src/core/stats.js; this view normalises it
// defensively (numbers or {in,out,..} token objects, arrays or keyed maps) so a small shape
// change degrades to empty cards instead of a blank page. Read-only; text via textContent.
import { el, barList, heatmap, donut, costChip } from '../lib/charts.js';
import { fmtTokens, fmtUsd, hColor, hLabel } from '../lib/format.js';

const first = (o, ...ks) => { for (const k of ks) if (o && o[k] !== undefined && o[k] !== null) return o[k]; return undefined; };
const n = (v) => (Number.isFinite(v) ? v : 0);
export function tokensOf(w) {
  const t = first(w, 'tokens', 'totalTokens');
  if (t && typeof t === 'object') return n(t.in) + n(t.out) + n(t.cacheRead) + n(t.cacheWrite);
  return n(t);
}
export const apiOf = (w) => n(first(w, 'apiEquivalentUsd', 'apiUsd', 'apiEquivalent', 'costUsd', 'cost'));
export const billedOf = (w) => n(first(w, 'billedUsd', 'billed'));
function entries(by) {
  if (!by) return [];
  const list = Array.isArray(by) ? by : Object.entries(by).map(([k, v]) => (v && typeof v === 'object' ? { key: k, ...v } : { key: k, tokens: v }));
  return list.map((e) => ({
    label: String(first(e, 'key', 'name', 'label', 'model', 'provider', 'project', 'harness') ?? '?'),
    tokens: tokensOf(e), api: apiOf(e), billed: billedOf(e), sessions: n(first(e, 'sessions', 'sessionCount')),
  }));
}

export function createStatsView(root) {
  let metric = 'cost';
  let last = null;

  const head = el('div', 'toolbar');
  const seg = el('div', 'seg');
  for (const [k, l] of [['cost', 'By API-equiv. cost'], ['tokens', 'By tokens']]) {
    const b = el('button', k === metric ? 'on' : '', l); b.type = 'button';
    b.addEventListener('click', () => { metric = k; for (const x of seg.children) x.classList.toggle('on', x === b); if (last) draw(last); });
    seg.append(b);
  }
  head.append(seg, el('span', 'sub', 'API-equiv. is notional for free/subscription providers; billed is real spend.'));
  const body = el('div');
  root.append(head, body);

  function winCard(title, w) {
    const c = el('div', 'card');
    c.append(el('h3', '', title));
    c.append(el('div', 'big', fmtTokens(tokensOf(w))), el('div', 'sub', 'tokens'));
    const r = el('div', 'row'); r.style.marginTop = '10px';
    r.append(costChip({ basis: 'notional', apiEquivalentUsd: apiOf(w) }));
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
      sub: `${fmtTokens(r.tokens)} tok${r.billed > 0 ? ` · billed ${fmtUsd(r.billed)}` : ''}${r.sessions ? ` · ${r.sessions} sess.` : ''}`,
    })), { fmt: metric === 'cost' ? fmtUsd : fmtTokens }));
    return card;
  }

  function draw(s) {
    body.replaceChildren();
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
    const hs = entries(s.by?.harness).filter((e) => (metric === 'cost' ? e.api : e.tokens) > 0);
    const dn = el('div', 'card');
    dn.append(el('h3', '', 'Share by harness'));
    const wrap = el('div', 'row');
    wrap.append(donut(hs.map((e) => ({ label: `${hLabel(e.label)}`, value: metric === 'cost' ? e.api : e.tokens, color: hColor(e.label) }))));
    const leg = el('div');
    for (const e of hs) { const r = el('div', 'row'); const i = el('i'); i.style.cssText = `width:10px;height:10px;border-radius:50%;background:${hColor(e.label)};display:inline-block`; r.append(i, el('span', '', hLabel(e.label)), el('span', 'sub', metric === 'cost' ? fmtUsd(e.api) : fmtTokens(e.tokens))); leg.append(r); }
    if (!hs.length) leg.append(el('div', 'empty', 'No usage yet'));
    wrap.append(leg); dn.append(wrap);
    g2.append(hm, dn);
    body.append(g2);

    const g3 = el('div', 'grid g2'); g3.style.marginTop = '14px';
    g3.append(breakdown('By model', s.by?.model), breakdown('By provider', s.by?.provider), breakdown('By project', s.by?.project), breakdown('By harness', s.by?.harness, hColor));
    body.append(g3);
  }

  return { update(s) { if (!s) return; last = s; draw(s); } };
}
