// hud.js - browser controller for the mini HUD page.
// Invariants: same-origin GET only, through lib/api.js (Curtain is switched on the main page and masks the labels here
// too); DOM built with createElement/textContent; tolerant of missing elements.
import { hudModel } from './lib/hud.js';
import { el } from './lib/dom.js';
import { createApi } from './lib/api.js';
import { createCurtain } from './lib/curtain.js';

const POLL_MS = 3000;
const $ = (id) => document.getElementById(id);
const storage = (() => { try { return window.localStorage; } catch { return null; } })();
const api = createApi({ curtain: createCurtain({ storage, follow: true }) });

function setText(id, text) {
  const e = $(id);
  if (e) e.textContent = text;
}

function setRows(listId, rows) {
  const list = $(listId);
  if (!list) return;
  list.textContent = '';
  for (const r of rows) {
    const li = el('li', 'hud-row');
    const label = el('span', 'hud-row-label', r.label);
    const meta = el('span', r.metaClass ? `hud-row-meta ${r.metaClass}` : 'hud-row-meta', r.meta);
    li.append(label, meta);
    list.append(li);
  }
}

function render(model) {
  const hud = $('hud');
  if (hud) hud.dataset.state = 'live';
  setText('hud-state', '');
  setText('hud-today', model.todayText);
  setText('hud-running', String(model.running));
  setText('hud-waiting', String(model.waiting));

  const worstEl = $('hud-worst');
  if (worstEl) worstEl.dataset.level = model.worst?.level ?? 'ok';
  setText('hud-worst-label', model.worst ? model.worst.label : 'no limit reading');
  setText('hud-worst-pct', model.worst ? `${model.worst.usedPct}%${model.worst.estimated ? ' est.' : ''}` : '');
  const worstRow = model.worst ? model.limits.find((l) => l.label === model.worst.label) : null;
  setText('hud-worst-text', worstRow ? worstRow.text : '');
  const bar = $('hud-worst-bar');
  if (bar) bar.style.width = model.worst ? `${Math.max(0, Math.min(100, model.worst.usedPct))}%` : '0%';

  const capped = (rows, max) => (rows.length > max
    ? [...rows.slice(0, max), { label: `+${rows.length - max} more`, meta: '', metaClass: 'hud-row-more' }]
    : rows);
  setRows('hud-attention', capped(model.attention.map((a) => ({ label: a.label, meta: a.kindText, metaClass: 'hud-row-kind' })), 3));
  setRows('hud-active', capped(model.active.map((a) => ({ label: a.label, meta: a.status })), 2));
}

function renderOffline() {
  const hud = $('hud');
  if (hud) hud.dataset.state = 'offline';
  setText('hud-state', 'offline');
  setText('hud-today', '—');
  setText('hud-running', '0');
  setText('hud-waiting', '0');
  const worstEl = $('hud-worst');
  if (worstEl) worstEl.dataset.level = 'ok';
  setText('hud-worst-label', 'offline');
  setText('hud-worst-pct', '');
  setText('hud-worst-text', '');
  const bar = $('hud-worst-bar');
  if (bar) bar.style.width = '0%';
  setRows('hud-attention', []);
  setRows('hud-active', []);
}

async function load() {
  const data = await api.getJson('/api/summary');
  try {
    if (!data || typeof data !== 'object') throw new Error('empty summary');
    render(hudModel(data, Date.now()));
  } catch {
    renderOffline();
  }
}

let timer = null;
function start() {
  if (timer !== null) return;
  load();
  timer = setInterval(load, POLL_MS);
}
function stop() {
  if (timer === null) return;
  clearInterval(timer);
  timer = null;
}

if (typeof document !== 'undefined') {
  start();
  window.addEventListener('pagehide', stop);
  window.addEventListener('storage', load); // Curtain toggled on the main page: do not wait for the next poll
}
