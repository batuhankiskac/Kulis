/**
 * adapters/codex.js - OpenAI Codex CLI / Codex Desktop adapter (pure parser, tolerant).
 * Confidence: VERIFIED against real rollout files (Codex Desktop, 2026): record types, token events,
 * subagent/parent fields below were observed structurally (keys and types only) on the development machine.
 *
 * Source layout (read-only): ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl
 * (archived_sessions/ is intentionally ignored: archived means finished/not live).
 * Never touched: anything else under ~/.codex (auth.json, config.toml, sqlite, memories, session_index.jsonl...).
 *
 * Record shapes ({timestamp, ordinal, type, payload}); unrecognised ones are counted, never thrown:
 *   session_meta  payload {id, cwd, timestamp, model_provider, source, parent_thread_id?, forked_from_id?,
 *                 agent_nickname?, agent_path?, thread_source}. Subagent threads set payload.parent_thread_id
 *                 (and source.subagent.thread_spawn.parent_thread_id): that is Codex's own link, so it is EXPLICIT.
 *   turn_context  payload {model, cwd, effort}; event_msg/thread_settings_applied payload.thread_settings.model
 *   token_usage_record (newer builds) payload {response_id, usage{...}, thread_token_usage{...}} - per-call usage
 *   event_msg/token_count payload.info {total_token_usage, last_token_usage} - older builds, and a duplicate of the
 *                 record above in newer ones (always emitted right after it)
 *   event_msg/task_complete -> 'end' event (stopReason end_turn: lets the dashboard show "waiting")
 *   event_msg/token_count payload.rate_limits {primary, secondary, plan_type} -> 'limits' event (official
 *                 plan usage as of that call; consumed by core/limits.js, ignored by the store)
 *   response_item function_call | custom_tool_call | web_search_call | message
 *
 * Invariants:
 *  - Pure; discover lists/stats only; never throws.
 *  - No double counting: once a file has produced a token_usage_record, token_count usage is ignored for that
 *    file (the record always precedes its duplicate). Without records (older builds) token_count is used, keyed by
 *    the cumulative total (`codex:<sid>:tok:<total>`). OpenAI `input_tokens` includes cached input, so in = input - cached.
 *  - Estimated speed: the usage event that actually counts (token_usage_record, or token_count when the file has no
 *    records) carries durationMs = ts - ts(the single preceding input: a real user message or ONE function_call_output)
 *    with speedBasis:'estimated' (lower bound: includes prefill), never ttftMs. Omitted unless the input was seen in
 *    THIS parse state (a tailer restart loses it), exactly one input preceded the response (parallel tool outputs),
 *    300 ms < gap <= 10 min and output >= 20 tokens. Ignored duplicate token_count events never touch this state.
 *  - If a file yields nothing recognisable (or kind is 'mtime') we emit an mtime-only session event
 *    `codex:<sid>:mtime` so the session still shows up with liveness.
 * - Tool fingerprints: function_call/custom_tool_call events carry tool.sig (kit.toolSig) and, for apply_patch (also
 *    when the patch is passed through a shell command), tool.files from the `*** Update|Add|Delete File:` lines,
 *    resolved against the session cwd. A failed *_output (exit code != 0, success:false) emits 'tool_error' {sig}.
 *    session_meta git.branch becomes `branch` on the session event.
 * Side effects: readdir/stat in discover only.
 */
import path from 'node:path';
import { toolSig, errorSig, filesFromToolInput } from './kit.js';
import { clip, isInjectedWrapper, toMs, cutoffMs, walkFiles, dirExists, safeCount } from './safe.js';

const ID = 'codex';
const KNOWN_TYPES = new Set(['session_meta', 'turn_context', 'event_msg', 'response_item', 'compacted', 'token_usage_record', 'world_state', 'inter_agent_communication_metadata']);
const EST_MIN_GAP_MS = 300;
const EST_MAX_GAP_MS = 10 * 60000;
const EST_MIN_OUT = 20;
const UUID_TAIL = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/*
 * Codex also injects user-role messages that are markdown, not tags:
 *  - "# AGENTS.md instructions[ for <dir>]" followed (after blank lines) by an <INSTRUCTIONS> block: dropped.
 *  - "# Files mentioned|pasted by the user:" + "## <name>: <path>" entries + "## My request[ for Codex]:" and
 *    then the user's real request (plus <image ...></image> placeholders): unwrapped to the request; dropped
 *    when the request is empty.
 * Both need their exact header AND the structure after it, so a real prompt that starts with '#'
 * ("# TODO fix the build", pasted markdown, "# AGENTS.md instructions are ignored, why?") is kept as-is.
 */
