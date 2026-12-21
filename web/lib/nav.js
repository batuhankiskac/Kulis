// lib/nav.js - top-bar navigation: hash routing table, seven sections and the sub-tab strip under the bar.
// Invariants: read-only UI; labels via textContent; no HTML strings are ever built. Every view keeps its own
// deep link (#trends, #waste, ...); a section is only a presentation layer that groups those hash routes.
// The top bar shows one link per section; the strip shows the views of the current section (hidden when the
// section has a single view). A section link remembers the last view opened in it.

export const SECTIONS = [
  { id: 'live', label: 'Live', views: ['live'] },
  { id: 'sessions', label: 'Sessions', views: ['sessions', 'waiting', 'runs'] },
  { id: 'projects', label: 'Projects', views: ['projects', 'commits'] },
  { id: 'usage', label: 'Usage', views: ['limits', 'budget', 'waste', 'models'] },
  { id: 'history', label: 'History', views: ['today', 'trends', 'heatmap'] },
  { id: 'health', label: 'Health', views: ['health', 'tools', 'tests'] },
  { id: 'brain', label: 'Brain', views: ['brain'] },
];
export const VIEWS = SECTIONS.flatMap((s) => s.views);

/** Retired hashes that still resolve (bookmarks, README links): Stats lives under Trends, Records under Activity. */
export const ALIASES = { stats: 'trends', records: 'heatmap' };

/** View id -> section id; unknown views belong to live. */
export function sectionOf(view) {
  return (SECTIONS.find((s) => s.views.includes(view)) ?? SECTIONS[0]).id;
}

/** '#brain/<encoded rel path>' -> {view:'brain', arg:'<decoded>'}; unknown hashes map to the live view. Bad encoding gives arg null. */
export function parseHash(hash) {
  const h = String(hash ?? '').replace(/^#/, '');
  const cut = h.indexOf('/');
  const head = cut < 0 ? h : h.slice(0, cut);
  const target = ALIASES[head] ?? head;
  const view = VIEWS.includes(target) ? target : 'live';
  let arg = null;
  if (view === 'brain' && cut >= 0 && cut < h.length - 1) {
    try { arg = decodeURIComponent(h.slice(cut + 1)); } catch { arg = null; }
  }
  return { view, arg };
}

/** Wires the section links (navEl) and the sub-tab strip (subEl). Idempotent per nav element. */
export function initNav(navEl, subEl = null, doc = (typeof document !== 'undefined' ? document : null)) {
  if (!navEl) return { setActive() {} };
  if (navEl.__kulisNav) return navEl.__kulisNav;
  const sectionLinks = [...navEl.querySelectorAll('a[data-section]')];
  const groups = subEl ? [...subEl.querySelectorAll('[data-section]')] : [];
  const subLinks = subEl ? [...subEl.querySelectorAll('a[data-view]')] : [];

  function setActive(view) {
    const section = sectionOf(view);
    for (const a of sectionLinks) {
      const on = a.dataset.section === section;
      a.classList.toggle('on', on);
      if (on) { a.setAttribute('aria-current', 'page'); if (section !== 'brain') a.setAttribute('href', `#${view}`); } // remember the last view
      else a.removeAttribute('aria-current');
    }
    let shown = false;
    for (const g of groups) {
      const on = g.dataset.section === section && g.querySelectorAll('a[data-view]').length > 1;
      g.hidden = !on;
      if (on) shown = true;
    }
    if (subEl) subEl.hidden = !shown;
    for (const a of subLinks) {
      const on = a.dataset.view === view;
      a.classList.toggle('on', on);
      if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    }
  }

  const api = { setActive };
  navEl.__kulisNav = api;
  // Follow the URL on its own, so the bar stays right even if the router is slow or absent.
  const win = doc?.defaultView ?? (typeof window !== 'undefined' ? window : null);
  const sync = () => setActive(parseHash(win?.location?.hash).view);
  win?.addEventListener?.('hashchange', sync);
  if (win?.location) sync();
  return api;
}

// Self-start in the browser; initNav is idempotent, so an explicit call from the app is harmless.
if (typeof document !== 'undefined' && document.getElementById) initNav(document.getElementById('tabs'), document.getElementById('subtabs'), document);
