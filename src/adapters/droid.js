/**
 * adapters/droid.js - Factory Droid CLI adapter.
 * Confidence: FROM DOCS (Factory's CLI is closed source; the layout comes from community parsers that read
 * real files - codeburn, tokscale, entireio/cli. Nothing was run against real Droid data here).
 *
 * Source layout (read-only): <FACTORY_DIR | ~/.factory>/sessions/<cwd slug>/<uuid>.jsonl  + <uuid>.settings.json
 * Never read: ~/.factory/settings.json, config.json, .env (API keys), anything outside sessions/.
 *  - <uuid>.jsonl: {type:'session_start', id, title|sessionTitle, cwd, callingSessionId?} then
 *    {type:'message', id, timestamp, message:{role, content:[{type:text|thinking|tool_use|tool_result,...}]}}.
 *    No per-message usage.
 *  - <uuid>.settings.json (kind 'json'): {model, effectiveFactoryRouterModel:{modelId}, tokenUsage:{inputTokens,
 *    outputTokens, cacheCreationTokens, cacheReadTokens, thinkingTokens}}: CUMULATIVE per-session totals and the
 *    LATEST model only (mid-session model switches cannot be attributed).
 * Invariants: usage is one replace-by-key event `droid:<id>:usage` (cumulative totals overwrite, never sum);
 * the parent link (callingSessionId, a Worker/Task subagent) is explicit; thinking tokens count as output.
 * Pure; never throws.
 */
import path from 'node:path';
import { clip, toMs, safeCount, adapterRoots, isInjectedWrapper } from './safe.js';
import { detectRoots, discoverRoots, fileStateOf, isObj, str, mtimeEvent } from './kit.js';

const ID = 'droid';
const stemOf = (p) => path.basename(p).replace(/\.settings\.json$/, '').replace(/\.jsonl$/, '');

export default {
  id: ID,
  label: 'Factory Droid',
  color: '#fb923c',
  confidence: 'from docs',
  apiVersion: 1,

  roots: (env) => adapterRoots(ID, env),
  detect: (env) =>
    detectRoots(ID, env, { present: 'Factory sessions directory present (layout from community parsers, not run against real files)', absent: 'no ~/.factory/sessions directory', confidence: 'from docs' }),
  discover: (env, opts = {}) =>
    discoverRoots(ID, env, opts, (f) => ({ kind: f.path.endsWith('.jsonl') ? 'jsonl' : 'json', sessionHint: stemOf(f.path) })),

  parse(ref, records, ctx = {}) {
    const events = [];
    const st = fileStateOf(ctx);
    const stamp = ctx.stat?.mtimeMs ?? ctx.now ?? Date.now();
    const sid = ref.sessionHint || stemOf(ref.path || 'unknown');
    const isSettings = String(ref.path).endsWith('.settings.json');
    try {
      for (const rec of Array.isArray(records) ? records : []) {
        const o = rec && rec.obj;
        if (!isObj(o)) {
          st.unknown++;
          continue;
        }
        if (isSettings) {
          const tu = isObj(o.tokenUsage) ? o.tokenUsage : null;
          const routed = isObj(o.effectiveFactoryRouterModel) ? str(o.effectiveFactoryRouterModel.modelId) : undefined;
          const model = o.model === 'auto' ? routed || undefined : str(o.model);
          if (!tu && !model) {
            st.unknown++;
            continue;
          }
          st.recognized++;
          const base = { harness: ID, sessionId: sid, ts: stamp };
          if (model) events.push({ ...base, key: `${ID}:${sid}:model`, type: 'model', model });
          if (tu) {
            events.push({
              ...base,
              key: `${ID}:${sid}:usage`,
              type: 'usage',
              ...(model ? { model } : {}),
              tokens: { in: safeCount(tu.inputTokens), out: safeCount(tu.outputTokens) + safeCount(tu.thinkingTokens), cacheRead: safeCount(tu.cacheReadTokens), cacheWrite: safeCount(tu.cacheCreationTokens) },
            });
          }
          continue;
        }
        const ts = toMs(o.timestamp) ?? st.lastTs ?? stamp;
        st.lastTs = ts;
        const base = { harness: ID, sessionId: sid, ts, ...(st.parent ? { parentSessionId: st.parent } : {}) };
        if (o.type === 'session_start') {
          st.recognized++;
          if (str(o.callingSessionId) && o.callingSessionId !== sid) st.parent = o.callingSessionId;
          if (!st.firstTs) st.firstTs = ts;
          const title = str(o.title) || str(o.sessionTitle);
          events.push({ ...base, ...(st.parent ? { parentSessionId: st.parent } : {}), key: `${ID}:${sid}:session`, type: 'session', ts: st.firstTs, ...(str(o.cwd) ? { cwd: o.cwd } : {}), ...(title ? { title: clip(title, 120) } : {}) });
        } else if (o.type === 'message' && isObj(o.message)) {
          st.recognized++;
          const idk = str(o.id) || `o${rec.offset ?? 0}`;
          const role = o.message.role;
          const blocks = Array.isArray(o.message.content) ? o.message.content : typeof o.message.content === 'string' ? [{ type: 'text', text: o.message.content }] : [];
          let text = '';
          for (const [bi, b] of blocks.entries()) {
            if (!isObj(b)) continue;
            // Per block: an injected reminder block must not hide the real prompt in the block after it.
            if (b.type === 'text' && typeof b.text === 'string') { if (!isInjectedWrapper(b.text)) text += ' ' + b.text; }
            else if (b.type === 'tool_use' && str(b.name)) {
              const i = isObj(b.input) ? b.input : {};
              const sum = ['command', 'file_path', 'path', 'pattern', 'query', 'url', 'description'].map((k) => i[k]).find((v) => typeof v === 'string' && v);
              events.push({ ...base, key: `${ID}:${sid}:tool:${str(b.id) || `${idk}:${bi}:${b.name}`}`, type: 'tool', tool: { name: b.name, summary: clip(sum || '', 100) } });
            }
          }
          text = clip(text, 160);
          if (text && !text.startsWith('<system-reminder>') && (role === 'user' || role === 'assistant')) events.push({ ...base, key: `${ID}:${sid}:${role}:${idk}`, type: 'message', role, text });
        } else st.unknown++;
      }
    } catch {
      st.unknown++;
    }
    if (st.recognized === 0 || ref.kind === 'mtime') events.push(mtimeEvent(ID, sid, stamp));
    return events;
  },
};
