// format.js - pure display formatters. No DOM access, importable from Node (tested).
// Invariant: every function returns a string for ANY input (never throws, never 'NaN').

export const DASH = '—';

// ---- value guards for server payloads ------------------------------------------------------
export const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
export const num = (v) => (isNum(v) ? v : null);
export const str = (v) => (typeof v === 'string' ? v : '');
/** A whole, non-negative count as text; a dash when unknown. */
export const count = (v) => (isNum(v) ? String(Math.max(0, Math.trunc(v))) : DASH);

export const pad2 = (n) => String(n).padStart(2, '0');
/** Case- and normalisation-insensitive form of a name, for matching. */
export const nfc = (s) => String(s ?? '').normalize('NFC').toLowerCase();
/** Last path segment ('' for nothing). */
export function lastSegment(p) {
  const parts = String(p ?? '').split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

/** USD with precision that adapts to magnitude: tiny amounts keep 4 decimals. */
export function fmtUsd(n) {
  if (!isNum(n)) return DASH;
  const a = Math.abs(n);
  if (a === 0) return '$0.00';
  if (a < 0.00005) return `${n < 0 ? '-' : ''}<$0.0001`; // a real cost never reads as $0 (that means unpriced)
  if (a < 0.01) return `${n < 0 ? '-' : ''}$${a.toFixed(4)}`;
  const s = a.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${n < 0 ? '-' : ''}$${s}`;
}

/** Token counts: 999, 1.5k, 2M, 3.2B. */
export function fmtTokens(n) {
  if (!isNum(n)) return DASH;
  const a = Math.abs(n);
  const r = (v) => (v >= 100 ? Math.round(v) : Math.round(v * 10) / 10);
  const scale = (v, u) => `${n < 0 ? '-' : ''}${r(v)}${u}`;
  if (Math.round(a) < 1000) return String(Math.round(n));
  // Rounding can reach 1000 of the unit (999_999 -> 1000k): promote to the next unit instead.
  if (r(a / 1e3) < 1000 && a < 1e6) return scale(a / 1e3, 'k');
  if (r(a / 1e6) < 1000 && a < 1e9) return scale(a / 1e6, 'M');
  return scale(a / 1e9, 'B');
}

/** Milliseconds -> '5s', '1m 5s', '2h 30m', '1d 3h'. */
export function fmtDuration(ms) {
  if (!isNum(ms)) return DASH;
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
  if (!isNum(ts) || !isNum(now)) return DASH;
  const s = Math.max(0, Math.floor((now - ts) / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** Compact percentage 0..1 -> '42%'. */
export function fmtPct(x) {
  if (!isNum(x)) return DASH;
  const p = x * 100;
  // Never round a nonzero rate to 0% or a short-of-full one to 100%: both contradict the data next to them.
  if (p > 0 && p < 0.5) return '<1%';
  if (p >= 99.5 && p < 100) return '>99%';
  return `${Math.round(p)}%`;
}

// ---- harness palette (shared by the score, views and chips) -----------------------------------
export const HARNESS = {
  claude: { label: 'Claude Code', color: '#f08a5d' },
  omp: { label: 'oh-my-pi', color: '#7aa2ff' },
  codex: { label: 'Codex', color: '#4fe3b0' },
  vibe: { label: 'Mistral Vibe', color: '#ffd166' },
  agy: { label: 'Antigravity', color: '#c58bff' },
};
/**
 * Adopt the labels and colours of the server's adapters, which own them. The table above is what shows until the
 * first health payload arrives.
 */
export function learnHarnesses(adapters) {
  for (const a of adapters ?? []) {
    if (!a?.id) continue;
    const known = Object.hasOwn(HARNESS, a.id) ? HARNESS[a.id] : null;
    const color = /^#[0-9a-f]{6}$/i.test(a.color ?? '') ? a.color : null; // hex only: hex parsing downstream
    HARNESS[a.id] = { label: String(a.label || known?.label || a.id), color: color ?? known?.color ?? hColor(a.id) };
  }
}
// Hex only: score converts these with a hex parser.
const FALLBACK_COLORS = ['#6fc7e8', '#f283c3', '#b5d96a', '#a99bff', '#ff9f7a', '#5fd9c2', '#e8c46a', '#d59bf0'];
/** Colour for a harness id. Unknown ids hash to a stable colour so two unlisted harnesses stay distinguishable. */
export const hColor = (id) => {
  if (HARNESS[id]) return HARNESS[id].color;
  if (id === null || id === undefined || id === '') return '#9aa3b2';
  let h = 0; for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return FALLBACK_COLORS[h % FALLBACK_COLORS.length];
};
export const hLabel = (id) => HARNESS[id]?.label ?? String(id ?? 'unknown');

/** First k UTF-16 units of s, never ending in half a surrogate pair. */
export function head(s, k) {
  if (k <= 0) return '';
  if (k >= s.length) return s;
  const c = s.charCodeAt(k - 1);
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? k - 1 : k);
}

/** 'claude-sonnet-4-5-20250929' -> 'sonnet-4-5'; keeps short names; never throws. */
export function shortModel(m) {
  if (typeof m !== 'string' || !m) return 'model?';
  let s = m.split('/').pop().replace(/^claude-/, '').replace(/-\d{8}$/, '').replace(/-latest$/, '');
  if (s.length > 20) s = head(s, 19) + '…';
  return s;
}

/** The hash that opens a note in the Brain view (views/nav.js parseHash reads it back). */
export const noteHash = (rel) => `#brain/${encodeURIComponent(rel)}`;

export const clip = (s, n) => (typeof s !== 'string' ? '' : s.length > n ? (n <= 0 ? '' : head(s, n - 1) + '…') : s);

// ---- token speed, context fill (Models tab, session rows) ---------------------------------
/** Decode speed: '84 tok/s' (harness-measured) or '84 tok/s est.' (derived from timestamps, a lower bound). Missing -> dash. */
export function fmtTps(tps, basis) {
  if (!isNum(tps) || tps <= 0) return DASH;
  const v = tps >= 100 ? Math.round(tps) : Math.round(tps * 10) / 10;
  return `${v} tok/s${basis === 'estimated' || basis === 'mixed' ? ' est.' : ''}`;
}
/** Milliseconds as a short latency: '420 ms', '1.3 s'. */
export function fmtMs(ms) {
  if (!isNum(ms) || ms < 0) return DASH;
  if (Math.round(ms) < 1000) return `${Math.round(ms)} ms`;
  const sec = ms / 1000;
  return Math.round(sec * 10) / 10 < 10 ? `${sec.toFixed(1)} s` : `${Math.round(sec)} s`;
}
/** CSS class for a context-fill level from the server ('ok'|'warn'|'crit'|'unknown'); unknown input -> 'ctx-unknown'. */
export function ctxLevelClass(level) {
  return level === 'ok' || level === 'warn' || level === 'crit' ? `ctx-${level}` : 'ctx-unknown';
}
/** True when a session's speed is measured AND still fresh: server flag live!==false and sample ts younger than 60 s (the server sends no patch when the window expires, so age is re-checked here). */
export function isLiveMeasured(s, now = Date.now()) {
  const sp = s?.speed;
  if (s?.status !== 'running' || sp?.basis !== 'measured' || sp.live === false) return false;
  return !(isNum(sp.ts) && now - sp.ts > 60_000);
}
/**
 * Highest live MEASURED decode speed over running sessions, or null.
 * Invariant: estimated speeds are lower bounds and never drive the KPI; null makes callers fall back to the token-delta burn rate.
 */
export function liveDecodeTps(sessions, now = Date.now()) {
  let best = null;
  for (const s of sessions?.values?.() ?? sessions ?? []) {
    if (s?.status !== 'running') continue;
    const sp = s.speed;
    if (isLiveMeasured(s, now) && isNum(sp.tps) && sp.tps > 0 && (best === null || sp.tps > best)) best = sp.tps;
  }
  return best;
}

/** YYYY-MM-DD in the viewer's time zone ('' for a bad time). toISOString would give the UTC date (R42-02/03). */
export function fmtLocalDate(t) {
  const d = new Date(t);
  if (!Number.isFinite(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
