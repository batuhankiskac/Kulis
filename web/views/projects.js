// views/projects.js - API-equivalent cost, tokens, sessions and active time per repo and per branch.
// Data: GET /api/projects?range=today|7d|30d|all -> {range, projects:[{key,name,usd|null,partial,tokens,sessions,activeMs,lastTs,
//   branches:[{branch,usd|null,partial,tokens,sessions,activeMs,lastTs}]}]} (shape defined by go/internal/stats).
// Invariants (for the AI maintainer):
//  - Read-only; same-origin fetch through the injected fetchJson; all text via textContent. Project names are folder names
//    and branches are git refs: the server never sends absolute paths here, and none is ever invented client-side.
//  - usd null means NO call of that repo/branch could be priced: shown as 'unpriced', never $0.00. A partial total
//    (some calls unpriced) carries a trailing '+' and an explanatory tooltip: the figure is a lower bound.
//  - Costs are API-equivalent (list price of the same tokens), not money billed; the note says so.
//  - Fetches on show() and on range change only (no polling), like the Models view; stale responses are dropped.
//  - Hot files are fetched on demand per project (GET /api/hotspots?key=...), cached per project for the current range,
//    and the cache is cleared on range change. Responses from a previous selection/range are dropped.
import { el } from '../lib/charts.js';
import { fmtTokens, fmtUsd, fmtAgo } from '../lib/format.js';

const RANGES = [['today', 'Today'], ['7d', 'Last 7 days'], ['30d', 'Last 30 days'], ['all', 'All history']];
const REFETCH_MS = 10_000;
const DASH = '—';
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Active time as a compact string: '<1m', '42m', '3h 5m', '12h'. A dash when unknown. */
export function fmtActive(ms) {
  const v = num(ms);
  if (v === null || v < 0) return DASH;
  const m = Math.floor(v / 60000);
  if (m < 1) return v > 0 ? '<1m' : '0m';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h >= 10 || m % 60 === 0 ? `${h}h` : `${h}h ${m % 60}m`;
}

/** Cost text: 'unpriced' for null (never $0), '$1.20+' when some calls were unpriced (lower bound). */
export function usdText(usd, partial) {
  const v = num(usd);
  if (v === null) return 'unpriced';
  return `${fmtUsd(v)}${partial ? '+' : ''}`;
}

function rowOf(x, label) {
  const usd = num(x?.usd);
  const text = usdText(usd, !!x?.partial);
  return {
    name: label,
    usd: text, usdText: text, usdRaw: usd, unpriced: usd === null, partial: usd !== null && !!x?.partial,
    tokens: fmtTokens(num(x?.tokens)), tokensRaw: num(x?.tokens),
    sessions: num(x?.sessions) ?? 0,
    active: fmtActive(x?.activeMs), activeMs: num(x?.activeMs),
    lastTs: num(x?.lastTs),
  };
}

const hotspotCount = (v) => {
  const n = num(v);
  return n === null || n < 0 ? DASH : String(Math.trunc(n));
};
const hotspotText = (v) => (typeof v === 'string' && v.length ? v : DASH);

/** Display model for the hot-files drilldown; tolerates missing or malformed input. Server order is preserved. */
export function hotspotRows(payload, cap = 50) {
  const list = (Array.isArray(payload?.files) ? payload.files : []).filter((f) => f && typeof f === 'object');
  return list.slice(0, Math.max(0, cap)).map((f) => {
    const ts = num(f.lastTs);
    return {
      path: hotspotText(f.path),
      edits: hotspotCount(f.edits),
      sessions: hotspotCount(f.sessions),
      conflicts: hotspotCount(f.conflicts),
      last: ts ? fmtAgo(ts) : DASH,
    };
  });
}

