// lib/pins.js - local-only pinned sessions and private notes (versioned localStorage record).
// Invariants (for the AI maintainer):
//  - Everything lives in this browser: no fetch, no SSE, no server-side persistence.
//  - Storage is injectable for tests and every storage access is guarded (private mode, quota, corrupt JSON).
//  - Inputs are sanitized: the map is capped at MAX_PINS (oldest evicted), notes are clipped to MAX_NOTE
//    without splitting a surrogate pair, and invalid ids are ignored rather than throwing.
//  - Listeners are notified only after state (and best-effort persistence) changed.
import { head } from './format.js';

export const PINS_KEY = 'kulis.pins';
export const PINS_VERSION = 1;
export const MAX_PINS = 200;
export const MAX_NOTE = 500;
const MAX_ID = 200;

const fin = (v) => typeof v === 'number' && Number.isFinite(v);
const cleanId = (id) => {
  if (typeof id !== 'string') return '';
  const s = id.trim();
  return s ? head(s, MAX_ID) : '';
};

/** Local note text: string only, line endings normalized, control characters stripped, clipped to MAX_NOTE. */
export function sanitizeNote(text) {
  if (typeof text !== 'string') return '';
  const s = text
    .replace(/\r\n?/g, '\n')
    // Keep tab/newline, drop C0 controls and DEL.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  return head(s, MAX_NOTE);
}

/** Keep the newest MAX_PINS entries; equal timestamps drop the earliest mutation first (seq). */
function trim(map) {
  while (map.size > MAX_PINS) {
    let oldestKey = null, oldestAt = Infinity, oldestSeq = Infinity;
    for (const [id, item] of map) {
      if (item.at < oldestAt || (item.at === oldestAt && (item.seq ?? 0) < oldestSeq)) {
        oldestAt = item.at; oldestSeq = item.seq ?? 0; oldestKey = id;
      }
    }
    if (oldestKey === null) break;
    map.delete(oldestKey);
  }
}

function load(storage) {
  const map = new Map();
  let raw = null;
  try { raw = storage?.getItem?.(PINS_KEY) ?? null; } catch { return map; }
  if (typeof raw !== 'string' || !raw) return map;
  let obj;
  try { obj = JSON.parse(raw); } catch { return map; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || obj.v !== PINS_VERSION) return map;
  const items = obj.items;
  if (!items || typeof items !== 'object' || Array.isArray(items)) return map;
  let loadSeq = 0;
  for (const [k, v] of Object.entries(items)) {
    const id = cleanId(k);
    if (!id || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    map.set(id, { note: sanitizeNote(v.note), at: fin(v.at) && v.at >= 0 ? v.at : 0, seq: ++loadSeq });
  }
  trim(map);
  return map;
}

/**
 * @param {{getItem?: Function, setItem?: Function}|null} [storage]
 * @param {{now?: () => number}} [opts]
 */
export function createPinStore(storage = defaultStorage(), { now = Date.now } = {}) {
  const clock = () => { try { const t = now(); return fin(t) ? t : Date.now(); } catch { return Date.now(); } };
  const items = load(storage);
  const listeners = new Set();
  let last = 0;
  let seq = 0;
  for (const it of items.values()) { if (fin(it.seq)) seq = Math.max(seq, it.seq); }

  function stamp() {
    const t = clock();
    // Keep at monotonic within a store so rapid pin updates preserve ordering even with a frozen clock.
    last = t >= last ? t : last;
    return last;
  }

  function persist() {
    try {
      if (!storage || typeof storage.setItem !== 'function') return;
      const out = {};
      for (const [id, it] of items) out[id] = { note: it.note, at: it.at };
      storage.setItem(PINS_KEY, JSON.stringify({ v: PINS_VERSION, items: out }));
    } catch { /* quota or blocked storage: keep the in-memory state */ }
  }

  function notify(change) {
    for (const fn of [...listeners]) {
      try { fn(change); } catch { /* a broken listener must not break the store */ }
    }
  }

  function evictIfFull() {
    if (items.size < MAX_PINS) return;
    let oldestKey = null, oldestAt = Infinity, oldestSeq = Infinity;
    for (const [id, item] of items) {
      if (item.at < oldestAt || (item.at === oldestAt && (item.seq ?? 0) < oldestSeq)) {
        oldestAt = item.at; oldestSeq = item.seq ?? 0; oldestKey = id;
      }
    }
    if (oldestKey !== null) items.delete(oldestKey);
  }

  const copy = (id, it) => ({ id, note: it.note, at: it.at });

  return {
    isPinned(id) {
      const k = cleanId(id);
      return k ? items.has(k) : false;
    },
    get(id) {
      const k = cleanId(id);
      const it = k ? items.get(k) : null;
      return it ? copy(k, it) : null;
    },
    /** [{id, note, at}] newest pinned/updated first; copies only. */
    list() {
      return [...items.entries()]
        .map(([id, it]) => ({ ...copy(id, it), _seq: it.seq ?? 0 }))
        .sort((a, b) => (b.at - a.at) || (b._seq - a._seq) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map(({ _seq, ...rest }) => rest);
    },
    /** Pin/unpin. Returns the new pinned state (false for an invalid id). */
    toggle(id) {
      const k = cleanId(id);
      if (!k) return false;
      if (items.has(k)) {
        items.delete(k);
        persist();
        notify({ type: 'unpin', id: k, pinned: false });
        return false;
      }
      evictIfFull();
      items.set(k, { note: '', at: stamp(), seq: ++seq });
      persist();
      notify({ type: 'pin', id: k, pinned: true });
      return true;
    },
    /** Save a note; an unpinned session becomes pinned so the draft is never silently dropped. */
    setNote(id, text) {
      const k = cleanId(id);
      if (!k) return false;
      const note = sanitizeNote(text);
      const prev = items.get(k);
      if (!prev) evictIfFull();
      items.set(k, { note, at: stamp(), seq: ++seq });
      persist();
      notify({ type: 'note', id: k, pinned: true, created: !prev });
      return true;
    },
    /** Remove a pin and its note. Returns true when something was removed. */
    remove(id) {
      const k = cleanId(id);
      if (!k || !items.has(k)) return false;
      items.delete(k);
      persist();
      notify({ type: 'remove', id: k, pinned: false });
      return true;
    },
    subscribe(fn) {
      if (typeof fn !== 'function') return () => {};
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
  };
}

/** Best-effort browser storage; null outside a browser or when storage is blocked. */
function defaultStorage() {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
  } catch { /* storage disabled */ }
  return null;
}
