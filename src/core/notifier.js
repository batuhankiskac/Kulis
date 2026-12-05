/**
 * notifier.js - turns "session finished" transitions into toast events and native macOS notifications.
 *
 * Maintainer notes (invariants):
 *  - Nothing is returned before markReady() (first full scan seeds state silently). Finish keys seen
 *    before ready are still remembered so they can never fire later.
 *  - A finish is emitted at most once per (sessionId, lastActivityAt); the key set lives in memory only and is
 *    an LRU bounded to `maxSeen` entries. If a transition lacks lastActivityAt, its own timestamp (ts/at/
 *    finishedAt) is used, else the observation time, so the key never degenerates to "id:undefined".
 *  - Native notifications: only root sessions, at most `maxNative` per `windowMs` sliding window.
 *    Excess root finishes are collapsed into ONE batched "N agents finished" item per window; if that
 *    batch was already sent in the window, further overflow items are toast-only. So natives per window
 *    <= maxNative + 1 regardless of call pattern.
 *  - Subagent (isRoot === false) finishes are toast-only.
 *  - Rate-limit decisions are made even when native delivery is disabled (notify:false / non-darwin),
 *    so dashboard toasts are batched the same way; item.native then stays false.
 *  - The only child process in the whole project is execFile('osascript') here, fire-and-forget, errors
 *    swallowed. All text is sanitised via escapeAppleScript before being placed in the script.
 */
import { execFile } from 'node:child_process';

/** Make a string safe inside a double-quoted AppleScript literal (single line, no control chars). */
export function escapeAppleScript(s) {
  return String(s ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"');
}

function clip(s, max) {
  const t = String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function osascriptSend(title, body) {
  try {
    const script = `display notification "${escapeAppleScript(clip(body, 200))}" with title "${escapeAppleScript(clip(title, 80))}"`;
    const child = execFile('osascript', ['-e', script], () => {});
    child.on?.('error', () => {});
  } catch {
    /* notifications are best-effort */
  }
}

export function createNotifier({
  now = Date.now,
  notify = true,
  platform = process.platform,
  send,
  maxNative = 3,
  windowMs = 10000,
  maxSeen = 5000,
} = {}) {
  const nativeEnabled = !!notify && platform === 'darwin';
  const sender = send || osascriptSend;
  const seen = new Map(); // key -> true, insertion order = recency (LRU)
  let ready = false;
  let nativeTimes = []; // timestamps of root slots granted in the window
  let batchAt = -Infinity; // when the batch item was last emitted

  const deliver = (title, body) => {
    if (!nativeEnabled) return false;
    try {
      sender(title, body);
      return true;
    } catch {
      return false;
    }
  };

  return {
    markReady() {
      ready = true;
    },
    observe(transitions) {
      const out = [];
      if (!Array.isArray(transitions)) return out;
      const t = now();
      nativeTimes = nativeTimes.filter((x) => t - x < windowMs);
      const overflow = [];
      for (const tr of transitions) {
        if (!tr || tr.to !== 'finished' || tr.from === 'finished') continue;
        const stamp = [tr.lastActivityAt, tr.ts, tr.at, tr.finishedAt].find((x) => x !== undefined && x !== null) ?? t;
        const key = `${tr.id}:${stamp}`;
        if (seen.has(key)) {
          seen.delete(key); // refresh recency
          seen.set(key, true);
          continue;
        }
        seen.set(key, true);
        while (seen.size > maxSeen) seen.delete(seen.keys().next().value);
        if (!ready) continue;
        const name = clip(tr.label || tr.id, 80);
        const item = {
          id: tr.id,
          title: tr.isRoot ? 'Agent finished' : 'Subagent finished',
          body: name,
          level: tr.isRoot ? 'success' : 'info',
          native: false,
        };
        if (tr.isRoot) {
          if (nativeTimes.length < maxNative) {
            nativeTimes.push(t);
            item.native = deliver(item.title, item.body);
          } else {
            overflow.push({ item, name });
            continue;
          }
        }
        out.push(item);
      }
      if (overflow.length) {
        if (t - batchAt >= windowMs) {
          batchAt = t;
          const count = overflow.length;
          const title = `${count} ${count === 1 ? 'agent' : 'agents'} finished`;
          const body = clip(overflow.map((o) => o.name).join(', '), 160);
          out.push({ id: `batch:${t}:${overflow[0].item.id}`, title, body, level: 'info', native: deliver(title, body) });
        } else {
          for (const o of overflow) out.push(o.item); // batch already sent: toast-only
        }
      }
      return out;
    },
  };
}
