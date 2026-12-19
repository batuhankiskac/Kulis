/**
 * adapters/omp.js - omp (oh-my-pi) adapter (pure parser).
 *
 * Source layout (read-only):
 *   ~/.omp/agent/sessions/<cwd-slug>/<ISOts>_<id>.jsonl   main transcripts (tailed by the core)
 *   ~/.omp/agent/sessions/<cwd-slug>/<ISOts>_<id>/**.jsonl  nested files: best-effort subagent links
 *   ~/.omp/agent/agent.db                                 optional sqlite (WAL); usage tables ONLY
 *
 * Record types handled: session, model_change, message, model_usage, title, title_change, and the custom
 * records tool_execution_start / session_exit / session_activation (liveness only).
 *  - A shell tool call that starts another agent CLI emits a `spawn` event (see safe.spawnedHarnesses).
 * Everything else is counted in ctx.fileState.unknown (never thrown).
 *
 * Invariants:
 *  - Pure parser; discover() lists/stats only. Never throws.
 *  - Token sources are DISJOINT so nothing double counts: assistant `message` records (main turns,
 *    key omp:<sid>:msg:<id>) and `model_usage` records (auxiliary calls such as title generation,
 *    key omp:<sid>:usage:<id>). Both carry reportedCost (usage.cost.total, omp's own calculation).
 *  - Session id is taken from the filename (the title record precedes the session header in real
 *    files), falling back to the header id.
 *  - Nested files get the id "<parentId>:<fileName>" (file names repeat across parents, e.g. "Explore").
 *  - Timing/error fields (usage events only): `duration`/`ttft` (ms) on the assistant message become durationMs/ttftMs
 *    with speedBasis:'measured' ONLY when both are finite non-negative (omp itself recorded them; nothing is derived).
 *    errorStatus is kept only as an integer; errorText always goes through perf.sanitizeError (never a raw body).
 *    An assistant message with stopReason 'error' but no usage object still emits a zero-token usage event so the
 *    failed call is counted (key unchanged: omp:<sid>:msg:<id>).
 *  - Token/cost values pass through safeCount/safeCost; busy/locked sqlite errors are rethrown so the
 *    registry can retry (any other db failure stays JSONL-only).
 *  - Parent links for nested files are inferred from path containment: parentSessionId is set and
 *    inferredParent:true. An explicit header field (parentSession/parentSessionId) is also marked inferred (omp has no official link).
 *  - agent.db: opened ONLY by the core with {readOnly:true}; omp.sqlite.read() goes through
 *    safe.guardTable/safeColumns/safeSelect and touches model_usage ONLY. auth_* tables are never
 *    queried. Its events use the pseudo-session id '@omp-db' (harness omp) with type 'model'; the
 *    core/store may treat that id as an internal marker. A missing/corrupt db leaves the adapter JSONL-only.
 * - Tool fingerprints: toolCall blocks carry tool.sig (kit.toolSig) and, for edit/write/str_replace*, tool.files
 *    (absolute, resolved against the session header cwd). A toolResult message with isError emits 'tool_error'
 *    {sig} (tool name from toolName or a bounded toolCallId->name map in fileState).
 * Side effects: readdir/stat in discover only.
 */
import path from 'node:path';
import { toolSig, errorSig, filesFromToolInput } from './kit.js';
import { sanitizeError } from '../core/perf.js';
import { clip, toMs, cutoffMs, walkFiles, dirExists, guardTable, safeColumns, safeSelect, safeCount, safeCost, isBusyError, spawnedHarnesses } from './safe.js';

const ID = 'omp';
const KNOWN_TYPES = new Set([
  'session', 'model_change', 'thinking_level_change', 'message', 'model_usage', 'title',
  'title_change', 'custom', 'custom_message', 'change', 'compaction', 'branch_summary', 'label', 'mode_change',
]);
const ARG_KEYS = ['command', 'path', 'file_path', 'pattern', 'query', 'url', 'description', 'prompt', 'task'];

