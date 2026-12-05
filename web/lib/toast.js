// toast.js - in-dashboard toasts for finish notifications. DOM only; no persistence.
// Invariant: text is always set via textContent (payloads originate from agent transcripts).

let host = null;
const MAX = 5;

export function initToasts(el) { host = el; }

export function toast({ title, body, level = 'info', ttl = 7000 }) {
  if (!host) return;
  const t = document.createElement('div');
  t.className = `toast toast-${level}`;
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
