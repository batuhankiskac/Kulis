// format.js - pure display formatters. No DOM access, importable from Node (tested).
// Invariant: every function returns a string for ANY input (never throws, never 'NaN').

const DASH = '—';
const ok = (n) => typeof n === 'number' && Number.isFinite(n);

/** USD with precision that adapts to magnitude: tiny amounts keep 4 decimals. */
export function fmtUsd(n) {
  if (!ok(n)) return DASH;
  const a = Math.abs(n);
  if (a === 0) return '$0.00';
  if (a < 0.01) return `${n < 0 ? '-' : ''}$${a.toFixed(4)}`;
  const s = a.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${n < 0 ? '-' : ''}$${s}`;
}

/** Token counts: 999, 1.5k, 2M, 3.2B. */
export function fmtTokens(n) {
  if (!ok(n)) return DASH;
  const a = Math.abs(n);
  const scale = (v, u) => `${n < 0 ? '-' : ''}${(v >= 100 ? Math.round(v) : Math.round(v * 10) / 10)}${u}`;
  if (a < 1000) return String(Math.round(n));
  if (a < 1e6) return scale(a / 1e3, 'k');
  if (a < 1e9) return scale(a / 1e6, 'M');
  return scale(a / 1e9, 'B');
}

/** Milliseconds -> '5s', '1m 5s', '2h 30m', '1d 3h'. */
export function fmtDuration(ms) {
  if (!ok(ms)) return DASH;
  const t = Math.max(0, Math.floor(ms / 1000));
  if (t < 60) return `${t}s`;
  const m = Math.floor(t / 60);
  if (m < 60) return `${m}m${t % 60 ? ` ${t % 60}s` : ''}`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h${m % 60 ? ` ${m % 60}m` : ''}`;
  const d = Math.floor(h / 24);
  return `${d}d${h % 24 ? ` ${h % 24}h` : ''}`;
}

/** Relative time: 'just now', '2m ago', '3h ago', '2d ago'. */
export function fmtAgo(ts, now = Date.now()) {
  if (!ok(ts) || !ok(now)) return DASH;
  const s = Math.max(0, Math.floor((now - ts) / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** Compact percentage 0..1 -> '42%'. */
export function fmtPct(x) {
  return ok(x) ? `${Math.round(x * 100)}%` : DASH;
}

// ---- harness palette (shared by stage, views and chips) -----------------------------------
export const HARNESS = {
  claude: { label: 'Claude Code', color: '#f08a5d' },
  omp: { label: 'oh-my-pi', color: '#7aa2ff' },
  codex: { label: 'Codex', color: '#4fe3b0' },
  vibe: { label: 'Mistral Vibe', color: '#ffd166' },
  agy: { label: 'Antigravity', color: '#c58bff' },
};
export const HARNESS_ORDER = ['claude', 'omp', 'codex', 'vibe', 'agy'];
export const hColor = (id) => HARNESS[id]?.color ?? '#9aa3b2';
export const hLabel = (id) => HARNESS[id]?.label ?? String(id ?? 'unknown');

/** 'claude-sonnet-4-5-20250929' -> 'sonnet-4-5'; keeps short names; never throws. */
export function shortModel(m) {
  if (typeof m !== 'string' || !m) return 'model?';
  let s = m.split('/').pop().replace(/^claude-/, '').replace(/-\d{8}$/, '').replace(/-latest$/, '');
  if (s.length > 20) s = s.slice(0, 19) + '…';
  return s;
}

/** Truncate with an ellipsis. */
export const clip = (s, n) => (typeof s !== 'string' ? '' : s.length > n ? s.slice(0, n - 1) + '…' : s);
