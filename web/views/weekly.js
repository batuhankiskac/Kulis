// views/weekly.js - the shareable weekly summary card, drawn on a canvas (1200x630).
// Invariants: built only from the already-fetched stats payload (no network); never draws project names,
// paths, session titles or ids, because the card is meant to be posted publicly; every number is optional
// and a missing one is drawn as a dash. Fonts are system serif/sans stacks, no external origins.
import { fmtTokens, fmtUsd, fmtDuration, hColor, hLabel, shortModel, fmtLocalDate } from '../lib/format.js';
import { tokensOf, apiOf, unpricedOf } from './stats.js';
import { roundPct } from '../lib/limits.js';

export const CARD_W = 1200, CARD_H = 630;
const SERIF = '"Bodoni 72", Didot, "Bodoni MT", "Playfair Display", Georgia, serif';
const SANS = '-apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", system-ui, sans-serif';
const MONO = 'ui-monospace, "SF Mono", Menlo, Consolas, monospace';
const n = (v) => (Number.isFinite(v) ? v : 0);
const hh = (h) => (Number.isFinite(h) ? `${String(Math.round(h)).padStart(2, '0')}:00` : '—');

/** Bar widths for the top models: one measure (tokens, the number printed beside each bar) for every bar. */
export function modelBars(models, full) {
  const top = Math.max(1, ...models.map((x) => x.tokens));
  return models.map((x) => Math.max(4, (x.tokens / top) * full));
}

/** Pure: what goes on the card. Exported so a test can assert that nothing identifying leaks in. */
export function cardModel(stats, windowKey = 'd7') {
  const monthly = windowKey === 'd30';
  const days = monthly ? 30 : 7;
  const w = stats?.windows?.[monthly ? 'd30' : 'd7'] ?? {};
  const bw = stats?.byWindow?.[monthly ? 'd30' : 'd7'] ?? {};
  const rank = (list) => (Array.isArray(list) ? list : [])
    .map((e) => ({ name: String(e.name ?? e.key ?? '?'), tokens: tokensOf(e), usd: apiOf(e) }))
    .filter((e) => e.tokens > 0)
    // Tokens first: the number printed and the bar drawn; an unpriced model (usd 0) must not drop off the card.
    .sort((a, b) => b.tokens - a.tokens || b.usd - a.usd);
  // history.days counts days WITH data; the span the window covers is from the first day to today.
  const first = stats?.history?.firstDay;
  const span = typeof first === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(first)
    ? Math.floor((Date.parse(`${fmtLocalDate(Date.now())}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`)) / 86400000) + 1 : NaN;
  const covered = Number.isFinite(span) && span > 0 && span < days ? span : days;
  // stats.records are ALL-TIME bests (not the last 7 days): the labels say so, the strip never implies a week.
  const rec = stats?.records ?? {};
  const facts = [];
  const longest = rec.longestSession?.durationMs ?? rec.longestSession?.ms;
  if (Number.isFinite(longest)) facts.push({ label: 'Longest ever', value: fmtDuration(longest) });
  const peak = rec.peakParallel?.count ?? rec.peakParallel?.value ?? (typeof rec.peakParallel === 'number' ? rec.peakParallel : null);
  if (Number.isFinite(peak)) facts.push({ label: 'Peak agents ever', value: String(peak) });
  const big = rec.biggestCall?.tokens;
  if (Number.isFinite(big)) facts.push({ label: 'Biggest call ever', value: `${fmtTokens(big)} tokens` });
  const orch = rec.mostSubagents?.count ?? rec.mostSubagents?.value;
  if (Number.isFinite(orch)) facts.push({ label: 'Top orchestra ever', value: `${orch} subagents` });
  return {
    range: covered === days ? `Last ${days} days` : `Last ${covered} day${covered === 1 ? '' : 's'}`,
    tokens: tokensOf(w), usd: unpricedOf(w) ? null : apiOf(w), sessions: n(w.sessions), agents: n(w.agents),
    busiestHour: typeof stats?.busiestHour === 'object' ? stats.busiestHour?.hour : stats?.busiestHour,
    streak: stats?.streak?.current, bestStreak: stats?.streak?.best,
    models: rank(bw.model).slice(0, 3).map((m) => ({ ...m, name: shortModel(m.name) })),
    harnesses: rank(bw.harness).slice(0, 5).map((h) => ({ ...h, id: h.name, name: hLabel(h.name) })),
    facts: facts.slice(0, 2),
  };
}