const AGENTS_MD = /^# AGENTS\.md instructions(?: for [^\n]{0,1024})?\r?\n[ \t\r\n]{0,64}<INSTRUCTIONS>/;
const FILES_PREAMBLE = /^# Files (?:mentioned|pasted) by the user:[ \t]*\r?\n/;
const MY_REQUEST = /^## My request(?: for Codex)?:[ \t]*/m;
const IMAGE_TAG = /<\/?image\b[^<>]{0,400}>/gi;

/** The text a Codex user message shows as the prompt: null when it is injected, else the (unwrapped) text. */
export function codexUserText(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (isInjectedWrapper(s) || AGENTS_MD.test(s)) return null;
  if (FILES_PREAMBLE.test(s)) {
    const m = MY_REQUEST.exec(s);
    if (m) {
      const req = s.slice(m.index + m[0].length).replace(IMAGE_TAG, '').trim();
      return req && !isInjectedWrapper(req) ? req : null;
    }
  }
  return raw;
}

const homeOf = (env) => (env && typeof env.home === 'string' ? env.home : null);
const sessionsDir = (env) => (homeOf(env) ? path.join(homeOf(env), '.codex', 'sessions') : null);

/** Find a parent thread id inside source.subagent (shape unknown): first string under a key like parent*id. */
function findParent(x, depth = 0) {
  if (!x || typeof x !== 'object' || depth > 4) return null;
  for (const [k, v] of Object.entries(x)) {
    if (typeof v === 'string' && /parent.*(thread|session|id)/i.test(k) && v) return v;
  }
  for (const v of Object.values(x)) {
    const r = findParent(v, depth + 1);
    if (r) return r;
  }
  return null;
}

function callSummary(args) {
  let a = args;
  if (typeof a === 'string') {
    try { a = JSON.parse(a); } catch { return clip(a, 100); }
  }
  if (!a || typeof a !== 'object') return '';
  const c = a.cmd ?? a.command;
  if (Array.isArray(c)) return clip(c.join(' '), 100);
  if (typeof c === 'string') return clip(c, 100);
  for (const k of ['path', 'file_path', 'query', 'url', 'patch', 'input']) if (typeof a[k] === 'string') return clip(a[k], 100);
  return '';
}

/** One rate-limit window {used_percent, window_minutes, resets_at (epoch s)} -> normalised, or null. */
function rlWindow(w, atMs) {
  if (!w || typeof w !== 'object') return null;
  const used = typeof w.used_percent === 'number' && Number.isFinite(w.used_percent) ? Math.min(100, Math.max(0, w.used_percent)) : null;
  const minutes = typeof w.window_minutes === 'number' && Number.isFinite(w.window_minutes) && w.window_minutes > 0 ? w.window_minutes : null;
  if (used === null || minutes === null) return null;
  let resetsAt = toMs(w.resets_at);
  // Older Codex builds wrote a relative `resets_in_seconds`: anchor it at the event time, as live-limits does (R55-01).
  // A null reset never rolls over, so the stale percentage would stay on screen.
  const rel = w.resets_in_seconds;
  if (resetsAt === null && typeof rel === 'number' && Number.isFinite(rel) && rel >= 0 && Number.isFinite(atMs)) resetsAt = Math.round(atMs + rel * 1000);
  return { usedPct: used, windowMinutes: minutes, resetsAt };
}

/**
 * token_count.rate_limits -> {planType, primary, secondary} with plain numbers only, or null. This is the
 * official Codex reading as of that API call; plan_type is a short enum string (free/plus/pro/...).
 */
function rateLimitsOf(r, atMs) {
  if (!r || typeof r !== 'object') return null;
  const primary = rlWindow(r.primary, atMs);
  const secondary = rlWindow(r.secondary, atMs);
  if (!primary && !secondary) return null;
  const plan = typeof r.plan_type === 'string' && /^[a-z0-9_-]{1,24}$/i.test(r.plan_type) ? r.plan_type.toLowerCase() : null;
  return { provider: 'codex', planType: plan, primary, secondary };
}

