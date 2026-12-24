// views/limits.js - provider usage limits: windows, pace projection, request-rate meters, subscription value.
// Invariants: read-only; text via textContent; every field of the /api/limits payload may be null or missing
// (and the whole endpoint may be absent) and the view degrades to a plain note instead of throwing.
// Estimates are drawn differently from official readings (dashed frame + hatched fill) on purpose,
// the same way dashed cost chips mean "notional": the border style is information.
import { sparkline } from '../lib/charts.js';
import { hColor, fmtUsd, fmtDuration } from '../lib/format.js';
import { clampPct, roundPct, windowLevel, paceText, fmtReset, elapsedFrac, sourceText, hasLimitData, planText, valueMultiple, windowSourceText, planningRows, claudeAuthText, fmtMultiple } from '../lib/limits.js';
import { el } from '../lib/dom.js';

function gauge(pct, { level, estimated, elapsed }) {
  const g = el('div', `gauge lv-${level}${estimated ? ' est' : ''}`);
  g.setAttribute('role', 'meter');
  g.setAttribute('aria-valuemin', '0'); g.setAttribute('aria-valuemax', '100');
  if (pct !== null) g.setAttribute('aria-valuenow', String(Math.round(pct)));
  const fill = el('i'); fill.style.width = (pct ?? 0) + '%';
  g.append(fill);
  if (elapsed !== null) { const t = el('u'); t.style.left = elapsed * 100 + '%'; t.title = `${Math.round(elapsed * 100)}% of the window has passed`; g.append(t); }
  return g;
}

/** Finite, clamped used-percent values from a window's optional [ts, usedPct] sample history. Malformed entries are ignored. */
export function sampleSeries(w) {
  const out = [];
  if (!Array.isArray(w?.samples)) return out;
  for (const s of w.samples) {
    const p = Array.isArray(s) ? s[1] : null;
    if (Number.isFinite(p)) out.push(Math.max(0, Math.min(100, p)));
  }
  return out;
}

function windowRow(w, now, generatedAt) {
  const pct = clampPct(w.usedPct);
  const level = windowLevel(w, now);
  const row = el('div', 'lim-win');
  const head = el('div', 'lim-head');
  head.append(el('span', 'lim-label', w.label ?? w.id ?? 'Window'));
  const val = el('b', `num lim-pct lv-${level}`, pct === null ? '—' : `${roundPct(pct)}%`);
  if (w.estimated && pct !== null) { val.textContent = `~${roundPct(pct)}%`; val.title = 'Estimated from local usage, not read from the provider.'; }
  head.append(val);
  row.append(head, gauge(pct, { level, estimated: !!w.estimated, elapsed: elapsedFrac(w, now) }));
  const meta = el('div', 'lim-meta');
  meta.append(el('span', '', fmtReset(w.resetsAt, now)));
  // Per-window provenance: live (fetched from the provider just now), cached (older reading) or estimated (computed locally).
  const srcText = windowSourceText(w, now, generatedAt);
  if (srcText) { const t = el('span', `src-tag src-${w.source}`, srcText); t.title = w.source === 'live' ? 'Read from the provider with your existing login.' : w.source === 'cached' ? 'An older official reading (local cache or session log).' : 'Computed from local usage, not read from the provider.'; meta.append(t); }
  else if (w.estimated) meta.append(el('span', 'tag-est', 'estimate'));
  if (Number.isFinite(w.localUsd)) meta.append(el('span', '', `${fmtUsd(w.localUsd)} API-equiv. spent here`));
  const series = sampleSeries(w);
  if (series.length > 1) {
    // Compact history in the meta row: flex-wrap keeps it out of the way on narrow cards.
    const wrap = el('span', 'lim-spark');
    wrap.title = 'Usage samples for this window';
    wrap.style.display = 'inline-flex';
    wrap.style.alignItems = 'center';
    const color = level === 'hot' ? '#ff6b7d' : level === 'warn' ? '#ffd166' : '#f08a5d';
    wrap.append(sparkline(series, { w: 90, h: 16, color }));
    meta.append(wrap);
  }
  row.append(meta);
  const pace = el('div', `lim-pace lv-${level}`, paceText(w, now));
  row.append(pace);
  const plan = planningRows(w.planning, now);
  if (plan.length) {
    // Planning panel: what is left in this window, in the units that matter for deciding what to start.
    const box = el('div', 'lim-plan');
    box.append(el('div', 'lim-plan-title', 'Planning'));
    const dl = el('dl', 'kv');
    for (const r of plan) dl.append(el('dt', '', r.label), el('dd', '', r.text));
    box.append(dl);
    if (plan.some((r) => r.key === 'usd' || r.key === 'sessions')) box.append(el('div', 'sub', 'Budget uses the calibrated API-equivalent value of 1% of this window; typical session = median of recent sessions.'));
    row.append(box);
  }
  return row;
}

