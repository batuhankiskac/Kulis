// lib/export.js - pure share-card models, Markdown/JSON exports and local downloads.
// Invariants (for the AI maintainer):
//  - PNG card models are anonymous: no session title, project, cwd, vault path, file name, event title or
//    transcript text ever reaches them. Harness/model names and aggregate metrics are allowed.
//  - Markdown/JSON exports carry only visible summary fields (already masked by the caller under Curtain);
//    raw transcripts, tool arguments, prompts and activity text are never included.
//  - Every builder tolerates null/garbage input, clips strings/lists, never returns NaN/undefined, and treats
//    unknown cost as unpriced (null), never $0.
//  - Canvas drawing uses system fonts only, fixed 1200x630, guards every ctx call; downloadText is local only.
import { fmtUsd, fmtTokens, fmtDuration, fmtPct, fmtTps, fmtLocalDate, hLabel, shortModel, clip, head } from './format.js';

export const CARD_W = 1200;
export const CARD_H = 630;
export const EVENT_LABEL = {
  session_started: 'Session started',
  session_finished: 'Session finished',
  waiting_started: 'Waiting started',
  waiting_resolved: 'Waiting resolved',
  alert: 'Alert',
  record: 'Record',
};

const DASH = '—';
const fin = (v) => typeof v === 'number' && Number.isFinite(v);
const numOrNull = (v) => (fin(v) ? v : null);
const nonNeg = (v) => (fin(v) && v >= 0 ? v : null);
const str = (v, max = 120) => (typeof v === 'string' && v ? head(v, max) : null);
const inline = (v, max = 120) => (typeof v === 'string' && v ? clip(v.replace(/\s+/g, ' ').trim(), max) : '');
const textOr = (v, max, fallback = DASH) => inline(v, max) || fallback;
const iso = (ts) => (fin(ts) ? (() => { try { return new Date(ts).toISOString(); } catch { return DASH; } })() : DASH);

/** Human label for a day-feed event type. */
export function eventLabel(type) {
  if (typeof type !== 'string' || !type) return 'Event';
  return EVENT_LABEL[type] ?? clip(type, 32);
}

function sumTokens(t) {
  if (!t || typeof t !== 'object') return null;
  let sum = 0, any = false;
  for (const k of ['in', 'out', 'cacheRead', 'cacheWrite']) {
    const v = t[k];
    if (fin(v) && v > 0) { sum += v; any = true; }
  }
  if (fin(t.total)) return Math.max(0, t.total);
  return any ? sum : (Object.keys(t).length ? 0 : null);
}

function tokenTotalOf(t) {
  if (fin(t)) return Math.max(0, t);
  if (t && typeof t === 'object') {
    if (fin(t.total)) return Math.max(0, t.total);
    const summed = sumTokens(t);
    return summed === null ? 0 : summed;
  }
  return null;
}

function costModel(c) {
  const src = c && typeof c === 'object' ? c : {};
  const basis = src.basis === 'billed' || src.basis === 'notional' ? src.basis : src.basis === 'unpriced' ? 'unpriced' : null;
  // basis === 'unpriced' is authoritative even if the server sent numeric zeroes (R9-04); other finite
  // amounts are kept as given (a missing basis does not hide known numbers).
  const apiEquivalentUsd = basis !== 'unpriced' && fin(src.apiEquivalentUsd) ? Math.max(0, src.apiEquivalentUsd) : null;
  const billedUsd = basis !== 'unpriced' && fin(src.billedUsd) ? Math.max(0, src.billedUsd) : null;
  return { basis, apiEquivalentUsd, billedUsd, partial: src.partial === true };
}

function filesCount(detail) {
  if (!detail || typeof detail !== 'object' || !Array.isArray(detail.files)) return null;
  const more = nonNeg(detail.filesMore);
  return detail.files.length + (more === null ? 0 : Math.floor(more));
}

/**
 * Anonymous session card model. No title, project, cwd, paths, file names or session id.
 * Missing metrics stay null; unpriced cost stays basis 'unpriced' with null amounts.
 */
