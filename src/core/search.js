/**
 * core/search.js - bounded in-memory full-text index over the transcript text the adapters already emit
 * (user/assistant message text, tool names + summaries, edited file paths).
 *
 * Invariants:
 *  - Text is passed through the injected redact() BEFORE it is stored (clipped to 400 chars afterwards), and the
 *    returned snippets are redacted once more, so a secret-like string never leaves through a result.
 *    A returned snippet is a window of at most 160 chars around the first hit (the API clip), ranges relative to it.
 *  - Bounded: at most `perSession` (500) live snippets per session and `global` (50000) overall; the oldest
 *    inserted snippet is evicted first. Nothing is persisted; the initial scan refills the index on every start.
 *  - Events replayed with the same ev.key are indexed once (bounded key set), so tailer re-reads do not duplicate.
 *  - query() is a case-insensitive AND of whitespace-separated tokens (substring match), newest ts first, with a
 *    deadline checked every 256 snippets (clock = the injected now()) and a result cap of 1..50.
 *  - Never throws: bad input degrades to no-op / empty results.
 * Side effects: none.
 */

const CLIP = 400;
// The API redactor clips strings to 160 chars; a longer snippet would lose the hit and leave ranges past its end.
const SNIP = 160;
const MAX_TOKENS = 8;
const KEY_CAP_FACTOR = 1;

// Length-preserving lower-case fold: U+0130 (I with dot) lower-cases to two code units, which would shift ranges.
const fold = (s) => String(s).replace(/\u0130/g, 'i').toLowerCase();
const fin = (n) => typeof n === 'number' && Number.isFinite(n);

/**
 * @param {{redact?:(s:string)=>string, now?:()=>number, perSession?:number, global?:number}} [o]
 */