/** One input to the model (user prompt / tool output) for the speed estimate; the first one after a response restarts the window. */
function noteInput(st, ts) {
  if (st.answered || st.inCount === undefined) {
    st.inCount = 0;
    st.answered = false;
  }
  st.inCount++;
  st.inTs = ts;
}

/** Estimate fields for the usage event being emitted now (consumes the window); {} when not derivable. */
function estimateFor(st, ts, out) {
  const ok = st.inTs !== undefined && st.inCount === 1 && !st.answered;
  st.answered = true;
  if (!ok) return {};
  const gap = ts - st.inTs;
  return gap > EST_MIN_GAP_MS && gap <= EST_MAX_GAP_MS && out >= EST_MIN_OUT ? { durationMs: gap, speedBasis: 'estimated' } : {};
}

/** Strings inside call arguments (parsed JSON leaves, arrays joined) that may hold an apply_patch body. */
function patchFiles(name, args, cwd) {
  try {
    let a = args;
    if (typeof a === 'string') {
      try { a = JSON.parse(a); } catch { /* raw patch text */ }
    }
    if (typeof a === 'string') return filesFromToolInput(a.includes('*** Begin Patch') ? 'apply_patch' : name, a, cwd);
    if (!a || typeof a !== 'object') return [];
    const direct = filesFromToolInput(name, a, cwd);
    if (direct.length) return direct;
    for (const v of Object.values(a)) {
      const t = Array.isArray(v) ? v.filter((x) => typeof x === 'string').join('\n') : v;
      if (typeof t === 'string' && t.includes('*** Begin Patch')) return filesFromToolInput('apply_patch', t, cwd);
    }
  } catch {
    /* none */
  }
  return [];
}

/** Failed call output -> short error text, or null when the output looks successful. */
function failureText(p) {
  try {
    if (p.success === false) return String(typeof p.output === 'string' ? p.output : 'failed');
    const out = p.output;
    let o = out;
    if (typeof o === 'string') {
      try { o = JSON.parse(o); } catch { /* plain text */ }
    }
    if (o && typeof o === 'object') {
      const code = o.metadata && o.metadata.exit_code;
      if (typeof code === 'number' && code !== 0) return String(o.output ?? `exit ${code}`);
      return null;
    }
    if (typeof out === 'string') {
      const m = /(?:exited with code|exit code:?)\s*(\d+)/i.exec(out.slice(0, 400));
      if (m && Number(m[1]) !== 0) return out;
    }
  } catch {
    /* none */
  }
  return null;
}