const homeOf = (env) => (env && typeof env.home === 'string' ? env.home : null);
const sessionsDir = (env) => (homeOf(env) ? path.join(homeOf(env), '.omp', 'agent', 'sessions') : null);
const dbPath = (env) => (homeOf(env) ? path.join(homeOf(env), '.omp', 'agent', 'agent.db') : null);

/** "provider/model" -> {provider, model}; plain ids keep provider undefined. */
function splitModel(s, provider) {
  if (typeof s !== 'string' || !s) return { model: undefined, provider };
  if (provider) return { model: s, provider };
  const i = s.indexOf('/');
  return i > 0 ? { provider: s.slice(0, i), model: s.slice(i + 1) } : { model: s, provider: undefined };
}

function tokensOf(u) {
  return {
    in: safeCount(u.input),
    out: safeCount(u.output),
    cacheRead: safeCount(u.cacheRead),
    cacheWrite: safeCount(u.cacheWrite),
  };
}
const finiteMs = (n) => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined);

/**
 * Optional timing/error fields of one omp call record (assistant message or model_usage row). Returns only keys
 * that are really present; `speedBasis` is 'measured' only when duration AND ttft were both recorded by omp.
 */
function perfOf(m, u) {
  const out = {};
  const dur = finiteMs(m.duration);
  const ttft = finiteMs(m.ttft);
  if (dur !== undefined) out.durationMs = dur;
  if (ttft !== undefined) out.ttftMs = ttft;
  if (dur !== undefined && ttft !== undefined) out.speedBasis = 'measured';
  const rt = u && typeof u === 'object' ? u.reasoningTokens : undefined;
  if (typeof rt === 'number' && Number.isFinite(rt) && rt >= 0) out.reasoningTokens = safeCount(rt);
  const st = typeof m.errorStatus === 'number' && Number.isInteger(m.errorStatus) ? m.errorStatus : typeof m.errorStatus === 'string' && /^\d{3}$/.test(m.errorStatus) ? Number(m.errorStatus) : undefined;
  if (st !== undefined) out.errorStatus = st;
  if (m.errorMessage !== undefined && m.errorMessage !== null) {
    const t = sanitizeError(m.errorMessage, st);
    if (t) out.errorText = t;
  }
  return out;
}
function costOf(u) {
  const c = u && u.cost;
  const n = typeof c === 'number' ? c : c && typeof c === 'object' ? c.total : undefined;
  return safeCost(n);
}
function argSummary(args) {
  let a = args;
  if (typeof a === 'string') {
    try { a = JSON.parse(a); } catch { return clip(a, 100); }
  }
  if (!a || typeof a !== 'object') return '';
  for (const k of ARG_KEYS) if (typeof a[k] === 'string' && a[k]) return clip(a[k], 100);
  return '';
}

