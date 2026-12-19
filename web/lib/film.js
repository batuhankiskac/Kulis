// lib/film.js - pure model for the session film (merged replay of usage calls and timeline events).
// Invariants: no DOM, no clock; never throws on missing or malformed fields; returns plain objects/numbers/strings.
// Cumulative API-equivalent cost and context fill are carried forward in time; unknown cost is null, never 0.
import { clip } from './format.js';

const MAX_FRAMES = 1200;
const TEXT_MAX = 200;
const fin = (v) => typeof v === 'number' && Number.isFinite(v);
const nonNeg = (v) => (fin(v) && v >= 0 ? v : 0);
const str = (v) => (typeof v === 'string' ? v : '');

/** Prompt size of a call: input + cache read + cache write, or null when no usable token count is present. */
function contextOf(tokens) {
  if (!tokens || typeof tokens !== 'object') return null;
  let sum = 0, seen = false;
  for (const k of ['in', 'cacheRead', 'cacheWrite']) {
    const v = tokens[k];
    if (fin(v) && v >= 0) { sum += v; seen = true; }
  }
  return seen ? sum : null;
}

/**
 * detail: {timeline?:[{ts,type,text,key}], usage?:[{ts,model,provider,tokens,apiEquivalentUsd,...}]}
 * Returns null when neither array yields a usable frame.
 */
export function buildFilm(detail) {
  const events = Array.isArray(detail?.timeline) ? detail.timeline : [];
  const usage = Array.isArray(detail?.usage) ? detail.usage : [];
  const items = [];
  events.forEach((e, i) => {
    if (!e || typeof e !== 'object' || !fin(e.ts)) return;
    items.push({ ts: e.ts, tie: 1, i, kind: 'event', raw: e });
  });
  usage.forEach((u, i) => {
    if (!u || typeof u !== 'object' || !fin(u.ts)) return;
    items.push({ ts: u.ts, tie: 0, i, kind: 'call', raw: u });
  });
  if (!items.length) return null;
  items.sort((a, b) => (a.ts - b.ts) || (a.tie - b.tie) || (a.i - b.i));

  let cum = 0, pricedCalls = 0, unpricedCalls = 0, lastCtx = null, peakContext = null;
  let callCount = 0, eventCount = 0;
  const frames = [];
  for (const it of items) {
    if (it.kind === 'call') {
      const u = it.raw;
      const tok = u.tokens && typeof u.tokens === 'object' ? u.tokens : {};
      const ctx = contextOf(u.tokens);
      if (ctx !== null) { lastCtx = ctx; peakContext = peakContext === null ? ctx : Math.max(peakContext, ctx); }
      const rawUsd = u.apiEquivalentUsd;
      const priced = fin(rawUsd) && rawUsd >= 0;
      if (priced) { cum += rawUsd; pricedCalls++; } else unpricedCalls++;
      callCount++;
      frames.push({
        ts: u.ts,
        kind: 'call',
        text: '',
        type: 'call',
        model: typeof u.model === 'string' ? u.model : null,
        provider: typeof u.provider === 'string' ? u.provider : null,
        in: nonNeg(tok.in),
        out: nonNeg(tok.out),
        cacheRead: nonNeg(tok.cacheRead),
        cacheWrite: nonNeg(tok.cacheWrite),
        contextTokens: ctx,
        apiUsd: priced ? rawUsd : null,
        cumUsd: cum,
        unpriced: !priced,
      });
    } else {
      const e = it.raw;
      eventCount++;
      frames.push({
        ts: e.ts,
        kind: 'event',
        text: clip(str(e.text), TEXT_MAX),
        type: str(e.type) || 'event',
        contextTokens: lastCtx,
        apiUsd: null,
        cumUsd: cum,
        unpriced: false,
      });
    }
  }
  const all = frames;
  const out = all.length > MAX_FRAMES ? all.slice(-MAX_FRAMES) : all;
  return {
    frames: out,
    callCount,
    eventCount,
    peakContext,
    totalUsd: pricedCalls > 0 ? cum : null,
    unpricedCalls,
    firstTs: all[0].ts,
    lastTs: all[all.length - 1].ts,
  };
}
