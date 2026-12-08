/**
 * perf.js - pure per-call performance maths: token speed, error classification/sanitising, cache efficiency,
 * context fill and fixed log-bucket histograms.
 *
 * Maintainer notes (invariants):
 *  - No I/O, no clock, never throws on odd input (callers feed adapter output). Only import: ./redact.js.
 *  - 'measured' speed needs harness-recorded durationMs AND ttftMs (omp). 'estimated' speed comes from
 *    timestamp gaps (claude/codex); it includes prefill + tool latency, so it is a LOWER BOUND and never carries
 *    ttft/prefill. Anything not derivable returns null: show nothing rather than a fake number.
 *  - Histograms are sparse {binIndex: count} over FIXED log-spaced bins so they can be persisted in history.json
 *    and reversed exactly (histAdd with sign -1 on the same value lands in the same bin; empty bins are deleted).
 *    Values outside the range clamp to the edge bins.
 *  - sanitizeError output is untrusted-text-safe: never contains '<', max 120 chars, secrets/home paths redacted.
 *    Raw HTML bodies (e.g. Cloudflare 530 pages) collapse to 'HTML error page (status N)'.
 *  - Unknown context window => level 'unknown', pct null. Never guess a window.
 */
import { createRedactor } from './redact.js';

export const WARN_PCT = 80;
export const CRIT_PCT = 95;

const MAX_TPS = 2000;
const MIN_TPS = 0.1;
const MAX_TTFT_MS = 600000;
const MIN_PREFILL_TTFT_MS = 50;
const MAX_ERR_CHARS = 120;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// ------------------------------------------------------------------ speed

/**
 * @param {{tokens?:{in?:number,out?:number}, durationMs?:number, ttftMs?:number, speedBasis?:string,
 *          stopReason?:string, errorStatus?:number}} rec
 * @returns {{tps:number, ttftMs:number|null, prefillTps:number|null, basis:'measured'|'estimated'}|null}
 */
