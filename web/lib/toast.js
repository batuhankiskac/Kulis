// toast.js - in-dashboard toasts for finish notifications. DOM only; no persistence.
// Invariant: text is always set via textContent (payloads originate from agent transcripts).

let host = null;
const MAX = 5;

export function initToasts(el) { host = el; }

// Kinds from SSE 'notify': finished | input | permission | stalled | batch. Permission asks stay up longest.
const KIND_TTL = { permission: 14000, input: 10000, stalled: 10000 };
const KINDS = new Set(['finished', 'input', 'permission', 'stalled', 'batch']);

export function toast({ title, body, level = 'info', kind, ttl }) {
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
  while (host.children.length > MAX) host.lastElementChild.remove();
  requestAnimationFrame(() => t.classList.add('in'));
  const kill = () => { t.classList.remove('in'); setTimeout(() => t.remove(), 350); };
  t.addEventListener('click', kill);
  setTimeout(kill, ttl);
}
