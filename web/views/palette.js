// views/palette.js - command palette overlay: navigation, actions, session/pin/vault-note search.
// Invariants (for the AI maintainer):
//  - Built inside the supplied root (#palette-root); no HTML-string injection, all text via textContent / el().
//  - A11y: role=dialog aria-modal, combobox input + listbox options, aria-activedescendant, focus trap,
//    Escape closes, arrows/Enter select, backdrop click closes, focus returns to the previously focused element.
//  - Keyboard handlers stop propagation so the drawer's document Escape handler cannot close behind the palette.
//  - Under Curtain: local pin notes and vault note results are never requested/rendered; a notice explains why.
//  - Pure catalog/filter helpers are exported for Node tests; the DOM layer only wires state and events.
import { el } from '../lib/charts.js';
import { clip, shortModel, hLabel } from '../lib/format.js';
import { attentionKind, needsUser } from '../lib/attention.js';

export const RESULT_LIMIT = 30;
export const PALETTE_VIEWS = [
  ['live', 'Live'],
  ['sessions', 'Sessions'],
  ['waiting', 'Waiting'],
  ['projects', 'Projects'],
  ['brain', 'Brain'],
  ['today', 'Today'],
  ['limits', 'Limits'],
  ['budget', 'Budget'],
  ['runs', 'Workflows'],
  ['stats', 'Stats'],
  ['models', 'Models'],
  ['heatmap', 'Activity'],
  ['records', 'Records'],
  ['health', 'Health'],
  ['tools', 'Tools'],
  ['tests', 'Tests'],
  ['waste', 'Waste'],
  ['trends', 'Trends'],
  ['commits', 'Commits'],
];

/** Navigation commands in palette order. */
export function viewCommands() {
  return PALETTE_VIEWS.map(([view, label]) => ({
    id: `view:${view}`,
    kind: 'command',
    action: 'navigate',
    label: `Go to ${label}`,
    view,
    hash: `#${view}`,
    keywords: `${label.toLowerCase()} ${view} view`,
  }));
}

/** Static commands (toggles + navigation); dynamic actions (waiting session) are added by buildResults. */
export function staticCommands({ isMac = false } = {}) {
  return [
    { id: 'action:curtain', kind: 'command', action: 'curtain', label: 'Toggle Curtain', keywords: 'curtain privacy hide mask anonymize' },
    { id: 'action:sound', kind: 'command', action: 'sound', label: 'Toggle Finish chime', keywords: `sound chime finish audio ${isMac ? 'cmd' : 'ctrl'}` },
    ...viewCommands(),
  ];
}

function sessionValues(sessions) {
  if (!sessions) return [];
  try {
    if (typeof sessions.values === 'function' && typeof sessions.get === 'function') return [...sessions.values()];
    if (Array.isArray(sessions)) return sessions;
    if (typeof sessions.values === 'function') return [...sessions.values()];
    if (typeof sessions[Symbol.iterator] === 'function') return [...sessions];
  } catch { /* malformed collection */ }
  return [];
}

function termsOf(query) {
  return String(query ?? '').trim().toLowerCase().slice(0, 200).split(/\s+/).filter(Boolean).slice(0, 8);
}

function matchesTerms(haystack, terms) {
  if (!terms.length) return true;
  const h = String(haystack ?? '').toLowerCase();
  return terms.every((t) => h.includes(t));
}

/** Display label for a session: title, project, short model, or id prefix. */
export function sessionLabel(s) {
  if (!s || typeof s !== 'object') return '';
  if (typeof s.title === 'string' && s.title) return clip(s.title, 120);
  if (typeof s.project === 'string' && s.project) return clip(s.project, 120);
  if (typeof s.model === 'string' && s.model) return clip(shortModel(s.model), 40);
  return typeof s.id === 'string' ? s.id.slice(0, 8) : '';
}

function sessionSub(s) {
  const bits = [];
  if (typeof s.project === 'string' && s.project) bits.push(clip(s.project, 60));
  if (typeof s.harness === 'string' && s.harness) bits.push(clip(hLabel(s.harness), 40));
  if (typeof s.model === 'string' && s.model) bits.push(clip(shortModel(s.model), 40));
  return bits.join(' · ');
}