export function createSearch({ redact = (s) => s, now = Date.now, perSession = 500, global = 50000 } = {}) {
  /** insertion-ordered queue of entries; dead entries are skipped and compacted lazily */
  let queue = [];
  let head = 0;
  let live = 0;
  /** sid -> {list: entries[], head, count} */
  const bySid = new Map();
  const seenKeys = new Set();

  const scrub = (s) => {
    try {
      const r = redact(s);
      return typeof r === 'string' ? r : '';
    } catch {
      return '';
    }
  };

  /** Drops dead entries from a session list once they outnumber the live ones (amortized O(1) per kill). */
  function compactSession(s) {
    if (s.list.length - s.head > 2 * s.count + 64) {
      s.list = s.list.slice(s.head).filter((x) => !x.dead);
      s.head = 0;
    }
  }

  function kill(e) {
    if (e.dead) return;
    e.dead = true;
    live--;
    const s = bySid.get(e.sid);
    if (s) {
      s.count--;
      if (s.count <= 0) bySid.delete(e.sid);
      else compactSession(s);
    }
  }

  /** Dead entries (killed by the per-session cap) stay in `queue` until here; rebuild once they dominate. */
  function compact() {
    const span = queue.length - head;
    if (span > 2 * live + 1024 || (head > 4096 && head > queue.length / 2)) {
      queue = queue.slice(head).filter((x) => !x.dead);
      head = 0;
    }
  }

  function push(sid, harness, project, ts, kind, raw) {
    const text = scrub(String(raw).normalize('NFC')).slice(0, CLIP).replace(/[\uD800-\uDBFF]$/, ''); // never half a surrogate pair
    if (!text.trim()) return;
    const e = { sid, harness, project, ts, kind, text, lower: fold(text), dead: false };
    queue.push(e);
    live++;
    let s = bySid.get(sid);
    if (!s) bySid.set(sid, (s = { list: [], head: 0, count: 0 }));
    s.list.push(e);
    s.count++;
    while (s.count > perSession && s.head < s.list.length) {
      const old = s.list[s.head++];
      kill(old); // may delete `s` from bySid when it empties
      if (!bySid.has(sid)) break;
    }
    if (s.head > 256 && s.head > s.list.length / 2) {
      s.list = s.list.slice(s.head);
      s.head = 0;
    }
    while (live > global && head < queue.length) kill(queue[head++]);
    compact();
  }

  function index(ev, meta = {}) {
    try {
      if (!ev || typeof ev.sessionId !== 'string' || !ev.sessionId) return;
      if (typeof ev.key === 'string' && ev.key) {
        if (seenKeys.has(ev.key)) return;
        seenKeys.add(ev.key);
        if (seenKeys.size > global * KEY_CAP_FACTOR) seenKeys.delete(seenKeys.values().next().value);
      }
      const ts = fin(ev.ts) ? ev.ts : now();
      const harness = (meta && meta.harness) || ev.harness || '';
      const project = (meta && meta.project) || '';
      if (ev.type === 'message' && typeof ev.text === 'string' && ev.text) {
        push(ev.sessionId, harness, project, ts, ev.role === 'user' ? 'user' : 'assistant', ev.text);
      } else if (ev.type === 'tool' && ev.tool && typeof ev.tool.name === 'string') {
        push(ev.sessionId, harness, project, ts, 'tool', ev.tool.summary ? `${ev.tool.name} ${ev.tool.summary}` : ev.tool.name);
        if (Array.isArray(ev.tool.files) && ev.tool.files.length) {
          push(ev.sessionId, harness, project, ts, 'file', ev.tool.files.filter((f) => typeof f === 'string').join(' '));
        }
      }
    } catch {
      /* indexing must never break ingest */
    }
  }

  /** At most SNIP chars around the first hit ("…" marks cut ends), with ranges relative to the window. */
  function windowed(text, tokens) {
    const all = rangesOf(fold(text), tokens);
    if (text.length <= SNIP) return { snippet: text, ranges: all };
    const first = all.length ? all[0][0] : 0;
    let start = Math.max(0, Math.min(first - 40, text.length - (SNIP - 1)));
    if (start === 1) start = 0;
    if (/[\uDC00-\uDFFF]/.test(text[start] ?? '') && start > 0) start += 1;
    const pre = start > 0 ? '…' : '';
    let end = start + SNIP - pre.length;
    const post = end < text.length ? '…' : '';
    if (post) end -= 1;
    if (/[\uD800-\uDBFF]/.test(text[end - 1] ?? '')) end -= 1;
    const snippet = pre + text.slice(start, end) + post;
    const off = pre.length - start;
    const ranges = [];
    for (const [a, b] of all) {
      const lo = Math.max(a, start), hi = Math.min(b, end);
      if (hi > lo) ranges.push([lo + off, hi + off]);
    }
    return { snippet, ranges };
  }

  function rangesOf(lower, tokens) {
    const out = [];
    for (const t of tokens) {
      let from = 0;
      for (let n = 0; n < 10; n++) {
        const i = lower.indexOf(t, from);
        if (i < 0) break;
        out.push([i, i + t.length]);
        from = i + t.length;
      }
    }
    out.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged = [];
    for (const r of out) {
      const last = merged[merged.length - 1];
      if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
      else merged.push([r[0], r[1]]);
    }
    return merged;
  }

  function query(q, { limit = 50, budgetMs = 150 } = {}) {
    try {
      const lim = Math.max(1, Math.min(50, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 50));
      // NFC on both sides: a decomposed é (macOS file names) must match the precomposed é the user types.
      // Every token filters (an AND of what was typed: the route caps q at 200 chars, so at most ~100 short includes per
      // entry, each breaking early); only the first MAX_TOKENS are highlighted in the snippet (R89-02).
      const tokens = [...new Set(fold(String(q ?? '').normalize('NFC')).split(/\s+/).filter(Boolean))].slice(0, 128);
      if (!tokens.length) return { results: [], truncated: false };
      const deadline = now() + (Number.isFinite(Number(budgetMs)) ? Number(budgetMs) : 150);
      const hits = [];
      let truncated = false;
      let scanned = 0;
      let matched = 0;
      for (let i = queue.length - 1; i >= head; i--) {
        if (scanned > 0 && scanned % 256 === 0 && now() >= deadline) {
          truncated = true;
          break;
        }
        scanned++;
        const e = queue[i];
        if (e.dead) continue;
        let ok = true;
        for (const t of tokens) {
          if (!e.lower.includes(t)) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
        // Keep the newest `lim` by ts (insertion order is per file/session, not time): a cap on the first N seen
        // dropped recent sessions that were indexed early. Ties keep the newer insertion first.
        matched++;
        if (hits.length < lim) {
          let p = hits.length;
          while (p > 0 && hits[p - 1].ts < e.ts) p--;
          hits.splice(p, 0, e);
        } else if (e.ts > hits[lim - 1].ts) {
          let p = lim - 1;
          while (p > 0 && hits[p - 1].ts < e.ts) p--;
          hits.splice(p, 0, e);
          hits.pop();
        }
      }
      if (matched > lim) truncated = true;
      const results = hits.slice(0, lim).map((e) => {
        const { snippet, ranges } = windowed(scrub(e.text), tokens.slice(0, MAX_TOKENS));
        return { sid: e.sid, harness: e.harness, project: e.project, ts: e.ts, kind: e.kind, snippet, ranges };
      });
      return { results, truncated };
    } catch {
      return { results: [], truncated: false };
    }
  }

  /** Drop every indexed entry for one session (late hidden-project discovery). */
  function forgetSession(sid) {
    try {
      if (typeof sid !== 'string' || !sid) return false;
      const s = bySid.get(sid);
      if (!s) return false;
      for (let i = s.head; i < s.list.length; i++) {
        const e = s.list[i];
        if (e && !e.dead) kill(e);
      }
      s.list = [];
      s.head = 0;
      s.count = 0;
      bySid.delete(sid);
      compact();
      return true;
    } catch {
      return false;
    }
  }

  return { index, query, size: () => live, forgetSession };
}
