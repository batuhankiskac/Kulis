// views/nav.js - top-bar navigation: hash routing table, seven sections and the sub-tab strip under the bar.
// Invariants: read-only UI; labels via textContent; no HTML strings are ever built. Every view keeps its own
// deep link (#trends, #waste, ...); a section is only a presentation layer that groups those hash routes.
// The top bar shows one link per section (static, in index.html); the strip shows the views of the current section
// (hidden when the section has a single view). A section link remembers the last view opened in it.
// The router in app.js is the only caller of setActive().
import { REGISTRY } from './index.js';
import { elFor } from '../lib/dom.js';

export const VIEWS = REGISTRY.map((v) => v.id);

/** Section id -> its views in tab order; the first one is what the section link opens. */
export const SECTIONS = ['live', 'sessions', 'projects', 'usage', 'history', 'health', 'brain'].map((id) => ({
  id,
  views: REGISTRY.filter((v) => v.section === id).map((v) => v.id).sort((a, b) => (b === id) - (a === id)),
}));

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

/** Builds the page's empty view sections (in mainEl) and the sub-tab strip (in subEl) from the registry. */
export function mountViews(mainEl, subEl, doc = document) {
  const el = elFor(doc);
  for (const v of REGISTRY) {
    const section = el('section', 'view');
    section.setAttribute('id', `view-${v.id}`);
    section.hidden = true;
    mainEl.append(section);
  }
  for (const s of SECTIONS.filter((x) => x.views.length > 1)) {
    const group = el('div');
    group.setAttribute('data-section', s.id);
    group.hidden = true;
    for (const id of s.views) {
      const a = el('a', '', REGISTRY.find((v) => v.id === id).label);
      a.setAttribute('href', `#${id}`);
      a.setAttribute('data-view', id);
      group.append(a);
    }
    subEl.append(group);
  }
}

/** Wires the section links (navEl) and the sub-tab strip (subEl). */
export function initNav(navEl, subEl = null) {
  if (!navEl) return { setActive() {} };
  const sectionLinks = [...navEl.querySelectorAll('a[data-section]')];
  const groups = subEl ? [...subEl.querySelectorAll('[data-section]')] : [];
  const subLinks = subEl ? [...subEl.querySelectorAll('a[data-view]')] : [];

  return {
    setActive(view) {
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
    },
  };
}