function scallops(c, w, color, depth) {
  c.fillStyle = color;
  const step = 56;
  for (let x = -step; x < w + step; x += step) { c.beginPath(); c.moveTo(x, 0); c.lineTo(x + step, 0); c.quadraticCurveTo(x + step / 2, depth * 2, x, 0); c.closePath(); c.fill(); }
}

/** Draw the card onto `canvas` (sized here). Returns the canvas. */
export function drawCard(canvas, stats, now = Date.now(), windowKey = 'd7') {
  const monthly = windowKey === 'd30';
  const m = cardModel(stats, windowKey);
  canvas.width = CARD_W; canvas.height = CARD_H;
  const c = canvas.getContext('2d');
  // backdrop: the same room as the page, lit from above
  const bg = c.createRadialGradient(CARD_W / 2, -80, 40, CARD_W / 2, 120, 900);
  bg.addColorStop(0, '#2a1838'); bg.addColorStop(0.55, '#120e1b'); bg.addColorStop(1, '#0a0910');
  c.fillStyle = bg; c.fillRect(0, 0, CARD_W, CARD_H);
  // pelmet
  c.fillStyle = '#4a0f1f'; c.fillRect(0, 0, CARD_W, 18);
  scallops(c, CARD_W, '#c8344a', 22);
  c.fillStyle = '#8c1f35'; c.fillRect(0, 0, CARD_W, 8);
  // hairline frame
  c.strokeStyle = 'rgba(240,138,93,.25)'; c.lineWidth = 1; c.strokeRect(24.5, 24.5, CARD_W - 49, CARD_H - 49);
  c.textBaseline = 'alphabetic';

  // title block
  c.fillStyle = '#ece8f5'; c.font = `700 54px ${SERIF}`; c.fillText('Kulis', 64, 112);
  const kw = c.measureText('Kulis').width;
  c.fillStyle = '#6a6382'; c.font = `italic 400 24px ${SERIF}`; c.fillText(monthly ? 'my month backstage' : 'my week backstage', 64 + kw + 16, 112);
  c.textAlign = 'right'; c.fillStyle = '#9a93b0'; c.font = `600 16px ${SANS}`;
  c.fillText(m.range.toUpperCase().split('').join(' '), CARD_W - 64, 108);
  c.textAlign = 'left';

  // hero numbers
  const hero = [
    ['TOKENS', fmtTokens(m.tokens), '#f08a5d'],
    ['API-EQUIVALENT COST', fmtUsd(m.usd), '#ffd166'],
    ['SESSIONS · AGENTS', `${m.sessions} · ${m.agents}`, '#ece8f5'],
  ];
  hero.forEach(([label, val, col], i) => {
    const x = 64 + i * 360;
    c.fillStyle = '#6a6382'; c.font = `600 14px ${SANS}`; c.fillText(label.split('').join(' '), x, 178);
    c.fillStyle = col; c.font = `700 74px ${SERIF}`; c.fillText(val, x, 252);
  });
  c.strokeStyle = 'rgba(255,255,255,.08)'; c.beginPath(); c.moveTo(64, 286); c.lineTo(CARD_W - 64, 286); c.stroke();

  // left column: top models as square meters
  c.fillStyle = '#9a93b0'; c.font = `700 13px ${SANS}`; c.fillText('T O P   M O D E L S', 64, 326);
  const widths = modelBars(m.models, 250);
  if (!m.models.length) { c.fillStyle = '#6a6382'; c.font = `400 18px ${SANS}`; c.fillText(monthly ? 'Nothing played this month.' : 'Nothing played this week.', 64, 366); }
  m.models.forEach((x, i) => {
    const y = 352 + i * 44;
    c.fillStyle = '#ece8f5'; c.font = `600 18px ${SANS}`; c.fillText(x.name, 64, y + 14);
    c.fillStyle = 'rgba(255,255,255,.07)'; c.fillRect(220, y + 2, 250, 10);
    c.fillStyle = '#f08a5d'; c.fillRect(220, y + 2, widths[i], 10);
    c.fillStyle = '#9a93b0'; c.font = `500 15px ${MONO}`; c.textAlign = 'right'; c.fillText(fmtTokens(x.tokens), 560, y + 14); c.textAlign = 'left';
  });

  // right column: harness share bar + facts
  const rx = 640;
  c.fillStyle = '#9a93b0'; c.font = `700 13px ${SANS}`; c.fillText('H A R N E S S E S', rx, 326);
  // Shares of the week's tokens (only the top 5 harnesses are listed): never of the listed ones alone.
  const tot = Math.max(m.harnesses.reduce((a, h) => a + h.tokens, 0), Number.isFinite(m.tokens) ? m.tokens : 0) || 1;
  let hx = rx;
  for (const h of m.harnesses) { const w = Math.max(3, (h.tokens / tot) * (CARD_W - 64 - rx)); c.fillStyle = hColor(h.id); c.fillRect(hx, 342, Math.max(1, w - 3), 14); hx += w; }
  let lx = rx, ly = 388;
  c.font = `600 16px ${SANS}`;
  for (const h of m.harnesses) {
    const label = `${h.name} ${roundPct((h.tokens / tot) * 100)}%`;
    const w = c.measureText(label).width + 34;
    if (lx + w > CARD_W - 64) { lx = rx; ly += 26; }
    c.fillStyle = hColor(h.id); c.fillRect(lx, ly - 11, 10, 10);
    c.fillStyle = '#ece8f5'; c.fillText(label, lx + 18, ly); lx += w;
  }

  // strip: busiest hour + streak + records
  const sy = 500;
  c.strokeStyle = 'rgba(255,255,255,.08)'; c.beginPath(); c.moveTo(64, sy - 34); c.lineTo(CARD_W - 64, sy - 34); c.stroke();
  const strip = [
    ['BUSIEST HOUR', hh(m.busiestHour)],
    ['STREAK', Number.isFinite(m.streak) ? `${m.streak} day${m.streak === 1 ? '' : 's'}` : '—'],
    ...m.facts.map((f) => [f.label.toUpperCase(), f.value]),
  ];
  const colW = (CARD_W - 128) / Math.max(1, strip.length);
  strip.forEach(([label, val], i) => {
    const x = 64 + i * colW;
    c.fillStyle = '#6a6382'; c.font = `600 12px ${SANS}`; c.fillText(label.split('').join(' '), x, sy);
    c.fillStyle = '#4fe3b0'; c.font = `700 36px ${SERIF}`; c.fillText(val, x, sy + 44);
  });

  // footer
  c.fillStyle = '#6a6382'; c.font = `400 13px ${SANS}`;
  c.fillText('Cost is API-equivalent: tokens priced at list rates, not a bill. Counted on this machine by Kulis, a read-only dashboard for AI coding agents.', 64, CARD_H - 44);
  c.textAlign = 'right'; c.fillText(fmtLocalDate(now), CARD_W - 64, CARD_H - 44); c.textAlign = 'left';
  return canvas;
}

/** Canvas -> PNG Blob (null when the browser cannot encode). */
export const cardBlob = (canvas) => new Promise((res) => { try { canvas.toBlob((b) => res(b), 'image/png'); } catch { res(null); } });
