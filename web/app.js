// app.js - browser entry: SSE client, state, router, KPI strip, burn-rate HUD.
//
// Invariants (for the AI maintainer):
//  - Read-only dashboard: the only network calls are same-origin GETs to /api/* (EventSource
//    for /api/events, fetch for /api/stats and /api/pricing). No external origins, no telemetry.
//  - State is replaced wholesale on every SSE 'hello' (reconnects resend a fresh snapshot;
//    there is no resume), and patched per session id on 'patch'.
//  - Rendering is throttled: the stage updates its layout on change, DOM views repaint at most
//    every RENDER_MS and only when visible. Animation pauses when the tab is hidden.
import { createStage } from './stage.js';
import { createSessionsView, createDrawer } from './views/sessions.js';
import { createStatsView, tokensOf, apiOf, billedOf } from './views/stats.js';
import { createRecordsView } from './views/records.js';
import { createModelsView } from './views/models.js';
import { createHealthView } from './views/health.js';
import { createLimitsView } from './views/limits.js';
import { countNeedingUser } from './lib/attention.js';
import { mostUrgent, fmtReset } from './lib/limits.js';
import { initToasts, toast } from './lib/toast.js';
import { soundEnabled, setSound, chime } from './lib/sound.js';
import { fmtUsd, fmtTokens, hColor, hLabel, HARNESS_ORDER, learnHarnesses, liveDecodeTps } from './lib/format.js';
import { el } from './lib/charts.js';
import { NOTE_CATS, NOTE_ORDER } from './lib/story.js';

const RENDER_MS = 700;
const $ = (id) => document.getElementById(id);
// Honour reduced motion for all CSS animation too (see styles.css) and for the stage (stage.js).
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
void reducedMotion; // stage.js reads the media query itself ('prefers-reduced-motion')

const state = { sessions: new Map(), stats: null, health: null, providers: null, models30: null, pricing: null, limits: null, limitsLoaded: false, demo: false, connected: false };
let view = 'stage';

// ---- views ------------------------------------------------------------------------------------
initToasts($('toasts'));
const drawer = createDrawer($('drawer'), { getSession: (id) => state.sessions.get(id), select: (id) => drawer.open(id) });
const select = (id) => drawer.open(id);
const stage = createStage({ canvas: $('stage'), tip: $('stage-tip'), ticker: $('stage-ticker'), onSelect: select });
// ?debug exposes the stage (read-only layout boxes) for visual checks from the devtools console.
if (new URLSearchParams(location.search).has('debug')) window.kulisStage = stage;
const views = {
  sessions: createSessionsView($('view-sessions'), { select, getSessions: () => state.sessions }),
  limits: createLimitsView($('view-limits')),
  stats: createStatsView($('view-stats')),
  models: createModelsView($('view-models'), { fetchJson: getJson }),
  records: createRecordsView($('view-records')),
  health: createHealthView($('view-health')),
};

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

// ---- KPI strip + stage HUD -------------------------------------------------------------------------
const kpiEls = {};
function kpi(id, label) {
  const d = el(id === 'limit' ? 'a' : 'div', 'kpi'); if (id === 'limit') { d.href = '#limits'; d.hidden = true; } const l = el('label', '', label); const b = el('b', '', '-'); const s = el('small', '', '');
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
  kpiEls.wait.b.textContent = String(waiting); kpiEls.wait.s.textContent = waiting ? 'need a reply or approval' : 'nothing is waiting'; kpiEls.wait.d.classList.toggle('needs-k', waiting > 0);
  renderLimitKpi();
  kpiEls.burn.b.textContent = fmtUsd(b.api); kpiEls.burn.s.textContent = `API-equiv. · billed ${fmtUsd(b.billed)}/min`;
  kpiEls.tps.b.textContent = fmtTokens(Math.round(decode ?? b.tps)); kpiEls.tps.s.textContent = decode !== null ? 'decode tok/s, measured' : 'in + out, last 30 s';
  kpiEls.tok.b.textContent = today ? fmtTokens(tokensOf(today)) : '-'; kpiEls.tok.s.textContent = 'all harnesses';
  kpiEls.cost.b.textContent = today ? fmtUsd(apiOf(today)) : '-'; kpiEls.cost.s.textContent = today ? `API-equiv. · billed ${fmtUsd(billedOf(today))}` : '';
}

