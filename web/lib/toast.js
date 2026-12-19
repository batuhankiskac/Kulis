// toast.js - in-dashboard toasts for finish notifications. DOM only; no persistence.
// Invariant: text is always set via textContent (payloads originate from agent transcripts).

let host = null;
const MAX = 5;

export function initToasts(el) { host = el; }

// Kinds from SSE 'notify': finished | input | permission | stalled | batch. Permission asks stay up longest.
const KIND_TTL = { permission: 14000, input: 10000, stalled: 10000 };
const KINDS = new Set(['finished', 'input', 'permission', 'stalled', 'batch']);

export function toast({ title, body, level = 'info', kind, ttl }, { onClick = null } = {}) {
  if (!host) return;
  const k = KINDS.has(kind) ? kind : null;
  ttl ??= KIND_TTL[k] ?? 7000;
  const t = document.createElement('div');
  t.className = `toast toast-${level}${k ? ` toast-k-${k}` : ''}`;
  t.setAttribute('role', 'status');
  const h = document.createElement('strong');
  h.textContent = title ?? '';
  const p = document.createElement('span');
  p.textContent = body ?? '';
  t.append(h, p);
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