export function sessionCardModel(session, detail) {
  const s = session && typeof session === 'object' ? session : {};
  const d = detail && typeof detail === 'object' ? detail : {};
  const startedAt = numOrNull(s.startedAt);
  const endTs = numOrNull(s.lastActivityAt);
  const durationMs = startedAt !== null && endTs !== null ? Math.max(0, endTs - startedAt) : null;
  const tokensTotal = s.tokens && typeof s.tokens === 'object' ? tokenTotalOf(s.tokens) : null;
  const sp = s.speed && typeof s.speed === 'object' ? s.speed : null;
  const ctx = s.ctx && typeof s.ctx === 'object' ? s.ctx : null;
  const stuckReason = str(s.stuck?.reason ?? d.stuckLast?.reason, 24);
  const attentionKind = str(s.attention?.kind, 24);
  const children = Array.isArray(s.children) ? s.children.length : null;
  return {
    kind: 'session',
    anonymous: true,
    harness: str(s.harness, 40),
    model: str(s.model, 80),
    status: str(s.status, 24),
    startedAt,
    durationMs,
    tokensTotal,
    cost: costModel(s.cost),
    speedTps: sp && fin(sp.tps) && sp.tps > 0 ? sp.tps : null,
    speedBasis: sp ? str(sp.basis, 16) : null,
    cacheRatio: fin(s.cache?.ratio) ? Math.min(1, Math.max(0, s.cache.ratio)) : null,
    subagents: children,
    filesEdited: filesCount(d),
    contextPct: ctx && fin(ctx.pct) ? Math.min(100, Math.max(0, ctx.pct)) : null,
    stuck: stuckReason,
    attention: attentionKind,
  };
}

function topFromList(list) {
  const rows = Array.isArray(list) ? list.filter((r) => r && typeof r === 'object' && typeof r.name === 'string' && r.name) : [];
  if (!rows.length) return null;
  let best = null, bestVal = -1;
  for (const r of rows) {
    const val = fin(r.tokens?.total) ? r.tokens.total : fin(r.tokens) ? r.tokens : fin(r.tokens?.in) ? r.tokens.in : 0;
    if (val > bestVal) { bestVal = val; best = r.name; }
  }
  return str(best, 80);
}

function topFromEvents(events, field) {
  const counts = new Map();
  for (const e of events) {
    const v = e && typeof e === 'object' ? e[field] : null;
    if (typeof v !== 'string' || !v) continue;
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  let best = null, bestN = 0;
  for (const [name, n] of counts) {
    if (n > bestN || (n === bestN && best !== null && name < best)) { best = name; bestN = n; }
  }
  return str(best, 80);
}

function totalsFromPayload(p) {
  // Primary shape: /api/today totals {sessions, tokens, apiEquivalentUsd, billedUsd, partial}.
  // Fallbacks accept stats-like windows for tolerance (stats.windows.today, or legacy today field).
  const cand = p.totals && typeof p.totals === 'object' ? p.totals
    : p.today && typeof p.today === 'object' ? p.today
      : p.stats?.windows?.today && typeof p.stats.windows.today === 'object' ? p.stats.windows.today
        : null;
  if (!cand) return { sessions: null, tokensTotal: null, apiEquivalentUsd: null, billedUsd: null, partial: false };
  const tokensRaw = cand.tokens;
  const tokensTotal = tokenTotalOf(tokensRaw);
  const basis = cand.basis === 'unpriced' ? 'unpriced' : null;
  const api = basis === 'unpriced' ? null : (fin(cand.apiEquivalentUsd) ? Math.max(0, cand.apiEquivalentUsd) : null);
  const billed = fin(cand.billedUsd) ? Math.max(0, cand.billedUsd) : null;
  return {
    sessions: nonNeg(cand.sessions) !== null ? Math.floor(cand.sessions) : nonNeg(cand.sessionCount) !== null ? Math.floor(cand.sessionCount) : null,
    tokensTotal,
    apiEquivalentUsd: api,
    billedUsd: billed,
    partial: cand.partial === true,
  };
}

/** Anonymous day card model: date, counts, totals, top model/harness. Never project names or event titles. */
export function dayCardModel(todayPayload) {
  const p = todayPayload && typeof todayPayload === 'object' ? todayPayload : {};
  const events = Array.isArray(p.events) ? p.events.filter((e) => e && typeof e === 'object') : [];
  const sum = p.summary && typeof p.summary === 'object' ? p.summary : {};
  const count = (k) => (nonNeg(sum[k]) !== null ? Math.floor(sum[k]) : null);
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(p.day ?? '')) ? p.day : fin(p.generatedAt) ? fmtLocalDate(p.generatedAt) || null : null;
  const totals = totalsFromPayload(p);
  const topRaw = p.top && typeof p.top === 'object' ? p.top : {};
  const statsTop = p.stats?.byWindow?.today && typeof p.stats.byWindow.today === 'object' ? p.stats.byWindow.today : null;
  const topModel = str(topRaw.model, 80) || topFromList(statsTop?.model) || topFromEvents(events, 'model');
  const topHarness = str(topRaw.harness, 40) || topFromList(statsTop?.harness) || topFromEvents(events, 'harness');
  return {
    kind: 'day',
    anonymous: true,
    day,
    date: day,
    generatedAt: numOrNull(p.generatedAt),
    counts: {
      started: count('started'),
      finished: count('finished'),
      waitingStarted: count('waitingStarted'),
      waitingResolved: count('waitingResolved'),
      alerts: count('alerts'),
      records: count('records'),
    },
    events: Array.isArray(p.events) ? events.length : null,
    totals,
    top: { model: topModel, harness: topHarness },
  };
}

