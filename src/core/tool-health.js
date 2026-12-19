/**
 * tool-health.js - in-memory tool and MCP server health aggregation.
 *
 * Invariants:
 *  - Never throws on malformed events; only tool/tool_result/tool_error events are handled and each
 *    present event key is deduped (bounded). Unknown types are ignored.
 *  - 'tool' counts a call and remembers its start by (sessionId, callId) when callId+start ts exist.
 *    'tool_result' counts success/error and latency (start->result, clamped >=0 and capped at 24h).
 *    'tool_error' counts an error only while no result has landed for that call; a later result is
 *    authoritative (it rolls the provisional error back when the result succeeded).
 *  - No tool summaries/arguments/paths are stored: only tool names (clipped), MCP server names and numbers.
 *  - Maps, pending/completed call tables, dedupe keys and per-tool latency samples are bounded; snapshots
 *    return fresh JSON-safe copies sorted calls desc then name.
 */
const TOOL_NAME_MAX = 120;
const MCP_SERVER_MAX = 80;
const KEY_MAX = 240;
const LATENCY_CAP_MS = 24 * 60 * 60 * 1000;
const MAX_DURATIONS_PER_TOOL = 2048;
const MAX_ERROR_TS_PER_TOOL = 1024;

const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const cap = (v, dflt, min = 0) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return dflt;
  const n = Math.floor(v);
  return n >= min ? n : dflt;
};

function cleanText(v, max) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s ? s.slice(0, max) : null;
}

/**
 * Parse a tool name into its clipped display name and optional MCP server.
 * `mcp__<server>__<tool>` -> { name, mcp: server }; anything else -> { name, mcp: null }.
 */
export function classifyTool(name) {
  if (typeof name !== 'string') return { name: '', mcp: null };
  const raw = name.trim();
  if (!raw) return { name: '', mcp: null };
  let mcp = null;
  if (raw.startsWith('mcp__')) {
    const rest = raw.slice(5);
    const i = rest.indexOf('__');
    if (i > 0 && i < rest.length - 2) {
      const server = rest.slice(0, i).trim();
      if (server) mcp = server.slice(0, MCP_SERVER_MAX);
    }
  }
  return { name: raw.slice(0, TOOL_NAME_MAX), mcp };
}

function quantile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

function setBounded(map, key, value, limit) {
  if (limit <= 0) return;
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value);
}

