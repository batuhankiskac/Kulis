// app.js - browser entry: SSE client, state, router, KPI strip, burn-rate KPIs.
//
// Invariants (for the AI maintainer):
//  - Read-only dashboard: the only network calls are same-origin GETs to /api/* (EventSource
//    for /api/events, fetch for /api/stats and /api/pricing). No external origins, no telemetry.
//  - State is replaced wholesale on every SSE 'hello' (reconnects resend a fresh snapshot;
//    there is no resume), and patched per session id on 'patch'.
//  - Rendering is throttled: the score updates on change, DOM views repaint at most
//    every RENDER_MS and only when visible. Animation pauses when the tab is hidden.
import { createScore } from './views/score.js';
import { createSessionsView, createDrawer } from './views/sessions.js';
import { createStatsView, tokensOf, apiOf, billedOf, unpricedOf } from './views/stats.js';
import { createRecordsView } from './views/records.js';
import { createModelsView } from './views/models.js';
import { createHeatmapView } from './views/heatmap.js';
import { createHealthView } from './views/health.js';
import { createLimitsView } from './views/limits.js';
import { createProjectsView } from './views/projects.js';
import { createBrainView } from './views/brain.js';
import { createRunsView } from './views/runs.js';
import { createBudgetView } from './views/budget.js';
import { createWaitingView } from './views/waiting.js';
import { createTodayView } from './views/today.js';
import { createToolsView } from './views/tools.js';
import { createTestsView } from './views/tests.js';
import { createWasteView } from './views/waste.js';
import { createTrendsView } from './views/trends.js';
import { createCommitsView } from './views/commits.js';
import { createPalette } from './views/palette.js';
import { createPinStore } from './lib/pins.js';
import { createCurtain } from './lib/curtain.js';
import { parseHash, initNav } from './lib/nav.js';
import { countNeedingUser } from './lib/attention.js';
import { mostUrgent, fmtReset, fullestWindow, topIndicator, roundPct } from './lib/limits.js';
import { highlight, debounce, KIND_LABEL } from './lib/search.js';
import { initToasts, toast } from './lib/toast.js';
import { createSound } from './lib/sound.js';
import { fmtUsd, fmtTokens, fmtAgo, hLabel, learnHarnesses, liveDecodeTps } from './lib/format.js';
import { updateNotice } from './lib/update.js';
import { el } from './lib/dom.js';

const RENDER_MS = 700;
const $ = (id) => document.getElementById(id);

const state = { sessions: new Map(), stats: null, health: null, providers: null, models30: null, pricing: null, providerStatus: null, limits: null, limitsLoaded: false, demo: false, connected: false };
let view = 'live';
const uiStorage = (() => { try { return window.localStorage; } catch { return null; } })();
const curtain = createCurtain({ storage: uiStorage });
const pins = createPinStore(uiStorage);
const sound = createSound(uiStorage);
const isCurtainActive = () => curtain.active();
let pendingOpen = null;

// ---- views ------------------------------------------------------------------------------------
initToasts($('toasts'));
const drawer = createDrawer($('drawer'), {
  getSession: (id) => state.sessions.get(id),
  select: (id) => drawer.open(id),
  maskDetail: (d) => (curtain.active() ? curtain.maskDetail(d) : d),
  pins,
  isCurtainActive,
});
const select = (id) => drawer.open(id);
const score = createScore({ canvas: $('score'), tip: $('score-tip'), bar: $('score-bar'), fetchJson: getJson, onSelect: select });
// The live view is the Score only; it animates just while its view is showing.
function applyLive() {
  if (view === 'live') { score.resize(); score.start(); } else score.stop();
}

