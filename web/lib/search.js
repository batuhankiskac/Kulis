// search.js - pure helpers for the top-bar session search (no DOM, tested from Node).
//
// Invariants (for the AI maintainer):
//  - highlight() is the ONLY place snippet text becomes HTML. Everything outside <mark> and inside it is escaped
//    first, so a transcript snippet (already redacted server-side) can never inject markup. Ranges come from the
//    server as [start, end) indexes into the snippet; bad ranges (non-integers, out of bounds, reversed) are
//    clamped or dropped and overlapping ones merged, so a buggy server cannot break the markup either.
//  - debounce() returns a function with .cancel(); it keeps only the last call's arguments.

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

/** Normalise server ranges into sorted, non-overlapping [s, e) pairs inside [0, len]. */
export function cleanRanges(ranges, len) {
  const out = [];
  for (const r of Array.isArray(ranges) ? ranges : []) {
    if (!Array.isArray(r)) continue;
    const s = Math.max(0, Math.min(len, Math.floor(Number(r[0]))));
    const e = Math.max(0, Math.min(len, Math.floor(Number(r[1]))));
    if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) continue;
    out.push([s, e]);
  }
  out.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const r of out) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return merged;
}

/** Escaped HTML of `snippet` with the given ranges wrapped in <mark>. */
export function highlight(snippet, ranges) {
  const text = String(snippet ?? '');
  let html = '', at = 0;
  for (const [s, e] of cleanRanges(ranges, text.length)) {
    html += escapeHtml(text.slice(at, s)) + '<mark>' + escapeHtml(text.slice(s, e)) + '</mark>';
    at = e;
  }
  return html + escapeHtml(text.slice(at));
}

/** Trailing-edge debounce. The returned function has .cancel() and .flush(). */
export function debounce(fn, ms = 200) {
  let timer = null, pending = null;
  const run = () => { timer = null; const a = pending; pending = null; if (a) fn(...a); };
  const d = (...args) => {
    pending = args;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(run, ms);
  };
  d.cancel = () => { if (timer !== null) clearTimeout(timer); timer = null; pending = null; };
  d.flush = () => { if (timer !== null) { clearTimeout(timer); run(); } };
  return d;
}

/** Short label for a hit kind. */
export const KIND_LABEL = { user: 'you', assistant: 'agent', tool: 'tool', file: 'file' };