// ---- canvas drawing ---------------------------------------------------------------------------
const FONT_SANS = '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif';
const FONT_MONO = 'ui-monospace, "SF Mono", Menlo, Consolas, monospace';

function call(ctx, name, ...args) {
  try { if (typeof ctx?.[name] === 'function') return ctx[name](...args); } catch { /* optional ctx feature */ }
  return undefined;
}
function setProp(ctx, key, val) { try { ctx[key] = val; } catch { /* frozen fake ctx */ } }

function fit(ctx, text, maxW) {
  let s = String(text ?? '');
  try {
    if (typeof ctx?.measureText === 'function') {
      for (let i = 0; i < 12 && s.length > 4; i++) {
        const m = ctx.measureText(s);
        if (!m || !fin(m.width) || m.width <= maxW) break;
        s = head(s, Math.max(4, Math.floor(s.length * 0.85))) + '…';
      }
    }
  } catch { /* no measuring: clip by character count */ }
  return clip(s, 64);
}

function startCard(canvas, { title, subtitle, accent = '#f08a5d' }) {
  if (!canvas || typeof canvas.getContext !== 'function') return null;
  let ctx;
  try { ctx = canvas.getContext('2d'); } catch { return null; }
  if (!ctx) return null;
  try {
    canvas.width = CARD_W;
    canvas.height = CARD_H;
  } catch { /* fixed canvas attributes may be read-only in hostile hosts */ }
  try {
    setProp(ctx, 'fillStyle', '#0b0a12');
    call(ctx, 'fillRect', 0, 0, CARD_W, CARD_H);
    setProp(ctx, 'fillStyle', accent);
    call(ctx, 'fillRect', 0, 0, CARD_W, 10);
    setProp(ctx, 'fillStyle', '#ece8f5');
    setProp(ctx, 'font', `700 54px ${FONT_SANS}`);
    setProp(ctx, 'textBaseline', 'alphabetic');
    call(ctx, 'fillText', fit(ctx, title, CARD_W - 144), 72, 112);
    if (subtitle) {
      setProp(ctx, 'fillStyle', '#9a93b0');
      setProp(ctx, 'font', `500 26px ${FONT_SANS}`);
      call(ctx, 'fillText', fit(ctx, subtitle, CARD_W - 144), 72, 156);
    }
  } catch { return null; }
  return ctx;
}

function drawTiles(ctx, tiles) {
  const cols = 4;
  const x0 = 72, y0 = 206;
  const gap = 18;
  const w = Math.floor((CARD_W - x0 * 2 - gap * (cols - 1)) / cols);
  const h = 150;
  tiles.slice(0, 8).forEach((t, i) => {
    const x = x0 + (i % cols) * (w + gap);
    const y = y0 + Math.floor(i / cols) * (h + gap);
    setProp(ctx, 'fillStyle', '#15121f');
    call(ctx, 'fillRect', x, y, w, h);
    setProp(ctx, 'strokeStyle', '#2a2438');
    setProp(ctx, 'lineWidth', 1);
    call(ctx, 'strokeRect', x + 0.5, y + 0.5, w - 1, h - 1);
    setProp(ctx, 'fillStyle', '#9a93b0');
    setProp(ctx, 'font', `600 18px ${FONT_SANS}`);
    call(ctx, 'fillText', fit(ctx, t.label, w - 36), x + 18, y + 38);
    setProp(ctx, 'fillStyle', '#ece8f5');
    setProp(ctx, 'font', `700 34px ${FONT_MONO}`);
    call(ctx, 'fillText', fit(ctx, t.value, w - 36), x + 18, y + 92);
    if (t.sub) {
      setProp(ctx, 'fillStyle', '#6a6382');
      setProp(ctx, 'font', `500 16px ${FONT_SANS}`);
      call(ctx, 'fillText', fit(ctx, t.sub, w - 36), x + 18, y + 124);
    }
  });
}