const views = {
  today: createTodayView($('view-today'), { fetchJson: getJson, select }),
  sessions: createSessionsView($('view-sessions'), { select, getSessions: () => state.sessions, pins }),
  waiting: createWaitingView($('view-waiting'), { fetchJson: getJson, select }),
  projects: createProjectsView($('view-projects'), { fetchJson: getJson }),
  limits: createLimitsView($('view-limits')),
  budget: createBudgetView($('view-budget'), { fetchJson: getJson }),
  runs: createRunsView($('view-runs'), { fetchJson: getJson, select }),
  tools: createToolsView($('view-tools'), { fetchJson: getJson }),
  tests: createTestsView($('view-tests'), { fetchJson: getJson }),
  waste: createWasteView($('view-waste'), { fetchJson: getJson }),
  trends: createTrendsView($('trends-part'), { fetchJson: getJson }),
  commits: createCommitsView($('view-commits'), { fetchJson: getJson, select }),
  stats: createStatsView($('stats-part'), { fetchJson: getJson }),
  heatmap: createHeatmapView($('heatmap-part'), { fetchJson: getJson }),
  models: createModelsView($('view-models'), { fetchJson: getJson, fetchStatus: () => getJson('/api/provider-status') }),
  records: createRecordsView($('records-part')),
  health: createHealthView($('view-health')),
  brain: createBrainView($('view-brain'), { fetchJson: getJson, navigate: (h) => { location.hash = h; }, onSession: select, storage: uiStorage }),
};
const nav = initNav($('tabs'), $('subtabs'));

// ---- burn rate (client-side: per-session deltas, summed over the last 30 s) -----------------------
// Invariant: only growth of a session that was already known one second ago counts. A session seen for the
// first time contributes nothing, and finished sessions never count, so the startup backfill of history
// (hundreds of old sessions arriving at once) cannot show up as a huge "burn per minute".
const BURN_WINDOW_MS = 30000;
const samples = []; // {t, api, billed, tok}: increments since the previous sample
const prevCost = new Map(); // session id -> {api, billed, tok}
function sampleBurn() {
  const t = Date.now();
  let api = 0, billed = 0, tok = 0;
  const seen = new Set();
  for (const s of state.sessions.values()) {
    if (s.status === 'finished') continue;
    seen.add(s.id);
    const cur = { api: s.cost?.apiEquivalentUsd ?? 0, billed: s.cost?.billedUsd ?? 0, tok: (s.tokens?.in ?? 0) + (s.tokens?.out ?? 0) };
    const was = prevCost.get(s.id);
    if (was) { api += Math.max(0, cur.api - was.api); billed += Math.max(0, cur.billed - was.billed); tok += Math.max(0, cur.tok - was.tok); }
    prevCost.set(s.id, cur);
  }
  for (const id of prevCost.keys()) if (!seen.has(id)) prevCost.delete(id);
  samples.push({ t, api, billed, tok });
  while (samples.length && t - samples[0].t > BURN_WINDOW_MS) samples.shift();
}
function burn() {
  if (samples.length < 2) return { api: 0, billed: 0, tps: 0 };
  const dt = Math.max(2, (samples[samples.length - 1].t - samples[0].t) / 1000);
  let api = 0, billed = 0, tok = 0;
  for (const x of samples.slice(1)) { api += x.api; billed += x.billed; tok += x.tok; } // samples[0] opens the window
  return { api: (api / dt) * 60, billed: (billed / dt) * 60, tps: tok / dt };
}

// ---- KPI strip -------------------------------------------------------------------------
const kpiEls = {};
function kpi(id, label) {
  const link = id === 'limit' || id === 'wait';
  const d = el(link ? 'a' : 'div', 'kpi');
  if (id === 'limit') { d.href = '#limits'; d.hidden = true; }
  if (id === 'wait') { d.href = '#waiting'; d.title = 'Waiting room: sessions waiting on you'; }
  const l = el('label', '', label); const b = el('b', '', '-'); const s = el('small', '', '');
  d.append(l, b, s); $('kpis').append(d); kpiEls[id] = { d, b, s };
}
for (const [id, l] of [['run', 'Playing now'], ['wait', 'Waiting on you'], ['burn', 'Burn / min'], ['tps', 'Tokens / sec'], ['tok', 'Tokens today'], ['cost', 'Today'], ['limit', 'Closest limit']]) kpi(id, l);