function rateRow(r) {
  const pct = Number.isFinite(r.used) && Number.isFinite(r.cap) && r.cap > 0 ? clampPct((r.used / r.cap) * 100) : null;
  const level = pct === null ? 'unknown' : pct >= 90 ? 'hot' : pct >= 70 ? 'warn' : 'ok';
  const row = el('div', 'lim-win');
  const head = el('div', 'lim-head');
  head.append(el('span', 'lim-label', r.label ?? r.id ?? 'Rate'), el('b', `num lim-pct lv-${level}`, Number.isFinite(r.used) && Number.isFinite(r.cap) ? `${r.used} / ${r.cap}` : '—'));
  row.append(head, gauge(pct, { level, estimated: false, elapsed: null }));
  const per = Number.isFinite(r.windowMs) ? `per ${r.windowMs === 60000 ? 'minute' : fmtDuration(r.windowMs)}` : '';
  row.append(el('div', 'lim-meta', per ? `Requests ${per}, counted over a sliding window.` : 'Requests in the current window.'));
  return row;
}

function valueBlock(v) {
  const box = el('div', 'lim-value');
  const mult = valueMultiple(v);
  const head = el('div', 'lim-head');
  head.append(el('span', 'lim-label', 'Value over 30 days'), el('b', 'num', mult === null ? '—' : `${fmtMultiple(mult)}× plan price`));
  box.append(head);
  const top = Math.max(v.apiEquivalentUsd30d ?? 0, v.planUsd ?? 0, 1e-9);
  for (const [label, val, cls] of [['API-equivalent usage', v.apiEquivalentUsd30d, 'api'], ['Plan price', v.planUsd, 'plan']]) {
    const r = el('div', 'val-row');
    const tr = el('span', 'val-track'); const i = el('i', cls); i.style.width = Math.max(1.5, ((Number.isFinite(val) ? val : 0) / top) * 100) + '%'; tr.append(i);
    r.append(el('span', 'val-label', label), tr, el('span', 'num val-num', fmtUsd(val)));
    box.append(r);
  }
  box.append(el('div', 'note', 'API-equivalent is what the same tokens would cost at list prices. It is not money you were billed.'));
  return box;
}

function providerCard(p, now, authNote = null, generatedAt = null) {
  const c = el('div', 'card lim-card');
  c.style.setProperty('--hc', hColor(p.id));
  const h = el('h3', 'lim-title');
  h.append(el('span', '', p.label ?? p.id ?? 'Provider'));
  const plan = planText(p);
  if (plan) h.append(el('small', '', plan));
  c.append(h);
  if (!hasLimitData(p)) {
    c.append(el('div', 'lim-none', 'No limit data on this machine.'));
    c.append(el('div', 'note', p.note || 'This provider does not write usage limits to local files, so Kulis cannot show how full it is. Token totals for it are still on the Stats tab.'));
    if (authNote) c.append(el('div', `note${authNote.warn ? ' warn' : ''}`, authNote.text));
    return c;
  }
  c.append(el('div', `lim-src src-${p.source}`, sourceText(p, now)));
  for (const w of p.windows ?? []) c.append(windowRow(w, now, generatedAt));
  if (p.rates?.length) { if (p.windows?.length) c.append(el('div', 'lim-sub', 'Request rate')); for (const r of p.rates) c.append(rateRow(r)); }
  if (p.windows?.some((w) => elapsedFrac(w, now) !== null)) c.append(el('div', 'sub lim-key', 'The tick on each meter marks how far through the window we are. Fill behind the tick is under pace.'));
  if (p.value) c.append(valueBlock(p.value));
  if (p.note) c.append(el('div', 'note', p.note));
  if (authNote) c.append(el('div', `note${authNote.warn ? ' warn' : ''}`, authNote.text));
  return c;
}

export function createLimitsView(root) {
  const body = el('div');
  root.append(el('div', 'note', 'How full each provider\'s usage limits are. Live readings are fetched from the provider with your existing login (switch off in limits.json or with KULIS_LIVE_LIMITS=0); cached ones are older official readings; estimates are computed from local logs and may drift.'), body);
  return {
    /** limits: payload, or null when the endpoint is missing. limitsLoaded: whether a fetch has finished.
     *  health (optional): /api/health payload; only health.claudeAuth is read, for one sentence on the Claude card. */
    update({ limits, limitsLoaded, health }) {
      body.replaceChildren();
      const now = Date.now();
      if (!limits) {
        body.append(el('div', 'card empty', limitsLoaded ? 'This Kulis server does not report limits yet. Update Kulis to see them here.' : 'Reading limits…'));
        return;
      }
      const ps = limits.providers ?? [];
      if (!ps.length) { body.append(el('div', 'card empty', 'No providers reported. Start an agent and check back.')); return; }
      // Providers with data first (most urgent leading), the ones with nothing to show last and quieter.
      const withData = ps.filter(hasLimitData), without = ps.filter((p) => !hasLimitData(p));
      const g = el('div', 'grid g2');
      const authText = claudeAuthText(health?.claudeAuth, now);
      const noteFor = (p) => (p.id === 'claude' && authText ? { text: authText, warn: !!health?.claudeAuth?.warning } : null);
      for (const p of withData) g.append(providerCard(p, now, noteFor(p), limits.generatedAt));
      body.append(g);
      if (without.length) {
        body.append(el('div', 'section-title', 'No local limit data'));
        const g2 = el('div', 'grid g3');
        for (const p of without) g2.append(providerCard(p, now, noteFor(p), limits.generatedAt));
        body.append(g2);
      }
      if (Number.isFinite(limits.generatedAt)) body.append(el('div', 'sub lim-foot', `Computed ${fmtDuration(Math.max(0, now - limits.generatedAt))} ago.`));
    },
  };
}