function drawFooter(ctx, text, extra) {
  setProp(ctx, 'fillStyle', '#9a93b0');
  setProp(ctx, 'font', `500 20px ${FONT_SANS}`);
  call(ctx, 'fillText', fit(ctx, extra || '', CARD_W - 144 - 300), 72, 574);
  setProp(ctx, 'fillStyle', '#6a6382');
  setProp(ctx, 'font', `500 18px ${FONT_SANS}`);
  call(ctx, 'fillText', fit(ctx, text, 320), CARD_W - 72 - 320, 574);
}

function sessionCostTile(cost) {
  const c = cost ?? {};
  let value = DASH, sub = 'unknown';
  if (c.basis === 'unpriced') { value = 'unpriced'; sub = 'unknown, not zero'; }
  else if (c.basis === 'billed' && c.billedUsd !== null) { value = fmtUsd(c.billedUsd) + (c.partial ? '+' : ''); sub = 'billed'; }
  else if (c.apiEquivalentUsd !== null) { value = fmtUsd(c.apiEquivalentUsd) + (c.partial ? '+' : ''); sub = c.basis === 'billed' ? 'billed (API-equiv.)' : 'API-equiv.'; }
  else if (c.basis === 'billed') { value = DASH; sub = 'billed unknown'; }
  return { label: 'Cost', value, sub };
}

/** Draw a session share card (1200x630). Returns true when a 2d context was drawn. */
export function drawSessionCard(canvas, model) {
  const m = model && typeof model === 'object' ? model : sessionCardModel(model, null);
  const sub = [m.harness ? hLabel(m.harness) : null, m.model ? shortModel(m.model) : null].filter(Boolean).join(' · ') || 'Anonymous session';
  const ctx = startCard(canvas, { title: 'Session', subtitle: sub, accent: '#f08a5d' });
  if (!ctx) return false;
  try {
    const cost = sessionCostTile(m.cost);
    drawTiles(ctx, [
      { label: 'Run time', value: m.durationMs === null ? DASH : fmtDuration(m.durationMs) },
      { label: 'Tokens', value: m.tokensTotal === null ? DASH : fmtTokens(m.tokensTotal) },
      cost,
      { label: 'Speed', value: m.speedTps === null ? DASH : fmtTps(m.speedTps, m.speedBasis), sub: m.speedBasis === 'estimated' ? 'estimated' : m.speedBasis === 'measured' ? 'measured' : '' },
      { label: 'Cache', value: m.cacheRatio === null ? DASH : fmtPct(m.cacheRatio), sub: 'prompt cache hit' },
      { label: 'Subagents', value: m.subagents === null ? DASH : String(m.subagents) },
      { label: 'Files edited', value: m.filesEdited === null ? DASH : String(m.filesEdited) },
      { label: 'Context', value: m.contextPct === null ? DASH : fmtPct(m.contextPct / 100), sub: 'last prompt' },
    ]);
    const notes = [];
    if (m.stuck) notes.push(`Stuck: ${m.stuck}`);
    if (m.attention && m.attention !== 'tool-quiet') notes.push('Needs attention');
    if (m.status) notes.push(m.status === 'finished' ? 'Finished' : m.status);
    drawFooter(ctx, 'Kulis · anonymous session card', notes.join(' · '));
    return true;
  } catch { return false; }
}

function dayCostTile(totals) {
  const t = totals ?? {};
  if (t.apiEquivalentUsd !== null && t.apiEquivalentUsd !== undefined) return { label: 'Today cost', value: fmtUsd(t.apiEquivalentUsd) + (t.partial ? '+' : ''), sub: 'API-equiv.' };
  if (t.billedUsd !== null && t.billedUsd !== undefined) return { label: 'Today cost', value: fmtUsd(t.billedUsd) + (t.partial ? '+' : ''), sub: 'billed' };
  if (t.tokensTotal !== null) return { label: 'Today cost', value: 'unpriced', sub: 'unknown, not zero' };
  return { label: 'Today cost', value: DASH, sub: 'unknown' };
}