function renderKpis() {
  let running = 0, total = 0;
  for (const s of state.sessions.values()) { total++; if (s.status === 'running') running++; }
  const waiting = countNeedingUser(state.sessions);
  const b = burn();
  const decode = liveDecodeTps(state.sessions); // measured decode speed beats the token-delta estimate when any running session reports it
  const today = state.stats?.windows?.today;
  kpiEls.run.b.textContent = String(running); kpiEls.run.s.textContent = `${total} sessions known`; kpiEls.run.d.classList.toggle('live-k', running > 0);
  const badge = $('wait-badge'); badge.hidden = waiting === 0; badge.textContent = waiting ? String(waiting) : ''; badge.title = waiting ? `${waiting} waiting on you` : '';
  kpiEls.wait.b.textContent = String(waiting); kpiEls.wait.s.textContent = waiting ? 'need a reply or approval' : 'nothing is waiting'; kpiEls.wait.d.classList.toggle('needs-k', waiting > 0);
  renderLimitKpi(); renderTopLimit(); renderUpdate();
  kpiEls.burn.b.textContent = fmtUsd(b.api); kpiEls.burn.s.textContent = `API-equiv. · billed ${fmtUsd(b.billed)}/min`;
  kpiEls.tps.b.textContent = fmtTokens(Math.round(decode ?? b.tps)); kpiEls.tps.s.textContent = decode !== null ? 'decode tok/s, measured' : 'in + out, last 30 s';
  kpiEls.tok.b.textContent = today ? fmtTokens(tokensOf(today)) : '-'; kpiEls.tok.s.textContent = 'all harnesses';
  kpiEls.cost.b.textContent = today ? (unpricedOf(today) ? 'unpriced' : fmtUsd(apiOf(today))) : '-'; kpiEls.cost.s.textContent = today ? `API-equiv. · billed ${fmtUsd(billedOf(today))}` : '';
}

// The closest limit, compactly, where the eyes already are. Hidden when no provider reports a reading.
function renderLimitKpi() {
  const u = mostUrgent(state.limits);
  const k = kpiEls.limit;
  k.d.hidden = !u;
  if (!u) return;
  const now = Date.now();
  k.b.textContent = `${u.window.estimated ? '~' : ''}${roundPct(u.pct)}%`;
  k.s.textContent = `${u.provider.label ?? u.provider.id} ${u.window.label ?? ''} · ${fmtReset(u.window.resetsAt, now)}`;
  k.d.className = `kpi lim-k lv-${u.level}`;
}

// "Update vX.Y.Z" link: shown only when the server reports a newer release (state.health.update, set via SSE health).
function renderUpdate() {
  const a = $('top-update');
  const n = updateNotice(state.health);
  a.hidden = !n.show;
  if (!n.show) { a.removeAttribute('href'); return; }
  a.textContent = n.text;
  a.href = n.href;
}

// Compact limit gauge in the top bar, on every view: the fullest window, amber from 80%, red from 95%.
// Hidden when no provider reports a reading. Same data as the KPI above, just always in sight.
function renderTopLimit() {
  const a = $('top-limit');
  const best = fullestWindow(state.limits);
  a.hidden = !best;
  if (!best) return;
  const ind = topIndicator(state.limits);
  const w = best.item;
  $('top-limit-pct').textContent = `${w.estimated ? '~' : ''}${roundPct(ind.pct)}%`;
  $('top-limit-text').textContent = String(w.label ?? '').replace(/\s*·\s*/, ' ');
  a.className = `top-limit lvl-${ind.level}`;
  a.title = `Closest limit: ${w.label ?? ''} at ${roundPct(ind.pct)}%${w.estimated ? ' (estimated)' : ''} · ${fmtReset(w.resetsAt, Date.now())}`;
}

