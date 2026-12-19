/**
 * price-watch.js - watches model price snapshots (input/output USD per million tokens) and reports changes.
 *
 * Why: pricer rates come from bundled data or the optional OpenRouter fallback; when a rate moves, the
 * dashboard can surface the change instead of silently repricing history. Only model names, providers and
 * numbers are kept (no raw rows, no paths or secrets).
 *
 * Maintainer notes (invariants):
 *  - Pure module: never throws; invalid rows are ignored.
 *  - A row is valid when model is a non-empty string and inputPerM/outputPerM are finite numbers >= 0.
 *  - Change detection compares the stored previous snapshot (i/o) using a 1e-12 epsilon; the first
 *    observation of a key never alerts. Snapshot timestamps update on every valid observation.
 *  - At most maxModels snapshots are kept (most recently observed; newest ts then latest insertion order).
 */
const MAX_MODELS = 200;
const MODEL_MAX = 120;
const PROVIDER_MAX = 80;
const EPS = 1e-12;

const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const finiteNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const nonNeg = (v) => { const n = finiteNum(v); return n !== null && n >= 0 ? n : null; };
const clip = (v, max) => {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s ? s.slice(0, max) : null;
};

function keyFor(provider, model) {
  return `${provider ?? ''}|${model}`;
}

function sanitizeState(raw) {
  if (!isObj(raw) || !isObj(raw.models)) return new Map();
  const out = new Map();
  for (const [key, val] of Object.entries(raw.models)) {
    if (typeof key !== 'string' || !key) continue;
    if (!isObj(val)) continue;
    const m = clip(val.m, MODEL_MAX);
    if (!m) continue;
    const i = nonNeg(val.i);
    const o = nonNeg(val.o);
    if (i === null || o === null) continue;
    const p = clip(val.p, PROVIDER_MAX);
    const c = nonNeg(val.c);
    const ts = finiteNum(val.ts) ?? 0;
    out.set(key, { m, p, i, o, c, ts });
  }
  return out;
}

export function createPriceWatch({ maxModels = 200, state = null } = {}) {
  const capModels = Number.isFinite(maxModels) && maxModels > 0 ? Math.floor(maxModels) : MAX_MODELS;
  /** @type {Map<string, {m:string,p:string|null,i:number,o:number,c:number|null,ts:number}>} */
  let map = new Map();

  function bind(raw) {
    const next = sanitizeState(raw);
    if (next.size > capModels) prune(next);
    map = next;
  }

  function prune(target) {
    if (target.size <= capModels) return;
    const rows = [...target.entries()].map(([k, v], idx) => ({ k, v, idx }));
    // Oldest ts first; ties drop earlier-inserted keys first.
    rows.sort((a, b) => a.v.ts - b.v.ts || a.idx - b.idx);
    const drop = rows.length - capModels;
    for (let n = 0; n < drop; n++) target.delete(rows[n].k);
  }

  if (state !== null && state !== undefined) {
    try { bind(state); } catch { map = new Map(); }
  }

  function observe(rows, at = Date.now()) {
    try {
      const changes = [];
      let hadModels = map.size > 0;
      const t = finiteNum(at) ?? Date.now();
      if (!Array.isArray(rows)) {
        return { changes, first: !hadModels };
      }
      for (const row of rows) {
        if (!isObj(row)) continue;
        const model = clip(row.model, MODEL_MAX);
        if (!model) continue;
        const i = nonNeg(row.inputPerM);
        const o = nonNeg(row.outputPerM);
        if (i === null || o === null) continue;
        const provider = clip(row.provider, PROVIDER_MAX);
        const c = nonNeg(row.cacheReadPerM);
        const key = keyFor(provider, model);
        const prev = map.get(key);
        if (prev && (Math.abs(prev.i - i) > EPS || Math.abs(prev.o - o) > EPS)) {
          changes.push({
            key,
            model,
            provider,
            from: { inputPerM: prev.i, outputPerM: prev.o },
            to: { inputPerM: i, outputPerM: o },
          });
        }
        // Refresh insertion order (delete + set) so the model cap evicts least recently observed rows.
        map.delete(key);
        map.set(key, { m: model, p: provider, i, o, c, ts: t });
        prune(map);
      }
      return { changes, first: !hadModels && changes.length === 0 };
    } catch {
      return { changes: [], first: false };
    }
  }

  function exportState() {
    try {
      if (!map.size) return null;
      const models = {};
      for (const [k, v] of map) models[k] = { m: v.m, p: v.p, i: v.i, o: v.o, c: v.c, ts: v.ts };
      return { models };
    } catch {
      return null;
    }
  }

  return { observe, exportState };
}