/** Draw a day share card (1200x630). Returns true when a 2d context was drawn. */
export function drawDayCard(canvas, model) {
  const m = model && typeof model === 'object' ? model : dayCardModel(model);
  const c = m.counts ?? {};
  const top = m.top ?? {};
  const subParts = [m.day, top.model ? `Top model: ${shortModel(top.model)}` : null, top.harness ? `Top harness: ${hLabel(top.harness)}` : null].filter(Boolean);
  const ctx = startCard(canvas, { title: 'Today', subtitle: subParts.join(' · ') || 'No data yet', accent: '#7aa2ff' });
  if (!ctx) return false;
  try {
    const countText = (v) => (v === null || v === undefined ? DASH : String(v));
    const waiting = (c.waitingStarted === null || c.waitingStarted === undefined) && (c.waitingResolved === null || c.waitingResolved === undefined)
      ? DASH
      : `${countText(c.waitingStarted)} / ${countText(c.waitingResolved)}`;
    drawTiles(ctx, [
      { label: 'Started', value: countText(c.started), sub: c.started === null ? 'unknown' : 'sessions' },
      { label: 'Finished', value: countText(c.finished), sub: c.finished === null ? 'unknown' : 'sessions' },
      { label: 'Waiting', value: waiting, sub: 'started / resolved' },
      { label: 'Alerts', value: countText(c.alerts), sub: c.alerts === null ? 'unknown' : 'raised' },
      { label: 'Records', value: countText(c.records), sub: c.records === null ? 'unknown' : 'new records' },
      { label: 'Sessions', value: countText(m.totals?.sessions), sub: 'seen today' },
      { label: 'Tokens', value: m.totals?.tokensTotal === null || m.totals?.tokensTotal === undefined ? DASH : fmtTokens(m.totals.tokensTotal) },
      dayCostTile(m.totals),
    ]);
    drawFooter(ctx, 'Kulis · anonymous day card', m.day ? `Today · ${m.day}` : 'Today');
    return true;
  } catch { return false; }
}