// ---- rendering ----------------------------------------------------------------------------------------
let dirtyViews = true, lastRender = 0, timer = 0;
function scheduleRender() {
  dirtyViews = true;
  if (timer) return;
  const wait = Math.max(0, RENDER_MS - (performance.now() - lastRender));
  timer = setTimeout(() => { timer = 0; renderNow(); }, wait);
}
function renderNow() {
  lastRender = performance.now();
  if (!dirtyViews) return;
  dirtyViews = false;
  renderKpis();
  if (view === 'today') views.today.update();
  else if (view === 'sessions') views.sessions.update();
  else if (view === 'waiting') views.waiting.update();
  else if (view === 'projects') views.projects.update();
  else if (view === 'limits') views.limits.update({ limits: state.limits, loaded: state.limitsLoaded, health: state.health });
  else if (view === 'budget') views.budget.update();
  else if (view === 'runs') views.runs.update();
  else if (view === 'tools') views.tools.update();
  else if (view === 'tests') views.tests.update();
  else if (view === 'waste') views.waste.update();
  else if (view === 'trends') { views.trends.update(); views.stats.update(state.stats, state.models30); }
  else if (view === 'commits') views.commits.update();
  else if (view === 'models') views.models.update();
  else if (view === 'heatmap') { views.heatmap.update(); views.records.update(state.stats); }
  else if (view === 'health') views.health.update({ health: state.health, pricing: state.pricing, providers: state.providers, status: state.providerStatus });
  if (pendingOpen && state.sessions.has(pendingOpen)) { const id = pendingOpen; pendingOpen = null; select(id); }
  drawer.update();
}

function route() {
  const parsed = parseHash(location.hash || '#live');
  view = parsed.view;
  nav.setActive(view);
  for (const s of document.querySelectorAll('.view')) s.hidden = s.id !== `view-${view}`;
  $('kpis').hidden = view !== 'live'; // the totals strip belongs to the live view; other views carry their own figures
  applyLive();
  if (view === 'health') refreshProviders();
  if (view === 'trends') refreshModels30();
  for (const name of ['models', 'heatmap', 'projects', 'runs', 'budget', 'waiting', 'today', 'tools', 'tests', 'waste', 'trends', 'commits']) {
    if (view === name) views[name].show?.(); else views[name].hide?.();
  }
  // Composed sections: the second part shows and hides with its host view (each part keeps its own lifecycle).
  if (view === 'trends') views.stats.show?.(); else views.stats.hide?.();
  if (view === 'brain') views.brain.show(parsed.arg); else views.brain.hide();
  dirtyViews = true; renderNow();
}
window.addEventListener('hashchange', route);

