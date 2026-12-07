/**
 * vault-search.js - pure, bounded full-text search over vault notes (title, path and body text).
 *
 * Invariants (for the AI maintainer):
 *  - Pure: no I/O, no clock. The caller (vault.js) hands in already-parsed, already-visible notes; private notes
 *    hidden by hidePrivate never reach this module.
 *  - foldText() is LENGTH-PRESERVING (NFC first, then a lower-case fold where U+0130 'İ' becomes 'i' before
 *    toLowerCase, the only BMP character whose lower case is longer), so an index into the folded text is the
 *    same index into the original text. Snippet ranges are computed on the snippet itself, never carried over.
 *  - Bounds: the query is clipped to MAX_QUERY chars and at most MAX_TERMS terms; results to MAX_LIMIT; snippets to
 *    about SNIPPET_CHARS chars; occurrence counting stops at MAX_COUNT per note. Work per query is linear in the
 *    indexed text, which vault.js caps with a total character budget.
 *  - A note matches when EVERY term occurs in its title, path or body. Ranking: more terms in the title/path first, then more body
 *    occurrences, then the most recently changed note, then the path (deterministic).
 *  - Snippets are plain text (whitespace collapsed). They become DOM only through textContent / <mark> elements
 *    in the browser; this module never produces HTML.
 */

export const MAX_QUERY = 200;
/** First n UTF-16 units without leaving half of a surrogate pair at the end. */
export const clipUnits = (s, n) => {
  const c = s.slice(0, n);
  const last = c.charCodeAt(c.length - 1);
  return c.length === n && s.length > n && last >= 0xd800 && last <= 0xdbff ? c.slice(0, -1) : c;
};
export const MAX_TERMS = 8;
export const MAX_LIMIT = 100;
export const DEFAULT_LIMIT = 50;
export const SNIPPET_CHARS = 160;
const MAX_COUNT = 99;

/** Length-preserving case fold (see the invariants). */
export function foldText(s) {
  return String(s ?? '').normalize('NFC').replace(/İ/g, 'i').toLowerCase();
}

/** Query string -> distinct folded terms (longest first), or [] when the query is too short to search. */
export function parseQuery(q) {
  const s = foldText(clipUnits(String(q ?? ''), MAX_QUERY)).trim();
  // One Han/kana/Hangul character is a whole word; one Latin letter is too short to search (R46-01).
  if (s.length < 2 && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(s)) return [];
  const seen = new Set();
  for (const t of s.split(/\s+/)) if (t) seen.add(t);
  return [...seen].sort((a, b) => b.length - a.length).slice(0, MAX_TERMS);
}

function countOf(hay, term) {
  let n = 0;
  for (let i = hay.indexOf(term); i >= 0 && n < MAX_COUNT; i = hay.indexOf(term, i + term.length)) n++;
  return n;
}

/** [start, end) ranges of every term inside `text` (non-overlapping, sorted). */
export function rangesIn(text, terms) {
  const hay = foldText(text);
  const out = [];
  for (const t of terms) {
    for (let i = hay.indexOf(t); i >= 0 && out.length < 50; i = hay.indexOf(t, i + t.length)) out.push([i, i + t.length]);
  }
  out.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged = [];
  for (const r of out) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push(r);
  }
  return merged;
}

/**
 * Plain-text window of `text` around index `at` (whitespace collapsed), with term ranges inside it.
 * @returns {{snippet: string, ranges: number[][]}}
 */
export function makeSnippet(text, at, terms, width = SNIPPET_CHARS) {
  const src = String(text ?? '');
  const pos = Math.max(0, Math.min(src.length, at | 0));
  let a = Math.max(0, pos - Math.floor(width / 3));
  let b = Math.min(src.length, a + width * 2); // raw window; whitespace collapse shrinks it
  // Do not cut a surrogate pair in half.
  const lead = a > 0;
  if (lead) {
    // Start at a word boundary, but never past the match itself.
    const ws = src.slice(a, pos).search(/\s/);
    if (ws >= 0) a += ws + 1;
    else if (/[\uDC00-\uDFFF]/.test(src[a])) a++; // do not cut a surrogate pair in half
  }
  const raw = src.slice(a, b).replace(/\s+/g, ' ').trimStart();
  let snippet = raw.length > width ? raw.slice(0, width) : raw;
  if (/[\uD800-\uDBFF]$/.test(snippet)) snippet = snippet.slice(0, -1);
  const tail = b < src.length || raw.length > width;
  snippet = (lead ? '… ' : '') + snippet.trimEnd() + (tail ? ' …' : '');
  return { snippet, ranges: rangesIn(snippet, terms) };
}

/**
 * @param {Iterable<{id: string, title: string, fold?: string|null, text?: string|null, mtimeMs?: number}>} notes
 *   fold/text: folded and original body (null when the body is not indexed: too large or over the budget)
 * @param {string} q
 * @param {{limit?: number}} [opts]
 * @returns {{results: {id: string, t: string, snippet: string, ranges: number[][], n: number, inTitle: boolean}[], total: number, truncated: boolean}}
 */
export function searchNotes(notes, q, { limit = DEFAULT_LIMIT } = {}) {
  const terms = parseQuery(q);
  const lim = Math.max(1, Math.min(MAX_LIMIT, Number.isFinite(limit) ? Math.floor(limit) : DEFAULT_LIMIT));
  if (!terms.length) return { results: [], total: 0, truncated: false };
  const hits = [];
  for (const nd of notes) {
    const head = foldText(`${nd.title ?? ''}\n${nd.id}`);
    const body = typeof nd.fold === 'string' ? nd.fold : '';
    let tt = 0, first = -1, n = 0, ok = true;
    for (const t of terms) {
      const h = head.includes(t);
      const at = body ? body.indexOf(t) : -1;
      if (!h && at < 0) { ok = false; break; }
      if (h) tt++;
      if (at >= 0) {
        if (first < 0 || at < first) first = at;
        if (n < MAX_COUNT) n += countOf(body, t);
      }
    }
    if (!ok) continue;
    hits.push({ nd, tt, inTitle: tt === terms.length, first, n: Math.min(MAX_COUNT, n) });
  }
  hits.sort((x, y) => (y.tt - x.tt) || (y.n - x.n) || ((y.nd.mtimeMs || 0) - (x.nd.mtimeMs || 0)) || (x.nd.id < y.nd.id ? -1 : x.nd.id > y.nd.id ? 1 : 0));
  const results = hits.slice(0, lim).map(({ nd, inTitle, first, n }) => {
    const text = typeof nd.text === 'string' ? nd.text : '';
    const s = first >= 0 ? makeSnippet(text, first, terms) : makeSnippet(text, 0, terms);
    return { id: nd.id, t: nd.title ?? nd.id, snippet: s.snippet, ranges: s.ranges, n, inTitle };
  });
  return { results, total: hits.length, truncated: hits.length > results.length };
}
