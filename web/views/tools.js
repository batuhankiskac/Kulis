// views/tools.js - Tool and MCP server health view.
// Data: GET /api/tools -> {generatedAt, tools:[{name, mcp, calls, errors, errorRate, p50Ms, p95Ms,
//   latencySamples, lastTs, lastErrorAt}], mcp:[{server, calls, errors, errorRate, p50Ms, p95Ms,
//   latencySamples, tools, lastTs, lastErrorAt}], totals:{calls, errors, latencySamples}}.
// Invariants:
//  - Read-only; same-origin fetch through injected fetchJson; all text reaches the DOM via textContent/el().
//  - Polls only while visible (10 s) with a generation counter; hide() clears the timer and stale responses drop.
//  - Missing/garbage payloads keep the previous data; with none, the view shows a loading/error/empty message.
//  - Unknown numbers render as an em dash; nothing renders NaN or undefined.
import { fmtAgo, fmtPct, fmtMs, clip, DASH, num, str, count } from '../lib/format.js';
import { el, statCard, table } from '../lib/dom.js';
import { pollView } from '../lib/view.js';

const POLL_MS = 10000;

const stat = (label, value, sub) => statCard('card an-stat tools-stat', 'an-stat', label, value, sub);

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
  const trs = tools.slice(0, 100).map((row) => {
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
    return tr;
  });
  const t = table('tbl tools-tbl', ['Tool', 'MCP server', 'Calls', 'Errors', 'Err %', 'p50', 'p95', 'Last used'], trs);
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
  const trs = servers.slice(0, 100).map((row) => {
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
    return tr;
  });
  const t = table('tbl tools-tbl', ['Server', 'Tools', 'Calls', 'Errors', 'Err %', 'p50', 'p95', 'Last used'], trs);
  card.append(t);
  return card;
}

function render(body, data) {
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
    stat('Tools observed', count(tools.length)),
    stat('MCP servers', count(servers.length)),
    stat('Tool calls', count(calls), samples > 0 ? `${count(samples)} latency samples` : ''),
    stat('Tool errors', count(errors), calls > 0 ? fmtPct(errors / calls) : ''),
  );
  body.append(stats);
  body.append(toolsTable(tools, now), mcpTable(servers, now));
}

export function createToolsView(root, { fetchJson } = {}) {
  return pollView(root, {
    path: '/api/tools', ms: POLL_MS, fetchJson,
    title: 'Tools',
    sub: 'Tool and MCP server health from completed tool results. Read-only.',
    bodyClass: 'an-body tools-body', errorText: 'Could not load tool health.',
    accept: (d) => (d && !Array.isArray(d) && (Array.isArray(d.tools) || Array.isArray(d.mcp)) ? d : null),
    render,
  });
}