// ---- data --------------------------------------------------------------------------------------------
/** Curtain mode masks identifiable names/paths at the fetch boundary, so no raw name reaches the DOM. */
function maskResponse(path, data) {
  if (!curtain.active() || !data || typeof data !== 'object') return data;
  const p = String(path).split('?')[0];
  if (p === '/api/stats') return curtain.maskStats(data);
  if (p === '/api/projects') return curtain.maskProjects(data);
  if (p === '/api/activity') return curtain.maskActivity(data);
  if (p === '/api/hotspots') return curtain.maskHotspots(data);
  if (p === '/api/waiting') return curtain.maskWaiting(data);
  if (p === '/api/budget') return curtain.maskBudget(data);
  if (p === '/api/runs') return curtain.maskRuns(data);
  if (p === '/api/tools') return curtain.maskTools(data);
  if (p === '/api/tests') return curtain.maskTests(data);
  if (p === '/api/waste') return curtain.maskWaste(data);
  if (p === '/api/today') return curtain.maskToday(data);
  if (p === '/api/commits') return curtain.maskCommits(data);
  if (p === '/api/archive') {
    const list = Array.isArray(data.sessions) ? data.sessions : [];
    return {
      ...data,
      sessions: list.map((s) => {
        if (!s || typeof s !== 'object' || !s.project) return s;
        const m = curtain.maskProjects({ projects: [{ name: s.project }] });
        return { ...s, project: m?.projects?.[0]?.name ?? s.project };
      }),
    };
  }
  return data;
}
async function getJson(path) {
  try {
    const r = await fetch(path, { headers: { Accept: 'application/json' } });
    if (!r.ok) return null;
    return maskResponse(path, await r.json());
  } catch { return null; }
}
// An SSE frame that lands while a fetch is in flight is newer than that fetch's answer: the answer must not win.
let statsGen = 0, limitsGen = 0;
async function refreshStats() { const g = statsGen; const s = await getJson('/api/stats'); if (s && g === statsGen) { state.stats = s; scheduleRender(); } }
// One-shot (route entry / SSE connect), never on a timer: feeds the cache-savings line of the stats view.
async function refreshModels30() { const m = await getJson('/api/models?window=30d'); if (m) { state.models30 = m; scheduleRender(); } }
async function refreshProviders() {
  const h = await getJson('/api/health'); if (h && Array.isArray(h.providerHealth)) { state.providers = h.providerHealth; scheduleRender(); }
  const st = await getJson('/api/provider-status'); if (st && typeof st === 'object') { state.providerStatus = st; scheduleRender(); } // best-effort: absent on older servers
}
async function refreshLimits() { const g = limitsGen; const l = await getJson('/api/limits'); state.limitsLoaded = true; if (l && Array.isArray(l.providers) && g === limitsGen) state.limits = l; scheduleRender(); }
async function refreshPricing() { const p = await getJson('/api/pricing'); if (p) { state.pricing = p; scheduleRender(); } }

function setLive(on) {
  state.connected = on;
  const live = $('live'); live.classList.toggle('on', on); live.classList.toggle('off', !on);
  const p = state.health?.progress;
  $('live-text').textContent = !on ? 'reconnecting' : p != null && p < 1 ? `indexing ${Math.min(99, Math.floor(p * 100))}%` : 'live';
}

function connect() {
  const es = new EventSource('/api/events');
  es.onopen = () => setLive(true);
  // EventSource retries by itself after a dropped connection (next 'hello' resyncs everything), but gives up for
  // good (CLOSED) when the server answers with an HTTP error, e.g. while it restarts: reconnect then by hand.
  es.onerror = () => {
    setLive(false);
    if (es.readyState === EventSource.CLOSED) { es.close(); setTimeout(connect, 3000); }
  };
  es.onmessage = (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (!m || m.v !== 1) return;
    const d = m.data;
    switch (m.type) {
      case 'hello':
        // A (re)connect snapshot carries whatever accrued while disconnected: re-baseline the burn meter, or that
        // whole gap would count as growth inside one 30 s window.
        prevCost.clear(); samples.length = 0;
        state.sessions = new Map((d.snapshot?.sessions ?? []).map((s) => [s.id, curtain.active() ? curtain.maskSession(s) : s]));
        state.health = d.snapshot?.health ?? state.health; if (d.snapshot?.health) state.health.receivedAt = Date.now(); learnHarnesses(state.health?.adapters);
        state.demo = !!d.snapshot?.demo;
        document.title = state.demo ? 'Kulis - backstage (demo)' : 'Kulis - backstage';
        score.setSessions(state.sessions, { reset: true });
        views.brain.resync?.();
        refreshStats(); refreshPricing(); refreshLimits(); refreshModels30(); setLive(true);
        break;
      case 'patch': {
        const all = d.sessions ?? [];
        // Tombstones ({id, removed:true}): a pending start that got its transcript, or a session found to be hidden.
        for (const s of all) if (s && s.removed === true) state.sessions.delete(s.id);
        const list = all.filter((s) => s && s.removed !== true);
        const shown = curtain.active() ? list.map((s) => curtain.maskSession(s)) : list;
        for (const s of shown) state.sessions.set(s.id, s);
        score.setSessions(state.sessions); score.noteChanged(shown);
        break;
      }
      case 'stats': statsGen++; state.stats = curtain.active() ? curtain.maskStats(d) : d; break;
      case 'health': state.health = d; if (d && typeof d === 'object') d.receivedAt = Date.now(); learnHarnesses(d?.adapters); setLive(state.connected); if (view === 'health') { refreshPricing(); refreshProviders(); } break;
      case 'limits': if (d && Array.isArray(d.providers)) { limitsGen++; state.limits = d; state.limitsLoaded = true; } break;
      // Every frame is an unnamed SSE message with its type inside; the Brain view refetches on its own.
      case 'vault': views.brain.onVaultEvent(d); return;
      case 'notify': {
        const masked = curtain.active() ? curtain.maskToast(d) : d;
        const onOpen = d && state.sessions.has(d.id) ? () => select(d.id) : null;
        toast(masked, onOpen ? { onClick: onOpen } : undefined);
        if (d?.kind !== 'stalled') sound.chime();
        break;
      }
      default: return;
    }
    scheduleRender();
  };
}