// The closest limit, compactly, where the eyes already are. Hidden when no provider reports a reading.
function renderLimitKpi() {
  const u = mostUrgent(state.limits);
  const k = kpiEls.limit;
  k.d.hidden = !u;
  if (!u) return;
  const now = Date.now();
  k.b.textContent = `${u.window.estimated ? '~' : ''}${Math.round(u.pct)}%`;
  k.s.textContent = `${u.provider.label ?? u.provider.id} ${u.window.label ?? ''} · ${fmtReset(u.window.resetsAt, now)}`;
  k.d.className = `kpi lim-k lv-${u.level}`;
}

let hudSig = '';
function renderHud() {
  const counts = {};
  let live = 0;
  for (const s of state.sessions.values()) if (s.status !== 'finished') { counts[s.harness] = (counts[s.harness] ?? 0) + 1; live++; }
  const b = burn();
  const decode = liveDecodeTps(state.sessions);
  const need = countNeedingUser(state.sessions);
  const sig = JSON.stringify([counts, need, b.api.toFixed(3), b.billed.toFixed(3), (decode ?? b.tps).toFixed(0), decode !== null]);
  if (sig !== hudSig) {
    hudSig = sig;
    const lg = $('hud-legend'); lg.replaceChildren();
    const ids = [...new Set([...HARNESS_ORDER, ...Object.keys(counts)])].filter((h) => counts[h]);
    for (const h of ids) { const sp = el('span'); const i = el('i'); i.style.background = hColor(h); sp.append(i, document.createTextNode(`${hLabel(h)} ${counts[h]}`)); lg.append(sp); }
    if (need) { const sp = el('span', 'hud-need'); sp.append(el('i'), document.createTextNode(`${need} need${need === 1 ? 's' : ''} you`)); lg.append(sp); }
    // Second row: what the flying notes mean (glyph + colour per tool category, see lib/story.js).
    const notes = el('div', 'hud-notes');
    for (const k of NOTE_ORDER) { const c = NOTE_CATS[k]; const sp = el('span'); const g = el('b', '', c.glyph); g.style.color = c.color; sp.append(g, document.createTextNode(c.label)); notes.append(sp); }
    lg.append(notes);
    const hb = $('hud-burn'); hb.replaceChildren();
    const mk = (label, val, cls) => { const d = el('div'); const l = el('label', '', label); const v = el('b', cls, val); d.append(l, v); hb.append(d); };
    mk('burn · API-equiv. (notional)', `${fmtUsd(b.api)}/min`, 'chip-notional-text');
    mk('burn · billed (real)', `${fmtUsd(b.billed)}/min`, '');
    mk(decode !== null ? 'decode tok/s' : 'throughput', `${fmtTokens(Math.round(decode ?? b.tps))} tok/s`, '');
    hb.querySelector('.chip-notional-text')?.style.setProperty('color', 'var(--warn)');
    hb.children[1]?.querySelector('b')?.style.setProperty('color', 'var(--ok)');
  }
  $('hud-empty').hidden = live > 0;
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
  if (view === 'stage') renderHud();
  else if (view === 'sessions') views.sessions.update();
  else if (view === 'limits') views.limits.update({ limits: state.limits, loaded: state.limitsLoaded });
  else if (view === 'stats') views.stats.update(state.stats, state.models30);
  else if (view === 'models') views.models.update();
  else if (view === 'records') views.records.update(state.stats);
  else if (view === 'health') views.health.update({ health: state.health, pricing: state.pricing, providers: state.providers });
  drawer.update();
}

function route() {
  const v = (location.hash || '#stage').slice(1);
  view = ['stage', 'sessions', 'limits', 'stats', 'models', 'records', 'health'].includes(v) ? v : 'stage';
  for (const a of document.querySelectorAll('#tabs a')) a.classList.toggle('on', a.dataset.view === view);
  for (const s of document.querySelectorAll('.view')) s.hidden = s.id !== `view-${view}`;
  if (view === 'stage') { stage.resize(); stage.start(); } else stage.stop();
  if (view === 'health') refreshProviders();
  if (view === 'stats') refreshModels30();
  if (view === 'models') views.models.show(); else views.models.hide();
  dirtyViews = true; renderNow();
}
window.addEventListener('hashchange', route);