const adapter = {
  id: ID,
  label: 'omp',
  color: '#8b7cf6',
  confidence: 'verified',
  apiVersion: 1,

  roots(env) {
    const p = sessionsDir(env);
    return p ? [p] : [];
  },

  detect(env) {
    try {
      const p = sessionsDir(env);
      if (!p || !dirExists(p)) return { state: 'absent', reason: 'no ~/.omp/agent/sessions directory' };
      return { state: 'ok', reason: 'sessions directory present' };
    } catch (e) {
      return { state: 'absent', reason: String(e && e.message) };
    }
  },

  discover(env, opts = {}) {
    try {
      const root = sessionsDir(env);
      if (!root || !dirExists(root)) return [];
      const now = typeof env.now === 'number' ? env.now : Date.now();
      const files = walkFiles(root, {
        maxDepth: opts.maxDepth ?? 8,
        maxFiles: opts.maxFiles ?? 20000,
        minMtimeMs: cutoffMs(opts.sinceMs ?? 30 * 86400000, now),
        accept: (rel, name) => name.endsWith('.jsonl') && name !== 'changes.jsonl' && rel.length >= 2,
      });
      const idOf = (n) => {
        const b = n.replace(/\.jsonl$/, '');
        const i = b.indexOf('_');
        return i >= 0 ? b.slice(i + 1) : b;
      };
      return files.map((f) => {
        const ref = { adapterId: ID, path: f.path, kind: 'jsonl', sessionHint: idOf(f.rel[f.rel.length - 1]) };
        // <slug>/<ts>_<id>/<...>.jsonl : nested under a session directory -> inferred child.
        // The bare file name ("Explore") is only unique within one parent, so the child id embeds the
        // parent id; otherwise same-named agents of two parents would merge into one session.
        if (f.rel.length >= 3) {
          ref.parentHint = idOf(f.rel[1]);
          // Deeper nesting keeps its path (0-Task.jsonl and 0-Task/0-Task.jsonl are two sessions, not one).
          ref.sessionHint = `${ref.parentHint}:${f.rel.slice(2).join('/').replace(/\.jsonl$/, '')}`;
        }
        return ref;
      });
    } catch {
      return [];
    }
  },

  parse(ref, records, ctx = {}) {
    const events = [];
    const st = ctx.fileState && typeof ctx.fileState === 'object' ? ctx.fileState : {};
    st.unknown = st.unknown || 0;
    try {
      const fallbackTs = ctx.stat?.mtimeMs ?? ctx.now ?? Date.now();
      for (const rec of Array.isArray(records) ? records : []) {
        const o = rec && rec.obj;
        if (!o || typeof o !== 'object' || Array.isArray(o) || typeof o.type !== 'string' || !KNOWN_TYPES.has(o.type)) {
          st.unknown++;
          continue;
        }
        if (o.type === 'session' && typeof o.id === 'string' && !st.sid) st.sid = o.id;
        const sid = ref.sessionHint || st.sid;
        if (!sid) {
          st.unknown++;
          continue;
        }
        const m = o.message && typeof o.message === 'object' ? o.message : null;
        const ts = toMs(o.timestamp) ?? toMs(m && m.timestamp) ?? toMs(o.updatedAt) ?? st.lastTs ?? fallbackTs;
        st.lastTs = ts;
        const base = { harness: ID, sessionId: sid, ts };
        const explicitParent = typeof o.parentSession === 'string' ? o.parentSession : typeof o.parentSessionId === 'string' ? o.parentSessionId : null;
        if (explicitParent && explicitParent !== sid) {
          base.parentSessionId = explicitParent;
          base.inferredParent = true; // omp has no official parent field: every link is a best guess
        } else if (ref.parentHint) {
          base.parentSessionId = ref.parentHint;
          base.inferredParent = true;
        }
        const idk = (typeof o.id === 'string' && o.id) || `o${rec.offset ?? 0}`;

        switch (o.type) {
          case 'session': {
            if (!st.firstTs) st.firstTs = ts;
            if (typeof o.cwd === 'string' && o.cwd) st.cwd = o.cwd;
            events.push({ ...base, key: `${ID}:${sid}:session`, type: 'session', ts: st.firstTs, ...(typeof o.cwd === 'string' ? { cwd: o.cwd } : {}) });
            break;
          }
          case 'model_change': {
            const { model, provider } = splitModel(o.model, typeof o.provider === 'string' ? o.provider : undefined);
            if (model) events.push({ ...base, key: `${ID}:${sid}:model:${idk}`, type: 'model', model, ...(provider ? { provider } : {}) });
            break;
          }
          case 'title':
          case 'title_change':
            if (typeof o.title === 'string' && o.title) events.push({ ...base, key: `${ID}:${sid}:title`, type: 'title', title: clip(o.title, 120) });
            break;
          case 'model_usage': {
            const u = o.usage;
            if (!u || typeof u !== 'object') {
              st.unknown++;
              break;
            }
            const rc = costOf(u);
            events.push({
              ...base,
              key: `${ID}:${sid}:usage:${idk}`,
              type: 'usage',
              model: typeof o.model === 'string' ? o.model : undefined,
              provider: typeof o.provider === 'string' ? o.provider : undefined,
              tokens: tokensOf(u),
              ...(rc !== undefined ? { reportedCost: rc } : {}),
              ...(typeof o.stopReason === 'string' ? { stopReason: o.stopReason } : {}),
              ...perfOf(o, u),
            });
            break;
          }
          case 'message': {
            if (!m || typeof m.role !== 'string') {
              st.unknown++;
              break;
            }
            if (m.role === 'assistant') {
              const hasUsage = !!m.usage && typeof m.usage === 'object';
              // A failed call may carry no usage object at all: still emit a zero-token event so it counts as a call.
              const u = hasUsage ? m.usage : m.stopReason === 'error' ? {} : null;
              if (u) {
                const rc = costOf(u);
                events.push({
                  ...base,
                  key: `${ID}:${sid}:msg:${idk}`,
                  type: 'usage',
                  model: typeof m.model === 'string' ? m.model : undefined,
                  provider: typeof m.provider === 'string' ? m.provider : undefined,
                  tokens: tokensOf(u),
                  ...(rc !== undefined ? { reportedCost: rc } : {}),
                  ...(typeof m.stopReason === 'string' ? { stopReason: m.stopReason } : {}),
                  ...perfOf(m, u),
                });
              }
              const content = Array.isArray(m.content) ? m.content : typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : [];
              let text = '';
              for (const [bi, b] of content.entries()) {
                if (!b || typeof b !== 'object') continue;
                if ((b.type === 'toolCall' || b.type === 'tool_use' || b.type === 'tool_call') && typeof b.name === 'string') {
                  const tid = b.id || `${idk}:${bi}:${b.name}`;
                  const targs = b.arguments ?? b.input;
                  const files = filesFromToolInput(b.name, targs, st.cwd);
                  if (typeof b.id === 'string' && b.id) {
                    const names = (st.callNames = st.callNames || new Map());
                    names.set(b.id, b.name);
                    if (names.size > 256) names.delete(names.keys().next().value);
                  }
                  events.push({ ...base, key: `${ID}:${sid}:tool:${tid}`, type: 'tool', ...(typeof b.id === 'string' && b.id ? { callId: b.id } : {}), tool: { name: b.name, summary: argSummary(targs), ...(files.length ? { files } : {}), sig: toolSig(b.name, targs) } });
                  // `omp -p ...` started from the shell tool becomes an unrelated top-level session on disk:
                  // a spawn event lets the store adopt it as this session's child.
                  const args = b.arguments ?? b.input;
                  if (args && typeof args === 'object' && typeof args.command === 'string') {
                    spawnedHarnesses(args.command).forEach((h, i) => events.push({ ...base, key: `${ID}:${sid}:spawn:${tid}:${i}`, type: 'spawn', spawn: { harness: h } }));
                  }
                } else if (b.type === 'text' && typeof b.text === 'string') text += ' ' + b.text;
              }
              text = clip(text, 160);
              if (text) events.push({ ...base, key: `${ID}:${sid}:text:${idk}`, type: 'message', role: 'assistant', text });
            } else if (m.role === 'user') {
              const c = m.content;
              const raw = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b && b.type === 'text').map((b) => b.text).join(' ') : '';
              const text = clip(raw, 160);
              if (text) events.push({ ...base, key: `${ID}:${sid}:user:${idk}`, type: 'message', role: 'user', text });
            }
            else if (m.role === 'toolResult') {
              // No visible activity, but it proves the tool ran: clears the pending-tool state and counts as life.
              events.push({ ...base, key: `${ID}:${sid}:res:${idk}`, type: 'progress', ...(typeof m.toolCallId === 'string' && m.toolCallId ? { callId: m.toolCallId } : {}) });
              events.push({ ...base, key: `${ID}:${sid}:tres:${idk}`, type: 'tool_result', callId: typeof m.toolCallId === 'string' && m.toolCallId ? m.toolCallId : null, ok: m.isError !== true });
              if (m.isError === true) {
                const tn = (typeof m.toolName === 'string' && m.toolName) || (typeof m.toolCallId === 'string' && st.callNames && st.callNames.get(m.toolCallId)) || '';
                const c = m.content;
                const et = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (x && typeof x.text === 'string' ? x.text : '')).join(' ') : '';
                events.push({ ...base, key: `${ID}:${sid}:err:${idk}`, type: 'tool_error', ...(typeof m.toolCallId === 'string' && m.toolCallId ? { callId: m.toolCallId } : {}), sig: errorSig(tn, et) });
              }
            }
            break;
          }
          case 'custom': {
            // tool_execution_start: the tool really began (so the agent is not waiting for approval).
            // session_exit: the omp process ended; without it a quiet transcript only looks finished after minutes.
            if (o.customType === 'tool_execution_start') events.push({ ...base, key: `${ID}:${sid}:start:${idk}`, type: 'progress', toolStarted: true, ...(o.data && typeof o.data.toolCallId === 'string' && o.data.toolCallId ? { callId: o.data.toolCallId } : {}) });
            else if (o.customType === 'session_exit') events.push({ ...base, key: `${ID}:${sid}:exit:${idk}`, type: 'exit' });
            else if (o.customType === 'session_activation') events.push({ ...base, key: `${ID}:${sid}:act:${idk}`, type: 'progress' });
            break;
          }
          default:
            break; // known but uninteresting (thinking_level_change, mode_change, ...)
        }
      }
    } catch {
      st.unknown++;
    }
    return events;
  },

  /** Optional agent.db reader. The core owns the handle (opened readOnly) and the cursor. */
  sqlite: {
    path(env) {
      return dbPath(env);
    },
    /**
     * @param {import('node:sqlite').DatabaseSync} db read-only handle
     * @param {{rowid?:number}|null} cursor
     * @returns {{events:object[], cursor:{rowid:number}}}
     */
    read(db, cursor) {
      const next = { rowid: (cursor && Number(cursor.rowid)) || 0 };
      const events = [];
      try {
        const table = guardTable('model_usage');
        const have = new Set(safeColumns(db, table));
        const perCall = have.has('input_tokens') || have.has('output_tokens');
        const wanted = perCall
          ? ['model', 'provider', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'cost', 'timestamp', 'created_at', 'duration', 'ttft']
          : ['model_key', 'last_used_at', 'provider', 'model'];
        const cols = wanted.filter((c) => have.has(c));
        if (cols.length === 0) return { events, cursor: next };
        const rows = safeSelect(db, table, cols, { afterRowid: next.rowid, limit: 1000 });
        for (const r of rows) {
          next.rowid = Math.max(next.rowid, Number(r._rowid) || 0);
          const { model, provider } = splitModel(r.model ?? r.model_key, typeof r.provider === 'string' ? r.provider : undefined);
          if (!model) continue;
          if (perCall) {
            // Per-call schema: usage events under the internal '@omp-db' pseudo-session so they never
            // double count the same calls already read from the session JSONL.
            events.push({
              // rowid plus the row's own timestamp: a recreated db restarts its rowids (new key), a copy of the same
              // db keeps them (same key, replaced rather than counted twice).
              key: `${ID}:db:usage:${r._rowid}:${r.timestamp ?? r.created_at ?? ''}`,
              harness: ID,
              sessionId: '@omp-db',
              ts: toMs(r.timestamp) ?? toMs(r.created_at) ?? Date.now(),
              type: 'usage',
              model,
              ...(provider ? { provider } : {}),
              tokens: { in: safeCount(r.input_tokens), out: safeCount(r.output_tokens), cacheRead: safeCount(r.cache_read_tokens), cacheWrite: safeCount(r.cache_write_tokens) },
              ...(safeCost(r.cost) !== undefined ? { reportedCost: safeCost(r.cost) } : {}),
              // duration/ttft only when the (optional) columns exist in this agent.db version.
              ...perfOf({ duration: r.duration, ttft: r.ttft }, null),
            });
            continue;
          }
          events.push({
            key: `${ID}:db:model:${r.model_key ?? model}`,
            harness: ID,
            sessionId: '@omp-db',
            ts: toMs(r.last_used_at) ?? Date.now(),
            type: 'model',
            model,
            ...(provider ? { provider } : {}),
          });
        }
      } catch (e) {
        // Contention is transient: let the registry retry with backoff instead of caching an empty read.
        if (isBusyError(e)) throw e;
        /* missing/corrupt db or denied table: stay JSONL-only */
      }
      return { events, cursor: next };
    },
  },
};

export default adapter;
