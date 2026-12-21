// views/records.js - trophy cabinet of fun records.
// Invariant: record value shapes are normalised defensively (number or object with value-like
// fields). Unknown extra fields are shown as plain "key: value" text, never as HTML.
import { el } from '../lib/charts.js';
import { fmtTokens, fmtDuration, fmtUsd, hLabel, clip } from '../lib/format.js';

const first = (o, ...ks) => { for (const k of ks) if (o && o[k] !== undefined && o[k] !== null) return o[k]; return undefined; };
const pad = (h) => `${String(Math.round(h)).padStart(2, '0')}:00`;

const META = [
  { key: 'longestSession', icon: '⏱', title: 'Marathon', why: 'Longest single session', fmt: (v) => fmtDuration(v), fields: ['ms', 'durationMs', 'value'] },
  { key: 'biggestCall', icon: '💥', title: 'Biggest single call', why: 'Most tokens in one model call', fmt: (v) => `${fmtTokens(v)} tok`, fields: ['tokens', 'value'] },
  { key: 'mostSubagents', icon: '🎻', title: 'Full orchestra', why: 'Most subagents in one tree', fmt: (v) => String(v), fields: ['count', 'value'] },
  { key: 'mostTokensDay', icon: '🔥', title: 'Heaviest day', why: 'Most tokens in a single day', fmt: (v) => fmtTokens(v), fields: ['tokens', 'value'] },
  { key: 'peakParallel', icon: '🎯', title: 'Peak parallel', why: 'Most agents running at once', fmt: (v) => String(v), fields: ['count', 'value'] },
  { key: 'bestCacheHit', icon: '🧲', title: 'Cache whisperer', why: 'Best prompt-cache hit rate', fmt: (v) => `${Math.round((v <= 1 ? v * 100 : v) * 10) / 10}%`, fields: ['rate', 'ratio', 'value'] },
  { key: 'nightOwlHour', icon: '🦉', title: 'Night owl', why: 'Hour you most often work after midnight', fmt: (v) => pad(v), fields: ['hour', 'value'] },
];

function detail(rec) {
  if (!rec || typeof rec !== 'object') return '';
  const bits = [];
  const p = first(rec, 'project'); if (p) bits.push(p);
  const h = first(rec, 'harness'); if (h) bits.push(hLabel(h));
  const m = first(rec, 'model'); if (m) bits.push(m);
  const d = first(rec, 'day', 'date'); if (d) bits.push(String(d));
  const c = first(rec, 'apiEquivalentUsd', 'costUsd'); if (Number.isFinite(c)) bits.push(`${fmtUsd(c)} API-equiv.`);
  return clip(bits.join(' · '), 90);
}

export function createRecordsView(root) {
  const grid = el('div', 'trophies');
  const rhythm = el('div', 'sub');
  root.append(el('h3', '', 'Records and streak'), el('div', 'note', 'Fun records computed from everything Kulis has seen on this machine. Nothing leaves it.'), rhythm, grid);
  return {
    update(stats) {
      grid.replaceChildren();
      const rec = stats?.records ?? {};
      for (const m of META) {
        const r = rec[m.key];
        const v = r && typeof r === 'object' ? first(r, ...m.fields) : r;
        const card = el('div', 'card trophy');
        card.append(el('div', 'ico', m.icon), el('div', 'val', Number.isFinite(v) ? m.fmt(v) : '—'), el('div', 'ttl', m.title), el('div', 'why', m.why));
        const d = detail(r); if (d) card.append(el('div', 'sub', d));
        grid.append(card);
      }
      const s = stats?.streak;
      const bh = stats?.busiestHour;
      const bhNum = bh && typeof bh === 'object' ? first(bh, 'hour', 'value') : bh;
      rhythm.textContent = `Busiest hour: ${Number.isFinite(bhNum) ? pad(bhNum) : '—'} (local time)${s ? ` · Streak: ${s.current ?? 0} day${s.current === 1 ? '' : 's'} (best ${s.best ?? 0})` : ''}`;
      if (s) {
        const c = el('div', 'card trophy');
        c.append(el('div', 'ico', '📅'), el('div', 'val', `${s.best ?? 0} d`), el('div', 'ttl', 'Longest streak'), el('div', 'why', `Consecutive active days. Current: ${s.current ?? 0}.`));
        grid.append(c);
      }
    },
  };
}