// ---- data --------------------------------------------------------------------------------------------
async function getJson(path) {
  try { const r = await fetch(path, { headers: { Accept: 'application/json' } }); return r.ok ? await r.json() : null; } catch { return null; }
}
async function refreshStats() { const s = await getJson('/api/stats'); if (s) { state.stats = s; scheduleRender(); } }
// One-shot (route entry / SSE connect), never on a timer: feeds the cache-savings line of the stats view.
async function refreshModels30() { const m = await getJson('/api/models?window=30d'); if (m) { state.models30 = m; scheduleRender(); } }
async function refreshProviders() { const h = await getJson('/api/health'); if (h && Array.isArray(h.providerHealth)) { state.providers = h.providerHealth; scheduleRender(); } }
async function refreshLimits() { const l = await getJson('/api/limits'); state.limitsLoaded = true; if (l && Array.isArray(l.providers)) state.limits = l; scheduleRender(); }
async function refreshPricing() { const p = await getJson('/api/pricing'); if (p) { state.pricing = p; scheduleRender(); } }

function setLive(on) {
  state.connected = on;
  const live = $('live'); live.classList.toggle('on', on); live.classList.toggle('off', !on);
  const p = state.health?.progress;
  $('live-text').textContent = !on ? 'reconnecting' : p != null && p < 1 ? `indexing ${Math.round(p * 100)}%` : 'live';
}

function connect() {
  const es = new EventSource('/api/events');
  es.onopen = () => setLive(true);
  es.onerror = () => setLive(false); // EventSource retries by itself; next 'hello' resyncs everything.
  es.onmessage = (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (!m || m.v !== 1) return;
    const d = m.data;
    switch (m.type) {
      case 'hello':
        state.sessions = new Map((d.snapshot?.sessions ?? []).map((s) => [s.id, s]));
        state.health = d.snapshot?.health ?? state.health; learnHarnesses(state.health?.adapters);
        state.demo = !!d.snapshot?.demo;
        document.title = state.demo ? 'Kulis - backstage (demo)' : 'Kulis - backstage';
        stage.setSessions(state.sessions, { reset: true });
        refreshStats(); refreshPricing(); refreshLimits(); refreshModels30(); setLive(true);
        break;
      case 'patch': {
        const list = d.sessions ?? [];
        for (const s of list) state.sessions.set(s.id, s);
        stage.setSessions(state.sessions);
        stage.noteChanged(list);
        break;
      }
      case 'stats': state.stats = d; break;
      case 'health': state.health = d; learnHarnesses(d?.adapters); setLive(state.connected); if (view === 'health') { refreshPricing(); refreshProviders(); } break;
      case 'limits': if (d && Array.isArray(d.providers)) { state.limits = d; state.limitsLoaded = true; } break;
      case 'notify': toast(d); if (d?.kind !== 'stalled') chime(); break;
      default: return;
    }
    scheduleRender();
  };
}

// ---- sound toggle ---------------------------------------------------------------------------------------
const soundBtn = $('sound-btn');
function paintSound() { const on = soundEnabled(); soundBtn.title = `Chime when an agent finishes (${on ? 'on' : 'off'})`; soundBtn.setAttribute('aria-pressed', String(on)); }
soundBtn.addEventListener('click', () => { setSound(!soundEnabled()); paintSound(); });
paintSound();

// ---- boot ---------------------------------------------------------------------------------------------------
setInterval(() => { if (!document.hidden) { sampleBurn(); dirtyViews = true; scheduleRender(); } }, 1000);
// Only the existing pricing poll runs on this timer; stats/providers refresh on navigation and SSE events, never by polling.
setInterval(() => { if (!document.hidden && view === 'health') refreshPricing(); }, 15000);
// Limits also arrive over SSE; this slow poll covers a server that only answers GET /api/limits.
setInterval(() => { if (!document.hidden) refreshLimits(); }, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleRender(); });
connect();
route();