// ---- Markdown / JSON exports ------------------------------------------------------------------
function baseName(p) {
  const parts = String(p ?? '').split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

function exportTokens(t) {
  const src = t && typeof t === 'object' ? t : {};
  const pick = (k) => (fin(src[k]) && src[k] >= 0 ? src[k] : 0);
  const out = { in: pick('in'), out: pick('out'), cacheRead: pick('cacheRead'), cacheWrite: pick('cacheWrite') };
  out.total = fin(src.total) && src.total >= 0 ? src.total : out.in + out.out + out.cacheRead + out.cacheWrite;
  return out;
}

function sessionExportData(session, detail) {
  const s = session && typeof session === 'object' ? session : {};
  const d = detail && typeof detail === 'object' ? detail : {};
  const files = Array.isArray(d.files)
    ? d.files.filter((f) => f && typeof f === 'object' && typeof f.path === 'string' && f.path).slice(0, 20).map((f) => ({
      name: clip(baseName(f.path) || 'file', 120),
      edits: fin(f.edits) && f.edits >= 0 ? Math.floor(f.edits) : 0,
    }))
    : [];
  const notes = Array.isArray(d.vaultNotes)
    ? d.vaultNotes.filter((n) => n && typeof n === 'object' && typeof n.path === 'string' && n.path).slice(0, 20).map((n) => ({
      path: clip(n.path, 200),
      edits: fin(n.edits) && n.edits >= 0 ? Math.floor(n.edits) : 0,
    }))
    : [];
  const startedAt = numOrNull(s.startedAt), lastActivityAt = numOrNull(s.lastActivityAt);
  const cost = costModel(s.cost);
  const sp = s.speed && typeof s.speed === 'object' ? s.speed : null;
  const ctx = s.ctx && typeof s.ctx === 'object' ? s.ctx : null;
  const stuckLast = d.stuckLast && typeof d.stuckLast === 'object' && typeof d.stuckLast.reason === 'string'
    ? { reason: clip(d.stuckLast.reason, 24), since: numOrNull(d.stuckLast.since), until: numOrNull(d.stuckLast.until), episodes: nonNeg(d.stuckLast.episodes) }
    : null;
  const data = {
    v: 1,
    kind: 'session',
    id: str(s.id, 120),
    title: str(s.title, 200),
    project: str(s.project, 120),
    harness: str(s.harness, 40),
    model: str(s.model, 120),
    provider: str(s.provider, 80),
    status: str(s.status, 24),
    startedAt,
    lastActivityAt,
    durationMs: startedAt !== null && lastActivityAt !== null ? Math.max(0, lastActivityAt - startedAt) : null,
    tokens: exportTokens(s.tokens),
    cost,
    speed: sp && (fin(sp.tps) || fin(sp.ttftMs))
      ? { tps: fin(sp.tps) ? sp.tps : null, basis: str(sp.basis, 16), ttftMs: fin(sp.ttftMs) ? sp.ttftMs : null }
      : null,
    cache: s.cache && typeof s.cache === 'object'
      ? { ratio: fin(s.cache.ratio) ? s.cache.ratio : null, savedUsd: fin(s.cache.savedUsd) ? s.cache.savedUsd : null }
      : null,
    context: ctx
      ? { tokens: numOrNull(ctx.tokens), pct: numOrNull(ctx.pct), window: numOrNull(ctx.window), level: str(ctx.level, 16) }
      : null,
    subagents: Array.isArray(s.children) ? s.children.length : null,
    filesEdited: filesCount(d),
    files: files.length ? files : null,
    vaultNotes: notes.length ? notes : null,
    stuck: s.stuck && typeof s.stuck === 'object' ? { reason: str(s.stuck.reason, 24), since: numOrNull(s.stuck.since) } : null,
    stuckLast,
    attention: s.attention && typeof s.attention === 'object' ? { kind: str(s.attention.kind, 24), since: numOrNull(s.attention.since) } : null,
    progress: s.progress && typeof s.progress === 'object'
      ? { done: nonNeg(s.progress.done), total: nonNeg(s.progress.total), source: str(s.progress.source, 24), agents: nonNeg(s.progress.subagents) }
      : null,
    errors: fin(s.errors?.count) ? { count: Math.max(0, Math.floor(s.errors.count)) } : null,
  };
  return data;
}

function costText(c) {
  if (!c || !c.basis) return '—';
  if (c.basis === 'unpriced') return 'unpriced (unknown, not zero)';
  if (c.basis === 'billed') {
    const billed = c.billedUsd !== null ? `Billed ${fmtUsd(c.billedUsd)}` : 'Billed unknown';
    const api = c.apiEquivalentUsd !== null ? ` (API-equiv. ${fmtUsd(c.apiEquivalentUsd)})` : '';
    return `${billed}${api}${c.partial ? ' — partial, lower bound' : ''}`;
  }
  return `API-equivalent ${c.apiEquivalentUsd !== null ? fmtUsd(c.apiEquivalentUsd) : 'unknown'}${c.partial ? ' (partial, lower bound)' : ''}`;
}

/** Bounded Markdown summary of one session. No transcript, tool arguments, activity text or raw cwd. */
export function sessionMarkdown(session, detail) {
  const d = sessionExportData(session, detail);
  const lines = [];
  lines.push(`# ${textOr(d.title, 160, 'Session')}`);
  lines.push('');
  const kv = (label, value) => lines.push(`- **${label}**: ${value}`);
  kv('Project', textOr(d.project, 120));
  kv('Harness', d.harness ? hLabel(d.harness) : DASH);
  kv('Model', d.model ? shortModel(d.model) : DASH);
  if (d.provider) kv('Provider', textOr(d.provider, 80));
  kv('Status', textOr(d.status, 24));
  kv('Started', iso(d.startedAt));
  kv('Last activity', iso(d.lastActivityAt));
  kv('Run time', d.durationMs === null ? DASH : fmtDuration(d.durationMs));
  kv('Cost', costText(d.cost));
  if (d.speed) kv('Speed', d.speed.tps !== null ? fmtTps(d.speed.tps, d.speed.basis) : DASH);
  if (d.cache) kv('Cache', d.cache.ratio !== null ? fmtPct(d.cache.ratio) : DASH);
  if (d.context) kv('Context', d.context.pct !== null ? `${Math.round(d.context.pct * 10) / 10}%` : d.context.tokens !== null ? fmtTokens(d.context.tokens) : DASH);
  if (d.subagents !== null) kv('Subagents', String(d.subagents));
  if (d.filesEdited !== null) kv('Files edited', String(d.filesEdited));
  if (d.stuck || d.stuckLast) kv('Stuck', textOr(d.stuck?.reason ?? d.stuckLast?.reason, 24));
  if (d.attention) kv('Attention', textOr(d.attention.kind, 24));
  if (d.errors) kv('Errors', String(d.errors.count));
  lines.push('');
  lines.push('## Tokens');
  lines.push('');
  lines.push(`- Input: ${fmtTokens(d.tokens.in)}`);
  lines.push(`- Output: ${fmtTokens(d.tokens.out)}`);
  lines.push(`- Cache read: ${fmtTokens(d.tokens.cacheRead)}`);
  lines.push(`- Cache write: ${fmtTokens(d.tokens.cacheWrite)}`);
  lines.push(`- Total: ${fmtTokens(d.tokens.total)}`);
  if (d.files && d.files.length) {
    lines.push('');
    lines.push('## Files edited');
    lines.push('');
    for (const f of d.files) lines.push(`- ${clip(f.name, 120)} (×${f.edits})`);
  }
  if (d.vaultNotes && d.vaultNotes.length) {
    lines.push('');
    lines.push('## Notes edited');
    lines.push('');
    for (const n of d.vaultNotes) lines.push(`- ${clip(n.path, 200)} (×${n.edits})`);
  }
  lines.push('');
  lines.push('_Exported from Kulis. Summary only: no transcript or tool arguments._');
  return lines.join('\n') + '\n';
}

/** Bounded JSON string for one session. */
export function sessionJson(session, detail) {
  return JSON.stringify(sessionExportData(session, detail), null, 2);
}

function dayEvents(todayPayload) {
  const p = todayPayload && typeof todayPayload === 'object' ? todayPayload : {};
  const raw = Array.isArray(p.events) ? p.events : [];
  return raw
    .filter((e) => e && typeof e === 'object')
    .slice(0, 300)
    .map((e, i) => {
      const out = {
        id: e.id !== undefined && e.id !== null ? clip(String(e.id), 80) : String(i),
        type: str(e.type, 32),
        ts: numOrNull(e.ts),
      };
      for (const k of ['sessionId', 'harness', 'project', 'model', 'title', 'level', 'alertKind', 'recordName', 'waitKind']) {
        const v = str(e[k], k === 'title' ? 200 : 120);
        if (v !== null) out[k] = v;
      }
      if (e.waitMs !== undefined) out.waitMs = nonNeg(e.waitMs);
      if (e.value !== undefined && e.value !== null) {
        const v = fin(e.value) ? e.value : typeof e.value === 'string' ? head(e.value, 60) : null;
        if (v !== null) out.value = v;
      }
      return out;
    })
    .sort((a, b) => ((b.ts ?? 0) - (a.ts ?? 0)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function dayExportData(todayPayload) {
  const p = todayPayload && typeof todayPayload === 'object' ? todayPayload : {};
  const model = dayCardModel(p);
  const events = dayEvents(p);
  return {
    v: 1,
    kind: 'day',
    day: model.day,
    generatedAt: model.generatedAt,
    summary: model.counts,
    totals: {
      sessions: model.totals.sessions,
      tokens: exportTokens(totalsTokens(p)),
      apiEquivalentUsd: model.totals.apiEquivalentUsd,
      billedUsd: model.totals.billedUsd,
      partial: model.totals.partial,
    },
    top: { model: model.top.model, harness: model.top.harness },
    events,
  };
}

function totalsTokens(p) {
  const cand = p.totals && typeof p.totals === 'object' ? p.totals : p.today && typeof p.today === 'object' ? p.today : null;
  const t = cand?.tokens;
  if (t && typeof t === 'object') return t;
  return fin(t) ? { total: t } : {};
}

function eventLine(e) {
  const time = fin(e.ts) ? (() => { try { const d = new Date(e.ts); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; } catch { return DASH; } })() : DASH;
  const bits = [eventLabel(e.type)];
  if (e.type === 'session_started' || e.type === 'session_finished') {
    if (e.title) bits.push(clip(e.title, 120));
    const meta = [e.project, e.harness, e.model ? shortModel(e.model) : null].filter(Boolean).map((x) => clip(String(x), 80));
    if (meta.length) bits.push(`(${meta.join(' · ')})`);
  } else if (e.type === 'waiting_started' || e.type === 'waiting_resolved') {
    if (e.waitKind) bits.push(clip(e.waitKind, 40));
    if (fin(e.waitMs)) bits.push(`waited ${fmtDuration(e.waitMs)}`);
  } else if (e.type === 'alert') {
    if (e.level) bits.push(`[${clip(e.level, 20)}]`);
    if (e.alertKind) bits.push(clip(e.alertKind, 40));
  } else if (e.type === 'record') {
    if (e.recordName) bits.push(clip(e.recordName, 60));
    if (e.value !== undefined && e.value !== null) bits.push(`= ${clip(String(e.value), 60)}`);
  }
  return `- ${time} ${bits.join(' ')}`.trim();
}

/** Bounded Markdown summary of a day from the /api/today payload. */
export function dayMarkdown(todayPayload) {
  const d = dayExportData(todayPayload);
  const lines = [];
  lines.push(`# Today${d.day ? ` — ${d.day}` : ''}`);
  if (d.generatedAt) lines.push(`Generated ${iso(d.generatedAt)}`);
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push(`- Started: ${d.summary.started === null ? DASH : d.summary.started}`);
  lines.push(`- Finished: ${d.summary.finished === null ? DASH : d.summary.finished}`);
  lines.push(`- Waiting started: ${d.summary.waitingStarted === null ? DASH : d.summary.waitingStarted}`);
  lines.push(`- Waiting resolved: ${d.summary.waitingResolved === null ? DASH : d.summary.waitingResolved}`);
  lines.push(`- Alerts: ${d.summary.alerts === null ? DASH : d.summary.alerts}`);
  lines.push(`- Records: ${d.summary.records === null ? DASH : d.summary.records}`);
  lines.push('');
  lines.push('## Totals');
  lines.push('');
  lines.push(`- Sessions: ${d.totals.sessions === null ? DASH : d.totals.sessions}`);
  lines.push(`- Tokens: ${fmtTokens(d.totals.tokens.total)}`);
  lines.push(`- API-equivalent cost: ${d.totals.apiEquivalentUsd === null ? 'unpriced' : fmtUsd(d.totals.apiEquivalentUsd) + (d.totals.partial ? '+' : '')}`);
  lines.push(`- Billed: ${d.totals.billedUsd === null ? DASH : fmtUsd(d.totals.billedUsd) + (d.totals.partial ? '+' : '')}`);
  lines.push(`- Top model: ${d.top.model ? shortModel(d.top.model) : DASH}`);
  lines.push(`- Top harness: ${d.top.harness ? hLabel(d.top.harness) : DASH}`);
  lines.push('');
  lines.push('## Events');
  lines.push('');
  if (!d.events.length) lines.push('No events recorded today.');
  else for (const e of d.events.slice(0, 200)) lines.push(eventLine(e));
  lines.push('');
  lines.push('_Exported from Kulis. Visible feed fields only._');
  return lines.join('\n') + '\n';
}

/** Bounded JSON string of a day from the /api/today payload. */
export function dayJson(todayPayload) {
  return JSON.stringify(dayExportData(todayPayload), null, 2);
}

// ---- local downloads --------------------------------------------------------------------------
function safeFileName(name) {
  const raw = typeof name === 'string' ? name : '';
  const cleaned = raw.replace(/[\\/:*?"<>|\u0000-\u001F]+/g, '-').replace(/^[-.\s]+|[-.\s]+$/g, '').trim();
  return clip(cleaned, 120) || 'kulis.txt';
}

/** Save text as a local download (Blob URL + temporary anchor). Returns false when the browser lacks support. */
export function downloadText(name, text, mime = 'text/plain;charset=utf-8') {
  try {
    const doc = globalThis.document;
    const Blob_ = globalThis.Blob;
    const URL_ = globalThis.URL;
    if (!doc || typeof doc.createElement !== 'function' || typeof Blob_ !== 'function' || typeof URL_?.createObjectURL !== 'function') return false;
    const blob = new Blob_([String(text ?? '')], { type: mime || 'text/plain;charset=utf-8' });
    const url = URL_.createObjectURL(blob);
    const a = doc.createElement('a');
    a.href = url;
    a.download = safeFileName(name);
    a.rel = 'noopener';
    (doc.body ?? doc.documentElement)?.append?.(a);
    a.click?.();
    a.remove?.();
    const handle = setTimeout(() => { try { URL_.revokeObjectURL?.(url); } catch { /* already gone */ } }, 10_000);
    if (handle && typeof handle.unref === 'function') handle.unref();
    return true;
  } catch { return false; }
}