export function callSpeed(rec) {
  try {
    if (!rec || typeof rec !== 'object') return null;
    const basis = rec.speedBasis;
    if (basis !== 'measured' && basis !== 'estimated') return null;
    if (rec.stopReason === 'error' || rec.errorStatus !== undefined && rec.errorStatus !== null) return null;
    const t = rec.tokens || {};
    const out = num(t.out ?? t.output);
    const dur = num(rec.durationMs);
    if (out === null || out <= 0 || dur === null || dur <= 0) return null;
    if (basis === 'estimated') {
      const tps = out / (dur / 1000);
      if (!(tps >= MIN_TPS && tps <= MAX_TPS)) return null;
      return { tps, ttftMs: null, prefillTps: null, basis };
    }
    const ttft = num(rec.ttftMs);
    if (ttft === null || ttft < 0 || ttft > MAX_TTFT_MS || dur <= ttft) return null;
    const tps = out / ((dur - ttft) / 1000);
    if (!(tps >= MIN_TPS && tps <= MAX_TPS)) return null;
    const tin = num(t.in ?? t.input);
    const prefillTps = ttft >= MIN_PREFILL_TTFT_MS && tin !== null && tin > 0 ? tin / (ttft / 1000) : null;
    return { tps, ttftMs: ttft, prefillTps, basis };
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ errors

/** @returns {{kind:string, status:number|null}|null} 'aborted'/user cancel and normal stop reasons are NOT errors. */
export function classifyError({ stopReason, errorStatus, errorText } = {}) {
  const status = Number.isFinite(errorStatus) ? Math.trunc(errorStatus) : null;
  if (status === null && stopReason !== 'error') return null;
  if (status !== null) {
    if (status === 429) return { kind: 'rate_limit', status };
    if (status >= 520 && status <= 530) return { kind: 'tunnel', status };
    if (status >= 500 && status <= 599) return { kind: 'server', status };
    if (status === 401 || status === 403) return { kind: 'auth', status };
    if (status >= 400 && status <= 499) return { kind: 'client', status };
  }
  const text = typeof errorText === 'string' ? errorText : '';
  if (/time(d)?[\s-]?out|etimedout/i.test(text)) return { kind: 'timeout', status };
  if (/overloaded/i.test(text)) return { kind: 'overloaded', status };
  return { kind: 'other', status };
}

let redactor = null;
const getRedactor = () => (redactor ??= createRedactor({ home: process.env.HOME || process.env.USERPROFILE, username: process.env.USER || process.env.USERNAME }));

/** Short, safe error summary (<=120 chars, no '<'), or null for empty input. */
export function sanitizeError(text, status) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (!t) return null;
  if (t.startsWith('<') || /<html|<!doctype/i.test(t)) {
    return Number.isFinite(status) ? `HTML error page (status ${Math.trunc(status)})` : 'HTML error page';
  }
  let s = getRedactor().str(t, 10000);
  s = s.replace(/<[^<>]*>/g, ' ') /* [^<>]: a run of `<` without `>` stays linear (R94-07) */.replace(/[<>]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  if (s.length <= MAX_ERR_CHARS) return s;
  let cut = MAX_ERR_CHARS - 1;
  if (/[\uD800-\uDBFF]/.test(s[cut - 1])) cut--; // never end on half of a surrogate pair (R93-01)
  return `${s.slice(0, cut)}…`;
}

// ------------------------------------------------------------------ cache + context

/** cacheRead / (in + cacheRead + cacheWrite); null when there are no prompt tokens at all. */
export function cacheRatio(tokens) {
  const t = tokens || {};
  const c = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
  const denom = c(t.in ?? t.input) + c(t.cacheRead) + c(t.cacheWrite);
  return denom > 0 ? c(t.cacheRead) / denom : null;
}

/** Notional USD saved by cache reads vs paying the input price; null when either price is unknown. */
export function cacheSavingsUsd(tokens, rates) {
  if (!rates || !Number.isFinite(rates.inputPerM) || !Number.isFinite(rates.cacheReadPerM)) return null;
  const cr = tokens && Number.isFinite(tokens.cacheRead) && tokens.cacheRead > 0 ? tokens.cacheRead : 0;
  return (cr * (rates.inputPerM - rates.cacheReadPerM)) / 1e6;
}

export function contextFill(tokens, window) {
  const tk = Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
  if (!Number.isFinite(window) || window <= 0) return { tokens: tk, window: null, pct: null, level: 'unknown' };
  const raw = (100 * tk) / window;
  const pct = Math.round(raw * 10) / 10;
  // Level uses the unrounded value so 79.96% stays 'ok' even though it displays as 80.
  const level = raw >= CRIT_PCT ? 'crit' : raw >= WARN_PCT ? 'warn' : 'ok';
  return { tokens: tk, window, pct, level };
}

// ------------------------------------------------------------------ histograms

export const TPS_BINS = 24;
export const TTFT_BINS = 24;
const RANGES = { tps: { n: TPS_BINS, lo: 1, hi: MAX_TPS }, ttft: { n: TTFT_BINS, lo: MIN_PREFILL_TTFT_MS, hi: MAX_TTFT_MS } };

const rangeOf = (kind) => RANGES[kind] || RANGES.tps;

export const histNew = () => ({});

/** Bin index for value v (clamped to the edge bins; NaN/non-positive land in bin 0). */
export function binOf(kind, v) {
  const { n, lo, hi } = rangeOf(kind);
  if (!Number.isFinite(v) || v <= lo) return 0;
  if (v >= hi) return n - 1;
  return Math.min(n - 1, Math.floor((Math.log(v / lo) / Math.log(hi / lo)) * n));
}

export function histAddBin(h, bin, sign = 1) {
  const next = (h[bin] || 0) + sign;
  if (next > 0) h[bin] = next;
  else delete h[bin];
  return bin;
}

export function histAdd(h, kind, v, sign = 1) {
  return histAddBin(h, binOf(kind, v), sign);
}

/** Quantile p in [0,1] with geometric interpolation inside the bin; null for an empty histogram. */
export function histQuantile(h, kind, p) {
  const { n, lo, hi } = rangeOf(kind);
  const bins = Object.keys(h || {}).map(Number).filter((b) => Number.isInteger(b) && b >= 0 && b < n && h[b] > 0).sort((a, b) => a - b);
  let total = 0;
  for (const b of bins) total += h[b];
  if (!total) return null;
  const target = Math.min(Math.max(p, 0), 1) * total;
  const ratio = hi / lo;
  let acc = 0;
  for (const b of bins) {
    if (acc + h[b] >= target) {
      const frac = Math.min(Math.max((target - acc) / h[b], 0), 1);
      return lo * Math.pow(ratio, (b + frac) / n);
    }
    acc += h[b];
  }
  return hi;
}

export function histMerge(a, b) {
  const out = { ...(a || {}) };
  for (const [k, v] of Object.entries(b || {})) out[k] = (out[k] || 0) + v;
  return out;
}

/** True for a plain {binIndex: positive integer} object (used when loading persisted archives). */
export function histValid(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  return Object.entries(obj).every(([k, v]) => /^\d+$/.test(k) && Number(k) < 64 && Number.isInteger(v) && v > 0);
}