// ---- session search (top bar) -----------------------------------------------------------------------------
// Server-side full-text search over the transcripts the adapters already read (GET /api/search?q=, redacted there).
// Snippets reach the DOM only through highlight(), which escapes everything; a click opens the session drawer.
const searchEl = $('search'), resultsEl = $('search-results');
let searchGen = 0;
const closeResults = () => { resultsEl.hidden = true; resultsEl.replaceChildren(); };
function paintResults(d, q) {
  resultsEl.replaceChildren();
  if (!d || !Array.isArray(d.results)) { resultsEl.append(el('div', 'search-none', 'Search is not available on this server.')); resultsEl.hidden = false; return; }
  if (!d.results.length) { resultsEl.append(el('div', 'search-none', `No matches for “${q}”.`)); resultsEl.hidden = false; return; }
  const now = Date.now();
  for (const r of d.results.slice(0, 50)) {
    const b = el('button', 'search-hit'); b.type = 'button'; b.setAttribute('role', 'option');
    const meta = el('span', 'search-meta');
    meta.append(el('b', '', hLabel(r.harness)), el('span', '', KIND_LABEL[r.kind] ?? String(r.kind ?? '')), el('span', '', r.project ?? ''), el('small', '', Number.isFinite(r.ts) ? fmtAgo(r.ts, now) : ''));
    const snip = el('span', 'search-snip'); snip.innerHTML = highlight(r.snippet, r.ranges); // escaped by highlight()
    b.append(meta, snip);
    b.addEventListener('click', () => { closeResults(); select(r.sid); });
    resultsEl.append(b);
  }
  if (d.truncated) resultsEl.append(el('div', 'search-none', 'More matches exist: refine the query.'));
  resultsEl.hidden = false;
}
const runSearch = debounce(async () => {
  if (curtain.active()) { closeResults(); return; }
  const q = searchEl.value.trim();
  const my = ++searchGen;
  if (q.length < 2) { closeResults(); return; }
  const d = await getJson(`/api/search?q=${encodeURIComponent(q.slice(0, 200))}`);
  if (my === searchGen) paintResults(d, q);
}, 250);
searchEl.addEventListener('input', runSearch);
searchEl.addEventListener('keydown', (e) => { if (e.key === 'Escape') { searchEl.value = ''; searchGen++; closeResults(); searchEl.blur(); } if (e.key === 'ArrowDown') resultsEl.querySelector('.search-hit')?.focus(); });
resultsEl.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { closeResults(); searchEl.focus(); }
  const hits = [...resultsEl.querySelectorAll('.search-hit')], i = hits.indexOf(document.activeElement);
  if (e.key === 'ArrowDown' && i >= 0) { e.preventDefault(); hits[Math.min(hits.length - 1, i + 1)]?.focus(); }
  if (e.key === 'ArrowUp' && i >= 0) { e.preventDefault(); (i === 0 ? searchEl : hits[i - 1]).focus(); }
});
document.addEventListener('click', (e) => { if (!$('search-box').contains(e.target)) closeResults(); });