function sessionKeyword(s) {
  return [s.title, s.project, s.harness, s.model, s.id].filter((v) => typeof v === 'string').join(' ').toLowerCase();
}

/** The oldest session currently needing the human (input/permission/stalled), or null. */
export function firstWaitingSession(sessions) {
  const list = sessionValues(sessions).filter((s) => s && typeof s === 'object' && needsUser(s));
  const waiting = list.filter((s) => ['input', 'permission', 'stalled'].includes(attentionKind(s)));
  if (!waiting.length) return null;
  const sinceOf = (s) => (typeof s.attention?.since === 'number' && Number.isFinite(s.attention.since) ? s.attention.since : Infinity);
  waiting.sort((a, b) => (sinceOf(a) - sinceOf(b)) || ((b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)));
  return waiting[0];
}

/** Sessions matching every query term across title/project/harness/model (and id); newest activity first. */
export function searchSessions(sessions, query, { limit = 12 } = {}) {
  const terms = termsOf(query);
  if (!terms.length) return [];
  const list = sessionValues(sessions)
    .filter((s) => s && typeof s === 'object' && typeof s.id === 'string' && matchesTerms(sessionKeyword(s), terms))
    .sort((a, b) => ((b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return list.slice(0, Math.max(0, limit));
}

/** Pinned sessions with their local notes; always empty while Curtain is on. */
export function pinResults(pins, sessions, query, { curtain = false, limit = 10 } = {}) {
  if (curtain || !pins || typeof pins.list !== 'function') return [];
  const terms = termsOf(query);
  let entries = [];
  try { entries = Array.isArray(pins.list()) ? pins.list() : []; } catch { entries = []; }
  const byId = new Map();
  for (const s of sessionValues(sessions)) if (s && typeof s === 'object' && typeof s.id === 'string') byId.set(s.id, s);
  const out = [];
  for (const entry of entries) {
    if (!entry || typeof entry.id !== 'string' || !entry.id) continue;
    const s = byId.get(entry.id) || null;
    const label = s ? sessionLabel(s) : entry.id.slice(0, 8);
    const note = typeof entry.note === 'string' ? entry.note : '';
    const haystack = [label, note, s ? sessionKeyword(s) : entry.id].join(' ').toLowerCase();
    if (!matchesTerms(haystack, terms)) continue;
    const subBits = [];
    const meta = s ? sessionSub(s) : '';
    if (meta) subBits.push(meta);
    if (note) subBits.push(clip(note.replace(/\s+/g, ' ').trim(), 80));
    out.push({
      id: `pin:${entry.id}`,
      kind: 'pin',
      action: 'pin',
      sessionId: entry.id,
      label,
      sub: subBits.join(' — '),
      note: clip(note, 200),
      keywords: haystack,
    });
    if (out.length >= limit) break;
  }
  return out;
}

/** Vault search hits -> palette note results (bounded; snippets clipped). */
export function noteResults(payload, query = '', { limit = 8 } = {}) {
  const rows = payload && Array.isArray(payload.results) ? payload.results : [];
  const terms = termsOf(query);
  const out = [];
  for (const r of rows) {
    if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !r.id) continue;
    const label = typeof r.t === 'string' && r.t ? clip(r.t, 120) : clip(r.id.split('/').pop() || r.id, 120);
    const snippet = typeof r.snippet === 'string' ? clip(r.snippet.replace(/\s+/g, ' ').trim(), 140) : '';
    if (!matchesTerms(`${label} ${snippet} ${r.id}`, terms)) continue;
    out.push({
      id: `note:${r.id}`,
      kind: 'note',
      action: 'note',
      path: r.id,
      label,
      sub: snippet,
      keywords: `${label} ${snippet} ${r.id}`.toLowerCase(),
    });
    if (out.length >= limit) break;
  }
  return out;
}

/** Filter the static command catalog by query terms. */
export function filterCommands(commands, query) {
  const terms = termsOf(query);
  return (Array.isArray(commands) ? commands : []).filter((c) => c && typeof c === 'object'
    && matchesTerms(`${c.label ?? ''} ${c.keywords ?? ''} ${c.view ?? ''}`, terms));
}

/** Pure result assembly. Order: commands, pinned sessions, session matches, vault note hits; capped. */
export function buildResults({
  query = '',
  sessions = null,
  pins = null,
  curtain = false,
  isMac = false,
  noteHits = [],
  limit = RESULT_LIMIT,
} = {}) {
  const q = String(query ?? '').trim().slice(0, 200);
  const terms = termsOf(q);
  const commands = filterCommands(staticCommands({ isMac }), q);
  const waiting = firstWaitingSession(sessions);
  if (waiting) {
    const cmd = {
      id: 'action:waiting',
      kind: 'command',
      action: 'waiting',
      sessionId: waiting.id,
      label: 'Open first waiting session',
      sub: sessionLabel(waiting),
      keywords: 'waiting attention permission input stalled reply approval',
    };
    if (matchesTerms(`${cmd.label} ${cmd.keywords} ${cmd.sub ?? ''}`, terms)) commands.splice(2, 0, cmd);
  }
  const pinned = pinResults(pins, sessions, q, { curtain });
  const pinnedIds = new Set(pinned.map((p) => p.sessionId));
  const sessionItems = terms.length
    ? searchSessions(sessions, q, { limit: 12 })
      .filter((s) => !pinnedIds.has(s.id))
      .map((s) => ({
        id: `session:${s.id}`,
        kind: 'session',
        action: 'session',
        sessionId: s.id,
        label: sessionLabel(s),
        sub: sessionSub(s),
        keywords: sessionKeyword(s),
      }))
    : [];
  const notes = curtain ? [] : noteResults({ results: noteHits }, q);
  const items = [...commands, ...pinned, ...sessionItems, ...notes].slice(0, Math.max(0, limit));
  return {
    query: q,
    items,
    notice: curtain ? 'Local notes and vault note results are hidden while Curtain is on.' : '',
  };
}

const KINDS = { command: 'command', session: 'session', pin: 'pin', note: 'note' };

export function createPalette({
  root,
  getSessions = () => new Map(),
  pins = null,
  fetchJson = null,
  navigate = null,
  openSession = null,
  toggleCurtain = null,
  toggleSound = null,
  isCurtainActive = () => false,
  isMac = false,
  doc = null,
  noteDebounceMs = 180,
} = {}) {
  const d = doc ?? root?.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
  let opened = false;
  let query = '';
  let active = 0;
  let items = [];
  let rows = [];
  let prevFocus = null;
  let noteHits = [];
  let noteTimer = 0;
  let noteGen = 0;

  const overlay = el('div', 'palette-overlay palette-backdrop');
  overlay.hidden = true;
  overlay.setAttribute('role', 'presentation');
  const dialog = el('div', 'palette palette-dialog');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-label', 'Command palette');
  const input = el('input', 'palette-input');
  input.type = 'search';
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-expanded', 'false');
  input.setAttribute('aria-controls', 'palette-list');
  input.setAttribute('aria-label', 'Search commands, sessions and notes');
  input.setAttribute('placeholder', 'Type a command, session, or note…');
  input.setAttribute('autocomplete', 'off');
  input.setAttribute('spellcheck', 'false');
  input.setAttribute('maxlength', '200');
  const notice = el('div', 'palette-notice');
  notice.hidden = true;
  const list = el('div', 'palette-list');
  list.id = 'palette-list';
  list.setAttribute('id', 'palette-list');
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'Palette results');
  const foot = el('div', 'palette-foot');
  foot.append(
    el('span', 'palette-hint', '↑↓ navigate'),
    el('span', 'palette-hint', 'Enter select'),
    el('span', 'palette-hint', 'Esc close'),
    el('span', 'palette-brand', isMac ? '⌘K' : 'Ctrl K'),
  );
  dialog.append(input, notice, list, foot);
  overlay.append(dialog);
  if (root) {
    if (typeof root.replaceChildren === 'function') root.replaceChildren(overlay);
    else if (typeof root.append === 'function') root.append(overlay);
  }

  const curtainOn = () => {
    try { return typeof isCurtainActive === 'function' ? !!isCurtainActive() : false; }
    catch { return true; } // fail closed for local notes / vault results
  };

  function focusInput() {
    try { input.focus({ preventScroll: true }); } catch { try { input.focus?.(); } catch { /* focus is a courtesy */ } }
  }

  function currentSessions() {
    try { return typeof getSessions === 'function' ? getSessions() : getSessions; } catch { return new Map(); }
  }

  function paintActive() {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const on = i === active;
      row.classList.toggle('active', on);
      row.setAttribute('aria-selected', String(on));
    }
    if (items.length) input.setAttribute('aria-activedescendant', `palette-opt-${active}`);
    else input.setAttribute('aria-activedescendant', '');
    try { rows[active]?.scrollIntoView?.({ block: 'nearest' }); } catch { /* optional */ }
  }

  function render() {
    const curtain = curtainOn();
    if (curtain) { noteHits = []; if (noteTimer) { clearTimeout(noteTimer); noteTimer = 0; } noteGen++; }
    const res = buildResults({ query, sessions: currentSessions(), pins, curtain, isMac, noteHits });
    items = res.items;
    if (active >= items.length) active = Math.max(0, items.length - 1);
    if (active < 0) active = 0;
    notice.hidden = !res.notice;
    notice.textContent = res.notice || '';
    list.replaceChildren();
    rows = [];
    if (!items.length) {
      const empty = el('div', 'palette-empty', query ? 'No matches.' : 'No commands.');
      empty.setAttribute('role', 'option');
      empty.setAttribute('aria-disabled', 'true');
      list.append(empty);
    } else {
      items.forEach((it, i) => {
        const row = el('div', `palette-item kind-${KINDS[it.kind] ?? 'command'}${i === active ? ' active' : ''}`);
        row.id = `palette-opt-${i}`;
        row.setAttribute('id', row.id);
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', String(i === active));
        row.append(el('span', 'palette-label', clip(it.label ?? '', 120)));
        if (it.sub) row.append(el('span', 'palette-sub', clip(it.sub, 180)));
        row.append(el('span', 'palette-kind', KINDS[it.kind] ?? 'command'));
        row._item = it;
        row.addEventListener('click', () => runItem(it));
        row.addEventListener('mousemove', () => { if (active !== i) { active = i; paintActive(); } });
        rows.push(row);
        list.append(row);
      });
    }
    paintActive();
    input.setAttribute('aria-expanded', 'true');
  }

  function scheduleNoteSearch() {
    if (noteTimer) { clearTimeout(noteTimer); noteTimer = 0; }
    const q = String(query ?? '').trim().slice(0, 200);
    if (curtainOn() || q.length < 2 || typeof fetchJson !== 'function') {
      noteGen++;
      if (noteHits.length) { noteHits = []; render(); }
      return;
    }
    noteTimer = setTimeout(() => { noteTimer = 0; runNoteSearch(q); }, noteDebounceMs);
    if (noteTimer && typeof noteTimer.unref === 'function') noteTimer.unref();
  }

  async function runNoteSearch(q) {
    const my = ++noteGen;
    if (!opened || curtainOn()) return;
    let payload = null;
    try { payload = await fetchJson(`/api/vault/search?q=${encodeURIComponent(q)}&limit=5`); } catch { payload = null; }
    if (my !== noteGen || !opened || curtainOn()) return;
    if (String(query ?? '').trim().slice(0, 200) !== q) return;
    noteHits = payload && Array.isArray(payload.results) ? payload.results.slice(0, 8) : [];
    render();
  }

  function setHash(hash) {
    try { if (typeof location !== 'undefined' && location) location.hash = hash; } catch { /* no router in tests */ }
  }

  function runItem(it) {
    if (!it) return;
    close();
    try {
      if (it.action === 'navigate') {
        if (typeof navigate === 'function') navigate(it.hash);
        else setHash(it.hash);
      } else if (it.action === 'curtain') {
        if (typeof toggleCurtain === 'function') toggleCurtain();
      } else if (it.action === 'sound') {
        if (typeof toggleSound === 'function') toggleSound();
      } else if (it.action === 'session' || it.action === 'pin' || it.action === 'waiting') {
        if (it.sessionId && typeof openSession === 'function') openSession(it.sessionId);
      } else if (it.action === 'note') {
        const hash = '#brain/' + encodeURIComponent(String(it.path ?? ''));
        if (typeof navigate === 'function') navigate(hash);
        else setHash(hash);
      }
    } catch { /* an action failure must not leave the palette open */ }
  }

  function onInputKey(ev) {
    if (!opened) return;
    const key = ev?.key;
    if (key === 'Escape') {
      ev.preventDefault?.(); ev.stopPropagation?.();
      close();
      return;
    }
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      ev.preventDefault?.(); ev.stopPropagation?.();
      if (items.length) {
        active = key === 'ArrowDown' ? (active + 1) % items.length : (active - 1 + items.length) % items.length;
        paintActive();
      }
      return;
    }
    if (key === 'Enter') {
      ev.preventDefault?.(); ev.stopPropagation?.();
      if (items[active]) runItem(items[active]);
      return;
    }
    if (key === 'Tab') {
      // Trap focus on the combobox while the modal palette is open.
      ev.preventDefault?.(); ev.stopPropagation?.();
      focusInput();
    }
  }

  function onDocKey(ev) {
    if (!opened) return;
    // If the event is inside the palette, the input/overlay/root handler owns it (and stops propagation).
    try { if (ev?.target && overlay.contains?.(ev.target)) return; } catch { /* no DOM containment */ }
    // Capture-phase fallback when focus escaped the palette: close/trap before the drawer's bubble Escape handler.
    if (ev?.key === 'Escape') { ev.preventDefault?.(); ev.stopPropagation?.(); ev.stopImmediatePropagation?.(); close(); }
    else if (ev?.key === 'Tab') { ev.preventDefault?.(); ev.stopPropagation?.(); ev.stopImmediatePropagation?.(); focusInput(); }
  }

  input.addEventListener('keydown', onInputKey);
  overlay.addEventListener('keydown', onInputKey);
  try { root?.addEventListener?.('keydown', onInputKey); } catch { /* optional root binding */ }
  overlay.addEventListener('click', (ev) => { if (!ev || ev.target === overlay || ev.target == null) close(); });
  input.addEventListener('input', () => {
    query = String(input.value ?? '').slice(0, 200);
    active = 0;
    render();
    scheduleNoteSearch();
  });
  try { d?.addEventListener?.('keydown', onDocKey, true); } catch { /* no document: keyboard is inert */ }

  function open() {
    if (opened) return;
    opened = true;
    try { prevFocus = d?.activeElement ?? null; } catch { prevFocus = null; }
    query = '';
    input.value = '';
    active = 0;
    items = [];
    rows = [];
    noteHits = [];
    noteGen++;
    if (noteTimer) { clearTimeout(noteTimer); noteTimer = 0; }
    overlay.hidden = false;
    render();
    focusInput();
  }

  function close({ restore = true } = {}) {
    if (!opened) return;
    opened = false;
    if (noteTimer) { clearTimeout(noteTimer); noteTimer = 0; }
    noteGen++;
    noteHits = [];
    overlay.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    input.setAttribute('aria-activedescendant', '');
    let target = prevFocus;
    prevFocus = null;
    if (restore && target && target.isConnected === false) {
      // A live drawer re-render can replace the previously focused control while the palette is open.
      try {
        const openDrawer = d?.querySelector?.('#drawer[aria-hidden="false"]');
        target = openDrawer?.querySelector?.('button, [href], input, textarea, [tabindex]') ?? null;
      } catch { target = null; }
    }
    if (restore && target && typeof target.focus === 'function') {
      try { target.focus({ preventScroll: true }); } catch { /* element may be gone */ }
    }
  }

  return {
    open,
    close,
    toggle() { if (opened) close(); else open(); },
    isOpen() { return opened; },
    /** Exposed for tests/debugging: current pure result set (no DOM rebuild). */
    _results() { return buildResults({ query, sessions: currentSessions(), pins, curtain: curtainOn(), isMac, noteHits }); },
    _el: { overlay, dialog, input, list, notice },
  };
}
