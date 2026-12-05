/**
 * adapters/vibe.js - Mistral Vibe adapter (pure parser, best-effort).
 *
 * Source (read-only): ~/.vibe/logs/session/** (JSON / JSONL). Format is not formally known, so the
 * parser is generic and tolerant. Never touched: ~/.vibe/*cache.json (whoami, managed config),
 * logs/session/active/** (lock/registry files), vibe.log, vibehistory.
 *
 * Invariants:
 *  - Pure; discover lists/stats only; never throws. Unrecognised records are counted in
 *    ctx.fileState.unknown.
 *  - Only `*.jsonl` is tailed as 'jsonl'. Other `.json` files (e.g. a per-session meta.json that is
 *    pretty-printed and cannot be tailed line by line) are listed as kind 'mtime'.
 *  - If nothing is recognised the session still exists via a `vibe:<hint>:mtime` session event.
 *  - sessionHint = session directory name when the file sits in a per-session dir, otherwise the
 *    file basename. Several files of one session share the same hint.
 * Side effects: readdir/stat in discover only.
 */
import path from 'node:path';
import { clip, toMs, cutoffMs, walkFiles, dirExists, safeCount } from './safe.js';

const ID = 'vibe';
const homeOf = (env) => (env && typeof env.home === 'string' ? env.home : null);
const sessionDir = (env) => (homeOf(env) ? path.join(homeOf(env), '.vibe', 'logs', 'session') : null);

const str = (v) => (typeof v === 'string' && v ? v : undefined);

function usageOf(o) {
  const u = o.usage || o.token_usage || (o.message && o.message.usage);
  if (!u || typeof u !== 'object') return null;
  const inp = safeCount(u.input_tokens ?? u.prompt_tokens ?? u.input);
  const out = safeCount(u.output_tokens ?? u.completion_tokens ?? u.output);
  const cr = safeCount(u.cache_read_input_tokens ?? u.cached_tokens ?? u.cacheRead);
  const cw = safeCount(u.cache_creation_input_tokens ?? u.cacheWrite);
  if (!inp && !out && !cr && !cw) return null;
  return { in: inp, out, cacheRead: cr, cacheWrite: cw };
}

const adapter = {
  id: ID,
  label: 'Mistral Vibe',
  color: '#fa520f',
  apiVersion: 1,

  roots(env) {
    const p = sessionDir(env);
    return p ? [p] : [];
  },

  detect(env) {
    try {
      const p = sessionDir(env);
      if (!p || !dirExists(p)) return { state: 'absent', reason: 'no ~/.vibe/logs/session directory' };
      return { state: 'ok', reason: 'session log directory present (best-effort parser)' };
    } catch (e) {
      return { state: 'absent', reason: String(e && e.message) };
    }
  },

  discover(env, opts = {}) {
    try {
      const root = sessionDir(env);
      if (!root || !dirExists(root)) return [];
      const now = typeof env.now === 'number' ? env.now : Date.now();
      const files = walkFiles(root, {
        maxDepth: opts.maxDepth ?? 6,
        maxFiles: opts.maxFiles ?? 20000,
        minMtimeMs: cutoffMs(opts.sinceMs ?? 30 * 86400000, now),
        accept: (rel, name) => {
          if (rel.includes('active') || name.startsWith('.')) return false;
          if (name.endsWith('.lock.json') || name.endsWith('.lock')) return false;
          return name.endsWith('.json') || name.endsWith('.jsonl');
        },
      });
      return files.map((f) => {
        const b = path.basename(f.path).replace(/\.jsonl?$/, '');
        const hint = f.rel.length >= 2 ? f.rel[f.rel.length - 2] : b;
        return { adapterId: ID, path: f.path, kind: f.path.endsWith('.jsonl') ? 'jsonl' : 'mtime', sessionHint: hint };
      });
    } catch {
      return [];
    }
  },

  parse(ref, records, ctx = {}) {
    const events = [];
    const st = ctx.fileState && typeof ctx.fileState === 'object' ? ctx.fileState : {};
    st.unknown = st.unknown || 0;
    st.recognized = st.recognized || 0;
    const stamp = ctx.stat?.mtimeMs ?? ctx.now ?? Date.now();
    const hint = ref.sessionHint || (ref.path ? path.basename(ref.path).replace(/\.jsonl?$/, '') : 'unknown');
    try {
      for (const rec of Array.isArray(records) ? records : []) {
        const o = rec && rec.obj;
        if (!o || typeof o !== 'object' || Array.isArray(o)) {
          st.unknown++;
          continue;
        }
        const role = str(o.role) || str(o.message && o.message.role);
        const usage = usageOf(o);
        const calls = Array.isArray(o.tool_calls) ? o.tool_calls : [];
        const content = typeof o.content === 'string' ? o.content : typeof (o.message && o.message.content) === 'string' ? o.message.content : '';
        if (!role && !usage && !calls.length && !str(o.cwd) && !str(o.model)) {
          st.unknown++;
          continue;
        }
        st.recognized++;
        const ts = toMs(o.timestamp ?? o.created_at ?? o.time) ?? st.lastTs ?? stamp;
        st.lastTs = ts;
        const base = { harness: ID, sessionId: hint, ts };
        const idk = str(o.message_id) || str(o.id) || `o${rec.offset ?? 0}`;
        const cwd = str(o.cwd) || str(o.working_directory);
        if (!st.sessionEmitted || (cwd && !st.cwd)) {
          if (cwd) st.cwd = cwd;
          st.sessionEmitted = true;
          if (!st.firstTs) st.firstTs = ts;
          events.push({ ...base, key: `${ID}:${hint}:session`, type: 'session', ts: st.firstTs, ...(st.cwd ? { cwd: st.cwd } : {}) });
        }
        const model = str(o.model) || str(o.message && o.message.model);
        if (usage) events.push({ ...base, key: `${ID}:${hint}:msg:${idk}`, type: 'usage', ...(model ? { model } : {}), provider: 'mistral', tokens: usage });
        else if (model && model !== st.model) {
          st.model = model;
          events.push({ ...base, key: `${ID}:${hint}:model:${idk}`, type: 'model', model, provider: 'mistral' });
        }
        for (const c of calls) {
          const name = str(c && c.function && c.function.name) || str(c && c.name);
          if (!name) continue;
          const args = (c.function && c.function.arguments) ?? c.arguments;
          let summary = '';
          try {
            const a = typeof args === 'string' ? JSON.parse(args) : args;
            summary = clip((a && (a.command || a.path || a.file_path || a.pattern || a.query)) || '', 100);
          } catch {
            summary = clip(args, 100);
          }
          events.push({ ...base, key: `${ID}:${hint}:tool:${str(c.id) || `${idk}:${name}`}`, type: 'tool', tool: { name, summary } });
        }
        if ((role === 'assistant' || role === 'user') && content) {
          events.push({ ...base, key: `${ID}:${hint}:${role}:${idk}`, type: 'message', role, text: clip(content, 160) });
        }
      }
    } catch {
      st.unknown++;
    }
    if (st.recognized === 0 || ref.kind === 'mtime') {
      events.push({ harness: ID, sessionId: hint, ts: stamp, key: `${ID}:${hint}:mtime`, type: 'session' });
    }
    return events;
  },
};

export default adapter;