// ---- sound toggle ---------------------------------------------------------------------------------------
const soundBtn = $('sound-btn');
function paintSound() { const on = sound.enabled(); soundBtn.title = `Chime when an agent finishes (${on ? 'on' : 'off'})`; soundBtn.setAttribute('aria-pressed', String(on)); }
soundBtn.addEventListener('click', () => { sound.set(!sound.enabled()); paintSound(); });
paintSound();

// ---- curtain (privacy) toggle --------------------------------------------------------------------------------
// A live screen-share mode: names, paths and transcript text are masked at the fetch/SSE boundary. Toggling
// persists the choice and reloads once, so no unmasked text from before the toggle can remain in the DOM.
const curtainBtn = $('curtain-btn');
function paintCurtain() {
  const on = curtain.active();
  curtainBtn.setAttribute('aria-pressed', String(on));
  curtainBtn.title = on ? 'Curtain is on: names, paths and text are hidden. Click to turn it off.' : 'Curtain: hide project, session, file and note names and text across the live UI';
}
curtainBtn.addEventListener('click', () => {
  curtain.setActive(!curtain.active());
  paintCurtain();
  try { location.reload(); } catch { /* reload not available: the button state still reflects storage */ }
});
paintCurtain();

// ---- boot ---------------------------------------------------------------------------------------------------
// Curtain: cover the Brain view (note text and titles are never masked in place) and disable transcript search.
if (curtain.active()) {
  const brain = $('view-brain');
  if (brain) {
    brain.classList.add('curtain-on');
    const cover = el('div', 'curtain-cover');
    cover.append(el('h2', '', 'Curtain is on'), el('p', 'sub', 'Notes, note names and transcript search are hidden while Curtain is on. Turn Curtain off to browse Brain.'));
    brain.append(cover);
  }
  if (searchEl) { searchEl.disabled = true; searchEl.placeholder = 'Search hidden while Curtain is on'; searchEl.title = 'Turn Curtain off to search transcripts.'; }
}
function openSessionId(id) {
  if (typeof id !== 'string' || !id) return;
  if (location.hash !== '#sessions') location.hash = '#sessions';
  if (state.sessions.has(id)) select(id); else pendingOpen = id;
}
const palette = createPalette({
  root: $('palette-root'),
  getSessions: () => state.sessions,
  pins,
  fetchJson: getJson,
  navigate: (hash) => { if (typeof hash === 'string' && hash) location.hash = hash; },
  openSession: openSessionId,
  toggleCurtain: () => curtainBtn.click(),
  toggleSound: () => { sound.set(!sound.enabled()); paintSound(); },
  isCurtainActive,
  isMac: /Mac|iPhone|iPad/.test((typeof navigator !== 'undefined' && (navigator.platform || navigator.userAgent)) || ''),
});
document.addEventListener('keydown', (e) => {
  if (!e || e.altKey || (!e.metaKey && !e.ctrlKey)) return;
  if (String(e.key || '').toLowerCase() !== 'k') return;
  e.preventDefault();
  palette.toggle();
});
// Native app hook: the macOS menu bar / hotkey opens a session in the drawer.
window.kulisOpenSession = openSessionId;
setInterval(() => { if (!document.hidden) { sampleBurn(); dirtyViews = true; scheduleRender(); } }, 1000);
// Only the existing pricing poll runs on this timer; stats/providers refresh on navigation and SSE events, never by polling.
setInterval(() => { if (!document.hidden && view === 'health') refreshPricing(); }, 15000);
// Limits also arrive over SSE; this slow poll covers a server that only answers GET /api/limits.
setInterval(() => { if (!document.hidden) refreshLimits(); }, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleRender(); });
connect();
route();
