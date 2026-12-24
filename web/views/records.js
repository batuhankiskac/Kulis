// views/records.js - trophy cabinet of fun records.
// Invariant: a record is an object with the figure in `field` (nightOwlHour is the plain hour); the shapes come from
// go/internal/stats, and a missing one shows a dash. Text via textContent only.
import { fmtTokens, fmtDuration, fmtUsd, hLabel, clip } from '../lib/format.js';
import { el } from '../lib/dom.js';

const pad = (h) => `${String(Math.round(h)).padStart(2, '0')}:00`;

const META = [
  { key: 'longestSession', icon: '⏱', title: 'Marathon', why: 'Longest single session', fmt: (v) => fmtDuration(v), field: 'durationMs' },
  { key: 'biggestCall', icon: '💥', title: 'Biggest single call', why: 'Most tokens in one model call', fmt: (v) => `${fmtTokens(v)} tok`, field: 'tokens' },
  { key: 'mostSubagents', icon: '🎻', title: 'Full orchestra', why: 'Most subagents in one tree', fmt: (v) => String(v), field: 'count' },
  { key: 'mostTokensDay', icon: '🔥', title: 'Heaviest day', why: 'Most tokens in a single day', fmt: (v) => fmtTokens(v), field: 'tokens' },
  { key: 'peakParallel', icon: '🎯', title: 'Peak parallel', why: 'Most agents running at once', fmt: (v) => String(v), field: 'count' },
  { key: 'bestCacheHit', icon: '🧲', title: 'Cache whisperer', why: 'Best prompt-cache hit rate', fmt: (v) => `${Math.round((v <= 1 ? v * 100 : v) * 10) / 10}%`, field: 'rate' },
  { key: 'nightOwlHour', icon: '🦉', title: 'Night owl', why: 'Hour you most often work after midnight', fmt: (v) => pad(v) },
];

function detail(rec) {
  if (!rec || typeof rec !== 'object') return '';
  const bits = [];
  if (rec.project) bits.push(rec.project);
  if (rec.harness) bits.push(hLabel(rec.harness));
  if (rec.model) bits.push(rec.model);
  if (rec.day) bits.push(rec.day);
  if (Number.isFinite(rec.apiEquivalentUsd)) bits.push(`${fmtUsd(rec.apiEquivalentUsd)} API-equiv.`);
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
        const v = m.field ? r?.[m.field] : r;
        const card = el('div', 'card trophy');
        card.append(el('div', 'ico', m.icon), el('div', 'val', Number.isFinite(v) ? m.fmt(v) : '—'), el('div', 'ttl', m.title), el('div', 'why', m.why));
        const d = detail(r); if (d) card.append(el('div', 'sub', d));
        grid.append(card);
      }
      const s = stats?.streak;
      const bh = stats?.busiestHour;
      rhythm.textContent = `Busiest hour: ${Number.isFinite(bh) ? pad(bh) : '—'} (local time)${s ? ` · Streak: ${s.current ?? 0} day${s.current === 1 ? '' : 's'} (best ${s.best ?? 0})` : ''}`;
      if (s) {
        const c = el('div', 'card trophy');
        c.append(el('div', 'ico', '📅'), el('div', 'val', `${s.best ?? 0} d`), el('div', 'ttl', 'Longest streak'), el('div', 'why', `Consecutive active days. Current: ${s.current ?? 0}.`));
        grid.append(c);
      }
    },
  };
}