/** Display model: one row per repo, each with `branches` rows of the same shape. Tolerates missing or malformed input. */
export function projectRows(payload) {
  const list = (Array.isArray(payload?.projects) ? payload.projects : []).filter((p) => p && typeof p === 'object');
  const nameOf = (p) => String(p.name ?? p.key ?? 'unknown');
  const count = new Map();
  for (const p of list) count.set(nameOf(p), (count.get(nameOf(p)) ?? 0) + 1);
  // Two repos with the same folder name (~/a/app, ~/b/app): the key's '#hash' tells them apart.
  const label = (p) => {
    const n = nameOf(p), k = String(p.key ?? '');
    return count.get(n) > 1 && k.includes('#') ? `${n} #${k.slice(k.lastIndexOf('#') + 1)}` : n;
  };
  return list.map((p) => ({
    key: String(p.key ?? p.name ?? '?'),
    ...rowOf(p, label(p)),
    branches: (Array.isArray(p.branches) ? p.branches : []).filter((b) => b && typeof b === 'object').map((b) => ({ ...rowOf(b, String(b.branch ?? 'unknown')), key: `${p.key}|${b.branch}` })),
  }));
}

export function createProjectsView(root, { fetchJson }) {
  let range = '7d', data = null, failed = false, lastFetch = 0, inflight = false, visible = false, gen = 0;
  const collapsed = new Set();
  let hotKey = null, hotLabel = '', hotState = 'idle', hotPayload = null, hotGen = 0;
  const hotCache = new Map();

  function clearHot() {
    hotGen++;
    hotKey = null; hotLabel = ''; hotState = 'idle'; hotPayload = null;
  }

  function closeHot() {
    clearHot();
    draw();
  }

  async function openHot(key, label) {
    if (hotKey === key) { closeHot(); return; }
    hotKey = key; hotLabel = label;
    const my = ++hotGen;
    if (hotCache.has(key)) {
      hotState = 'ok'; hotPayload = hotCache.get(key);
      draw();
      return;
    }
    hotState = 'loading'; hotPayload = null;
    draw();
    let d = null;
    try { d = await fetchJson(`/api/hotspots?key=${encodeURIComponent(key)}`); } catch { /* fall through to error state */ }
    if (my !== hotGen || hotKey !== key) return; // stale: another project/range/hide won
    if (d && typeof d === 'object') {
      hotCache.set(key, d);
      hotPayload = d; hotState = 'ok';
    } else {
      hotPayload = null; hotState = 'error';
    }
    draw();
  }

  const head = el('div', 'toolbar');
  head.append(el('h2', 'view-title', 'Projects'));
  const seg = el('div', 'seg');
  for (const [k, l] of RANGES) {
    const b = el('button', k === range ? 'on' : '', l); b.type = 'button';
    b.addEventListener('click', () => { range = k; for (const x of seg.children) x.classList.toggle('on', x === b); data = null; failed = false; hotCache.clear(); clearHot(); draw(); refetch(true); });
    seg.append(b);
  }
  head.append(seg, el('span', 'sub', 'Cost is API-equiv. (what the same tokens would cost at list prices), not money billed. Repo = git top-level of the session directory.'));
  const body = el('div');
  root.append(head, body);

  async function refetch(force) {
    const now = Date.now();
    if (!visible || inflight || (!force && now - lastFetch < REFETCH_MS)) return;
    inflight = true; lastFetch = now;
    const my = ++gen, r = range;
    let d = null;
    try { d = await fetchJson(`/api/projects?range=${encodeURIComponent(r)}`); } catch { /* keep the previous table */ }
    inflight = false;
    if (my === gen && r === range && d && Array.isArray(d.projects)) { data = d; failed = false; draw(); }
    else if (r !== range) refetch(true);
    // A failed load after a switch (data was cleared) must not leave "Loading…" up for good.
    else if (my === gen && !data) { failed = true; draw(); }
  }

  function rowEl(r, { branch, hasKids, open }) {
    const tr = el('tr', branch ? 'proj-branch' : 'proj-repo');
    const name = el('td'); const w = el('div', 'name');
    if (branch) w.style.paddingLeft = '26px';
    else { const c = el('span', `caret${hasKids ? ' has' : ''}`, hasKids ? (open ? '▾' : '▸') : ''); w.append(c); }
    const t = el('span', branch ? 't mono' : 't', r.name); t.title = r.name; w.append(t);
    if (!branch) {
      const hb = el('button', `proj-hot${hotKey === r.key ? ' on' : ''}`, 'Hot files');
      hb.type = 'button';
      hb.setAttribute('aria-label', `Hot files for ${r.name}`);
      hb.addEventListener('click', (ev) => { ev?.stopPropagation?.(); openHot(r.key, r.name); });
      w.append(hb);
    }
    name.append(w);
    const cost = el('td', `num${r.unpriced ? ' proj-unpriced' : ''}`, r.usd);
    if (r.unpriced) cost.title = 'No call here could be priced: the model is missing from the price tables, so the cost is unknown (not $0).';
    else if (r.partial) cost.title = 'Some calls used unpriced models and are not included: this is a lower bound.';
    else cost.title = 'API-equivalent: not money billed.';
    tr.append(name, cost, el('td', 'num', r.tokens), el('td', 'num', String(r.sessions)), el('td', 'num', r.active), el('td', '', r.lastTs ? fmtAgo(r.lastTs) : DASH));
    return tr;
  }

  function draw() {
    body.replaceChildren();
    if (!data) { body.append(el('div', 'empty', !visible ? '' : failed ? 'Could not load. Choose it again to retry.' : 'Loading…')); return; }
    const rows = projectRows(data);
    const card = el('div', 'card');
    if (!rows.length) card.append(el('div', 'empty', 'No usage attributed to a project in this range yet.'));
    else {
      const t = el('table', 'tbl proj-tbl');
      const hr = el('tr');
      for (const [h, tip] of [['Repo / branch', ''], ['Cost (API-equiv.)', 'Unpriced = no model price known for any call'], ['Tokens', ''], ['Sessions', ''], ['Active time', 'Sum of gaps of 5 min or less between a session\'s calls'], ['Last activity', '']]) {
        const th = el('th', '', h); if (tip) th.title = tip; hr.append(th);
      }
      const th = el('thead'); th.append(hr); t.append(th);
      const tb = el('tbody');
      for (const r of rows) {
        const open = !collapsed.has(r.key), hasKids = r.branches.length > 0;
        const tr = rowEl(r, { branch: false, hasKids, open });
        if (hasKids) { tr.classList.add('s'); tr.addEventListener('click', () => { collapsed.has(r.key) ? collapsed.delete(r.key) : collapsed.add(r.key); draw(); }); }
        tb.append(tr);
        if (open) for (const b of r.branches) tb.append(rowEl(b, { branch: true }));
      }
      t.append(tb); card.append(t);
    }
    body.append(card);
    if (hotKey) body.append(hotspotPanel());
  }

  function hotspotPanel() {
    const card = el('div', 'card hotspots');
    const hd = el('div', 'hot-head');
    hd.append(el('h3', '', `Hot files — ${hotLabel}`));
    const close = el('button', 'hot-close', 'Close');
    close.type = 'button';
    close.setAttribute('aria-label', 'Close hot files');
    close.addEventListener('click', closeHot);
    hd.append(close);
    card.append(hd);
    if (hotState === 'loading') {
      card.append(el('div', 'empty', 'Loading…'));
      return card;
    }
    if (hotState === 'error') {
      card.append(el('div', 'empty', 'Could not load hot files. Close and choose the project to retry.'));
      return card;
    }
    const rows = hotspotRows(hotPayload, 50);
    if (!rows.length) {
      card.append(el('div', 'empty', 'No file edits found in this range yet.'));
    } else {
      const t = el('table', 'tbl hot-tbl');
      const hr = el('tr');
      for (const h of ['File', 'Edits', 'Sessions', 'Conflicts', 'Last edited']) hr.append(el('th', '', h));
      const th = el('thead'); th.append(hr); t.append(th);
      const tb = el('tbody');
      for (const f of rows) {
        const tr = el('tr');
        const file = el('td'); const path = el('span', 'mono', f.path); path.title = f.path; file.append(path);
        tr.append(file, el('td', 'num', f.edits), el('td', 'num', f.sessions), el('td', 'num', f.conflicts), el('td', '', f.last));
        tb.append(tr);
      }
      t.append(tb); card.append(t);
    }
    if (hotPayload?.truncated) {
      const total = num(hotPayload.totalFiles);
      card.append(el('div', 'note warn', `Truncated: showing ${rows.length}${total !== null ? ` of ${total}` : ''} files (more exist in scanned sessions).`));
    }
    card.append(el('div', 'note', 'Based on scanned sessions; edits come from file-edit tools.'));
    return card;
  }

  return {
    show() { visible = true; draw(); refetch(true); },
    hide() { visible = false; clearHot(); },
    update() { /* no timer-driven refetch: data loads on show() and on range change only */ },
  };
}
