// lib/nav.js - top-bar navigation: hash routing table and the "Insights" menu.
// Invariants: read-only UI; labels via textContent; no HTML strings are ever built; deep links such as #stats stay
// plain <a href> anchors, so the menu is only a presentation layer over the same hash routes.

export const VIEWS = ['live', 'today', 'sessions', 'waiting', 'projects', 'brain', 'limits', 'budget', 'runs', 'tools', 'tests', 'waste', 'trends', 'commits', 'stats', 'models', 'heatmap', 'records', 'health'];
export const GROUPED = ['limits', 'budget', 'runs', 'tools', 'tests', 'waste', 'trends', 'commits', 'stats', 'models', 'heatmap', 'records', 'health'];

/** '#brain/<encoded rel path>' -> {view:'brain', arg:'<decoded>'}; unknown hashes map to the live view. Bad encoding gives arg null. */
export function parseHash(hash) {
  const h = String(hash ?? '').replace(/^#/, '');
  const cut = h.indexOf('/');
  const head = cut < 0 ? h : h.slice(0, cut);
  const view = VIEWS.includes(head) ? head : 'live';
  let arg = null;
  if (view === 'brain' && cut >= 0 && cut < h.length - 1) {
    try { arg = decodeURIComponent(h.slice(cut + 1)); } catch { arg = null; }
  }
  return { view, arg };
}

const GROUP_LABEL = 'Insights';

/** Wires the Insights trigger and its menu. Idempotent per nav element. */
export function initNav(navEl, doc = (typeof document !== 'undefined' ? document : null)) {
  if (!navEl) return { setActive() {}, close() {} };
  if (navEl.__kulisNav) return navEl.__kulisNav;
  const trigger = navEl.querySelector('.tab-group');
  const menu = navEl.querySelector('[role="menu"]');
  const links = [...navEl.querySelectorAll('a[data-view]')];
  const items = menu ? [...menu.querySelectorAll('a[data-view]')] : [];
  const label = trigger?.querySelector?.('.tab-group-label') ?? trigger;

  const isOpen = () => !!trigger && trigger.getAttribute('aria-expanded') === 'true';
  function close({ focus = false } = {}) {
    if (!menu || !trigger) return;
    menu.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (focus) trigger.focus();
  }
  function open(focusIndex = null) {
    if (!menu || !trigger) return;
    menu.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    if (focusIndex !== null && items.length) items[(focusIndex + items.length) % items.length].focus();
  }
  function setActive(view) {
    for (const a of links) {
      const on = a.dataset.view === view;
      a.classList.toggle('on', on);
      if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    }
    if (trigger) {
      const grouped = GROUPED.includes(view);
      trigger.classList.toggle('on', grouped);
      const item = items.find((a) => a.dataset.view === view);
      label.textContent = grouped && item ? `${GROUP_LABEL} · ${item.textContent}` : GROUP_LABEL;
    }
    close();
  }

  close(); // normalise: closed, aria-expanded=false
  if (trigger && menu) {
    trigger.addEventListener('click', (e) => {
      if (isOpen()) close(); else open();
    });
    trigger.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar' || e.key === 'ArrowDown') { e.preventDefault(); open(0); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); open(-1); }
      else if (e.key === 'Escape' && isOpen()) { e.preventDefault(); close({ focus: true }); }
    });
    // Space activates a button on keyup in some engines; the keydown already opened the menu.
    trigger.addEventListener('keyup', (e) => { if (e.key === ' ' || e.key === 'Spacebar') e.preventDefault(); });
    menu.addEventListener('keydown', (e) => {
      const at = items.indexOf(doc?.activeElement);
      if (e.key === 'ArrowDown') { e.preventDefault(); items[(at + 1) % items.length]?.focus(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); items[(at - 1 + items.length) % items.length]?.focus(); }
      else if (e.key === 'Home') { e.preventDefault(); items[0]?.focus(); }
      else if (e.key === 'End') { e.preventDefault(); items[items.length - 1]?.focus(); }
      else if (e.key === 'Escape') { e.preventDefault(); close({ focus: true }); }
      else if (e.key === 'Tab') close();
    });
    for (const a of items) a.addEventListener('click', () => close());
  }
  doc?.addEventListener?.('click', (e) => { if (isOpen() && !navEl.contains(e.target)) close(); });

  const api = { setActive, close };
  navEl.__kulisNav = api;
  // Follow the URL on its own, so the menu state stays right even if the router is slow or absent.
  const win = doc?.defaultView ?? (typeof window !== 'undefined' ? window : null);
  const sync = () => setActive(parseHash(win?.location?.hash).view);
  win?.addEventListener?.('hashchange', sync);
  if (win?.location) sync();
  return api;
}

// Self-start in the browser; initNav is idempotent, so an explicit call from the app is harmless.
if (typeof document !== 'undefined' && document.getElementById) initNav(document.getElementById('tabs'), document);
