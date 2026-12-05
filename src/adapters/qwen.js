/**
 * adapters/qwen.js - Qwen Code (QwenLM/qwen-code, a Gemini CLI fork) adapter.
 * Confidence: FROM DOCS (written from chatRecordingService.ts / storage.ts on GitHub main; no Qwen Code
 * files exist on the development machine). Older Qwen releases wrote ~/.qwen/tmp/<sha256>/chats/*.json
 * (legacy, NOT read).
 *
 * Source layout (read-only): <QWEN_RUNTIME_DIR | QWEN_HOME | ~/.qwen>/projects/<cwd, non-alnum -> '-'>/chats/<sessionId>.jsonl
 *   (chats/archive/ and the *.runtime.json / *.goal.json sidecars are not read.)
 * Records are one tree node per line: {uuid, parentUuid, sessionId, timestamp, type: user|assistant|
 * tool_result|system, subtype?, cwd, model?, message:{role, parts[]}, usageMetadata?, systemPayload?}.
 *
 * Invariants:
 *  - One complete record per assistant turn (no streaming rewrites); usage key = qwen:<sid>:msg:<uuid>.
 *  - Gemini token semantics: promptTokenCount INCLUDES cachedContentTokenCount, thoughts are billed as
 *    output: in = prompt - cached, out = candidates + thoughts, cacheRead = cached.
 *  - cwd comes from records (the directory name is lossy and would leak the username).
 *  - Parent link comes from a system record subtype 'parent_session' (explicit); title from 'custom_title'.
 * Pure; never throws; unknown records are counted in fileState.unknown.
 */
import path from 'node:path';
import { clip, toMs, safeCount } from './safe.js';
import { adapterRoots } from './safe.js';
import { detectRoots, discoverRoots, fileStateOf, isObj, str, mtimeEvent } from './kit.js';

const ID = 'qwen';
const TYPES = new Set(['user', 'assistant', 'tool_result', 'system']);

const textOf = (parts) =>
  Array.isArray(parts) ? parts.filter((p) => isObj(p) && typeof p.text === 'string' && !p.thought).map((p) => p.text).join(' ') : '';

function argSummary(args) {
  if (!isObj(args)) return '';
  for (const k of ['command', 'file_path', 'path', 'absolute_path', 'pattern', 'query', 'url', 'prompt', 'description']) {
    if (typeof args[k] === 'string' && args[k]) return clip(args[k], 100);
  }
  return '';
}

export default {
  id: ID,
  label: 'Qwen Code',
  color: '#a78bfa',
  confidence: 'from docs',
  apiVersion: 1,

  roots: (env) => adapterRoots(ID, env),
  detect: (env) =>
    detectRoots(ID, env, { present: 'Qwen projects directory present (parser written from source, not run against real files)', absent: 'no ~/.qwen/projects directory', confidence: 'from docs' }),
  discover: (env, opts = {}) =>
    discoverRoots(ID, env, opts, (f) => ({ kind: 'jsonl', sessionHint: path.basename(f.path, '.jsonl') })),

  parse(ref, records, ctx = {}) {
    const events = [];
    const st = fileStateOf(ctx);
    const stamp = ctx.stat?.mtimeMs ?? ctx.now ?? Date.now();
    const sid = ref.sessionHint || path.basename(ref.path || 'unknown', '.jsonl');
    try {
      for (const rec of Array.isArray(records) ? records : []) {
        const o = rec && rec.obj;
        if (!isObj(o) || !TYPES.has(o.type)) {
          st.unknown++;
          continue;
        }
        st.recognized++;
        const ts = toMs(o.timestamp) ?? st.lastTs ?? stamp;
        st.lastTs = ts;
        const base = { harness: ID, sessionId: sid, ts, ...(st.parent ? { parentSessionId: st.parent } : {}) };
        const idk = str(o.uuid) || `o${rec.offset ?? 0}`;
        if (!st.sessionEmitted || (str(o.cwd) && !st.cwd)) {
          st.sessionEmitted = true;
          if (str(o.cwd)) st.cwd = o.cwd;
          if (!st.firstTs) st.firstTs = ts;
          events.push({ ...base, key: `${ID}:${sid}:session`, type: 'session', ts: st.firstTs, ...(st.cwd ? { cwd: st.cwd } : {}) });
        }
        if (o.type === 'system') {
          const pl = isObj(o.systemPayload) ? o.systemPayload : {};
          if (o.subtype === 'custom_title' && str(pl.customTitle)) events.push({ ...base, key: `${ID}:${sid}:title`, type: 'title', title: clip(pl.customTitle, 120) });
          if (o.subtype === 'parent_session' && str(pl.parentSessionId) && pl.parentSessionId !== sid) {
            st.parent = pl.parentSessionId;
            events.push({ ...base, parentSessionId: st.parent, key: `${ID}:${sid}:parent`, type: 'session', ts: st.firstTs ?? ts });
          }
          continue;
        }
        const parts = isObj(o.message) ? o.message.parts : null;
        if (o.type === 'assistant') {
          const u = o.usageMetadata;
          if (isObj(u)) {
            const cached = safeCount(u.cachedContentTokenCount);
            events.push({
              ...base,
              key: `${ID}:${sid}:msg:${idk}`,
              type: 'usage',
              ...(str(o.model) ? { model: o.model } : {}),
              tokens: {
                in: Math.max(0, safeCount(u.promptTokenCount) - cached),
                out: safeCount(u.candidatesTokenCount) + safeCount(u.thoughtsTokenCount),
                cacheRead: cached,
                cacheWrite: 0,
              },
            });
          } else if (str(o.model) && o.model !== st.model) {
            st.model = o.model;
            events.push({ ...base, key: `${ID}:${sid}:model:${idk}`, type: 'model', model: o.model });
          }
          if (Array.isArray(parts)) {
            parts.forEach((p, i) => {
              if (isObj(p) && isObj(p.functionCall) && str(p.functionCall.name)) {
                events.push({ ...base, key: `${ID}:${sid}:tool:${idk}:${i}`, type: 'tool', tool: { name: p.functionCall.name, summary: argSummary(p.functionCall.args) } });
              }
            });
          }
        }
        if (o.type === 'assistant' || o.type === 'user') {
          const text = clip(textOf(parts), 160);
          if (text) events.push({ ...base, key: `${ID}:${sid}:${o.type}:${idk}`, type: 'message', role: o.type, text });
        }
      }
    } catch {
      st.unknown++;
    }
    if (st.recognized === 0 || ref.kind === 'mtime') events.push(mtimeEvent(ID, sid, stamp));
    return events;
  },
};
