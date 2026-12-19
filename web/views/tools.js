// views/tools.js - Tool and MCP server health view.
// Data: GET /api/tools -> {generatedAt, tools:[{name, mcp, calls, errors, errorRate, p50Ms, p95Ms,
//   latencySamples, lastTs, lastErrorAt}], mcp:[{server, calls, errors, errorRate, p50Ms, p95Ms,
//   latencySamples, tools, lastTs, lastErrorAt}], totals:{calls, errors, latencySamples}}.
// Invariants:
//  - Read-only; same-origin fetch through injected fetchJson; all text reaches the DOM via textContent/el().
//  - Polls only while visible (10 s) with a generation counter; hide() clears the timer and stale responses drop.
//  - Missing/garbage payloads keep the previous data; with none, the view shows a loading/error/empty message.
//  - Unknown numbers render as an em dash; nothing renders NaN or undefined.
import { el } from '../lib/charts.js';
import { fmtAgo, fmtPct, fmtMs, clip } from '../lib/format.js';

const POLL_MS = 10000;
const DASH = '\u2014';
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v) => (typeof v === 'string' ? v : '');
const count = (v) => { const n = num(v); return n === null ? DASH : String(Math.max(0, Math.trunc(n))); };

function statCard(label, value, sub) {
  const card = el('div', 'card an-stat tools-stat');
  card.append(el('small', 'an-stat-label', label), el('b', 'an-stat-val mono', value));
  if (sub) card.append(el('span', 'sub', sub));
  return card;
}

function cell(value, cls = '') {
  return el('td', cls, value);
}

function toolsTable(tools, now) {
  const card = el('div', 'card an-table-card tools-table-card');
  card.append(el('h3', '', 'Tools'));
  if (!tools.length) {
    card.append(el('div', 'empty', 'No tool results observed yet.'));
    return card;
  }
  const t = el('table', 'tbl tools-tbl');
  const hr = el('tr');
  for (const h of ['Tool', 'MCP server', 'Calls', 'Errors', 'Err %', 'p50', 'p95', 'Last used']) hr.append(el('th', '', h));
  const thead = el('thead'); thead.append(hr); t.append(thead);
  const tb = el('tbody');
  for (const row of tools.slice(0, 100)) {
    const tr = el('tr');
    const nameCell = el('td', 'name');
    const name = str(row.name);
    const nameSpan = el('span', 't mono', name ? clip(name, 80) : DASH);
    if (name) nameSpan.title = name;
    nameCell.append(nameSpan);
    const mcp = str(row.mcp);
    const mcpSpan = el('span', 'mono tools-mcp', mcp ? clip(mcp, 60) : DASH);
    if (mcp) mcpSpan.title = mcp;
    tr.append(
      nameCell,
      (() => { const td = el('td'); td.append(mcpSpan); return td; })(),
      cell(count(row.calls), 'num'),
      cell(count(row.errors), 'num'),
      cell(fmtPct(row.errorRate), 'num'),
      cell(fmtMs(row.p50Ms), 'num'),
      cell(fmtMs(row.p95Ms), 'num'),
      cell(fmtAgo(row.lastTs, now), 'num'),
    );
    tb.append(tr);
  }
  t.append(tb);
  card.append(t);
  return card;
}

function mcpTable(servers, now) {
  const card = el('div', 'card an-table-card tools-table-card');
  card.append(el('h3', '', 'MCP servers'));
  if (!servers.length) {
    card.append(el('div', 'empty', 'No MCP server calls observed yet.'));
    return card;
  }
  const t = el('table', 'tbl tools-tbl');
  const hr = el('tr');
  for (const h of ['Server', 'Tools', 'Calls', 'Errors', 'Err %', 'p50', 'p95', 'Last used']) hr.append(el('th', '', h));
  const thead = el('thead'); thead.append(hr); t.append(thead);
  const tb = el('tbody');
  for (const row of servers.slice(0, 100)) {
    const tr = el('tr');
    const server = str(row.server);
    const serverSpan = el('span', 'mono tools-server', server ? clip(server, 60) : DASH);
    if (server) serverSpan.title = server;
    const td = el('td'); td.append(serverSpan);
    tr.append(
      td,
      cell(count(row.tools), 'num'),
      cell(count(row.calls), 'num'),
      cell(count(row.errors), 'num'),
      cell(fmtPct(row.errorRate), 'num'),
      cell(fmtMs(row.p50Ms), 'num'),
      cell(fmtMs(row.p95Ms), 'num'),
      cell(fmtAgo(row.lastTs, now), 'num'),
    );
    tb.append(tr);
  }
  t.append(tb);
  card.append(t);
  return card;
}

export function createToolsView(root, { fetchJson } = {}) {
  let data = null, visible = false, loading = false, failed = false, gen = 0, timer = 0;

  const head = el('div', 'toolbar');
  head.append(el('h2', 'view-title', 'Tools'));
  head.append(el('span', 'sub', 'Tool and MCP server health from completed tool results. Read-only.'));
  const body = el('div', 'an-body tools-body');
  root.append(head, body);

  function schedule() {
    clearTimeout(timer); timer = 0;
    if (!visible) return;
    timer = setTimeout(() => { timer = 0; refetch(); }, POLL_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  async function refetch() {
    if (!visible) return;
    const my = ++gen;
    let d = null;
    try { d = await fetchJson('/api/tools'); } catch { d = null; }
    if (my !== gen || !visible) return;
    const ok = d && typeof d === 'object' && !Array.isArray(d)
      && (Array.isArray(d.tools) || Array.isArray(d.mcp));
    if (ok) { data = d; failed = false; }
    else if (!data) failed = true;
    loading = false;
    draw();
    schedule();
  }

  function draw() {
    body.replaceChildren();
    if (!data) {
      const card = el('div', 'card');
      card.append(el('div', 'empty', failed ? 'Could not load tool health.' : loading ? 'Loading\u2026' : ''));
      body.append(card);
      return;
    }
    const now = num(data.generatedAt) ?? Date.now();
    const tools = (Array.isArray(data.tools) ? data.tools : []).filter((r) => r && typeof r === 'object');
    const servers = (Array.isArray(data.mcp) ? data.mcp : []).filter((r) => r && typeof r === 'object');
    const totals = data.totals && typeof data.totals === 'object' ? data.totals : {};
    const sum = (rows, key) => rows.reduce((n, r) => n + (num(r[key]) ?? 0), 0);
    const calls = num(totals.calls) ?? sum(tools, 'calls');
    const errors = num(totals.errors) ?? sum(tools, 'errors');
    const samples = num(totals.latencySamples) ?? sum(tools, 'latencySamples');

    const stats = el('div', 'grid g4 an-stats tools-stats');
    stats.append(
      statCard('Tools observed', count(tools.length)),
      statCard('MCP servers', count(servers.length)),
      statCard('Tool calls', count(calls), samples > 0 ? `${count(samples)} latency samples` : ''),
      statCard('Tool errors', count(errors), calls > 0 ? fmtPct(errors / calls) : ''),
    );
    body.append(stats);
    body.append(toolsTable(tools, now), mcpTable(servers, now));
  }

  return {
    show() {
      visible = true;
      root.hidden = false;
      if (!data) { loading = true; failed = false; }
      draw();
      refetch();
    },
    hide() {
      visible = false;
      root.hidden = true;
      gen++;
      clearTimeout(timer); timer = 0;
    },
    update() { /* polled while visible; no extra refetch needed */ },
  };
}
