/**
 * adapters/vibe.js - Mistral Vibe adapter (pure parser).
 * Confidence: FROM DOCS. ~/.vibe/logs/session held only an empty `active/` directory on the development
 * machine, so no real session was available; the layout below is taken from mistralai/mistral-vibe source
 * (vibe/core/session/session_loader.py, session_index.py, core/types.py SessionMetadata/LLMMessage).
 *
 * Source (read-only): ~/.vibe/logs/session/<prefix>_<date>_<time>_<short id>/{messages.jsonl, meta.json}.
 *  - messages.jsonl: one LLMMessage per line {role, content, tool_calls[{id,function{name,arguments}}], message_id,
 *    ...}. There are NO timestamps and NO token usage in it: line times fall back to the file mtime.
 *  - meta.json (pretty JSON, kind 'json'): {session_id, parent_session_id, start_time, end_time,
 *    environment.working_directory, title, config{active_model, model_name}, stats{session_prompt_tokens,
 *    session_completion_tokens, session_cached_tokens}?}. `stats` is read when present (older builds); newer
 *    builds may omit it, in which case Vibe shows no tokens.
 * Never touched: ~/.vibe/*cache.json (whoami, managed config), logs/session/active/** (lock files), vibe.log, vibehistory.
 *
 * Invariants:
 *  - Pure; discover lists/stats only; never throws. Unrecognised records are counted in ctx.fileState.unknown.
 *  - Session id = the 8-char short id at the end of the directory name (Vibe's own shorten_session_id), so
 *    messages.jsonl and meta.json of one session agree and parent_session_id.slice(0,8) links to the parent.
 *    Directories that do not follow the pattern use the directory name.
 *  - meta.json events use their own keys (vibe:<id>:meta, :usage) so they never clash with message events;
 *    the stats usage event is cumulative and replace-by-key.
 *  - If nothing is recognised the session still exists via a `vibe:<hint>:mtime` session event.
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
  const rawIn = safeCount(u.input_tokens ?? u.prompt_tokens ?? u.input);
  const out = safeCount(u.output_tokens ?? u.completion_tokens ?? u.output);
  const cachedTok = u.cache_read_input_tokens === undefined && u.cacheRead === undefined && u.cached_tokens !== undefined;
  const cr = safeCount(u.cache_read_input_tokens ?? u.cached_tokens ?? u.cacheRead);
  const cw = safeCount(u.cache_creation_input_tokens ?? u.cacheWrite);
  // OpenAI-style cached_tokens is a SUBSET of prompt_tokens (the meta.json branch subtracts it too).
  const inp = cachedTok ? Math.max(0, rawIn - cr) : rawIn;
  if (!inp && !out && !cr && !cw) return null;
  return { in: inp, out, cacheRead: cr, cacheWrite: cw };
}

const adapter = {
  id: ID,
  label: 'Mistral Vibe',
  color: '#fa520f',
  confidence: 'from docs',
  apiVersion: 1,

  roots(env) {
    const p = sessionDir(env);
    return p ? [p] : [];
  },

  detect(env) {
    try {
      const p = sessionDir(env);
      if (!p || !dirExists(p)) return { state: 'absent', reason: 'no ~/.vibe/logs/session directory' };
      return { state: 'ok', reason: 'session log directory present (layout from source, no real session available to verify) [from docs]' };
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
        const dir = f.rel.length >= 2 ? f.rel[f.rel.length - 2] : b;
        const short = /_([0-9a-f]{8})$/i.exec(dir);
        const hint = short ? short[1] : dir;
        // meta.json is a small whole document (kind 'json'); any other .json stays mtime-only.
        const kind = f.path.endsWith('.jsonl') ? 'jsonl' : path.basename(f.path) === 'meta.json' ? 'json' : 'mtime';
        return { adapterId: ID, path: f.path, kind, sessionHint: hint };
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
    let realInBatch = false;
    try {
      for (const rec of Array.isArray(records) ? records : []) {
        const o = rec && rec.obj;
        if (!o || typeof o !== 'object' || Array.isArray(o)) {
          st.unknown++;
          continue;
        }
        if (ref.kind === 'json') {
          // meta.json of a session directory
          if (!str(o.session_id)) {
            st.unknown++;
            continue;
          }
          st.recognized++;
          const env_ = o.environment && typeof o.environment === 'object' ? o.environment : {};
          const cfg = o.config && typeof o.config === 'object' ? o.config : {};
          const par = str(o.parent_session_id) ? o.parent_session_id.slice(0, 8) : undefined;
          const t0 = toMs(o.start_time) ?? stamp;
          const model = str(cfg.model_name) || str(cfg.active_model);
          const b0 = { harness: ID, sessionId: hint, ts: toMs(o.end_time) ?? stamp };
          events.push({ ...b0, ts: t0, key: `${ID}:${hint}:meta`, type: 'session', ...(par && par !== hint ? { parentSessionId: par } : {}), ...(str(env_.working_directory) ? { cwd: env_.working_directory } : {}), ...(str(o.title) ? { title: clip(o.title, 120) } : {}) });
          if (model) events.push({ ...b0, key: `${ID}:${hint}:model`, type: 'model', model, provider: 'mistral' });
          const s = o.stats && typeof o.stats === 'object' ? o.stats : null;
          // Counts are cleaned before the guard (a string or negative count is no usage) and cached is part of the prompt.
          const prompt = s ? safeCount(s.session_prompt_tokens) : 0;
          const completion = s ? safeCount(s.session_completion_tokens) : 0;
          if (prompt || completion) {
            const cached = Math.min(prompt, safeCount(s.session_cached_tokens));
            events.push({ ...b0, key: `${ID}:${hint}:usage`, type: 'usage', ...(model ? { model } : {}), provider: 'mistral', tokens: { in: prompt - cached, out: completion, cacheRead: cached, cacheWrite: 0 } });
          }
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
        // No timestamp: within this batch, inherit a real timestamp seen earlier in it (R40-03); otherwise (and
        // for lines appended in a later scan) the file's mtime, never earlier than the line before (R39-02, R41-01).
        const own = toMs(o.timestamp ?? o.created_at ?? o.time);
        if (own !== null && own !== undefined) realInBatch = true;
        const ts = own ?? (realInBatch ? st.lastTs : Math.max(st.lastTs ?? 0, stamp));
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
        for (const [ci, c] of calls.entries()) {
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
          events.push({ ...base, key: `${ID}:${hint}:tool:${str(c.id) || `${idk}:${ci}:${name}`}`, type: 'tool', tool: { name, summary } });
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