const adapter = {
  id: ID,
  label: 'Codex',
  color: '#10a37f',
  confidence: 'verified',
  apiVersion: 1,

  roots(env) {
    const p = sessionsDir(env);
    return p ? [p] : [];
  },

  detect(env) {
    try {
      const p = sessionsDir(env);
      if (!p || !dirExists(p)) return { state: 'absent', reason: 'no ~/.codex/sessions directory' };
      return { state: 'ok', reason: 'sessions directory present (record types verified against real rollouts)' };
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
        accept: (rel, name) => name.endsWith('.jsonl'),
      });
      return files.map((f) => {
        const b = path.basename(f.path, '.jsonl');
        const m = UUID_TAIL.exec(b);
        return { adapterId: ID, path: f.path, kind: 'jsonl', sessionHint: m ? m[1] : b };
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
    const hint = ref.sessionHint || (ref.path ? path.basename(ref.path, '.jsonl') : 'unknown');
    try {
      for (const rec of Array.isArray(records) ? records : []) {
        const o = rec && rec.obj;
        const p = o && typeof o === 'object' ? o.payload : null;
        if (!o || typeof o !== 'object' || typeof o.type !== 'string' || !KNOWN_TYPES.has(o.type) || !p || typeof p !== 'object') {
          st.unknown++;
          continue;
        }
        const sid = hint;
        const ts = toMs(o.timestamp) ?? st.lastTs ?? stamp;
        st.lastTs = ts;
        const base = { harness: ID, sessionId: sid, ts };
        if (st.parent) base.parentSessionId = st.parent;
        const seq = o.ordinal ?? rec.offset ?? 0;

        if (o.type === 'session_meta') {
          st.recognized++;
          if (typeof p.model_provider === 'string') st.provider = p.model_provider;
          if (typeof p.cwd === 'string' && p.cwd) st.cwd = p.cwd;
          const gb = p.git && typeof p.git === 'object' && typeof p.git.branch === 'string' && p.git.branch ? clip(p.git.branch, 120) : null;
          const par = (typeof p.parent_thread_id === 'string' && p.parent_thread_id) || findParent(p.source && p.source.subagent);
          if (par) {
            st.parent = par;
            base.parentSessionId = par;
          }
          if (!st.firstTs) st.firstTs = toMs(p.timestamp) ?? ts;
          events.push({ ...base, key: `${ID}:${sid}:session`, type: 'session', ts: st.firstTs, ...(typeof p.cwd === 'string' ? { cwd: p.cwd } : {}), ...(gb ? { branch: gb } : {}), ...(st.provider ? { provider: st.provider } : {}), ...(p.source && p.source.subagent ? { agentId: sid } : {}), ...(typeof p.agent_nickname === 'string' && p.agent_nickname ? { title: clip(p.agent_nickname + (typeof p.agent_path === 'string' ? ' ' + p.agent_path : ''), 80) } : {}) });
        } else if (o.type === 'turn_context') {
          st.recognized++;
          if (typeof p.cwd === 'string' && p.cwd && !st.cwd) st.cwd = p.cwd;
          if (typeof p.model === 'string' && p.model !== st.model) {
            st.model = p.model;
            events.push({ ...base, key: `${ID}:${sid}:model:${seq}`, type: 'model', model: p.model, ...(st.provider ? { provider: st.provider } : {}) });
          }
        } else if (o.type === 'token_usage_record') {
          st.recognized++;
          const u = p.usage && typeof p.usage === 'object' ? p.usage : null;
          if (u) {
            st.hasRecords = true;
            const cached = safeCount(u.cached_input_tokens);
            events.push({
              ...base,
              key: `${ID}:${sid}:resp:${typeof p.response_id === 'string' && p.response_id ? p.response_id : seq}`,
              type: 'usage',
              ...(st.model ? { model: st.model } : {}),
              ...(st.provider ? { provider: st.provider } : {}),
              tokens: { in: Math.max(0, safeCount(u.input_tokens) - cached), out: safeCount(u.output_tokens), cacheRead: cached, cacheWrite: safeCount(u.cache_write_input_tokens) },
              ...estimateFor(st, ts, safeCount(u.output_tokens)),
            });
          }
        } else if (o.type === 'event_msg') {
          if (p.type === 'thread_settings_applied' && p.thread_settings && typeof p.thread_settings.model === 'string') {
            st.recognized++;
            if (p.thread_settings.model !== st.model) {
              st.model = p.thread_settings.model;
              events.push({ ...base, key: `${ID}:${sid}:model:${seq}`, type: 'model', model: st.model, ...(st.provider ? { provider: st.provider } : {}) });
            }
          } else if (p.type === 'task_complete') {
            st.recognized++;
            events.push({ ...base, key: `${ID}:${sid}:end:${typeof p.turn_id === 'string' ? p.turn_id : seq}`, type: 'end', stopReason: 'end_turn' });
          } else if (p.type === 'token_count' && (p.info || p.rate_limits) && typeof (p.info || p.rate_limits) === 'object') {
            st.recognized++;
            const rl = rateLimitsOf(p.rate_limits, base.ts);
            if (rl) events.push({ ...base, key: `${ID}:${sid}:rl:${seq}`, type: 'limits', limits: rl });
            if (!p.info || typeof p.info !== 'object') continue;
            const last = p.info.last_token_usage;
            const tot = p.info.total_token_usage;
            const u = last && typeof last === 'object' ? last : null;
            const total = tot && Number.isFinite(tot.total_tokens) ? tot.total_tokens : null;
            // A token_count repeating the last totals (a rate-limit refresh) is the same call again: keep the first (R42-07).
            if (u && !st.hasRecords && !(total !== null && total === st.lastTotal)) {
              if (total !== null) st.lastTotal = total;
              const cached = safeCount(u.cached_input_tokens);
              const key = `${ID}:${sid}:tok:${tot && tot.total_tokens !== undefined ? tot.total_tokens : seq}`;
              events.push({
                ...base,
                key,
                type: 'usage',
                ...(st.model ? { model: st.model } : {}),
                ...(st.provider ? { provider: st.provider } : {}),
                tokens: {
                  in: Math.max(0, safeCount(u.input_tokens) - cached),
                  out: safeCount(u.output_tokens),
                  cacheRead: cached,
                  cacheWrite: safeCount(u.cache_write_input_tokens),
                },
                ...estimateFor(st, ts, safeCount(u.output_tokens)),
              });
            }
          } else if (typeof p.type === 'string') {
            st.recognized++; // task_started / task_complete / agent_message ...: known, no event
          } else st.unknown++;
        } else if (o.type === 'response_item') {
          st.recognized++;
          if (p.type === 'web_search_call') {
            events.push({ ...base, key: `${ID}:${sid}:tool:ws${seq}`, type: 'tool', tool: { name: 'web_search', summary: '' } });
          } else if ((p.type === 'function_call' || p.type === 'custom_tool_call') && typeof p.name === 'string') {
            const cargs = p.arguments ?? p.input;
            const files = patchFiles(p.name, cargs, st.cwd);
            if (typeof p.call_id === 'string' && p.call_id) {
              const names = (st.callNames = st.callNames || new Map());
              names.set(p.call_id, p.name);
              if (names.size > 256) names.delete(names.keys().next().value);
            }
            events.push({ ...base, key: `${ID}:${sid}:tool:${p.call_id || p.id || seq}`, type: 'tool', ...(typeof p.call_id === 'string' && p.call_id ? { callId: p.call_id } : {}), tool: { name: p.name, summary: callSummary(cargs), ...(files.length ? { files } : {}), sig: toolSig(p.name, cargs) } });
          } else if ((p.type === 'function_call_output' || p.type === 'custom_tool_call_output') && typeof p.call_id === 'string' && p.call_id) {
            // The result of a call: lets the store resolve exactly this call (parallel calls resolve one by one).
            noteInput(st, ts);
            events.push({ ...base, key: `${ID}:${sid}:res:${p.call_id}`, type: 'progress', callId: p.call_id });
            const ft = failureText(p);
            // Additive normalized outcome: ok uses the existing failure/exit-code detection.
            events.push({ ...base, key: `${ID}:${sid}:tres:${p.call_id}`, type: 'tool_result', callId: p.call_id, ok: ft === null });
            if (ft !== null) events.push({ ...base, key: `${ID}:${sid}:err:${p.call_id}`, type: 'tool_error', callId: p.call_id, sig: errorSig((st.callNames && st.callNames.get(p.call_id)) || '', ft) });
          } else if (p.type === 'message' && (p.role === 'assistant' || p.role === 'user') && Array.isArray(p.content)) {
            // Per block first: an injected block (image wrapper, context) before the prompt block must not hide it.
            const kept = p.content.filter((b) => b && typeof b.text === 'string' && !isInjectedWrapper(b.text) && !/^<\/[A-Za-z][\w-]*>$/.test(b.text.trim()));
            const rawMsg = kept.length ? kept.map((b) => b.text).join(' ') : p.content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join(' ');
            const shown = p.role === 'user' ? codexUserText(rawMsg) : isInjectedWrapper(rawMsg) ? null : rawMsg;
            const injected = shown === null;
            const text = injected ? '' : clip(shown, 160);
            if (text && !injected && p.role === 'user') noteInput(st, ts);
            if (text && !injected) events.push({ ...base, key: `${ID}:${sid}:${p.role}:${seq}`, type: 'message', role: p.role, text });
          }
        } else {
          st.recognized++;
        }
      }
    } catch {
      st.unknown++;
    }
    // mtime-only fallback: nothing recognisable so far in this file.
    if (st.recognized === 0 || ref.kind === 'mtime') {
      events.push({ harness: ID, sessionId: hint, ts: stamp, key: `${ID}:${hint}:mtime`, type: 'session' });
    }
    return events;
  },
};

export default adapter;
