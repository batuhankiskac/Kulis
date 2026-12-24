// toast.js - in-dashboard toasts for finish notifications. DOM only; no persistence.
// Invariant: text is always set via textContent (payloads originate from agent transcripts).

import { el } from './dom.js';
import { kindOfNotice } from './attention.js';

let host = null;
const MAX = 5;

export function initToasts(node) { host = node; }

export function toast({ title, body, level = 'info', kind, ttl }, { onClick = null } = {}) {
  if (!host) return;
  const notice = kindOfNotice(kind); // the kinds of SSE 'notify'; permission asks stay up longest
  const k = notice.toastClass ? kind : null;
  ttl ??= notice.ttl;
  const t = el('div', `toast toast-${level}${k ? ` toast-k-${k}` : ''}`);
  t.setAttribute('role', 'status');
  t.append(el('strong', '', title ?? ''), el('span', '', body ?? ''));
  host.prepend(t);
  // Over the cap, drop the oldest toast that is not an unread permission request (R40-01): a burst of
  // finishes must not hide an approval the user still has to give (R41-02).
  while (host.children.length > MAX) {
    const perm = (c) => String(c.className).includes('toast-k-permission');
    const older = [...host.children].filter((c) => c !== t).reverse();
    // Only permission requests left: a newer request replaces the oldest; anything else is not shown (R42-05).
    const victim = older.find((c) => !perm(c)) ?? (perm(t) ? older[0] : t) ?? host.lastElementChild;
    victim.remove();
  }
  requestAnimationFrame(() => t.classList.add('in'));
  const kill = () => { t.classList.remove('in'); setTimeout(() => t.remove(), 350); };
  if (typeof onClick === 'function') {
    t.classList.add('toast-link');
    t.title = 'Open session';
    t.addEventListener('click', () => { kill(); try { onClick(); } catch { /* opening a session is best effort */ } });
  } else t.addEventListener('click', kill);
  setTimeout(kill, ttl);
}