export function createToolHealth({ now = Date.now, maxTools = 200, maxMcp = 100, maxPending = 4000, maxSeen = 20000 } = {}) {
  const capTools = cap(maxTools, 200);
  const capMcp = cap(maxMcp, 100);
  const capPending = cap(maxPending, 4000);
  const capSeen = cap(maxSeen, 20000);

  /** @type {Map<string, {name:string, mcp:string|null, calls:number, errors:number, errorTs:number[], durations:number[], lastTs:number|null, lastErrorAt:number|null}>} */
  const tools = new Map();
  /** @type {Map<string, {name:string, mcp:string|null, startTs:number, errorCounted:boolean, errorTs:number|null}>} */
  const pending = new Map();
  /** @type {Map<string, {errorCounted:boolean, errorTs:number|null}>} */
  const completed = new Map();
  /** @type {Map<string, true>} */
  const seen = new Map();

  function remember(key) {
    if (!key || capSeen <= 0) return true;
    if (seen.has(key)) return false;
    seen.set(key, true);
    while (seen.size > capSeen) seen.delete(seen.keys().next().value);
    return true;
  }

  function ensureTool(name, mcp) {
    let row = tools.get(name);
    if (row) {
      row.mcp = mcp;
      return row;
    }
    if (capTools <= 0) return null;
    row = {
      name,
      mcp,
      calls: 0,
      errors: 0,
      errorTs: [],
      durations: [],
      lastTs: null,
      lastErrorAt: null,
    };
    tools.set(name, row);
    while (tools.size > capTools) tools.delete(tools.keys().next().value);
    return row;
  }

  function callKeyOf(ev) {
    if (typeof ev.callId !== 'string' || !ev.callId) return null;
    const sid = typeof ev.sessionId === 'string' ? ev.sessionId.slice(0, 200) : '';
    return `${sid}\u0000${ev.callId.slice(0, 200)}`;
  }

  function touchTs(row, ts) {
    if (ts === null) return;
    row.lastTs = row.lastTs === null ? ts : Math.max(row.lastTs, ts);
  }

  function addError(row, ts) {
    row.errors += 1;
    if (ts !== null) {
      row.errorTs.push(ts);
      if (row.errorTs.length > MAX_ERROR_TS_PER_TOOL) row.errorTs.shift();
      row.lastErrorAt = row.lastErrorAt === null ? ts : Math.max(row.lastErrorAt, ts);
    }
  }

  function removeError(row, ts) {
    if (row.errors > 0) row.errors -= 1;
    if (ts === null) return;
    const i = row.errorTs.lastIndexOf(ts);
    if (i >= 0) row.errorTs.splice(i, 1);
    let latest = null;
    for (const x of row.errorTs) if (latest === null || x > latest) latest = x;
    row.lastErrorAt = latest;
  }

  function rawToolName(ev) {
    if (isObj(ev.tool) && typeof ev.tool.name === 'string') return ev.tool.name;
    if (typeof ev.toolName === 'string') return ev.toolName;
    if (typeof ev.name === 'string') return ev.name;
    return null;
  }

  function onTool(ev) {
    const raw = rawToolName(ev);
    if (!raw) return;
    const { name, mcp } = classifyTool(raw);
    if (!name) return;
    const row = ensureTool(name, mcp);
    if (!row) return;
    row.calls += 1;
    const ts = finite(ev.ts);
    touchTs(row, ts);
    if (capPending <= 0) return;
    const ck = callKeyOf(ev);
    if (ck && ts !== null) {
      setBounded(pending, ck, { name, mcp, startTs: ts, errorCounted: false, errorTs: null }, capPending);
    }
  }

  function onToolResult(ev) {
    const ts = finite(ev.ts);
    const ck = callKeyOf(ev);
    if (ck && completed.has(ck)) return; // same call id already has a result
    let state = null;
    if (ck) {
      state = pending.get(ck) || null;
      if (state) pending.delete(ck);
    }
    let row = null;
    let name = null;
    let startTs = null;
    let errorCounted = false;
    let errorTs = null;
    if (state) {
      row = tools.get(state.name) || null;
      name = state.name;
      startTs = state.startTs;
      errorCounted = state.errorCounted;
      errorTs = state.errorTs;
    } else {
      // A result without an observed start can only be attributed if the event still names the tool.
      // It never invents a call; only the outcome/latency of an existing tool may be updated.
      const raw = rawToolName(ev);
      if (!raw) {
        if (ck) setBounded(completed, ck, { errorCounted: false, errorTs: null }, capPending);
        return;
      }
      const cl = classifyTool(raw);
      row = cl.name ? tools.get(cl.name) || null : null;
      name = row ? row.name : null;
    }
    if (!row) {
      if (ck) setBounded(completed, ck, { errorCounted: false, errorTs: null }, capPending);
      return;
    }
    const ok = ev.ok !== false;
    if (!ok) {
      if (!errorCounted) {
        addError(row, ts);
        errorCounted = true;
        errorTs = ts;
      }
    } else if (errorCounted) {
      removeError(row, errorTs);
      errorCounted = false;
      errorTs = null;
    }
    if (startTs !== null && ts !== null) {
      const d = ts - startTs;
      if (d <= LATENCY_CAP_MS) {
        row.durations.push(Math.max(0, d));
        if (row.durations.length > MAX_DURATIONS_PER_TOOL) row.durations.shift();
      }
    }
    touchTs(row, ts);
    if (ck && name) setBounded(completed, ck, { errorCounted, errorTs }, capPending);
  }

  function onToolError(ev) {
    const ck = callKeyOf(ev);
    if (!ck) return;
    if (completed.has(ck)) return; // tool_result is authoritative once it lands
    const state = pending.get(ck);
    if (!state || state.errorCounted) return;
    const row = tools.get(state.name);
    if (!row) return;
    const ts = finite(ev.ts);
    addError(row, ts);
    state.errorCounted = true;
    state.errorTs = ts;
    touchTs(row, ts);
  }

  function observe(ev) {
    try {
      if (!isObj(ev)) return;
      const type = ev.type;
      if (type !== 'tool' && type !== 'tool_result' && type !== 'tool_error') return;
      const rawKey = typeof ev.key === 'string' && ev.key ? ev.key.slice(0, KEY_MAX) : null;
      if (rawKey && !remember(rawKey)) return;
      if (type === 'tool') onTool(ev);
      else if (type === 'tool_result') onToolResult(ev);
      else onToolError(ev);
    } catch {
      /* observation must never throw into ingest */
    }
  }

  function snapshot(at = now()) {
    try {
      const a = finite(at);
      const generatedAt = a !== null ? a : finite(now()) ?? 0;
      const rows = [];
      const mcpMap = new Map();
      let totalCalls = 0;
      let totalErrors = 0;
      let totalSamples = 0;

      for (const s of tools.values()) {
        const sorted = s.durations.length > 1 ? [...s.durations].sort((x, y) => x - y) : s.durations;
        rows.push({
          name: s.name,
          mcp: s.mcp,
          calls: s.calls,
          errors: s.errors,
          errorRate: s.calls > 0 ? s.errors / s.calls : null,
          p50Ms: quantile(sorted, 0.5),
          p95Ms: quantile(sorted, 0.95),
          latencySamples: sorted.length,
          lastTs: s.lastTs,
          lastErrorAt: s.lastErrorAt,
        });
        totalCalls += s.calls;
        totalErrors += s.errors;
        totalSamples += sorted.length;

        if (!s.mcp) continue;
        let m = mcpMap.get(s.mcp);
        if (!m) {
          m = { server: s.mcp, calls: 0, errors: 0, tools: 0, durations: [], lastTs: null, lastErrorAt: null };
          mcpMap.set(s.mcp, m);
        }
        m.calls += s.calls;
        m.errors += s.errors;
        m.tools += 1;
        for (const d of s.durations) m.durations.push(d);
        if (s.lastTs !== null) m.lastTs = m.lastTs === null ? s.lastTs : Math.max(m.lastTs, s.lastTs);
        if (s.lastErrorAt !== null) m.lastErrorAt = m.lastErrorAt === null ? s.lastErrorAt : Math.max(m.lastErrorAt, s.lastErrorAt);
      }

      rows.sort((a, b) => b.calls - a.calls || cmpStr(a.name, b.name));
      const toolRows = rows.slice(0, capTools);

      const mcpRows = [];
      for (const m of mcpMap.values()) {
        const sorted = m.durations.length > 1 ? m.durations.slice().sort((x, y) => x - y) : m.durations;
        mcpRows.push({
          server: m.server,
          calls: m.calls,
          errors: m.errors,
          errorRate: m.calls > 0 ? m.errors / m.calls : null,
          p50Ms: quantile(sorted, 0.5),
          p95Ms: quantile(sorted, 0.95),
          latencySamples: sorted.length,
          tools: m.tools,
          lastTs: m.lastTs,
          lastErrorAt: m.lastErrorAt,
        });
      }
      mcpRows.sort((a, b) => b.calls - a.calls || cmpStr(a.server, b.server));

      return {
        generatedAt,
        tools: toolRows,
        mcp: mcpRows.slice(0, capMcp),
        totals: { calls: totalCalls, errors: totalErrors, latencySamples: totalSamples },
      };
    } catch {
      const a = finite(at);
      return {
        generatedAt: a !== null ? a : finite(now()) ?? 0,
        tools: [],
        mcp: [],
        totals: { calls: 0, errors: 0, latencySamples: 0 },
      };
    }
  }

  return { observe, snapshot };
}
