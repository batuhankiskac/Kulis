/**
 * adapters/copilot.js - GitHub Copilot CLI adapter.
 * Confidence: FROM DOCS. No Copilot CLI session exists on the development machine (an empty ~/.copilot with
 * only a lock directory was inspected). The event schema is taken from GitHub's SDK streaming-events docs and
 * community parsers (the CLI source is not public); event names may differ between CLI versions.
 *
 * Source layout (read-only): <COPILOT_HOME | ~/.copilot>/session-state/<session id>/events.jsonl
 * Never read: config.json, providers.json, mcp-oauth-config/, mcp-secrets/, session-store.db, logs.
 * Lines: {id, type, timestamp, data}. Handled types: session.start (sessionId, selectedModel, context.cwd),
 * session.model_change (newModel), session.shutdown (modelMetrics, currentModel), user.message,
 * assistant.message (messageId, content, toolRequests, outputTokens), tool.execution_start, subagent.*.
 *
 * Token accounting (the honest part): live sessions only expose assistant.message.outputTokens; exact
 * per-model totals arrive in session.shutdown.modelMetrics. To keep the sum exact without double counting,
 * each message's output is emitted as usage `msg:<messageId>` and remembered per model; at shutdown one usage
 * event `shutdown:<event id>:<model>` carries input/cache fully and output = total - already emitted.
 * A crashed session therefore shows output tokens only. Subagents run inside the same file (no child session).
 * Pure; never throws; unknown records counted in fileState.unknown.
 */
import { clip, toMs, safeCount, adapterRoots } from './safe.js';
import { detectRoots, discoverRoots, fileStateOf, isObj, str, mtimeEvent } from './kit.js';

const ID = 'copilot';

function argSummary(a) {
  if (!isObj(a)) return '';
  for (const k of ['command', 'path', 'file_path', 'pattern', 'query', 'url', 'prompt', 'description']) {
    if (typeof a[k] === 'string' && a[k]) return clip(a[k], 100);
  }
  return '';
}

export default {
  id: ID,
  label: 'Copilot CLI',
  color: '#8b949e',
  confidence: 'from docs',
  apiVersion: 1,

  roots: (env) => adapterRoots(ID, env),
  detect: (env) =>
    detectRoots(ID, env, { present: 'Copilot session-state directory present (schema from docs, never run against real data)', absent: 'no ~/.copilot/session-state directory', confidence: 'from docs' }),
  discover: (env, opts = {}) => discoverRoots(ID, env, opts, (f) => ({ kind: 'jsonl', sessionHint: f.rel[0] })),

  parse(ref, records, ctx = {}) {
    const events = [];
    const st = fileStateOf(ctx);
    st.outByModel = st.outByModel || {};
    const stamp = ctx.stat?.mtimeMs ?? ctx.now ?? Date.now();
    const sid = ref.sessionHint || 'unknown';
    try {
      for (const rec of Array.isArray(records) ? records : []) {
        const o = rec && rec.obj;
        if (!isObj(o) || typeof o.type !== 'string' || !isObj(o.data || {})) {
          st.unknown++;
          continue;
        }
        const d = o.data || {};
        const ts = toMs(o.timestamp) ?? st.lastTs ?? stamp;
        st.lastTs = ts;
        const base = { harness: ID, sessionId: sid, ts };
        const idk = str(o.id) || `o${rec.offset ?? 0}`;
        st.recognized++;
        switch (o.type) {
          case 'session.start': {
            const cwd = isObj(d.context) ? str(d.context.cwd) : undefined;
            if (str(d.selectedModel)) st.model = d.selectedModel;
            events.push({ ...base, key: `${ID}:${sid}:session`, type: 'session', ...(cwd ? { cwd } : {}) });
            if (st.model) events.push({ ...base, key: `${ID}:${sid}:model:start`, type: 'model', model: st.model });
            break;
          }
          case 'session.model_change':
            if (str(d.newModel)) {
              st.model = d.newModel;
              events.push({ ...base, key: `${ID}:${sid}:model:${idk}`, type: 'model', model: d.newModel });
            }
            break;
          case 'user.message': {
            const text = clip(typeof d.content === 'string' ? d.content : '', 160);
            if (text) events.push({ ...base, key: `${ID}:${sid}:user:${idk}`, type: 'message', role: 'user', text });
            break;
          }
          case 'assistant.message': {
            const mid = str(d.messageId) || idk;
            const out = safeCount(d.outputTokens);
            if (out) {
              const m = st.model || 'unknown';
              events.push({ ...base, key: `${ID}:${sid}:msg:${mid}`, type: 'usage', ...(st.model ? { model: st.model } : {}), tokens: { in: 0, out, cacheRead: 0, cacheWrite: 0 } });
              st.outByModel[m] = (st.outByModel[m] || 0) + out;
            }
            const text = clip(typeof d.content === 'string' ? d.content : '', 160);
            if (text) events.push({ ...base, key: `${ID}:${sid}:assistant:${mid}`, type: 'message', role: 'assistant', text });
            break;
          }
          case 'tool.execution_start':
            if (str(d.toolName)) events.push({ ...base, key: `${ID}:${sid}:tool:${str(d.toolCallId) || idk}`, type: 'tool', tool: { name: d.toolName, summary: argSummary(d.arguments) } });
            break;
          case 'subagent.started':
            events.push({ ...base, key: `${ID}:${sid}:tool:sub:${str(d.toolCallId) || idk}`, type: 'tool', tool: { name: `subagent:${str(d.agentName) || 'agent'}`, summary: clip(d.agentDescription, 100) } });
            break;
          case 'session.shutdown': {
            const mm = isObj(d.modelMetrics) ? d.modelMetrics : {};
            // Streamed output may be keyed by a different name (selectedModel 'auto') than the metrics key: the unmatched
            // remainder is subtracted from entries without a streamed match so it is not counted twice.
            let unmatched = Object.entries(st.outByModel).reduce((n, [k, v]) => (Object.hasOwn(mm, k) ? n : n + v), 0);
            for (const [model, v] of Object.entries(mm)) {
              const u = isObj(v) && isObj(v.usage) ? v.usage : null;
              if (!u) continue;
              const cr = safeCount(u.cacheReadTokens);
              const cw = safeCount(u.cacheWriteTokens);
              let streamed = st.outByModel[model] || 0;
              if (!streamed && unmatched > 0) {
                streamed = Math.min(unmatched, safeCount(u.outputTokens));
                unmatched -= streamed;
              }
              const out = Math.max(0, safeCount(u.outputTokens) - streamed);
              events.push({ ...base, key: `${ID}:${sid}:shutdown:${idk}:${model}`, type: 'usage', model, tokens: { in: Math.max(0, safeCount(u.inputTokens) - cr - cw), out, cacheRead: cr, cacheWrite: cw } });
            }
            st.outByModel = {}; // a resumed session starts a new accounting window
            events.push({ ...base, key: `${ID}:${sid}:end:${idk}`, type: 'end', stopReason: 'end_turn' });
            break;
          }
          default:
            break; // known stream noise (assistant.turn_*, reasoning, tool.execution_complete, ...)
        }
      }
    } catch {
      st.unknown++;
    }
    if (st.recognized === 0 || ref.kind === 'mtime') events.push(mtimeEvent(ID, sid, stamp));
    return events;
  },
};
